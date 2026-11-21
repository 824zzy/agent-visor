import {
  sessionSnapshotSchema,
  sessionHasUsableSessionResult,
  sessionLifecyclePresentation,
  sessionPresenceProjection,
  validateQuestionAnswers,
  type ChatPage,
  type ChatCommands,
  type ClientMessage,
  type SessionSection,
  type ChatImage,
  type ChatItem,
  type ChatUsageGlance,
  type ChatPendingAction,
  type ChatSettings,
  type ChatSettingsPatch,
  type ChatSettingsUpdate,
  type HistoryRepairSelection,
  type NativeHelperFocusTarget,
  type NativeHelperCodexThreadTarget,
  type NativeHelperPiRestorationUpdate,
  type NativeHelperTerminalTarget,
  type NativeHelperGhosttyResumeTarget,
  type NativeHelperGhosttyResumeDispatch,
  type NativeHelperGhosttyTerminalView,
  type SessionClass,
  type SessionConversationState,
  type SessionRouteOwnership,
  type SessionRouteState,
  type SessionTurnState,
  type SessionUnavailableReason,
  type SessionPresence,
  type SessionAttention,
  type SessionSnapshot,
  type SessionHistoryPage,
  type SessionSummary,
  type SessionLifecycleStatus,
  TRANSCRIPT_STALE_CEILING_MS,
} from "@agent-visor/protocol";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SessionFocusUnavailableError, focusUnavailableMessage } from "./session-focus-error.js";
import { navigationStep } from "./navigation-diagnostics.js";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { chatCapabilities, chatSettingsForSession, normalizeChatText, readChatPage } from "./chat.js";
import { loadSlashCommandCatalog } from "./slash-commands.js";
import { sessionDisplayTitle } from "./session-title.js";
import {
  chatCapabilitiesForState,
  conversationState,
  resolveSessionState,
  sessionTurnState,
  unavailableMessage,
  verifiedTerminalRoute,
} from "./session-state.js";
import type { CodexRouteEvent } from "./codex-turn.js";
import { CompletionAttention } from "./completion-attention.js";
import {
  RetainedHistoryStore,
  type RetainedHistoryObservation,
  type RetainedHistoryHost,
  type RetainedHistoryProvider,
  type RetainedHistoryRecord,
  type RetainedHistoryResumeCapability,
  type RetainedHistoryResumeUnavailableReason,
} from "./retained-history.js";
import {
  ResumeAttemptStore,
  ResumeCoordinator,
  type ResumeAttempt,
  type ResumeRepairValidation,
  type ResumeProviderAdapter,
  type ResumeResult,
  type ResumeWorkingDirectoryValidation,
} from "./resume.js";

export type ProviderID = "claude_code" | "codex" | "pi" | "cursor" | "zed" | "auggie" | "paseo";
export type ProviderDiscoveryAuthority = "authoritative" | "unavailable";
/** Provider evidence for a retained row; absence and read failures are unknown. */
export type RetainedHistoryLifetime = "open" | "archived" | "deleted" | "unknown";
export type RetainedHistoryOrigin = {
  provider: RetainedHistoryProvider;
  id: string;
  canonicalId: string;
  aliases?: string[];
  nativeSessionAlias?: string;
  host?: RetainedHistoryHost;
  configHome?: string;
  /** Historical closure is provenance, never current runtime proof. */
  closedAt?: string;
  desktop?: import("./retained-history.js").RetainedClaudeDesktopOrigin;
};
export type RetainedHistoryOriginLookup = (
  provider: RetainedHistoryProvider,
  sessionId: string,
) => RetainedHistoryOrigin | undefined;
export type PreviouslyObservedSessionLookup = (sessionId: string) => {
  completionIdentity: string; updatedAt: string; completionUnseen: boolean;
} | undefined;

export type HistoryRepairResult =
  | { state: "accepted" }
  | { state: "cancelled" }
  | { state: "rejected"; reason: string };

export type SessionControlTarget =
  | { kind: "herdr_surface"; target: import("./providers/herdr.js").HerdrSurfaceTarget }
  | { kind: "cmux_surface"; target: import("./providers/cmux.js").CmuxSurfaceTarget }
  | { kind: "application"; target: NativeHelperFocusTarget }
  | { kind: "terminal"; target: NativeHelperTerminalTarget }
  | { kind: "codex_thread"; target: NativeHelperCodexThreadTarget }
  | { kind: "cursor_workspace"; cwd: string }
  | ({ kind: "cursor_claude_tab"; pid: number; processStartToken?: string;
      tab?: import("./providers/cursor-claude-tab.js").CursorClaudeTab }
      & ({ workerPID: number; restored?: never } | { restored: true; workerPID?: never }))
  | { kind: "claude_background"; target: {
    jobId: string; cwd: string; executable: string;
    application: "Ghostty" | "iTerm2" | "Terminal";
    /** A terminal already running `claude attach` for this job. */
    attached?: NativeHelperTerminalTarget;
    displayed?: import("@agent-visor/protocol").NativeHelperGhosttyTerminalView;
  } }
  | { kind: "url"; url: string };

export type DiscoveredProviderSession = {
  id: string;
  provider: ProviderID;
  title?: string;
  subtitle?: string;
  project?: string;
  cwd: string;
  owner: string;
  sourceProfile?: SessionSummary["sourceProfile"];
  section: SessionSection;
  updatedAt: string;
  canOpenOwner: boolean;
  canEnterChat: boolean;
  /** Provider-owned interaction class used by ambient attention surfaces. */
  sessionClass?: SessionClass;
  /** A previously verified original-app shortcut survives absent runtime evidence. */
  retainedShortcut?: boolean;
  /** Current user-facing presence, independent of lifecycle and resume capability. */
  ambientEligible?: boolean;
  /** Verified frontend/runtime presence, independent of provider lifetime. */
  presence?: SessionPresence;
  /** Current or last-known unanswered input, independent from presence/turn. */
  attention?: SessionAttention;
  claudePresence?: SessionSummary["claudePresence"];
  managedBy?: SessionSummary["managedBy"];
  codexAttachedParentId?: string;
  authority?: number;
  /** Verified underlying identity of a conversation owned by another UI. Never match by title. */
  nativeSessionAlias?: { provider: "claude_code"; id: string };
  chatPath?: string;
  controlTarget?: SessionControlTarget;
  messageTransport?: "terminal" | "codex_app_server";
  modelCatalog?: Record<string, { displayName: string; contextWindow?: number }>;
  /** Codex app-server options verified for this session's working directory. */
  chatSettingsCatalog?: Pick<ChatSettings, "models" | "permissionProfiles">;
  codexLifecycle?: import("./providers/codex-lifecycle.js").CodexLifecycle;
  /** Local revision after Paseo subscription identity/sequence validation. */
  paseoRevision?: number;
  /** Local revision of an identity-validated Claude lifecycle file observation. */
  claudeRevision?: number;
  /** Timestamped, identity-validated Claude lifecycle evidence. */
  claudeLifecycle?: { phase: "working" | "ready"; observedAt: string };
  /** Subagents the live Claude process is still running; the session is not done. */
  runningAgents?: SessionSummary["runningAgents"];
  /** Authoritative completed response date, independent of file/metadata writes. */
  completionAt?: string;
  /** The managing client reports that this completion has already been viewed. */
  completionAcknowledged?: boolean;
  /** True only for a newly observed Claude background failure. */
  failureAlert?: boolean;
  /** Durable completion attention projected into a retained-history row. */
  completionUnseen?: boolean;
  /** Public attention placement projected into a retained-history row. */
  attentionTier?: SessionSummary["attentionTier"];
  /**
   * Claude's bounded agent inventory is authoritative for background state
   * while its snapshot is fresh. This is provider-internal evidence and is
   * stripped when the session is normalized for the client.
   */
  claudeInventoryState?: { authoritative: boolean; observedAt: number; checkedAt: number };
  /** Provider-confirmed lifetime, independent of list placement. */
  conversationState?: SessionConversationState;
  /** Current provider turn state, independent of attention ordering. */
  turnState?: SessionTurnState;
  /** Explicit lifecycle presentation resolved from provider evidence. */
  lifecycleStatus?: SessionLifecycleStatus;
  /** Provider-confirmed action route ownership, independent of transcript state. */
  routeState?: SessionRouteState;
  /** Tentative availability is distinct from a daemon-owned writer. */
  routeOwnership?: SessionRouteOwnership;
  /** Why the exact provider route is unavailable, when provider confirmed it. */
  routeUnavailableReason?: Extract<SessionUnavailableReason, "owner_only" | "provider_unavailable">;
  /** A released Codex child is still exiting and cannot be reacquired yet. */
  releasePending?: boolean;
  /** A terminal provider event proved the prior turn boundary. */
  confirmedTerminal?: boolean;
  /** Provider turn identity used by cancellation/currentness checks. */
  turnId?: string;
  /** Monotonic source-file stamp used to refresh external-owned transcripts. */
  transcriptRevision?: string;
  /** Independent server-side state/capability revision. */
  stateRevision?: number;
  /** Exact provider resolution failed; retain the transcript but remove write authority. */
  resolutionUnavailable?: boolean;
  /** Identity-only row loaded from retained history; never a live control target. */
  retainedHistory?: boolean;
  /** Attention provenance retained across restart; never a turn or liveness proof. */
  retainedCompletionIdentity?: string;
  /** True only for a closed retained row removable from Agent Visor History. */
  canRemoveHistory?: boolean;
  /** Verified provider identity/provenance used only for durable History. */
  historyIdentity?: {
    verified: boolean;
    /** False when this is durable provenance without a current CLI observation. */
    current?: boolean;
    canonicalId?: string;
    aliases?: string[];
    host?: RetainedHistoryHost;
    configHome?: string;
    desktop?: import("./retained-history.js").RetainedClaudeDesktopIdentity;
    resume?: RetainedHistoryResumeCapability;
    resumeUnavailableReason?: import("./retained-history.js").RetainedHistoryResumeUnavailableReason;
  };
  /** Explicit cold-resume capability state; never inferred from section. */
  resumeState?: SessionSummary["resumeState"];
  resumeReason?: string;
  /** A closed provider record can offer one explicit, validated repair action. */
  repairKind?: SessionSummary["repairKind"];
  repairFields?: SessionSummary["repairFields"];
};

export type ChatDeliveryEvidence = {
  /** Bounded IDs from the authoritative latest page before the send. */
  baselineUserEntryIds: string[];
  /** True only when the baseline page was not truncated before its oldest row. */
  baselineComplete: boolean;
  /** Provider-normalized text used only as a bounded fallback matcher. */
  submittedText: string;
  /** The daemon request identity, when the provider transcript preserves it. */
  requestId?: string;
  /** Renderer generation that owns this delivery's temporary resources. */
  generation?: number;
  /** False when the baseline probe was missing, empty, malformed, or partial. */
  authoritativeComplete?: boolean;
  /** Monotonic provider-time boundary for content-only fallback. */
  submittedAt?: string;
  /** Newest source timestamp in the authoritative baseline, when known. */
  baselineSourceTimestamp?: string;
};

/**
 * Operation-owned guard for a send that may wait behind native controls.
 * Implementations must check it at the provider-write boundary, not only
 * when the repository first admits the action.
 */
export type ChatSendCurrentness = () => boolean;

export type SessionRouteProbeResult = {
  routeState: Extract<SessionRouteState, "available" | "unavailable">;
  unavailableReason?: Extract<SessionUnavailableReason, "owner_only" | "provider_unavailable">;
  /** The previous native route is still closing; acquisition/focus must wait. */
  releasePending?: boolean;
  /** Writer ownership fact when the provider can classify it. */
  routeOwnership?: SessionRouteOwnership;
  /** Optional provider-confirmed current turn evidence from the acquired route. */
  turnState?: SessionTurnState;
  turnId?: string;
  /** A terminal event was confirmed even though the route child has closed. */
  confirmedTerminal?: boolean;
};

export type SessionRouteRecoveryResult = {
  recovered: boolean;
  probe: SessionRouteProbeResult;
  reason?: "release_pending" | "identity_unavailable" | "identity_mismatch";
};

export type ChatCanonicalUserEntry = Pick<Extract<ChatItem, { kind: "user" }>,
  "id" | "text" | "requestId" | "deliveryId" | "providerMessageId">;

export interface SessionControls {
  /** False when the native helper cannot currently execute terminal actions. */
  isAvailable?(): boolean;
  /** Superseded navigation did not open the session and must not mark it seen. */
  focus(session: DiscoveredProviderSession): Promise<void | "superseded">;
  /** Exact control-side checks can replace expensive provider rediscovery for navigation only. */
  revalidatesFocus?(session: DiscoveredProviderSession): boolean;
  send(
    session: DiscoveredProviderSession,
    text: string,
    images: ChatImage[],
    deliveryId?: string,
    evidence?: ChatDeliveryEvidence,
    isCurrent?: ChatSendCurrentness,
    settings?: ChatSettingsPatch,
  ): Promise<void>;
  /** Return the exact live delivery targeted by the provider cancel route. */
  activeCancelDeliveryId?(session: DiscoveredProviderSession): string | undefined;
  /** Return true only when this exact live session has a provider cancel route. */
  canCancel?(session: DiscoveredProviderSession, deliveryId?: string): boolean;
  cancel?(session: DiscoveredProviderSession, deliveryId?: string): Promise<void>;
  /** Return true only when Claude's verified terminal can receive Shift+Tab. */
  canCyclePermissionMode?(session: DiscoveredProviderSession): boolean;
  cyclePermissionMode?(session: DiscoveredProviderSession): Promise<void>;
  /** Cold Ghostty resume boundary; kept outside the live focus queue. */
  openGhosttyResume?(target: NativeHelperGhosttyResumeTarget): Promise<NativeHelperGhosttyResumeDispatch>;
  focusGhosttyTerminal?(target: NativeHelperGhosttyTerminalView): Promise<void>;
  /** Reconcile provider lifecycle and exact native target identity. */
  reconcile?(session: DiscoveredProviderSession): void;
  /** Reconcile a terminal delivery against authoritative canonical transcript rows. */
  reconcileChatPage?(
    session: DiscoveredProviderSession,
    page: ChatPage,
    authoritativeLatest?: boolean,
  ): void;
  /** Clear a completed or failed delivery from the native control registry. */
  clear?(sessionId: string, deliveryId?: string): void;
  /** Forget all state for a session that has left the authoritative catalog. */
  forget?(sessionId: string): void;
  /** Read current route ownership without acquiring a new reference. */
  codexRouteStatus?(sessionId: string): SessionRouteProbeResult;
  /** Reconcile a sticky uncertain Codex route from exact ready lifecycle evidence. */
  recoverCodexRoute?(
    sessionId: string,
    evidence: { turnState: Extract<SessionTurnState, "ready">; turnId: string },
  ): SessionRouteRecoveryResult;
  /** Notify the repository of redacted native lifecycle identities. */
  subscribeCodexRouteEvents?(listener: (event: CodexRouteEvent) => void): () => void;
  /** Release provider resources during daemon shutdown. */
  close?(): Promise<void>;
}

export interface SessionSnapshotSource {
  current(): SessionSnapshot;
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void;
  /** Push a settings-only update when a lazy Codex catalog finishes loading. */
  subscribeChatSettings?(listener: ChatSettingsListener): () => void;
  acknowledgeReady?(sessionId: string): void;
  acknowledgeFailure?(sessionId: string): void;
  chatPage?(
    sessionId: string,
    before?: number,
    limit?: number,
    generation?: number,
  ): Promise<ChatPage>;
  chatCommands?(sessionId: string): Promise<ChatCommands>;
  chatAction?(message: Extract<ClientMessage, {
    type: "send_chat" | "cancel_chat" | "respond_chat" | "cycle_permission_mode";
  }>): Promise<string | undefined>;
  /** Explicitly refresh detection for one currently unavailable row. */
  retryDetection?(sessionId: string): Promise<string | undefined>;
  focusSession?(sessionId: string): Promise<string | undefined>;
  resumeSession?(sessionId: string): Promise<ResumeResult>;
  /** A websocket opened a read lease; this never acquires a native writer. */
  chatOpened?(sessionId: string, leaseId: string): Promise<string | undefined>;
  /** A websocket stopped observing the chat view. */
  chatClosed?(sessionId: string, leaseId: string): void;
  /** Refresh exact read facts after an owner-focus transition. */
  chatRetry?(sessionId: string): Promise<string | undefined>;
  historyPage?(query?: string, cursor?: string, limit?: number): SessionHistoryPage;
  /** Remove one closed retained row from Agent Visor's History only. */
  removeHistorySession?(sessionId: string): Promise<string | undefined>;
  /** Validate and accept one explicit provider repair; never launches. */
  repairHistorySession?(
    sessionId: string,
    selection: HistoryRepairSelection | null,
  ): Promise<HistoryRepairResult>;
}

export interface ProviderAdapter {
  readonly id: ProviderID;
  discover(): Promise<DiscoveredProviderSession[]>;
  /** Release provider observers during daemon shutdown. */
  close?(): Promise<void>;
  /** Publish lifecycle changes for already discovered sessions without a catalog refresh. */
  subscribeLifecycle?(listener: (session: DiscoveredProviderSession) => void): () => void;
  /** Whether this discovery can establish provider-scoped absence for History. */
  discoveryAuthority?(): ProviderDiscoveryAuthority;
  /** Supply durable origin facts without restoring any provider control route. */
  setRetainedHistoryOriginLookup?(lookup: RetainedHistoryOriginLookup): void;
  /** Legacy observation proof is not frontend provenance or current liveness. */
  setPreviouslyObservedSessionLookup?(lookup: PreviouslyObservedSessionLookup): void;
  /** Resolve one opened conversation without relying on recent-list membership. */
  resolve?(sessionId: string): Promise<DiscoveredProviderSession | undefined>;
  /** Resolve one user focus request with bounded fresh provider identity checks. */
  resolveForFocus?(sessionId: string): Promise<DiscoveredProviderSession | undefined>;
  /** Exact provider lifetime for a bounded retained-history reconciliation. */
  historyLifetime?(sessionId: string): Promise<RetainedHistoryLifetime>;
  /** Load provider controls lazily for an opened chat, never during discovery. */
  chatSettings?(session: DiscoveredProviderSession): Promise<
    DiscoveredProviderSession["chatSettingsCatalog"]
  >;
  noteHook?(event: HookSessionEvent): void;
  /** Sessions the last discovery proved are not conversations; their hooks are dropped. */
  hiddenSessionIds?(): ReadonlySet<string>;
  /** Acknowledge a provider-owned failure while retaining its history row. */
  acknowledgeFailure?(sessionId: string): void;
  /** Validate one explicit provider repair without launching or persisting. */
  validateRepair?(
    record: import("./retained-history.js").RetainedHistoryRecord,
    selection: HistoryRepairSelection,
  ): ResumeRepairValidation;
  /** Validate one selected working directory without launching or persisting. */
  validateWorkingDirectory?(
    record: import("./retained-history.js").RetainedHistoryRecord,
    candidateCwd: string,
  ): Promise<ResumeWorkingDirectoryValidation>;
}

export type HookSessionEvent = {
  sessionId: string;
  cwd: string;
  provider: Exclude<ProviderID, "zed">;
  event: string;
  status: string;
  receivedAt: string;
  activityAt?: string;
  pid?: number;
  tty?: string;
  expectsResponse?: boolean;
  isIdle?: boolean;
  sessionFile?: string;
  tool?: string;
  toolInput?: Record<string, unknown>;
  toolUseId?: string;
  permissionSuggestions?: unknown[];
};

export type HookResponse = {
  decision: "allow" | "deny" | "ask";
  reason?: string;
  updated_input?: Record<string, unknown>;
  updated_permissions?: unknown[];
};

const piReadyRecoveryWindowMs = 90_000;
// Shared with the Codex transcript policy; the protocol constant is the
// TypeScript twin of Swift's TranscriptPhaseInferrer.defaultStaleCeiling.
const piHookReadyStaleCeilingMs = TRANSCRIPT_STALE_CEILING_MS;
const distantPast = "1970-01-01T00:00:00.000Z";
const maxPiRuntimeLinks = 64;
const maxPiRuntimeStateBytes = 1_048_576;
// ponytail: this bounds the pre-send transcript scan used to prove a new
// terminal turn. Keep it aligned with the page parser cap and raise it only
// with an explicit memory/latency review.
const maxTerminalBaselineUserEntryIds = 512;
// ponytail: bound queued + running chat operations per session before any
// transcript evidence or image payload is retained. Raise only with a
// memory/latency review; all exits release the operation reservation.
export const MAX_CHAT_ACTIONS_PER_SESSION = 32;
// Give the normal app-server handshake a short chance to populate the
// composer without making transcript loading wait on a stalled provider.
const codexSettingsFirstOpenWaitMs = 750;
const unavailablePresenceChatReadOnlyReason = "The conversation status is unavailable. Chat is read only until detection recovers.";
const unavailablePresenceChatActionReason = "Chat is read only while detection is unavailable.";
const codexSettingsCatalogTtlMs = 60_000;
// Open chats are retained independently from the bounded ambient catalog so
// pagination and refreshes cannot invalidate an exact route. Evict only
// released records; active websocket references are always retained.
const maxOpenedSessionRecords = 128;
const maxPreviouslyAmbientEligible = 512;

type SessionRepositoryOptions = {
  completionAttentionPath?: string;
  retainedHistoryPath?: string;
  resumeAttemptsPath?: string;
  piRuntimeStatePath?: string;
  bootSessionUUID?: string;
  now?: () => Date;
  /** Deterministic page-read seam for proving async session replacement. */
  chatPageReader?: (
    session: DiscoveredProviderSession,
    before?: number,
    limit?: number,
  ) => Promise<ChatPage>;
  /** Optional provider-authoritative quota seam. Missing data stays absent. */
  chatUsageGlance?: (
    session: DiscoveredProviderSession,
  ) => Promise<ChatUsageGlance | undefined>;
};

type ChatStateOperationReservation = {
  epoch: number;
  active: boolean;
};

type ChatPageReadReservation = {
  /** Exact session key used to look up current state after the await. */
  sessionId: string;
  /** Monotonic read request for this session; newer work supersedes it. */
  requestEpoch: number;
  /** Session-state epoch rejects reads that outlive forget/reuse. */
  stateEpoch: number;
  /** Renderer generation and session identity guard the captured record. */
  generation: number;
  sessionFingerprint: string;
  /** Optional operation identity for a delivery-owned baseline read. */
  deliveryKey?: string;
  active: boolean;
};

export type ChatSettingsListener = (update: ChatSettingsUpdate) => void;

type ChatSendInFlight = {
  epoch: number;
  reservation: ChatStateOperationReservation;
  promise: Promise<string | undefined>;
};

type TerminalNextTurnReservation = {
  /** The renderer/provider identity that owns this admission. */
  deliveryKey: string;
  stateEpoch: number;
  generation: number;
  /** Provider evidence must be observed after this admission. */
  admittedAt: string;
  /** Raw discovery must advance through a successful refresh of this provider. */
  admissionProviderDiscoveryGeneration: number;
  provider: ProviderID;
  /** The exact ready record that was admitted before projection. */
  previous: DiscoveredProviderSession;
  /** Set only after the native control reports a successful delivery. */
  accepted: boolean;
  acceptedAt?: string;
  /** A post-admission working boundary gates later ready settlement. */
  workingObservedAt?: string;
  workingProviderDiscoveryGeneration?: number;
  /** A ready boundary can arrive before the async send promise settles. */
  readyObservedAt?: string;
};

type PiRuntimeState = {
  path: string;
  bootSessionUUID: string;
};

type PersistedPiRuntimeLink = {
  sessionId: string;
  cwd: string;
  pid: number;
  tty: string;
  sessionFile: string;
};

type ExternalApprovalState = "pending" | "responding" | "completed" | "uncertain";

type ExternalApprovalRecord = {
  approvalId: string;
  pending: ChatPendingAction;
  receivedAt: string;
  generation: number;
  respond: (message: Extract<ClientMessage, { type: "respond_chat" }>) => Promise<void>;
  state: ExternalApprovalState;
  responseFingerprint?: string;
  responseToken: number;
  result?: string;
  inFlight?: Promise<string | undefined>;
  expiresAt: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
};

type RememberedSessionAttention = SessionAttention & {
  sourceKey: string;
};

// ponytail: completed approval results are retained briefly so a lost
// response can be replayed without invoking the provider twice. Keep this
// cap coordinated with the provider action queue and evict only terminal
// records; pending approvals are never silently replaced.
export const MAX_EXTERNAL_APPROVAL_RECORDS = 64;
export const EXTERNAL_APPROVAL_TTL_MS = 5 * 60_000;
export const EXTERNAL_APPROVAL_RESPONSE_TIMEOUT_MS = 30_000;
const RETAINED_HISTORY_LIFETIME_BATCH_SIZE = 16;
const automationChatReadOnlyReason = "Automation sessions are read only.";

const providerNames: Record<ProviderID, string> = {
  paseo: "Paseo",
  claude_code: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  cursor: "Cursor",
  zed: "Zed",
  auggie: "Auggie",
};

export class SessionRepository {
  private revision = 0;
  private fingerprint: string | undefined;
  private snapshotValue: SessionSnapshot = {
    type: "session_snapshot",
    revision: 0,
    sessions: [],
  };
  private readonly lastByProvider = new Map<ProviderID, DiscoveredProviderSession[]>();
  /** Providers whose latest discovery cannot establish absence for History. */
  private readonly providerInventoryUnavailable = new Set<ProviderID>();
  private readonly providerDiscoveryAuthority = new Map<ProviderID, ProviderDiscoveryAuthority>();
  /**
   * In-memory provenance for ambient admission. A provider may downgrade a
   * previously verified live identity to unknown/catalog while its current
   * route is being rechecked; that uncertainty must not admit a new catalog
   * row, nor should it erase an already eligible pill. This is deliberately
   * non-durable; restart/recovery provenance belongs to the retained-state
   * follow-up.
   */
  private readonly previouslyAmbientEligible = new Set<string>();
  private refreshInFlight: Promise<SessionSnapshot> | undefined;
  private readonly latestHookAtBySession = new Map<string, string>();
  private readonly hookBySession = new Map<string, HookSessionEvent>();
  private readonly piRuntimeBySession = new Map<string, HookSessionEvent>();
  private readonly acknowledgedReadyBySession = new Map<string, string>();
  private readonly completionAttention: CompletionAttention;
  private readonly retainedHistory: RetainedHistoryStore | undefined;
  private readonly resumeAttempts: ResumeAttemptStore | undefined;
  private resumeCoordinator: ResumeCoordinator | undefined;
  /** Successful live focus generation is separate from ambient presence. */
  private liveNavigationGeneration = 0;
  /** Offset of the next bounded background History lifetime batch. */
  private retainedHistoryLifetimeCursor = 0;
  private readonly acknowledgedFailureIDs = new Set<string>();
  private readonly stateRevisionBySession = new Map<string, number>();
  private readonly stateFingerprintBySession = new Map<string, string>();
  private readonly piRuntimeDiscoveryGeneration = new Map<string, number>();
  private readonly piRemovedRestorationSessionIds = new Set<string>();
  private piDiscoveryGeneration = 0;
  /** Successful provider observations used for terminal turn ordering. */
  private readonly providerDiscoveryGeneration = new Map<ProviderID, number>();
  private piRestorationFingerprint: string | undefined;
  private piRuntimeState: PiRuntimeState | undefined;
  private piRuntimeStateFingerprint: string | undefined;
  private readonly piRestorationListeners = new Set<(
    update: NativeHelperPiRestorationUpdate,
  ) => void>();
  private readonly chatBySession = new Map<string, DiscoveredProviderSession>();
  // A chat opened outside the bounded ambient catalog remains addressable by
  // its exact provider ID. Keep its latest exact facts separately so a refresh
  // cannot mistake absence from the recent list for removal of the open chat.
  private readonly openedSessionBySession = new Map<string, DiscoveredProviderSession>();
  private readonly chatOpenReferencesBySession = new Map<string, number>();
  /** Opaque per-open leases prevent an old async open from retaining a later reopen. */
  private readonly chatLeasesBySession = new Map<string, Set<string>>();
  /** Only settled leases may make an explicit retry eligible. */
  private readonly chatReadyLeasesBySession = new Map<string, Set<string>>();
  /** True after the first open attempt has settled for the current chat lease. */
  private readonly chatRouteReadyBySession = new Set<string>();
  // Settings catalogs are loaded only when a Codex chat is opened. Keep the
  // verified catalog through the normal discovery refresh so a renderer can
  // send its next-turn selection without spawning another app-server.
  private readonly chatSettingsCatalogBySession = new Map<
    string,
    {
      cwd: string;
      catalog: NonNullable<DiscoveredProviderSession["chatSettingsCatalog"]>;
      expiresAt: number;
    }
  >();
  private readonly chatSettingsCurrentBySession = new Map<
    string,
    {
      cwd: string;
      current: ChatSettings["current"];
    }
  >();
  private readonly listeners = new Set<(snapshot: SessionSnapshot) => void>();
  private readonly chatSettingsListeners = new Set<ChatSettingsListener>();
  private readonly controlBySession = new Map<string, DiscoveredProviderSession>();
  private readonly unavailableFocusBySession = new Map<string, { provider: ProviderID }>();
  private readonly externalActions = new Map<string, Map<string, ExternalApprovalRecord>>();
  private readonly hookRequests = new Map<string, HookSessionEvent>();
  /** Last-known unanswered input retained after its exact response route is lost. */
  private readonly lastKnownAttentionBySession = new Map<string, RememberedSessionAttention>();
  private controls: SessionControls | undefined;
  private readonly now: () => Date;
  private readonly chatPageReader: NonNullable<SessionRepositoryOptions["chatPageReader"]>;
  private readonly chatUsageGlance: SessionRepositoryOptions["chatUsageGlance"];
  private readonly hookResponders = new Map<string, {
    sessionId: string;
    respond(response: HookResponse): void;
  }>();
  // Renderer generations are request identity, not provider state. Keep the
  // highest generation observed per live session so an old renderer cannot
  // send after an async transcript/evidence read.
  private readonly chatGenerationBySession = new Map<string, number>();
  /** Native lifecycle changes invalidate a page revision immediately. */
  private readonly codexEventRevisionBySession = new Map<string, number>();
  /**
   * Native item identity survives route close long enough for the rollout row
   * to be flushed and reconciled. Values contain IDs only, never content.
   */
  private readonly codexNativeIdentityBySession = new Map<string, Map<string, {
    itemId: string;
    turnId: string;
    deliveryId: string;
    requestId?: string;
    expiresAt: number;
  }>>();
  private readonly codexEventPublishTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private codexRouteEventUnsubscribe: (() => void) | undefined;
  private readonly lifecycleUnsubscribers: Array<() => void> = [];
  private closed = false;
  /** Latest provider lifecycle evidence that must survive an overlapping refresh. */
  private readonly fastLifecycleBySession = new Map<string, DiscoveredProviderSession>();
  private readonly chatSendRequestIdentity = new Map<string, string>();
  private readonly chatSendDeliveryIdentity = new Map<string, string>();
  private readonly chatSendIdentityOrder: Array<{
    sessionId: string;
    requestKey: string;
    deliveryKey: string;
    pairKey: string;
  }> = [];
  private readonly chatSendResults = new Map<string, string | undefined>();
  private readonly chatSendInFlight = new Map<string, ChatSendInFlight>();
  /**
   * Synchronous terminal admission. Evidence reads and native helper writes
   * are asynchronous, so the first send must reserve the next turn before a
   * second request can observe the same ready snapshot and queue another
   * paste. The reservation is projected as busy and survives until failure
   * or provider-confirmed settlement.
   */
  private readonly terminalNextTurnBySession = new Map<string, TerminalNextTurnReservation>();
  private readonly chatStateEpochBySession = new Map<string, number>();
  // Operation-owned reservations survive bounded epoch-history eviction. A
  // delayed provider result must stay stale after 513 unrelated removals and
  // old session-ID reuse; it cannot recreate dedupe/cache state.
  // ponytail: reservations are released in the operation finally path; add a
  // durable operation journal before retaining them beyond settled promises.
  private readonly chatStateReservationsBySession = new Map<string, Set<ChatStateOperationReservation>>();
  // A page/baseline reader is also operation-owned. Its monotonic request
  // epoch prevents an older transcript result from mutating native delivery
  // evidence after a newer page or delivery has started.
  private readonly chatPageRequestEpochBySession = new Map<string, number>();
  // Renderer page reads and delivery baselines have different ownership. A
  // new page invalidates older delivery baselines, while another admitted
  // send must not invalidate a concurrent send's exact reservation.
  private readonly chatPageReadReservationsBySession = new Map<string, ChatPageReadReservation>();
  private readonly chatDeliveryPageReadReservationsBySession = new Map<string, Set<ChatPageReadReservation>>();

