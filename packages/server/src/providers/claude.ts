import { realpathSync } from "node:fs";
import path from "node:path";
import { navigationStep, type FocusFailureReason } from "../navigation-diagnostics.js";
import { verifiedTerminalRoute } from "../session-state.js";
import {
  TRANSCRIPT_STALE_CEILING_MS,
  type HistoryRepairSelection,
  type NativeHelperGhosttyResumeDispatch,
  type NativeHelperTerminalTarget,
} from "@agent-visor/protocol";
import type {
  ProviderAdapter,
  DiscoveredProviderSession,
  ProviderDiscoveryAuthority,
  RetainedHistoryOriginLookup,
  PreviouslyObservedSessionLookup,
} from "../sessions.js";
import type {
  RetainedHistoryRecord,
  RetainedHistoryResumeCapability,
  RetainedHistoryResumeUnavailableReason,
} from "../retained-history.js";
import type {
  ResumeLiveness,
  ResumeReconciliation,
  ResumeRepairValidation,
  ResumeTargetResult,
  ResumeWorkingDirectoryValidation,
} from "../resume.js";
import type { FileStamp, ProcessRecord, ProviderEnvironment } from "./environment.js";
import {
  trustedClaudeExecutableCandidates,
  type ClaudeAgentInventoryResult,
  type ClaudeAgentInventoryRow,
} from "./claude-agent-inventory.js";
import { isVSCodeBundle } from "../vscode-claude-tab.js";
import { cursorClaudeTab, restoredCursorClaudeTabs } from "./cursor-claude-tab.js";
import { ClaudeDesktopSessions } from "./claude-desktop.js";
import { resolveClaudePresence, type ClaudePresenceReport } from "./claude-presence.js";
import { ClaudeResumeAdapter } from "./claude-resume.js";
import type { HerdrSurfaceTarget } from "./herdr.js";
export type { ClaudePresenceReport } from "./claude-presence.js";
import {
  applicationTargetForProcess, clearRunningAgentsMainReady, isRecord, iso,
  markRunningAgentsMainReady, ownerForProcess, processInstanceToken,
  runningAgentsSubtitle, terminalTargetForProcess,
} from "./shared.js";

const terminalStatuses = new Set([
  "ended", "exited", "closed", "deactivated", "inactive", "stopped", "terminated",
]);

// Claude session metadata distinguishes an active turn from a session that is
// waiting for the next prompt. Keep this allowlist narrow: an unfamiliar
// status must not make a live terminal writable just because its process is
// present.
const readyStatuses = new Set([
  "idle", "ready", "waiting", "waiting_for_input", "awaiting_input",
]);
const knownInventoryStates = new Set(["working", "blocked", "done", "failed", "stopped"]);
const removedConversationRetentionMs = TRANSCRIPT_STALE_CEILING_MS;
const runningAgentQuietMs = 2 * 60 * 60 * 1_000;
const maxRemovedConversationIds = 512;

type TranscriptSummary = {
  customTitle: string;
  aiTitle?: string;
  firstUser: string;
  completed: boolean;
  activityAt?: string;
  lifecycle?: DiscoveredProviderSession["claudeLifecycle"];
};
const emptySummary: TranscriptSummary = { customTitle: "", firstUser: "", completed: false };

type InventorySnapshot = {
  rows: readonly ClaudeAgentInventoryRow[];
  authoritative: boolean;
  observedAt: number;
};
type InventoryRead = {
  snapshot?: InventorySnapshot;
  mode: "canonical" | "blocked" | "legacy";
  /** A failed/unsupported read can retain a last-good snapshot during grace. */
  outage: boolean;
};

type BackgroundMetadata = {
  sessionID?: string;
  process?: ProcessRecord;
  status?: string;
  metadataPath?: string;
};

type FailureLifecycle = {
  state: string;
  alert: boolean;
  acknowledged: boolean;
};

type LifecycleObservation = {
  session: DiscoveredProviderSession;
  metadataPath?: string;
  jobPath?: string;
  stop: () => void;
  reading: boolean;
  dirty: boolean;
  needsRebind?: boolean;
};

export class ClaudeProvider implements ProviderAdapter {
  readonly id = "claude_code" as const;
  private readonly summaries = new Map<string, {
    stamp?: { size: number; modifiedAt: number };
    summary: TranscriptSummary;
  }>();
  private readonly desktopSessions: ClaudeDesktopSessions;
  private readonly knownDesktop = new Map<string, DiscoveredProviderSession>();
  private retainedHistoryOriginLookup?: RetainedHistoryOriginLookup;
  private previouslyObservedSessionLookup?: PreviouslyObservedSessionLookup;
  private desktopApplication?: { pid: number; profile: "Claude" | "Claude-3p"; processStartToken?: string };
  private hiddenSessionIdsForPublication: ReadonlySet<string> = new Set();
  /** In-memory lifecycle evidence keeps startup failures quiet and watched failures actionable. */
  private readonly failureLifecycleBySession = new Map<string, FailureLifecycle>();
  private inventoryBackgroundIds: ReadonlySet<string> = new Set();
  /** Tombstones suppress late hooks until a fresh row or interactive record proves reuse. */
  private removedConversationIds: ReadonlyMap<string, number> = new Map();
  private restoredCursorFocus = new Map<string, DiscoveredProviderSession>();
  /** Start of the Claude process that owns each interactive conversation's subagents. */
  private readonly agentProcessStarts = new Map<string, Date>();
  private interactiveFocus = new Map<string, { session: DiscoveredProviderSession; metadataPath: string }>();
  private lastDiscoveryAuthority: ProviderDiscoveryAuthority = "authoritative";
  private readonly resumeAdapter: ClaudeResumeAdapter;
  private lifecycleRevision = 0;
  private closed = false;
  private readonly observations = new Map<string, LifecycleObservation>();
  private readonly lifecycleListeners = new Set<(session: DiscoveredProviderSession) => void>();

  constructor(
    private readonly environment: ProviderEnvironment,
    private readonly reportPresence?: (report: ClaudePresenceReport) => void,
  ) {
    this.desktopSessions = new ClaudeDesktopSessions(environment);
    this.resumeAdapter = new ClaudeResumeAdapter(
      environment,
      () => this.discoverFreshForResume(),
      () => this.discoveryAuthority(),
    );
  }

  setRetainedHistoryOriginLookup(lookup: RetainedHistoryOriginLookup): void {
    this.retainedHistoryOriginLookup = lookup;
  }

  setPreviouslyObservedSessionLookup(lookup: PreviouslyObservedSessionLookup): void {
    this.previouslyObservedSessionLookup = lookup;
  }

  /** Explicit cold resume gets a bounded authoritative process snapshot.
   * An empty fallback from an ambient scan is never treated as stopped. */
  private async discoverFreshForResume(): Promise<DiscoveredProviderSession[] | undefined> {
    const inventory = this.environment.processesFreshInventory
      ? await this.environment.processesFreshInventory()
      : undefined;
    if (!inventory || inventory.state !== "authoritative") {
      this.lastDiscoveryAuthority = "unavailable";
      return undefined;
    }
    return this.discover(true, inventory.processes);
  }

  resumeLiveness(record: RetainedHistoryRecord): Promise<ResumeLiveness> {
    return this.resumeAdapter.resumeLiveness(record);
  }

  resumeTarget(record: RetainedHistoryRecord, attemptId: string, nonce: string): ResumeTargetResult {
    return this.resumeAdapter.resumeTarget(record, attemptId, nonce);
  }

  validateRepair(record: RetainedHistoryRecord, selection: HistoryRepairSelection): ResumeRepairValidation {
    return this.resumeAdapter.validateRepair(record, selection);
  }

  validateWorkingDirectory(
    record: RetainedHistoryRecord,
    candidateCwd: string,
  ): Promise<ResumeWorkingDirectoryValidation> {
    return this.resumeAdapter.validateWorkingDirectory(record, candidateCwd);
  }

  reconcileResume(
    record: RetainedHistoryRecord,
    dispatch: NativeHelperGhosttyResumeDispatch,
  ): Promise<ResumeReconciliation> {
    return this.resumeAdapter.reconcileResume(record, dispatch);
  }

