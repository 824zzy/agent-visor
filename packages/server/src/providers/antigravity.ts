import path from "node:path";
import {
  isRunningAgentsSubtitle,
  TRANSCRIPT_STALE_CEILING_MS,
  type NativeHelperFocusTarget,
} from "@agent-visor/protocol";
import type {
  DiscoveredProviderSession,
  HookSessionEvent,
  ProviderAdapter,
  ProviderDiscoveryAuthority,
  SessionControlTarget,
} from "../sessions.js";
import type { ProcessRecord, ProviderEnvironment } from "./environment.js";
import {
  applicationTargetForProcess,
  clearRunningAgentsMainReady,
  isRecord,
  iso,
  markRunningAgentsMainReady,
  runningAgentsSubtitle,
} from "./shared.js";
import {
  decodeRawSummary,
  isSafeConversationId,
  isStrictlyNewerTimestamp,
  parseAnnotationPbtxt,
  parseTimestamp,
  parseUnansweredAskQuestion,
  parseWorkspaces,
  type AntigravityAnnotation,
  type DecodedRawSummary,
} from "./antigravity-parsers.js";

export type AntigravityDataPaths = {
  readonly root: string;
  readonly summaryDatabase: string;
  readonly annotationsDirectory: string;
  readonly brainDirectory: string;
  readonly hooksConfig: string;
};

export type AntigravityRuntimeState = {
  readonly owner: string;
  readonly running: boolean;
  readonly applicationTarget?: NativeHelperFocusTarget;
  readonly launchApplication?: "Antigravity";
};

// Desktop 2.43 also indexes CLI jobs. Exclude them before loading large
// summaries or counting their workers on the desktop.
const ANTIGRAVITY_SUMMARY_SQL = `
select c.conversation_id,
       substr(coalesce(c.title, ''), 1, 500) as title,
       c.status,
       c.source,
       c.workspace_uris,
       c.last_modified_time,
       c.last_user_input_time,
       c.parent_conversation_id,
       c.nesting_depth,
       c.killed,
       c.agent_name,
       c.not_fully_idle,
       case
         when coalesce(c.nesting_depth, 0) = 0 and coalesce(c.parent_conversation_id, '') = ''
           then hex(c.raw_summary)
         else ''
       end as raw_summary_hex,
       (select max(f.archived)
        from conversations_fts f
        where f.conversation_id = c.conversation_id and f.chunk_index = -1) as fts_archived
from conversation_summaries c
where coalesce(c.source, '') <> 'CORTEX_TRAJECTORY_SOURCE_CLI'
order by c.last_modified_time desc`;

const ACTIVE_RUN_STATUSES = new Set([
  "CASCADE_RUN_STATUS_RUNNING",
  "CASCADE_RUN_STATUS_BUSY",
  "CASCADE_RUN_STATUS_CANCELING",
]);

// Verified against Antigravity's embedded language_server FileDescriptorProto:
// exa.cortex_pb.CortexTrajectoryType (CascadeTrajectorySummary field #22).
// Exclude only known internal utility trajectories; unknown future enum values
// and legacy reserved slots fail closed as non-excluded instead of dropping rows.
const INTERNAL_TRAJECTORY_TYPES = new Set([
  1,  // CORTEX_TRAJECTORY_TYPE_USER_MAINLINE
  2,  // CORTEX_TRAJECTORY_TYPE_USER_GRANULAR
  3,  // CORTEX_TRAJECTORY_TYPE_SUPERCOMPLETE
  6,  // CORTEX_TRAJECTORY_TYPE_CHECKPOINT
  11, // CORTEX_TRAJECTORY_TYPE_APPLIER
  12, // CORTEX_TRAJECTORY_TYPE_TOOL_CALL_PROPOSAL
  13, // CORTEX_TRAJECTORY_TYPE_TRAJECTORY_CHOICE
  14, // CORTEX_TRAJECTORY_TYPE_LLM_JUDGE
  16, // CORTEX_TRAJECTORY_TYPE_BRAIN_UPDATE
  20, // CORTEX_TRAJECTORY_TYPE_BROWSER
  21, // CORTEX_TRAJECTORY_TYPE_KNOWLEDGE_GENERATION
  22, // CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION
  23, // CORTEX_TRAJECTORY_TYPE_COMMIT_MESSAGE_GENERATION
]);