  constructor(
    private readonly providers: ProviderAdapter[],
    options: SessionRepositoryOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.completionAttention = new CompletionAttention(options.completionAttentionPath, this.now);
    this.retainedHistory = options.retainedHistoryPath
      ? new RetainedHistoryStore({ path: options.retainedHistoryPath, now: this.now })
      : undefined;
    const resumeAttemptsPath = options.resumeAttemptsPath
      ?? (options.retainedHistoryPath ? `${options.retainedHistoryPath}.resume-attempts.json` : undefined);
    this.resumeAttempts = resumeAttemptsPath
      ? new ResumeAttemptStore(resumeAttemptsPath, this.now)
      : undefined;
    const retainedOriginLookup: RetainedHistoryOriginLookup = (provider, sessionId) => {
      return this.retainedHistory?.getOriginForProvider(provider, sessionId);
    };
    for (const provider of this.providers) {
      provider.setRetainedHistoryOriginLookup?.(retainedOriginLookup);
      provider.setPreviouslyObservedSessionLookup?.(id => {
        const completion = this.completionAttention.latest(`${provider.id}:${id}`);
        return completion ? { completionIdentity: completion.identity, updatedAt: completion.activityAt,
          completionUnseen: !completion.seen } : undefined;
      });
      const unsubscribe = provider.subscribeLifecycle?.((session) => {
        if (session.provider === provider.id) this.applyProviderLifecycle(session);
      });
      if (unsubscribe) this.lifecycleUnsubscribers.push(unsubscribe);
    }
    this.chatPageReader = options.chatPageReader ?? readChatPage;
    this.chatUsageGlance = options.chatUsageGlance;
    const bootSessionUUID = canonicalBootSessionUUID(options.bootSessionUUID);
    if (!options.piRuntimeStatePath || !bootSessionUUID) return;
    this.piRuntimeState = { path: options.piRuntimeStatePath, bootSessionUUID };
    for (const event of readPiRuntimeLinks(this.piRuntimeState)) {
      this.latestHookAtBySession.set(event.sessionId, event.receivedAt);
      this.piRuntimeBySession.set(event.sessionId, event);
      this.piRuntimeDiscoveryGeneration.set(event.sessionId, this.piDiscoveryGeneration);
      this.providers.find((provider) => provider.id === "pi")?.noteHook?.(event);
    }
    this.piRuntimeStateFingerprint = serializePiRuntimeState(
      this.piRuntimeState,
      this.piRuntimeBySession.values(),
    );
  }

