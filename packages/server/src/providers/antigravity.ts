import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TRANSCRIPT_STALE_CEILING_MS,
  type NativeHelperFocusTarget,
} from "@agent-visor/protocol";
import type {
  DiscoveredProviderSession,
  HookSessionEvent,
  ProviderAdapter,
  ProviderDiscoveryAuthority,
} from "../sessions.js";
import type { ProcessRecord, ProviderEnvironment } from "./environment.js";
import { applicationTargetForProcess, isRecord, iso } from "./shared.js";

export type AntigravityDataPaths = {
  readonly root: string;
  readonly summaryDatabase: string;
  readonly annotationsDirectory: string;
  readonly brainDirectory: string;
};

export type AntigravityRuntimeState = {
  readonly owner: string;
  readonly running: boolean;
  readonly applicationTarget?: NativeHelperFocusTarget;
  readonly launchApplication?: "Antigravity";
};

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
order by c.last_modified_time desc`;

const ACTIVE_RUN_STATUSES = new Set([
  "CASCADE_RUN_STATUS_RUNNING",
  "CASCADE_RUN_STATUS_BUSY",
  "CASCADE_RUN_STATUS_CANCELING",
]);

// Verified against Antigravity's embedded language_server FileDescriptorProto:
// exa.cortex_pb.CortexTrajectoryType (CascadeTrajectorySummary field #22).
const INTERACTIVE_TRAJECTORY_TYPES = new Set([
  0,  // CORTEX_TRAJECTORY_TYPE_UNSPECIFIED
  4,  // CORTEX_TRAJECTORY_TYPE_CASCADE
  17, // CORTEX_TRAJECTORY_TYPE_INTERACTIVE_CASCADE (deprecated)
]);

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
const ASYNC_AUTOMATION_TRAJECTORY_SOURCES = new Set([
  6,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_PRR
  7,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_CF
  8,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_SL
  9,  // CORTEX_TRAJECTORY_SOURCE_ASYNC_PRD
  10, // CORTEX_TRAJECTORY_SOURCE_ASYNC_CM
]);

// exa.cortex_pb.CortexStepType (gemini_coder.Step field #1 inside CascadeTrajectorySummary #8 waiting_steps).
const CORTEX_STEP_TYPE_ASK_QUESTION = 138;
const TRANSCRIPT_TAIL_BYTES = 65_536;

const AUTOMATION_SOURCE_PATTERN = /(?:^|_)(?:AUTO_CASCADE|AUTOMATION|SCHEDULED?|ASYNC)(?:_|$)/i;

export function antigravityDesktopPaths(home: string): AntigravityDataPaths {
  const root = path.join(home, ".gemini", "antigravity");
  return {
    root,
    summaryDatabase: path.join(root, "conversation_summaries.db"),
    annotationsDirectory: path.join(root, "annotations"),
    brainDirectory: path.join(root, "brain"),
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

type AntigravityHookState = {
  kind: "working" | "question" | "idle";
  observedAt: string;
  dbStatusAtHook: string;
  dbModifiedAtHook: string;
  dbWaitingAtHook: "question" | "permission" | "none";
};

type AntigravityFailureState = {
  observedAt: string;
  acknowledged: boolean;
  sawIdleSinceFailure: boolean;
  dbModifiedAtHook: string;
};

export class AntigravityProvider implements ProviderAdapter {
  readonly id = "antigravity" as const;
  private lastDiscoveryAuthority: ProviderDiscoveryAuthority = "authoritative";
  private lastGoodSessions: DiscoveredProviderSession[] = [];
  private readonly lastDbRowBySession = new Map<string, AntigravityDbSnapshot>();
  private readonly hookStateBySession = new Map<string, AntigravityHookState>();
  private readonly failureBySession = new Map<string, AntigravityFailureState>();

  constructor(
    private readonly environment: ProviderEnvironment,
    private readonly resolvePaths: (home: string) => AntigravityDataPaths = antigravityDesktopPaths,
    private readonly observeRuntime: (
      processes: readonly ProcessRecord[],
    ) => AntigravityRuntimeState = observeAntigravityDesktopRuntime,
  ) {}

  discoveryAuthority(): ProviderDiscoveryAuthority {
    return this.lastDiscoveryAuthority;
  }

  acknowledgeFailure(sessionId: string): void {
    const failure = this.failureBySession.get(sessionId);
    if (!failure) return;
    failure.acknowledged = true;
  }

  noteHook(event: HookSessionEvent): void {
    if (event.provider !== "antigravity") return;
    const dbSnap = this.lastDbRowBySession.get(event.sessionId);
    const observedAt = event.activityAt ?? event.receivedAt;
    const status = event.status.trim().toLowerCase();
    const snapshotFields = {
      observedAt,
      dbStatusAtHook: dbSnap?.status ?? "",
      dbModifiedAtHook: dbSnap?.modifiedRaw ?? "",
      dbWaitingAtHook: dbSnap?.waitingKey ?? ("none" as const),
    };
    if (event.event === "StopFailure") {
      this.hookStateBySession.delete(event.sessionId);
      this.failureBySession.set(event.sessionId, {
        observedAt,
        acknowledged: false,
        sawIdleSinceFailure: !dbSnap || !ACTIVE_RUN_STATUSES.has(dbSnap.status),
        dbModifiedAtHook: dbSnap?.modifiedRaw ?? "",
      });
      return;
    }
    if (event.event === "PreToolUse" && event.tool === "ask_question" && status === "waiting_for_input") {
      this.failureBySession.delete(event.sessionId);
      this.hookStateBySession.set(event.sessionId, { kind: "question", ...snapshotFields });
      return;
    }
    if (event.event === "PreInvocation" || event.event === "PreToolUse" || event.event === "PostToolUse") {
      this.failureBySession.delete(event.sessionId);
      this.hookStateBySession.set(event.sessionId, { kind: "working", ...snapshotFields });
      return;
    }
    if (event.event === "Stop") {
      this.failureBySession.delete(event.sessionId);
      this.hookStateBySession.set(event.sessionId, { kind: "idle", ...snapshotFields });
      return;
    }
    if (event.event === "SessionStart") {
      this.hookStateBySession.delete(event.sessionId);
    }
  }

  async discover(): Promise<DiscoveredProviderSession[]> {
    const paths = this.resolvePaths(this.environment.home);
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

    const runtime = this.observeRuntime(processes);
    this.lastDiscoveryAuthority = "authoritative";
    if (!runtime.running) {
      this.hookStateBySession.clear();
      this.failureBySession.clear();
    }
    const activeSubagentsByRoot = aggregateActiveSubagents(rows);
    const nextDbRows = new Map<string, AntigravityDbSnapshot>();

    const sessions: DiscoveredProviderSession[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = text(row.conversation_id);
      if (!id) continue;
      if (isSubagentRow(row)) continue;

      const rawSummary = decodeRawSummary(text(row.raw_summary_hex));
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

      const allowTranscriptFallback = !automation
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

      const isDbTurnFinished = statusText === "CASCADE_RUN_STATUS_IDLE" && activeSubagents === undefined;
      let isActive = isDbActive;
      let waitingAttention = dbWaitingAttention;
      let isTurnFinished = isDbTurnFinished;
      let hookReadyOverride = false;

      const hookState = runtime.running ? this.hookStateBySession.get(id) : undefined;
      if (hookState) {
        const dbMatchesSnapshot = statusText === hookState.dbStatusAtHook
          && modifiedRaw === hookState.dbModifiedAtHook
          && dbWaitingKey === hookState.dbWaitingAtHook;
        if (hookState.kind === "working") {
          if (isDbActive && dbWaitingAttention === undefined) {
            this.hookStateBySession.delete(id);
          } else if (dbMatchesSnapshot) {
            isActive = true;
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
            this.hookStateBySession.delete(id);
          } else if (dbMatchesSnapshot && activeSubagents === undefined) {
            isActive = false;
            waitingAttention = undefined;
            isTurnFinished = true;
            hookReadyOverride = true;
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
        } else if (isDbActive) {
          if (failure.sawIdleSinceFailure || modifiedRaw !== failure.dbModifiedAtHook) {
            this.failureBySession.delete(id);
            failure = undefined;
          }
        } else {
          failure.sawIdleSinceFailure = true;
        }
      }

      const replyIso = iso(updatedAt);
      const replyMs = updatedAt.valueOf();
      const markedAsUnread = annotation?.markedAsUnread === true;
      const lastUserViewMs = annotation?.lastUserViewTime?.valueOf();
      const isViewed = !markedAsUnread && lastUserViewMs !== undefined && lastUserViewMs >= replyMs;
      const ageMs = nowMs - replyMs;
      const isFreshUnviewed = !markedAsUnread && !isViewed
        && ageMs >= 0 && ageMs <= TRANSCRIPT_STALE_CEILING_MS;
      const trackCompletion = !automation && failure === undefined
        && waitingAttention === undefined && !isActive && isTurnFinished;
      const isUnreadCompletion = trackCompletion && (hookReadyOverride || markedAsUnread || isFreshUnviewed);
      const isReady = runtime.running && isUnreadCompletion;
      const turnId = trackCompletion
        ? markedAsUnread ? `antigravity:${replyIso}:unread` : `antigravity:${replyIso}`
        : undefined;
      const hasUnacknowledgedFailure = failure !== undefined && !failure.acknowledged;
      const hasAcknowledgedFailure = failure !== undefined && failure.acknowledged;
      const isLive = hasUnacknowledgedFailure
        || (!hasAcknowledgedFailure && (waitingAttention !== undefined || isActive || isReady));

      const workspace = parseWorkspaces(row.workspace_uris);
      const title = annotation?.title || text(row.title) || undefined;
      const controlTarget = runtime.applicationTarget
        ? { kind: "application" as const, target: runtime.applicationTarget }
        : runtime.launchApplication
          ? { kind: "open_application" as const, application: runtime.launchApplication }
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
                  ? runningAgents ? runningAgentsSubtitle(runningAgents) : "Working in Antigravity"
                  : "Ready to continue in Antigravity",
        ...(failure === undefined && waitingAttention === undefined && runningAgents ? { runningAgents } : {}),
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
        updatedAt: replyIso,
        ...(turnId ? { turnId } : {}),
        ...(isUnreadCompletion ? { completionAt: replyIso, completionUnseen: true } : {}),
        ...(trackCompletion && isViewed ? { completionAcknowledged: true } : {}),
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

function runningAgentsSubtitle(
  agents: NonNullable<DiscoveredProviderSession["runningAgents"]>,
): string {
  const count = `${agents.count} agent${agents.count === 1 ? "" : "s"} running`;
  return agents.description ? `${count} · ${agents.description}` : count;
}

function isKilledRow(row: Record<string, unknown>): boolean {
  return row.killed === true || (number(row.killed) ?? 0) !== 0;
}

function unavailablePresence(
  session: DiscoveredProviderSession,
  observedAt: string,
): DiscoveredProviderSession {
  return {
    ...session,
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

type WaitingStepKind = "question" | "permission" | "unknown";

type DecodedRawSummary = {
  ok: boolean;
  trajectorySource?: number;
  trajectoryType?: number;
  waitingSteps: WaitingStepKind[];
};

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

function parseUnansweredAskQuestion(tail: string): boolean {
  let latestPlanner: { hasAskQuestion: boolean; toolCallCount: number } | undefined;
  let genericSincePlanner = 0;

  for (const rawLine of tail.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") continue;

    if (parsed.type === "USER_INPUT") {
      latestPlanner = undefined;
      genericSincePlanner = 0;
    } else if (parsed.type === "PLANNER_RESPONSE") {
      genericSincePlanner = 0;
      if (parsed.status === "CANCELED") {
        latestPlanner = undefined;
      } else {
        const toolCalls = Array.isArray(parsed.tool_calls)
          ? parsed.tool_calls.filter(isRecord)
          : [];
        latestPlanner = {
          hasAskQuestion: toolCalls.some((call) => call.name === "ask_question"),
          toolCallCount: toolCalls.length,
        };
      }
    } else if (parsed.type === "GENERIC" && latestPlanner !== undefined) {
      genericSincePlanner += 1;
    }
  }

  return latestPlanner !== undefined
    && latestPlanner.hasAskQuestion
    && genericSincePlanner < latestPlanner.toolCallCount;
}

function isSubagentRow(row: Record<string, unknown>): boolean {
  return (number(row.nesting_depth) ?? 0) > 0 || text(row.parent_conversation_id) !== "";
}

function isExcludedTrajectoryType(trajectoryType: number | undefined): boolean {
  if (trajectoryType === undefined) return false;
  return INTERNAL_TRAJECTORY_TYPES.has(trajectoryType)
    || !INTERACTIVE_TRAJECTORY_TYPES.has(trajectoryType);
}

function isAutomationConversation(sourceText: string, trajectorySource: number | undefined): boolean {
  if (trajectorySource !== undefined && ASYNC_AUTOMATION_TRAJECTORY_SOURCES.has(trajectorySource)) {
    return true;
  }
  return sourceText.length > 0 && AUTOMATION_SOURCE_PATTERN.test(sourceText);
}

function decodeRawSummary(hex: string): DecodedRawSummary {
  const unavailable: DecodedRawSummary = { ok: false, waitingSteps: [] };
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return unavailable;
  const buffer = Buffer.from(hex, "hex");
  const result: DecodedRawSummary = { ok: true, waitingSteps: [] };
  let offset = 0;

  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    if (!tag) return unavailable;
    offset = tag.nextOffset;
    const fieldNumberBig = tag.value >> 3n;
    if (fieldNumberBig <= 0n || fieldNumberBig > 536_870_911n) return unavailable;
    const fieldNumber = Number(fieldNumberBig);
    const wireType = Number(tag.value & 7n);

    if (wireType === 0) {
      if (fieldNumber === 8) return unavailable;
      const value = readVarint(buffer, offset);
      if (!value) return unavailable;
      offset = value.nextOffset;
      if (fieldNumber === 20 && value.value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        result.trajectorySource = Number(value.value);
      } else if (fieldNumber === 22 && value.value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        result.trajectoryType = Number(value.value);
      }
    } else if (wireType === 1) {
      if (fieldNumber === 8 || fieldNumber === 20 || fieldNumber === 22) return unavailable;
      if (offset + 8 > buffer.length) return unavailable;
      offset += 8;
    } else if (wireType === 2) {
      if (fieldNumber === 20 || fieldNumber === 22) return unavailable;
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length - length.nextOffset)) return unavailable;
      const endOffset = length.nextOffset + Number(length.value);
      if (fieldNumber === 8) {
        result.waitingSteps.push(decodeWaitingStep(buffer.subarray(length.nextOffset, endOffset)));
      }
      offset = endOffset;
    } else if (wireType === 5) {
      if (fieldNumber === 8 || fieldNumber === 20 || fieldNumber === 22) return unavailable;
      if (offset + 4 > buffer.length) return unavailable;
      offset += 4;
    } else {
      return unavailable;
    }
  }

  return result;
}

function decodeWaitingStep(buffer: Buffer): WaitingStepKind {
  if (buffer.length === 0) return "unknown";
  let offset = 0;
  let stepBuffer: Buffer | undefined;

  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    if (!tag) return "unknown";
    offset = tag.nextOffset;
    const fieldNumberBig = tag.value >> 3n;
    if (fieldNumberBig <= 0n || fieldNumberBig > 536_870_911n) return "unknown";
    const fieldNumber = Number(fieldNumberBig);
    const wireType = Number(tag.value & 7n);

    if (wireType === 0) {
      if (fieldNumber === 1) return "unknown";
      const value = readVarint(buffer, offset);
      if (!value) return "unknown";
      offset = value.nextOffset;
    } else if (wireType === 1) {
      if (fieldNumber === 1 || offset + 8 > buffer.length) return "unknown";
      offset += 8;
    } else if (wireType === 2) {
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length - length.nextOffset)) return "unknown";
      const endOffset = length.nextOffset + Number(length.value);
      if (fieldNumber === 1) stepBuffer = buffer.subarray(length.nextOffset, endOffset);
      offset = endOffset;
    } else if (wireType === 5) {
      if (fieldNumber === 1 || offset + 4 > buffer.length) return "unknown";
      offset += 4;
    } else {
      return "unknown";
    }
  }

  return stepBuffer ? decodeStepType(stepBuffer) : "unknown";
}

function decodeStepType(buffer: Buffer): WaitingStepKind {
  if (buffer.length === 0) return "unknown";
  let offset = 0;
  let stepType: number | undefined;

  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    if (!tag) return "unknown";
    offset = tag.nextOffset;
    const fieldNumberBig = tag.value >> 3n;
    if (fieldNumberBig <= 0n || fieldNumberBig > 536_870_911n) return "unknown";
    const fieldNumber = Number(fieldNumberBig);
    const wireType = Number(tag.value & 7n);

    if (wireType === 0) {
      const value = readVarint(buffer, offset);
      if (!value) return "unknown";
      offset = value.nextOffset;
      if (fieldNumber === 1) {
        if (value.value > BigInt(Number.MAX_SAFE_INTEGER)) return "unknown";
        stepType = Number(value.value);
      }
    } else if (wireType === 1) {
      if (fieldNumber === 1 || offset + 8 > buffer.length) return "unknown";
      offset += 8;
    } else if (wireType === 2) {
      if (fieldNumber === 1) return "unknown";
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length - length.nextOffset)) return "unknown";
      offset = length.nextOffset + Number(length.value);
    } else if (wireType === 5) {
      if (fieldNumber === 1 || offset + 4 > buffer.length) return "unknown";
      offset += 4;
    } else {
      return "unknown";
    }
  }

  if (stepType === undefined || stepType === 0) return "unknown";
  return stepType === CORTEX_STEP_TYPE_ASK_QUESTION ? "question" : "permission";
}

function readVarint(
  buffer: Buffer,
  startOffset: number,
): { value: bigint; nextOffset: number } | undefined {
  let value = 0n;
  let shift = 0n;
  let offset = startOffset;
  for (let count = 0; count < 10 && offset < buffer.length; count += 1) {
    const byte = buffer[offset++]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, nextOffset: offset };
    shift += 7n;
  }
  return undefined;
}

type AntigravityAnnotation = {
  title?: string;
  archived?: boolean;
  lastUserViewTime?: Date;
  markedAsUnread?: boolean;
};

type PbtxtToken =
  | { kind: "punct"; value: string }
  | { kind: "string"; value: string }
  | { kind: "atom"; value: string };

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

function isSafeConversationId(id: string): boolean {
  return id.length > 0
    && id !== "."
    && id !== ".."
    && !id.includes("/")
    && !id.includes("\\")
    && !id.includes("\0");
}

function parseAnnotationPbtxt(source: string): AntigravityAnnotation {
  const tokens = tokenizePbtxt(source);
  let index = 0;
  const result: AntigravityAnnotation = {};

  const peek = (): PbtxtToken | undefined => tokens[index];
  const next = (): PbtxtToken | undefined => tokens[index++];

  const skipComposite = (closeChar: string, depth: number): void => {
    if (depth > 16) {
      index = tokens.length;
      return;
    }
    while (index < tokens.length) {
      const token = next();
      if (!token) return;
      if (token.kind === "punct") {
        if (token.value === closeChar) return;
        if (token.value === "{") skipComposite("}", depth + 1);
        else if (token.value === "<") skipComposite(">", depth + 1);
        else if (token.value === "[") skipComposite("]", depth + 1);
      }
    }
  };

  const readStringValue = (): string | undefined => {
    const first = peek();
    if (first?.kind !== "string") return undefined;
    let combined = "";
    while (peek()?.kind === "string") {
      combined += (next() as { kind: "string"; value: string }).value;
    }
    return combined;
  };

  const readBoolValue = (): boolean | undefined => {
    const value = peek();
    if (value?.kind !== "atom") {
      skipValue();
      return undefined;
    }
    next();
    if (value.value === "true" || value.value === "1") return true;
    if (value.value === "false" || value.value === "0") return false;
    return undefined;
  };

  const readTimestampMessage = (): Date | undefined => {
    const open = peek();
    if (open?.kind !== "punct" || (open.value !== "{" && open.value !== "<")) {
      skipValue();
      return undefined;
    }
    const closeChar = open.value === "{" ? "}" : ">";
    next();
    let seconds: number | undefined;
    let nanos: number | undefined;
    let invalid = false;

    while (index < tokens.length) {
      const token = next();
      if (!token) break;
      if (token.kind === "punct") {
        if (token.value === closeChar) break;
        if (token.value === "," || token.value === ";") continue;
        if (token.value === "{") skipComposite("}", 1);
        else if (token.value === "<") skipComposite(">", 1);
        else if (token.value === "[") skipComposite("]", 1);
        continue;
      }
      if (token.kind !== "atom") continue;
      const subField = token.value;
      if (peek()?.kind === "punct" && peek()?.value === ":") next();
      if (subField === "seconds" || subField === "nanos") {
        const value = peek();
        if (value?.kind === "atom" && /^\d+$/.test(value.value)) {
          next();
          const parsed = Number(value.value);
          if (subField === "seconds") seconds = parsed;
          else nanos = parsed;
        } else {
          invalid = true;
          skipValue();
        }
      } else {
        skipValue();
      }
      if (peek()?.kind === "punct" && (peek()?.value === "," || peek()?.value === ";")) next();
    }

    if (invalid || seconds === undefined || seconds <= 0 || !Number.isSafeInteger(seconds)) {
      return undefined;
    }
    const validNanos = nanos ?? 0;
    if (!Number.isSafeInteger(validNanos) || validNanos < 0 || validNanos >= 1_000_000_000) {
      return undefined;
    }
    const ms = seconds * 1_000 + Math.floor(validNanos / 1_000_000);
    const date = new Date(ms);
    if (Number.isNaN(date.valueOf()) || date.getUTCFullYear() <= 1) return undefined;
    return date;
  };

  const skipValue = (): void => {
    const token = peek();
    if (!token) return;
    if (token.kind === "string") {
      readStringValue();
      return;
    }
    if (token.kind === "punct") {
      if (token.value === "{") { next(); skipComposite("}", 1); return; }
      if (token.value === "<") { next(); skipComposite(">", 1); return; }
      if (token.value === "[") { next(); skipComposite("]", 1); return; }
      if (token.value === "}" || token.value === ">" || token.value === "]") return;
    }
    next();
  };

  while (index < tokens.length) {
    const token = next();
    if (!token) break;
    if (token.kind === "punct" && (token.value === "," || token.value === ";")) continue;
    if (token.kind !== "atom") {
      if (token.kind === "punct") {
        if (token.value === "{") skipComposite("}", 1);
        else if (token.value === "<") skipComposite(">", 1);
        else if (token.value === "[") skipComposite("]", 1);
      }
      continue;
    }
    const fieldName = token.value;
    if (peek()?.kind === "punct" && peek()?.value === ":") next();

    if (fieldName === "title") {
      const parsed = readStringValue();
      if (parsed !== undefined) {
        const trimmed = parsed.trim();
        if (trimmed) result.title = trimmed;
      } else {
        skipValue();
      }
    } else if (fieldName === "archived") {
      const parsed = readBoolValue();
      if (parsed !== undefined) result.archived = parsed;
    } else if (fieldName === "marked_as_unread") {
      const parsed = readBoolValue();
      if (parsed !== undefined) result.markedAsUnread = parsed;
    } else if (fieldName === "last_user_view_time") {
      const parsed = readTimestampMessage();
      if (parsed !== undefined) result.lastUserViewTime = parsed;
    } else {
      skipValue();
    }

    if (peek()?.kind === "punct" && (peek()?.value === "," || peek()?.value === ";")) next();
  }

  return result;
}

function tokenizePbtxt(source: string): PbtxtToken[] {
  const tokens: PbtxtToken[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === ":" || ch === "{" || ch === "}" || ch === "<" || ch === ">"
      || ch === "[" || ch === "]" || ch === "," || ch === ";") {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const parsed = readPbtxtString(source, i);
      tokens.push({ kind: "string", value: parsed.value });
      i = parsed.nextIndex;
      continue;
    }
    const start = i;
    while (i < source.length) {
      const c = source[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "#"
        || c === ":" || c === "{" || c === "}" || c === "<" || c === ">"
        || c === "[" || c === "]" || c === "," || c === ";" || c === "\"" || c === "'") {
        break;
      }
      i += 1;
    }
    tokens.push({ kind: "atom", value: source.slice(start, i) });
  }
  return tokens;
}

function readPbtxtString(source: string, startIndex: number): { value: string; nextIndex: number } {
  const quote = source[startIndex]!;
  let i = startIndex + 1;
  const bytes: number[] = [];

  const pushUtf8 = (str: string) => {
    for (const byte of Buffer.from(str, "utf8")) bytes.push(byte);
  };

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === quote) {
      return { value: Buffer.from(bytes).toString("utf8"), nextIndex: i + 1 };
    }
    if (ch === "\\" && i + 1 < source.length) {
      const esc = source[i + 1]!;
      i += 2;
      if (esc === "n") bytes.push(0x0a);
      else if (esc === "r") bytes.push(0x0d);
      else if (esc === "t") bytes.push(0x09);
      else if (esc === "\\") bytes.push(0x5c);
      else if (esc === "\"") bytes.push(0x22);
      else if (esc === "'") bytes.push(0x27);
      else if (esc === "a") bytes.push(0x07);
      else if (esc === "b") bytes.push(0x08);
      else if (esc === "f") bytes.push(0x0c);
      else if (esc === "v") bytes.push(0x0b);
      else if (esc === "?") bytes.push(0x3f);
      else if (esc === "x" || esc === "X") {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(source.slice(i))?.[0];
        if (hex) {
          bytes.push(parseInt(hex, 16) & 0xff);
          i += hex.length;
        }
      } else if (esc >= "0" && esc <= "7") {
        let oct = esc;
        while (oct.length < 3 && i < source.length && source[i]! >= "0" && source[i]! <= "7") {
          oct += source[i]!;
          i += 1;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else if (esc === "u" || esc === "U") {
        const expectedLen = esc === "u" ? 4 : 8;
        const hex = source.slice(i, i + expectedLen);
        if (hex.length === expectedLen && /^[0-9a-fA-F]+$/.test(hex)) {
          const codePoint = parseInt(hex, 16);
          if (codePoint <= 0x10ffff) {
            pushUtf8(String.fromCodePoint(codePoint));
            i += expectedLen;
          }
        }
      } else {
        pushUtf8(esc);
      }
      continue;
    }
    const codePoint = source.codePointAt(i);
    if (codePoint !== undefined && codePoint > 0xffff) {
      pushUtf8(source.slice(i, i + 2));
      i += 2;
    } else {
      pushUtf8(ch);
      i += 1;
    }
  }
  return { value: Buffer.from(bytes).toString("utf8"), nextIndex: i };
}

function parseWorkspaces(value: unknown): { cwd?: string; project?: string } {
  const raw = text(value);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const folders: string[] = [];
    for (const item of parsed) {
      const folder = decodeWorkspaceURI(item);
      if (folder && !folders.includes(folder)) folders.push(folder);
    }
    const first = folders[0];
    if (!first) return {};
    const name = path.basename(first) || first;
    return {
      cwd: first,
      project: folders.length > 1 ? `${name} +${folders.length - 1}` : name,
    };
  } catch {
    return {};
  }
}

function decodeWorkspaceURI(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("file://")) {
    try {
      const filePath = fileURLToPath(trimmed);
      return normalizeFolderPath(filePath);
    } catch {
      return undefined;
    }
  }
  if (path.isAbsolute(trimmed)) return normalizeFolderPath(trimmed);
  return undefined;
}

function normalizeFolderPath(value: string): string {
  const resolved = path.resolve(value);
  return resolved === "/" ? "/" : resolved.replace(/\/+$/, "");
}

function parseTimestamp(value: unknown): Date | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const yearMatch = /^(\d{4})-/.exec(raw);
  if (yearMatch && Number(yearMatch[1]) <= 1) return undefined;
  const normalized = raw
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, "$1T$2")
    .replace(/ ([+-]\d{2})(\d{2})(?: [A-Z]+)?$/, "$1:$2");
  const date = new Date(normalized);
  if (Number.isNaN(date.valueOf()) || date.getUTCFullYear() <= 1) return undefined;
  return date;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