// exa.cortex_pb.CortexTrajectorySource (CascadeTrajectorySummary field #20).
const SUBAGENT_TRAJECTORY_SOURCE = 16; // CORTEX_TRAJECTORY_SOURCE_SUBAGENT
const CLI_TRAJECTORY_SOURCE = 17; // CORTEX_TRAJECTORY_SOURCE_CLI
const ASYNC_AUTOMATION_TRAJECTORY_SOURCES = new Set([
  6,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_PRR
  7,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_CF
  8,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_SL
  9,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_PRD
  10, // CORTEX_TRAJECTORY_SOURCE_ASYNC_CM
]);

const TRANSCRIPT_TAIL_BYTES = 65_536;
const STOP_HOOK_DB_FLUSH_WINDOW_MS = 15_000;
const AUTOMATION_SOURCE_PATTERN = /(?:^|[_-])(?:AUTO_CASCADE|AUTOMATION|SCHEDULED?|ASYNC)(?:[_-]|$)/i;
const ANTIGRAVITY_BUNDLE_ID = "com.google.antigravity";
const WIRE_SAFE_ANTIGRAVITY_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function antigravityDesktopPaths(home: string): AntigravityDataPaths {
  const root = path.join(home, ".gemini", "antigravity");
  return {
    root,
    summaryDatabase: path.join(root, "conversation_summaries.db"),
    annotationsDirectory: path.join(root, "annotations"),
    brainDirectory: path.join(root, "brain"),
    hooksConfig: path.join(home, ".gemini", "config", "hooks.json"),
  };
}

export function observeAntigravityDesktopRuntime(
  processes: readonly ProcessRecord[],
): AntigravityRuntimeState {
  const guiProcess = processes.find((candidate) =>
    candidate.command.endsWith("/Antigravity.app/Contents/MacOS/Antigravity"));
  const applicationTarget = guiProcess
    ? applicationTargetForProcess(guiProcess.pid, [...processes])
    : undefined;
  return {
    owner: "Antigravity",
    running: applicationTarget !== undefined,
    launchApplication: "Antigravity",
    ...(applicationTarget ? { applicationTarget } : {}),
  };
}

type AntigravityDbSnapshot = {
  status: string;
  modifiedRaw: string;
  waitingKey: "question" | "permission" | "none";
};

type AntigravityHookKind = "working" | "question" | "idle" | "failure" | "session_start";

type AntigravityHookState = {
  kind: "working" | "question" | "idle";
  observedAt: string;
  acknowledged?: boolean;
  dbAtHook?: AntigravityDbSnapshot;
};

type AntigravityFailureState = {
  observedAt: string;
  acknowledged: boolean;
  sawIdleSinceFailure: boolean;
  dbModifiedAtHook?: string;
};

function classifyAntigravityHook(event: HookSessionEvent): AntigravityHookKind | undefined {
  const status = event.status.trim().toLowerCase();
  if (event.event === "StopFailure") return "failure";
  if (event.event === "PreToolUse" && event.tool === "ask_question" && status === "waiting_for_input") {
    return "question";
  }
  if (event.event === "PreInvocation" || event.event === "PreToolUse" || event.event === "PostToolUse") {
    return "working";
  }
  if (event.event === "Stop") return "idle";
  if (event.event === "SessionStart") return "session_start";
  return undefined;
}

export class AntigravityProvider implements ProviderAdapter {
  readonly id = "antigravity" as const;
  private lastDiscoveryAuthority: ProviderDiscoveryAuthority = "authoritative";
  private lastGoodSessions: DiscoveredProviderSession[] = [];
  private readonly lastDbRowBySession = new Map<string, AntigravityDbSnapshot>();
  private readonly hookStateBySession = new Map<string, AntigravityHookState>();
  private readonly failureBySession = new Map<string, AntigravityFailureState>();
  private cachedHooksConfig?: {
    path: string;
    modifiedMs: number;
    size: number;
    connected: boolean;
  };