  async discover(forceInventory = false, processOverride?: ProcessRecord[]): Promise<DiscoveredProviderSession[]> {
    const lifecycleRevision = this.lifecycleRevision;
    const directory = path.join(this.environment.home, ".claude", "sessions");
    const processes = processOverride ?? (forceInventory && this.environment.processesFresh
      ? await this.environment.processesFresh()
      : await this.environment.processes());
    const byPID = new Map(processes.map((process) => [process.pid, process]));
    const inventoryRead = await this.readInventory(forceInventory);
    const inventory = inventoryRead.snapshot;
    this.lastDiscoveryAuthority = inventoryRead.outage
      || (inventory !== undefined && !inventory.authoritative)
      ? "unavailable" : "authoritative";
    const inventoryMode = inventoryRead.mode === "canonical" || inventoryRead.mode === "blocked";
    const inventoryRows = new Map(
      (inventory?.rows ?? []).flatMap((row) =>
        isUsableInventoryBackground(row)
          ? [[row.id!.toLowerCase(), row] as const] : []),
    );
    const backgroundMetadata = new Map<string, BackgroundMetadata>();
    const herdrAttachments = new Map<string, HerdrSurfaceTarget | undefined>();
    const hiddenInventoryJobs = new Set<string>();
    const resumedJobSessionIds = new Set<string>();
    const resolvedClaudeExecutable = this.environment.claudeExecutable
      ? await this.environment.claudeExecutable()
      : undefined;
    const claudeExecutable = inventoryMode ? resolvedClaudeExecutable : undefined;
    const results: DiscoveredProviderSession[] = [];
    const transcripts = new Set<string>();
    const desktopProfiles = new Map<string, ReturnType<ClaudeDesktopSessions["read"]>>();
    const spares = new Set<string>();
    const interactiveSessionIds = new Set<string>();
    const interactiveMetadata = new Map<string, string>();
    const parkedSessionIds = new Set<string>();
    const parkedGhosttyApplications = new Map<number, string | undefined>();
    const interactiveRows = new Map<
      string,
      { row: DiscoveredProviderSession; startedAt: number; mainTurnState: "working" | "ready" | "unknown" }
    >();

    // An attach client need not publish session metadata. Discover the
    // terminal frontend independently; only a current view can expose a job.
    for (const process of processes) {
      if (!process.tty || !isClaudeCommand(process.command, this.environment.home)) continue;
      let ancestor: ProcessRecord | undefined = process;
      const visited = new Set<number>();
      while (ancestor && !visited.has(ancestor.pid)) {
        visited.add(ancestor.pid);
        if (ancestor.command.endsWith("/Ghostty.app/Contents/MacOS/ghostty")) {
          if (!parkedGhosttyApplications.has(ancestor.pid)) {
            parkedGhosttyApplications.set(ancestor.pid, ancestor.processStartToken
              ?? processInstanceToken(ancestor.pid, await this.environment.processStartedAt(ancestor.pid)));
          }
          break;
        }
        ancestor = byPID.get(ancestor.parentPID);
      }
    }

    for (const file of await this.environment.directory(directory)) {
      const match = /^(\d+)\.json$/.exec(file);
      if (!match) continue;
      const pid = Number(match[1]);
      const process = byPID.get(pid);
      if (!process) continue;
      const metadataPath = path.join(directory, file);
      const raw = await this.environment.read(metadataPath, 256 * 1_024);
      if (!raw) continue;

      let metadata: unknown;
      try { metadata = JSON.parse(raw); } catch { continue; }
      if (!isRecord(metadata)) continue;
      const sessionID = string(metadata.sessionId);
      const cwd = string(metadata.cwd);
      const kind = string(metadata.kind);
      const jobId = string(metadata.jobId).toLowerCase();
      const entrypoint = string(metadata.entrypoint).toLowerCase();
      const status = string(metadata.status).toLowerCase();
      // The Claude daemon pre-warms an idle worker for the next background
      // job. It has no conversation until claimed, when Claude drops the flag.
      if (metadata.spare === true) {
        if (sessionID) spares.add(sessionID);
        if (jobId) hiddenInventoryJobs.add(jobId);
        for (const row of inventoryRows.values()) {
          if (row.sessionId?.toLowerCase() === sessionID.toLowerCase() && row.id) {
            hiddenInventoryJobs.add(row.id.toLowerCase());
          }
        }
        continue;
      }
      // The inventory is the canonical source for background jobs. Session
      // metadata can lag, omit a PID, or retain launcher details that no
      // longer describe the worker, so only retain it as enrichment.
      if (inventoryMode && kind === "bg") {
        const row = inventoryRows.get(jobId);
        if (row && !isInternalBackgroundMetadata(entrypoint, cwd)) {
          backgroundMetadata.set(row.id!, {
            ...(fullSessionID(sessionID) ? { sessionID: fullSessionID(sessionID) } : {}),
            process,
            status,
            metadataPath,
          });
          continue;
        }
        // A stale last-good snapshot must not veto a newly observable legacy
        // background route; a complete empty/fresh snapshot and a blocked
        // nondefault root remain fail-closed.
        if (inventoryRead.mode === "blocked" || inventory?.authoritative !== false) continue;
      }
      if (!sessionID || !cwd || (kind !== "interactive" && kind !== "bg")) continue;
      if (entrypoint.startsWith("sdk") || terminalStatuses.has(status)) continue;
      if (cwd.includes(".claude-mem") || cwd.includes("observer-sessions")) continue;
      // A parked host can show either overview or an attached background job.
      // Its own UUID/parkedJobId do not identify that displayed conversation.
      if (kind === "interactive" && metadata.parkedJobId !== undefined) {
        parkedSessionIds.add(sessionID);
        const owner = ownerForProcess(pid, processes);
        if (inventory?.authoritative && !inventoryRead.outage && (owner === "Herdr" || owner === "Unknown")) {
          const attachment = await this.environment.herdrClaudeAttachment?.(pid, cwd).catch(() => undefined);
          const displayedID = fullSessionID(attachment?.sessionId);
          if (attachment && displayedID && [...inventoryRows.values()].some(row =>
            fullSessionID(row.sessionId) === displayedID && row.cwd === cwd)) {
            // Multiple frontends for one UUID are ambiguous; never let directory iteration choose a pane.
            herdrAttachments.set(displayedID, herdrAttachments.has(displayedID) ? undefined : attachment);
          }
        }
        continue;
      }
      const backgroundTarget = kind === "bg"
        ? claudeBackgroundTarget(process, byPID, sessionID, string(metadata.jobId), cwd, entrypoint, this.environment.home)
        : undefined;
      if (kind === "bg" ? !backgroundTarget
        : !isClaudeCommand(process.command, this.environment.home)) continue;

      const transcript = claudeTranscriptPath(this.environment.home, sessionID, cwd);
      transcripts.add(transcript);
      const transcriptStamp = await this.environment.stamp(transcript);
      if (!process.tty && entrypoint.includes("vscode")) {
        if (!transcriptStamp
          || this.environment.now().valueOf() - transcriptStamp.modifiedAt.valueOf()
            > this.environment.observedWindowMs) continue;
      }
      const metadataStamp = await this.environment.stamp(metadataPath);
      const summary = await this.transcriptSummary(transcript, transcriptStamp);
      const applicationTarget = applicationTargetForProcess(process.pid, processes);
      // Cursor's Claude extension reports the same entrypoint as VS Code's.
      const vscodeApplication = applicationTarget && isVSCodeBundle(applicationTarget.bundleIdentifier)
        ? { pid: applicationTarget.pid, bundleIdentifier: applicationTarget.bundleIdentifier } : undefined;
      let owner = process.tty
        ? ownerForProcess(pid, processes)
        : entrypoint.includes("vscode") ? vscodeApplication ? "VS Code" : "Cursor" : "Claude";
      const processStartedAt = await this.environment.processStartedAt(pid);
      const processStartToken = processInstanceToken(pid, processStartedAt);
      // A restarted Cursor tab can leave the previous Claude process alive for
      // the same conversation. Only the newest process describes it now.
      const startedAtMs = processStartedAt?.valueOf() ?? 0;
      const claimed = kind === "interactive" ? interactiveRows.get(sessionID) : undefined;
      if (claimed && claimed.startedAt >= startedAtMs) continue;
      // Claude's status file can say idle after the main reply while subagents
      // still work, and their results will resume the conversation.
      const agents = kind === "interactive" ? await this.runningAgents(transcript, processStartedAt) : undefined;
      if (kind === "interactive" && processStartedAt) this.agentProcessStarts.set(sessionID, processStartedAt);
      const herdrTarget = kind === "interactive" && (owner === "Herdr" || owner === "Unknown")
        ? await this.environment.herdrSurface?.(pid, sessionID, cwd) : undefined;
      if (herdrTarget) owner = "Herdr";
      const cmuxTarget = kind === "interactive" && owner === "cmux"
        ? await this.environment.cmuxSurface?.(pid, sessionID, cwd) : undefined;
      // A background worker's tty is a private daemon PTY, not a visible
      // terminal tab. It must be attached through Claude's CLI instead.
      const terminalTarget = kind === "interactive" ? terminalTargetForProcess(
        process,
        cwd,
        processes,
        processStartToken,
      ) : undefined;
      // Direct Ghostty navigation rechecks this exact process's Claude record.
      // A hidden/custom-titled tab need not expose an Accessibility footer.
      const canonicalSessionId = fullSessionID(sessionID);
      if (terminalTarget?.application === "Ghostty" && canonicalSessionId) {
        terminalTarget.claudeSessionId = canonicalSessionId;
      }
      const desktopProfile = !terminalTarget && applicationTarget?.bundleIdentifier === "com.anthropic.claudefordesktop"
        ? entrypoint === "claude-desktop-3p" ? "Claude-3p"
          : entrypoint === "claude-desktop" ? "Claude" : undefined
        : undefined;
      if (desktopProfile && !desktopProfiles.has(desktopProfile)) {
        desktopProfiles.set(desktopProfile, this.desktopSessions.read(desktopProfile));
      }
      const desktopSession = desktopProfile
        ? (await desktopProfiles.get(desktopProfile))?.get(sessionID) : undefined;
      const metadataName = string(metadata.name);
      // The extension persists its conversation title separately from the worker name.
      const extensionTitle = !process.tty && entrypoint === "claude-vscode"
        && (metadata.nameSource === "derived" || !metadataName) ? summary.aiTitle : undefined;
      const title = desktopSession?.title || summary.customTitle || extensionTitle
        || (backgroundTarget && (!metadataName || metadataName === backgroundTarget.jobId)
          ? `Claude Code · ${backgroundTarget.jobId}` : metadataName)
        || summary.firstUser;
      const desktopTranscript = !process.tty && entrypoint.startsWith("claude-desktop");
      const mainTurnState = status === "busy"
        ? "working" as const
        : readyStatuses.has(status) ? "ready" as const
        : !status && desktopTranscript
          ? summary.lifecycle?.phase ?? (summary.completed ? "ready" as const : "unknown" as const)
          : "unknown" as const;
      const resolvedAgents = agents
        ? (mainTurnState === "ready"
          ? markRunningAgentsMainReady(agents)
          : clearRunningAgentsMainReady(agents))
        : undefined;
      const turnState = mainTurnState === "working" || resolvedAgents
        ? "working" as const
        : mainTurnState;
      const claudeLifecycle = desktopTranscript && summary.lifecycle?.phase === turnState
        ? summary.lifecycle : metadataStamp && (turnState === "working" || turnState === "ready")
          ? { phase: turnState, observedAt: metadataStamp.modifiedAt.toISOString() } : undefined;
      const completionAt = turnState === "ready" && summary.lifecycle?.phase === "ready"
        ? summary.lifecycle.observedAt : undefined;
      const metadataStartedAt = typeof metadata.startedAt === "number" ? new Date(metadata.startedAt) : undefined;
      const idleActivityAt = summary.activityAt
        ?? (metadataStartedAt && Number.isFinite(metadataStartedAt.valueOf())
          ? metadataStartedAt.toISOString() : processStartedAt?.toISOString());
      const section = turnState === "unknown" ? "history" as const : turnState;
      const attached = backgroundTarget
        ? await attachedTerminalTarget(backgroundTarget.jobId, backgroundTarget.cwd, processes, this.environment)
        : undefined;
      const controlTarget = herdrTarget ? { kind: "herdr_surface" as const, target: herdrTarget }
        : owner === "Herdr" || owner === "Unknown" ? undefined : backgroundTarget
        ? { kind: "claude_background" as const, target: { ...backgroundTarget, ...(attached ? { attached } : {}) } }
        : cmuxTarget ? { kind: "cmux_surface" as const, target: cmuxTarget }
        : terminalTarget
        ? { kind: "terminal" as const, target: terminalTarget }
        : desktopSession ? { kind: "url" as const, url: desktopSession.url }
        : !process.tty && entrypoint === "claude-vscode"
          && applicationTarget?.bundleIdentifier === "com.todesktop.230313mzl4w4u92"
          ? { kind: "cursor_claude_tab" as const, pid: applicationTarget.pid, workerPID: pid, processStartToken }
        : !process.tty && entrypoint === "claude-vscode" && vscodeApplication && processStartToken
          ? { kind: "vscode_claude_tab" as const, target: { ...vscodeApplication, workerPID: pid, processStartToken } }
        : applicationTarget ? { kind: "application" as const, target: applicationTarget } : undefined;
      const resumeEvidence = kind === "interactive" && terminalTarget?.application === "Ghostty"
        ? await claudeResumeEvidence(
          this.environment,
          sessionID,
          transcriptStamp !== undefined,
          pid,
          processStartToken,
        )
        : undefined;

      if (claimed) results.splice(results.indexOf(claimed.row), 1);
      const row: DiscoveredProviderSession = {
        id: sessionID,
        provider: "claude_code",
        title: title || undefined,
        subtitle: turnState === "working" ? resolvedAgents ? runningAgentsSubtitle(resolvedAgents) : "Claude Code is working"
          : turnState === "ready" ? "Ready to continue" : "Check Claude for current status",
        ...(resolvedAgents ? { runningAgents: resolvedAgents } : {}),
        cwd,
        owner,
        section,
        // Metadata can prove idle after local commands, while the transcript
        // still ends with user input. Keep its activity time even when its
        // lifecycle does not override the live metadata status.
        updatedAt: completionAt
          ?? (turnState === "ready" ? idleActivityAt : claudeLifecycle?.observedAt)
          ?? iso(transcriptStamp?.modifiedAt ?? metadataStamp?.modifiedAt ?? this.environment.now()),
        canOpenOwner: controlTarget !== undefined,
        sessionClass: terminalTarget || backgroundTarget || owner === "Herdr" ? "terminal" : "interactive",
        ...(kind === "bg" ? { ambientEligible: false } : {}),
        // The interactive metadata/process binding is exact conversation
        // frontend evidence. It is intentionally separate from provider
        // lifetime and from the current turn/route projection.
        presence: {
          state: "open",
          evidence: "frontend",
          observedAt: this.environment.now().toISOString(),
        },
        conversationState: "open",
        turnState,
        ...(claudeLifecycle ? { claudeLifecycle } : {}),
        ...(completionAt ? { completionAt } : {}),
        transcriptPath: transcript,
        ...(controlTarget ? { controlTarget } : {}),
        ...(terminalTarget ? { messageTransport: "terminal" as const } : {}),
        ...(desktopSession && desktopProfile ? { historyIdentity: {
          verified: true, current: true, canonicalId: sessionID,
          desktop: { profile: desktopProfile, localSessionId: desktopSession.localSessionId },
        } } : resumeEvidence ? {
          historyIdentity: {
            verified: true,
            current: true,
            canonicalId: fullSessionID(sessionID) ?? sessionID,
            ...(resumeEvidence.capability ? { resume: resumeEvidence.capability } : {}),
            ...(resumeEvidence.reason ? { resumeUnavailableReason: resumeEvidence.reason } : {}),
          },
        } : {}),
      };
      results.push(row);
      if (kind === "interactive") {
        interactiveRows.set(sessionID, { row, startedAt: startedAtMs, mainTurnState });
        interactiveMetadata.set(sessionID, metadataPath);
        const interactiveID = fullSessionID(sessionID);
        if (interactiveID) interactiveSessionIds.add(interactiveID.toLowerCase());
      }
    }

    // A stopped interactive-lineage job can retain its worker UUID while
    // its conversation continues under resumeSessionId. Keep the exact live
    // frontend, never infer this relationship from a shared title or cwd.
    // A successful cached inventory retains identity while refreshing. Its
    // turn-state freshness is separate; failed/expired reads cannot hide jobs.
    if (inventory?.authoritative && !inventoryRead.outage) {
      for (const row of inventoryRows.values()) {
        if (row.state !== "stopped" || row.status === "busy" || string(row.waitingFor)
          || backgroundMetadata.get(row.id!)?.process
          || processes.some(process => process.pid === row.pid && isClaudeCommand(process.command, this.environment.home))) continue;
        try {
          const raw = await this.environment.read(path.join(this.environment.home, ".claude", "jobs", row.id!, "state.json"), 256 * 1_024);
          const saved: unknown = raw ? JSON.parse(raw) : undefined;
          if (!isRecord(saved) || saved.state !== "stopped" || saved.interactiveLineage !== true
            || fullSessionID(string(saved.sessionId)) !== fullSessionID(row.sessionId)
            || saved.cwd !== row.cwd) continue;
          const resumeID = fullSessionID(string(saved.resumeSessionId));
          if (!resumeID || resumeID === fullSessionID(row.sessionId)) continue;
          const live = results.find(session => session.id.toLowerCase() === resumeID && session.cwd === row.cwd
            && session.conversationState === "open" && session.ambientEligible !== false && session.canOpenOwner
            && (session.controlTarget?.kind === "herdr_surface" || session.controlTarget?.kind === "cmux_surface"
              || verifiedTerminalRoute(session)));
          if (!live || !row.sessionId) continue;
          hiddenInventoryJobs.add(row.id!.toLowerCase());
          resumedJobSessionIds.add(row.sessionId.toLowerCase());
        } catch { /* Missing or malformed lineage must preserve the standalone job. */ }
      }
    }

    const { jobs: presenceByJob, report: presence } = await resolveClaudePresence(
      [...inventoryRows.values()].filter((row) => !hiddenInventoryJobs.has(row.id!.toLowerCase())),
      inventory?.authoritative === true, parkedGhosttyApplications,
      this.environment.ghosttyTerminalViews
        ? (titles) => this.environment.ghosttyTerminalViews!(titles) : undefined,
    );
    // Observability must never change session discovery or cause a retry.
    try { this.reportPresence?.(presence); } catch { /* Diagnostic sink unavailable. */ }

    if (inventory) {
      for (const row of inventoryRows.values()) {
        if (hiddenInventoryJobs.has(row.id!.toLowerCase())) continue;
        const metadata = backgroundMetadata.get(row.id!);
        const transcriptSessionID = inventory.authoritative
          ? fullSessionID(row.sessionId) ?? fullSessionID(metadata?.sessionID)
          : fullSessionID(metadata?.sessionID) ?? fullSessionID(row.sessionId);
        // A row with no trusted full UUID is retained in the inventory cache,
        // but it cannot become a public conversation until metadata or a later
        // inventory refresh supplies that identity.
        if (!transcriptSessionID) continue;
        const transcript = claudeTranscriptPath(
          this.environment.home, transcriptSessionID, row.cwd,
        );
        transcripts.add(transcript);
        const transcriptStamp = await this.environment.stamp(transcript);
        const summary = await this.transcriptSummary(transcript, transcriptStamp);
        const interactiveIndex = results.findIndex((candidate) =>
          candidate.id.toLowerCase() === transcriptSessionID.toLowerCase());
        const interactive = results[interactiveIndex];
        const interactiveMainTurnState = interactive
          ? interactiveRows.get(interactive.id)?.mainTurnState ?? interactive.turnState
          : undefined;
        const interactiveHasRunningAgents = interactive?.runningAgents !== undefined;
        const herdrAttachment = herdrAttachments.get(transcriptSessionID.toLowerCase());
        const session = await this.backgroundSession(
          row, metadata, summary, transcript, transcriptStamp, processes, claudeExecutable,
          inventory.authoritative, inventory.observedAt, this.environment.now().valueOf(),
          !inventoryRead.outage,
          interactiveSessionIds.has(transcriptSessionID.toLowerCase()) || herdrAttachment !== undefined
            || presenceByJob.get(row.id!)?.reason === "conversation",
          interactiveMainTurnState,
          interactiveHasRunningAgents,
        );
        if (session) {
          if (herdrAttachment && !interactive) {
            session.owner = "Herdr";
            session.canOpenOwner = true;
            session.controlTarget = { kind: "herdr_surface", target: herdrAttachment };
          }
          const evidence = presenceByJob.get(row.id!);
          if (evidence && (evidence.reason === "read_failed"
            || evidence.reason === "reader_unavailable"
            || evidence.reason === "process_changed"
            || evidence.reason === "unrecognized_title"
            || evidence.reason === "ambiguous_title")
            && session.presence?.state === "unknown") {
            // A failed/ambiguous terminal observation is an unavailable
            // presence read, not authoritative closure. Keep any separately
            // discovered runtime evidence intact; only annotate the unknown
            // projection with the stronger failure reason. A catalog row is
            // Saved only when the frontend observation itself succeeded or
            // was not required.
            session.presence = {
              ...session.presence,
              evidence: "unavailable",
            };
          }
          session.claudePresence = interactiveSessionIds.has(transcriptSessionID.toLowerCase())
            ? "interactive" : evidence?.reason;
          const displayed = evidence?.displayed;
          if (displayed && session.controlTarget?.kind === "claude_background") {
            session.controlTarget.target.displayed = displayed;
            session.controlTarget.target.application = "Ghostty";
            session.owner = "Ghostty";
          }
          if (interactive) {
            // One current UI identity and its retained job are one conversation.
            // Inventory supplies its name/state; current metadata supplies the
            // interactive route, rather than stale `claude attach` launch argv.
            const mergedRunningAgents = mergeInteractiveRunningAgents(
              interactive.runningAgents,
              session,
              row,
              metadata,
            );
            results[interactiveIndex] = {
              ...session,
              ...(mergedRunningAgents ? { runningAgents: mergedRunningAgents } : {}),
              ...(session.section === "working" && mergedRunningAgents
                ? { subtitle: runningAgentsSubtitle(mergedRunningAgents) }
                : {}),
              owner: interactive.owner,
              canOpenOwner: interactive.canOpenOwner,
              controlTarget: interactive.controlTarget,
              messageTransport: interactive.messageTransport,
            };
          } else results.push(session);
        }
      }
    }

    for (const file of this.summaries.keys()) {
      if (!transcripts.has(file)) this.summaries.delete(file);
    }
    const currentBackgroundIDs = inventory
      ? new Set([...inventoryRows.values()]
        .filter((row) => !hiddenInventoryJobs.has(row.id!.toLowerCase()))
        .flatMap((row) => {
          const metadata = backgroundMetadata.get(row.id!);
          const sessionID = inventory.authoritative
            ? fullSessionID(row.sessionId) ?? fullSessionID(metadata?.sessionID)
            : fullSessionID(metadata?.sessionID) ?? fullSessionID(row.sessionId);
          return sessionID ? [sessionID] : [];
        }))
      : this.inventoryBackgroundIds;
    const removedConversationIds = new Map(this.removedConversationIds);
    if (inventory?.authoritative) {
      const removedAt = this.environment.now().valueOf();
      for (const id of this.inventoryBackgroundIds) {
        if (!currentBackgroundIDs.has(id) && !removedConversationIds.has(id)) {
          removedConversationIds.set(id, removedAt);
        }
      }
      for (const id of currentBackgroundIDs) {
        removedConversationIds.delete(id);
      }
      for (const id of interactiveSessionIds) {
        removedConversationIds.delete(id);
      }
      for (const [id, removedAt] of removedConversationIds) {
        if (removedAt + removedConversationRetentionMs <= this.environment.now().valueOf()) {
          removedConversationIds.delete(id);
        }
      }
      for (const id of this.failureLifecycleBySession.keys()) {
        if (!currentBackgroundIDs.has(id)) this.failureLifecycleBySession.delete(id);
      }
      while (removedConversationIds.size > maxRemovedConversationIds) {
        removedConversationIds.delete(removedConversationIds.keys().next().value!);
      }
      this.inventoryBackgroundIds = currentBackgroundIDs;
      this.removedConversationIds = removedConversationIds;
    }
    const restoredRows = new Map<string, DiscoveredProviderSession>();
    const cursor = await this.restoredCursorProcess(processes);
    if (cursor) {
      const discoveredIDs = new Set(results.map(session => session.id.toLowerCase()));
      for (const { sessionId, tab } of await restoredCursorClaudeTabs(this.environment)) {
        if (discoveredIDs.has(sessionId)) continue;
        const transcript = claudeTranscriptPath(this.environment.home, sessionId, tab.workspace);
        const stamp = await this.environment.stamp(transcript);
        const row: DiscoveredProviderSession = {
          id: sessionId, provider: "claude_code", title: tab.title, subtitle: "Restored conversation in Cursor",
          cwd: tab.workspace, owner: "Cursor", section: "history", lifecycleStatus: "saved",
          sessionClass: "interactive", turnState: "unknown", ambientEligible: true,
          presence: { state: "unknown", evidence: "catalog", observedAt: this.environment.now().toISOString() },
          updatedAt: iso(stamp?.modifiedAt ?? cursor.startedAt), canOpenOwner: true,
          ...(stamp ? { transcriptPath: transcript } : {}),
          controlTarget: { kind: "cursor_claude_tab", restored: true, ...cursor.binding, tab },
        };
        restoredRows.set(sessionId, row);
        results.push(row);
      }
    }
    this.restoredCursorFocus = restoredRows;
    for (const session of results) {
      if (session.controlTarget?.kind === "url" && session.presence?.state === "open"
        && session.historyIdentity?.desktop) {
        this.knownDesktop.set(session.id, structuredClone(session));
      } else if (session.controlTarget?.kind !== "url") {
        // Current terminal ownership supersedes an older Desktop destination.
        this.knownDesktop.delete(session.id);
      }
    }
    const desktopApplications = processes.filter(process => {
      const target = applicationTargetForProcess(process.pid, processes);
      return target?.pid === process.pid && target.bundleIdentifier === "com.anthropic.claudefordesktop";
    });
    const application = desktopApplications.length === 1 ? desktopApplications[0] : undefined;
    const desktopRunning = application !== undefined;
    const liveDesktopProfiles = new Set<"Claude" | "Claude-3p">();
    for (const session of results) if (session.owner === "Claude" && session.controlTarget?.kind === "url"
      && session.historyIdentity?.desktop) {
      liveDesktopProfiles.add(session.historyIdentity.desktop.profile);
    }
    const applicationToken = application ? application.processStartToken
      ?? processInstanceToken(application.pid, await this.environment.processStartedAt(application.pid)) : undefined;
    const previousApplication = this.desktopApplication;
    const previousProfile = application && previousApplication?.pid === application.pid
      && previousApplication.processStartToken === applicationToken ? previousApplication.profile : undefined;
    const activeProfile = liveDesktopProfiles.size === 1 ? [...liveDesktopProfiles][0]
      : application && liveDesktopProfiles.size === 0
        ? (await this.environment.claudeDesktopProfile?.(application.pid)) ?? previousProfile : undefined;
    this.desktopApplication = application && activeProfile ? {
      pid: application.pid, profile: activeProfile, processStartToken: applicationToken,
    } : undefined;
    if (desktopRunning) for (const profile of ["Claude", "Claude-3p"] as const) {
      if (!desktopProfiles.has(profile)) desktopProfiles.set(profile, this.desktopSessions.read(profile));
    }
    if (desktopRunning) for (const profile of ["Claude", "Claude-3p"] as const) {
      if (profile !== activeProfile) continue;
      for (const [id, desktop] of await desktopProfiles.get(profile) ?? []) {
        if (this.knownDesktop.has(id) || results.some(session => session.id === id)) continue;
        const origin = this.retainedHistoryOriginLookup?.("claude_code", id);
        const previous = this.previouslyObservedSessionLookup?.(id);
        const otherProfile = profile === "Claude" ? "Claude-3p" : "Claude";
        // Existing terminal provenance always wins. Legacy completion evidence
        // admits only exact, unambiguous Desktop records, never a whole catalog.
        const legacy = !origin && previous && desktop.cwd
          && !(await desktopProfiles.get(otherProfile))?.has(id)
          ? { profile, localSessionId: desktop.localSessionId, cwd: desktop.cwd,
            updatedAt: previous.updatedAt, completionIdentity: previous.completionIdentity,
            completionUnseen: previous.completionUnseen,
            transcriptPath: claudeTranscriptPath(this.environment.home, id, desktop.cwd) } : undefined;
        const retained = origin?.desktop ?? legacy;
        if (!retained || origin?.host || retained.profile !== profile || retained.localSessionId !== desktop.localSessionId) continue;
        const summary = await this.transcriptSummary(retained.transcriptPath ?? claudeTranscriptPath(this.environment.home, id, retained.cwd),
          retained.transcriptPath ? await this.environment.stamp(retained.transcriptPath) : undefined);
        const completedAt = summary.lifecycle?.phase === "ready" ? summary.lifecycle.observedAt : undefined;
        const completed = summary.completed && (completedAt
          ? Date.parse(completedAt) >= Date.parse(retained.updatedAt)
          : retained.completionIdentity !== undefined);
        this.knownDesktop.set(id, {
          id, provider: "claude_code", cwd: retained.cwd, owner: "Claude",
          title: desktop.title, section: "history", updatedAt: retained.updatedAt,
          canOpenOwner: true, sessionClass: "interactive",
          conversationState: "open", turnState: completed ? "ready" : "unknown",
          ...(completed && completedAt ? { completionAt: completedAt } : {}),
          ...(retained.completionIdentity ? { retainedCompletionIdentity: retained.completionIdentity } : {}),
          ...(retained.completionUnseen !== undefined ? { completionUnseen: retained.completionUnseen } : {}),
          ...(retained.transcriptPath ? { transcriptPath: retained.transcriptPath } : {}),
          controlTarget: { kind: "url", url: desktop.url },
          historyIdentity: { verified: true, current: false, canonicalId: id,
            desktop: { profile, localSessionId: desktop.localSessionId } },
        });
      }
    }
    if (desktopRunning) for (const [id, known] of this.knownDesktop) {
      if (results.some(session => session.id.toLowerCase() === id.toLowerCase())) continue;
      const profile = known.historyIdentity?.desktop?.profile;
      if (profile !== "Claude" && profile !== "Claude-3p") continue;
      if (profile !== activeProfile) continue;
      if (!desktopProfiles.has(profile)) desktopProfiles.set(profile, this.desktopSessions.read(profile));
      const desktop = (await desktopProfiles.get(profile))?.get(id);
      if (!desktop || known.controlTarget?.kind !== "url" || desktop.url !== known.controlTarget.url) continue;
      const summary = known.transcriptPath
        ? await this.transcriptSummary(known.transcriptPath, await this.environment.stamp(known.transcriptPath)) : emptySummary;
      const newerInput = !summary.completed && summary.activityAt !== undefined
        && Date.parse(summary.activityAt) > Date.parse(known.updatedAt);
      const completedAt = summary.completed && summary.lifecycle?.phase === "ready"
        ? summary.lifecycle.observedAt : undefined;
      const newerCompletion = completedAt !== undefined && Date.parse(completedAt) > Date.parse(known.updatedAt)
        && Date.parse(completedAt) <= this.environment.now().valueOf();
      const recovered: DiscoveredProviderSession = {
        ...structuredClone(known), title: desktop.title || known.title,
        section: newerCompletion ? "ready" : "history", lifecycleStatus: "saved", subtitle: "Saved conversation in Claude",
        presence: { state: "unknown", evidence: "catalog", observedAt: this.environment.now().toISOString() },
        turnState: newerCompletion || (!newerInput && known.turnState === "ready") ? "ready" : "unknown", claudeLifecycle: undefined,
        ...(newerInput ? { updatedAt: summary.activityAt!, completionAt: undefined,
          retainedCompletionIdentity: undefined, completionUnseen: undefined } : {}),
        ...(newerCompletion ? { updatedAt: completedAt!, completionAt: completedAt,
          retainedCompletionIdentity: undefined, completionUnseen: undefined } : {}),
        retainedShortcut: true, ambientEligible: true,
        ...(known.historyIdentity ? { historyIdentity: { ...known.historyIdentity, current: false } } : {}),
      };
      results.push(recovered);
      this.knownDesktop.set(id, recovered);
    }
    this.hiddenSessionIdsForPublication = new Set([
      ...spares,
      ...resumedJobSessionIds,
      ...[...parkedSessionIds].filter((id) => !interactiveSessionIds.has(id.toLowerCase())
        && !herdrAttachments.get(id.toLowerCase())),
      ...this.removedConversationIds.keys(),
    ]);
    // Discovery prepares the exact process route. A click re-reads only that
    // process's metadata; the native/Herdr controller still verifies its live
    // incarnation at the action boundary. Never cache parked/background views.
    this.interactiveFocus = new Map(results.flatMap(session => {
      const metadataPath = interactiveMetadata.get(session.id);
      const target = session.controlTarget;
      return metadataPath && (target?.kind === "cursor_claude_tab" || target?.kind === "vscode_claude_tab"
        || target?.kind === "herdr_surface"
        || (target?.kind === "terminal" && target.target.application === "Ghostty"))
        ? [[session.id, { session: structuredClone(session), metadataPath }]] : [];
    }));
    const observationMetadata = new Map(interactiveMetadata);
    for (const metadata of backgroundMetadata.values()) {
      if (metadata.sessionID && metadata.metadataPath) observationMetadata.set(metadata.sessionID, metadata.metadataPath);
    }
    this.observeLifecycle(results, observationMetadata, lifecycleRevision, inventoryRows);
    return results;
  }