  setControls(controls: SessionControls): void {
    this.codexRouteEventUnsubscribe?.();
    this.controls = controls;
    this.resumeCoordinator = undefined;
    const resumeProviders = this.providers.filter((candidate) =>
      (candidate.id === "claude_code" || candidate.id === "codex")
      && typeof (candidate as Partial<ResumeProviderAdapter>).resumeLiveness === "function"
      && typeof (candidate as Partial<ResumeProviderAdapter>).resumeTarget === "function"
      && typeof (candidate as Partial<ResumeProviderAdapter>).reconcileResume === "function") as
      (ProviderAdapter & ResumeProviderAdapter)[];
    const providers = Object.fromEntries(resumeProviders.map((provider) => [provider.id, provider])) as
      Partial<Record<"claude_code" | "codex", ProviderAdapter & ResumeProviderAdapter>>;
    if (resumeProviders.length && this.retainedHistory && this.resumeAttempts
      && controls.openGhosttyResume && controls.focusGhosttyTerminal) {
      this.resumeCoordinator = new ResumeCoordinator({
        history: this.retainedHistory,
        providers,
        helper: {
          openGhosttyResume: controls.openGhosttyResume.bind(controls),
          focusGhosttyTerminal: controls.focusGhosttyTerminal.bind(controls),
        },
        attempts: this.resumeAttempts,
        focusLive: (session) => this.focusSession(session.id).then((error) => {
          if (error) throw new Error(error);
        }),
        liveNavigationEpoch: () => this.liveNavigationGeneration,
        onMatched: (record, attempt) => this.acknowledgeRetainedResume(record, attempt),
      });
    }
    this.codexRouteEventUnsubscribe = controls.subscribeCodexRouteEvents?.((event) => {
      this.handleCodexRouteEvent(event);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.codexRouteEventUnsubscribe?.();
    this.codexRouteEventUnsubscribe = undefined;
    for (const timer of this.codexEventPublishTimers.values()) clearTimeout(timer);
    this.codexEventPublishTimers.clear();
    this.fastLifecycleBySession.clear();
    for (const unsubscribe of this.lifecycleUnsubscribers.splice(0)) {
      try { unsubscribe(); } catch { /* one provider cannot block shutdown */ }
    }
    await Promise.allSettled(this.providers.map((provider) => provider.close?.()));
  }

  private handleCodexRouteEvent(event: CodexRouteEvent): void {
    if (this.closed) return;
    const known = this.chatBySession.has(event.threadId)
      || this.openedSessionBySession.has(event.threadId)
      || this.controlBySession.has(event.threadId);
    if (!known) return;
    this.applyCodexRouteEventState(event);
    const revision = (this.codexEventRevisionBySession.get(event.threadId) ?? 0) + 1;
    this.codexEventRevisionBySession.set(event.threadId, revision > 2_147_483_647 ? 1 : revision);
    // Delivery identity is verified only on native user rows. Tool and
    // assistant items can outnumber a prompt by orders of magnitude; keeping
    // them in this FIFO would evict the exact user identity before the
    // rollout reader reconciles the page.
    if ((event.type === "item_started" || event.type === "item_completed")
      && event.itemType === "userMessage" && event.deliveryId) {
      let identities = this.codexNativeIdentityBySession.get(event.threadId);
      if (!identities) {
        identities = new Map();
        this.codexNativeIdentityBySession.set(event.threadId, identities);
      }
      identities.set(event.itemId, {
        itemId: event.itemId,
        turnId: event.turnId,
        deliveryId: event.deliveryId,
        ...(event.requestId ? { requestId: event.requestId } : {}),
        expiresAt: Date.now() + 5 * 60_000,
      });
      while (identities.size > 64) identities.delete(identities.keys().next().value!);
    }
    // Turn boundaries are user-visible lifecycle evidence, not token/content
    // deltas. Publish them immediately; the 50 ms content coalescer must not
    // become a strict-latency floor for Working or Ready.
    if (event.type === "turn_started" || event.type === "turn_completed") {
      const pending = this.codexEventPublishTimers.get(event.threadId);
      if (pending) {
        clearTimeout(pending);
        this.codexEventPublishTimers.delete(event.threadId);
      }
      this.publish([...this.lastByProvider.values()].flat());
      return;
    }
    // Native events are redacted lifecycle signals. Coalesce a burst of
    // per-token deltas into one revision; the rollout remains the content
    // source and a later file stamp handles rows flushed after item/started.
    if (!this.codexEventPublishTimers.has(event.threadId)) {
      const timer = setTimeout(() => {
        this.codexEventPublishTimers.delete(event.threadId);
        this.publish([...this.lastByProvider.values()].flat());
      }, 50);
      timer.unref?.();
      this.codexEventPublishTimers.set(event.threadId, timer);
    }
  }

  private applyCodexRouteEventState(event: CodexRouteEvent): void {
    if (event.type !== "turn_started" && event.type !== "turn_completed") return;
    const current = this.chatBySession.get(event.threadId)
      ?? this.openedSessionBySession.get(event.threadId)
      ?? this.controlBySession.get(event.threadId);
    if (!current || current.provider !== "codex") return;
    if (current.turnId && current.turnId !== event.turnId) return;
    if (event.type === "turn_completed") {
      for (const [id, action] of this.externalActions.get(event.threadId) ?? []) {
        if (action.pending.type === "question" && action.pending.turnId === event.turnId) {
          if (action.expiryTimer) clearTimeout(action.expiryTimer);
          this.externalActions.get(event.threadId)?.delete(id);
          this.clearRememberedAttention(event.threadId, `external:${id}`);
        }
      }
    }
    const updated: DiscoveredProviderSession = event.type === "turn_started"
      ? {
        ...current,
        section: "working",
        subtitle: "Agent is working",
        turnState: "working",
        routeState: "available",
        routeOwnership: "owned",
        turnId: event.turnId,
      }
      : {
        ...current,
        section: "ready",
        subtitle: "Ready to continue",
        turnState: "ready",
        routeState: "available",
        routeOwnership: "unverified",
        ...(current.turnId === event.turnId ? { turnId: undefined } : {}),
      };
    this.rememberOpenedSession(updated);
    this.chatBySession.set(event.threadId, structuredClone(updated));
    this.controlBySession.set(event.threadId, structuredClone(updated));
  }

  private annotateCodexNativeIdentities(
    sessionId: string,
    page: ChatPage,
  ): ChatPage {
    const identities = this.codexNativeIdentityBySession.get(sessionId);
    if (!identities?.size) return page;
    const now = Date.now();
    for (const [itemId, identity] of identities) {
      if (identity.expiresAt <= now) identities.delete(itemId);
    }
    if (!identities.size) return page;
    return {
      ...page,
      items: page.items.map((item) => {
        if (item.kind !== "user") return item;
        // The native provider item ID must match the canonical row ID or its
        // preserved provider ID. Never infer a match from text or ordering.
        const identity = identities.get(item.id)
          ?? (item.providerMessageId ? identities.get(item.providerMessageId) : undefined);
        if (!identity || (item.deliveryId && item.deliveryId !== identity.deliveryId)) return item;
        return {
          ...item,
          deliveryId: item.deliveryId ?? identity.deliveryId,
          ...(item.requestId || !identity.requestId
            ? {}
            : { requestId: identity.requestId }),
          providerMessageId: item.providerMessageId ?? identity.itemId,
        };
      }),
    };
  }

  async chatOpened(sessionId: string, leaseId: string): Promise<string | undefined> {
    let leases = this.chatLeasesBySession.get(sessionId);
    if (!leases) {
      leases = new Set();
      this.chatLeasesBySession.set(sessionId, leases);
    }
    // A duplicate open callback for the same websocket lease is harmless and
    // must not create a second provider reference. The server normally calls
    // this once per lease; keeping the check here also protects direct source
    // users and shutdown races.
    if (leases.has(leaseId)) return undefined;
    leases.add(leaseId);
    this.chatOpenReferencesBySession.set(
      sessionId,
      (this.chatOpenReferencesBySession.get(sessionId) ?? 0) + 1,
    );
    let session: DiscoveredProviderSession | undefined;
    try {
      session = await this.resolveExactSession(sessionId);
      if (!session) return "This session is no longer available.";
      // Chat/read pages are observers. They retain only the websocket lease;
      // the native writer is acquired atomically by the first Send instead.
      // This leaves a competing Codex desktop owner untouched and keeps a
      // tentative Ready projection from being mistaken for ownership.
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : "The provider route is unavailable.";
    } finally {
      if (this.chatLeasesBySession.get(sessionId)?.has(leaseId)) {
        let readyLeases = this.chatReadyLeasesBySession.get(sessionId);
        if (!readyLeases) {
          readyLeases = new Set();
          this.chatReadyLeasesBySession.set(sessionId, readyLeases);
        }
        readyLeases.add(leaseId);
        this.chatRouteReadyBySession.add(sessionId);
      }
      this.trimOpenedSessionCache();
    }
  }

  chatClosed(sessionId: string, leaseId: string): void {
    const leases = this.chatLeasesBySession.get(sessionId);
    // Legacy direct callers may omit the token. Remove one oldest lease in
    // that case, while websocket callers always provide the exact identity.
    if (!leases?.has(leaseId)) return;
    leases.delete(leaseId);
    if (!leases.size) this.chatLeasesBySession.delete(sessionId);
    const readyLeases = this.chatReadyLeasesBySession.get(sessionId);
    readyLeases?.delete(leaseId);
    if (readyLeases?.size === 0) this.chatReadyLeasesBySession.delete(sessionId);
    const references = this.chatOpenReferencesBySession.get(sessionId) ?? 0;
    const lastReference = references <= 1;
    if (lastReference) {
      this.chatOpenReferencesBySession.delete(sessionId);
    } else {
      this.chatOpenReferencesBySession.set(sessionId, references - 1);
    }
    if ((this.chatOpenReferencesBySession.get(sessionId) ?? 0) <= 0) {
      this.chatRouteReadyBySession.delete(sessionId);
      this.chatReadyLeasesBySession.delete(sessionId);
    } else if (!this.chatReadyLeasesBySession.get(sessionId)?.size) {
      this.chatRouteReadyBySession.delete(sessionId);
    }
    this.trimOpenedSessionCache();
  }

  async chatRetry(sessionId: string): Promise<string | undefined> {
    if (this.isHistorySuppressedID(sessionId)) {
      return "This session was removed from Agent Visor History.";
    }
    if ((this.chatOpenReferencesBySession.get(sessionId) ?? 0) <= 0) {
      return undefined;
    }
    if (!this.chatReadyLeasesBySession.get(sessionId)?.size) return undefined;
    const previous = this.chatBySession.get(sessionId)
      ?? this.openedSessionBySession.get(sessionId);
    const codexRoute = previous?.provider === "codex"
      && previous.messageTransport === "codex_app_server"
      ? true
      : false;
    // Every Codex retry starts with a live read-only route check. A terminal
    // transcript can look ready while its native child is still closing; do
    // not let the exact read below clear that evidence before the user sees
    // the closing state.
    const liveCodexRouteProbe = codexRoute
      ? this.controls?.codexRouteStatus?.(sessionId)
      : undefined;
    if (liveCodexRouteProbe?.releasePending && previous) {
      this.publishCodexRetryRoute(sessionId, previous, liveCodexRouteProbe);
      return "The Codex route is still closing. Retry after it settles.";
    }
    const uncertainCodexRoute = previous !== undefined
      && codexRoute
      && previous.routeState === "unavailable"
      && previous.routeUnavailableReason === "provider_unavailable"
      && previous.confirmedTerminal !== true
      && previous.turnState === "working";
    try {
      // A normal retry may clear an explicit owner/provider rejection. A
      // lost app-server child is different: it may have accepted a turn whose
      // result is unknown, so first obtain fresh read-only lifecycle evidence
      // and reconcile it against the retained native identity.
      const session = await this.resolveExactSession(sessionId, true);
      if (!session) return "The session is no longer available.";
      if (uncertainCodexRoute) {
        const routeProbe = this.controls?.codexRouteStatus?.(sessionId)
          ?? liveCodexRouteProbe;
        if (routeProbe?.releasePending) {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "The Codex route is still closing. Retry after it settles.";
        }
        const expectedTurnId = routeProbe?.turnId ?? previous?.turnId;
        if (!expectedTurnId) {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "Codex could not confirm the lost turn's exact identity. Continue in Codex, then retry.";
        }
        if (session.turnState !== "ready") {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "Codex has not confirmed the lost turn is ready. Continue in Codex, then retry.";
        }
        if (!session.turnId) {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "Codex could not confirm the lost turn's exact identity. Continue in Codex, then retry.";
        }
        if (session.turnId !== expectedTurnId) {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "Codex reported a different turn identity for the lost turn. Continue in Codex, then retry.";
        }
        const recovery = this.controls?.recoverCodexRoute?.(sessionId, {
          turnState: "ready",
          turnId: session.turnId,
        });
        if (!recovery) {
          this.publishCodexRetryRoute(sessionId, previous!, routeProbe);
          return "Codex could not confirm the lost turn's exact identity. Continue in Codex, then retry.";
        }
        if (!recovery.recovered) {
          this.publishCodexRetryRoute(sessionId, previous!, recovery.probe);
          return codexRouteRecoveryMessage(recovery.reason);
        }
        const recovered = this.withCodexRouteProbe(session, recovery.probe);
        this.rememberOpenedSession(recovered);
        this.chatBySession.set(sessionId, structuredClone(recovered));
        this.controlBySession.set(sessionId, structuredClone(recovered));
      }
      // Retry re-resolves facts for the page. It deliberately does not open a
      // writer; a Send remains the only route acquisition boundary.
      this.publish([...this.lastByProvider.values()].flat());
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : "The provider route is unavailable.";
    }
  }

  private publishCodexRetryRoute(
    sessionId: string,
    previous: DiscoveredProviderSession,
    probe?: SessionRouteProbeResult,
  ): void {
    const current = this.chatBySession.get(sessionId)
      ?? this.openedSessionBySession.get(sessionId)
      ?? previous;
    const sticky = this.withCodexRouteProbe({
      ...current,
      section: previous.section,
      subtitle: previous.subtitle,
      turnState: previous.turnState,
      ...(previous.confirmedTerminal ? { confirmedTerminal: true } : {}),
    }, probe ?? {
      routeState: "unavailable",
      unavailableReason: "provider_unavailable",
      ...(previous.releasePending ? { releasePending: true } : {}),
      ...(previous.turnId ? { turnId: previous.turnId } : {}),
    });
    this.rememberOpenedSession(sticky);
    this.chatBySession.set(sessionId, structuredClone(sticky));
    this.controlBySession.set(sessionId, structuredClone(sticky));
    this.publish([...this.lastByProvider.values()].flat());
  }

  current(): SessionSnapshot {
    return structuredClone(this.snapshotValue);
  }

  /** Public, paginated retained-history seam used by Sessions and Alfred clients. */
  historyPage(query?: string, cursor?: string, limit?: number): SessionHistoryPage {
    // If a provider inventory cannot establish absence, open observations
    // remain searchable as History with unknown liveness.
    // They are never merged into the ambient snapshot or made launchable.
    const includeOpenProviders = new Set<RetainedHistoryProvider>(
      [...this.providerInventoryUnavailable].filter((provider): provider is RetainedHistoryProvider =>
        provider === "claude_code" || provider === "codex" || provider === "paseo"),
    );
    const includeOpen = includeOpenProviders.size > 0;
    const sessionForRecord = (record: RetainedHistoryRecord): DiscoveredProviderSession =>
      retainedHistorySession(
        record,
        includeOpen && !record.closedAt,
        this.resumeAttemptForRecord(record),
      );
    const page = this.retainedHistory?.page(
      query,
      cursor,
      limit,
      false,
      includeOpenProviders,
      (record) => sessionHasUsableSessionResult(sessionForRecord(record)),
    ) ?? {
      records: [],
      total: 0,
    };
    const sessions = normalize(page.records.map((record) => {
      const session = sessionForRecord(record);
      const completion = record.completionIdentity
        ? this.completionAttention.get(`${record.provider}:${record.id}`, record.completionIdentity)
          ?? this.completionAttention.get(`${record.provider}:${record.canonicalId}`, record.completionIdentity)
        : undefined;
      if (record.completionUnseen === true || (record.completionUnseen === undefined && completion && !completion.seen)) {
        session.completionUnseen = true;
        session.attentionTier = "ready";
      }
      return session;
    }));
    return {
      type: "session_history_page",
      sessions,
      total: page.total,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(page.historyWarning ? { historyWarning: page.historyWarning } : {}),
    };
  }

  async removeHistorySession(_sessionId: string): Promise<string | undefined> {
    if (!this.retainedHistory) return "Retained history is unavailable.";
    const record = this.retainedHistory.get(_sessionId);
    if (!record || !record.closedAt) return "Only closed retained sessions can be removed.";
    const result = this.retainedHistory.remove(_sessionId, "agent_visor");
    if (result === "removed") {
      this.controlBySession.delete(_sessionId);
      this.openedSessionBySession.delete(_sessionId);
      this.publish(this.filteredDiscoveredSessions([...this.lastByProvider.values()].flat()));
      return undefined;
    }
    if (result === "storage_unavailable") return "Retained history storage is unavailable.";
    return "The retained session is no longer available.";
  }

  async repairHistorySession(
    sessionId: string,
    selection: HistoryRepairSelection | null,
  ): Promise<HistoryRepairResult> {
    if (selection === null) return { state: "cancelled" };
    if (selection.kind === "working_directory") {
      return this.repairHistoryWorkingDirectory(sessionId, selection.cwd);
    }
    if (!Object.entries(selection).some(([key, value]) => key !== "kind" && value !== undefined)) {
      return { state: "rejected", reason: "A provider repair must select at least one reference." };
    }
    const store = this.retainedHistory;
    if (!store) return { state: "rejected", reason: "Retained history is unavailable." };
    const record = store.get(sessionId);
    if (!record) {
      return { state: "rejected", reason: "The retained session is no longer available." };
    }
    if (!record.closedAt) {
      return { state: "rejected", reason: "Only a closed retained session can be repaired." };
    }
    if (store.isSuppressed(record.provider, [record.id, record.canonicalId, ...(record.aliases ?? [])])) {
      return { state: "rejected", reason: "This session was removed from Agent Visor History." };
    }
    const provider = this.providers.find((candidate) => candidate.id === record.provider);
    if (!provider?.validateRepair) {
      return { state: "rejected", reason: "Provider repair is unavailable for this row." };
    }
    let validation: ResumeRepairValidation;
    try {
      validation = provider.validateRepair(record, selection);
    } catch (error) {
      return { state: "rejected", reason: error instanceof Error ? error.message : "Provider repair validation failed." };
    }
    if (validation.state !== "valid") return { state: "rejected", reason: validation.reason };
    const result = store.updateResume(record.provider, record.canonicalId, validation.capability, record);
    if (result === "updated") return { state: "accepted" };
    if (result === "storage_unavailable") {
      return { state: "rejected", reason: "Retained history storage is unavailable." };
    }
    if (result === "conflict") {
      return { state: "rejected", reason: "The retained session changed while it was being validated." };
    }
    return { state: "rejected", reason: "The retained session is no longer available." };
  }

  private async repairHistoryWorkingDirectory(
    sessionId: string,
    candidateCwd: string,
  ): Promise<HistoryRepairResult> {
    const store = this.retainedHistory;
    if (!store) return { state: "rejected", reason: "Retained history is unavailable." };
    const record = store.get(sessionId);
    if (!record) {
      return { state: "rejected", reason: "The retained session is no longer available." };
    }
    if (!record.closedAt) {
      return { state: "rejected", reason: "Only a closed retained session can be repaired." };
    }
    if (store.isSuppressed(record.provider, [record.id, record.canonicalId, ...(record.aliases ?? [])])) {
      return { state: "rejected", reason: "This session was removed from Agent Visor History." };
    }
    const provider = this.providers.find((candidate) => candidate.id === record.provider);
    if (!provider?.validateWorkingDirectory) {
      return { state: "rejected", reason: "Working-directory repair is unavailable for this row." };
    }
    const lifetime = provider.historyLifetime
      ? await provider.historyLifetime(record.canonicalId).catch(() => "unknown" as const)
      : undefined;
    if (lifetime === "archived" || lifetime === "deleted") {
      return { state: "rejected", reason: "The provider conversation is archived or deleted." };
    }
    if (lifetime === "unknown") {
      return { state: "rejected", reason: "The provider conversation lifetime is unavailable." };
    }
    let validation: ResumeWorkingDirectoryValidation;
    try {
      validation = await provider.validateWorkingDirectory(record, candidateCwd);
    } catch (error) {
      return {
        state: "rejected",
        reason: error instanceof Error ? error.message : "Working-directory repair validation failed.",
      };
    }
    if (validation.state !== "valid") return { state: "rejected", reason: validation.reason };
    const current = store.get(sessionId);
    if (!current) {
      return { state: "rejected", reason: "The retained session is no longer available." };
    }
    if (!current.closedAt) {
      return { state: "rejected", reason: "Only a closed retained session can be repaired." };
    }
    if (store.isSuppressed(current.provider, [current.id, current.canonicalId, ...(current.aliases ?? [])])) {
      return { state: "rejected", reason: "This session was removed from Agent Visor History." };
    }
    const currentLifetime = provider.historyLifetime
      ? await provider.historyLifetime(current.canonicalId).catch(() => "unknown" as const)
      : undefined;
    if (currentLifetime === "archived" || currentLifetime === "deleted") {
      return { state: "rejected", reason: "The provider conversation is archived or deleted." };
    }
    if (currentLifetime === "unknown") {
      return { state: "rejected", reason: "The provider conversation lifetime is unavailable." };
    }
    let currentValidation: ResumeWorkingDirectoryValidation;
    try {
      currentValidation = await provider.validateWorkingDirectory(current, candidateCwd);
    } catch (error) {
      return {
        state: "rejected",
        reason: error instanceof Error ? error.message : "Working-directory repair validation failed.",
      };
    }
    if (currentValidation.state !== "valid") return { state: "rejected", reason: currentValidation.reason };
    const result = store.updateWorkingDirectory(record.provider, record.canonicalId, currentValidation.cwd, record);
    if (result === "updated") return { state: "accepted" };
    if (result === "storage_unavailable") {
      return { state: "rejected", reason: "Retained history storage is unavailable." };
    }
    if (result === "conflict") {
      return { state: "rejected", reason: "The retained session changed while it was being validated." };
    }
    return { state: "rejected", reason: "The retained session is no longer available." };
  }

  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeChatSettings(listener: ChatSettingsListener): () => void {
    this.chatSettingsListeners.add(listener);
    return () => this.chatSettingsListeners.delete(listener);
  }

  subscribePiRestoration(
    listener: (update: NativeHelperPiRestorationUpdate) => void,
  ): () => void {
    this.piRestorationListeners.add(listener);
    return () => this.piRestorationListeners.delete(listener);
  }

  chatRecord(sessionId: string): DiscoveredProviderSession | undefined {
    const record = this.chatBySession.get(sessionId);
    return record ? structuredClone(record) : undefined;
  }

  hookRecord(sessionId: string): HookSessionEvent | undefined {
    const record = this.hookBySession.get(sessionId);
    return record ? structuredClone(record) : undefined;
  }

  piRestorationUpdate(): NativeHelperPiRestorationUpdate {
    const piSessions = new Map(
      (this.lastByProvider.get("pi") ?? []).map((session) => [session.id, session]),
    );
    const candidates = [...this.piRuntimeBySession.values()].flatMap((hook) => {
      const session = piSessions.get(hook.sessionId);
      const target = session?.controlTarget;
      if (hook.provider !== "pi" || hook.event === "SessionEnd"
        || hook.pid === undefined || !hook.tty || !hook.sessionFile
        || !isPersistedRegularFile(hook.sessionFile) || !isExistingDirectory(hook.cwd)
        || session?.provider !== "pi" || session.owner !== "Ghostty"
        || !session.chatPath
        || path.resolve(session.chatPath) !== path.resolve(hook.sessionFile)
        || session.cwd !== hook.cwd
        || target?.kind !== "terminal" || target.target.application !== "Ghostty"
        || target.target.cwd !== hook.cwd
        || normalizedTTY(target.target.tty) !== normalizedTTY(hook.tty)) return [];
      return [{
        sessionId: hook.sessionId,
        sessionFile: hook.sessionFile,
        cwd: hook.cwd,
        ...(session.title ? { sessionName: session.title } : {}),
        pid: hook.pid,
        tty: hook.tty,
      }];
    }).sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    const removeCandidateSessionIds = new Set(this.piRemovedRestorationSessionIds);
    for (const [sessionId, hook] of this.piRuntimeBySession) {
      const session = piSessions.get(sessionId);
      const hasFreshDiscovery = (this.piRuntimeDiscoveryGeneration.get(sessionId) ?? Infinity)
        < this.piDiscoveryGeneration;
      if ((hook.sessionFile && !isPersistedRegularFile(hook.sessionFile))
        || !isExistingDirectory(hook.cwd)
        || (hasFreshDiscovery && session?.owner !== "Ghostty")) {
        removeCandidateSessionIds.add(sessionId);
      }
    }
    return {
      candidates,
      liveSessionIds: [...this.piRuntimeBySession.keys()].sort(),
      removeCandidateSessionIds: [...removeCandidateSessionIds].sort(),
      cleanTermination: false,
    };
  }

  private sessionAttention(session: DiscoveredProviderSession): SessionAttention | undefined {
    const remembered = this.lastKnownAttentionBySession.get(session.id);
    const candidates: Array<SessionAttention & { sourceKey?: string }> = [];
    if (session.attention) candidates.push(session.attention);
    if (remembered) candidates.push(remembered);

    for (const record of this.externalActions.get(session.id)?.values() ?? []) {
      const sourceKey = `external:${record.approvalId}`;
      const observedAt = record.receivedAt;
      if (record.state === "pending" || record.state === "responding") {
        candidates.push({ kind: sessionAttentionKind(record.pending.type), evidence: "current", observedAt, sourceKey });
      } else if (record.state === "uncertain") {
        candidates.push({ kind: sessionAttentionKind(record.pending.type), evidence: "last_known", observedAt, sourceKey });
      }
    }
    for (const [key, request] of this.hookRequests) {
      if (request.sessionId !== session.id) continue;
      const action = pendingChatAction(request);
      if (!action) continue;
      const sourceKey = `hook:${key}`;
      const rememberedForHook = remembered?.sourceKey === sourceKey
        && Date.parse(remembered.observedAt) >= Date.parse(request.activityAt ?? request.receivedAt);
      if (!rememberedForHook) {
        candidates.push({
          kind: sessionAttentionKind(action.type),
          evidence: "current",
          observedAt: request.activityAt ?? request.receivedAt,
          sourceKey,
        });
      }
    }

    const winner = candidates
      .filter((candidate) => Number.isFinite(Date.parse(candidate.observedAt)))
      .sort((left, right) => {
        const dateDifference = Date.parse(right.observedAt) - Date.parse(left.observedAt);
        if (dateDifference !== 0) return dateDifference;
        return left.evidence === right.evidence ? 0 : left.evidence === "current" ? -1 : 1;
      })[0];
    return winner ? {
      kind: winner.kind,
      evidence: winner.evidence,
      observedAt: winner.observedAt,
    } : undefined;
  }

  private rememberLastKnownAttention(
    sessionId: string,
    kind: SessionAttention["kind"],
    observedAt: string,
    sourceKey: string,
  ): void {
    if (!Number.isFinite(Date.parse(observedAt))) return;
    const previous = this.lastKnownAttentionBySession.get(sessionId);
    if (previous && Date.parse(previous.observedAt) > Date.parse(observedAt)) return;
    this.lastKnownAttentionBySession.set(sessionId, {
      kind,
      evidence: "last_known",
      observedAt,
      sourceKey,
    });
  }

  private clearRememberedAttention(sessionId: string, sourceKey?: string): void {
    const remembered = this.lastKnownAttentionBySession.get(sessionId);
    if (!remembered || sourceKey === undefined || remembered.sourceKey === sourceKey) {
      this.lastKnownAttentionBySession.delete(sessionId);
    }
  }

  pendingAction(sessionId: string): ChatPendingAction | undefined {
    return this.pendingActions(sessionId)[0];
  }

  /** Return every still-actionable approval/question for one exact session. */
  pendingActions(sessionId: string): ChatPendingAction[] {
    const external = [...(this.externalActions.get(sessionId)?.values() ?? [])]
      .filter((record) => record.state === "pending" || record.state === "responding"
        || (record.state === "uncertain" && record.pending.type === "question"))
      .sort((left, right) => left.receivedAt.localeCompare(right.receivedAt))
      .map((record) => ({
        ...structuredClone(record.pending),
        ...(record.pending.type === "question" && record.state === "uncertain" ? { responseAvailable: false } : {}),
        ...(record.state === "responding" ? { responding: true } : {}),
      }));
    for (const [key, request] of this.hookRequests) {
      if (request.sessionId !== sessionId) continue;
      const action = pendingChatAction(request);
      if (action) external.push({ ...action, ...(action.type === "question" && !this.hookResponders.has(key) ? { responseAvailable: false } : {}) });
    }
    return external;
  }

  registerExternalAction(
    sessionId: string,
    pending: ChatPendingAction,
    respond: (message: Extract<ClientMessage, { type: "respond_chat" }>) => Promise<void>,
    generation?: number,
  ): () => void {
    this.pruneExternalActions(sessionId);
    const currentGeneration = this.chatGenerationBySession.get(sessionId) ?? 1;
    if (generation !== undefined && generation !== currentGeneration
      && (pending.type !== "question" || generation > currentGeneration)) {
      // Codex can finish registering an approval after a page refresh. Do
      // not attach that provider callback to the newer renderer generation.
      return () => undefined;
    }
    const approvalId = pending.approvalId ?? pending.toolUseId;
    let records = this.externalActions.get(sessionId);
    if (!records) {
      records = new Map();
      this.externalActions.set(sessionId, records);
    }
    const existing = records.get(approvalId);
    if (existing) {
      // A provider replay for the same approval must not replace its responder
      // or reset an in-flight response. The first exact route owns the ID.
      return () => undefined;
    }
    if (this.externalActionCount() >= MAX_EXTERNAL_APPROVAL_RECORDS) {
      // Fail closed when every retained record is actionable. The provider
      // remains unacknowledged rather than silently routing it to another ID.
      return () => undefined;
    }
    const receivedAt = new Date().toISOString();
    const record: ExternalApprovalRecord = {
      approvalId,
      pending: structuredClone(pending),
      receivedAt,
      generation: generation ?? currentGeneration,
      respond,
      state: "pending",
      responseToken: 0,
      expiresAt: Date.now() + EXTERNAL_APPROVAL_TTL_MS,
    };
    if (pending.type !== "question") {
      record.expiryTimer = setTimeout(() => this.expireExternalAction(sessionId, approvalId), EXTERNAL_APPROVAL_TTL_MS);
      record.expiryTimer.unref?.();
    }
    records.set(approvalId, record);
    this.publish([...this.lastByProvider.values()].flat());
    return () => {
      const current = this.externalActions.get(sessionId)?.get(approvalId);
      if (current?.respond === respond && current.state === "pending") {
        if (current.pending.type === "question") {
          current.state = "uncertain";
          current.result = "This question must be answered in its owning app.";
          current.expiresAt = Infinity;
          this.rememberLastKnownAttention(
            sessionId, sessionAttentionKind(current.pending.type), current.receivedAt, `external:${approvalId}`,
          );
          this.publish([...this.lastByProvider.values()].flat());
          return;
        }
        if (current.expiryTimer) clearTimeout(current.expiryTimer);
        this.rememberLastKnownAttention(
          sessionId, sessionAttentionKind(current.pending.type), current.receivedAt, `external:${approvalId}`,
        );
        const currentRecords = this.externalActions.get(sessionId);
        currentRecords?.delete(approvalId);
        if (currentRecords?.size === 0) this.externalActions.delete(sessionId);
        this.publish([...this.lastByProvider.values()].flat());
      }
    };
  }

  private externalActionCount(): number {
    let count = 0;
    for (const records of this.externalActions.values()) count += records.size;
    return count;
  }

  private pruneExternalActions(sessionId?: string): void {
    const entries = sessionId === undefined
      ? [...this.externalActions.entries()]
      : [[sessionId, this.externalActions.get(sessionId)] as const];
    const now = Date.now();
    for (const [id, records] of entries) {
      if (!records) continue;
      for (const [approvalId, record] of records) {
        if (record.state === "pending" || record.state === "responding") continue;
        if (record.expiresAt > now) continue;
        if (record.expiryTimer) clearTimeout(record.expiryTimer);
        records.delete(approvalId);
        this.clearRememberedAttention(id, `external:${approvalId}`);
      }
      if (records.size === 0) this.externalActions.delete(id);
    }
  }

  private expireExternalAction(sessionId: string, approvalId: string): void {
    const record = this.externalActions.get(sessionId)?.get(approvalId);
    if (!record) return;
    if (record.state === "pending" || record.state === "responding") {
      record.state = "uncertain";
      record.result = "This approval expired before the provider confirmed it.";
      record.responseToken += 1;
      record.inFlight = undefined;
      record.expiresAt = Date.now() + EXTERNAL_APPROVAL_TTL_MS;
      record.expiryTimer = setTimeout(
        () => this.expireExternalAction(sessionId, approvalId),
        EXTERNAL_APPROVAL_TTL_MS,
      );
      record.expiryTimer.unref?.();
      this.rememberLastKnownAttention(
        sessionId, sessionAttentionKind(record.pending.type), record.receivedAt, `external:${approvalId}`,
      );
      this.publish([...this.lastByProvider.values()].flat());
      return;
    }
    const records = this.externalActions.get(sessionId);
    records?.delete(approvalId);
    this.clearRememberedAttention(sessionId, `external:${approvalId}`);
    if (records?.size === 0) this.externalActions.delete(sessionId);
  }

  private invalidateExternalActions(sessionId: string, reason: string, viewChanged = false): void {
    const records = this.externalActions.get(sessionId);
    if (!records) return;
    for (const record of records.values()) {
      if (viewChanged && record.pending.type === "question") continue;
      if (record.state === "completed" || record.state === "uncertain") continue;
      record.state = "uncertain";
      record.result = reason;
      record.responseToken += 1;
      record.inFlight = undefined;
      if (record.expiryTimer) clearTimeout(record.expiryTimer);
      record.expiresAt = Date.now() + EXTERNAL_APPROVAL_TTL_MS;
      record.expiryTimer = setTimeout(
        () => this.expireExternalAction(sessionId, record.approvalId),
        EXTERNAL_APPROVAL_TTL_MS,
      );
      record.expiryTimer.unref?.();
      this.rememberLastKnownAttention(
        sessionId, sessionAttentionKind(record.pending.type), record.receivedAt, `external:${record.approvalId}`,
      );
    }
  }

  private respondExternalAction(
    sessionId: string,
    message: Extract<ClientMessage, { type: "respond_chat" }>,
  ): Promise<string | undefined> {
    const approvalId = message.approvalId ?? message.toolUseId;
    const record = this.externalActions.get(sessionId)?.get(approvalId);
    if (!record || record.pending.toolUseId !== message.toolUseId) {
      return Promise.resolve("This approval is no longer waiting for a response.");
    }
    const responseGeneration = record.pending.type === "question"
      ? this.chatGenerationBySession.get(sessionId) ?? record.generation : record.generation;
    if (message.generation !== undefined && message.generation !== responseGeneration) {
      return Promise.resolve("This approval belongs to an older session generation.");
    }
    const responseFingerprint = responseIdentity(message);
    if (record.state === "completed" || record.state === "uncertain") {
      if (record.responseFingerprint === undefined
        || record.responseFingerprint === responseFingerprint) {
        return Promise.resolve(record.result);
      }
      return Promise.resolve("This approval already has a different response.");
    }
    if (record.state === "responding") {
      if (record.responseFingerprint !== responseFingerprint) {
        return Promise.resolve("This approval is already responding with a different response.");
      }
      return record.inFlight ?? Promise.resolve("This approval response is still settling.");
    }
    // Reserve the exact approval synchronously before entering provider code.
    record.state = "responding";
    record.responseFingerprint = responseFingerprint;
    const responseToken = ++record.responseToken;
    const operation = this.invokeExternalResponse(sessionId, record, message, responseToken);
    record.inFlight = operation;
    return operation;
  }

  private async invokeExternalResponse(
    sessionId: string,
    record: ExternalApprovalRecord,
    message: Extract<ClientMessage, { type: "respond_chat" }>,
    responseToken: number,
  ): Promise<string | undefined> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const provider = Promise.resolve()
      .then(() => record.respond(message))
      .then(() => undefined, (error: unknown) => (
        error instanceof Error ? error.message : "The provider rejected this approval."
      ));
    const deadline = new Promise<string>((resolve) => {
      timeout = setTimeout(() => resolve("The provider approval response timed out."), EXTERNAL_APPROVAL_RESPONSE_TIMEOUT_MS);
      timeout.unref?.();
    });
    const result = await Promise.race([provider, deadline]);
    if (timeout) clearTimeout(timeout);
    if (record.responseToken !== responseToken || record.state !== "responding") {
      return record.result;
    }
    record.inFlight = undefined;
    record.result = result;
    record.state = result === undefined ? "completed" : "uncertain";
    if (result === undefined) {
      this.clearRememberedAttention(sessionId, `external:${record.approvalId}`);
    } else {
      this.rememberLastKnownAttention(
        sessionId, sessionAttentionKind(record.pending.type), record.receivedAt, `external:${record.approvalId}`,
      );
    }
    if (record.pending.type === "question" && result !== undefined) {
      record.expiresAt = Infinity;
      return result;
    }
    record.expiresAt = Date.now() + EXTERNAL_APPROVAL_TTL_MS;
    if (record.expiryTimer) clearTimeout(record.expiryTimer);
    record.expiryTimer = setTimeout(
      () => this.expireExternalAction(
        sessionId,
        record.approvalId,
      ),
      EXTERNAL_APPROVAL_TTL_MS,
    );
    // sessionId is intentionally not taken from the response payload: use the
    // exact registration scope when scheduling result-cache cleanup.
    record.expiryTimer.unref?.();
    return result;
  }

  registerHookResponder(
    sessionId: string,
    toolUseId: string,
    respond: (response: HookResponse) => void,
  ): () => void {
    const key = JSON.stringify([sessionId, toolUseId]);
    if (!this.hookRequests.has(key) || this.hookResponders.has(key)) {
      respond({ decision: "ask" });
      return () => undefined;
    }
    this.hookResponders.set(key, { sessionId, respond });
    this.publish([...this.lastByProvider.values()].flat());
    return () => {
      const current = this.hookResponders.get(key);
      if (current?.respond !== respond) return;
      this.hookResponders.delete(key);
      if (this.hookRequests.get(key)?.tool === "AskUserQuestion") {
        const request = this.hookRequests.get(key);
        if (request) {
          this.rememberLastKnownAttention(
            sessionId, "question", request.activityAt ?? request.receivedAt, `hook:${key}`,
          );
        }
        this.publish([...this.lastByProvider.values()].flat());
        return;
      }
      const request = this.hookRequests.get(key);
      if (request) {
        const action = pendingChatAction(request);
        if (action) {
          this.rememberLastKnownAttention(
            sessionId, sessionAttentionKind(action.type), request.activityAt ?? request.receivedAt, `hook:${key}`,
          );
        }
      }
      this.hookRequests.delete(key);
      const hook = this.hookBySession.get(sessionId);
      if (hook?.expectsResponse && hook.toolUseId === toolUseId) {
        this.hookBySession.delete(sessionId);
      }
      this.publish([...this.lastByProvider.values()].flat());
    };
  }

  async chatPage(
    sessionId: string,
    before?: number,
    limit?: number,
    generation?: number,
  ): Promise<ChatPage> {
    const hook = this.hookBySession.get(sessionId);
    const discovered = this.chatBySession.get(sessionId);
    let record = discovered;
    if (!record || record.provider === "codex") {
      // Ambient discovery is intentionally bounded. Resolve the exact opened
      // conversation so age or catalog membership cannot imply archival.
      record = await this.resolveExactSession(sessionId) ?? (hook ? hookSession(hook) : discovered);
    }
    if (!record) {
      this.controls?.clear?.(sessionId);
      return unavailableChatPage(sessionId, "This session is no longer available.");
    }
    const generationError = generation === undefined
      ? this.ensureChatGeneration(sessionId)
      : this.acceptAuthoritativeChatGeneration(
        sessionId, generation, before === undefined,
      );
    if (generationError) {
      return unavailableChatPage(sessionId, generationError);
    }
    const pageGeneration = this.chatGenerationBySession.get(sessionId);
    if (pageGeneration === undefined) {
      return unavailableChatPage(sessionId, "This chat session has no authoritative generation.");
    }
    const pageReservation = this.reserveChatPageRead(
      sessionId,
      pageGeneration,
      record,
    );
    let chatRecord = this.withFreshChatSettingsCatalog(sessionId, record);
    const presenceUnavailable = this.isPresenceUnavailable(sessionId)
      || chatRecord.presence?.state === "unknown";
    const settingsProvider = this.providers.find((provider) => provider.id === record.provider);
    let initialPageMetadata: ChatPage["metadata"];
    let initialPageReturned = false;
    let settingsCatalogPromise: Promise<NonNullable<DiscoveredProviderSession["chatSettingsCatalog"]> | undefined> | undefined;
    if (record.provider === "codex" && !chatRecord.chatSettingsCatalog && settingsProvider?.chatSettings) {
      settingsCatalogPromise = settingsProvider.chatSettings(record).then(
        (catalog) => {
          if (!catalog) return undefined;
          const current = this.chatBySession.get(sessionId);
          if (current && sessionActionFingerprint(current) === sessionActionFingerprint(record)) {
            this.chatSettingsCatalogBySession.set(sessionId, {
              cwd: record.cwd,
              catalog,
              expiresAt: Date.now() + codexSettingsCatalogTtlMs,
            });
            chatRecord = { ...current, chatSettingsCatalog: catalog };
            // Keep the catalog out of the discovered session record. The
            // session cache has an explicit TTL; a copied catalog would
            // otherwise survive refreshes indefinitely.
            if (initialPageReturned && before === undefined
              && this.chatPageRequestEpochBySession.get(sessionId) === pageReservation.requestEpoch
              && this.chatGenerationBySession.get(sessionId) === pageGeneration) {
              this.publishChatSettingsUpdate(
                sessionId,
                pageGeneration,
                chatRecord,
                initialPageMetadata,
              );
            }
          }
          return catalog;
        },
        () => undefined,
      );
    }
    this.controls?.reconcile?.(this.projectedTerminalSession(chatRecord));
    try {
      const pageRead = this.chatPageReader(chatRecord, before, limit);
      if (settingsCatalogPromise) {
        await Promise.race([
          settingsCatalogPromise.then(() => undefined),
          new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, codexSettingsFirstOpenWaitMs);
            timeout.unref?.();
          }),
        ]);
      }
      const page = this.annotateCodexNativeIdentities(sessionId, await pageRead);
      const chatSettings = before === undefined
        ? chatSettingsForSession(chatRecord, page.metadata)
        : undefined;
      if (before === undefined) initialPageMetadata = page.metadata;
      const projectedRecord = this.projectedTerminalSession(chatRecord);
      const resolvedState = resolveSessionState(projectedRecord, {
        nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
      });
      page.sessionState = resolvedState;
      page.stateRevision = this.stateRevisionForSession(chatRecord, resolvedState);
      // The reader's initial capabilities may have been computed before the
      // exact route probe completed. Reapply the same current-state policy
      // used by session summaries and actions before adding transcript-only
      // pending/cancel evidence below.
      page.capabilities = {
        ...page.capabilities,
        ...chatCapabilitiesForState(projectedRecord, {
          nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
        }),
      };
      if (chatSettings) {
        page.chatSettings = chatSettings;
      }
      // Revalidate before any post-read native reconciliation or capability
      // mutation. A late R1 is data for the renderer only; it cannot rewind
      // delivery evidence established by a newer R2/baseline.
      if (!this.isChatPageReadCurrent(pageReservation)) return page;
      if (chatSettings) {
        this.chatSettingsCurrentBySession.set(sessionId, {
          cwd: chatRecord.cwd,
          current: chatSettings.current,
        });
      }
      if (before === undefined && this.chatUsageGlance) {
        try {
          const usage = await this.chatUsageGlance(chatRecord);
          const providerMatches = (chatRecord.provider === "codex" && usage?.provider === "codex")
            || (chatRecord.provider === "claude_code" && usage?.provider === "claude");
          if (this.isChatPageReadCurrent(pageReservation) && providerMatches && usage) {
            page.metadata = { ...(page.metadata ?? {}), usageGlance: usage };
          }
        } catch {
          // Usage is an optional status enhancement. A provider/tool failure
          // must leave the page valid and omit the value, never fabricate it.
        }
      }
      // Earlier pages are renderer history, never authoritative native
      // delivery evidence. Keep this call latest-only so a future control
      // implementation cannot accidentally treat `false` as permission.
      if (before === undefined) {
        this.controls?.reconcileChatPage?.(projectedRecord, page, true);
      }
      if (chatRecord.messageTransport === "terminal" && this.controls?.isAvailable?.() === false) {
        const readOnlyReason = "The native helper is unavailable. Terminal chat is read only until it recovers.";
        page.capabilities.canSendText = false;
        page.capabilities.canSendImages = false;
        page.capabilities.canCancel = false;
        delete page.capabilities.cancelDeliveryId;
        page.capabilities.readOnlyReason = readOnlyReason;
        page.capabilities.unavailableReason = "native_helper_unavailable";
      }
      const canCyclePermissionMode = page.capabilities.canCyclePermissionMode === true
        && this.controls?.canCyclePermissionMode?.(projectedRecord) === true;
      page.capabilities.canCyclePermissionMode = canCyclePermissionMode;
      // A transcript transport is not enough to cancel. Keep the page honest
      // when the daemon has no live helper or daemon-owned Codex turn. The
      // capability and identity are derived from one live control lookup so a
      // page cannot advertise a route for an unrelated delivery.
      const cancelDeliveryId = this.controls?.activeCancelDeliveryId?.(projectedRecord);
      const canCancel = cancelDeliveryId !== undefined
        && (this.controls?.canCancel?.(projectedRecord, cancelDeliveryId) ?? false);
      page.capabilities.canCancel = canCancel;
      if (canCancel) page.capabilities.cancelDeliveryId = cancelDeliveryId;
      else delete page.capabilities.cancelDeliveryId;
      const pendingActions = this.pendingActions(sessionId);
      if (pendingActions.length) {
        page.pendingAction = pendingActions[0] ?? null;
        page.pendingActions = pendingActions;
        page.capabilities.canApprove = !presenceUnavailable
          && pendingActions.some((action) => action.type === "approval");
        page.capabilities.canAnswer = !presenceUnavailable
          && pendingActions.some((action) => action.type === "question" && action.responseAvailable !== false);
      }
      if (chatRecord.sessionClass === "automation") {
        // Automation may expose pending provider state for inspection, but it
        // must never turn that state into a writable Agent Visor action card.
        page.capabilities.canSendText = false;
        page.capabilities.canSendImages = false;
        page.capabilities.canCancel = false;
        page.capabilities.canApprove = false;
        page.capabilities.canAnswer = false;
        delete page.capabilities.cancelDeliveryId;
        delete page.capabilities.canCyclePermissionMode;
        delete page.capabilities.maxTextBytes;
        page.capabilities.readOnlyReason = automationChatReadOnlyReason;
      }
      if (presenceUnavailable) {
        page.capabilities.canSendText = false;
        page.capabilities.canSendImages = false;
        page.capabilities.canCancel = false;
        page.capabilities.canApprove = false;
        page.capabilities.canAnswer = false;
        delete page.capabilities.cancelDeliveryId;
        delete page.capabilities.canCyclePermissionMode;
        delete page.capabilities.maxTextBytes;
        page.capabilities.readOnlyReason = unavailablePresenceChatReadOnlyReason;
      }
      // The catalog may have completed while optional usage/reconciliation
      // awaits were in flight. Attach it before returning the first page so
      // that narrow timing window does not rely on the later update event.
      if (before === undefined && !page.chatSettings && chatRecord.chatSettingsCatalog) {
        const finalChatSettings = chatSettingsForSession(chatRecord, page.metadata);
        if (finalChatSettings) {
          page.chatSettings = finalChatSettings;
          this.chatSettingsCurrentBySession.set(sessionId, {
            cwd: chatRecord.cwd,
            current: finalChatSettings.current,
          });
        }
      }
      return page;
    } finally {
      initialPageReturned = true;
      this.releaseChatPageRead(sessionId, pageReservation);
    }
  }

  async chatCommands(sessionId: string): Promise<ChatCommands> {
    const session = this.chatBySession.get(sessionId)
      ?? (this.hookBySession.get(sessionId)
        ? hookSession(this.hookBySession.get(sessionId)!)
        : undefined);
    if (!session) {
      return { type: "chat_commands", sessionId, commands: [], truncated: false };
    }
    const catalog = await loadSlashCommandCatalog(session.cwd);
    return {
      type: "chat_commands",
      sessionId,
      ...catalog,
    };
  }

  private withFreshChatSettingsCatalog(
    sessionId: string,
    session: DiscoveredProviderSession,
  ): DiscoveredProviderSession {
    if (session.provider !== "codex") return session;
    const cached = this.cachedChatSettingsCatalog(sessionId, session.cwd);
    if (cached) return { ...session, chatSettingsCatalog: cached };
    // A catalog copied onto a discovered record is safe only when it also has
    // a live session-cache entry. Strip it when the cache expires so sends
    // cannot silently validate against stale provider choices.
    if (!session.chatSettingsCatalog) return session;
    const { chatSettingsCatalog: _staleCatalog, ...withoutCatalog } = session;
    return withoutCatalog;
  }

  private cachedChatSettingsCatalog(
    sessionId: string,
    cwd: string,
  ): NonNullable<DiscoveredProviderSession["chatSettingsCatalog"]> | undefined {
    const cached = this.chatSettingsCatalogBySession.get(sessionId);
    if (!cached || cached.cwd !== cwd || cached.expiresAt <= Date.now()) {
      if (cached) this.chatSettingsCatalogBySession.delete(sessionId);
      return undefined;
    }
    return cached.catalog;
  }

  private publishChatSettingsUpdate(
    sessionId: string,
    generation: number,
    session: DiscoveredProviderSession,
    metadata: ChatPage["metadata"],
  ): void {
    const settings = chatSettingsForSession(session, metadata);
    if (!settings) return;
    this.chatSettingsCurrentBySession.set(sessionId, {
      cwd: session.cwd,
      current: settings.current,
    });
    const update: ChatSettingsUpdate = {
      type: "chat_settings_update",
      sessionId,
      generation,
      settings,
    };
    for (const listener of this.chatSettingsListeners) listener(structuredClone(update));
  }

  async focusSession(sessionId: string): Promise<string | undefined> {
    if (this.isHistorySuppressedID(sessionId)) {
      return "This session was removed from Agent Visor History.";
    }
    let session = this.controlBySession.get(sessionId);
    if (session?.owner === "Codex CLI" && !session.controlTarget) {
      this.invalidateFocus(session, "route_missing");
      return "Agent Visor couldn’t identify this conversation’s Codex CLI terminal. Open it directly in your terminal.";
    }
    if (session?.owner === "Herdr" && session.controlTarget?.kind !== "herdr_surface") {
      this.invalidateFocus(session, "route_missing");
      return "Agent Visor could not verify this conversation’s current Herdr pane. No new session was created.";
    }
    if (!session || !this.controls) {
      navigationStep("focus_check", { focusReason: session ? "controls_unavailable" : "session_missing", outcome: "failed" });
      return focusUnavailableMessage;
    }
    const completion = this.readyCompletionIdentity(sessionId);
    // Claude terminals can enter Agent View or another conversation without
    // changing their PID. Revalidate both interactive and background targets
    // so a click cannot reuse a cached route to the wrong screen.
    if (!this.controls.revalidatesFocus?.(session) && (session.provider === "paseo" || (session.provider === "codex"
      && (session.controlTarget?.kind === "terminal" || session.controlTarget?.kind === "herdr_surface"))
      || (session.provider === "claude_code"
      && (session.controlTarget?.kind === "cursor_claude_tab" || session.controlTarget?.kind === "claude_background"
        || (session.controlTarget?.kind === "url" && session.historyIdentity?.desktop !== undefined)
        || session.controlTarget?.kind === "cmux_surface"
        || session.controlTarget?.kind === "herdr_surface"
        || session.controlTarget?.kind === "terminal")))) {
      const resolved = await this.resolveExactSession(sessionId, false, true);
      if (!resolved || resolved.resolutionUnavailable || !resolved.controlTarget) {
        this.invalidateFocus(session, "lookup_unavailable");
        return focusUnavailableMessage;
      }
      session = resolved;
    }
    if (!session.controlTarget) {
      this.invalidateFocus(session, "route_missing");
      return focusUnavailableMessage;
    }
    if (isTerminalChatRoute(session) && this.terminalNextTurnBySession.has(sessionId)) {
      return unavailableMessage("turn_in_progress");
    }
    const reservation = this.reserveChatStateOperation(
      sessionId,
      this.chatStateEpoch(sessionId),
    );
    if (!reservation) {
      return "Too many chat actions are queued for this session.";
    }
    try {
      const result = await this.controls.focus(structuredClone(session));
      if (result === "superseded") return undefined;
      this.noteSuccessfulLiveNavigation();
      // Focus can fail or outlive the completion the user clicked. Only a
      // successful opening of that same completion may demote its pill.
      if (completion !== undefined && completion === this.readyCompletionIdentity(sessionId)) {
        this.acknowledgeReady(sessionId);
      }
      return undefined;
    } catch (error) {
      if (error instanceof SessionFocusUnavailableError) this.invalidateFocus(session, "native_focus_failed");
      return error instanceof Error ? error.message : "Exact session focus failed.";
    } finally {
      this.releaseChatStateOperation(sessionId, reservation);
    }
  }

  private invalidateFocus(session: DiscoveredProviderSession,
    focusReason: "lookup_unavailable" | "route_missing" | "native_focus_failed"): void {
    const current = this.controlBySession.get(session.id);
    if (!current || current.provider !== session.provider
      || !isDeepStrictEqual(current.controlTarget, session.controlTarget)) return;
    navigationStep("route_invalidated", { focusReason, targetKind: session.controlTarget?.kind });
    this.unavailableFocusBySession.set(session.id, { provider: session.provider });
    this.publish([...this.lastByProvider.values()].flat());
  }

  private projectFocusAvailability(session: DiscoveredProviderSession): DiscoveredProviderSession {
    if (this.unavailableFocusBySession.get(session.id)?.provider !== session.provider) return session;
    const { controlTarget: _target, ...record } = session;
    return { ...record, canOpenOwner: false, ambientEligible: false, resolutionUnavailable: true };
  }

  async resumeSession(sessionId: string): Promise<ResumeResult> {
    if (this.isHistorySuppressedID(sessionId)) {
      return { state: "unavailable", sessionId, reason: "This session was removed from Agent Visor History." };
    }
    const record = this.retainedHistory?.get(sessionId);
    if (!this.resumeCoordinator) {
      return { state: "unavailable", sessionId, reason: "Closed terminal resume is unavailable." };
    }
    const capturedCompletionIdentity = record?.completionIdentity && this.unseenCompletion(
      record.provider,
      record.id,
      record.canonicalId,
      record.completionIdentity,
    ) ? record.completionIdentity : undefined;
    return this.resumeCoordinator.resumeSession(sessionId, capturedCompletionIdentity);
  }

  private acknowledgeRetainedResume(
    record: import("./retained-history.js").RetainedHistoryRecord,
    attempt: Pick<ResumeAttempt, "attemptId" | "completionIdentity">,
  ): void {
    if (record.provider === "paseo") return;
    const completion = attempt.completionIdentity;
    if (!completion) return;
    const currentAttempt = this.resumeAttempts?.get(record.provider, record.canonicalId);
    if (!currentAttempt || currentAttempt.attemptId !== attempt.attemptId) return;
    const key = `${record.provider}:${record.id}`;
    const attention = this.completionAttention.get(key, completion)
      ?? this.completionAttention.get(`${record.provider}:${record.canonicalId}`, completion);
    if (!attention || attention.seen) return;
    this.completionAttention.acknowledge(key, completion, record.updatedAt);
    this.retainedHistory?.updateCompletionAttention(record.provider, record.id, completion, false);
    this.completionAttention.save();
  }

  private unseenCompletion(
    provider: RetainedHistoryProvider,
    id: string,
    canonicalId: string,
    completion: string,
  ): boolean {
    const attention = this.completionAttention.get(`${provider}:${id}`, completion)
      ?? this.completionAttention.get(`${provider}:${canonicalId}`, completion);
    return attention?.seen === false;
  }

  private noteSuccessfulLiveNavigation(): void {
    this.liveNavigationGeneration += 1;
  }

  private retainedRecordForSession(session: DiscoveredProviderSession): RetainedHistoryRecord | undefined {
    if (!this.retainedHistory
      || (session.provider !== "claude_code" && session.provider !== "codex" && session.provider !== "paseo")) {
      return undefined;
    }
    const canonicalId = session.historyIdentity?.canonicalId;
    return this.retainedHistory.getForProvider(session.provider, session.id)
      ?? (canonicalId ? this.retainedHistory.getForProvider(session.provider, canonicalId) : undefined);
  }

  private resumeAttemptForRecord(record: RetainedHistoryRecord): ResumeAttempt | undefined {
    if (record.provider !== "claude_code" && record.provider !== "codex") return undefined;
    return this.resumeAttempts?.get(record.provider, record.canonicalId);
  }

  private retainedCompletionState(
    session: DiscoveredProviderSession,
    completion: string,
  ): boolean | undefined {
    const record = this.retainedRecordForSession(session);
    return record?.completionIdentity === completion ? record.completionUnseen : undefined;
  }

  private persistRetainedCompletionState(
    session: DiscoveredProviderSession,
    completion: string,
    unseen: boolean,
  ): void {
    const record = this.retainedRecordForSession(session);
    if (!record) return;
    this.retainedHistory?.updateCompletionAttention(record.provider, record.id, completion, unseen);
  }

  acknowledgeReady(sessionId: string): void {
    const completion = this.readyCompletionIdentity(sessionId);
    if (completion === undefined || this.acknowledgedReadyBySession.get(sessionId) === completion) return;
    this.acknowledgedReadyBySession.set(sessionId, completion);
    const source = this.controlBySession.get(sessionId);
    if (source) this.completionAttention.acknowledge(
      `${source.provider}:${sessionId}`, completion, source.updatedAt,
    );
    if (source) this.persistRetainedCompletionState(source, completion, false);
    this.publish([...this.lastByProvider.values()].flat());
  }

  private readyCompletionIdentity(sessionId: string): string | undefined {
    const session = this.snapshotValue.sessions.find(({ id }) => id === sessionId);
    if (!session || (session.section !== "ready"
      && !(session.completionUnseen === true && session.sessionState?.turn === "ready"))) return undefined;
    return completionIdentity(this.controlBySession.get(sessionId) ?? session);
  }

  acknowledgeFailure(sessionId: string): void {
    const session = this.snapshotValue.sessions.find(({ id }) => id === sessionId);
    if (session?.failureAlert !== true) return;
    this.providers.find((provider) => provider.id === "claude_code")
      ?.acknowledgeFailure?.(sessionId);
    this.acknowledgedFailureIDs.add(sessionId);
    this.publish([...this.lastByProvider.values()].flat());
  }

  async chatAction(
    message: Extract<ClientMessage, {
      type: "send_chat" | "cancel_chat" | "respond_chat" | "cycle_permission_mode";
    }>,
  ): Promise<string | undefined> {
    if (this.isHistorySuppressedID(message.sessionId)) {
      return "This session was removed from Agent Visor History.";
    }
    if (this.isPresenceUnavailable(message.sessionId)) {
      return unavailablePresenceChatActionReason;
    }
    if (message.type === "cycle_permission_mode") {
      const stateEpoch = this.chatStateEpoch(message.sessionId);
      const generationError = this.acceptChatGeneration(message.sessionId, message.generation);
      if (generationError) return generationError;
      const reservation = this.reserveChatStateOperation(message.sessionId, stateEpoch);
      if (!reservation) return "Too many chat actions are queued for this session.";
      try {
        const session = this.chatBySession.get(message.sessionId);
        if (!session || !this.controls?.cyclePermissionMode
          || !this.controls.canCyclePermissionMode?.(session)
          || !chatCapabilities(session).canCyclePermissionMode) {
          return "Permission mode cycling is unavailable for this session.";
        }
        const latest = await this.chatPageReader(
          session,
          undefined,
          maxTerminalBaselineUserEntryIds,
        );
        if (!this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)) {
          return "This chat session changed before permission mode could be changed.";
        }
        if (latest.metadata?.permissionMode !== message.expectedMode) {
          return "Permission mode changed before this request was delivered.";
        }
        await this.controls.cyclePermissionMode(structuredClone(session));
        if (!this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)) {
          return "This chat session changed before permission mode could be confirmed.";
        }
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : "Permission mode could not be changed.";
      } finally {
        this.releaseChatStateOperation(message.sessionId, reservation);
      }
    }
    if (message.type === "send_chat") {
      let session = this.chatBySession.get(message.sessionId);
      const stateEpoch = this.chatStateEpoch(message.sessionId);
      const generationError = this.acceptChatGeneration(message.sessionId, message.generation);
      if (generationError) return generationError;
      if (!session || session.provider === "codex") {
        session = await this.resolveExactSession(message.sessionId) ?? session;
      }
      const requestKey = chatSendRequestKey(message.sessionId, message.generation, message.id);
      const deliveryKey = chatSendDeliveryKey(
        message.sessionId, message.generation, message.deliveryId,
      );
      const pairKey = chatSendPairKey(
        message.sessionId, message.generation, message.id, message.deliveryId,
      );
      const inFlight = this.chatSendInFlight.get(pairKey);
      if (inFlight) {
        if (inFlight.reservation.active && inFlight.epoch === stateEpoch) return inFlight.promise;
        // A prior operation for this exact identity is still settling after
        // the session was removed/replaced. Never let the replacement
        // coalesce with that stale provider work.
        return "A previous send with this identity is still settling.";
      }
      const previousDelivery = this.chatSendRequestIdentity.get(requestKey);
      if (previousDelivery !== undefined && previousDelivery !== message.deliveryId) {
        return "This send request ID was already used for another delivery.";
      }
      const previousRequest = this.chatSendDeliveryIdentity.get(deliveryKey);
      if (previousRequest !== undefined && previousRequest !== message.id) {
        return "This delivery ID was already used for another request.";
      }
      const isNewIdentity = previousDelivery === undefined && previousRequest === undefined;
      if (!isNewIdentity && (previousDelivery !== message.deliveryId || previousRequest !== message.id)) {
        // A partially retained pair is an internal inconsistency. Fail closed
        // instead of reconstructing identity from one side of the registry.
        return "This send identity was already used by another request.";
      }
      if (this.chatSendResults.has(pairKey)) return this.chatSendResults.get(pairKey);
      const reservation = this.reserveChatStateOperation(message.sessionId, stateEpoch);
      if (!reservation) {
        return "Too many chat actions are queued for this session.";
      }
      let terminalAdmission: TerminalNextTurnReservation | undefined;
      if (session && isTerminalChatRoute(session)) {
        const existingTerminalAdmission = this.terminalNextTurnBySession.get(session.id);
        if (existingTerminalAdmission) {
          this.releaseChatStateOperation(message.sessionId, reservation);
          return unavailableMessage("turn_in_progress");
        }
        const state = resolveSessionState(session, {
          nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
        });
        if (state.turn === "working" || state.turn === "needs_you") {
          this.releaseChatStateOperation(message.sessionId, reservation);
          return unavailableMessage("turn_in_progress");
        }
        if (state.route !== "available") {
          this.releaseChatStateOperation(message.sessionId, reservation);
          return unavailableMessage(state.unavailableReason);
        }
        terminalAdmission = this.reserveTerminalNextTurn(
          session,
          deliveryKey,
          stateEpoch,
          message.generation,
        );
        if (!terminalAdmission) {
          this.releaseChatStateOperation(message.sessionId, reservation);
          return unavailableMessage("turn_in_progress");
        }
      }
      if (isNewIdentity) {
        this.chatSendRequestIdentity.set(requestKey, message.deliveryId);
        this.chatSendDeliveryIdentity.set(deliveryKey, message.id);
        this.chatSendIdentityOrder.push({
          sessionId: message.sessionId, requestKey, deliveryKey, pairKey,
        });
        this.trimChatSendIdentityWindow();
      }
      const operation = this.performChatSend(
        message,
        session,
        () => this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation),
        pairKey,
      );
      this.chatSendInFlight.set(pairKey, {
        epoch: stateEpoch,
        reservation,
        promise: operation,
      });
      let result: string | undefined;
      let operationWasCurrent = false;
      let operationAccepted = false;
      try {
        result = await operation;
        operationWasCurrent = this.isChatOperationCurrent(
          message.sessionId, stateEpoch, reservation,
        );
        operationAccepted = result === undefined && operationWasCurrent;
      } finally {
        this.releaseChatStateOperation(message.sessionId, reservation);
        if (terminalAdmission) {
          const currentAdmission = this.terminalNextTurnBySession.get(message.sessionId);
          if (currentAdmission === terminalAdmission) {
            if (operationAccepted) {
              terminalAdmission.accepted = true;
              terminalAdmission.acceptedAt = this.now().toISOString();
              // A provider can report the complete Working -> Ready episode
              // before the asynchronous helper promise resolves. Once this
              // send is accepted, that previously observed boundary settles
              // the reservation immediately.
              if (terminalAdmission.readyObservedAt) {
                this.settleTerminalNextTurn(message.sessionId, deliveryKey);
              }
            }
            else this.settleTerminalNextTurn(message.sessionId, deliveryKey);
          }
        }
        if (this.chatSendInFlight.get(pairKey)?.promise === operation) {
          this.chatSendInFlight.delete(pairKey);
        }
      }
      // A removed session may have invalidated this operation while its
      // provider/evidence await was in flight. Do not resurrect its dedupe
      // result or any identity reservation after forgetChatState().
      if (!operationWasCurrent) {
        return "This chat session changed before the message could be delivered.";
      }
      this.chatSendResults.set(pairKey, result);
      // ponytail: this is a bounded replay-dedup window. Add a durable
      // request cursor before increasing it so renderer retries stay safe.
      while (this.chatSendResults.size > 512) {
        this.chatSendResults.delete(this.chatSendResults.keys().next().value!);
      }
      return result;
    }
    if (message.type === "cancel_chat") {
      const stateEpoch = this.chatStateEpoch(message.sessionId);
      const generationError = this.acceptChatGeneration(message.sessionId, message.generation);
      if (generationError) return generationError;
      const session = this.chatBySession.get(message.sessionId);
      if (session?.sessionClass === "automation") return automationChatReadOnlyReason;
      const reservation = this.reserveChatStateOperation(message.sessionId, stateEpoch);
      if (!reservation) {
        return "Too many chat actions are queued for this session.";
      }
      try {
      // Re-read the latest canonical page before a terminal Escape. This is
      // the last authoritative opportunity to reject an external same-target
      // turn that arrived since the renderer's previous page refresh.
      if (session && this.controls?.reconcileChatPage) {
        const pageReservation = this.reserveChatPageRead(
          message.sessionId,
          message.generation,
          session,
        );
        try {
          const latest = await this.chatPageReader(session, undefined, maxTerminalBaselineUserEntryIds);
          if (this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)
            && this.isChatPageReadCurrent(pageReservation)) {
            this.controls.reconcileChatPage(session, latest, true);
          }
        } catch {
          if (this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)
            && this.isChatPageReadCurrent(pageReservation)) {
            this.controls.clear?.(message.sessionId, message.deliveryId);
          }
        } finally {
          this.releaseChatPageRead(message.sessionId, pageReservation);
        }
      }
      if (this.chatBySession.get(message.sessionId)?.sessionClass === "automation") {
        return automationChatReadOnlyReason;
      }
      if (!session || !message.deliveryId || !this.controls?.canCancel?.(session, message.deliveryId)
        || !this.controls.cancel) {
        return "Cancellation is unavailable for this session.";
      }
      if (!this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)) {
        return "This chat session changed before cancellation could be delivered.";
      }
      try {
        await this.controls.cancel(structuredClone(session), message.deliveryId);
        if (!this.isChatOperationCurrent(message.sessionId, stateEpoch, reservation)) {
          return "This chat session changed before cancellation could be confirmed.";
        }
        this.controls.clear?.(message.sessionId, message.deliveryId);
        return undefined;
      } catch (error) {
        return error instanceof Error ? error.message : "The turn could not be cancelled.";
      }
      } finally {
        this.releaseChatStateOperation(message.sessionId, reservation);
      }
    }
    if (this.chatBySession.get(message.sessionId)?.sessionClass === "automation") {
      return automationChatReadOnlyReason;
    }
    const approvalKey = message.approvalId ?? message.toolUseId;
    const question = this.pendingActions(message.sessionId).find((action) => action.type === "question"
      && action.toolUseId === message.toolUseId && (action.approvalId ?? action.toolUseId) === approvalKey);
    if (question?.type === "question" && message.decision !== "deny") {
      if (message.decision !== "answer") return "Answer this question or cancel it.";
      const errors = validateQuestionAnswers(question, message.answers ?? {});
      if (errors.length) return errors.join(" ");
    }
    const externalRecords = this.externalActions.get(message.sessionId);
    if (externalRecords?.has(approvalKey)
      || [...(externalRecords?.values() ?? [])].some((record) => (
        record.pending.toolUseId === message.toolUseId
      ))) {
      const result = await this.respondExternalAction(message.sessionId, message);
      this.publish([...this.lastByProvider.values()].flat());
      return result;
    }
    const hookKey = JSON.stringify([message.sessionId, message.toolUseId]);
    const pending = this.hookResponders.get(hookKey);
    const hook = this.hookRequests.get(hookKey);
    if (!pending || pending.sessionId !== message.sessionId || !hook) {
      return "This action is no longer waiting for a response.";
    }
    const response = hookResponse(message, hook);
    pending.respond(response);
    this.hookResponders.delete(hookKey);
    this.hookRequests.delete(hookKey);
    this.clearRememberedAttention(message.sessionId, `hook:${hookKey}`);
    if (this.hookBySession.get(message.sessionId)?.toolUseId === message.toolUseId) this.hookBySession.delete(message.sessionId);
    this.publish([...this.lastByProvider.values()].flat());
    return undefined;
  }

  private async performChatSend(
    message: Extract<ClientMessage, { type: "send_chat" }>,
    initialSession: DiscoveredProviderSession | undefined,
    operationIsCurrent: () => boolean,
    deliveryKey: string,
  ): Promise<string | undefined> {
    let session = initialSession
      ? this.withFreshChatSettingsCatalog(message.sessionId, initialSession)
      : undefined;
    if (session
      && session.provider === "codex"
      && session.messageTransport === "codex_app_server"
      && (message.settings !== undefined || message.images.length > 0)
      && !session.chatSettingsCatalog) {
      const settingsProvider = this.providers.find((provider) => provider.id === "codex");
      const catalogPromise = settingsProvider?.chatSettings?.(session);
      const catalog = catalogPromise ? await catalogPromise.catch(() => undefined) : undefined;
      if (catalog) {
        if (!operationIsCurrent()) return "This chat session changed before Codex settings could be loaded.";
        this.chatSettingsCatalogBySession.set(message.sessionId, {
          cwd: session.cwd,
          catalog,
          expiresAt: Date.now() + codexSettingsCatalogTtlMs,
        });
        session = { ...session, chatSettingsCatalog: catalog };
      }
    }
    const capabilities = session ? chatCapabilities(session) : undefined;
    if (!session || !this.controls || !capabilities?.canSendText) {
      return "Chat sending is unavailable for this session.";
    }
    if (session.messageTransport === "terminal" && this.controls.isAvailable?.() === false) {
      return "The native helper is unavailable. Terminal chat is read only until it recovers.";
    }
    if (message.images.length > 0 && !capabilities.canSendImages) {
      return "Image sending is unavailable for this session.";
    }
    const settingsError = validateChatSettings(
      session,
      message.settings,
      this.chatSettingsCurrentBySession.get(message.sessionId),
    );
    if (settingsError) return settingsError;
    if (message.images.length > 0 && message.settings?.modelId) {
      const model = session.chatSettingsCatalog?.models.find(({ id }) => id === message.settings?.modelId);
      if (model && !model.supportsImages) return "The selected Codex model does not support images.";
    }
    if (message.images.length > 0 && !message.settings?.modelId) {
      const current = this.chatSettingsCurrentBySession.get(message.sessionId);
      const modelId = current?.cwd === session.cwd ? current.current.modelId : undefined;
      const model = modelId
        ? session.chatSettingsCatalog?.models.find(({ id }) => id === modelId)
        : undefined;
      if (model && !model.supportsImages) return "The selected Codex model does not support images.";
    }
    const initialFingerprint = sessionActionFingerprint(session);
    const submittedAt = this.now().toISOString();
    // A delivery baseline supersedes any page read that started earlier. The
    // baseline itself owns an exact page-read reservation, but
    // concurrent sends must remain independent: one send cannot make every
    // other admitted send stale merely because their evidence reads overlap.
    const pageReservation = isTerminalChatRoute(session)
      ? (() => {
        this.invalidateChatPageReads(message.sessionId);
        return this.reserveChatPageRead(
          message.sessionId,
          message.generation,
          session,
          deliveryKey,
        );
      })()
      : undefined;
    const isCurrent = (): boolean => {
      if (!operationIsCurrent()) return false;
      if (pageReservation && !this.isChatPageReadCurrent(pageReservation)) return false;
      const currentSession = this.chatBySession.get(message.sessionId);
      return currentSession !== undefined
        && this.chatGenerationBySession.get(message.sessionId) === message.generation
        && sessionActionFingerprint(currentSession) === initialFingerprint
        && chatCapabilities(currentSession).canSendText
        && (message.images.length === 0 || chatCapabilities(currentSession).canSendImages);
    };
    try {
      const evidence = await captureTerminalDeliveryEvidence(
        session,
        message.text,
        message.id,
        message.images,
        this.chatPageReader,
        message.generation,
        submittedAt,
      );
      if ((pageReservation && !this.isChatPageReadCurrent(pageReservation)) || !operationIsCurrent()) {
        return "This chat session changed before the message could be delivered.";
      }
      const liveSessionRecord = this.chatBySession.get(message.sessionId);
      const freshSession = liveSessionRecord
        ? this.withFreshChatSettingsCatalog(message.sessionId, liveSessionRecord)
        : undefined;
      const generation = this.chatGenerationBySession.get(message.sessionId);
      const liveCapabilities = freshSession ? chatCapabilities(freshSession) : undefined;
      if (!freshSession
        || generation !== message.generation
        || sessionActionFingerprint(freshSession) !== initialFingerprint
        || !liveCapabilities?.canSendText
        || (message.images.length > 0 && !liveCapabilities.canSendImages)) {
        return "This chat session changed before the message could be delivered.";
      }
      if (freshSession.messageTransport === "terminal" && this.controls.isAvailable?.() === false) {
        return "The native helper is unavailable. Terminal chat is read only until it recovers.";
      }
      await this.controls.send(
        structuredClone(freshSession), message.text, message.images, message.deliveryId, evidence,
        isCurrent, message.settings,
      );
      // The native Codex route resolves after turn/start is accepted. The
      // route manager's current probe supplies the confirmed busy boundary
      // immediately, before transcript polling catches up.
      if (freshSession.provider === "codex"
        && freshSession.messageTransport === "codex_app_server"
        && this.controls.codexRouteStatus) {
        this.markCodexTurnWorking(message.sessionId);
      }
      return undefined;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (session.provider === "codex" && session.messageTransport === "codex_app_server"
        && (/owned by another Codex session/i.test(errorMessage)
          || /Codex message delivery is unavailable/i.test(errorMessage))) {
        const current = this.chatBySession.get(message.sessionId);
        if (current?.provider === "codex") {
          const reason = /owned by another Codex session/i.test(errorMessage)
            ? "owner_only" as const
            : "provider_unavailable" as const;
          const updated = this.withCodexRouteProbe(current, {
            routeState: "unavailable",
            unavailableReason: reason,
          });
          this.rememberOpenedSession(updated);
          this.chatBySession.set(message.sessionId, structuredClone(updated));
          this.controlBySession.set(message.sessionId, structuredClone(updated));
        }
      }
      // A queued native action can fail after its repository operation has
      // become stale. Never let that old failure clear a replacement control
      // record with the same delivery ID.
      if (isCurrent()) this.controls.clear?.(message.sessionId, message.deliveryId);
      return errorMessage || "The message could not be delivered.";
    } finally {
      if (pageReservation) this.releaseChatPageRead(message.sessionId, pageReservation);
    }
  }

  private markCodexTurnWorking(sessionId: string): void {
    const current = this.chatBySession.get(sessionId);
    if (!current || current.provider !== "codex"
      || current.messageTransport !== "codex_app_server") return;
    const probe = this.controls?.codexRouteStatus?.(sessionId);
    if (!probe) return;
    // The route can finish between the provider acknowledgement and this
    // projection. Preserve that authoritative terminal state instead of
    // reviving a completed turn as Working. A lost child remains explicitly
    // unavailable with its retained turn identity; it is never reacquired
    // behind the user's back.
    const terminal = probe.confirmedTerminal === true
      || (probe.routeState === "available" && probe.turnState === "ready");
    const updated: DiscoveredProviderSession = this.withCodexRouteProbe({
      ...current,
      section: terminal ? "ready" : "working",
      subtitle: terminal ? "Ready to continue" : "Agent is working",
      turnState: terminal ? "ready" : "working",
    }, probe);
    this.rememberOpenedSession(updated);
    this.chatBySession.set(sessionId, structuredClone(updated));
    this.controlBySession.set(sessionId, structuredClone(updated));
    this.publish([...this.lastByProvider.values()].flat());
  }

  /**
   * Reserve a terminal's next turn synchronously at send admission. The
   * native operation itself still waits for transcript evidence, but this
   * ledger closes the ready-to-ready race between two websocket requests.
   */
  private reserveTerminalNextTurn(
    session: DiscoveredProviderSession,
    deliveryKey: string,
    stateEpoch: number,
    generation: number,
  ): TerminalNextTurnReservation | undefined {
    if (!isTerminalChatRoute(session)) return undefined;
    if (this.terminalNextTurnBySession.has(session.id)) return undefined;
    const state = resolveSessionState(session, {
      nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
    });
    if (state.route !== "available" || state.turn !== "ready") return undefined;
    const reservation: TerminalNextTurnReservation = {
      deliveryKey,
      stateEpoch,
      generation,
      admittedAt: this.now().toISOString(),
      admissionProviderDiscoveryGeneration:
        this.providerDiscoveryGeneration.get(session.provider) ?? 0,
      provider: session.provider,
      previous: structuredClone(session),
      accepted: false,
    };
    this.terminalNextTurnBySession.set(session.id, reservation);
    // Keep the underlying exact record ready for the in-flight operation's
    // currentness checks. The presentation projection below is the only
    // state that changes synchronously, so the first admitted send retains
    // its original route and capabilities while the second sees WAIT.
    this.publish([...this.lastByProvider.values()].flat());
    return reservation;
  }

  private projectedTerminalSession(
    session: DiscoveredProviderSession,
  ): DiscoveredProviderSession {
    const reservation = this.terminalNextTurnBySession.get(session.id);
    if (!reservation) return session;
    return {
      ...session,
      section: "working",
      subtitle: "Agent is working",
      turnState: "working",
    };
  }

  private settleTerminalNextTurn(
    sessionId: string,
    deliveryKey?: string,
    publish = true,
  ): void {
    const reservation = this.terminalNextTurnBySession.get(sessionId);
    if (!reservation || (deliveryKey !== undefined && reservation.deliveryKey !== deliveryKey)) return;
    this.terminalNextTurnBySession.delete(sessionId);
    if (publish && this.chatBySession.has(sessionId)) {
      this.publish([...this.lastByProvider.values()].flat());
    }
  }

  private reconcileTerminalNextTurns(
    discovered: DiscoveredProviderSession[],
  ): void {
    const byID = new Map(discovered.map((session) => [session.id, session]));
    for (const [sessionId, reservation] of this.terminalNextTurnBySession) {
      const raw = byID.get(sessionId)
        ?? this.openedSessionBySession.get(sessionId)
        ?? this.chatBySession.get(sessionId);
      if (!raw) continue;
      // A stored hook is authoritative only when its provider timestamp is
      // after this admission. Older hook state must not make a raw discovery
      // look like a new lifecycle boundary; a post-admission Working hook
      // must also win over a stale raw Ready row.
      const hook = this.hookBySession.get(sessionId);
      const hookAt = hook ? Date.parse(hook.receivedAt) : Number.NaN;
      const admissionAt = Date.parse(reservation.admittedAt);
      const hasPostAdmissionHook = Number.isFinite(hookAt)
        && Number.isFinite(admissionAt)
        && hookAt >= admissionAt;
      const current = hasPostAdmissionHook
        ? applyHooks([raw], this.hookBySession)[0] ?? raw
        : raw;
      const providerGeneration = this.providerDiscoveryGeneration.get(reservation.provider) ?? 0;
      const freshRawDiscovery = !hasPostAdmissionHook
        && byID.has(sessionId)
        && raw.provider === reservation.provider
        && providerGeneration > reservation.admissionProviderDiscoveryGeneration;
      if (current.turnState === "working") {
        // A fresh provider Working fact is the boundary that proves the
        // admitted send became a turn. A raw Ready record before this point
        // may still describe the pre-send state and cannot release the slot.
        if (hasPostAdmissionHook || freshRawDiscovery) {
          reservation.workingObservedAt ??= hasPostAdmissionHook
            ? hook!.receivedAt
            : this.now().toISOString();
        }
        if (freshRawDiscovery) {
          reservation.workingProviderDiscoveryGeneration ??= providerGeneration;
        }
        continue;
      }
      // A provider-confirmed Ready boundary is the only normal settlement.
      // Transcript freshness alone is insufficient: a terminal write can
      // advance updatedAt while discovery still carries the previous idle
      // metadata. Raw discovery must cross a later refresh than its Working
      // boundary; hook-merged evidence is ordered by its provider timestamp.
      const rawReadyAfterWorking = !hasPostAdmissionHook
        && byID.has(sessionId)
        && raw.provider === reservation.provider
        && reservation.workingProviderDiscoveryGeneration !== undefined
        && providerGeneration > reservation.workingProviderDiscoveryGeneration;
      const hookReadyAfterWorking = hasPostAdmissionHook
        && current.turnState === "ready"
        && reservation.workingObservedAt !== undefined
        && hookAt >= Date.parse(reservation.workingObservedAt);
      if (current.turnState === "ready"
        && (rawReadyAfterWorking || hookReadyAfterWorking)) {
        reservation.readyObservedAt = hasPostAdmissionHook
          ? hook!.receivedAt
          : this.now().toISOString();
        if (reservation.accepted) this.terminalNextTurnBySession.delete(sessionId);
      }
    }
  }

  private reconcileTerminalNextTurnHook(event: HookSessionEvent): void {
    const reservation = this.terminalNextTurnBySession.get(event.sessionId);
    if (!reservation || event.provider === "codex") return;
    const admissionAt = Date.parse(reservation.admittedAt);
    const receivedAt = Date.parse(event.receivedAt);
    if (!Number.isFinite(admissionAt)
      || !Number.isFinite(receivedAt)
      || receivedAt < admissionAt) return;
    const phase = hookPhase(event);
    if (phase.turnState === "working") {
      reservation.workingObservedAt ??= event.receivedAt;
      return;
    }
    if (phase.turnState === "ready" && reservation.workingObservedAt
      && (!reservation.accepted || receivedAt >= Date.parse(reservation.acceptedAt ?? ""))) {
      reservation.readyObservedAt = event.receivedAt;
      if (reservation.accepted) this.terminalNextTurnBySession.delete(event.sessionId);
    }
  }

  /**
   * Apply a provider lifecycle observation to an already admitted row. This
   * deliberately touches only lifecycle fields: catalog identity, presence,
   * route ownership, and hidden-session admission remain discovery-owned.
   */
  private applyProviderLifecycle(session: DiscoveredProviderSession): void {
    if (this.closed || (session.provider !== "codex" && session.provider !== "paseo" && session.provider !== "claude_code")
      || (session.provider === "codex" && !session.codexLifecycle)
      || (session.provider === "paseo" && session.paseoRevision === undefined)
      || (session.provider === "claude_code" && session.claudeRevision === undefined)
      || this.isHiddenSession(session.provider, session.id)) return;
    const bucket = this.lastByProvider.get(session.provider);
    const index = bucket?.findIndex(({ id }) => id === session.id) ?? -1;
    if (!bucket || index < 0) return;
    const current = bucket[index]!;
    const updated = session.provider === "claude_code" ? mergeClaudeLifecycleEvidence(current, session) : session.provider === "paseo"
      ? mergePaseoLifecycleEvidence(current, session) : mergeCodexLifecycleEvidence(current, session);
    if (updated === current) return;
    bucket[index] = structuredClone(updated);
    this.fastLifecycleBySession.set(session.id, structuredClone(session));
    const opened = this.openedSessionBySession.get(session.id);
    if (opened) {
      this.openedSessionBySession.set(session.id, structuredClone(
        session.provider === "claude_code" ? mergeClaudeLifecycleEvidence(opened, session) : mergeCodexLifecycleEvidence(opened, session),
      ));
    }
    this.publish([...this.lastByProvider.values()].flat());
  }

  /** Re-apply an accepted lifecycle event after an overlapping discovery. */
  private mergeFastLifecycle(
    provider: ProviderID,
    discovered: DiscoveredProviderSession[],
  ): DiscoveredProviderSession[] {
    const cloned = structuredClone(discovered);
    if (provider !== "codex" && provider !== "paseo" && provider !== "claude_code") return cloned;
    const discoveredIDs = new Set(cloned.map(({ id }) => id));
    // A lifecycle overlay is only a bridge across one overlapping catalog
    // read. Do not retain entries for rows an authoritative discovery has
    // removed; they cannot be allowed to revive a hidden or closed session
    // on a later refresh.
    for (const [sessionId, fast] of this.fastLifecycleBySession) {
      if (fast.provider === provider && !discoveredIDs.has(sessionId)) this.fastLifecycleBySession.delete(sessionId);
    }
    const now = this.now().valueOf();
    return cloned.map((session) => {
      const fast = this.fastLifecycleBySession.get(session.id);
      if (!fast) return session;
      if (provider === "claude_code") {
        if (session.claudeRevision === undefined || session.claudeRevision >= (fast.claudeRevision ?? 0)) {
          this.fastLifecycleBySession.delete(session.id); return session;
        }
        return mergeClaudeLifecycleEvidence(session, fast);
      }
      if (provider === "paseo") {
        if (session.paseoRevision === undefined || (session.paseoRevision >= (fast.paseoRevision ?? 0))) {
          this.fastLifecycleBySession.delete(session.id);
          return session;
        }
        return mergePaseoLifecycleEvidence(session, fast);
      }
      const fastAt = Date.parse(fast.codexLifecycle?.observedAt ?? "");
      if (!Number.isFinite(fastAt)
        || (now >= fastAt && now - fastAt >= TRANSCRIPT_STALE_CEILING_MS)) {
        this.fastLifecycleBySession.delete(session.id);
        return session;
      }
      const merged = mergeCodexLifecycleEvidence(session, fast);
      const currentAt = Date.parse(session.codexLifecycle?.observedAt ?? "");
      if (Number.isFinite(currentAt) && (currentAt > fastAt
        || (currentAt === fastAt && merged === session))) {
        this.fastLifecycleBySession.delete(session.id);
      }
      return merged;
    });
  }

  private acceptChatGeneration(sessionId: string, generation: number): string | undefined {
    const current = this.chatGenerationBySession.get(sessionId);
    if (current === undefined) {
      return "This chat session has no authoritative generation.";
    }
    if (generation < current) {
      return "This chat request belongs to an older session view.";
    }
    if (generation > current) {
      return "This chat request belongs to a future session generation.";
    }
    return undefined;
  }

  private ensureChatGeneration(sessionId: string): string | undefined {
    if (this.chatGenerationBySession.has(sessionId)) return undefined;
    this.chatGenerationBySession.set(sessionId, 1);
    this.trimChatGenerationWindow();
    return undefined;
  }

  private acceptAuthoritativeChatGeneration(
    sessionId: string,
    generation: number,
    latest: boolean,
  ): string | undefined {
    const current = this.chatGenerationBySession.get(sessionId);
    if (current === undefined) {
      if (generation !== 1) {
        return "This chat open belongs to a future session generation.";
      }
      this.chatGenerationBySession.set(sessionId, generation);
      this.trimChatGenerationWindow();
      return undefined;
    }
    if (generation === current) return undefined;
    if (!latest || generation !== current + 1) {
      return generation < current
        ? "This chat open belongs to an older session generation."
        : "This chat open belongs to a future session generation.";
    }
    this.chatGenerationBySession.set(sessionId, generation);
    this.invalidateExternalActions(sessionId, "This approval belongs to an older session generation.", true);
    return undefined;
  }

  private trimChatGenerationWindow(): void {
    // ponytail: bound renderer-generation state to the same 512-session
    // identity window as send dedupe; use a durable session cursor before
    // increasing this ceiling.
    while (this.chatGenerationBySession.size > 512) {
      this.chatGenerationBySession.delete(this.chatGenerationBySession.keys().next().value!);
    }
  }

  private chatStateEpoch(sessionId: string): number {
    return this.chatStateEpochBySession.get(sessionId) ?? 0;
  }

  private isChatStateCurrent(sessionId: string, epoch: number): boolean {
    return this.chatStateEpoch(sessionId) === epoch;
  }

  private reserveChatStateOperation(
    sessionId: string,
    epoch: number,
  ): ChatStateOperationReservation | undefined {
    const existing = this.chatStateReservationsBySession.get(sessionId);
    if ((existing?.size ?? 0) >= MAX_CHAT_ACTIONS_PER_SESSION) return undefined;
    const reservation: ChatStateOperationReservation = { epoch, active: true };
    let reservations = existing;
    if (!reservations) {
      reservations = new Set();
      this.chatStateReservationsBySession.set(sessionId, reservations);
    }
    reservations.add(reservation);
    return reservation;
  }

  private releaseChatStateOperation(
    sessionId: string,
    reservation: ChatStateOperationReservation,
  ): void {
    reservation.active = false;
    const reservations = this.chatStateReservationsBySession.get(sessionId);
    if (!reservations) return;
    reservations.delete(reservation);
    if (reservations.size === 0) this.chatStateReservationsBySession.delete(sessionId);
  }

  private isChatOperationCurrent(
    sessionId: string,
    epoch: number,
    reservation: ChatStateOperationReservation,
  ): boolean {
    return reservation.active && this.isChatStateCurrent(sessionId, epoch);
  }

  private reserveChatPageRead(
    sessionId: string,
    generation: number,
    session: DiscoveredProviderSession,
    deliveryKey?: string,
  ): ChatPageReadReservation {
    const currentEpoch = this.chatPageRequestEpochBySession.get(sessionId) ?? 0;
    const requestEpoch = deliveryKey === undefined ? currentEpoch + 1 : currentEpoch;
    if (!this.chatPageRequestEpochBySession.has(sessionId)) {
      this.chatPageRequestEpochBySession.set(sessionId, currentEpoch);
    }
    const reservation: ChatPageReadReservation = {
      sessionId,
      requestEpoch,
      stateEpoch: this.chatStateEpoch(sessionId),
      generation,
      sessionFingerprint: sessionActionFingerprint(session),
      ...(deliveryKey !== undefined ? { deliveryKey } : {}),
      active: true,
    };
    if (deliveryKey === undefined) {
      this.chatPageRequestEpochBySession.set(sessionId, requestEpoch);
      const previous = this.chatPageReadReservationsBySession.get(sessionId);
      if (previous) previous.active = false;
      this.chatPageReadReservationsBySession.set(sessionId, reservation);
    } else {
      let reservations = this.chatDeliveryPageReadReservationsBySession.get(sessionId);
      if (!reservations) {
        reservations = new Set();
        this.chatDeliveryPageReadReservationsBySession.set(sessionId, reservations);
      }
      reservations.add(reservation);
    }
    return reservation;
  }

  private releaseChatPageRead(
    sessionId: string,
    reservation: ChatPageReadReservation,
  ): void {
    reservation.active = false;
    if (this.chatPageReadReservationsBySession.get(sessionId) === reservation) {
      this.chatPageReadReservationsBySession.delete(sessionId);
    }
    const deliveryReservations = this.chatDeliveryPageReadReservationsBySession.get(sessionId);
    if (deliveryReservations) {
      deliveryReservations.delete(reservation);
      if (deliveryReservations.size === 0) {
        this.chatDeliveryPageReadReservationsBySession.delete(sessionId);
      }
    }
  }

  private invalidateChatPageReads(sessionId: string): void {
    // A new terminal delivery owns the next evidence boundary. Invalidate
    // only the renderer page reservation; concurrent delivery baselines keep
    // their own operation reservations and may proceed independently.
    const pageReservation = this.chatPageReadReservationsBySession.get(sessionId);
    if (pageReservation) pageReservation.active = false;
    this.chatPageReadReservationsBySession.delete(sessionId);
  }

  private isChatPageReadCurrent(reservation: ChatPageReadReservation): boolean {
    if (!reservation.active) return false;
    const currentSession = this.chatBySession.get(reservation.sessionId)
      ?? (this.hookBySession.has(reservation.sessionId)
        ? hookSession(this.hookBySession.get(reservation.sessionId)!)
        : undefined);
    return this.chatStateEpoch(reservation.sessionId) === reservation.stateEpoch
      && this.chatPageRequestEpochBySession.get(reservation.sessionId) === reservation.requestEpoch
      && this.chatGenerationBySession.get(reservation.sessionId) === reservation.generation
      && currentSession !== undefined
      && sessionActionFingerprint(currentSession) === reservation.sessionFingerprint;
  }

  private clearHookRequests(sessionId: string): void {
    for (const [key, request] of this.hookRequests) {
      if (request.sessionId !== sessionId) continue;
      this.hookRequests.delete(key);
      this.clearRememberedAttention(sessionId, `hook:${key}`);
      const responder = this.hookResponders.get(key);
      this.hookResponders.delete(key);
      responder?.respond({ decision: "ask" });
    }
    this.clearRememberedAttention(sessionId);
  }

  private forgetChatState(sessionId: string): void {
    this.clearHookRequests(sessionId);
    this.clearRememberedAttention(sessionId);
    if ((this.chatOpenReferencesBySession.get(sessionId) ?? 0) <= 0) {
      this.chatOpenReferencesBySession.delete(sessionId);
      this.chatLeasesBySession.delete(sessionId);
      this.chatReadyLeasesBySession.delete(sessionId);
      this.openedSessionBySession.delete(sessionId);
      this.chatRouteReadyBySession.delete(sessionId);
    }
    this.codexEventRevisionBySession.delete(sessionId);
    this.codexNativeIdentityBySession.delete(sessionId);
    const eventPublishTimer = this.codexEventPublishTimers.get(sessionId);
    if (eventPublishTimer) clearTimeout(eventPublishTimer);
    this.codexEventPublishTimers.delete(sessionId);
    this.chatSettingsCatalogBySession.delete(sessionId);
    this.chatSettingsCurrentBySession.delete(sessionId);
    this.terminalNextTurnBySession.delete(sessionId);
    this.stateFingerprintBySession.delete(sessionId);
    this.stateRevisionBySession.delete(sessionId);
    this.chatStateEpochBySession.set(sessionId, this.chatStateEpoch(sessionId) + 1);
    // In-flight operations carry their own reservation because the bounded
    // epoch tombstone may later be reclaimed. Invalidate those reservations
    // now; releaseChatStateOperation removes them only after the provider
    // promise has actually settled.
    for (const reservation of this.chatStateReservationsBySession.get(sessionId) ?? []) {
      reservation.active = false;
    }
    const pageReservation = this.chatPageReadReservationsBySession.get(sessionId);
    if (pageReservation) pageReservation.active = false;
    this.chatPageReadReservationsBySession.delete(sessionId);
    for (const reservation of this.chatDeliveryPageReadReservationsBySession.get(sessionId) ?? []) {
      reservation.active = false;
    }
    this.chatDeliveryPageReadReservationsBySession.delete(sessionId);
    this.chatPageRequestEpochBySession.delete(sessionId);
    this.invalidateExternalActions(sessionId, "This approval session is no longer available.");
    this.chatGenerationBySession.delete(sessionId);
    for (const entry of this.chatSendIdentityOrder) {
      if (entry.sessionId !== sessionId) continue;
      this.chatSendRequestIdentity.delete(entry.requestKey);
      this.chatSendDeliveryIdentity.delete(entry.deliveryKey);
      this.chatSendResults.delete(entry.pairKey);
    }
    for (let index = this.chatSendIdentityOrder.length - 1; index >= 0; index -= 1) {
      if (this.chatSendIdentityOrder[index]!.sessionId === sessionId) {
        this.chatSendIdentityOrder.splice(index, 1);
      }
    }
    // ponytail: this epoch map is only a bounded stale-operation tombstone;
    // removed session state above is deleted immediately.
    while (this.chatStateEpochBySession.size > 512) {
      this.chatStateEpochBySession.delete(this.chatStateEpochBySession.keys().next().value!);
    }
  }

  private trimChatSendIdentityWindow(): void {
    // Keep request and delivery reservations as one-to-one pairs. Do not
    // evict an in-flight pair; if all old entries are in flight, a temporary
    // overshoot is safer than allowing a replay to issue a duplicate send.
    while (this.chatSendIdentityOrder.length > 512) {
      const index = this.chatSendIdentityOrder.findIndex(
        (entry) => !this.chatSendInFlight.has(entry.pairKey),
      );
      if (index < 0) return;
      const [entry] = this.chatSendIdentityOrder.splice(index, 1);
      if (!entry) return;
      this.chatSendRequestIdentity.delete(entry.requestKey);
      this.chatSendDeliveryIdentity.delete(entry.deliveryKey);
      this.chatSendResults.delete(entry.pairKey);
    }
  }

  private stateRevisionForSession(
    session: DiscoveredProviderSession,
    state = resolveSessionState(session, {
      nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
    }),
  ): number {
    const cancelDeliveryId = this.controls?.activeCancelDeliveryId?.(session);
    const pending = this.pendingActions(session.id).map((action) => [
      action.type,
      action.toolUseId,
      action.approvalId,
      action.responding === true,
    ]);
    // State revision is independent from transcript timestamps. Include the
    // exact provider/control identity and pending-action identities so a new
    // turn or Stop target cannot be mistaken for an unchanged working state.
    const fingerprint = JSON.stringify({
      state,
      action: sessionActionFingerprint(session),
      capabilities: chatCapabilitiesForState(session, {
        nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
      }),
      cancelDeliveryId,
      transcriptRevision: session.transcriptRevision,
      codexEventRevision: this.codexEventRevisionBySession.get(session.id) ?? 0,
      pending,
      attention: session.attention,
    });
    const previous = this.stateFingerprintBySession.get(session.id);
    let revision = this.stateRevisionBySession.get(session.id) ?? 0;
    if (previous === undefined || previous !== fingerprint) {
      revision += 1;
      this.stateFingerprintBySession.set(session.id, fingerprint);
      this.stateRevisionBySession.set(session.id, revision);
    }
    return revision;
  }

  private async resolveExactSession(
    sessionId: string,
    recoverTentativeRoute = false,
    freshFocus = false,
  ): Promise<DiscoveredProviderSession | undefined> {
    const hook = this.hookBySession.get(sessionId);
    const retained = this.retainedHistory?.get(sessionId);
    const fallback = this.openedSessionBySession.get(sessionId)
      ?? this.chatBySession.get(sessionId)
      ?? (hook ? hookSession(hook) : undefined)
      ?? (retained ? retainedHistorySession(retained) : undefined);
    const fallbackProvider = fallback
      ? this.providers.find((provider) => provider.id === fallback.provider)
      : undefined;
    let resolved: DiscoveredProviderSession | undefined;
    // Once a cached/opened record establishes provider identity, a failed
    // exact lookup means that provider no longer confirmed this conversation.
    // Do not let another adapter with a colliding ID take over its route.
    const fallbackResolver = fallbackProvider
      ? freshFocus ? fallbackProvider.resolveForFocus ?? fallbackProvider.resolve : fallbackProvider.resolve
      : undefined;
    const resolverProviders = fallbackResolver && fallbackProvider
      ? [fallbackProvider]
      : this.providers;
    for (const provider of resolverProviders) {
      const resolver = freshFocus
        ? provider.resolveForFocus ?? provider.resolve
        : provider.resolve;
      if (!resolver) continue;
      resolved = await resolver.call(provider, sessionId).catch(() => undefined);
      if (resolved) break;
    }
    if (!resolved) {
      if (!fallback) return undefined;
      // A provider-specific fresh resolver is an exact focus check. Its
      // negative result must not fall back to the ambient Claude target.
      if (freshFocus && fallbackProvider?.resolveForFocus) return undefined;
      // Claude's ordinary opened-chat path uses the last ambient discovery;
      // only an explicit background focus asks the provider for a fresh scan.
      // Keep other providers' retained route evidence.
      // A Codex resolver failure is different: keep the transcript
      // record readable, but mark every action route unavailable until the
      // provider confirms the conversation again.
      let record = fallback;
      let hasAmbientEvidence = false;
      if (fallbackProvider?.resolve) {
        record = markResolutionUnavailable(fallback);
      } else if (fallback.provider === "claude_code") {
        const discovered = this.lastByProvider.get(fallback.provider)
          ?.find((session) => session.id === sessionId);
        if (discovered) {
          // Claude's ordinary Chat observer does not expose a generic
          // resolver. The last provider snapshot is still affirmative
          // frontend/runtime evidence; do not turn it into Status unavailable
          // merely because Chat was opened.
          record = applyHooks([discovered], this.hookBySession)[0] ?? discovered;
          hasAmbientEvidence = record.presence?.state === "open"
            || (record.presence?.evidence === "catalog" && record.controlTarget?.kind === "cursor_claude_tab"
              && record.controlTarget.restored === true);
        }
      }
      if (!hasAmbientEvidence) record = presenceUnavailable(record, this.now().toISOString());
      const copy = structuredClone(record);
      this.rememberOpenedSession(copy);
      this.chatBySession.set(sessionId, copy);
      this.controlBySession.set(sessionId, structuredClone(copy));
      this.ensureChatGeneration(sessionId);
      return copy;
    }
    // A failed focus lookup must not replace the current route cache before
    // focusSession can invalidate and publish the route the user selected.
    if (freshFocus && (resolved.resolutionUnavailable || !resolved.controlTarget)) return undefined;
    // A hook can enrich a resolved provider record, but it cannot replace its
    // archive/existence evidence. applyHooks keeps Codex lifecycle boundaries
    // authoritative when a hook is stale or belongs to an older turn.
    const merged = applyHooks([resolved], this.hookBySession);
    const record = merged.find((candidate) => candidate.id === sessionId) ?? resolved;
    const previousRoute = this.openedSessionBySession.get(sessionId)
      ?? this.chatBySession.get(sessionId);
    let copy = structuredClone(record);
    // Exact resolution refreshes route and identity evidence, but its read
    // may have started before a fast lifecycle event. Keep the newer Codex
    // lifecycle fields from the opened cache while accepting the resolver's
    // newer route/control metadata.
    if (previousRoute?.provider === "codex" && copy.provider === "codex") {
      copy = mergeCodexLifecycleEvidence(copy, previousRoute);
    }
    if (previousRoute?.provider === "claude_code" && copy.provider === "claude_code") {
      copy = mergeClaudeLifecycleEvidence(copy, previousRoute);
    }
    if (!recoverTentativeRoute
      && previousRoute?.provider === "codex"
      && previousRoute.messageTransport === "codex_app_server"
      && previousRoute.routeState === "unavailable"
      && previousRoute.routeUnavailableReason) {
      const terminalRouteProbe = previousRoute.confirmedTerminal === true
        && previousRoute.releasePending === true
        ? this.controls?.codexRouteStatus?.(sessionId)
        : undefined;
      const terminalReleaseConfirmed = previousRoute.releasePending !== true
        || (terminalRouteProbe !== undefined && terminalRouteProbe.releasePending !== true);
      const terminalAlreadyConfirmed = previousRoute.confirmedTerminal === true
        && terminalReleaseConfirmed
        && record.routeState === "available"
        && record.turnState === "ready";
      // An owner-only/provider failure is an explicit Send result. A later
      // read must not silently turn that result back into a writable claim;
      // only the user-facing availability retry clears it. A confirmed
      // terminal is the exception: once the closing child is gone and the
      // provider's exact read is ready, the next Send may attempt a fresh
      // route without pretending this process already owns it.
      if (!terminalAlreadyConfirmed) {
        copy = {
          ...copy,
          routeState: "unavailable",
          routeUnavailableReason: previousRoute.routeUnavailableReason,
          routeOwnership: previousRoute.routeOwnership
            ?? (previousRoute.routeUnavailableReason === "owner_only" ? "external" : "unverified"),
          ...(previousRoute.releasePending ? { releasePending: true } : {}),
          ...(previousRoute.confirmedTerminal ? { confirmedTerminal: true } : {}),
          ...(previousRoute.turnId ? { turnId: previousRoute.turnId } : {}),
        };
      }
    }
    this.rememberOpenedSession(copy);
    this.chatBySession.set(sessionId, copy);
    this.controlBySession.set(sessionId, structuredClone(copy));
    this.ensureChatGeneration(sessionId);
    return copy;
  }

  private withCodexRouteProbe(
    session: DiscoveredProviderSession,
    probe: SessionRouteProbeResult,
  ): DiscoveredProviderSession {
    const {
      routeUnavailableReason: _previousReason,
      releasePending: _previousReleasePending,
      confirmedTerminal: _previousConfirmedTerminal,
      turnId: _previousTurnId,
      routeOwnership: _previousOwnership,
      ...withoutRouteEvidence
    } = session;
    return {
      ...withoutRouteEvidence,
      routeState: probe.routeState,
      routeOwnership: probe.routeOwnership
        ?? (probe.routeState === "available"
          ? "unverified"
          : probe.unavailableReason === "owner_only" ? "external" : "unverified"),
      ...(probe.unavailableReason ? { routeUnavailableReason: probe.unavailableReason } : {}),
      ...(probe.releasePending ? { releasePending: true } : {}),
      ...(probe.confirmedTerminal ? { confirmedTerminal: true } : {}),
      ...(probe.turnState ? { turnState: probe.turnState } : {}),
      ...(probe.turnId ? { turnId: probe.turnId } : {}),
    };
  }

  private rememberOpenedSession(session: DiscoveredProviderSession): void {
    this.openedSessionBySession.set(session.id, structuredClone(session));
    this.trimOpenedSessionCache();
  }

  private trimOpenedSessionCache(): void {
    if (this.openedSessionBySession.size <= maxOpenedSessionRecords) return;
    for (const sessionId of this.openedSessionBySession.keys()) {
      if (this.openedSessionBySession.size <= maxOpenedSessionRecords) break;
      if ((this.chatOpenReferencesBySession.get(sessionId) ?? 0) > 0) continue;
      this.openedSessionBySession.delete(sessionId);
    }
  }

  refresh(): Promise<SessionSnapshot> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const operation = this.refreshProviders();
    this.refreshInFlight = operation;
    const clear = () => {
      if (this.refreshInFlight === operation) this.refreshInFlight = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private isPresenceUnavailable(sessionId: string): boolean {
    const projected = sessionPresenceProjection(this.snapshotValue.sessions).sessions
      .find(({ id }) => id === sessionId);
    return projected?.presence?.state === "unknown"
      || this.chatBySession.get(sessionId)?.presence?.state === "unknown";
  }

  async retryDetection(sessionId: string): Promise<string | undefined> {
    const session = sessionPresenceProjection(this.snapshotValue.sessions).sessions
      .find(({ id }) => id === sessionId);
    if (!session) {
      // A provider outage can leave a previously verified open record only in
      // retained History. The Sessions renderer projects that exact row to
      // unavailable and offers Retry; accept it here without inventing a
      // route or treating a closed/authoritative History record as live.
      const retained = this.retainedHistory?.get(sessionId);
      if (!retained || retained.closedAt !== undefined
        || !this.providerInventoryUnavailable.has(retained.provider)) {
        return "Detection retry is only available while this session's status is unavailable.";
      }
      await this.refresh();
      return undefined;
    }
    if (session.presence?.state !== "unknown") {
      return "Detection retry is only available while this session's status is unavailable.";
    }
    await this.refresh();
    return undefined;
  }

  private async refreshProviders(): Promise<SessionSnapshot> {
    const unavailableFocusAtStart = new Map(this.unavailableFocusBySession);
    const discovered = await Promise.all(this.providers.map(async (provider) => {
      try {
        const sessions = await provider.discover();
        const authority = provider.discoveryAuthority?.() ?? "authoritative";
        const current = authority === "unavailable"
          ? sessions.map((session) => presenceUnavailable(session, this.now().toISOString()))
          : sessions;
        const generation = (this.providerDiscoveryGeneration.get(provider.id) ?? 0) + 1;
        this.providerDiscoveryGeneration.set(provider.id, generation);
        this.lastByProvider.set(provider.id, this.mergeFastLifecycle(provider.id, current));
        this.providerDiscoveryAuthority.set(provider.id, authority);
        if (authority === "unavailable") this.providerInventoryUnavailable.add(provider.id);
        else this.providerInventoryUnavailable.delete(provider.id);
        if (provider.id === "pi") this.piDiscoveryGeneration += 1;
        return current;
      } catch {
        this.providerDiscoveryAuthority.set(provider.id, "unavailable");
        this.providerInventoryUnavailable.add(provider.id);
        const current = (this.lastByProvider.get(provider.id) ?? [])
          .map((session) => presenceUnavailable(session, this.now().toISOString()));
        this.lastByProvider.set(provider.id, this.mergeFastLifecycle(provider.id, current));
        return current;
      }
    }));
    const providerDiscovered = discovered.flat();
    // Authority belongs to the adapter bucket, which may publish a row for
    // another normalized provider (for example an observer).
    for (const [index, provider] of this.providers.entries()) {
      if (this.providerDiscoveryAuthority.get(provider.id) !== "authoritative") continue;
      for (const session of discovered[index] ?? []) {
        const failed = unavailableFocusAtStart.get(session.id);
        if (failed && this.unavailableFocusBySession.get(session.id) === failed
          && failed.provider === session.provider
          && session.canOpenOwner && session.controlTarget && !session.resolutionUnavailable
          && (session.presence?.state === "open" || (session.controlTarget.kind === "cursor_claude_tab" && session.controlTarget.restored)
            || (session.retainedShortcut === true
            && session.provider === "claude_code" && session.historyIdentity?.desktop !== undefined
            && session.controlTarget.kind === "url"))) {
          this.unavailableFocusBySession.delete(session.id);
        }
      }
    }
    // Persist provider identity changes before applying the unavailable
    // presentation overlay. The overlay may intentionally make conversation
    // and turn state unknown, while retention still needs the provider's
    // verified public ID to update the existing record.
    this.updateRetainedHistory(providerDiscovered);
    await this.reconcileRetainedHistoryLifetimes();
    // Overlay durable unavailable evidence onto a provider's stale projection
    // when it still exposes the same identity. This keeps the provider's
    // current public ID while removing stale route authority and preserving
    // the prior positive admission/attention proof.
    const restored = this.restoreUnavailableRetainedSessions();
    for (const [index, provider] of this.providers.entries()) {
      // Keep the adapter-owned bucket keyed by the adapter, not by the
      // row's normalized provider field. Some adapters intentionally surface
      // another provider's records (for example a Codex row discovered by a
      // Pi/automation observer). Preserve that contract and the clone
      // isolation established above while filtering durable tombstones.
      this.lastByProvider.set(provider.id, this.mergeFastLifecycle(provider.id,
        this.filteredDiscoveredSessions(discovered[index] ?? [])));
    }
    // The fast lifecycle overlay may have arrived while the provider catalog
    // was in flight. Publish the merged buckets, not the pre-overlay catalog,
    // so a stale refresh cannot erase a prompt start or completion.
    // Exact opened chats are refreshed independently of the provider's
    // bounded ambient catalog. This preserves their generation and delivery
    // ledgers while still allowing a recovered provider to restore authority.
    await Promise.all([...this.openedSessionBySession.keys()]
      .map((sessionId) => this.resolveExactSession(sessionId)));
    // Exact Chat reconciliation can be slow too. Read the current buckets
    // after that await so it cannot republish an older ambient lifecycle.
    const fastDiscovered = this.providers.flatMap((provider) =>
      this.lastByProvider.get(provider.id) ?? []);
    const allDiscovered = this.overlayUnavailableRetainedSessions(fastDiscovered, restored);
    const visibleDiscovered = this.filteredDiscoveredSessions(allDiscovered);
    this.removeConcludedPiRuntimes();
    this.expireStalePiReadyHooks();
    this.dropHiddenSessionHooks();
    this.publish(visibleDiscovered);
    this.publishPiRestoration();
    return this.current();
  }

  private updateRetainedHistory(discovered: DiscoveredProviderSession[]): void {
    if (!this.retainedHistory) return;
    const observedAt = this.now().toISOString();
    for (const provider of ["claude_code", "codex", "paseo"] as const) {
      // An initial provider failure is not evidence that a terminal closed.
      // Only reconcile absence after a discovery that explicitly establishes
      // provider-scoped authority, including an authoritative empty inventory.
      if (!this.lastByProvider.has(provider)) continue;
      // An unavailable inventory may still carry a provider-owned stale cache.
      // Keep it available for display, but mark it as non-current so it cannot
      // undo durable Agent Visor removal intent or reopen a closed row.
      const unavailable = this.providerDiscoveryAuthority.get(provider) === "unavailable";
      const current = discovered.filter((session) => session.provider === provider);
      const observations = current
        .map((session) => retainedHistoryObservation(session, observedAt))
        .filter((observation): observation is RetainedHistoryObservation => observation !== undefined)
        .map((observation) => {
          if (!unavailable) return observation;
          // An unavailable read is not a definitive visibility exclusion. Do
          // not let a stale provider projection with ambientEligible=false or
          // completionUnseen=false erase previously verified durable proof.
          const {
            ambientEligible: _ambientEligible,
            completionUnseen: _completionUnseen,
            ...withoutUnavailableFacts
          } = observation;
          return { ...withoutUnavailableFacts, current: false };
        });
      this.retainedHistory.observeMany(observations);
      // Reconcile only this provider. A failed or absent Codex inventory must
      // never close a previously retained Claude row, and vice versa.
      if (!unavailable) {
        const activeIdentities = new Set(observations.flatMap((observation) => [
          observation.id,
          ...(observation.canonicalId ? [observation.canonicalId] : []),
          ...(observation.aliases ?? []),
        ]));
        this.retainedHistory.closeMissing(activeIdentities, provider);
      }
    }
  }

  /**
   * Rehydrate only previously verified eligible records when a provider read
   * is unavailable after restart. This preserves access/attention continuity
   * without reviving a stale frontend, runtime, turn, or route.
   */
  private restoreUnavailableRetainedSessions(): DiscoveredProviderSession[] {
    if (!this.retainedHistory || !this.providerInventoryUnavailable.size) return [];
    const providers = new Set<RetainedHistoryProvider>(
      [...this.providerInventoryUnavailable].filter((provider): provider is RetainedHistoryProvider =>
        provider === "claude_code" || provider === "codex" || provider === "paseo"),
    );
    if (!providers.size) return [];
    const observedAt = this.now().toISOString();
    const records = this.retainedHistory.page(undefined, undefined, 1_000, false, providers).records;
    return records
      .filter((record) => record.closedAt === undefined && record.ambientEligible === true)
      .map((record) => {
        const retained = retainedHistorySession(
          record,
          true,
          this.resumeAttemptForRecord(record),
        );
        return {
          ...retained,
          section: "ready" as const,
          subtitle: "Status unavailable",
          conversationState: "unknown" as const,
          turnState: "unknown" as const,
          lifecycleStatus: "unavailable" as const,
          presence: { state: "unknown" as const, evidence: "unavailable" as const, observedAt },
          ambientEligible: true,
          canOpenOwner: false,
          ...(record.nativeSessionAlias ? {
            nativeSessionAlias: { provider: "claude_code" as const, id: record.nativeSessionAlias },
          } : {}),
          retainedCompletionIdentity: record.completionIdentity,
          historyIdentity: {
            verified: true,
            current: false,
            canonicalId: record.canonicalId,
            ...(record.aliases?.length ? { aliases: record.aliases } : {}),
            ...(record.host ? { host: record.host } : {}),
            ...(record.configHome ? { configHome: record.configHome } : {}),
            ...(record.resume ? { resume: record.resume } : {}),
            ...(record.resumeUnavailableReason
              ? { resumeUnavailableReason: record.resumeUnavailableReason } : {}),
          },
        };
      });
  }

  private overlayUnavailableRetainedSessions(
    discovered: DiscoveredProviderSession[],
    restored: DiscoveredProviderSession[],
  ): DiscoveredProviderSession[] {
    if (!restored.length) return discovered;
    const matched = new Set<number>();
    const projected = discovered.map((session) => {
      const restoredIndex = restored.findIndex((candidate, index) =>
        !matched.has(index) && sameProviderIdentity(session, candidate));
      if (restoredIndex < 0) return session;
      matched.add(restoredIndex);
      const retained = restored[restoredIndex]!;
      const {
        controlTarget: _controlTarget,
        routeState: _routeState,
        routeOwnership: _routeOwnership,
        routeUnavailableReason: _routeUnavailableReason,
        canOpenOwner: _canOpenOwner,
        ambientEligible: _ambientEligible,
        completionUnseen: _completionUnseen,
        retainedCompletionIdentity: _retainedCompletionIdentity,
        ...withoutStaleRoute
      } = session;
      return {
        ...withoutStaleRoute,
        section: retained.section,
        subtitle: retained.subtitle,
        conversationState: retained.conversationState,
        turnState: retained.turnState,
        lifecycleStatus: retained.lifecycleStatus,
        presence: retained.presence,
        ambientEligible: retained.ambientEligible,
        canOpenOwner: false,
        canEnterChat: retained.canEnterChat,
        ...(retained.completionUnseen !== undefined
          ? { completionUnseen: retained.completionUnseen } : {}),
        ...(retained.retainedCompletionIdentity
          ? { retainedCompletionIdentity: retained.retainedCompletionIdentity } : {}),
        retainedHistory: true,
      };
    });
    return [...projected, ...restored.filter((_, index) => !matched.has(index))];
  }

  /** Hide only provider identities with durable AV removal intent. */
  private isHistorySuppressedID(sessionId: string): boolean {
    const store = this.retainedHistory;
    if (!store) return false;
    return store.isSuppressed("claude_code", [sessionId])
      || store.isSuppressed("codex", [sessionId])
      || store.isSuppressed("paseo", [sessionId]);
  }

  private isHistorySuppressedSession(session: DiscoveredProviderSession): boolean {
    const store = this.retainedHistory;
    if (!store
      || (session.provider !== "claude_code" && session.provider !== "codex" && session.provider !== "paseo")) return false;
    const history = session.historyIdentity;
    return store.isSuppressed(session.provider, [
      session.id,
      ...(history?.canonicalId ? [history.canonicalId] : []),
      ...(history?.aliases ?? []),
    ]);
  }

  private filteredDiscoveredSessions(discovered: DiscoveredProviderSession[]): DiscoveredProviderSession[] {
    const store = this.retainedHistory;
    if (!store) return discovered;
    return discovered.filter((session) => {
      if (session.provider !== "claude_code" && session.provider !== "codex" && session.provider !== "paseo") return true;
      const history = session.historyIdentity;
      const identities = [
        session.id,
        ...(history?.canonicalId ? [history.canonicalId] : []),
        ...(history?.aliases ?? []),
      ];
      return !store.isSuppressed(session.provider, identities);
    });
  }

  /**
   * Reconcile only a bounded History page. This is background maintenance;
   * live focus and pill clicks never perform provider lifetime reads.
   */
  private async reconcileRetainedHistoryLifetimes(): Promise<void> {
    const store = this.retainedHistory;
    if (!store) return;
    const page = store.page(
      undefined,
      String(this.retainedHistoryLifetimeCursor),
      RETAINED_HISTORY_LIFETIME_BATCH_SIZE,
    );
    if (page.records.length === 0) {
      this.retainedHistoryLifetimeCursor = 0;
      return;
    }
    let removed = false;
    for (const record of page.records) {
      const provider = this.providers.find((candidate) => candidate.id === record.provider);
      let lifetime: RetainedHistoryLifetime = "unknown";
      try {
        lifetime = await provider?.historyLifetime?.(record.id) ?? "unknown";
      } catch {
        // An unavailable provider probe is unknown evidence. Preserve this row
        // and keep the rest of the live snapshot publishable.
        continue;
      }
      if (lifetime !== "archived" && lifetime !== "deleted") continue;
      const result = store.remove(record.id, "provider_archived");
      if (result === "removed") {
        this.controlBySession.delete(record.id);
        removed = true;
      }
    }
    // A removal shifts later offsets left. Restarting from zero avoids skipping
    // the row that moved into the batch; otherwise rotate through the bounded
    // pages so records beyond the first page are eventually checked.
    this.retainedHistoryLifetimeCursor = removed
      ? 0
      : (page.nextCursor ? Number(page.nextCursor) : 0);
  }

  /**
   * Claude sends StopFailure for any failed API call. That includes work it
   * starts on its own after a turn has ended, such as an idle compaction cut
   * off when the Mac sleeps. Such a failure interrupted nothing: the session
   * stays as it was. A failed turn follows a non-Stop hook, and it writes its
   * API error into the transcript just before the hook.
   */
  private isBackgroundClaudeFailure(event: HookSessionEvent): boolean {
    if (event.provider !== "claude_code" || event.event !== "StopFailure") return false;
    const previous = this.hookBySession.get(event.sessionId);
    if (previous) return isClaudeSettledHook(previous);
    // No hook since the daemon started: use the discovered turn and transcript.
    const discovered = [...this.lastByProvider.values()].flat()
      .find((session) => session.provider === "claude_code" && session.id === event.sessionId);
    if (discovered?.turnState !== "ready" || !discovered.chatPath) return false;
    let writtenAt: number;
    try {
      writtenAt = statSync(discovered.chatPath).mtimeMs;
    } catch {
      return false;
    }
    return Date.parse(event.receivedAt) - writtenAt > claudeTurnFailureWriteWindowMs;
  }

  applyHook(event: HookSessionEvent): SessionSnapshot {
    if (this.isHiddenSession(event.provider, event.sessionId)) return this.current();
    // Notifications and child-agent bookkeeping do not start a parent turn.
    // Retain the last real lifecycle/approval event instead of replacing it.
    if (event.provider === "claude_code" && !event.expectsResponse
      && !claudeTurnHookEvents.has(event.event)) return this.current();
    if (this.isBackgroundClaudeFailure(event)) return this.current();
    let refreshClaudeFailure = false;
    const latestAt = this.latestHookAtBySession.get(event.sessionId);
    if (!latestAt || latestAt <= event.receivedAt) {
      this.latestHookAtBySession.set(event.sessionId, event.receivedAt);
      if (event.provider === "claude_code") {
        for (const [key, request] of this.hookRequests) {
          if (request.sessionId !== event.sessionId) continue;
          if (["Stop", "StopFailure", "SessionEnd", "SessionStart", "UserPromptSubmit"].includes(event.event)
            || (["PostToolUse", "PostToolUseFailure"].includes(event.event) && request.toolUseId === event.toolUseId)) {
            this.hookRequests.delete(key);
            this.clearRememberedAttention(event.sessionId, `hook:${key}`);
            const responder = this.hookResponders.get(key);
            this.hookResponders.delete(key);
            responder?.respond({ decision: "ask" });
          }
        }
        if (["Stop", "StopFailure", "SessionEnd", "SessionStart", "UserPromptSubmit"].includes(event.event)) {
          this.clearRememberedAttention(event.sessionId);
        }
        if (event.expectsResponse && event.toolUseId && this.hookRequests.size < MAX_EXTERNAL_APPROVAL_RECORDS) {
          const key = JSON.stringify([event.sessionId, event.toolUseId]);
          if (!this.hookRequests.has(key)) this.hookRequests.set(key, structuredClone(event));
          this.clearRememberedAttention(event.sessionId, `hook:${key}`);
        }
      }
      refreshClaudeFailure = this.shouldRefreshClaudeFailure(event);
      const previous = this.hookBySession.get(event.sessionId);
      // Keep an already accepted fresh start/approval bridge when a delayed
      // Claude Stop is rejected by the authoritative inventory guard. The
      // timestamp watermark still advances below, so older hooks cannot
      // replace the bridge and a later fresh start can still take over.
      const preserveClaudeBridge = shouldPreserveClaudeInventoryBridge(
        event,
        this.lastByProvider.get("claude_code")?.find(({ id }) => id === event.sessionId),
      );
      if (!shouldIgnorePiHeartbeat(event, previous)) {
        this.providers.find((provider) => provider.id === event.provider)?.noteHook?.(event);
        if (event.provider === "pi") {
          if (event.event === "SessionEnd") {
            this.piRuntimeBySession.delete(event.sessionId);
            this.piRuntimeDiscoveryGeneration.delete(event.sessionId);
            this.rememberPiRestorationRemoval(event.sessionId);
          } else if (event.pid !== undefined && event.sessionFile) {
            if (event.event === "SessionStart") {
              for (const [sessionId, runtime] of this.piRuntimeBySession) {
                if (sessionId !== event.sessionId && runtime.pid === event.pid) {
                  this.piRuntimeBySession.delete(sessionId);
                  this.piRuntimeDiscoveryGeneration.delete(sessionId);
                  this.rememberPiRestorationRemoval(sessionId);
                }
              }
            }
            this.piRuntimeBySession.set(event.sessionId, structuredClone(event));
            this.piRuntimeDiscoveryGeneration.set(event.sessionId, this.piDiscoveryGeneration);
            this.piRemovedRestorationSessionIds.delete(event.sessionId);
          }
          this.persistPiRuntimeLinks();
        }
        if (isPiHeartbeat(event)) {
          const current = this.snapshotValue.sessions.find((session) => session.id === event.sessionId);
          const recovered = piHeartbeatPresentation(event, current, previous);
          if (recovered) this.hookBySession.set(event.sessionId, recovered);
        } else if (isPhaseNeutralNotification(event)) {
          if (!previous) this.hookBySession.set(event.sessionId, notificationPresentation(event));
        } else if (!preserveClaudeBridge) {
          this.hookBySession.set(event.sessionId, structuredClone(event));
        }
      }
    }
    this.reconcileTerminalNextTurnHook(event);
    const snapshot = this.publish([...this.lastByProvider.values()].flat());
    if (refreshClaudeFailure) {
      void this.refresh().catch(() => undefined);
    }
    if (event.provider === "pi") this.publishPiRestoration();
    return snapshot;
  }

  private shouldRefreshClaudeFailure(event: HookSessionEvent): boolean {
    if (event.provider !== "claude_code") return false;
    const receivedAt = Date.parse(event.receivedAt);
    if (!Number.isFinite(receivedAt)) return false;
    const session = this.lastByProvider.get("claude_code")
      ?.find((candidate) => candidate.id === event.sessionId);
    const inventory = session?.claudeInventoryState;
    return session?.failureAlert !== undefined
      && inventory?.authoritative === true
      && receivedAt > inventory.observedAt;
  }

  private publishPiRestoration(): void {
    const update = this.piRestorationUpdate();
    const fingerprint = JSON.stringify(update);
    if (fingerprint === this.piRestorationFingerprint) return;
    this.piRestorationFingerprint = fingerprint;
    for (const listener of this.piRestorationListeners) listener(structuredClone(update));
  }

  private rememberPiRestorationRemoval(sessionId: string): void {
    this.piRemovedRestorationSessionIds.delete(sessionId);
    this.piRemovedRestorationSessionIds.add(sessionId);
    // ponytail: the helper accepts 64 IDs; add acknowledged batches if that ceiling is reached.
    while (this.piRemovedRestorationSessionIds.size > 64) {
      this.piRemovedRestorationSessionIds.delete(
        this.piRemovedRestorationSessionIds.values().next().value!,
      );
    }
  }

  private persistPiRuntimeLinks(): void {
    const state = this.piRuntimeState;
    if (!state) return;
    const serialized = serializePiRuntimeState(state, this.piRuntimeBySession.values());
    if (serialized === this.piRuntimeStateFingerprint) return;
    const temporaryPath = `${state.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(state.path), { recursive: true, mode: 0o700 });
      writeFileSync(temporaryPath, serialized, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, state.path);
      this.piRuntimeStateFingerprint = serialized;
    } catch {
      try { rmSync(temporaryPath, { force: true }); } catch { /* best-effort cache */ }
    }
  }

  private removeConcludedPiRuntimes(): void {
    const sessions = new Map(
      (this.lastByProvider.get("pi") ?? []).map((session) => [session.id, session]),
    );
    for (const sessionId of this.piRuntimeBySession.keys()) {
      const hasFreshDiscovery = (this.piRuntimeDiscoveryGeneration.get(sessionId) ?? Infinity)
        < this.piDiscoveryGeneration;
      if (!hasFreshDiscovery || sessions.get(sessionId)?.canOpenOwner) continue;
      this.piRuntimeBySession.delete(sessionId);
      this.piRuntimeDiscoveryGeneration.delete(sessionId);
      this.rememberPiRestorationRemoval(sessionId);
    }
    this.persistPiRuntimeLinks();
  }

  private expireStalePiReadyHooks(): void {
    const now = this.now().valueOf();
    for (const [sessionId, hook] of this.hookBySession) {
      if (hook.provider !== "pi" || hookPhase(hook).section !== "ready") continue;
      const observedAt = Date.parse(hook.receivedAt);
      if (!Number.isFinite(observedAt) || now - observedAt <= piHookReadyStaleCeilingMs) continue;
      this.hookBySession.delete(sessionId);
    }
  }

  private isHiddenSession(provider: ProviderID, sessionId: string): boolean {
    return this.providers.find((candidate) => candidate.id === provider)
      ?.hiddenSessionIds?.().has(sessionId) === true;
  }

  // A hook can arrive before discovery has read the session's record, so
  // hide it again once discovery proves it is not a conversation.
  private dropHiddenSessionHooks(): void {
    for (const [sessionId, hook] of this.hookBySession) {
      if (this.isHiddenSession(hook.provider, sessionId)) {
        this.clearHookRequests(sessionId);
        this.hookBySession.delete(sessionId);
      }
    }
  }

  private publish(discovered: DiscoveredProviderSession[]): SessionSnapshot {
    const freshFailureIDs = new Set(
      discovered.filter((session) => session.failureAlert === true).map((session) => session.id),
    );
    for (const sessionId of this.acknowledgedFailureIDs) {
      if (!freshFailureIDs.has(sessionId)) this.acknowledgedFailureIDs.delete(sessionId);
    }
    const paseoOwners = discovered.filter(session => session.provider === "paseo" && session.nativeSessionAlias);
    const matchesPaseoAlias = (owner: DiscoveredProviderSession, session: DiscoveredProviderSession) =>
      owner.nativeSessionAlias?.provider === session.provider
      && owner.nativeSessionAlias.id.toLowerCase() === session.id.toLowerCase()
      && owner.cwd === session.cwd;
    // An idle catalog copy is provenance, not ownership of another live frontend.
    const historicalPaseoIDs = new Set(paseoOwners.filter(owner =>
      (owner.section === "history"
        // A retained unavailable owner is not authoritative over an
        // independently verified live Claude terminal. Treat it like a
        // historical alias for this deduplication decision only; if no live
        // binding exists, keep the unavailable Paseo row visible.
        || owner.presence?.state === "unknown")
      && discovered.some(session => matchesPaseoAlias(owner, session)
        && session.presence?.state === "open"
        && session.conversationState === "open"
        && session.ambientEligible !== false && session.canOpenOwner
        && (session.controlTarget?.kind === "herdr_surface"
          || session.controlTarget?.kind === "cmux_surface"
          || verifiedTerminalRoute(session)))).map(owner => owner.id));
    const suppressedSource = (session: DiscoveredProviderSession) => historicalPaseoIDs.has(session.id)
      || paseoOwners.some(owner => !historicalPaseoIDs.has(owner.id) && matchesPaseoAlias(owner, session));
    const effectiveDiscovered = discovered.filter(session => !suppressedSource(session))
      .map((session) => projectLegacySourceEvidence(session))
      .map((session) => this.projectFocusAvailability(
        this.projectAmbientEligibility(this.projectAcknowledgedFailure(session))));
    this.reconcileTerminalNextTurns(effectiveDiscovered);
    const canonicalDiscovered = deduplicateSessions(effectiveDiscovered);
    const authoritative = new Map<string, DiscoveredProviderSession>();
    for (const record of canonicalDiscovered) {
      const identities = authoritativeIdentityKeys(record);
      for (const identity of identities) {
        const existing = authoritative.get(identity);
        if (!existing || (record.authority ?? 1) > (existing.authority ?? 1)) {
          authoritative.set(identity, record);
        }
      }
    }
    const ambientMerged = applyHooks(canonicalDiscovered, this.hookBySession)
      .filter(session => !suppressedSource(session));
    const openedRecords = [...this.openedSessionBySession.entries()]
      .filter(([, session]) => !this.isHistorySuppressedSession(session))
      .map(([sessionId, session]) => {
        // Hook events can arrive between exact refreshes. Keep the opened
        // record's provider identity while applying the same current hook facts
        // that drive the ambient view.
        const hooked = applyHooks([session], this.hookBySession)[0] ?? session;
        const copy = structuredClone(this.projectAcknowledgedFailure(hooked));
        // The merged record receives presentation-only section/lifecycle and
        // attention overlays below. Keep the exact cache isolated so those
        // derived facts cannot become the next publish's provider evidence.
        this.openedSessionBySession.set(sessionId, structuredClone(copy));
        return this.projectFocusAvailability(copy);
      });
    const openedIDs = new Set(openedRecords.map((session) => session.id));
    const ambientIDs = new Set(canonicalDiscovered.map((session) => session.id));
    // Once a conversation is opened, its exact record is authoritative for
    // both Chat and its session summary. Ambient discovery may be stale or
    // bounded, and must not restore a writable route after exact lookup
    // failed.
    const merged = [
      ...ambientMerged.filter((session) => !openedIDs.has(session.id)),
      ...openedRecords,
    ];
    for (const record of merged) {
      if (record.codexLifecycle?.phase === "ready") {
        for (const [id, action] of this.externalActions.get(record.id) ?? []) {
          if (action.pending.type === "question" && action.pending.turnId === record.codexLifecycle.turnId) {
            if (action.expiryTimer) clearTimeout(action.expiryTimer);
            this.externalActions.get(record.id)?.delete(id);
          }
        }
      }
      const attention = this.sessionAttention(record);
      if (attention) record.attention = attention;
      const pendingActions = this.pendingActions(record.id);
      const hasPendingQuestion = pendingActions.some((action) => action.type === "question");
      const needsYouTurn = pendingActions.some((action) =>
        action.type === "approval" || action.blocking !== false);
      if (attention?.evidence !== "last_known" && (needsYouTurn || hasPendingQuestion)) {
        record.section = "needs_you";
        record.lifecycleStatus = "needs_you";
        // A blocking action owns the provider turn. A nonblocking question
        // only overlays the display status and preserves the provider's
        // working evidence for state, routing, and subsequent refreshes.
        if (needsYouTurn) record.turnState = "needs_you";
        record.subtitle = hasPendingQuestion || attention?.kind === "question"
          ? "Answer required" : "Approval required";
        const latestApproval = [...(this.externalActions.get(record.id)?.values() ?? [])]
          .find((action) => action.state === "pending");
        const hookRequest = [...this.hookRequests.values()].find((request) => request.sessionId === record.id);
        record.updatedAt = latestApproval?.receivedAt ?? hookRequest?.receivedAt ?? record.updatedAt;
      }
    }
    // Views and actions now consume the same hook-merged record. Provider
    // authority still supplies owner/target identity, but a list section or a
    // stale pre-hook projection cannot silently disagree with Chat.
    this.chatBySession.clear();
    for (const record of merged) {
      if (!record.chatPath) continue;
      const identityAuthority = authoritative.get(authoritativeIdentityKey(record));
      const owner = identityAuthority?.owner ?? record.owner;
      const cachedSettings = this.chatSettingsCatalogBySession.get(record.id);
      if (cachedSettings && (
        record.provider !== "codex"
        || cachedSettings.cwd !== record.cwd
        || cachedSettings.expiresAt <= Date.now()
      )) {
        this.chatSettingsCatalogBySession.delete(record.id);
      }
      const cachedCurrent = this.chatSettingsCurrentBySession.get(record.id);
      if (cachedCurrent && (record.provider !== "codex" || cachedCurrent.cwd !== record.cwd)) {
        this.chatSettingsCurrentBySession.delete(record.id);
      }
      this.chatBySession.set(record.id, structuredClone({
        ...record,
        owner,
        ...(identityAuthority?.controlTarget ? { controlTarget: identityAuthority.controlTarget } : {}),
        ...(owner === "Zed" ? { messageTransport: undefined } : {}),
      }));
    }
    const previousControlSessionIDs = new Set(this.controlBySession.keys());
    this.controlBySession.clear();
    for (const record of merged) {
      const existing = this.controlBySession.get(record.id);
      if (!existing || (record.authority ?? 1) > (existing.authority ?? 1)) {
        this.controlBySession.set(record.id, structuredClone(record));
      }
    }
    for (const [sessionId, failed] of this.unavailableFocusBySession) {
      if (this.controlBySession.get(sessionId)?.provider !== failed.provider) {
        this.unavailableFocusBySession.delete(sessionId);
      }
    }
    // Keep exact opened records available to Chat and controls, but do not
    // pull an older conversation back into the ambient session list merely
    // because it is still open in a renderer.
    const snapshotSource = merged.filter((session) =>
      ambientIDs.has(session.id)
      // Hook-only integrations (for example Claude/Auggie) are already
      // authoritative rows even when their provider catalog is empty. Keep
      // them visible, while still keeping an older opened record out of the
      // ambient list when the bounded catalog no longer contains it.
      || (this.hookBySession.has(session.id) && !openedIDs.has(session.id)));
    const projectedSnapshotSource = snapshotSource.map((session) =>
      this.projectedTerminalSession(session));
    const sessions = normalize(projectedSnapshotSource);
    const mergedByID = new Map(projectedSnapshotSource.map((session) => [session.id, session]));
    for (const summary of sessions) {
      const source = mergedByID.get(summary.id);
      if (!source) continue;
      const state = resolveSessionState(source, {
        nativeHelperAvailable: this.controls?.isAvailable?.() !== false,
      });
      summary.sessionState = state;
      summary.stateRevision = this.stateRevisionForSession(source, state);
    }
    for (const sessionId of previousControlSessionIDs) {
      if (!this.controlBySession.has(sessionId)) {
        this.controls?.forget?.(sessionId);
        this.forgetChatState(sessionId);
      }
    }
    for (const session of this.controlBySession.values()) {
      this.ensureChatGeneration(session.id);
      this.controls?.reconcile?.(session);
    }
    const previousSections = new Map(
      this.snapshotValue.sessions.map(({ id, section }) => [id, section]),
    );
    const sessionIDs = new Set(sessions.map(({ id }) => id));
    for (const sessionId of this.acknowledgedReadyBySession.keys()) {
      if (!sessionIDs.has(sessionId)) this.acknowledgedReadyBySession.delete(sessionId);
    }
    for (const session of sessions) {
      const source = mergedByID.get(session.id);
      const completion = completionIdentity(source ?? session);
      const key = `${source?.provider}:${session.id}`;
      const durableCompletionUnseen = source
        ? this.retainedCompletionState(source, completion)
        : undefined;
      if (session.section === "working" || session.section === "needs_you") {
        this.completionAttention.forget(key);
      }
      const age = this.now().valueOf() - Date.parse(session.updatedAt);
      const completed = source?.codexLifecycle?.phase === "ready"
        || source?.claudeLifecycle?.phase === "ready" || source?.completionAt !== undefined
        || previousSections.get(session.id) === "working"
        || this.hookBySession.get(session.id)?.event === "Stop";
      if (session.section === "ready" && session.sessionClass !== "automation"
        && completed
        && Number.isFinite(age) && age >= 0 && age <= TRANSCRIPT_STALE_CEILING_MS) {
        if (durableCompletionUnseen === false) {
          this.completionAttention.acknowledge(key, completion, session.updatedAt);
        } else {
          this.completionAttention.observe(key, completion, session.updatedAt);
        }
      }
      if (source?.completionAcknowledged === true) {
        this.completionAttention.acknowledge(key, completion, session.updatedAt);
      }
      const attention = this.completionAttention.get(key, completion);
      if (attention?.seen || durableCompletionUnseen === false) delete session.completionUnseen;
      if (durableCompletionUnseen === true || (attention && !attention.seen)) session.completionUnseen = true;
      if (source && attention) {
        this.persistRetainedCompletionState(source, completion, !attention.seen);
      }
      if (attention && !attention.seen && session.section === "history"
        && source?.turnState === "ready") {
        session.section = "ready";
        session.subtitle = "Ready to continue";
      }
      if (session.section !== "ready" || previousSections.get(session.id) !== "ready"
        || this.acknowledgedReadyBySession.get(session.id) !== completion) {
        this.acknowledgedReadyBySession.delete(session.id);
      }
      const currentAttention = session.attention?.evidence === "current"
        && sessionLifecyclePresentation(session).status !== "closed";
      session.attentionTier = session.sessionClass === "automation"
        ? "history"
        : currentAttention
        ? "needs_you"
        : session.section === "ready" && (attention?.seen || this.acknowledgedReadyBySession.has(session.id))
        ? "acknowledged_ready"
        : session.section;
    }
    this.completionAttention.save();
    const fingerprint = JSON.stringify(sessions);
    if (fingerprint !== this.fingerprint) {
      this.fingerprint = fingerprint;
      this.revision += 1;
      this.snapshotValue = sessionSnapshotSchema.parse({
        type: "session_snapshot",
        revision: this.revision,
        sessions,
      });
      for (const listener of this.listeners) listener(this.current());
    }
    return this.current();
  }

  private projectAcknowledgedFailure(
    session: DiscoveredProviderSession,
  ): DiscoveredProviderSession {
    if (session.failureAlert !== true || !this.acknowledgedFailureIDs.has(session.id)) {
      return session;
    }
    return {
      ...session,
      section: "history",
      subtitle: "Claude Code session failed",
      turnState: "unknown",
      failureAlert: false,
    };
  }

  private projectAmbientEligibility(
    session: DiscoveredProviderSession,
  ): DiscoveredProviderSession {
    const key = `${session.provider}\u0000${session.id}`;
    const definitiveVisibilityExclusion = session.presence?.state === "closed"
      || session.sessionClass === "automation"
      || session.codexAttachedParentId !== undefined
      || session.managedBy !== undefined
      || session.claudePresence === "overview"
      || session.claudePresence === "not_displayed";
    if (definitiveVisibilityExclusion) {
      this.previouslyAmbientEligible.delete(key);
      return session;
    }
    const eligibleNow = session.presence?.state === "open"
      && session.ambientEligible !== false
      && session.sessionClass !== "automation"
      && !session.managedBy;
    if (eligibleNow && !this.previouslyAmbientEligible.has(key)) {
      this.previouslyAmbientEligible.add(key);
      while (this.previouslyAmbientEligible.size > maxPreviouslyAmbientEligible) {
        const oldest = this.previouslyAmbientEligible.values().next().value;
        if (oldest === undefined) break;
        this.previouslyAmbientEligible.delete(oldest);
      }
    }
    if (session.presence?.state === "unknown"
      && session.presence.evidence === "unavailable"
      && this.previouslyAmbientEligible.has(key)) {
      return { ...session, ambientEligible: true };
    }
    return session;
  }
}

/** Prefer provider turn identity; transcript-only providers use activity evidence. */
function completionIdentity(session: { turnId?: string; updatedAt: string }): string {
  const retained = (session as { retainedCompletionIdentity?: string }).retainedCompletionIdentity;
  return retained ?? (session.turnId ? `turn:${session.turnId}` : `activity:${session.updatedAt}`);
}

function retainedCompletionIdentity(session: { completionAt?: string; turnId?: string }): string {
  return session.turnId ? `turn:${session.turnId}` : `completion:${session.completionAt}`;
}

function resumeReasonText(
  reason: RetainedHistoryResumeUnavailableReason | undefined,
  provider: RetainedHistoryProvider = "claude_code",
  host?: RetainedHistoryHost,
): string | undefined {
  if (host && host !== "Ghostty"
    && (reason === "host_not_supported" || reason === "missing_provenance")) {
    return `Automatic resume for ${host} isn’t supported yet. Resume this session manually in ${host}.`;
  }
  const name = provider === "codex" ? "Codex" : provider === "paseo" ? "Paseo" : "Claude Code";
  switch (reason) {
    case "missing_provenance": return "Agent Visor didn’t record how this session was started. Resume it manually in its terminal.";
    case "unsupported_profile": return `Agent Visor can’t restore this ${name} profile. Resume this session manually in its terminal.`;
    case "unsupported_override": return "Agent Visor can’t restore this session’s launch settings. Resume it manually in its terminal.";
    case "missing_transcript": return `Agent Visor couldn’t find the saved ${name} conversation. Check the original terminal or your backups for it.`;
    case "missing_executable": return `Agent Visor couldn’t find ${name} at its saved location. Choose Repair provider references to locate it.`;
    case "missing_working_directory": return "Agent Visor couldn’t find the original project folder. Choose Locate folder to select it.";
    case "host_not_supported": return "Automatic resume currently supports Ghostty only. Resume this session manually in its terminal.";
    case "ambiguous_identity": return "Agent Visor can’t identify the exact saved conversation. Resume it manually in its terminal.";
    default: return undefined;
  }
}

/**
 * Recheck only the references retained by this row when projecting History.
 * A persisted missing-path reason is recoverable when the user restores the
 * exact reference; hard provenance and policy failures remain authoritative.
 */
function currentResumeUnavailableReason(
  record: import("./retained-history.js").RetainedHistoryRecord,
): RetainedHistoryResumeUnavailableReason | undefined {
  const stored = record.resumeUnavailableReason;
  const resume = record.resume;
  if (!resume) return stored ?? "missing_provenance";
  if (isHardResumeUnavailableReason(stored)) return stored;
  if (record.host !== "Ghostty" || resume.host !== "Ghostty") return "host_not_supported";
  if (resume.overrideNames.length > 0) return "unsupported_override";
  if (!isExistingDirectory(record.cwd)) return "missing_working_directory";
  if (!record.transcriptPath || !isReadableTranscript(record.transcriptPath)) return "missing_transcript";
  if (!isExecutableFile(resume.executableRef)) return "missing_executable";
  if (record.provider === "codex") {
    if (resume.provider !== "codex_cli"
      || !record.configHome
      || record.configHome !== resume.configRootRef
      || !isExistingDirectory(record.configHome)
      || !isExistingDirectory(resume.configRootRef)) return "unsupported_profile";
    if (resume.profileState === "present") {
      if (!resume.profileRef
        || !isCodexProfileFile(path.join(resume.configRootRef, `${resume.profileRef}.config.toml`))) {
        return "unsupported_profile";
      }
    } else if (resume.profileRef) {
      return "unsupported_profile";
    }
  } else if (record.provider === "claude_code") {
    if (resume.provider !== "claude_code") return "missing_provenance";
    if (resume.configRootRef && !isExistingDirectory(resume.configRootRef)) {
      return "unsupported_profile";
    }
    if (resume.profileState === "present" && !resume.profileRef) {
      return "unsupported_profile";
    }
    if (resume.profileState === "verified_absent" && resume.profileRef) {
      return "unsupported_profile";
    }
    if (resume.profileRef && !resume.settingsFileRef) {
      return "unsupported_profile";
    }
    if (resume.settingsFileRef && !isReadableJSONFile(resume.settingsFileRef)) {
      return "unsupported_profile";
    }
  }
  return undefined;
}

function isHardResumeUnavailableReason(
  reason: RetainedHistoryResumeUnavailableReason | undefined,
): reason is "missing_provenance" | "unsupported_override" | "host_not_supported" | "ambiguous_identity" {
  return reason === "missing_provenance"
    || reason === "unsupported_override"
    || reason === "host_not_supported"
    || reason === "ambiguous_identity";
}

function historyRepairFields(
  record: import("./retained-history.js").RetainedHistoryRecord,
  reason: RetainedHistoryResumeUnavailableReason | undefined,
): SessionSummary["repairFields"] {
  if (reason !== "missing_executable" && reason !== "unsupported_profile") return undefined;
  const fields: Array<NonNullable<SessionSummary["repairFields"]>[number]> = [];
  if (reason === "missing_executable") fields.push("executable");
  const resume = record.resume;
  if (!resume) return fields.length ? fields : undefined;
  if (record.provider === "codex") {
    if (resume.provider !== "codex_cli") return fields.length ? fields : undefined;
    if (!record.configHome
      || record.configHome !== resume.configRootRef
      || !isExistingDirectory(resume.configRootRef)) fields.push("configRoot");
    if (resume.profileState === "present"
      && (!resume.profileRef
        || !isCodexProfileFile(path.join(resume.configRootRef, `${resume.profileRef}.config.toml`)))) {
      fields.push("profile");
    } else if (resume.profileState === "verified_absent" && resume.profileRef) {
      fields.push("profile");
    }
  } else {
    if (resume.provider !== "claude_code") return fields.length ? fields : undefined;
    if (resume.configRootRef && !isExistingDirectory(resume.configRootRef)) fields.push("configRoot");
    if (resume.profileState === "present" && !resume.profileRef) fields.push("profile");
    if (resume.profileState === "verified_absent" && resume.profileRef) fields.push("profile");
    if (resume.profileRef && !resume.settingsFileRef) fields.push("settingsFile");
    if (resume.settingsFileRef && !isReadableJSONFile(resume.settingsFileRef)) fields.push("settingsFile");
  }
  const unique = [...new Set(fields)];
  return unique.length ? unique : undefined;
}

function canonicalBootSessionUUID(value: unknown): string | undefined {
  if (typeof value !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return undefined;
  }
  return value.toUpperCase();
}

function readPiRuntimeLinks(state: PiRuntimeState): HookSessionEvent[] {
  try {
    const metadata = lstatSync(state.path);
    if (!metadata.isFile() || metadata.size > maxPiRuntimeStateBytes) return [];
    const value: unknown = JSON.parse(readFileSync(state.path, "utf8"));
    if (!isRecord(value) || value.version !== 1
      || canonicalBootSessionUUID(value.bootSessionUUID) !== state.bootSessionUUID
      || !Array.isArray(value.links) || value.links.length > maxPiRuntimeLinks) return [];
    return value.links.flatMap((link) => {
      const persisted = persistedPiRuntimeLink(link);
      return persisted ? [{
        ...persisted,
        provider: "pi" as const,
        event: "SessionHeartbeat",
        status: "alive",
        receivedAt: distantPast,
      }] : [];
    });
  } catch {
    return [];
  }
}

function serializePiRuntimeState(
  state: PiRuntimeState,
  events: Iterable<HookSessionEvent>,
): string {
  // ponytail: keep the helper's 64-session ceiling; page only if concurrent Pi use reaches it.
  const links = [...events].flatMap((event) => {
    const persisted = persistedPiRuntimeLink(event);
    return persisted ? [persisted] : [];
  }).slice(-maxPiRuntimeLinks)
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
  return JSON.stringify({ version: 1, bootSessionUUID: state.bootSessionUUID, links });
}

function persistedPiRuntimeLink(value: unknown): PersistedPiRuntimeLink | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = boundedString(value.sessionId, 256);
  const cwd = boundedString(value.cwd, 4_096);
  const tty = boundedString(value.tty, 128);
  const sessionFile = boundedString(value.sessionFile, 4_096);
  const pid = value.pid;
  if (!sessionId || !cwd || !tty || !sessionFile
    || !path.isAbsolute(cwd) || !path.isAbsolute(sessionFile)
    || !Number.isSafeInteger(pid) || (pid as number) < 1
    || !isExistingDirectory(cwd) || !isPersistedRegularFile(sessionFile)) return undefined;
  return { sessionId, cwd, pid: pid as number, tty, sessionFile };
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applyHooks(
  discovered: DiscoveredProviderSession[],
  hookBySession: Map<string, HookSessionEvent>,
): DiscoveredProviderSession[] {
  const sessions = discovered.map((session) => ({ ...session }));
  for (const hook of hookBySession.values()) {
    const phase = hookPhase(hook);
    const existing = sessions.find((session) => session.id === hook.sessionId);
    if (existing) {
      // An idle Desktop launch reports a loaded conversation. Its receipt
      // time cannot replace the last turn's activity or completion identity.
      if (hook.provider === "claude_code" && hook.event === "SessionStart"
        && phase.section === "ready" && existing.historyIdentity?.desktop) continue;
      // A receipt-only hook has no turn identity. It cannot settle a newer
      // validated busy file or reopen a completed turn with old tool progress.
      // Stop ends the main reply only. While the live process still runs
      // subagents, their results will resume it: the session is not done.
      if (existing.runningAgents && phase.section === "ready" && isClaudeSettledHook(hook)) continue;
      if (existing.claudeRevision && existing.claudeLifecycle) {
        if (phase.section === "ready" && existing.turnState === "working" && isClaudeSettledHook(hook)) continue;
        if (phase.section === "working" && existing.turnState === "ready"
          && hook.event !== "UserPromptSubmit" && hook.event !== "SessionStart") continue;
      }
      // Hooks can arrive after inventory discovery and describe the launcher
      // rather than the canonical Claude background job. Preserve the
      // inventory state and updatedAt while its authority is live.
      if (existing.claudeInventoryState) {
        const receivedAt = Date.parse(hook.receivedAt);
        // A hook observed after the inventory fetch began may describe a
        // newer turn. Let it bridge until the next inventory refresh; older
        // hooks must not replace the canonical snapshot.
        if (!Number.isFinite(receivedAt)
          || receivedAt <= existing.claudeInventoryState.observedAt
          || (!existing.claudeInventoryState.authoritative
            && receivedAt <= existing.claudeInventoryState.checkedAt)) continue;
        // A fresh hook may be evidence that the failed job has started a new
        // turn, but it cannot prove that transition on its own. Keep the
        // authoritative failure terminal until the next inventory snapshot.
        if (existing.claudeInventoryState.authoritative
          && existing.failureAlert !== undefined) continue;
        // A Stop/idle hook can be delivered after the inventory fetch while
        // still belonging to the turn represented by the canonical row. Keep
        // the authoritative state and activity timestamp until the next
        // inventory refresh; receipt/activity time alone cannot settle an
        // already observed background job.
        if (existing.claudeInventoryState.authoritative && isClaudeSettledHook(hook)) continue;
      }
      // ponytail: desktop Codex can omit or deliver stale turn hooks. Never let
      // those replace the lifecycle boundary read from its own transcript.
      if (existing.codexLifecycle) {
        const approvalDuringTurn = existing.codexLifecycle.phase === "working"
          && phase.section === "needs_you"
          && hook.receivedAt >= existing.codexLifecycle.observedAt;
        if (!approvalDuringTurn) continue;
      }
      // A missing Stop hook must not keep a completed Desktop turn working;
      // conversely, an old Stop must not hide newer user/assistant activity.
      // A fresh start or approval still wins while transcript discovery lags.
      if (existing.claudeLifecycle
        && Date.parse(hook.receivedAt) <= Date.parse(existing.claudeLifecycle.observedAt)) continue;
      existing.section = phase.section;
      existing.turnState = phase.turnState;
      existing.subtitle = phase.subtitle;
      existing.updatedAt = hook.activityAt ?? hook.receivedAt;
      // The accepted hook is the newest lifecycle evidence for this record.
      // Refresh its explicit presentation projection while leaving provider
      // conversation and route facts untouched.
      existing.lifecycleStatus = lifecycleStatusForHookPhase(phase);
      continue;
    }
    if (hook.provider === "codex" || hook.provider === "pi"
      || (hook.provider === "claude_code" && !hook.tty)) continue;
    sessions.push({ ...hookSession(hook), subtitle: phase.subtitle });
  }
  return sessions;
}

function mergeClaudeLifecycleEvidence(
  current: DiscoveredProviderSession,
  incoming: DiscoveredProviderSession,
): DiscoveredProviderSession {
  if (current.provider !== "claude_code" || incoming.provider !== "claude_code" || current.id !== incoming.id
    || incoming.claudeRevision === undefined || incoming.claudeRevision <= (current.claudeRevision ?? 0)) return current;
  const updated = { ...current, section: incoming.section, turnState: incoming.turnState, subtitle: incoming.subtitle,
    updatedAt: incoming.updatedAt, claudeLifecycle: incoming.claudeLifecycle, claudeRevision: incoming.claudeRevision };
  if (incoming.completionAt) updated.completionAt = incoming.completionAt;
  else delete updated.completionAt;
  return updated;
}

function mergePaseoLifecycleEvidence(
  current: DiscoveredProviderSession,
  incoming: DiscoveredProviderSession,
): DiscoveredProviderSession {
  if (current.provider !== "paseo" || incoming.provider !== "paseo"
    || incoming.id !== current.id || incoming.paseoRevision === undefined
    || incoming.paseoRevision <= (current.paseoRevision ?? 0)) return current;
  const updated = { ...current, section: incoming.section, turnState: incoming.turnState,
    subtitle: incoming.subtitle, updatedAt: incoming.updatedAt, paseoRevision: incoming.paseoRevision };
  // A validated directory upsert carries explicit live runtime evidence. It
  // can restore an admitted idle row to Current without waiting for another
  // catalog. Retain its existing exact route and all discovery exclusions.
  if (incoming.cwd === current.cwd && incoming.presence?.state === "open"
    && incoming.presence.evidence === "runtime" && incoming.ambientEligible !== false
    && current.presence?.state !== "closed") {
    updated.presence = incoming.presence;
    delete updated.ambientEligible;
  }
  if (incoming.completionAt) updated.completionAt = incoming.completionAt;
  else delete updated.completionAt;
  return updated;
}

function mergeCodexLifecycleEvidence(
  current: DiscoveredProviderSession,
  incoming: DiscoveredProviderSession,
): DiscoveredProviderSession {
  if (current.provider !== "codex" || incoming.provider !== "codex" || !incoming.codexLifecycle) {
    return current;
  }
  const currentLifecycle = current.codexLifecycle;
  const incomingAt = Date.parse(incoming.codexLifecycle.observedAt);
  const currentAt = currentLifecycle ? Date.parse(currentLifecycle.observedAt) : Number.NEGATIVE_INFINITY;
  if (Number.isFinite(incomingAt) && Number.isFinite(currentAt) && incomingAt < currentAt) return current;
  // Equal lifecycle timestamps can carry a newly observed unanswered
  // question or newer progress. Compare the semantic activity timestamp
  // before considering the presentation phase: a fast question observed at
  // the turn start must not overwrite a catalog read that has since seen its
  // reply and carries newer activity.
  if (incomingAt === currentAt) {
    const currentTurnId = currentLifecycle?.turnId;
    const incomingTurnId = incoming.codexLifecycle.turnId;
    const incomingActivityAt = Date.parse(incoming.updatedAt);
    const currentActivityAt = Date.parse(current.updatedAt);
    // A terminal boundary is monotonic for one turn. Conversely, a Ready
    // record from another turn cannot finish the currently observed turn.
    // Equal timestamps without a shared turn identity are ambiguous. Keep a
    // working turn until a terminal record has strictly newer activity, but
    // never revive a completed turn with stale Working evidence.
    if (currentLifecycle?.phase === "ready" && incoming.codexLifecycle.phase === "working"
      && (!currentTurnId || !incomingTurnId || currentTurnId === incomingTurnId)) return current;
    if (currentLifecycle?.phase === "working" && incoming.codexLifecycle.phase === "ready") {
      if (currentTurnId && incomingTurnId && currentTurnId === incomingTurnId) {
        // The parser preserves the active turn ID on an id-less terminal row;
        // an explicit same-turn completion is therefore safe to accept.
      } else if (currentTurnId && incomingTurnId && currentTurnId !== incomingTurnId) {
        return current;
      } else if (!Number.isFinite(incomingActivityAt) || !Number.isFinite(currentActivityAt)
        || incomingActivityAt <= currentActivityAt) {
        return current;
      }
    }
    // A same-time Working record with a different identity is a newer turn,
    // not a duplicate progress update. Preserve it for its later completion.
    const isNewWorkingTurn = currentLifecycle?.phase === "working"
      && incoming.codexLifecycle.phase === "working"
      && currentTurnId && incomingTurnId && currentTurnId !== incomingTurnId;
    if (Number.isFinite(incomingActivityAt) && Number.isFinite(currentActivityAt)
      && incomingActivityAt < currentActivityAt) return current;
    if (!isNewWorkingTurn && incoming.section === current.section
      && incoming.turnState === current.turnState
      && (!Number.isFinite(incomingActivityAt) || !Number.isFinite(currentActivityAt)
        || incomingActivityAt <= currentActivityAt)) return current;
  }
  const updated: DiscoveredProviderSession = {
    ...current,
    section: incoming.section,
    subtitle: incoming.subtitle,
    updatedAt: incoming.updatedAt,
    turnState: incoming.turnState,
    codexLifecycle: incoming.codexLifecycle,
  };
  if (incoming.turnId) updated.turnId = incoming.turnId;
  else delete updated.turnId;
  return updated;
}

function isClaudeSettledHook(event: HookSessionEvent): boolean {
  return event.provider === "claude_code"
    && (event.event === "Stop"
      || event.isIdle === true
      || event.status.trim().toLowerCase() === "idle");
}

function shouldPreserveClaudeInventoryBridge(
  event: HookSessionEvent,
  canonical: DiscoveredProviderSession | undefined,
): boolean {
  if (event.provider !== "claude_code" || !isClaudeSettledHook(event)) return false;
  const observedAt = canonical?.claudeInventoryState?.observedAt;
  const receivedAt = Date.parse(event.receivedAt);
  return canonical?.claudeInventoryState?.authoritative === true
    && observedAt !== undefined
    && Number.isFinite(receivedAt)
    && receivedAt > observedAt;
}

function normalizedTTY(value: string): string {
  return value.replace(/^\/dev\//, "");
}

function isPersistedRegularFile(value: string): boolean {
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(value: string): boolean {
  try {
    const metadata = statSync(value);
    return metadata.isFile() && (metadata.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function isReadableJSONFile(value: string): boolean {
  try {
    const metadata = statSync(value);
    if (!metadata.isFile() || metadata.size === 0 || metadata.size > 256 * 1_024) return false;
    const parsed: unknown = JSON.parse(readFileSync(value, "utf8"));
    return isRecord(parsed);
  } catch {
    return false;
  }
}

function isCodexProfileFile(value: string): boolean {
  try {
    const metadata = statSync(value);
    if (!metadata.isFile() || metadata.size === 0 || metadata.size > 256 * 1_024) return false;
    return /^\s*[A-Za-z][A-Za-z0-9_.-]*\s*=/m.test(readFileSync(value, "utf8"));
  } catch {
    return false;
  }
}

function isReadableTranscript(value: string): boolean {
  if (!isPersistedRegularFile(value)) return false;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(value, "r");
    // A bounded read establishes that the transcript is readable and has
    // content without loading a potentially large session into memory.
    const buffer = Buffer.allocUnsafe(16 * 1_024);
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes).toString("utf8").trim().length > 0;
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* File disappeared while checking readability. */ }
    }
  }
}

function isExistingDirectory(value: string): boolean {
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function isPiHeartbeat(event: HookSessionEvent): boolean {
  return event.provider === "pi" && event.event === "SessionHeartbeat";
}

function shouldIgnorePiHeartbeat(
  event: HookSessionEvent,
  previous: HookSessionEvent | undefined,
): boolean {
  return isPiHeartbeat(event) && (
    event.pid === undefined
    || (previous?.event === "SessionEnd" && previous.pid === event.pid)
  );
}

function piHeartbeatPresentation(
  event: HookSessionEvent,
  current: SessionSummary | undefined,
  previous: HookSessionEvent | undefined,
): HookSessionEvent | undefined {
  if (current?.section !== "working") {
    if (current) return previous;
    return {
      ...structuredClone(event),
      status: "inactive",
      activityAt: transcriptModifiedAt(event) ?? distantPast,
    };
  }
  if (event.isIdle !== true) return previous;

  const completionAt = transcriptModifiedAt(event);
  const age = completionAt
    ? Date.parse(event.receivedAt) - Date.parse(completionAt)
    : Number.POSITIVE_INFINITY;
  if (age <= piReadyRecoveryWindowMs) {
    return {
      ...structuredClone(event),
      event: "Stop",
      status: "idle",
      activityAt: event.receivedAt,
    };
  }
  return {
    ...structuredClone(event),
    status: "inactive",
    activityAt: completionAt ?? current.updatedAt,
  };
}

/**
 * Claude Code emits `Notification` hooks as signals about a session, not as
 * lifecycle transitions: an `idle_prompt` roughly every minute while it waits
 * for the user, plus auth and elicitation events. The hook script reports the
 * idle prompt as `waiting_for_input`, which would read as an approval request
 * if it were treated as a phase. A notification therefore never moves a
 * session between sections and never refreshes its recency; the previous
 * lifecycle hook stays authoritative. This mirrors the Swift SessionStore,
 * which skips phase transitions for notifications for the same reason.
 */
function isPhaseNeutralNotification(event: HookSessionEvent): boolean {
  return event.event === "Notification" && !event.expectsResponse;
}

/**
 * Presentation for a notification that arrives with no previous lifecycle
 * hook (daemon restart, hook installed mid-session). An idle prompt is then
 * the only evidence and it proves the agent is waiting for input, so it is
 * recorded as a settled Stop. Anything else is kept as-is.
 */
function notificationPresentation(event: HookSessionEvent): HookSessionEvent {
  if (event.status.trim().toLowerCase() === "waiting_for_input") {
    return { ...structuredClone(event), event: "Stop", status: "idle" };
  }
  return structuredClone(event);
}

function transcriptModifiedAt(event: HookSessionEvent): string | undefined {
  if (!event.sessionFile) return undefined;
  try {
    return statSync(event.sessionFile).mtime.toISOString();
  } catch {
    return undefined;
  }
}

/** A failed turn writes its API error this close to its StopFailure hook. */
const claudeTurnFailureWriteWindowMs = 60_000;

const claudeTurnHookEvents = new Set([
  "SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse",
  "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Stop", "StopFailure",
  "PreCompact", "PostCompact",
]);

function hookPhase(event: HookSessionEvent): {
  section: SessionSection;
  turnState: SessionTurnState;
  subtitle: string;
} {
  const status = event.status.trim().toLowerCase();
  if (event.event === "Stop") {
    return { section: "ready", turnState: "ready", subtitle: "Ready to continue" };
  }
  if (event.event === "StopFailure") {
    // The turn ended on an API error. Nothing is waiting for an approval.
    return { section: "needs_you", turnState: "needs_you", subtitle: "Stopped with an error" };
  }
  if (isPhaseNeutralNotification(event) && status === "waiting_for_input") {
    // An idle prompt: the agent waits for the user, not for an approval.
    return { section: "ready", turnState: "ready", subtitle: "Ready to continue" };
  }
  if (event.expectsResponse || event.event === "PermissionRequest"
    || status.includes("approval") || status === "waiting_for_input") {
    return { section: "needs_you", turnState: "needs_you", subtitle: "Approval required" };
  }
  if (event.event === "SessionEnd"
    || ["ended", "exited", "closed", "inactive", "stopped", "terminated"].includes(status)) {
    return { section: "history", turnState: "unknown", subtitle: "Session ended" };
  }
  if (!isPiHeartbeat(event) && (event.isIdle === true || status === "idle")) {
    return { section: "ready", turnState: "ready", subtitle: "Ready to continue" };
  }
  return { section: "working", turnState: "working", subtitle: "Agent is working" };
}

function lifecycleStatusForHookPhase(phase: ReturnType<typeof hookPhase>): SessionLifecycleStatus {
  switch (phase.section) {
    case "needs_you": return "needs_you";
    case "ready": return "ready";
    case "working": return "working";
    case "history": return "closed";
  }
}

function hookOwner(event: HookSessionEvent): string {
  if (event.tty) return "Terminal";
  if (event.provider === "cursor") return "Cursor";
  if (event.provider === "codex") return "Codex";
  if (event.provider === "claude_code") return "Claude";
  return providerNames[event.provider];
}

function hookCanEnterChat(hook: HookSessionEvent): boolean {
  return hook.provider !== "auggie"
    && (hook.provider !== "codex" || hook.sessionFile !== undefined);
}

function hookSession(hook: HookSessionEvent): DiscoveredProviderSession {
  const phase = hookPhase(hook);
  return {
    id: hook.sessionId,
    provider: hook.provider,
    cwd: hook.cwd,
    owner: hookOwner(hook),
    section: phase.section,
    turnState: phase.turnState,
    updatedAt: hook.activityAt ?? hook.receivedAt,
    // An admitted hook's phase is direct lifecycle evidence. Keep the
    // conversation/route state unknown until a provider resolves it, but do
    // not let that missing route evidence erase the hook's status.
    lifecycleStatus: lifecycleStatusForHookPhase(phase),
    // A hook carries lifecycle facts, not a validated navigation target.
    // Discovery supplies the owner capability after resolving that target.
    canOpenOwner: false,
    canEnterChat: hookCanEnterChat(hook),
    sessionClass: hook.tty ? "terminal" : "interactive",
    // A Claude hook can describe a parked host or detached background job.
    // Current provider metadata, not the event's tty, proves pill presence.
    ...(hook.provider === "claude_code" ? { ambientEligible: false } : {}),
    chatPath: hook.sessionFile,
  };
}

function markResolutionUnavailable(
  session: DiscoveredProviderSession,
): DiscoveredProviderSession {
  return {
    ...session,
    resolutionUnavailable: true,
  };
}

function unavailableChatPage(sessionId: string, readOnlyReason: string): ChatPage {
  return {
    type: "chat_page",
    sessionId,
    items: [],
    hasMoreBefore: false,
    capabilities: {
      canSendText: false,
      canSendImages: false,
      canCancel: false,
      canApprove: false,
      canAnswer: false,
      readOnlyReason,
    },
    pendingAction: null,
  };
}

async function captureTerminalDeliveryEvidence(
  session: DiscoveredProviderSession,
  text: string,
  requestId: string,
  _images: ChatImage[] = [],
  pageReader: (
    session: DiscoveredProviderSession,
    before?: number,
    limit?: number,
  ) => Promise<ChatPage> = readChatPage,
  generation?: number,
  submittedAt?: string,
): Promise<ChatDeliveryEvidence | undefined> {
  if (!isTerminalChatRoute(session)) return undefined;
  try {
    const page = await pageReader(session, undefined, maxTerminalBaselineUserEntryIds);
    const baselineUserEntryIds: string[] = [];
    const seen = new Set<string>();
    for (const item of page.items) {
      if (item.kind !== "user" || seen.has(item.id)) continue;
      seen.add(item.id);
      baselineUserEntryIds.push(item.id);
      if (baselineUserEntryIds.length >= maxTerminalBaselineUserEntryIds) break;
    }
    return {
      baselineUserEntryIds,
      baselineComplete: page.transcriptEvidence?.complete ?? !page.hasMoreBefore,
      // NativeSessionControls replaces this provisional text with Pi's exact
      // path-bearing prompt after it allocates image files. The text-only
      // fallback remains useful for Claude and for providers that omit IDs.
      submittedText: normalizeChatText(text),
      requestId,
      ...(generation !== undefined ? { generation } : {}),
      ...(submittedAt ? { submittedAt } : {}),
      // A custom/failed reader that does not provide an authority record is
      // deliberately non-authoritative. Exact provider identity can still
      // reconcile, but content-only fallback stays disabled.
      authoritativeComplete: page.transcriptEvidence?.authoritative === true
        && page.transcriptEvidence.complete === true,
      ...(page.transcriptEvidence?.sourceTimestamp
        ? { baselineSourceTimestamp: page.transcriptEvidence.sourceTimestamp }
        : {}),
    };
  } catch {
    // Sending may still be valid when a transcript is being rewritten, but
    // cancellation must remain fail-closed until a baseline is available.
    return undefined;
  }
}

function sessionActionFingerprint(session: DiscoveredProviderSession): string {
  return JSON.stringify([
    session.id,
    session.provider,
    session.sessionClass,
    session.resolutionUnavailable === true,
    session.routeState,
    session.routeOwnership,
    session.routeUnavailableReason,
    session.releasePending === true,
    session.confirmedTerminal === true,
    conversationState(session),
    sessionTurnState(session),
    session.turnId ?? session.codexLifecycle?.turnId,
    session.cwd,
    session.chatPath,
    session.messageTransport,
    session.transcriptRevision,
    session.controlTarget,
  ]);
}

function validateChatSettings(
  session: DiscoveredProviderSession,
  settings: ChatSettingsPatch | undefined,
  currentSettings?: {
    cwd: string;
    current: ChatSettings["current"];
  },
): string | undefined {
  if (!settings) return undefined;
  if (session.provider !== "codex" || session.messageTransport !== "codex_app_server") {
    return "Model and permission controls are unavailable for this session.";
  }
  const catalog = session.chatSettingsCatalog;
  if (!catalog) return "Codex settings are unavailable. Reopen the conversation and try again.";
  const model = settings.modelId
    ? catalog.models.find(({ id }) => id === settings.modelId)
    : undefined;
  if (settings.modelId && !model) return "The selected Codex model is unavailable.";
  if (settings.reasoningEffort) {
    const effectiveModelId = settings.modelId
      ?? (currentSettings?.cwd === session.cwd ? currentSettings.current.modelId : undefined);
    const effectiveModel = model
      ?? (effectiveModelId
        ? catalog.models.find(({ id }) => id === effectiveModelId)
        : undefined);
    if (!effectiveModel) return "The current Codex model is unknown; select a model before choosing reasoning.";
    if (!effectiveModel.reasoningEfforts.some(({ value }) => value === settings.reasoningEffort)) {
      return "The selected reasoning level is unavailable for Codex.";
    }
  }
  if (settings.permissionProfile) {
    const profile = catalog.permissionProfiles.find(({ id }) => id === settings.permissionProfile);
    if (!profile?.allowed) return "The selected Codex permission profile is unavailable.";
  }
  return undefined;
}

function chatSendRequestKey(sessionId: string, generation: number, requestId: string): string {
  return JSON.stringify([sessionId, generation, requestId]);
}

function chatSendDeliveryKey(sessionId: string, generation: number, deliveryId: string): string {
  return JSON.stringify([sessionId, generation, deliveryId]);
}

function chatSendPairKey(
  sessionId: string,
  generation: number,
  requestId: string,
  deliveryId: string,
): string {
  return JSON.stringify([sessionId, generation, requestId, deliveryId]);
}

function codexRouteRecoveryMessage(
  reason: SessionRouteRecoveryResult["reason"],
): string {
  switch (reason) {
    case "release_pending":
      return "The Codex route is still closing. Retry after it settles.";
    case "identity_mismatch":
      return "Codex reported a different turn identity for the lost turn. Continue in Codex, then retry.";
    case "identity_unavailable":
    default:
      return "Codex could not confirm the lost turn's exact identity. Continue in Codex, then retry.";
  }
}

function isTerminalChatRoute(session: DiscoveredProviderSession): boolean {
  return session.messageTransport === "terminal"
    && session.controlTarget?.kind === "terminal"
    && (session.provider === "claude_code" || session.provider === "pi");
}

function pendingChatAction(hook: HookSessionEvent | undefined): ChatPage["pendingAction"] {
  if (!hook?.expectsResponse || !hook.toolUseId || !hook.tool) return null;
  if (hook.tool === "AskUserQuestion") {
    const raw = Array.isArray(hook.toolInput?.questions) ? hook.toolInput.questions : [];
    const questions = raw.flatMap((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const question = value as Record<string, unknown>;
      const prompt = typeof question.question === "string" ? question.question.trim() : "";
      if (!prompt) return [];
      const options = Array.isArray(question.options) ? question.options : [];
      const choices = options.flatMap((option) => {
        if (typeof option === "string") return [option];
        if (typeof option !== "object" || option === null || Array.isArray(option)) return [];
        const label = (option as Record<string, unknown>).label;
        return typeof label === "string" && label.trim() ? [label.trim()] : [];
      });
      return [{
        id: prompt,
        question: prompt,
        choices,
        multiple: question.multiSelect === true,
      }];
    });
    return questions.length ? { type: "question", toolUseId: hook.toolUseId, questions } : null;
  }
  return {
    type: "approval",
    toolUseId: hook.toolUseId,
    toolName: hook.tool,
    input: hook.toolInput ?? {},
    canPersist: hook.permissionSuggestions !== undefined,
  };
}

function sessionAttentionKind(
  action: NonNullable<ChatPage["pendingAction"]>["type"],
): SessionAttention["kind"] {
  return action === "question" ? "question" : "permission";
}

function hookResponse(
  message: Extract<ClientMessage, { type: "respond_chat" }>,
  hook: HookSessionEvent,
): HookResponse {
  if (message.decision === "deny") {
    return { decision: "deny", ...(message.reason ? { reason: message.reason } : {}) };
  }
  if (message.decision === "answer") {
    return {
      decision: "allow",
      updated_input: {
        ...(hook.toolInput ?? {}),
        answers: Object.fromEntries(Object.entries(message.answers ?? {}).map(([question, answer]) => [
          question,
          Array.isArray(answer) ? answer.join(", ") : answer,
        ])),
      },
    };
  }
  return {
    decision: "allow",
    ...(message.reason ? { reason: message.reason } : {}),
    ...(message.decision === "allow_always" && hook.permissionSuggestions
      ? { updated_permissions: hook.permissionSuggestions } : {}),
  };
}

function responseIdentity(
  message: Extract<ClientMessage, { type: "respond_chat" }>,
): string {
  return JSON.stringify({
    decision: message.decision,
    reason: message.reason ?? "",
    answers: Object.entries(message.answers ?? {})
      .sort(([left], [right]) => left.localeCompare(right)),
  });
}

/**
 * Project the verified navigation host into the public destination label.
 * Provider discovery can retain a generic or stale owner while it resolves a
 * stronger route target. The target is the authority for terminal hosts; an
 * application or URL target keeps the provider/editor owner because it does
 * not identify a terminal destination.
 */
function ownerForPublicDestination(session: DiscoveredProviderSession): string {
  // A retained target is only a public destination when the provider has
  // confirmed that the owner action is currently available.  Keep the
  // provider's existing metadata when discovery leaves a stale target behind
  // so the UI cannot advertise a terminal that the action cannot open.
  if (!session.canOpenOwner) return session.owner;
  switch (session.controlTarget?.kind) {
    case "terminal":
      return session.controlTarget.target.application;
    case "claude_background":
      return session.controlTarget.target.application;
    case "herdr_surface":
      return "Herdr";
    case "cmux_surface":
      return "cmux";
    default:
      return session.owner;
  }
}

/**
 * A failed or non-authoritative provider read can retain the row for
 * continuity, but it cannot retain the prior open/closed proof. Preserve
 * identity, turn, attention, and route fields while making presence explicit
 * and neutral until a later authoritative observation replaces it.
 */
function presenceUnavailable(
  session: DiscoveredProviderSession,
  observedAt: string,
): DiscoveredProviderSession {
  // Cursor and Zed expose successful source-history rows through the legacy
  // adapter shape. Once that same inventory read fails, keep the row on the
  // unavailable path instead of allowing the compatibility Saved projection
  // to treat the stale record as a successful catalog observation.
  if (!session.presence && !isKnownLegacyHistorySession(session)) return session;
  return {
    ...session,
    presence: {
      state: "unknown",
      evidence: "unavailable",
      observedAt,
    },
  };
}

function normalize(discovered: DiscoveredProviderSession[]): SessionSummary[] {
  const byID = new Map<string, DiscoveredProviderSession>();
  for (const discoveredSession of deduplicateSessions(discovered)) {
    const session = projectLegacySourceEvidence(discoveredSession);
    // Preserve the historical cross-provider authority rule for ordinary
    // IDs, while verified canonical identities deduplicate within a provider.
    const identity = session.historyIdentity?.verified === true
      ? sessionIdentityKey(session) : session.id;
    const existing = byID.get(identity);
    if (!existing || (session.authority ?? 1) > (existing.authority ?? 1)) {
      byID.set(identity, session);
    }
  }

  // A provider may publish one verified interactive projection and one
  // ordinary inventory projection for the same public ID.  Their identity
  // keys are intentionally different so verified canonical aliases stay
  // provider-scoped, but the renderer must still expose one row.  Collapse
  // only mixed verified/unverified exact-ID collisions; two verified rows
  // remain provider/canonical scoped, while ordinary collisions retain the
  // historical authority selection above.
  const publicIDKeys = new Map<string, string[]>();
  for (const [identity, session] of byID) {
    const keys = publicIDKeys.get(session.id) ?? [];
    keys.push(identity);
    publicIDKeys.set(session.id, keys);
  }
  for (const keys of publicIDKeys.values()) {
    const hasVerified = keys.some((key) => byID.get(key)?.historyIdentity?.verified === true);
    const hasOrdinary = keys.some((key) => byID.get(key)?.historyIdentity?.verified !== true);
    if (!hasVerified || !hasOrdinary) continue;
    const winner = keys.reduce((current, candidate) => {
      const currentSession = byID.get(current)!;
      const candidateSession = byID.get(candidate)!;
      return (candidateSession.authority ?? 1) > (currentSession.authority ?? 1)
        ? candidate : current;
    });
    for (const key of keys) {
      if (key !== winner) byID.delete(key);
    }
  }

  return [...byID.values()]
    .map((session): SessionSummary => ({
      id: session.id,
      title: sessionDisplayTitle(session.title) || `${providerNames[session.provider]} session`,
      subtitle: [
        ...(session.managedBy ? [`Managed by ${session.managedBy}`] : []),
        session.subtitle?.trim(),
      ].filter(Boolean).join(" · "),
      source: providerNames[session.provider],
      ...(session.sourceProfile ? { sourceProfile: session.sourceProfile } : {}),
      project: session.project?.trim() || path.basename(session.cwd) || session.cwd,
      owner: ownerForPublicDestination(session),
      cwd: session.cwd,
      section: session.section,
      updatedAt: session.updatedAt,
      canOpenOwner: session.canOpenOwner,
      canEnterChat: session.canEnterChat,
      lifecycleStatus: lifecycleStatusFor(session),
      ...(session.presence ? { presence: session.presence } : {}),
      ...(session.attention ? { attention: session.attention } : {}),
      ...(session.canRemoveHistory !== undefined ? { canRemoveHistory: session.canRemoveHistory } : {}),
      ...(session.sessionClass ? { sessionClass: session.sessionClass } : {}),
      ...(session.ambientEligible !== undefined ? { ambientEligible: session.ambientEligible } : {}),
      ...(session.retainedShortcut ? { retainedShortcut: true } : {}),
      ...(session.controlTarget?.kind === "cursor_claude_tab" && session.controlTarget.restored && session.controlTarget.tab
        && session.canOpenOwner ? { restoredCursorTab: true as const } : {}),
      ...(session.claudePresence ? { claudePresence: session.claudePresence } : {}),
      ...(session.managedBy ? { managedBy: session.managedBy } : {}),
      ...(session.codexAttachedParentId ? { codexAttachedParentId: session.codexAttachedParentId } : {}),
      ...(session.attentionTier ? { attentionTier: session.attentionTier } : {}),
      ...(session.completionUnseen ? { completionUnseen: true } : {}),
      ...(session.failureAlert !== undefined ? { failureAlert: session.failureAlert } : {}),
      ...(session.runningAgents ? { runningAgents: session.runningAgents } : {}),
      ...(session.resumeState ? { resumeState: session.resumeState } : {}),
      ...(session.resumeReason ? { resumeReason: session.resumeReason } : {}),
      ...(session.repairKind ? { repairKind: session.repairKind } : {}),
      ...(session.repairFields ? { repairFields: session.repairFields } : {}),
      ...(session.conversationState || session.turnState
        ? { sessionState: resolveSessionState(session) } : {}),
      ...(session.stateRevision !== undefined ? { stateRevision: session.stateRevision } : {}),
    }))
    .sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
}

/**
 * Cursor's transcript list and Zed's sidebar database are successful source
 * history observations, not live-presence checks. These adapters intentionally
 * retain the legacy shape, so classify their known provenance once at the
 * shared normalization boundary. A provider failure is marked unavailable by
 * presenceUnavailable before this compatibility projection runs.
 */
function isKnownLegacyHistorySession(
  session: Pick<DiscoveredProviderSession, "provider" | "owner" | "section" | "controlTarget">,
): boolean {
  return session.section === "history"
    && (session.provider === "cursor"
      || (session.owner === "Zed" && session.controlTarget?.kind === "application"));
}

function savedSourceHistorySession(
  session: DiscoveredProviderSession,
): DiscoveredProviderSession {
  if (session.presence || !isKnownLegacyHistorySession(session)) return session;
  return {
    ...session,
    conversationState: session.conversationState ?? "unknown",
    turnState: session.turnState ?? "unknown",
    presence: {
      state: "unknown",
      evidence: "catalog",
      observedAt: session.updatedAt,
    },
  };
}

function projectLegacySourceEvidence(
  session: DiscoveredProviderSession,
): DiscoveredProviderSession {
  return savedSourceHistorySession(session);
}

/**
 * Resolve display lifecycle at the daemon boundary from explicit evidence.
 * Section and attention remain placement policy, so they are only the final
 * compatibility fallback for older provider projections without state facts.
 */
function lifecycleStatusFor(session: DiscoveredProviderSession): SessionLifecycleStatus {
  // Explicit presence owns the public liveness projection. A retained
  // lifecycle label may still describe the last known turn, but it cannot
  // make a confirmed closed or unavailable conversation look live.
  if (session.presence) {
    return sessionLifecyclePresentation({
      section: session.section,
      ...(session.conversationState || session.turnState
        ? { sessionState: resolveSessionState(session) } : {}),
      presence: session.presence,
      ...(session.attention ? { attention: session.attention } : {}),
    }).status;
  }
  if (session.lifecycleStatus
    && !(session.lifecycleStatus === "needs_you" && session.attention?.evidence === "last_known")) {
    return session.lifecycleStatus;
  }
  return sessionLifecyclePresentation({
    section: session.section,
    ...(session.conversationState || session.turnState
      ? { sessionState: resolveSessionState(session) } : {}),
    ...(session.presence ? { presence: session.presence } : {}),
    ...(session.attention ? { attention: session.attention } : {}),
  }).status;
}

function sessionIdentityKey(session: DiscoveredProviderSession): string {
  if (session.historyIdentity?.verified !== true) return `${session.provider}\u0000${session.id}`;
  const canonicalId = session.historyIdentity.canonicalId ?? session.id;
  return `${session.provider}\u0000${canonicalId}`;
}

function authoritativeIdentityKey(session: DiscoveredProviderSession): string {
  return authoritativeIdentityKeys(session)[0]!;
}

function authoritativeIdentityKeys(session: DiscoveredProviderSession): string[] {
  if (session.historyIdentity?.verified !== true) return [session.id];
  return sessionIdentityKeys(session);
}

function deduplicateSessions(
  sessions: readonly DiscoveredProviderSession[],
): DiscoveredProviderSession[] {
  const byIdentity: Array<[string, DiscoveredProviderSession]> = [];
  const unverified: DiscoveredProviderSession[] = [];
  for (const session of sessions) {
    if (session.historyIdentity?.verified !== true) {
      // Ordinary IDs retain the existing cross-provider authority merge in
      // normalize/control maps; dropping one here would erase a readable
      // Chat record before that merge can apply its owner route.
      unverified.push(session);
      continue;
    }
    const identities = sessionIdentityKeys(session);
    const existingIndex = byIdentity.findIndex(([, existing]) =>
      identities.some((identity) => sessionIdentityKeys(existing).includes(identity)));
    if (existingIndex < 0) {
      byIdentity.push([sessionIdentityKey(session), session]);
    } else if ((session.authority ?? 1) > (byIdentity[existingIndex]![1].authority ?? 1)) {
      byIdentity[existingIndex] = [byIdentity[existingIndex]![0], session];
    }
  }
  return [...unverified, ...byIdentity.map(([, session]) => session)];
}

function sessionIdentityValues(session: DiscoveredProviderSession): string[] {
  const identity = session.historyIdentity;
  if (identity?.verified !== true) return [];
  return [identity.canonicalId ?? session.id, ...(identity.aliases ?? [])];
}

function sessionIdentityKeys(session: DiscoveredProviderSession): string[] {
  return sessionIdentityValues(session).map((identity) => `${session.provider}\u0000${identity}`);
}

function sameProviderIdentity(
  left: DiscoveredProviderSession,
  right: DiscoveredProviderSession,
): boolean {
  if (left.provider !== right.provider) return false;
  const leftIDs = new Set([
    left.id,
    ...(left.historyIdentity?.canonicalId ? [left.historyIdentity.canonicalId] : []),
    ...(left.historyIdentity?.aliases ?? []),
  ]);
  const rightIDs = [
    right.id,
    ...(right.historyIdentity?.canonicalId ? [right.historyIdentity.canonicalId] : []),
    ...(right.historyIdentity?.aliases ?? []),
  ];
  return rightIDs.some((id) => leftIDs.has(id));
}

function retainedHistoryObservation(
  session: DiscoveredProviderSession,
  observedAt: string,
): RetainedHistoryObservation | undefined {
  if ((session.provider !== "claude_code" && session.provider !== "codex" && session.provider !== "paseo")
    || session.conversationState !== "open") return undefined;
  const history = session.historyIdentity;
  const targetHost = history?.host ?? retainedHistoryHost(session);
  const isCodexObserved = session.provider === "codex"
    && history?.verified === true
    && history.current !== false;
  const isClaudeObserved = session.provider === "claude_code"
    && targetHost !== undefined
    && (session.controlTarget?.kind === "terminal"
      || session.controlTarget?.kind === "herdr_surface"
      || session.controlTarget?.kind === "cmux_surface");
  const isClaudeDesktopObserved = session.provider === "claude_code" && history?.verified === true
    && history.desktop !== undefined && session.owner === "Claude" && session.controlTarget?.kind === "url"
    && session.controlTarget.url === `claude://claude.ai/epitaxy/${history.desktop.localSessionId}`;
  const isPaseoObserved = session.provider === "paseo"
    && session.presence?.state === "open"
    && session.controlTarget?.kind === "url";
  if (!isClaudeObserved && !isClaudeDesktopObserved && !isCodexObserved && !isPaseoObserved) return undefined;
  const title = sessionDisplayTitle(session.title) || `${providerNames[session.provider]} session`;
  const project = session.project?.trim() || path.basename(session.cwd) || session.cwd;
  const ambientEligible = session.ambientEligible === false
    ? false
    : (isClaudeObserved && history?.verified === true) || isCodexObserved || isPaseoObserved
    ? true : undefined;
  return {
    id: session.id,
    provider: session.provider,
    ...(history?.canonicalId ? { canonicalId: history.canonicalId } : {}),
    ...(history?.aliases?.length ? { aliases: history.aliases } : {}),
    ...(session.nativeSessionAlias?.provider === "claude_code"
      ? { nativeSessionAlias: session.nativeSessionAlias.id } : {}),
    title,
    subtitle: session.subtitle ?? "",
    ...(session.sourceProfile ? { sourceProfile: session.sourceProfile } : {}),
    project,
    owner: session.owner,
    ...(targetHost ? { host: targetHost } : {}),
    ...(isClaudeDesktopObserved ? { desktop: history!.desktop } : {}),
    cwd: session.cwd,
    ...(history?.configHome ? { configHome: history.configHome } : {}),
    ...(session.chatPath ? { transcriptPath: session.chatPath } : {}),
    ...(history?.resume ? { resume: history.resume } : {}),
    ...(history?.resumeUnavailableReason
      ? { resumeUnavailableReason: history.resumeUnavailableReason } : {}),
    ...(session.completionAt || session.turnId
      ? { completionIdentity: retainedCompletionIdentity(session) } : {}),
    ...(session.completionUnseen !== undefined ? { completionUnseen: session.completionUnseen } : {}),
    ...(ambientEligible !== undefined ? { ambientEligible } : {}),
    updatedAt: session.updatedAt,
    observedAt,
    current: history?.current !== false,
  };
}

function retainedHistorySession(
  record: import("./retained-history.js").RetainedHistoryRecord,
  unknownLiveness = false,
  resumeAttempt?: ResumeAttempt,
): DiscoveredProviderSession {
  const resumeUnavailableReason = currentResumeUnavailableReason(record);
  const resumable = (record.provider === "claude_code" || record.provider === "codex")
    && Boolean(record.closedAt)
    && Boolean(record.resume)
    && !resumeUnavailableReason;
  // The renderer owns the short-lived Reopening label. A journal row loaded
  // by a fresh repository has no live coordinator owner, so every unresolved
  // persisted claim is surfaced as uncertain and reconciled before retry.
  const admittedResumeState = resumeAttempt?.state === "claimed"
    || resumeAttempt?.state === "dispatched" || resumeAttempt?.state === "unknown"
    ? "uncertain" as const : undefined;
  const resumeReason = resumable ? undefined : resumeReasonText(resumeUnavailableReason, record.provider, record.host);
  const repairFields = historyRepairFields(record, resumeUnavailableReason);
  const repairKind = resumeUnavailableReason === "missing_working_directory"
    ? "working_directory" as const
    : repairFields ? "provider" as const : undefined;
  return {
    id: record.id,
    provider: record.provider,
    title: record.title,
    subtitle: unknownLiveness
      ? "Terminal state unavailable"
      : record.closedAt ? "Closed terminal conversation" : "Historical provider record",
    project: record.project,
    cwd: record.cwd,
    owner: record.owner,
    sourceProfile: record.sourceProfile,
    section: "history",
    sessionClass: record.provider === "paseo" ? "interactive" : "terminal",
    ambientEligible: false,
    lifecycleStatus: record.closedAt ? "closed" : unknownLiveness ? "unavailable" : "historical",
    ...(record.closedAt ? {
      presence: {
        state: "closed" as const,
        evidence: "authoritative_inventory" as const,
        observedAt: record.closedAt,
      },
    } : unknownLiveness ? {
      presence: {
        state: "unknown" as const,
        evidence: "unavailable" as const,
        observedAt: record.observedAt,
      },
    } : {}),
    conversationState: "open",
    turnState: "unknown",
    updatedAt: record.updatedAt,
    canOpenOwner: false,
    // A retained path is only a hint. Do not advertise a readable transcript
    // until the file still exists as a regular file after restart.
    canEnterChat: Boolean(record.transcriptPath && isReadableTranscript(record.transcriptPath)),
    canRemoveHistory: Boolean(record.closedAt),
    resumeState: admittedResumeState ?? (resumable ? "eligible" as const : "unavailable" as const),
    ...(repairKind ? { repairKind } : {}),
    ...(repairFields ? { repairFields } : {}),
    ...(resumeReason ? { resumeReason } : {}),
    ...(record.transcriptPath ? { chatPath: record.transcriptPath } : {}),
    ...(record.completionIdentity ? { retainedCompletionIdentity: record.completionIdentity } : {}),
    ...(record.completionUnseen !== undefined ? { completionUnseen: record.completionUnseen } : {}),
    ...(record.nativeSessionAlias ? {
      nativeSessionAlias: { provider: "claude_code" as const, id: record.nativeSessionAlias },
    } : {}),
    ...(record.provider === "codex" ? { messageTransport: "terminal" as const } : {}),
    ...((record.provider === "codex" || record.provider === "claude_code" || record.provider === "paseo") ? {
      historyIdentity: {
        verified: true,
        current: false,
        canonicalId: record.canonicalId,
        ...(record.aliases?.length ? { aliases: record.aliases } : {}),
        ...(record.host ? { host: record.host } : {}),
        ...(record.configHome ? { configHome: record.configHome } : {}),
        ...(record.resume ? { resume: record.resume } : {}),
        ...(resumeUnavailableReason
          ? { resumeUnavailableReason } : {}),
      },
    } : {}),
    retainedHistory: true,
  };
}

function retainedHistoryHost(session: DiscoveredProviderSession): RetainedHistoryHost | undefined {
  switch (session.controlTarget?.kind) {
    case "terminal": return session.controlTarget.target.application;
    case "cmux_surface": return "cmux";
    case "herdr_surface": return "Herdr";
    default: return undefined;
  }
}