  constructor(private readonly environment: ProviderEnvironment) {}

  discoveryAuthority(): ProviderDiscoveryAuthority {
    return this.lastDiscoveryAuthority;
  }

  acknowledgeReady(sessionId: string): void {
    const hookState = this.hookStateBySession.get(sessionId);
    if (hookState?.kind === "idle") {
      hookState.acknowledged = true;
    }
  }

  acknowledgeFailure(sessionId: string): void {
    const failure = this.failureBySession.get(sessionId);
    if (!failure) return;
    failure.acknowledged = true;
  }

  noteHook(event: HookSessionEvent): void {
    if (event.provider !== "antigravity") return;
    const kind = classifyAntigravityHook(event);
    if (!kind) return;
    const dbSnap = this.lastDbRowBySession.get(event.sessionId);
    const observedAt = event.activityAt ?? event.receivedAt;
    if (kind === "failure") {
      this.hookStateBySession.delete(event.sessionId);
      this.failureBySession.set(event.sessionId, {
        observedAt,
        acknowledged: false,
        sawIdleSinceFailure: false,
        ...(dbSnap?.modifiedRaw ? { dbModifiedAtHook: dbSnap.modifiedRaw } : {}),
      });
      return;
    }
    if (kind === "session_start") {
      this.hookStateBySession.delete(event.sessionId);
      return;
    }
    this.failureBySession.delete(event.sessionId);
    this.hookStateBySession.set(event.sessionId, {
      kind,
      observedAt,
      ...(dbSnap ? { dbAtHook: { ...dbSnap } } : {}),
    });
  }

  projectHook(
    existing: DiscoveredProviderSession,
    hook: HookSessionEvent,
  ): DiscoveredProviderSession {
    if (hook.provider !== "antigravity") return existing;
    const kind = classifyAntigravityHook(hook);
    if (!kind) return existing;
    if (kind === "session_start"
      && existing.section === "history" && existing.failureAlert !== true && !existing.attention) {
      return existing;
    }
    if (kind === "idle" && existing.runningAgents) {
      const observedAt = hook.activityAt ?? hook.receivedAt;
      const runningAgents = markRunningAgentsMainReady(existing.runningAgents);
      const next: DiscoveredProviderSession = {
        ...existing,
        section: "working",
        turnState: "working",
        lifecycleStatus: "working",
        runningAgents,
        subtitle: runningAgentsSubtitle(runningAgents),
        updatedAt: observedAt,
        conversationState: "open",
        presence: { state: "open", evidence: "runtime", observedAt },
      };
      delete next.turnId;
      delete next.attention;
      delete next.failureAlert;
      delete next.completionAt;
      delete next.completionUnseen;
      delete next.completionAcknowledged;
      return next;
    }
    const observedAt = hook.activityAt ?? hook.receivedAt;
    const next: DiscoveredProviderSession = {
      ...existing,
      updatedAt: observedAt,
      conversationState: "open",
      presence: { state: "open", evidence: "runtime", observedAt },
    };
    delete next.turnId;
    delete next.attention;
    delete next.failureAlert;
    delete next.completionAt;
    delete next.completionUnseen;
    delete next.completionAcknowledged;

    if (kind === "question") {
      next.section = "needs_you";
      next.turnState = "needs_you";
      next.lifecycleStatus = "needs_you";
      next.subtitle = "Answer required";
      next.attention = { kind: "question", evidence: "current", observedAt };
      if (next.runningAgents) {
        next.runningAgents = clearRunningAgentsMainReady(next.runningAgents);
      }
    } else if (kind === "failure") {
      next.section = "needs_you";
      next.turnState = "needs_you";
      next.lifecycleStatus = "needs_you";
      next.subtitle = "Stopped with an error";
      next.failureAlert = true;
      if (next.runningAgents) {
        next.runningAgents = clearRunningAgentsMainReady(next.runningAgents);
      }
    } else if (kind === "working") {
      next.section = "working";
      next.turnState = "working";
      next.lifecycleStatus = "working";
      if (next.runningAgents) {
        const runningAgents = clearRunningAgentsMainReady(next.runningAgents);
        next.runningAgents = runningAgents;
        next.subtitle = runningAgentsSubtitle(runningAgents);
      } else {
        next.subtitle = "Working in Antigravity";
      }
    } else {
      delete next.runningAgents;
      next.section = "ready";
      next.turnState = "ready";
      next.lifecycleStatus = "ready";
      next.subtitle = "Ready to continue";
      if (kind === "idle") {
        next.completionAt = observedAt;
        if (next.sessionClass !== "automation") next.completionUnseen = true;
      }
    }
    return next;
  }