  subscribeLifecycle(listener: (session: DiscoveredProviderSession) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const observation of this.observations.values()) observation.stop();
    this.observations.clear();
    this.lifecycleListeners.clear();
  }

  private observeLifecycle(sessions: DiscoveredProviderSession[], metadata: Map<string, string>, revision: number,
    jobs: Map<string, ClaudeAgentInventoryRow>): void {
    if (this.closed || !this.environment.watchLifecycleFile) return;
    const retained = new Set<string>();
    for (const session of sessions) {
      const metadataPath = metadata.get(session.id);
      const job = session.claudeInventoryState?.authoritative
        ? [...jobs.values()].find(row => fullSessionID(row.sessionId) === fullSessionID(session.id) && row.cwd === session.cwd)
        : undefined;
      const jobPath = job?.id && /^[a-zA-Z0-9_-]{1,128}$/.test(job.id)
        ? path.join(this.environment.home, ".claude/jobs", job.id, "state.json") : undefined;
      if ((!metadataPath && !jobPath) || !session.transcriptPath || session.presence?.state !== "open") continue;
      retained.add(session.id);
      session.claudeRevision = revision;
      const previous = this.observations.get(session.id);
      if (previous && !previous.needsRebind && previous.metadataPath === metadataPath && previous.jobPath === jobPath && previous.session.transcriptPath === session.transcriptPath) {
        const mergedSession: DiscoveredProviderSession = { ...session, ...(previous.session.claudeRevision! > revision ? {
          section: previous.session.section, turnState: previous.session.turnState,
          updatedAt: previous.session.updatedAt, subtitle: previous.session.subtitle,
          claudeLifecycle: previous.session.claudeLifecycle, claudeRevision: previous.session.claudeRevision,
        } : {}) };
        if (previous.session.claudeRevision! > revision) {
          if (previous.session.runningAgents) mergedSession.runningAgents = structuredClone(previous.session.runningAgents);
          else delete mergedSession.runningAgents;
        }
        previous.session = mergedSession;
        continue;
      }
      previous?.stop();
      const observation: LifecycleObservation = {
        session: structuredClone(session), metadataPath, jobPath, stop: () => {}, reading: false, dirty: false,
      };
      this.observations.set(session.id, observation);
      const unavailable = () => {
        if (this.observations.get(session.id) !== observation) return;
        // One lost handle must not discard healthy metadata/job observers.
        // Normal discovery replaces all handles once the source recovers.
        observation.needsRebind = true;
      };
      const stops = [metadataPath, session.transcriptPath, jobPath].filter((file): file is string => Boolean(file)).map(file =>
        this.environment.watchLifecycleFile!(file, () => { void this.readLifecycle(observation); }, unavailable));
      observation.stop = () => { for (const stop of stops) stop(); };
    }
    for (const [id, observation] of this.observations) {
      if (!retained.has(id)) { observation.stop(); this.observations.delete(id); }
    }
  }

  private async readLifecycle(observation: LifecycleObservation): Promise<void> {
    if (observation.reading) { observation.dirty = true; return; }
    observation.reading = true;
    try {
      do {
        observation.dirty = false;
        const source = observation.session;
        const raw = observation.metadataPath ? await this.environment.read(observation.metadataPath, 256 * 1_024) : undefined;
        const metadata: unknown = raw ? JSON.parse(raw) : undefined;
        if (metadata !== undefined && (!isRecord(metadata) || metadata.sessionId !== source.id || metadata.cwd !== source.cwd
          || (metadata.kind !== "interactive" && !(observation.jobPath && metadata.kind === "bg"))
          || metadata.parkedJobId !== undefined || metadata.spare === true)) continue;
        if (!metadata && !observation.jobPath) continue;
        const status = isRecord(metadata) ? string(metadata.status).toLowerCase() : "";
        let phase = status === "busy" ? "working" as const : readyStatuses.has(status) ? "ready" as const : undefined;
        let observedAt: string | undefined;
        const stamp = observation.metadataPath ? await this.environment.stamp(observation.metadataPath) : undefined;
        let jobDone = false;
        if (observation.jobPath) {
          // Job identity/lifetime is already supplied by the canonical inventory.
          // Read only its exact local state file, never route probes or the CLI.
          const jobRaw = await this.environment.read(observation.jobPath, 256 * 1_024);
          const job: unknown = jobRaw ? JSON.parse(jobRaw) : undefined;
          if (isRecord(job) && fullSessionID(string(job.sessionId)) === fullSessionID(source.id)
            && job.cwd === source.cwd && job.state === "done" && typeof job.updatedAt === "string"
            && Number.isFinite(Date.parse(job.updatedAt))
            && Date.parse(job.updatedAt) >= (status === "busy" ? stamp?.modifiedAt.valueOf() ?? 0
              : Date.parse(source.claudeLifecycle?.observedAt ?? "") || source.claudeInventoryState?.observedAt || 0)) {
            phase = "ready"; observedAt = new Date(job.updatedAt).toISOString(); jobDone = true;
          } else if (phase === "ready" || !phase) {
            const summary = await this.transcriptSummary(source.transcriptPath!, await this.environment.stamp(source.transcriptPath!));
            // A partial assistant response cannot finish a busy background worker.
            // Idle metadata must corroborate the current completed transcript.
            phase = phase === "ready" && summary.completed ? "ready"
              : summary.lifecycle?.phase === "working" ? "working" : undefined;
            observedAt = summary.lifecycle?.observedAt;
          }
        } else if (!status && isRecord(metadata) && string(metadata.entrypoint).startsWith("claude-desktop")) {
          const summary = await this.transcriptSummary(source.transcriptPath!, await this.environment.stamp(source.transcriptPath!));
          phase = summary.lifecycle?.phase;
          observedAt = summary.lifecycle?.observedAt;
        }
        // Idle metadata can follow the main reply while subagents still work.
        const mainPhase = phase;
        const rawRunningAgents = !jobDone && mainPhase
          ? await this.runningAgents(source.transcriptPath!, this.agentProcessStarts.get(source.id)) : undefined;
        const runningAgents = rawRunningAgents
          ? (mainPhase === "ready"
            ? markRunningAgentsMainReady(rawRunningAgents)
            : clearRunningAgentsMainReady(rawRunningAgents))
          : undefined;
        if (runningAgents) phase = "working";
        if (observation.session !== source || observation.dirty) {
          observation.dirty = true; continue;
        }
        if (!phase) continue;
        if (this.closed || this.observations.get(source.id) !== observation) return;
        const explicitTimestamp = observedAt !== undefined;
        observedAt ??= stamp?.modifiedAt.toISOString();
        if (!observedAt) continue;
        if ((explicitTimestamp && Date.parse(observedAt) > this.environment.now().valueOf())
          || (observation.jobPath && Date.parse(observedAt) < (source.claudeInventoryState?.observedAt ?? 0))
          || (source.claudeLifecycle && observedAt < source.claudeLifecycle.observedAt)) continue;
        if (phase === source.turnState && sameRunningAgents(runningAgents, source.runningAgents) && (phase === "ready"
          || observedAt <= (source.claudeLifecycle?.observedAt ?? source.updatedAt))) continue;
        const completed = phase === "ready"
          ? await this.transcriptSummary(source.transcriptPath!, await this.environment.stamp(source.transcriptPath!)) : undefined;
        if (observation.session !== source || observation.dirty) { observation.dirty = true; continue; }
        const activityAt = phase === "ready"
          ? completed?.activityAt ?? (isRecord(metadata) && typeof metadata.startedAt === "number"
            ? new Date(metadata.startedAt).toISOString() : source.updatedAt) : observedAt;
        const updated: DiscoveredProviderSession = { ...observation.session,
          section: phase, turnState: phase,
          subtitle: phase === "working"
            ? runningAgents ? runningAgentsSubtitle(runningAgents) : "Claude Code is working" : "Ready to continue",
          updatedAt: activityAt,
          claudeLifecycle: { phase, observedAt },
          claudeRevision: ++this.lifecycleRevision,
        };
        if (completed?.lifecycle?.phase === "ready") updated.completionAt = completed.lifecycle.observedAt;
        else delete updated.completionAt;
        if (runningAgents) updated.runningAgents = runningAgents;
        else delete updated.runningAgents;
        observation.session = updated;
        const prepared = this.interactiveFocus.get(updated.id);
        if (prepared && prepared.metadataPath === observation.metadataPath) {
          prepared.session = {
            ...prepared.session, section: updated.section, turnState: updated.turnState,
            updatedAt: updated.updatedAt, subtitle: updated.subtitle,
            claudeLifecycle: updated.claudeLifecycle, claudeRevision: updated.claudeRevision,
            completionAt: updated.completionAt,
          };
          if (updated.runningAgents) prepared.session.runningAgents = structuredClone(updated.runningAgents);
          else delete prepared.session.runningAgents;
        }
        for (const listener of this.lifecycleListeners) listener(structuredClone(updated));
      } while (observation.dirty);
    } catch { /* Partial or lost file observations recover through normal discovery. */ }
    finally {
      observation.reading = false;
      if (observation.dirty && !this.closed && this.observations.get(observation.session.id) === observation) {
        void this.readLifecycle(observation);
      }
    }
  }

  hiddenSessionIds(): ReadonlySet<string> {
    return this.hiddenSessionIdsForPublication;
  }

  discoveryAuthority(): ProviderDiscoveryAuthority {
    return this.lastDiscoveryAuthority;
  }

  acknowledgeFailure(sessionId: string): void {
    const lifecycle = this.failureLifecycleBySession.get(sessionId.toLowerCase());
    if (!lifecycle || lifecycle.state !== "failed" || !lifecycle.alert) return;
    lifecycle.acknowledged = true;
    lifecycle.alert = false;
  }

  private async restoredCursorProcess(processes: ProcessRecord[]) {
    const candidates = processes.filter(row => row.command.endsWith("/Cursor.app/Contents/MacOS/Cursor")
      && !/(?:^|\s)--user-data-dir(?:=|\s)/.test(row.arguments));
    const [candidate] = candidates;
    if (!candidate || candidates.length !== 1) return undefined;
    const { pid } = candidate;
    const startedAt = await this.environment.processStartedAt(pid);
    const processStartToken = processInstanceToken(pid, startedAt);
    if (!startedAt || !processStartToken || (candidate.processStartToken && candidate.processStartToken !== processStartToken)) {
      return undefined;
    }
    return { startedAt, binding: { pid, processStartToken } };
  }

  async resolveForFocus(sessionId: string): Promise<DiscoveredProviderSession | undefined> {
    const restored = this.restoredCursorFocus.get(sessionId);
    if (restored?.controlTarget?.kind === "cursor_claude_tab" && restored.controlTarget.restored) {
      const processes = this.environment.processesFresh
        ? await this.environment.processesFresh() : await this.environment.processes();
      const cursor = await this.restoredCursorProcess(processes);
      const route = restored.controlTarget;
      if (!cursor || cursor.binding.pid !== route.pid || cursor.binding.processStartToken !== route.processStartToken) return undefined;
      const match = (await restoredCursorClaudeTabs(this.environment)).find(row => row.sessionId === sessionId);
      if (!match || match.tab.workspace !== restored.cwd) return undefined;
      return { ...restored, controlTarget: { ...route, tab: match.tab } };
    }
    const desktop = this.knownDesktop.get(sessionId);
    const profile = desktop?.historyIdentity?.desktop?.profile;
    if (desktop?.controlTarget?.kind === "url" && (profile === "Claude" || profile === "Claude-3p")) {
      // Recheck only the existing exact Desktop destination and current process
      // ownership. Do not run background-agent inventory or create/attach a worker.
      const processes = this.environment.processesFresh
        ? await this.environment.processesFresh() : await this.environment.processes();
      const applications = processes.filter(process => {
        const app = applicationTargetForProcess(process.pid, processes);
        return app?.pid === process.pid && app.bundleIdentifier === "com.anthropic.claudefordesktop";
      });
      const application = applications.length === 1 ? applications[0] : undefined;
      if (!application) return undefined;
      const binding = this.desktopApplication;
      const currentToken = application.processStartToken
        ?? processInstanceToken(application.pid, await this.environment.processStartedAt(application.pid));
      if (!binding || binding.pid !== application.pid || binding.profile !== profile
        || binding.processStartToken !== currentToken) return undefined;
      const current = (await this.desktopSessions.read(profile)).get(sessionId);
      if (!current || current.url !== desktop.controlTarget.url) return undefined;
      const byPID = new Map(processes.map(process => [process.pid, process]));
      for (const file of await this.environment.directory(path.join(this.environment.home, ".claude", "sessions"))) {
        const match = /^(\d+)\.json$/.exec(file);
        const process = match ? byPID.get(Number(match[1])) : undefined;
        if (!process || !isClaudeCommand(process.command, this.environment.home)) continue;
        const raw = await this.environment.read(path.join(this.environment.home, ".claude", "sessions", file), 256 * 1_024);
        let metadata: unknown;
        try { metadata = raw ? JSON.parse(raw) : undefined; } catch { continue; }
        if (isRecord(metadata) && metadata.sessionId === sessionId && metadata.kind === "interactive"
          && metadata.parkedJobId === undefined && !string(metadata.entrypoint).startsWith("claude-desktop")
          && !terminalStatuses.has(string(metadata.status).toLowerCase())) return undefined;
      }
      return structuredClone(desktop);
    }
    const prepared = this.interactiveFocus.get(sessionId);
    const cursor = prepared?.session.controlTarget;
    if (prepared && cursor?.kind === "cursor_claude_tab") {
      const raw = await this.environment.read(prepared.metadataPath, 256 * 1024);
      let metadata: unknown;
      try { metadata = raw ? JSON.parse(raw) : undefined; } catch { return undefined; }
      const session = prepared.session;
      if (!isRecord(metadata) || metadata.sessionId !== sessionId || metadata.cwd !== session.cwd
        || metadata.entrypoint !== "claude-vscode" || metadata.kind !== "interactive"
        || metadata.spare === true || metadata.parkedJobId !== undefined
        || terminalStatuses.has(string(metadata.status).toLowerCase())) return undefined;
      return this.withCursorClaudeTab(structuredClone(session));
    }
    let focusReason: FocusFailureReason = "route_not_prepared";
    if (prepared) {
      try {
        const raw = await this.environment.read(prepared.metadataPath, 256 * 1_024);
        const metadata: unknown = raw ? JSON.parse(raw) : undefined;
        if (isRecord(metadata) && metadata.sessionId === sessionId && metadata.cwd === prepared.session.cwd
          && metadata.kind === "interactive" && metadata.parkedJobId === undefined && metadata.spare !== true
          && !terminalStatuses.has(string(metadata.status).toLowerCase())
          && !string(metadata.entrypoint).toLowerCase().startsWith("sdk")) {
          navigationStep("route_prepared", { targetKind: prepared.session.controlTarget?.kind });
          return structuredClone(prepared.session);
        }
        focusReason = !raw ? "metadata_missing" : !isRecord(metadata) ? "metadata_invalid"
          : metadata.sessionId !== sessionId || metadata.cwd !== prepared.session.cwd ? "identity_changed" : "frontend_changed";
      } catch { focusReason = "metadata_invalid"; }
      this.interactiveFocus.delete(sessionId);
    }
    navigationStep("focus_check", { focusReason, outcome: "failed" });
    navigationStep("route_recovery");
    const session = (await this.discover(true)).find((session) => session.id === sessionId);
    if (!session?.controlTarget) navigationStep("focus_check", { outcome: "failed", focusReason:
      this.lastDiscoveryAuthority === "unavailable" ? "provider_unavailable" : session ? "route_missing" : "session_missing" });
    // A rebuilt live Cursor route needs the same tab lookup as a prepared one;
    // without it the click can only report that the tab is unverifiable.
    return session ? this.withCursorClaudeTab(session) : undefined;
  }

  /** Attach the exact Cursor editor tab to a live Claude Code worker route. */
  private async withCursorClaudeTab(session: DiscoveredProviderSession): Promise<DiscoveredProviderSession> {
    const target = session.controlTarget;
    if (target?.kind !== "cursor_claude_tab" || target.restored || target.tab || !session.cwd || !fullSessionID(session.id)) return session;
    const tab = await cursorClaudeTab(this.environment, session.cwd, session.id);
    return tab ? { ...session, controlTarget: { ...target, tab } } : session;
  }

  private async readInventory(force = false): Promise<InventoryRead> {
    if (!this.environment.claudeAgentInventory) return { mode: "legacy", outage: false };
    let result: ClaudeAgentInventoryResult;
    try {
      result = force && this.environment.claudeAgentInventoryFresh
        ? await this.environment.claudeAgentInventoryFresh()
        : await this.environment.claudeAgentInventory();
    }
    catch { return { mode: "legacy", outage: true };
    }
    const snapshot = result.kind === "success" ? result : result.lastGood;
    if (snapshot) return {
      mode: "canonical", outage: result.kind !== "success",
      snapshot: {
        rows: snapshot.rows,
        authoritative: snapshot.authoritative,
        observedAt: snapshot.startedAt,
      },
    };
    // A CLI that cannot list agents (too old, or not installed) is a missing
    // capability, not an outage: without a last good inventory, discover as
    // if no inventory were configured, so live frontend evidence stays open.
    // Failed reads of a supported command remain outages.
    return {
      outage: result.kind !== "unsupported",
      mode: result.kind === "unsupported" && result.reason === "config_root"
        ? "blocked" : "legacy",
    };
  }

  private async backgroundSession(
    row: ClaudeAgentInventoryRow,
    metadata: BackgroundMetadata | undefined,
    summary: TranscriptSummary,
    transcript: string,
    transcriptStamp: FileStamp | undefined,
    processes: ProcessRecord[],
    executable: string | undefined,
    authoritative: boolean,
    observedAt: number,
    checkedAt: number,
    inventoryAvailable: boolean,
    ambientEligible: boolean,
    interactiveTurnState?: DiscoveredProviderSession["turnState"],
    interactiveHasRunningAgents = false,
  ): Promise<DiscoveredProviderSession | undefined> {
    // Do not publish a temporary public ID for a row whose UUID is absent.
    // The next inventory refresh can safely promote it once identity is
    // available without creating a second pill or breaking open-session links.
    const sessionID = authoritative
      ? fullSessionID(row.sessionId) ?? fullSessionID(metadata?.sessionID)
      : fullSessionID(metadata?.sessionID) ?? fullSessionID(row.sessionId);
    if (!sessionID) return undefined;
    const jobId = row.id!.toLowerCase();
    const runtime = metadata?.process ?? processes.find((process) => process.pid === row.pid);
    const runtimeOwner = runtime ? ownerForProcess(runtime.pid, processes) : undefined;
    const attached = await attachedTerminalTarget(jobId, row.cwd, processes, this.environment);
    const application = attached?.application
      ?? (metadata?.process
        ? terminalApplication(ownerForProcess(metadata.process.pid, processes))
        : undefined)
      ?? "Terminal";
    const unverifiedHost = runtimeOwner === "Herdr" || runtimeOwner === "Unknown";
    const target = !unverifiedHost && authoritative && isKnownInventoryState(row.state)
      && executable && path.isAbsolute(executable)
      ? {
        jobId, cwd: row.cwd, executable, application,
        ...(attached ? { attached } : {}),
      } : undefined;
    const lifecycle = summary.lifecycle;
    const updatedAt = lifecycle?.observedAt
      ?? iso(transcriptStamp?.modifiedAt ?? new Date(row.startedAt));
    const hasRuntime = runtime !== undefined && isClaudeCommand(runtime.command, this.environment.home);
    const jobState = string(row.state).toLowerCase();
    const metadataStatus = hasRuntime ? string(metadata?.status).toLowerCase() : "";
    const currentStatus = interactiveTurnState === "working" || metadataStatus === "busy" ? "busy"
      : interactiveTurnState === "ready" ? "idle" : metadataStatus;
    const workerStatus = string(row.status).toLowerCase() || currentStatus;
    const currentWorkerStatus = workerStatus === "busy" || readyStatuses.has(workerStatus);
    // A fresh --all read can repeat a dormant job's last state indefinitely.
    // Current requests/runtime evidence survive age; an aggregate value alone does not.
    const staleUnverified = authoritative && (jobState === "blocked" || jobState === "working")
      && checkedAt - Date.parse(updatedAt) > this.environment.observedWindowMs
      && !ambientEligible && !hasRuntime
      && !currentWorkerStatus && !string(row.waitingFor);
    const failurePresentation = this.failurePresentation(sessionID, row, authoritative);
    const state = staleUnverified ? "history" : failurePresentation?.turnState
      ?? inventoryTurnState(
        { ...row, status: workerStatus },
        summary,
        authoritative,
        checkedAt,
        interactiveHasRunningAgents,
      );
    const inventoryName = meaningfulInventoryName(row.name, jobId);
    const title = inventoryName || summary.customTitle
      || summary.firstUser || `Claude Code · ${jobId}`;
    const terminalJobState = jobState === "done" || jobState === "failed" || jobState === "stopped";
    const presence = ambientEligible
      ? {
        state: "open" as const,
        evidence: "frontend" as const,
        observedAt: new Date(checkedAt).toISOString(),
      }
      : hasRuntime
        ? {
          state: "open" as const,
          evidence: "runtime" as const,
          observedAt: new Date(checkedAt).toISOString(),
        }
        : inventoryAvailable && authoritative && terminalJobState
          ? {
            state: "closed" as const,
            evidence: "authoritative_inventory" as const,
            observedAt: new Date(checkedAt).toISOString(),
          }
          : {
            state: "unknown" as const,
            evidence: inventoryAvailable ? "authoritative_inventory" as const : "unavailable" as const,
            observedAt: new Date(checkedAt).toISOString(),
          };
    return {
      id: sessionID,
      provider: "claude_code",
      title,
      subtitle: staleUnverified ? `Last reported ${jobState}`
        : state === "working" ? "Claude Code is working"
        : state === "needs_you" ? row.waitingFor || "Claude Code needs attention"
        : state === "ready" ? "Ready to continue"
        : state === "history" ? "Claude Code session stopped" : "Check Claude for current status",
      cwd: row.cwd,
      owner: unverifiedHost ? runtimeOwner : application,
      section: state === "unknown" || state === "history" ? "history" : state,
      updatedAt: state === "ready"
        ? summary.activityAt ?? iso(new Date(row.startedAt)) : updatedAt,
      ...(state === "ready" && lifecycle?.phase === "ready" ? { completionAt: lifecycle.observedAt } : {}),
      canOpenOwner: target !== undefined,
      sessionClass: "terminal",
      // A worker, attach argv, or parked overview is not an open conversation.
      // Current interactive metadata or a unique current Ghostty conversation
      // title establishes presence; ownership and parked IDs alone do not.
      ambientEligible,
      presence,
      conversationState: "open",
      turnState: state === "history" ? "unknown" : state,
      ...(state === "ready" || state === "working" ? { claudeLifecycle: summary.lifecycle?.phase === state
        ? summary.lifecycle : { phase: state, observedAt: new Date(observedAt).toISOString() } } : {}),
      transcriptPath: transcript,
      ...(target ? { controlTarget: { kind: "claude_background" as const, target } } : {}),
      claudeInventoryState: { authoritative, observedAt, checkedAt },
      ...(failurePresentation?.failureAlert !== undefined
        ? { failureAlert: failurePresentation.failureAlert } : {}),
    };
  }

  private failurePresentation(
    sessionID: string,
    row: ClaudeAgentInventoryRow,
    authoritative: boolean,
  ): { turnState: "needs_you" | "history"; failureAlert: boolean } | undefined {
    const state = string(row.state).toLowerCase();
    const key = sessionID.toLowerCase();
    const previous = this.failureLifecycleBySession.get(key);
    if (!authoritative) {
      if (state !== "failed") return undefined;
      if (previous?.state === "failed") {
        return {
          turnState: previous.alert && !previous.acknowledged ? "needs_you" : "history",
          failureAlert: previous.alert && !previous.acknowledged,
        };
      }
      // A stale failed row is historical evidence. It must not become a new
      // alert while the provider is unavailable or its cache is outside grace.
      return { turnState: "history", failureAlert: false };
    }
    if (state !== "failed") {
      if (isKnownInventoryState(state)) {
        this.failureLifecycleBySession.set(key, {
          state, alert: false, acknowledged: false,
        });
      }
      return undefined;
    }

    const newlyFailed = this.removedConversationIds.has(key)
      || (previous !== undefined && previous.state !== "failed");
    const acknowledged = previous?.state === "failed" && previous.acknowledged;
    const alert = newlyFailed || (previous?.state === "failed" && previous.alert && !acknowledged);
    this.failureLifecycleBySession.set(key, {
      state, alert, acknowledged: !!acknowledged,
    });
    return {
      turnState: alert ? "needs_you" : "history",
      failureAlert: alert,
    };
  }

  /**
   * Subagents this Claude process is running, read from Claude's own
   * subagents/<agent>.meta.json: it sets `finished` when an agent stops and
   * clears it on resume. Older Claude versions never set it, so only metas
   * written by the current process count, and only while the agent has
   * written something in the last two hours.
   */
  private async runningAgents(transcript: string, processStartedAt: Date | undefined)
    : Promise<DiscoveredProviderSession["runningAgents"]> {
    if (!processStartedAt) return undefined;
    const directory = path.join(transcript.replace(/\.jsonl$/, ""), "subagents");
    const metas = (await this.environment.directory(directory))
      .filter(file => /^agent-[A-Za-z0-9_-]{1,64}\.meta\.json$/.test(file)).slice(0, 256);
    const running: { description?: string; modifiedAt: number }[] = [];
    const activeSince = this.environment.now().valueOf() - runningAgentQuietMs;
    for (const file of metas) {
      const metaPath = path.join(directory, file);
      const stamp = await this.environment.stamp(metaPath);
      if (!stamp || stamp.modifiedAt.valueOf() < processStartedAt.valueOf()) continue;
      // A killed agent may never be marked finished; long silence ends it.
      const transcriptStamp = await this.environment.stamp(metaPath.replace(/\.meta\.json$/, ".jsonl"));
      if (Math.max(stamp.modifiedAt.valueOf(), transcriptStamp?.modifiedAt.valueOf() ?? 0) < activeSince) continue;
      let meta: unknown;
      try { meta = JSON.parse(await this.environment.read(metaPath, 16 * 1_024) ?? ""); } catch { continue; }
      if (!isRecord(meta) || meta.finished === true) continue;
      const description = string(meta.description).trim().slice(0, 256);
      running.push({ ...(description ? { description } : {}), modifiedAt: stamp.modifiedAt.valueOf() });
    }
    if (!running.length) return undefined;
    const latest = running.sort((left, right) => right.modifiedAt - left.modifiedAt)[0]!;
    return { count: Math.min(running.length, 99), ...(latest.description ? { description: latest.description } : {}) };
  }

  private async transcriptSummary(file: string, stamp: FileStamp | undefined): Promise<TranscriptSummary> {
    const previous = this.summaries.get(file);
    if (stamp && previous?.stamp?.size === stamp.size && previous.stamp.modifiedAt === stamp.modifiedAt.valueOf()) {
      return previous.summary;
    }
    const parsed = await claudeTranscriptSummary(this.environment, file);
    const previousActivityAt = previous?.summary.activityAt;
    const activityAt = previousActivityAt && (!parsed?.activityAt || previousActivityAt > parsed.activityAt)
      ? previousActivityAt : parsed?.activityAt;
    const summary = parsed || activityAt
      ? { ...(parsed ?? emptySummary), ...(activityAt ? { activityAt } : {}) } : undefined;
    if (summary) {
      // Retain known activity, never old lifecycle proof, across partial/failed
      // reads. A failed read has no cache stamp, so it remains retryable.
      this.summaries.set(file, {
        ...(parsed && stamp ? { stamp: { size: stamp.size, modifiedAt: stamp.modifiedAt.valueOf() } } : {}),
        summary,
      });
    } else {
      this.summaries.delete(file);
    }
    return summary ?? emptySummary;
  }
}

/** Find a terminal window already running `claude attach <jobId>`. */
async function attachedTerminalTarget(
  jobId: string,
  jobCwd: string,
  processes: ProcessRecord[],
  environment: ProviderEnvironment,
): Promise<NativeHelperTerminalTarget | undefined> {
  for (const process of processes) {
    const [program, verb, id] = process.arguments.trim().split(/\s+/);
    if (path.basename(program ?? "") !== "claude" || verb !== "attach" || id !== jobId) continue;
    const target = terminalTargetForProcess(
      process, await environment.cwd(process.pid) ?? jobCwd, processes,
      processInstanceToken(process.pid, await environment.processStartedAt(process.pid)),
    );
    if (target) return target;
  }
  return undefined;
}

function isNativeClaudeBinary(command: string, home: string): boolean {
  return path.dirname(command) === path.join(home, ".local/share/claude/versions")
    && /^\d+\.\d+\.\d+$/.test(path.basename(command));
}

async function claudeResumeEvidence(
  environment: ProviderEnvironment,
  sessionID: string,
  transcriptPresent: boolean,
  pid: number,
  processStartToken: string | undefined,
): Promise<{
  capability?: RetainedHistoryResumeCapability;
  reason?: RetainedHistoryResumeUnavailableReason;
}> {
  if (!fullSessionID(sessionID)) return { reason: "ambiguous_identity" };
  if (!transcriptPresent) return { reason: "missing_transcript" };
  if (!processStartToken || !environment.processProvenance) {
    return { reason: "missing_provenance" };
  }
  const observed = await environment.processProvenance(
    pid,
    "claude_code",
    processStartToken,
  ).catch(() => undefined);
  if (!observed || observed.state !== "available") {
    return { reason: observed?.state === "unavailable" && observed.reason === "executable_untrusted"
      ? "ambiguous_identity" : "missing_provenance" };
  }
  if (!isTrustedClaudeExecutable(observed.value.executableRef, environment.home)) {
    return { reason: "ambiguous_identity" };
  }
  const value = observed.value;
  const capability: RetainedHistoryResumeCapability = {
    version: 1,
    provider: "claude_code",
    host: "Ghostty",
    executableRef: value.executableRef,
    ...(value.executableVersion ? { executableVersion: value.executableVersion } : {}),
    ...(value.configRootRef ? { configRootRef: value.configRootRef } : {}),
    ...(value.settingsFileRef ? { settingsFileRef: value.settingsFileRef } : {}),
    ...(value.settingSources ? { settingSources: value.settingSources } : {}),
    ...(value.profileRef ? { profileRef: value.profileRef } : {}),
    profileState: value.profileState === "present" ? "present" : "verified_absent",
    overrideNames: value.overrideNames,
    provenanceObservedAt: value.observedAt,
  };
  return {
    capability,
    ...(value.overrideNames.length ? { reason: "unsupported_override" as const } : {}),
  };
}