  async discover(): Promise<DiscoveredProviderSession[]> {
    const paths = antigravityDesktopPaths(this.environment.home);
    const nowDate = this.environment.now();
    const nowMs = nowDate.valueOf();
    const observedAt = nowDate.toISOString();

    if (!await this.environment.stamp(paths.summaryDatabase)) {
      this.lastDiscoveryAuthority = "authoritative";
      this.lastGoodSessions = [];
      return [];
    }

    let processes: ProcessRecord[];
    let rows: unknown[];
    try {
      [processes, rows] = await Promise.all([
        this.environment.processes(),
        this.environment.sqlite(paths.summaryDatabase, ANTIGRAVITY_SUMMARY_SQL),
      ]);
    } catch {
      this.lastDiscoveryAuthority = "unavailable";
      return this.lastGoodSessions.map((session) => unavailablePresence(session, observedAt));
    }

    const runtime = observeAntigravityDesktopRuntime(processes);
    this.lastDiscoveryAuthority = "authoritative";
    if (!runtime.running) {
      this.hookStateBySession.clear();
      this.failureBySession.clear();
    }
    const hooksConnected = runtime.running
      ? await this.areHooksConnected(paths.hooksConfig)
      : false;
    const activeSubagentsByRoot = aggregateActiveSubagents(rows);
    const nextDbRows = new Map<string, AntigravityDbSnapshot>();

    const sessions: DiscoveredProviderSession[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = text(row.conversation_id);
      if (!id) continue;
      if (isSubagentRow(row)) continue;

      const rawSummary = decodeRawSummary(text(row.raw_summary_hex));
      // Some records provide a source only in the summary, independently of type #22.
      if (rawSummary.trajectorySource === CLI_TRAJECTORY_SOURCE) continue;
      const sourceText = text(row.source);
      if (rawSummary.trajectorySource === SUBAGENT_TRAJECTORY_SOURCE
        || sourceText.toUpperCase().includes("SUBAGENT")) {
        continue;
      }
      if (isExcludedTrajectoryType(rawSummary.trajectoryType)) continue;

      const annotation = await readAntigravityAnnotation(this.environment, paths.annotationsDirectory, id);
      const archived = annotation !== undefined
        ? annotation.archived === true
        : number(row.fts_archived) === 1;
      if (archived) continue;

      const activeSubagents = activeSubagentsByRoot.get(id);
      const runningAgents = runtime.running ? activeSubagents : undefined;
      const statusText = text(row.status);
      const modifiedRaw = text(row.last_modified_time);
      const isMainActive = ACTIVE_RUN_STATUSES.has(statusText);
      const isDbActive = runtime.running && (isMainActive || runningAgents !== undefined);
      const hasWaitingSteps = runtime.running && rawSummary.ok && rawSummary.waitingSteps.length > 0;
      const updatedAt = parseTimestamp(row.last_modified_time)
        ?? parseTimestamp(row.last_user_input_time)
        ?? (isDbActive || hasWaitingSteps ? nowDate : undefined);
      if (!updatedAt) continue;

      const automation = isAutomationConversation(sourceText, rawSummary.trajectorySource);
      if (automation && nowMs - updatedAt.valueOf() > this.environment.observedWindowMs) {
        continue;
      }

      const allowTranscriptFallback = !hooksConnected
        && !automation
        && (isDbActive
          || number(row.not_fully_idle) === 1
          || nowMs - updatedAt.valueOf() <= this.environment.observedWindowMs);
      const dbWaitingAttention = runtime.running
        ? await resolveWaitingAttention(
            this.environment,
            paths.brainDirectory,
            id,
            rawSummary,
            allowTranscriptFallback,
          )
        : undefined;

      const dbWaitingKey = dbWaitingAttention ?? "none";
      nextDbRows.set(id, { status: statusText, modifiedRaw, waitingKey: dbWaitingKey });

      const replyIso = iso(updatedAt);
      const replyMs = updatedAt.valueOf();
      const markedAsUnread = annotation?.markedAsUnread === true;
      const isDbTurnFinished = statusText === "CASCADE_RUN_STATUS_IDLE" && activeSubagents === undefined;
      let isActive = isDbActive;
      let isMainIdle = statusText === "CASCADE_RUN_STATUS_IDLE";
      let waitingAttention = dbWaitingAttention;
      let isTurnFinished = isDbTurnFinished;
      let hookReadyOverride = false;
      let acknowledgedStopHook = false;

      const hookState = runtime.running ? this.hookStateBySession.get(id) : undefined;
      if (hookState) {
        const dbMatchesSnapshot = hookState.dbAtHook !== undefined
          && statusText === hookState.dbAtHook.status
          && modifiedRaw === hookState.dbAtHook.modifiedRaw
          && dbWaitingKey === hookState.dbAtHook.waitingKey;
        if (hookState.kind === "working") {
          if (isMainActive && dbWaitingAttention === undefined) {
            this.hookStateBySession.delete(id);
          } else if (dbMatchesSnapshot) {
            isActive = true;
            isMainIdle = false;
            waitingAttention = undefined;
            isTurnFinished = false;
          } else {
            this.hookStateBySession.delete(id);
          }
        } else if (hookState.kind === "question") {
          if (dbWaitingAttention === "question") {
            this.hookStateBySession.delete(id);
          } else if (dbMatchesSnapshot || (isMainActive && dbWaitingAttention === undefined)) {
            waitingAttention = "question";
          } else {
            this.hookStateBySession.delete(id);
          }
        } else if (hookState.kind === "idle") {
          if (isDbTurnFinished) {
            if (hookState.acknowledged && !markedAsUnread) {
              const stopMs = Date.parse(hookState.observedAt);
              if (Number.isFinite(stopMs) && replyMs <= stopMs + STOP_HOOK_DB_FLUSH_WINDOW_MS) {
                acknowledgedStopHook = true;
              }
            }
            this.hookStateBySession.delete(id);
          } else if (activeSubagents !== undefined) {
            if (statusText === "CASCADE_RUN_STATUS_IDLE") {
              this.hookStateBySession.delete(id);
            } else if (dbMatchesSnapshot) {
              isMainIdle = true;
              waitingAttention = undefined;
            } else {
              this.hookStateBySession.delete(id);
            }
          } else if (dbMatchesSnapshot) {
            isActive = false;
            isMainIdle = true;
            waitingAttention = undefined;
            isTurnFinished = true;
            hookReadyOverride = true;
            if (hookState.acknowledged) acknowledgedStopHook = true;
          } else {
            this.hookStateBySession.delete(id);
          }
        }
      }

      let failure = runtime.running && !automation ? this.failureBySession.get(id) : undefined;
      if (failure) {
        if (waitingAttention !== undefined) {
          this.failureBySession.delete(id);
          failure = undefined;
        } else if (isMainActive) {
          if (failure.sawIdleSinceFailure
            || (failure.dbModifiedAtHook !== undefined
              && isStrictlyNewerTimestamp(modifiedRaw, failure.dbModifiedAtHook))) {
            this.failureBySession.delete(id);
            failure = undefined;
          } else if (failure.dbModifiedAtHook === undefined && modifiedRaw) {
            failure.dbModifiedAtHook = modifiedRaw;
          }
        } else {
          failure.sawIdleSinceFailure = true;
        }
      }

      const effectiveReplyIso = hookReadyOverride && hookState ? hookState.observedAt : replyIso;
      const lastUserViewMs = annotation?.lastUserViewTime?.valueOf();
      const isViewed = !markedAsUnread && lastUserViewMs !== undefined && lastUserViewMs >= replyMs;
      const ageMs = nowMs - replyMs;
      const isFreshUnviewed = !markedAsUnread && !isViewed
        && ageMs >= 0 && ageMs <= TRANSCRIPT_STALE_CEILING_MS;
      const isFreshViewed = isViewed
        && ageMs >= 0 && ageMs < TRANSCRIPT_STALE_CEILING_MS;
      const trackCompletion = !automation && failure === undefined
        && waitingAttention === undefined && !isActive && isTurnFinished;
      const isUnopenedCompletion = trackCompletion && (hookReadyOverride || markedAsUnread || isFreshUnviewed);
      const isReady = runtime.running && (isUnopenedCompletion || (trackCompletion && isFreshViewed));
      const turnId = trackCompletion && markedAsUnread
        ? `antigravity:${replyIso}:unread`
        : undefined;
      const hasUnacknowledgedFailure = failure !== undefined && !failure.acknowledged;
      const hasAcknowledgedFailure = failure !== undefined && failure.acknowledged;
      const isLive = hasUnacknowledgedFailure
        || (!hasAcknowledgedFailure && (waitingAttention !== undefined || isActive || isReady));

      const workspace = parseWorkspaces(row.workspace_uris);
      const title = annotation?.title || text(row.title) || undefined;
      const primaryProject = workspace.cwd ? (path.basename(workspace.cwd) || workspace.cwd) : undefined;
      const sidebarProjectName = primaryProject && primaryProject.length <= 256 && !primaryProject.includes("\0")
        ? primaryProject
        : undefined;
      const controlTarget: SessionControlTarget | undefined = runtime.applicationTarget
        ? isSafeConversationId(id)
          && WIRE_SAFE_ANTIGRAVITY_CONVERSATION_ID.test(id)
          && !id.includes("..")
          && runtime.applicationTarget.bundleIdentifier === ANTIGRAVITY_BUNDLE_ID
          ? {
              kind: "antigravity_conversation" as const,
              target: {
                pid: runtime.applicationTarget.pid,
                bundleIdentifier: ANTIGRAVITY_BUNDLE_ID,
                conversationId: id,
                ...(sidebarProjectName ? { projectName: sidebarProjectName } : {}),
              },
            }
          : { kind: "application" as const, target: runtime.applicationTarget }
        : runtime.launchApplication
          ? { kind: "open_application" as const, application: runtime.launchApplication }
          : undefined;

      const resolvedRunningAgents = !hasAcknowledgedFailure && runningAgents
        ? (hasUnacknowledgedFailure || waitingAttention !== undefined || !isMainIdle
          ? clearRunningAgentsMainReady(runningAgents)
          : markRunningAgentsMainReady(runningAgents))
        : undefined;

      sessions.push({
        id,
        provider: this.id,
        ...(title ? { title } : {}),
        subtitle: hasUnacknowledgedFailure
          ? "Stopped with an error"
          : hasAcknowledgedFailure
            ? "Antigravity session failed"
            : waitingAttention === "question"
              ? "Answer required"
              : waitingAttention === "permission"
                ? "Approval required"
                : isActive
                  ? resolvedRunningAgents ? runningAgentsSubtitle(resolvedRunningAgents) : "Working in Antigravity"
                  : "Ready to continue in Antigravity",
        ...(resolvedRunningAgents ? { runningAgents: resolvedRunningAgents } : {}),
        ...(workspace.project ? { project: workspace.project } : {}),
        ...(workspace.cwd ? { cwd: workspace.cwd } : {}),
        owner: runtime.owner,
        section: hasUnacknowledgedFailure
          ? "needs_you"
          : hasAcknowledgedFailure
            ? "history"
            : waitingAttention !== undefined
              ? "needs_you"
              : isActive
                ? "working"
                : isReady
                  ? "ready"
                  : "history",
        updatedAt: effectiveReplyIso,
        ...(turnId ? { turnId } : {}),
        ...(isUnopenedCompletion
          ? {
              completionAt: effectiveReplyIso,
              ...(acknowledgedStopHook ? {} : { completionUnseen: true }),
            }
          : {}),
        ...(trackCompletion && (isViewed || acknowledgedStopHook)
          ? { completionAcknowledged: true }
          : {}),
        ...(failure !== undefined ? { failureAlert: !failure.acknowledged } : {}),
        canOpenOwner: controlTarget !== undefined,
        sessionClass: automation ? "automation" : "interactive",
        conversationState: isLive ? "open" : "unknown",
        turnState: hasUnacknowledgedFailure
          ? "needs_you"
          : hasAcknowledgedFailure
            ? "unknown"
            : waitingAttention !== undefined
              ? "needs_you"
              : isActive
                ? "working"
                : "ready",
        presence: {
          state: isLive ? "open" : "unknown",
          evidence: isLive ? "runtime" : "catalog",
          observedAt,
        },
        ...(failure === undefined && waitingAttention !== undefined
          ? {
              attention: {
                kind: waitingAttention,
                evidence: "current" as const,
                observedAt,
              },
            }
          : {}),
        ...(controlTarget ? { controlTarget } : {}),
      });
    }
    this.lastDbRowBySession.clear();
    for (const [id, snapshot] of nextDbRows) {
      this.lastDbRowBySession.set(id, snapshot);
    }
    for (const id of this.hookStateBySession.keys()) {
      if (!nextDbRows.has(id)) this.hookStateBySession.delete(id);
    }
    for (const id of this.failureBySession.keys()) {
      if (!nextDbRows.has(id)) this.failureBySession.delete(id);
    }
    this.lastGoodSessions = structuredClone(sessions);
    return sessions;
  }