function isTrustedClaudeExecutable(executable: string, home: string): boolean {
  try {
    if (realpathSync(executable) !== executable) return false;
    if (isNativeClaudeBinary(executable, home)) return true;
    return trustedClaudeExecutableCandidates(home).some((candidate) => {
      try { return realpathSync(candidate) === executable; } catch { return false; }
    });
  } catch {
    return false;
  }
}

function isClaudeCommand(command: string, home: string): boolean {
  // macOS comm can report the resolved native binary, whose name is a version.
  return path.basename(command).toLowerCase().includes("claude")
    || isNativeClaudeBinary(command, home);
}

function claudeBackgroundTarget(
  process: ProcessRecord,
  byPID: Map<number, ProcessRecord>,
  sessionID: string,
  jobId: string,
  cwd: string,
  entrypoint: string,
  home: string,
): { jobId: string; cwd: string; executable: string; application: "Ghostty" | "iTerm2" | "Terminal" } | undefined {
  if (entrypoint !== "cli" || !path.isAbsolute(cwd)
    || !/^[0-9a-f]{8}$/i.test(jobId) || !sessionID.toLowerCase().startsWith(jobId.toLowerCase())
    || !process.arguments.includes(`--session-id ${sessionID}`)
    || !process.arguments.includes("--agent claude")) return undefined;
  const application = ownerForProcess(process.pid, [...byPID.values()]);
  if (application !== "Ghostty" && application !== "iTerm2" && application !== "Terminal") return undefined;
  let parent = byPID.get(process.parentPID);
  const visited = new Set<number>();
  let executable: string | undefined;
  while (parent && !visited.has(parent.pid)) {
    visited.add(parent.pid);
    if (path.basename(parent.command) === "claude" && path.isAbsolute(parent.command)
      && !parent.command.includes(".app/")) {
      executable = parent.command;
      break;
    }
    parent = byPID.get(parent.parentPID);
  }
  if (!executable && isNativeClaudeBinary(process.command, home)) executable = process.command;
  return executable ? { jobId, cwd, executable, application } : undefined;
}