  private async areHooksConnected(hooksConfigPath: string): Promise<boolean> {
    const stamp = await this.environment.stamp(hooksConfigPath);
    if (!stamp) {
      this.cachedHooksConfig = undefined;
      return false;
    }
    const modifiedMs = stamp.modifiedAt.valueOf();
    if (this.cachedHooksConfig
      && this.cachedHooksConfig.path === hooksConfigPath
      && this.cachedHooksConfig.modifiedMs === modifiedMs
      && this.cachedHooksConfig.size === stamp.size) {
      return this.cachedHooksConfig.connected;
    }
    const raw = await this.environment.read(hooksConfigPath, 64 * 1_024);
    const connected = hasConnectedAntigravityHooks(raw);
    this.cachedHooksConfig = {
      path: hooksConfigPath,
      modifiedMs,
      size: stamp.size,
      connected,
    };
    return connected;
  }
}

function hasConnectedAntigravityHooks(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return false;
    const block = parsed["agent-visor"];
    if (!isRecord(block)) return false;
    return JSON.stringify(block).includes("agent-visor-antigravity-state.py");
  } catch {
    return false;
  }
}

function aggregateActiveSubagents(
  rows: readonly unknown[],
): Map<string, NonNullable<DiscoveredProviderSession["runningAgents"]>> {
  const byID = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.conversation_id);
    if (id) byID.set(id, row);
  }

  const counts = new Map<string, number>();
  const namesByRoot = new Map<string, string[]>();

  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.conversation_id);
    if (!id || !isSubagentRow(row)) continue;
    if (isKilledRow(row) || !ACTIVE_RUN_STATUSES.has(text(row.status))) continue;

    const rootID = findRootConversationID(id, row, byID);
    if (!rootID) continue;

    counts.set(rootID, (counts.get(rootID) ?? 0) + 1);
    const agentName = text(row.agent_name);
    if (agentName) {
      const names = namesByRoot.get(rootID) ?? [];
      if (!names.includes(agentName)) names.push(agentName);
      namesByRoot.set(rootID, names);
    }
  }

  const aggregated = new Map<string, NonNullable<DiscoveredProviderSession["runningAgents"]>>();
  for (const [rootID, count] of counts) {
    const description = summarizeAgentNames(namesByRoot.get(rootID) ?? []);
    aggregated.set(rootID, {
      count: Math.min(count, 99),
      ...(description ? { description } : {}),
    });
  }
  return aggregated;
}