function sameRunningAgents(
  left: DiscoveredProviderSession["runningAgents"],
  right: DiscoveredProviderSession["runningAgents"],
): boolean {
  return left?.count === right?.count
    && left?.description === right?.description
    && (left?.mainReady === true) === (right?.mainReady === true);
}


function claudeTranscriptPath(home: string, sessionID: string, cwd: string): string {
  const project = cwd.replaceAll("/", "-").replaceAll(".", "-").replaceAll("_", "-");
  return path.join(home, ".claude", "projects", project, `${sessionID}.jsonl`);
}

async function claudeTranscriptSummary(
  environment: ProviderEnvironment,
  transcriptPath: string,
): Promise<TranscriptSummary | undefined> {
  const content = await environment.readHeadTail(transcriptPath);
  if (!content) return undefined;
  let firstUser = "";
  let customTitle = "";
  let aiTitle = "";
  let completed = false;
  let activityAt: string | undefined;
  let lifecycle: TranscriptSummary["lifecycle"];
  for (const chunk of [content.head, content.tail]) {
    // The head may contain an old completed turn. Only the current tail can
    // prove completion; a large/partial newer message must clear old evidence.
    completed = false;
    lifecycle = undefined;
    for (const line of chunk.split("\n")) {
      let value: unknown;
      try { value = JSON.parse(line); } catch {
        if (line.trim()) {
          completed = false;
          lifecycle = undefined;
        }
        continue;
      }
      if (!isRecord(value) || value.isSidechain === true) continue;
      if (value.type === "custom-title") customTitle = string(value.customTitle || value.title);
      if (value.type === "ai-title") aiTitle = string(value.aiTitle) || aiTitle;
      if (!firstUser && value.type === "user") firstUser = claudeUserText(value);
      // Only an explicit completed assistant turn is a recovery signal. Tool
      // calls, partial streams and later user input invalidate older completion;
      // bookkeeping records (titles, summaries, etc.) do not create activity.
      if (value.type === "user" && value.isMeta !== true) {
        completed = false;
      } else if (value.type === "assistant") {
        const message = isRecord(value.message) ? value.message : undefined;
        completed = message?.stop_reason === "end_turn";
      } else if (value.type === "system" && value.subtype === "turn_duration") {
        completed = true;
      } else {
        continue;
      }
      const timestamp = Date.parse(string(value.timestamp));
      if (Number.isFinite(timestamp) && (!activityAt || timestamp > Date.parse(activityAt))) {
        activityAt = new Date(timestamp).toISOString();
      }
      lifecycle = Number.isFinite(timestamp)
        ? { phase: completed ? "ready" : "working", observedAt: new Date(timestamp).toISOString() }
        : undefined;
    }
  }
  return { customTitle, firstUser, completed, ...(aiTitle ? { aiTitle } : {}), ...(activityAt ? { activityAt } : {}), ...(lifecycle ? { lifecycle } : {}) };
}

function claudeUserText(value: Record<string, unknown>): string {
  const message = isRecord(value.message) ? value.message : undefined;
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) =>
    isRecord(block) && typeof block.text === "string" ? [block.text] : []).join("\n").trim();
}

function mergeInteractiveRunningAgents(
  agents: DiscoveredProviderSession["runningAgents"],
  session: DiscoveredProviderSession,
  row: ClaudeAgentInventoryRow,
  metadata: BackgroundMetadata | undefined,
): DiscoveredProviderSession["runningAgents"] {
  if (!agents || session.presence?.state !== "open") return undefined;
  if (session.section === "needs_you") {
    return clearRunningAgentsMainReady(agents);
  }
  if (session.section === "working") {
    const liveMainBusy = string(row.status).toLowerCase() === "busy"
      || string(metadata?.status).toLowerCase() === "busy";
    return liveMainBusy ? clearRunningAgentsMainReady(agents) : { ...agents };
  }
  return undefined;
}

function inventoryTurnState(
  row: ClaudeAgentInventoryRow,
  summary: TranscriptSummary,
  authoritative: boolean,
  checkedAt: number,
  hasRunningAgents = false,
): "working" | "needs_you" | "ready" | "history" | "unknown" {
  const lifecycle = freshLifecycle(summary.lifecycle, checkedAt);
  if (!authoritative) {
    if (hasRunningAgents) return "working";
    return lifecycle?.phase === "working" ? "working"
      : lifecycle ? "ready" : "unknown";
  }
  const state = string(row.state).toLowerCase();
  if (state === "working" || state === "blocked") {
    // The background worker can remain Working or blocked after its turn has
    // completed. A fresh idle status corroborates that durable completion;
    // an alive worker alone does not prove an active conversation turn.
    const completedAt = Date.parse(summary.lifecycle?.observedAt ?? "");
    if (string(row.status).toLowerCase() === "idle" && !string(row.waitingFor)
      && !hasRunningAgents
      && summary.completed && summary.lifecycle?.phase === "ready"
      && Number.isFinite(completedAt) && completedAt <= checkedAt) return "ready";
    // Current worker activity can outpace the aggregate blocked job state.
    if (state === "blocked" && (string(row.status).toLowerCase() !== "busy" || string(row.waitingFor))) {
      return "needs_you";
    }
    return "working";
  }
  if (state === "done") return "ready";
  if (state === "failed") return "needs_you";
  if (state === "stopped") return "history";
  if (hasRunningAgents) return "working";
  if (lifecycle) return lifecycle.phase === "working" ? "working" : "ready";
  return "unknown";
}