function findRootConversationID(
  startID: string,
  startRow: Record<string, unknown>,
  byID: ReadonlyMap<string, Record<string, unknown>>,
): string | undefined {
  const visited = new Set<string>([startID]);
  let parentID = text(startRow.parent_conversation_id);
  while (parentID) {
    if (visited.has(parentID)) return undefined;
    visited.add(parentID);
    const parentRow = byID.get(parentID);
    if (!parentRow) return undefined;
    if (!isSubagentRow(parentRow)) return parentID;
    parentID = text(parentRow.parent_conversation_id);
  }
  return undefined;
}

function summarizeAgentNames(names: readonly string[]): string | undefined {
  let summary = "";
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name) continue;
    if (!summary) {
      summary = name.slice(0, 256).trim();
      continue;
    }
    const candidate = `${summary}, ${name}`;
    if (candidate.length > 256) break;
    summary = candidate;
  }
  return summary || undefined;
}

function isKilledRow(row: Record<string, unknown>): boolean {
  return row.killed === true || (number(row.killed) ?? 0) !== 0;
}

function unavailablePresence(
  session: DiscoveredProviderSession,
  observedAt: string,
): DiscoveredProviderSession {
  const { runningAgents: _clearedRunningAgents, ...withoutRunningAgents } = session;
  return {
    ...withoutRunningAgents,
    ...(isRunningAgentsSubtitle(withoutRunningAgents.subtitle) ? { subtitle: "" } : {}),
    ...(session.attention
      ? {
          attention: {
            ...session.attention,
            evidence: "last_known" as const,
          },
        }
      : {}),
    presence: {
      state: "unknown",
      evidence: "unavailable",
      observedAt,
    },
  };
}