function freshLifecycle(
  lifecycle: DiscoveredProviderSession["claudeLifecycle"] | undefined,
  checkedAt: number,
): DiscoveredProviderSession["claudeLifecycle"] | undefined {
  if (!lifecycle) return undefined;
  const observedAt = Date.parse(lifecycle.observedAt);
  return Number.isFinite(observedAt)
    && observedAt <= checkedAt
    && checkedAt - observedAt <= 30_000 ? lifecycle : undefined;
}

function meaningfulInventoryName(value: string | undefined, jobId: string | undefined): string {
  const name = string(value);
  return name && name.toLowerCase() !== string(jobId).toLowerCase() ? name : "";
}

function isKnownInventoryState(value: string | undefined): boolean {
  return value !== undefined && knownInventoryStates.has(value.toLowerCase());
}

function fullSessionID(value: string | undefined): string | undefined {
  const sessionID = string(value);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionID)
    ? sessionID.toLowerCase() : undefined;
}

function isUsableInventoryBackground(row: ClaudeAgentInventoryRow): boolean {
  return row.kind === "background"
    && !!row.id && /^[0-9a-f]{8}$/i.test(row.id)
    && path.isAbsolute(row.cwd)
    && !row.spare
    && !isInternalBackgroundMetadata(
      `${string(row.entrypoint)} ${string(row.source)} ${string(row.agent)}`.trim().toLowerCase(),
      row.cwd,
    );
}

function isInternalBackgroundMetadata(entrypoint: string, cwd: string): boolean {
  const marker = entrypoint.toLowerCase();
  const normalizedCwd = cwd.toLowerCase();
  return marker.startsWith("sdk") || marker.startsWith("observer")
    || marker.includes(".claude-mem") || marker.includes("observer-sessions")
    || normalizedCwd.includes(".claude-mem") || normalizedCwd.includes("observer-sessions");
}

function terminalApplication(value: string): "Ghostty" | "iTerm2" | "Terminal" | undefined {
  return value === "Ghostty" || value === "iTerm2" || value === "Terminal" ? value : undefined;
}

function string(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