async function resolveWaitingAttention(
  environment: ProviderEnvironment,
  brainDirectory: string,
  conversationId: string,
  summary: DecodedRawSummary,
  allowTranscriptFallback: boolean,
): Promise<"question" | "permission" | undefined> {
  if (summary.ok) {
    if (summary.waitingSteps.length === 0) return undefined;
    if (summary.waitingSteps.includes("question")) return "question";
    if (summary.waitingSteps.includes("unknown")) {
      return await hasUnansweredTranscriptAskQuestion(environment, brainDirectory, conversationId)
        ? "question"
        : "permission";
    }
    return "permission";
  }
  if (!allowTranscriptFallback) return undefined;
  return await hasUnansweredTranscriptAskQuestion(environment, brainDirectory, conversationId)
    ? "question"
    : undefined;
}

async function hasUnansweredTranscriptAskQuestion(
  environment: ProviderEnvironment,
  brainDirectory: string,
  conversationId: string,
): Promise<boolean> {
  if (!isSafeConversationId(conversationId)) return false;
  const transcriptPath = path.join(
    brainDirectory,
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const content = await environment.readHeadTail(transcriptPath, TRANSCRIPT_TAIL_BYTES);
  if (!content) return false;
  return parseUnansweredAskQuestion(content.tail);
}

async function readAntigravityAnnotation(
  environment: ProviderEnvironment,
  annotationsDirectory: string,
  conversationId: string,
): Promise<AntigravityAnnotation | undefined> {
  if (!isSafeConversationId(conversationId)) return undefined;
  const content = await environment.read(
    path.join(annotationsDirectory, `${conversationId}.pbtxt`),
    64 * 1_024,
  );
  if (content === undefined) return undefined;
  return parseAnnotationPbtxt(content);
}

function isSubagentRow(row: Record<string, unknown>): boolean {
  return (number(row.nesting_depth) ?? 0) > 0 || text(row.parent_conversation_id) !== "";
}

function isExcludedTrajectoryType(trajectoryType: number | undefined): boolean {
  return trajectoryType !== undefined && INTERNAL_TRAJECTORY_TYPES.has(trajectoryType);
}

function isAutomationConversation(sourceText: string, trajectorySource: number | undefined): boolean {
  if (trajectorySource !== undefined && ASYNC_AUTOMATION_TRAJECTORY_SOURCES.has(trajectorySource)) {
    return true;
  }
  return sourceText.length > 0 && AUTOMATION_SOURCE_PATTERN.test(sourceText);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
