import { z } from "zod";
import { TRANSCRIPT_STALE_CEILING_MS } from "./transcript-phase.js";

export const PROTOCOL_VERSION = 1 as const;

// Native helper wire limits are shared with AgentVisorCore's
// NativeHelperWireLimits. Terminal input is measured in UTF-8 bytes (the
// helper ultimately writes bytes to a PTY), while the frame limit is the
// length-prefixed JSON payload, excluding its four-byte length prefix.
// ponytail: changing either bound requires updating the Swift constants and
// the preflight serializer before changing any helper transport allocation.
export const NATIVE_HELPER_MAX_TEXT_BYTES = 65_536;
export const NATIVE_HELPER_MAX_FRAME_BYTES = 1_048_576;

export const sessionSectionSchema = z.enum([
  "needs_you",
  "ready",
  "working",
  "history",
]);

/** Shared lifecycle meaning consumed by the menu and Sessions surfaces. */
export const sessionLifecycleStatusSchema = z.enum([
  "needs_you",
  "ready",
  "working",
  "saved",
  "closed",
  "unavailable",
  "historical",
]);

/** Semantic color family for a lifecycle status, independent of placement. */
export const sessionLifecycleToneSchema = z.enum([
  "attention",
  "ready",
  "working",
  "neutral",
]);

export const sessionAttentionTierSchema = z.enum([
  "needs_you",
  "ready",
  "working",
  "acknowledged_ready",
  "history",
]);

/** Provider-owned conversation lifetime. List age is deliberately absent. */
export const sessionConversationStateSchema = z.enum([
  "open",
  "archived",
  "unknown",
]);

/** Activity of the current or most recently observed provider turn. */
export const sessionTurnStateSchema = z.enum([
  "working",
  "needs_you",
  "ready",
  "unknown",
]);

/** Route-level availability is independent from conversation lifetime. */
export const sessionRouteStateSchema = z.enum([
  "available",
  "waiting",
  "unavailable",
]);

/**
 * Evidence-backed conversation presence, independent from provider record
 * lifetime, turn state, attention, and route capability.
 */
export const sessionPresenceStateSchema = z.enum([
  "open",
  "closed",
  "unknown",
]);

/** Authority of the observation that produced a presence state. */
export const sessionPresenceEvidenceSchema = z.enum([
  "frontend",
  "runtime",
  "catalog",
  "authoritative_inventory",
  "authoritative_absence",
  "unavailable",
]);

export const sessionPresenceSchema = z.object({
  state: sessionPresenceStateSchema,
  evidence: sessionPresenceEvidenceSchema,
  observedAt: z.iso.datetime(),
}).strict();

/** Independent unanswered input evidence; it does not change presence. */
export const sessionAttentionSchema = z.object({
  kind: z.enum(["question", "permission"]),
  evidence: z.enum(["current", "last_known"]),
  observedAt: z.iso.datetime(),
}).strict();

/**
 * Route availability says whether a send may be attempted. It does not by
 * itself prove that Agent Visor owns the provider's exclusive writer.
 */
export const sessionRouteOwnershipSchema = z.enum([
  "owned",
  "unverified",
  "external",
]);

/** Stable machine-readable reason for a route that cannot accept text. */
export const sessionUnavailableReasonSchema = z.enum([
  "automation",
  "archived",
  "conversation_unavailable",
  "native_helper_unavailable",
  "owner_only",
  "provider_unavailable",
  "turn_in_progress",
  "turn_not_active",
  "unsupported",
  "unknown",
]);

export const sessionStateSchema = z.object({
  conversation: sessionConversationStateSchema,
  turn: sessionTurnStateSchema,
  route: sessionRouteStateSchema,
  routeOwnership: sessionRouteOwnershipSchema.optional(),
  unavailableReason: sessionUnavailableReasonSchema.optional(),
}).strict();

// A provider's interaction class is separate from its current lifecycle
// phase. It lets ambient surfaces exclude machine-owned work without
// changing the transcript's actual status for the Sessions browser.
export const sessionClassSchema = z.enum([
  "interactive",
  "terminal",
  "automation",
]);

/** Explicit closed-conversation resume capability; never inferred from age. */
export const sessionResumeStateSchema = z.enum([
  "eligible",
  "reopening",
  "uncertain",
  "unavailable",
]);

const historyRepairAbsolutePathSchema = z.string()
  .startsWith("/")
  .max(4_096)
  .regex(/^[^\0]+$/);
const historyRepairProfileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

/** Explicit, provider-owned repair references; values are never credentials or commands. */
const historyRepairProviderSelectionSchema = z.object({
  kind: z.literal("provider"),
  executableRef: historyRepairAbsolutePathSchema.optional(),
  configRootRef: historyRepairAbsolutePathSchema.optional(),
  settingsFileRef: historyRepairAbsolutePathSchema.optional(),
  /** Bounded name for providers whose profile is selected from its config home. */
  profileRef: historyRepairProfileNameSchema.optional(),
  /** Exact selected profile file; adapters derive and validate its provider name. */
  profileFileRef: historyRepairAbsolutePathSchema.optional(),
  profileState: z.enum(["present", "verified_absent"]).optional(),
}).strict().refine((selection) => Object.keys(selection).some((key) => key !== "kind"), {
  message: "A provider repair must select at least one reference.",
});

/** A user-selected existing project root; the provider must validate its identity. */
const historyRepairWorkingDirectorySelectionSchema = z.object({
  kind: z.literal("working_directory"),
  cwd: historyRepairAbsolutePathSchema,
}).strict();

export const historyRepairSelectionSchema = z.union([
  historyRepairProviderSelectionSchema,
  historyRepairWorkingDirectorySelectionSchema,
]);

export const sessionSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string(),
  source: z.string().min(1),
  /** Display name of a provider-confirmed source profile, separate from session status. */
  sourceProfile: z.string().min(1).max(128).optional(),
  project: z.string().min(1),
  owner: z.string().min(1),
  cwd: z.string().min(1),
  section: sessionSectionSchema,
  /** Explicit provider evidence resolved before section/normalization. */
  lifecycleStatus: sessionLifecycleStatusSchema.optional(),
  /** Verified runtime/frontend presence, separate from provider record lifetime. */
  presence: sessionPresenceSchema.optional(),
  /** Current or last-known unanswered input, independent from presence and turn. */
  attention: sessionAttentionSchema.optional(),
  sessionClass: sessionClassSchema.optional(),
  /** Provider-confirmed ambient presence; false keeps resumable rows searchable only. */
  ambientEligible: z.boolean().optional(),
  /** Previously verified original-app shortcut; never proof of live presence. */
  retainedShortcut: z.boolean().optional(),
  /** An exact Claude extension tab in Cursor's current restore layout, without a worker. */
  restoredCursorTab: z.literal(true).optional(),
  /** Claude terminal presence, independent of worker activity and resumability. */
  claudePresence: z.enum([
    "interactive", "conversation", "overview", "not_displayed", "unrecognized_title",
    "ambiguous_title", "inventory_unavailable", "reader_unavailable", "read_failed", "process_changed",
  ]).optional(),
  /** Recorded managing client; independent of the provider used for navigation. */
  managedBy: z.literal("Agent Room").optional(),
  codexAttachedParentId: z.string().optional(),
  attentionTier: sessionAttentionTierSchema.optional(),
  completionUnseen: z.boolean().optional(),
  /** True for a newly observed Claude failure; false keeps old failures searchable without an ambient pill. */
  failureAlert: z.boolean().optional(),
  /** Subagents the live provider process is still running; the latest one's description. */
  runningAgents: z.object({
    count: z.number().int().min(1).max(99),
    description: z.string().min(1).max(256).optional(),
  }).strict().optional(),
  /** State used for actions; section remains a list/attention presentation. */
  sessionState: sessionStateSchema.optional(),
  /** Changes when provider state or action availability changes. */
  stateRevision: z.number().int().nonnegative().optional(),
  updatedAt: z.iso.datetime(),
  canOpenOwner: z.boolean(),
  canEnterChat: z.boolean(),
  /** True only for a closed retained row removable from Agent Visor History. */
  canRemoveHistory: z.boolean().optional(),
  /** Resume is a separate action from opening the read-only transcript. */
  resumeState: sessionResumeStateSchema.optional(),
  resumeReason: z.string().min(1).max(256).optional(),
  /** Explicit user-driven repair is available for provider references or a working directory. */
  repairKind: z.enum(["provider", "working_directory"]).optional(),
  repairFields: z.array(z.enum(["executable", "configRoot", "profile", "settingsFile"]))
    .max(4).optional(),
});

export const sessionSnapshotSchema = z.object({
  type: z.literal("session_snapshot"),
  revision: z.number().int().nonnegative(),
  sessions: z.array(sessionSummarySchema),
});

/** A bounded page of identity-only retained records from Sessions History. */
export const sessionHistoryPageSchema = z.object({
  type: z.literal("session_history_page"),
  sessions: z.array(sessionSummarySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).max(64).optional(),
  /** Durable History may remain searchable while its backing store is unavailable. */
  historyWarning: z.string().min(1).max(256).optional(),
}).strict();

export const CHAT_IMAGE_MAX_BYTES = 10_000_000;
// ponytail: if the image transport limit changes, update this policy and the
// renderer's visible validation copy together; do not expose arbitrary files.
export const CHAT_IMAGE_MAX_BASE64_CHARS = 4 * Math.ceil(CHAT_IMAGE_MAX_BYTES / 3);
// ponytail: if the decoded image cap changes, keep this derived bound coupled
// to it so callers reject oversized base64 before decoding.
export const CHAT_IMAGE_SUPPORTED_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/tiff",
  "image/heic",
] as const;

export const chatImageSchema = z.object({
  name: z.string().min(1).max(512),
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp", "image/tiff", "image/heic"]),
  data: z.string().max(CHAT_IMAGE_MAX_BASE64_CHARS).optional(),
  byteLength: z.number().finite().int().nonnegative().max(CHAT_IMAGE_MAX_BYTES).optional(),
}).strict();

export function chatImageBytesMatchMime(mimeType: string, bytes: Uint8Array): boolean {
  const at = (offset: number) => bytes[offset];
  const ascii = (offset: number, value: string) => value.split("").every((character, index) => (
    at(offset + index) === character.charCodeAt(0)
  ));
  if (mimeType === "image/png") {
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => at(index) === value);
  }
  if (mimeType === "image/jpeg") return bytes.length >= 3 && at(0) === 255 && at(1) === 216 && at(2) === 255;
  if (mimeType === "image/gif") return bytes.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"));
  if (mimeType === "image/webp") return bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP");
  if (mimeType === "image/tiff") {
    return bytes.length >= 4
      && ((at(0) === 73 && at(1) === 73 && at(2) === 42 && at(3) === 0)
        || (at(0) === 77 && at(1) === 77 && at(2) === 0 && at(3) === 42));
  }
  if (mimeType === "image/heic") {
    return bytes.length >= 12 && ascii(4, "ftyp")
      && ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].some((brand) => ascii(8, brand));
  }
  return false;
}

export type ChatImageMimeType = (typeof CHAT_IMAGE_SUPPORTED_MIME_TYPES)[number];

/** Decode one canonical, bounded image payload before any consumer stores it. */
export function chatImageBase64Bytes(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string"
    || !value
    || value.length > CHAT_IMAGE_MAX_BASE64_CHARS
    || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return undefined;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const decodedLength = value.length / 4 * 3 - padding;
  if (decodedLength <= 0 || decodedLength > CHAT_IMAGE_MAX_BYTES) return undefined;
  try {
    const binary = globalThis.atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
}

export function chatImageMimeForBytes(bytes: Uint8Array): ChatImageMimeType | undefined {
  return CHAT_IMAGE_SUPPORTED_MIME_TYPES.find((mimeType) => chatImageBytesMatchMime(mimeType, bytes));
}

export const CHAT_IMAGE_ATTACHMENTS_PER_MESSAGE = 10;
// ponytail: if the provider transport changes its attachment count, update
// this shared schema and the renderer validation policy together.
export const CHAT_IMAGE_MAX_TOTAL_BYTES = CHAT_IMAGE_MAX_BYTES * CHAT_IMAGE_ATTACHMENTS_PER_MESSAGE;
export const CHAT_IMAGE_MAX_TOTAL_BASE64_CHARS = CHAT_IMAGE_MAX_BASE64_CHARS * CHAT_IMAGE_ATTACHMENTS_PER_MESSAGE;
export const CHAT_SEND_MAX_TEXT_UTF16_UNITS = 1_000_000;
export const CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT = 6;
// ponytail: if the send text ceiling changes, re-check JSON escaping and UTF-8
// expansion before changing this derived wire budget.
export const CHAT_SEND_MAX_TEXT_WIRE_BYTES = CHAT_SEND_MAX_TEXT_UTF16_UNITS
  * CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT + 2;
const CHAT_SEND_MAX_ID_UTF16_UNITS = 128;
const CHAT_SEND_MAX_SESSION_ID_UTF16_UNITS = 512;
const CHAT_IMAGE_NAME_MAX_UTF16_UNITS = 512;
// This fixed allowance covers send JSON keys, punctuation, image MIME values,
// byteLength numbers, and their quotes. The variable strings are derived below.
const CHAT_SEND_FIXED_ENVELOPE_BYTES = 2_048;
// ponytail: if send envelope fields grow, replace this allowance with a new
// field-by-field bound before increasing the WebSocket parser limit.
export const CHAT_SEND_MAX_ENVELOPE_BYTES = CHAT_SEND_FIXED_ENVELOPE_BYTES
  + CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT * (
    CHAT_SEND_MAX_ID_UTF16_UNITS
    + CHAT_SEND_MAX_SESSION_ID_UTF16_UNITS
    + CHAT_IMAGE_ATTACHMENTS_PER_MESSAGE * CHAT_IMAGE_NAME_MAX_UTF16_UNITS
  );
// ponytail: if aggregate attachment volume or text reaches this derived bound,
// add a streamed/paged request protocol before raising the parser limit.
export const CHAT_SEND_MAX_WIRE_BYTES = CHAT_IMAGE_MAX_TOTAL_BASE64_CHARS
  + CHAT_SEND_MAX_TEXT_WIRE_BYTES
  + CHAT_SEND_MAX_ENVELOPE_BYTES;

export const CHAT_RESPONSE_MAX_ANSWER_KEYS = 100;
// Keep answer identifiers aligned with the question-id ceiling in the
// provider-neutral pending-action contract.
export const CHAT_RESPONSE_MAX_ANSWER_KEY_CHARS = 16_384;
export const CHAT_RESPONSE_MAX_ANSWER_SCALAR_CHARS = 16_384;
export const CHAT_RESPONSE_MAX_ANSWER_ARRAY_ITEMS = 100;
export const CHAT_RESPONSE_MAX_ANSWER_ITEM_CHARS = 4_096;
// ponytail: if answer payloads need more retained text, add a paged response
// protocol before increasing these parser and renderer memory bounds.
export const CHAT_RESPONSE_MAX_ANSWER_CHARS = 1_000_000;
// This is a worst-case JSON/UTF-8 retention bound: every UTF-16 unit can be
// represented by a six-byte escaped sequence (for example, a NUL).
export const CHAT_RESPONSE_MAX_ANSWER_BYTES = CHAT_RESPONSE_MAX_ANSWER_CHARS
  * CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT;
// JSON punctuation and quotes are retained in addition to the escaped answer
// characters. This is derived from the maximum key and array-item counts.
const CHAT_RESPONSE_MAX_ANSWER_JSON_OVERHEAD_BYTES = 2
  + CHAT_RESPONSE_MAX_ANSWER_KEYS * (8 + CHAT_RESPONSE_MAX_ANSWER_ARRAY_ITEMS * 3);
const CHAT_RESPONSE_MAX_ID_UTF16_UNITS = 128;
const CHAT_RESPONSE_MAX_SESSION_ID_UTF16_UNITS = 512;
const CHAT_RESPONSE_MAX_TOOL_USE_ID_UTF16_UNITS = 512;
const CHAT_RESPONSE_MAX_REASON_UTF16_UNITS = 16_384;
const CHAT_RESPONSE_FIXED_ENVELOPE_BYTES = 2_048;
// ponytail: if response envelope fields grow, derive their bound here before
// increasing the global WebSocket parser limit.
export const CHAT_RESPONSE_MAX_ENVELOPE_BYTES = CHAT_RESPONSE_FIXED_ENVELOPE_BYTES
  + CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT * (
    CHAT_RESPONSE_MAX_ID_UTF16_UNITS
    + CHAT_RESPONSE_MAX_SESSION_ID_UTF16_UNITS
    + CHAT_RESPONSE_MAX_TOOL_USE_ID_UTF16_UNITS
    + CHAT_RESPONSE_MAX_REASON_UTF16_UNITS
  );
// Keep the parser bound large enough for either direction of the protocol.
// ponytail: if either direction changes its hard caps, update both derived
// wire bounds and retain this max relationship.
export const CHAT_RESPONSE_MAX_WIRE_BYTES = CHAT_RESPONSE_MAX_ANSWER_BYTES
  + CHAT_RESPONSE_MAX_ANSWER_JSON_OVERHEAD_BYTES
  + CHAT_RESPONSE_MAX_ENVELOPE_BYTES;
export const CHAT_MAX_WIRE_BYTES = Math.max(CHAT_SEND_MAX_WIRE_BYTES, CHAT_RESPONSE_MAX_WIRE_BYTES);

export const CHAT_SLASH_COMMAND_MAX_RESULTS = 1_000;
// ponytail: if real installations exceed this catalog size, add a query/page
// protocol before raising this bound so the renderer stays responsive.

export const CHAT_SLASH_SOURCE_LABEL_MAX_CHARS = 512;
// ponytail: if source labels need more context, add structured source metadata
// before increasing this renderer-facing string bound.

// This is the provider-neutral projection of Swift's SlashCommand. File paths
// stay in the daemon; the renderer only receives data needed for completion.
export const chatSlashCommandSchema = z.object({
  name: z.string().min(1).max(512),
  aliases: z.array(z.string().min(1).max(512)).max(32),
  description: z.string().max(16_384),
  argumentHint: z.string().min(1).max(512).optional(),
  argNames: z.array(z.string().min(1).max(512)).max(32),
  source: z.enum(["builtin", "user", "project", "plugin"]),
  sourceLabel: z.string().min(1).max(CHAT_SLASH_SOURCE_LABEL_MAX_CHARS).optional(),
  isHidden: z.boolean(),
  opensInTerminalDialog: z.boolean(),
}).strict();

export const chatCommandsSchema = z.object({
  type: z.literal("chat_commands"),
  sessionId: z.string().min(1).max(512),
  commands: z.array(chatSlashCommandSchema).max(CHAT_SLASH_COMMAND_MAX_RESULTS),
  truncated: z.boolean(),
}).strict();

const chatTimestamp = z.iso.datetime().optional();
export const chatItemSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("user"),
    text: z.string().max(20_000_000),
    images: z.array(chatImageSchema).max(20),
    // Provider transcripts may carry the original request identity. These
    // fields stay absent when the provider does not persist them.
    requestId: z.string().min(1).max(128).optional(),
    deliveryId: z.string().min(1).max(128).optional(),
    providerMessageId: z.string().min(1).max(512).optional(),
    timestamp: chatTimestamp,
  }).strict(),
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("assistant"),
    text: z.string().min(1).max(20_000_000),
    timestamp: chatTimestamp,
  }).strict(),
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("thinking"),
    text: z.string().min(1).max(20_000_000),
    timestamp: chatTimestamp,
  }).strict(),
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("tool"),
    name: z.string().min(1).max(512),
    family: z.enum([
      "bash", "read", "write", "edit", "grep", "glob", "web_fetch", "web_search",
      "todo_write", "task", "ask_user_question", "bash_output", "kill_shell",
      "plan_mode", "mcp", "other",
    ]).optional(),
    input: z.record(z.string(), z.unknown()),
    status: z.enum(["running", "waiting", "success", "error", "interrupted"]),
    result: z.string().max(20_000_000).optional(),
    timestamp: chatTimestamp,
  }).strict(),
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("system"),
    text: z.string().min(1).max(20_000_000),
    tone: z.enum(["neutral", "error", "compact"]),
    category: z.enum([
      "interrupted", "turn_duration", "recap", "compact_boundary",
      "local_command_output", "other",
    ]).optional(),
    timestamp: chatTimestamp,
  }).strict(),
  // Agent activity is provider work disclosure, not a conversational role.
  // Keep its label and details within the existing ChatItem identity/text
  // bounds so it cannot become an unbounded transport dump.
  // ponytail: if activity details need more than the existing ChatItem text
  // ceiling, add a paged activity protocol before raising this bound.
  z.object({
    id: z.string().min(1).max(512),
    kind: z.literal("activity"),
    activity: z.enum(["subagent", "delegation", "background_task"]),
    title: z.string().min(1).max(512),
    text: z.string().min(1).max(20_000_000),
    timestamp: chatTimestamp,
  }).strict(),
]);

const macFunctionKeyCodes = new Set([
  122, 120, 99, 118, 96, 97, 98, 100, 101, 109,
  103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
]);

const customHotkeyComboSchema = z.string()
  .regex(/^\d{1,5}:\d{1,2}$/)
  .max(8)
  .refine((value) => {
    const parts = value.split(":").map(Number);
    const keyCode = parts[0]!;
    const modifiers = parts[1]!;
    return keyCode <= 65_535 && modifiers <= 15
      && (modifiers > 0 || macFunctionKeyCodes.has(keyCode));
  });

// CGDisplayCreateUUIDFromDisplayID is not guaranteed to produce an RFC 4122 UUID.
export const displayUuidSchema = z.string().regex(
  /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/,
);

export const pillScreenSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("automatic") }).strict(),
  z.object({
    mode: z.literal("specific"),
    displayId: z.number().int().nonnegative().max(4_294_967_295),
    name: z.string().min(1).max(128),
    displayUuid: displayUuidSchema.optional(),
  }).strict(),
]);

export const defaultChatVisibility = {
  showUserMessage: true,
  showAssistantMessage: true,
  showThinking: true,
  showInterrupted: true,
  showTurnDuration: true,
  showRecap: true,
  showCompactBoundary: true,
  showLocalCommandOutput: true,
  showBash: true,
  showRead: true,
  showWrite: true,
  showEdit: true,
  showGrep: true,
  showGlob: true,
  showWebFetch: true,
  showWebSearch: true,
  showTodoWrite: true,
  showTask: true,
  showAskUserQuestion: true,
  showBashOutput: true,
  showKillShell: true,
  showPlanMode: true,
  showMCP: true,
  showOtherTools: true,
  collapseClaudeTurns: true,
  collapseCodexTurns: true,
  collapsePiTurns: true,
} as const;

export const chatVisibilitySchema = z.object(
  Object.fromEntries(Object.entries(defaultChatVisibility).map(([key, value]) => [
    key,
    z.boolean().default(value),
  ])) as { [K in keyof typeof defaultChatVisibility]: z.ZodDefault<z.ZodBoolean> },
).strict();

export const appSettingsSchema = z.object({
  appearance: z.enum(["system", "dark", "light"]),
  contentScale: z.number().min(0.8).max(2.5),
  menuBarIconEnabled: z.boolean(),
  pillsEnabled: z.boolean(),
  pillScreen: pillScreenSchema,
  fullScreenPolicy: z.enum(["onDemand", "alwaysHide", "alwaysShow"]),
  codexUsageGlanceEnabled: z.boolean(),
  copilotUsageGlanceEnabled: z.boolean(),
  codexHomes: z.array(z.object({
    path: z.string().regex(/^(?:\/|~\/)/).max(1_024),
    label: z.string().min(1).max(64),
  }).strict()).max(8).default([]),
  ignoredCodexHomes: z.array(z.string().regex(/^(?:\/|~\/)/).max(1_024)).max(32).default([]),
  claudeUsageGlanceEnabled: z.boolean(),
  notificationSound: z.enum([
    "None", "Pop", "Ping", "Tink", "Glass", "Blow", "Bottle", "Frog",
    "Funk", "Hero", "Morse", "Purr", "Sosumi", "Submarine", "Basso",
  ]),
  hotkeyTrigger: z.enum(["off", "cmd", "ctrl", "option", "shift", "custom"]),
  customHotkeyCombo: customHotkeyComboSchema.nullable(),
  sessionShortcutModifierFamily: z.enum([
    "off", "controlCommand", "optionCommand", "controlOptionCommand",
  ]),
  editorPreference: z.enum([
    "auto", "cursor", "vscode", "vscode-insiders", "zed", "xcode", "system-default",
  ]),
  observedWindowHours: z.number().int().min(1).max(168),
  launchAtLogin: z.boolean(),
  chatVisibility: chatVisibilitySchema.default(defaultChatVisibility),
}).strict();

export const appSettingsPatchSchema = appSettingsSchema.partial().strict();

export const pillScreenOptionSchema = z.object({
  displayId: z.number().int().nonnegative().max(4_294_967_295),
  displayUuid: displayUuidSchema.optional(),
  name: z.string().min(1).max(128),
  isBuiltIn: z.boolean(),
  isMain: z.boolean(),
}).strict();

export const agentConnectionSchema = z.object({
  id: z.enum(["claude", "auggie", "codex", "cursor", "pi"]),
  name: z.string().min(1).max(64),
  available: z.boolean(),
  installed: z.boolean(),
  control: z.enum(["toggle", "automatic", "read_only"]),
}).strict();

export const nativeServicesStateSchema = z.object({
  type: z.literal("native_services_state"),
  revision: z.number().int().nonnegative(),
  settings: appSettingsSchema,
  permissions: z.object({
    accessibility: z.enum(["granted", "needed"]),
    notifications: z.enum(["not_determined", "denied", "authorized"]),
  }).strict(),
  agents: z.array(agentConnectionSchema).max(5),
  codexHomes: z.array(z.object({
    path: z.string().min(1).max(1_024),
    status: z.enum(["running", "saved", "missing", "unreadable"]),
  }).strict()).max(9).default([]),
  pillScreens: z.array(pillScreenOptionSchema).max(16),
  update: z.object({
    status: z.enum(["idle", "checking", "up_to_date", "available", "error"]),
    currentVersion: z.string().min(1).max(64),
    availableVersion: z.string().min(1).max(64).optional(),
    releaseUrl: z.url().optional(),
    error: z.string().min(1).max(1_024).optional(),
  }).strict(),
}).strict();

export const daemonErrorSchema = z.object({
  type: z.literal("daemon_error"),
  code: z.enum(["response_too_large", "invalid_response", "serialization_failed"]),
  message: z.string().min(1).max(512),
  responseType: z.string().min(1).max(64).optional(),
  requestType: z.string().min(1).max(64).optional(),
  requestId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(512).optional(),
}).strict();

export const chatCapabilitiesSchema = z.object({
  canSendText: z.boolean(),
  canSendImages: z.boolean(),
  /** True only when the daemon has verified a live provider control route. */
  canCancel: z.boolean(),
  /** The exact active delivery that the verified cancel route controls. */
  cancelDeliveryId: z.string().min(1).max(128).optional(),
  canApprove: z.boolean(),
  canAnswer: z.boolean(),
  /** True only when a verified Claude terminal can receive Shift+Tab. */
  canCyclePermissionMode: z.boolean().optional(),
  /** Provider-native terminal text ceiling, in UTF-8 bytes. */
  maxTextBytes: z.number().int().positive().max(NATIVE_HELPER_MAX_TEXT_BYTES).optional(),
  /** Stable reason for an unavailable text route. */
  unavailableReason: sessionUnavailableReasonSchema.optional(),
  readOnlyReason: z.string().min(1).max(1_024).optional(),
}).strict();

const chatReasoningOptionSchema = z.object({
  value: z.string().min(1).max(64),
  description: z.string().max(512),
}).strict();

const chatModelOptionSchema = z.object({
  id: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256),
  description: z.string().max(2_048),
  reasoningEfforts: z.array(chatReasoningOptionSchema).max(16),
  defaultReasoningEffort: z.string().min(1).max(64),
  supportsImages: z.boolean(),
  isDefault: z.boolean(),
}).strict();

const chatPermissionProfileSchema = z.object({
  id: z.string().min(1).max(256),
  displayName: z.string().min(1).max(256),
  description: z.string().max(512).optional(),
  allowed: z.boolean(),
}).strict();

export const chatSettingsValuesSchema = z.object({
  modelId: z.string().min(1).max(256).optional(),
  reasoningEffort: z.string().min(1).max(64).optional(),
  permissionProfile: z.string().min(1).max(256).optional(),
}).strict();

export const chatSettingsSchema = z.object({
  /** Settings are provider-authoritative for the catalog and current values. */
  provider: z.literal("codex"),
  current: chatSettingsValuesSchema,
  models: z.array(chatModelOptionSchema).max(100),
  permissionProfiles: z.array(chatPermissionProfileSchema).max(100),
  appliesTo: z.literal("next_turn"),
  canChange: z.boolean(),
}).strict();

/**
 * Sent after an opened Codex chat's settings catalog finishes loading.  This
 * is deliberately narrower than a transcript page refresh so a slow
 * app-server handshake cannot delay or replace the prompt history already on
 * screen.
 */
export const chatSettingsUpdateSchema = z.object({
  type: z.literal("chat_settings_update"),
  sessionId: z.string().min(1).max(512),
  generation: z.number().int().positive().max(2_147_483_647),
  settings: chatSettingsSchema,
}).strict();

export const chatSettingsPatchSchema = chatSettingsValuesSchema
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one chat setting must be selected.",
  });

export const chatPendingActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("approval"),
    toolUseId: z.string().min(1).max(512),
    // Provider request identity shown to the renderer. Older providers may
    // omit this because toolUseId is their stable approval identity.
    approvalId: z.string().min(1).max(512).optional(),
    responding: z.boolean().optional(),
    toolName: z.string().min(1).max(512),
    input: z.record(z.string(), z.unknown()),
    canPersist: z.boolean(),
  }).strict(),
  z.object({
    type: z.literal("question"),
    toolUseId: z.string().min(1).max(512),
    approvalId: z.string().min(1).max(512).optional(),
    responding: z.boolean().optional(),
    responseAvailable: z.boolean().optional(),
    blocking: z.boolean().optional(),
    turnId: z.string().min(1).max(512).optional(),
    questions: z.array(z.object({
      id: z.string().min(1).max(16_384),
      question: z.string().min(1).max(16_384),
      choices: z.array(z.string().min(1).max(4_096)).max(100),
      multiple: z.boolean(),
      header: z.string().max(512).optional(),
      choiceDescriptions: z.record(z.string(), z.string().max(16_384)).optional(),
      allowsOther: z.boolean().optional(),
      secret: z.boolean().optional(),
    }).strict()).min(1).max(100),
  }).strict(),
]);

const chatAnswerValueSchema = z.union([
  z.string().max(CHAT_RESPONSE_MAX_ANSWER_SCALAR_CHARS),
  z.array(z.string().max(CHAT_RESPONSE_MAX_ANSWER_ITEM_CHARS)).max(CHAT_RESPONSE_MAX_ANSWER_ARRAY_ITEMS),
]);

export type ChatResponseAnswers = Record<string, string | string[]>;

/** Validate the complete answer map before it crosses the daemon seam. */
export function validateQuestionAnswers(
  action: Extract<ChatPendingAction, { type: "question" }>,
  answers: ChatResponseAnswers,
): string[] {
  const errors: string[] = [];
  for (const question of action.questions) {
    const answer = answers[question.id];
    if (question.choices.length) {
      const selected = Array.isArray(answer) ? answer : typeof answer === "string" ? [answer] : [];
      if (!selected.length || selected.some((value) => !value.trim())) {
        errors.push(`Answer “${question.question}”.`);
        continue;
      }
      if (!question.multiple && selected.length !== 1) {
        errors.push(`Choose one answer for “${question.question}”.`);
      }
      if (!question.allowsOther && selected.some((value) => !question.choices.includes(value))) {
        errors.push(`Choose an available answer for “${question.question}”.`);
      }
    } else if (typeof answer !== "string" || !answer.trim()) {
      errors.push(`Answer “${question.question}”.`);
    }
  }
  return errors;
}

export function chatResponseAnswerSizes(answers: ChatResponseAnswers): {
  chars: number;
  bytes: number;
} {
  let chars = 0;
  for (const [key, answer] of Object.entries(answers)) {
    chars += key.length;
    chars += Array.isArray(answer)
      ? answer.reduce((total, item) => total + item.length, 0)
      : answer.length;
  }
  return {
    chars,
    bytes: chars * CHAT_SEND_MAX_JSON_BYTES_PER_UTF16_UNIT,
  };
}

const chatResponseAnswersSchema = z.record(
  z.string().max(CHAT_RESPONSE_MAX_ANSWER_KEY_CHARS),
  chatAnswerValueSchema,
).superRefine((answers, context) => {
  if (Object.keys(answers).length > CHAT_RESPONSE_MAX_ANSWER_KEYS) {
    context.addIssue({
      code: "custom",
      message: `answers must contain at most ${CHAT_RESPONSE_MAX_ANSWER_KEYS} keys`,
    });
    return;
  }
  const sizes = chatResponseAnswerSizes(answers);
  if (sizes.chars > CHAT_RESPONSE_MAX_ANSWER_CHARS || sizes.bytes > CHAT_RESPONSE_MAX_ANSWER_BYTES) {
    context.addIssue({
      code: "custom",
      message: "answers exceed the retained response budget",
    });
  }
});

// ponytail: if the usage label cap increases, update the native-helper usage
// label contract and the status-bar layout tests together.
export const CHAT_USAGE_GLANCE_LABEL_MAX_CHARS = 128;
// ponytail: if the usage detail cap increases, update the native-helper usage
// detail contract and the accessible status announcement budget together.
export const CHAT_USAGE_GLANCE_DETAIL_MAX_CHARS = 512;
// ponytail: if the expected-mode cap increases, update the renderer/server
// action envelope budget and the native-helper action tests together.
export const CHAT_PERMISSION_MODE_EXPECTED_MAX_CHARS = 256;

export const chatUsageGlanceSchema = z.object({
  /** Provider identity prevents one provider's quota from being shown as another's. */
  provider: z.enum(["codex", "claude"]),
  percentUsed: z.number().finite().min(0).max(100),
  label: z.string().min(1).max(CHAT_USAGE_GLANCE_LABEL_MAX_CHARS),
  detail: z.string().min(1).max(CHAT_USAGE_GLANCE_DETAIL_MAX_CHARS),
  observedAt: z.iso.datetime(),
}).strict();

export const chatMetadataSchema = z.object({
  model: z.string().min(1).max(256).optional(),
  modelId: z.string().min(1).max(256).optional(),
  modelProvider: z.string().min(1).max(256).optional(),
  reasoningEffort: z.string().min(1).max(256).optional(),
  permissionMode: z.string().min(1).max(256).optional(),
  sandbox: z.string().min(1).max(256).optional(),
  approvalPolicy: z.string().min(1).max(256).optional(),
  permissionProfile: z.string().min(1).max(256).optional(),
  contextTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  /** Optional provider-authoritative usage. Omit when the provider cannot report it. */
  usageGlance: chatUsageGlanceSchema.optional(),
}).strict();

/** Authority carried with a transcript page used for delivery reconciliation. */
export const chatTranscriptEvidenceSchema = z.object({
  authoritative: z.boolean(),
  complete: z.boolean(),
  /** The newest provider timestamp observed in this page, when present. */
  sourceTimestamp: chatTimestamp,
}).strict();

export const chatPageSchema = z.object({
  type: z.literal("chat_page"),
  sessionId: z.string().min(1).max(512),
  /** Request identity/mode are attached by the daemon for out-of-order pages. */
  requestId: z.string().min(1).max(128).optional(),
  mode: z.enum(["latest", "earlier"]).optional(),
  items: z.array(chatItemSchema).max(1_000),
  hasMoreBefore: z.boolean(),
  nextBefore: z.number().int().nonnegative().optional(),
  metadata: chatMetadataSchema.optional(),
  chatSettings: chatSettingsSchema.optional(),
  transcriptEvidence: chatTranscriptEvidenceSchema.optional(),
  sessionState: sessionStateSchema.optional(),
  stateRevision: z.number().int().nonnegative().optional(),
  capabilities: chatCapabilitiesSchema,
  pendingAction: chatPendingActionSchema.nullable(),
  /** Multiple provider approvals may be pending in one session. */
  pendingActions: z.array(chatPendingActionSchema).max(32).optional(),
}).strict();

const requestEnvelope = { id: z.string().min(1).max(128) };
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("health") }).strict(),
  z.object({ type: z.literal("subscribe_sessions") }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("get_session_history"),
    query: z.string().max(512).optional(),
    cursor: z.string().regex(/^\d+$/).max(32).optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("remove_history_session"),
    sessionId: z.string().min(1).max(512),
  }).strict(),
  z.object({ type: z.literal("get_native_services") }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("focus_session"),
    sessionId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("retry_detection"),
    sessionId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("resume_session"),
    sessionId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("repair_history_session"),
    sessionId: z.string().min(1).max(512),
    selection: historyRepairSelectionSchema.nullable(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("update_settings"),
    patch: appSettingsPatchSchema,
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("native_service_action"),
    action: z.enum([
      "request_accessibility", "open_accessibility_settings",
      "request_notifications", "check_updates", "open_update",
    ]),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("set_agent_connection"),
    agent: z.enum(["claude", "auggie", "codex"]),
    enabled: z.boolean(),
  }).strict(),
  z.object({
    // Kept optional for existing native clients; Electron always supplies it
    // so concurrent latest/earlier responses can be matched exactly.
    id: z.string().min(1).max(128).optional(),
    type: z.literal("open_chat"),
    sessionId: z.string().min(1).max(512),
    // The active renderer generation is carried on the authoritative latest
    // open so the daemon can reject arbitrary future send generations.
    generation: z.number().int().positive().max(2_147_483_647).optional(),
    // Only an explicit availability retry may reacquire a route released for
    // owner focus. Ordinary latest-page refreshes must not contend for it.
    retryAvailability: z.boolean().optional(),
    before: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("get_chat_commands"),
    sessionId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("send_chat"),
    sessionId: z.string().min(1).max(512),
    generation: z.number().int().positive().max(2_147_483_647),
    deliveryId: z.string().min(1).max(128),
    text: z.string().max(1_000_000),
    images: z.array(chatImageSchema.required({ data: true, byteLength: true })).max(CHAT_IMAGE_ATTACHMENTS_PER_MESSAGE),
    /** Provider-validated overrides for the next Codex turn. */
    settings: chatSettingsPatchSchema.optional(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("cancel_chat"),
    sessionId: z.string().min(1).max(512),
    generation: z.number().int().positive().max(2_147_483_647),
    deliveryId: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("respond_chat"),
    sessionId: z.string().min(1).max(512),
    toolUseId: z.string().min(1).max(512),
    /** Exact pending approval identity rendered in the action card. */
    approvalId: z.string().min(1).max(512).optional(),
    generation: z.number().int().positive().max(2_147_483_647).optional(),
    decision: z.enum(["allow", "allow_always", "deny", "answer"]),
    reason: z.string().max(16_384).optional(),
    answers: chatResponseAnswersSchema.optional(),
  }).strict(),
  z.object({
    ...requestEnvelope,
    type: z.literal("cycle_permission_mode"),
    sessionId: z.string().min(1).max(512),
    generation: z.number().int().positive().max(2_147_483_647),
    /** Raw mode observed by the renderer; the daemon rejects stale modes. */
    expectedMode: z.string().min(1).max(CHAT_PERMISSION_MODE_EXPECTED_MAX_CHARS),
  }).strict(),
]);

export const hookEventSchema = z.object({
  session_id: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4_096),
  event: z.string().min(1).max(128),
  status: z.string().max(128),
  pid: z.number().int().positive().optional(),
  tty: z.string().max(256).nullable().optional(),
  session_file: z.string().max(4_096).optional(),
  tool: z.string().max(256).optional(),
  tool_input: z.record(z.string(), z.unknown()).optional(),
  tool_use_id: z.string().max(256).optional(),
  notification_type: z.string().max(256).optional(),
  message: z.string().max(16_384).optional(),
  agent: z.enum(["claude", "auggie", "codex", "cursor", "pi"]).optional(),
  permission_suggestions: z.array(z.unknown()).optional(),
  is_idle: z.boolean().optional(),
});

export const serverMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protocolVersion: z.literal(PROTOCOL_VERSION),
  }),
  daemonErrorSchema,
  z.object({ type: z.literal("health"), status: z.literal("ok") }),
  sessionSnapshotSchema,
  sessionHistoryPageSchema,
  chatPageSchema,
  chatSettingsUpdateSchema,
  chatCommandsSchema,
  nativeServicesStateSchema,
  z.object({
    type: z.literal("native_action_result"),
    id: z.string().min(1).max(128),
    ok: z.boolean(),
    error: z.string().min(1).max(1_024).optional(),
  }).strict(),
  z.object({
    type: z.literal("resume_action_result"),
    id: z.string().min(1).max(128),
    action: z.literal("resume"),
    sessionId: z.string().min(1).max(512),
    state: z.enum(["focused", "matched", "joined", "reopening", "unavailable", "uncertain"]),
    ok: z.boolean(),
    error: z.string().min(1).max(1_024).optional(),
  }).strict(),
  z.object({
    type: z.literal("history_action_result"),
    id: z.string().min(1).max(128),
    action: z.enum(["remove", "repair"]),
    sessionId: z.string().min(1).max(512),
    state: z.enum(["accepted", "cancelled", "rejected"]).optional(),
    ok: z.boolean(),
    error: z.string().min(1).max(1_024).optional(),
  }).strict(),
  z.object({
    type: z.literal("chat_action_result"),
    id: z.string().min(1).max(128),
    action: z.enum(["send", "cancel", "respond", "cycle_permission_mode"]).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    generation: z.number().int().positive().max(2_147_483_647).optional(),
    deliveryId: z.string().min(1).max(128).optional(),
    ok: z.boolean(),
    error: z.string().min(1).max(1_024).optional(),
  }).strict(),
]);

const helperEnvelope = {
  version: z.literal(PROTOCOL_VERSION),
  id: z.string().min(1).max(128),
};

const rectangleSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
}).strict();

const nativeHelperSessionInspectorSchema = z.object({
  status: z.string().min(1).max(64),
  runtimeItems: z.array(z.string().min(1).max(256)).min(1).max(4),
  detailRows: z.array(z.object({
    label: z.string().min(1).max(64),
    value: z.string().min(1).max(512),
  }).strict()).max(8),
  projectPath: z.string().min(1).max(4_096),
  activityAt: z.iso.datetime(),
  context: z.object({
    usedLabel: z.string().min(1).max(64),
    windowLabel: z.string().min(1).max(64),
    percentage: z.number().int().min(0).max(100),
  }).strict().optional(),
}).strict();

export const nativeHelperPillSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  subtitle: z.string().max(512).optional(),
  source: z.string().min(1).max(128).optional(),
  project: z.string().min(1).max(256).optional(),
  owner: z.string().min(1).max(128).optional(),
  inspector: nativeHelperSessionInspectorSchema.optional(),
  phase: sessionSectionSchema,
  /** Explicit lifecycle meaning; native surfaces must prefer this over labels. */
  lifecycleStatus: sessionLifecycleStatusSchema.optional(),
  /** Inactive Ready presentation; does not change the underlying lifecycle. */
  inactive: z.boolean().optional(),
  attentionTier: sessionAttentionTierSchema.optional(),
  completionUnseen: z.boolean().optional(),
  /** Marks a needs-you pill that can be explicitly dismissed as a failure. */
  failureAlert: z.boolean().optional(),
  /** Subagents still running in this session; the pill shows a marker. */
  backgroundAgentCount: z.number().int().min(1).max(99).optional(),
  // Omitted on older wire messages to preserve the helper's legacy overflow
  // behavior. New presentations set this explicitly so the helper does not
  // infer eligibility (or automation status) from catalog membership.
  defaultOverflowEligible: z.boolean().optional(),
  priority: z.number().int(),
  accessibilityLabel: z.string().min(1).max(512),
}).strict();

export const nativeHelperUsageGlanceSchema = z.object({
  id: z.enum(["codex", "claude", "copilot"]),
  heading: z.string().min(1).max(64).optional(),
  width: z.number().finite().min(28).max(200).optional(),
  label: z.string().min(1).max(128),
  detail: z.string().min(1).max(512),
  summary: z.string().min(1).max(256).optional(),
  usageURL: z.literal("https://github.com/settings/copilot").optional(),
  tone: z.enum(["normal", "warning", "critical"]),
  priority: z.number().int(),
  accessibilityLabel: z.string().min(1).max(512),
  observedAt: z.iso.datetime().optional(),
  windows: z.array(z.object({
    title: z.string().min(1).max(64),
    remainingPercent: z.number().int().min(0).max(100),
    tone: z.enum(["normal", "warning", "critical"]).optional(),
    resetsAt: z.iso.datetime().optional(),
  }).strict()).max(2).optional(),
  resetCreditsAvailable: z.number().int().nonnegative().max(1_000_000).optional(),
  stale: z.boolean().optional(),
}).strict();

export const nativeHelperFocusTargetSchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  bundleIdentifier: z.string().min(1).max(255),
  windowId: z.number().int().nonnegative().max(4_294_967_295).optional(),
}).strict();

export const nativeHelperCursorClaudeTabTargetSchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  workerPID: z.number().int().positive().max(2_147_483_647).optional(),
  restored: z.literal(true).optional(),
  processStartToken: z.string().min(1).max(128),
  sessionId: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  cwd: z.string().startsWith("/").max(4_096),
  workspace: z.string().startsWith("/").max(4_096),
  group: z.number().int().min(1).max(32),
  index: z.number().int().min(0).max(127),
  count: z.number().int().min(1).max(128),
  title: z.string().min(1).max(512),
  windowFrame: rectangleSchema.optional(),
}).strict().refine(target => target.restored
  ? target.workerPID === undefined && target.cwd === target.workspace
  : target.workerPID !== undefined && target.workerPID !== target.pid);

export const nativeHelperCodexThreadTargetSchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  home: z.string().startsWith("/").max(1_024),
  threadId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
}).strict();

export const nativeHelperClaudeAttachTargetSchema = z.object({
  cwd: z.string().startsWith("/").max(1_024),
  executable: z.string().startsWith("/").max(1_024),
  jobId: z.string().regex(/^[0-9a-f]{8}$/i),
}).strict();

const resumeSessionIDSchema = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
);
const resumeNonceSchema = z.string().regex(/^[0-9a-f]{32}$/);
const resumeProfileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const resumeAbsolutePathSchema = z.string().startsWith("/").max(4_096).regex(/^[^\0]+$/);
const resumeSettingSourcesSchema = z.array(z.enum(["user", "project", "local"])).max(3);

/** Structured provider launch authority; arbitrary command text is forbidden. */
const nativeHelperGhosttyResumeTargetBaseSchema = z.object({
  attemptId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  sessionId: resumeSessionIDSchema,
  cwd: resumeAbsolutePathSchema,
  executable: resumeAbsolutePathSchema,
  profileRef: resumeProfileNameSchema.optional(),
  profileState: z.enum(["present", "verified_absent"]),
  nonce: resumeNonceSchema,
}).strict();

export const nativeHelperGhosttyResumeTargetSchema = z.discriminatedUnion("provider", [
  nativeHelperGhosttyResumeTargetBaseSchema.extend({
    provider: z.literal("claude_code"),
    configRoot: resumeAbsolutePathSchema.optional(),
    settingsFile: resumeAbsolutePathSchema.optional(),
    settingSources: resumeSettingSourcesSchema.optional(),
  }).strict(),
  nativeHelperGhosttyResumeTargetBaseSchema.extend({
    provider: z.literal("codex_cli"),
    configRoot: resumeAbsolutePathSchema,
  }).strict(),
]);

export const nativeHelperGhosttyResumeDispatchSchema = z.object({
  attemptId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  provider: z.enum(["claude_code", "codex_cli"]),
  sessionId: resumeSessionIDSchema,
  applicationPID: z.number().int().positive().max(2_147_483_647),
  processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
  windowId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  tabId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  terminalId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  nonce: resumeNonceSchema,
  dispatchedAt: z.iso.datetime(),
}).strict();

export const nativeHelperProcessProvenanceTargetSchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  provider: z.enum(["claude_code", "codex_cli"]),
  processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
  homeDirectory: resumeAbsolutePathSchema,
}).strict();

export const nativeHelperProcessProvenanceSchema = z.object({
  version: z.literal(1),
  pid: z.number().int().positive().max(2_147_483_647),
  processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
  executableRef: resumeAbsolutePathSchema,
  executableVersion: z.string().min(1).max(256).regex(/^[^\0]+$/).optional(),
  configRootRef: resumeAbsolutePathSchema.optional(),
  profileRef: resumeProfileNameSchema.optional(),
  profileState: z.enum(["present", "verified_absent", "unknown"]),
  settingsFileRef: resumeAbsolutePathSchema.optional(),
  settingSources: resumeSettingSourcesSchema.optional(),
  overrideNames: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)).max(64),
  /** One-shot launch correlation evidence; never retained in history. */
  resumeNonce: resumeNonceSchema.optional(),
  argvState: z.enum(["complete", "unknown"]),
  observedAt: z.iso.datetime(),
}).strict();

export const nativeHelperProcessProvenanceResultSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("available"), value: nativeHelperProcessProvenanceSchema }).strict(),
  z.object({
    state: z.literal("unavailable"),
    reason: z.enum(["process_missing", "argv_unreadable", "argv_ambiguous", "executable_untrusted", "config_untrusted"]),
  }).strict(),
]);

export const nativeHelperTerminalTargetSchema = z.object({
  application: z.enum(["Ghostty", "iTerm2", "Terminal"]),
  /** Owning agent process identity; TTY names alone can be reused. */
  pid: z.number().int().positive().max(2_147_483_647).optional(),
  /** Helper-derived process-instance token; PID reuse must fail closed. */
  processStartToken: z.string().min(1).max(256).optional(),
  tty: z.string().regex(/^(?:\/dev\/)?ttys\d+$/).max(32),
  cwd: z.string().startsWith("/").max(4_096),
  /** Navigation identity, revalidated against the live Claude process record. */
  claudeSessionId: z.string().uuid().optional(),
}).strict();

export const nativeHelperNotificationPermissionSchema = z.enum([
  "not_determined", "denied", "authorized",
]);

export const nativeHelperGhosttyTerminalViewSchema = z.object({
  applicationPID: z.number().int().positive().max(2_147_483_647),
  processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
  terminalId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  title: z.string().min(1).max(512).regex(/^[^\0]+$/),
  cwd: z.string().startsWith("/").max(4_096).regex(/^[^\0]+$/),
  /** Only helper-created attach clients with explicit title-enabled settings. */
  titleUpdatesEnabled: z.literal(true).optional(),
  viewMode: z.enum(["conversation", "overview"]).optional(),
}).strict();

export const nativeHelperGhosttyBindingSchema = z.object({
  applicationPID: z.number().int().positive().max(2_147_483_647),
  processStartToken: z.string().min(1).max(128).regex(/^[^\0]+$/),
  windowId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  tabId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  terminalId: z.string().min(1).max(128).regex(/^[^\0]+$/),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
}).strict();

export const nativeHelperProcessIdentitySchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
}).strict();

export const nativeHelperNotificationSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(512),
  title: z.string().min(1).max(256),
  subtitle: z.string().min(1).max(512).optional(),
  body: z.string().max(4_096),
  toolUseId: z.string().min(1).max(512).optional(),
  sound: appSettingsSchema.shape.notificationSound,
}).strict();

export const nativeHelperPiRestorationCandidateSchema = z.object({
  sessionId: z.string().min(1).max(512),
  sessionFile: z.string().startsWith("/").max(4_096),
  cwd: z.string().startsWith("/").max(4_096),
  sessionName: z.string().min(1).max(256).optional(),
  pid: z.number().int().positive().max(2_147_483_647),
  tty: z.string().regex(/^(?:\/dev\/)?ttys\d+$/).max(32),
}).strict();

const piRestorationSessionIdSchema = z.string().min(1).max(512);
export const nativeHelperPiRestorationUpdateSchema = z.object({
  candidates: z.array(nativeHelperPiRestorationCandidateSchema).max(64),
  liveSessionIds: z.array(piRestorationSessionIdSchema).max(64),
  removeCandidateSessionIds: z.array(piRestorationSessionIdSchema).max(64),
  cleanTermination: z.boolean(),
}).strict();

const nativeHelperTerminalTextSchema = z.string()
  .max(NATIVE_HELPER_MAX_TEXT_BYTES)
  .superRefine((text, context) => {
    if (new TextEncoder().encode(text).byteLength > NATIVE_HELPER_MAX_TEXT_BYTES) {
      context.addIssue({
        code: "custom",
        message: `terminal text must be at most ${NATIVE_HELPER_MAX_TEXT_BYTES} UTF-8 bytes`,
      });
    }
  });

export const nativeHelperRequestSchema = z.discriminatedUnion("method", [
  z.object({ ...helperEnvelope, method: z.literal("ghostty_terminal_views"),
    params: z.object({ conversationTitles: z.array(z.string().min(1).max(512)).max(64) }).strict().optional(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("focus_ghostty_terminal"),
    params: z.object({ target: nativeHelperGhosttyTerminalViewSchema }).strict(),
  }).strict(),
  z.object({ ...helperEnvelope, method: z.literal("ghostty_binding_status") }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("resolve_ghostty_binding"),
    params: z.object({ nonce: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("focus_ghostty_binding"),
    params: z.object({ target: nativeHelperGhosttyBindingSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("prepare_ghostty_binding"),
    params: z.object({ target: nativeHelperGhosttyBindingSchema,
      processes: z.array(nativeHelperProcessIdentitySchema).min(1).max(4),
    }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("screen_topology"),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("accessibility_status"),
  }).strict(),
  z.object({ ...helperEnvelope, method: z.literal("request_accessibility") }).strict(),
  z.object({ ...helperEnvelope, method: z.literal("notification_status") }).strict(),
  z.object({ ...helperEnvelope, method: z.literal("request_notifications") }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("reconcile_notifications"),
    params: z.object({
      notifications: z.array(nativeHelperNotificationSchema).max(128),
      presentNew: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("reconcile_pi_restoration"),
    params: nativeHelperPiRestorationUpdateSchema,
  }).strict(),
  z.object({ ...helperEnvelope, method: z.literal("open_accessibility_settings") }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("present_pills"),
    params: z.object({
      pills: z.array(nativeHelperPillSchema).max(64),
      navigatorPills: z.array(nativeHelperPillSchema).max(512).optional(),
      usageGlances: z.array(nativeHelperUsageGlanceSchema).max(8).optional(),
      shortcutModifierFamily: appSettingsSchema.shape.sessionShortcutModifierFamily.optional(),
      pillScreen: pillScreenSchema.optional(),
      fullScreenPolicy: appSettingsSchema.shape.fullScreenPolicy.optional(),
      menuBarIconEnabled: appSettingsSchema.shape.menuBarIconEnabled.optional(),
      hotkeyTrigger: appSettingsSchema.shape.hotkeyTrigger.optional(),
      customHotkeyCombo: appSettingsSchema.shape.customHotkeyCombo.optional(),
    }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("focus"),
    params: z.object({ target: nativeHelperFocusTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("focus_cursor_claude_tab"),
    params: z.object({ target: nativeHelperCursorClaudeTabTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("open_codex_thread"),
    params: z.object({ target: nativeHelperCodexThreadTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("open_claude_attach"),
    params: z.object({ target: nativeHelperClaudeAttachTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("open_ghostty_resume"),
    params: z.object({ target: nativeHelperGhosttyResumeTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("read_process_provenance"),
    params: z.object({ target: nativeHelperProcessProvenanceTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("focus_terminal"),
    params: z.object({ target: nativeHelperTerminalTargetSchema, conversationOnly: z.boolean().optional() }).strict()
      .refine(value => value.conversationOnly === undefined || value.target.application === "Ghostty"),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("prepare_terminal"),
    params: z.object({ target: nativeHelperTerminalTargetSchema.extend({
      application: z.literal("Ghostty"),
      pid: z.number().int().positive().max(2_147_483_647),
      processStartToken: z.string().min(1).max(256).regex(/^[^\0]+$/),
    }), conversationOnly: z.boolean().optional() }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("send_terminal"),
    params: z.object({
      target: nativeHelperTerminalTargetSchema,
      text: nativeHelperTerminalTextSchema,
      submit: z.boolean(),
    }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("cancel_terminal"),
    params: z.object({ target: nativeHelperTerminalTargetSchema }).strict(),
  }).strict(),
  z.object({
    ...helperEnvelope,
    method: z.literal("cycle_permission_mode"),
    params: z.object({ target: nativeHelperTerminalTargetSchema }).strict(),
  }).strict(),
]);

export const nativeHelperScreenSchema = z.object({
  displayId: z.number().int().nonnegative().max(4_294_967_295),
  displayUuid: displayUuidSchema.optional(),
  name: z.string().min(1).max(128),
  isBuiltIn: z.boolean(),
  frame: rectangleSchema,
  visibleFrame: rectangleSchema,
  scale: z.number().finite().positive(),
  isMain: z.boolean(),
}).strict();

// The process-provenance result has two states under one result type. A plain
// union keeps both state variants valid without duplicating a discriminant.
export const nativeHelperFocusFailureReasonSchema = z.enum([
  "invalid_target", "process_missing", "process_terminated", "bundle_mismatch",
  "profile_unavailable", "executable_mismatch", "profile_ambiguous", "profile_mismatch",
  "deep_link_rejected", "activation_failed", "pre_creation_failed", "native_creation_uncertain", "surface_unavailable",
  "cursor_accessibility_unavailable", "cursor_tab_binding_unavailable", "cursor_target_changed",
  "cursor_worker_changed", "cursor_window_binding_changed", "cursor_window_focus_lost",
  "cursor_tab_handle_changed", "cursor_selected_session_changed",
  "cursor_tab_hit_unavailable", "cursor_selection_unconfirmed", "cursor_input_focus_unconfirmed",
  "cursor_window_missing", "cursor_window_unreadable", "cursor_workspace_title_mismatch", "cursor_workspace_document_mismatch", "cursor_window_ambiguous",
  "cursor_tab_scan_deadline", "cursor_tab_scan_budget", "cursor_tab_group_missing", "cursor_tab_group_ambiguous",
  "cursor_tab_children_invalid", "cursor_tab_title_missing", "cursor_tab_title_ambiguous",
  "cursor_tab_count_mismatch", "cursor_tab_index_mismatch",
]);

/** Reason codes of earlier attempts of one helper request, oldest first. */
export const nativeHelperRetriedAfterSchema = z.array(nativeHelperFocusFailureReasonSchema).min(1).max(4);

const nativeHelperResultSchema = z.union([
  z.object({
    type: z.literal("ghostty_terminal_views"),
    views: z.array(nativeHelperGhosttyTerminalViewSchema).max(64),
  }).strict(),
  z.object({
    type: z.literal("ghostty_binding_status"),
    available: z.boolean(),
  }).strict(),
  z.object({
    type: z.literal("ghostty_binding"),
    binding: nativeHelperGhosttyBindingSchema,
  }).strict(),
  z.object({
    type: z.literal("screen_topology"),
    screens: z.array(nativeHelperScreenSchema),
  }).strict(),
  z.object({
    type: z.literal("accessibility_status"),
    trusted: z.boolean(),
  }).strict(),
  z.object({
    type: z.literal("notification_status"),
    status: nativeHelperNotificationPermissionSchema,
  }).strict(),
  z.object({
    type: z.literal("accepted"),
    retriedAfter: nativeHelperRetriedAfterSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal("ghostty_resume_dispatched"),
    dispatch: nativeHelperGhosttyResumeDispatchSchema,
  }).strict(),
  z.object({
    type: z.literal("process_provenance"),
    state: z.literal("available"),
    value: nativeHelperProcessProvenanceSchema,
  }).strict(),
  z.object({
    type: z.literal("process_provenance"),
    state: z.literal("unavailable"),
    reason: z.enum(["process_missing", "argv_unreadable", "argv_ambiguous", "executable_untrusted", "config_untrusted"]),
  }).strict(),
]);


const axErrorSchema = z.number().int().min(-2_147_483_648).max(2_147_483_647);
const cursorWindowBindingReasons = new Set([
  "cursor_window_missing", "cursor_window_unreadable", "cursor_workspace_title_mismatch",
  "cursor_workspace_document_mismatch", "cursor_window_ambiguous",
]);
/** What a failed Cursor window binding read. Counts, lengths, flags and AXError codes only: no titles or paths. */
export const nativeHelperCursorWindowEvidenceSchema = z.object({
  verificationStage: z.enum(["initial_binding", "revalidation"]),
  windowReads: z.number().int().min(0).max(10_000),
  waitedMs: z.number().int().min(0).max(60_000),
  slowestReadMs: z.number().int().min(0).max(60_000),
  windowListError: axErrorSchema.optional(),
  windows: z.array(z.object({
    titleError: axErrorSchema.optional(),
    titleLength: z.number().int().min(0).max(4_096),
    hasWorkspaceName: z.boolean(),
    titleMatches: z.boolean(),
  }).strict()).max(32),
}).strict();

const cursorTabHitReasons = new Set(["cursor_tab_hit_unavailable", "cursor_selection_unconfirmed"]);
const axRoleSchema = z.string().regex(/^(AX[A-Za-z]{0,60}|other)$/);
const boundedMsSchema = z.number().int().min(0).max(60_000);
/** What the last Cursor tab click attempt saw. Roles, AXError codes, geometry and timing only: no titles or paths. */
export const nativeHelperCursorTabHitEvidenceSchema = z.object({
  step: z.enum([
    "tab_not_current", "frame_unreadable", "frame_too_small", "hit_missed", "reveal_failed",
    "window_not_focused", "focus_rejected", "keyboard_focus_unconfirmed", "key_event_unavailable", "click_posted",
  ]),
  tabFrame: z.object({
    x: z.number().int().min(-100_000).max(100_000),
    y: z.number().int().min(-100_000).max(100_000),
    width: z.number().int().min(-100_000).max(100_000),
    height: z.number().int().min(-100_000).max(100_000),
  }).strict().optional(),
  hitChecks: z.number().int().min(0).max(10_000),
  lastHit: z.object({
    error: axErrorSchema.optional(),
    owner: z.enum(["cursor", "agent_visor", "other_app", "none"]),
    ownerBundleId: z.string().regex(/^[A-Za-z0-9.-]{1,128}$/).optional(),
    role: axRoleSchema.optional(),
    stoppedRole: axRoleSchema.optional(),
    depth: z.number().int().min(0).max(16),
    durationMs: boundedMsSchema,
  }).strict().optional(),
  slowestHitMs: boundedMsSchema,
  revealError: axErrorSchema.optional(),
  focusError: axErrorSchema.optional(),
  elapsedMs: boundedMsSchema,
}).strict();

const cursorTabStripReasons = new Set([
  "cursor_tab_scan_deadline", "cursor_tab_scan_budget", "cursor_tab_group_missing", "cursor_tab_group_ambiguous",
  "cursor_tab_children_invalid", "cursor_tab_title_missing", "cursor_tab_title_ambiguous",
]);
const boundedCountSchema = z.number().int().min(0).max(10_000);
/** What Cursor's editor tab-strip reads saw when a tab binding failed. Counts and AXError codes only: no titles or labels. */
export const nativeHelperCursorTabStripEvidenceSchema = z.object({
  stage: z.enum(["initial_binding", "revalidation", "current_tab", "selection"]),
  reads: boundedCountSchema,
  reusedBinding: z.boolean(),
  groupCount: boundedCountSchema,
  groups: z.array(z.object({
    children: boundedCountSchema,
    nonTabs: boundedCountSchema,
    unlabeled: boundedCountSchema,
    withoutGroup: boundedCountSchema,
    otherGroup: boundedCountSchema,
    titleMatches: boundedCountSchema,
  }).strict()).max(8),
  readErrors: z.array(z.object({
    code: axErrorSchema,
    count: z.number().int().min(0).max(100_000),
  }).strict()).max(8),
  elapsedMs: boundedMsSchema,
}).strict();

const nativeHelperResponseEnvelopeSchema = z.discriminatedUnion("ok", [
  z.object({
    ...helperEnvelope,
    ok: z.literal(true),
    result: nativeHelperResultSchema,
  }).strict(),
  z.object({
    ...helperEnvelope,
    ok: z.literal(false),
    error: z.object({
      code: z.enum(["invalid_request", "unsupported", "failed"]),
      message: z.string().min(1).max(512),
      reason: nativeHelperFocusFailureReasonSchema.optional(),
      systemCode: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
      windowEvidence: nativeHelperCursorWindowEvidenceSchema.optional(),
      tabHitEvidence: nativeHelperCursorTabHitEvidenceSchema.optional(),
      tabStripEvidence: nativeHelperCursorTabStripEvidenceSchema.optional(),
      retriedAfter: nativeHelperRetriedAfterSchema.optional(),
    }).strict()
      .refine(error => !error.windowEvidence || cursorWindowBindingReasons.has(error.reason ?? ""))
      .refine(error => !error.tabHitEvidence || cursorTabHitReasons.has(error.reason ?? ""))
      .refine(error => !error.tabStripEvidence || cursorTabStripReasons.has(error.reason ?? "")),
  }).strict(),
]);

export const nativeHelperResponseSchema = z.union([
  nativeHelperResponseEnvelopeSchema,
  z.union([
    z.object({
      version: z.literal(PROTOCOL_VERSION),
      type: z.literal("event"),
      event: z.literal("activate_pill"),
      sessionId: z.string().min(1).max(128),
      activatedAt: z.number().nonnegative().max(8_640_000_000_000_000).optional(),
      intent: z.enum(["standard", "chat", "dismiss"]).optional(),
    }).strict(),
    z.object({
      version: z.literal(PROTOCOL_VERSION),
      type: z.literal("event"),
      event: z.enum(["open_sessions", "toggle_sessions", "open_settings", "refresh_usage"]),
    }).strict(),
    z.object({
      version: z.literal(PROTOCOL_VERSION),
      type: z.literal("event"),
      event: z.literal("notification_permission"),
      status: nativeHelperNotificationPermissionSchema,
    }).strict(),
    z.object({
      version: z.literal(PROTOCOL_VERSION),
      type: z.literal("event"),
      event: z.literal("notification_action"),
      action: z.literal("activate"),
      sessionId: z.string().min(1).max(512),
    }).strict(),
    z.object({
      version: z.literal(PROTOCOL_VERSION),
      type: z.literal("event"),
      event: z.literal("notification_action"),
      action: z.enum(["approve", "deny"]),
      sessionId: z.string().min(1).max(512),
      toolUseId: z.string().min(1).max(512),
    }).strict(),
  ]),
]);

export type AgentConnection = z.infer<typeof agentConnectionSchema>;
export type AppSettings = z.infer<typeof appSettingsSchema>;
export type AppSettingsPatch = z.infer<typeof appSettingsPatchSchema>;
export type ChatCapabilities = z.infer<typeof chatCapabilitiesSchema>;
export type ChatSettingsValues = z.infer<typeof chatSettingsValuesSchema>;
export type ChatSettings = z.infer<typeof chatSettingsSchema>;
export type ChatSettingsPatch = z.infer<typeof chatSettingsPatchSchema>;
export type ChatSettingsUpdate = z.infer<typeof chatSettingsUpdateSchema>;
export type ChatUsageGlance = z.infer<typeof chatUsageGlanceSchema>;
export type ChatSlashCommand = z.infer<typeof chatSlashCommandSchema>;
export type ChatCommands = z.infer<typeof chatCommandsSchema>;
export type ChatImage = z.infer<typeof chatImageSchema>;
export type ChatItem = z.infer<typeof chatItemSchema>;
export type ChatMetadata = z.infer<typeof chatMetadataSchema>;
export type ChatPage = z.infer<typeof chatPageSchema>;
export type ChatPendingAction = z.infer<typeof chatPendingActionSchema>;
export type ChatVisibility = z.infer<typeof chatVisibilitySchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type DaemonError = z.infer<typeof daemonErrorSchema>;
export type HookEvent = z.infer<typeof hookEventSchema>;
export type NativeHelperCursorClaudeTabTarget = z.infer<typeof nativeHelperCursorClaudeTabTargetSchema>;
export type NativeHelperFocusTarget = z.infer<typeof nativeHelperFocusTargetSchema>;
export type NativeHelperCodexThreadTarget = z.infer<typeof nativeHelperCodexThreadTargetSchema>;
export type NativeHelperClaudeAttachTarget = z.infer<typeof nativeHelperClaudeAttachTargetSchema>;
export type NativeHelperGhosttyResumeTarget = z.infer<typeof nativeHelperGhosttyResumeTargetSchema>;
export type NativeHelperGhosttyResumeDispatch = z.infer<typeof nativeHelperGhosttyResumeDispatchSchema>;
export type NativeHelperProcessProvenanceTarget = z.infer<typeof nativeHelperProcessProvenanceTargetSchema>;
export type NativeHelperProcessProvenance = z.infer<typeof nativeHelperProcessProvenanceSchema>;
export type NativeHelperProcessProvenanceResult = z.infer<typeof nativeHelperProcessProvenanceResultSchema>;
export type NativeHelperNotificationPermission = z.infer<
  typeof nativeHelperNotificationPermissionSchema
>;
export type NativeHelperNotification = z.infer<typeof nativeHelperNotificationSchema>;
export type NativeHelperPiRestorationCandidate = z.infer<
  typeof nativeHelperPiRestorationCandidateSchema
>;
export type NativeHelperPiRestorationUpdate = z.infer<
  typeof nativeHelperPiRestorationUpdateSchema
>;
export type NativeHelperTerminalTarget = z.infer<typeof nativeHelperTerminalTargetSchema>;
export type NativeHelperGhosttyTerminalView = z.infer<typeof nativeHelperGhosttyTerminalViewSchema>;
export type NativeHelperGhosttyBinding = z.infer<typeof nativeHelperGhosttyBindingSchema>;
export type NativeHelperProcessIdentity = z.infer<typeof nativeHelperProcessIdentitySchema>;
export type NativeServicesState = z.infer<typeof nativeServicesStateSchema>;
export type NativeHelperPill = z.infer<typeof nativeHelperPillSchema>;
export type NativeHelperUsageGlance = z.infer<typeof nativeHelperUsageGlanceSchema>;
export type NativeHelperRequest = z.infer<typeof nativeHelperRequestSchema>;
export type NativeHelperResponse = z.infer<typeof nativeHelperResponseSchema>;
export type NativeHelperScreen = z.infer<typeof nativeHelperScreenSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type SessionSection = z.infer<typeof sessionSectionSchema>;
export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;
export type SessionHistoryPage = z.infer<typeof sessionHistoryPageSchema>;
export type SessionSummary = z.infer<typeof sessionSummarySchema>;
export type HistoryRepairSelection = z.infer<typeof historyRepairSelectionSchema>;
export type SessionAttentionTier = z.infer<typeof sessionAttentionTierSchema>;
export type SessionClass = z.infer<typeof sessionClassSchema>;
export type SessionResumeState = z.infer<typeof sessionResumeStateSchema>;
export type SessionConversationState = z.infer<typeof sessionConversationStateSchema>;
export type SessionTurnState = z.infer<typeof sessionTurnStateSchema>;
export type SessionRouteState = z.infer<typeof sessionRouteStateSchema>;
export type SessionRouteOwnership = z.infer<typeof sessionRouteOwnershipSchema>;
export type SessionUnavailableReason = z.infer<typeof sessionUnavailableReasonSchema>;
export type SessionState = z.infer<typeof sessionStateSchema>;
export type SessionLifecycleStatus = z.infer<typeof sessionLifecycleStatusSchema>;
export type SessionLifecycleTone = z.infer<typeof sessionLifecycleToneSchema>;
export type SessionPresence = z.infer<typeof sessionPresenceSchema>;
export type SessionPresenceState = z.infer<typeof sessionPresenceStateSchema>;
export type SessionPresenceEvidence = z.infer<typeof sessionPresenceEvidenceSchema>;
export type SessionAttention = z.infer<typeof sessionAttentionSchema>;

/**
 * Normal launcher surfaces are Open-only. Explicit Resume remains a separate
 * Sessions action and never grants an ordinary launcher result or pill.
 */
export function sessionHasUsableOriginalAppOpen(
  session: Pick<SessionSummary, "canOpenOwner">,
): boolean {
  return session.canOpenOwner;
}

/**
 * Sessions rows need a user-invokable path. A supported explicit Resume is
 * valid even without a live Open route; a verified current request remains
 * visible in Needs you so its safe existing response actions are reachable.
 * Chat readability, lifecycle, and retained metadata do not grant visibility.
 */
export function sessionHasUsableSessionResult(
  session: Pick<SessionSummary, "canOpenOwner" | "resumeState" | "attention">,
): boolean {
  return sessionHasUsableOriginalAppOpen(session)
    || session.resumeState === "eligible"
    || session.resumeState === "reopening"
    || session.resumeState === "uncertain"
    || session.attention?.evidence === "current";
}

export type SessionAttentionPresentation = {
  kind: SessionAttention["kind"];
  evidence: SessionAttention["evidence"];
  label: string;
  tone: SessionLifecycleTone;
};
export type SessionLifecyclePresentation = {
  status: SessionLifecycleStatus;
  label: string;
  tone: SessionLifecycleTone;
  attention?: SessionAttentionPresentation;
};

export type SessionPresenceProjection = {
  hasExplicitPresence: boolean;
  sessions: SessionSummary[];
};

/**
 * Keep a mixed snapshot truthful at presentation boundaries while adapters
 * migrate to explicit presence. A snapshot with no presence remains legacy;
 * once any row is explicit, an unconverted row is unavailable rather than
 * inheriting a possibly stale lifecycle section.
 */
export function sessionPresenceProjection(
  sessions: readonly SessionSummary[],
): SessionPresenceProjection {
  const hasExplicitPresence = sessions.some(({ presence }) => presence !== undefined);
  return {
    hasExplicitPresence,
    sessions: hasExplicitPresence
      ? sessions.map((session) => session.presence ? session : {
        ...session,
        presence: {
          state: "unknown" as const,
          evidence: "unavailable" as const,
          observedAt: session.updatedAt,
        },
      })
      : [...sessions],
  };
}

/**
 * A reviewed Ready conversation becomes inactive only after the shared
 * semantic inactivity ceiling. Placement and unopened completion attention
 * remain independent from this presentation-only tone change.
 */
export function sessionIsInactive(
  session: Pick<SessionSummary, "section" | "sessionState" | "lifecycleStatus" | "presence" | "completionUnseen" | "updatedAt">,
  now: Date | number = Date.now(),
): boolean {
  if (session.completionUnseen === true
    || sessionLifecyclePresentation(session).status !== "ready") return false;
  const activityAt = Date.parse(session.updatedAt);
  const nowMs = typeof now === "number" ? now : now.valueOf();
  return Number.isFinite(activityAt) && Number.isFinite(nowMs)
    && nowMs - activityAt >= TRANSCRIPT_STALE_CEILING_MS;
}

function isSavedPresenceEvidence(
  presence: SessionPresence | undefined,
): boolean {
  return presence?.state === "unknown"
    && (presence.evidence === "catalog" || presence.evidence === "authoritative_inventory");
}

/**
 * Resolve lifecycle meaning once for every presentation surface.
 *
 * Attention tier and section control placement and ordering. They do not
 * replace provider evidence: an open Ready conversation remains Ready even
 * when an older completion is placed in History.
 */
export function sessionLifecyclePresentation(
  session: Pick<SessionSummary, "section" | "sessionState" | "lifecycleStatus" | "presence" | "attention">,
): SessionLifecyclePresentation {
  const attention = sessionAttentionPresentation(session.attention);
  const hasLastKnownAttention = attention?.evidence === "last_known";
  const withAttention = (
    presentation: SessionLifecyclePresentation,
  ): SessionLifecyclePresentation => attention ? { ...presentation, attention } : presentation;
  // Presence is authoritative for placement, but turn evidence remains an
  // independent status. A temporary unavailable read must not erase a known
  // turn from the retained record; callers use the neutral unavailable status
  // here while keeping the underlying turn in sessionState.
  if (session.presence) {
    if (session.presence.state === "unknown") {
      if (isSavedPresenceEvidence(session.presence) && attention?.evidence !== "current") {
        return withAttention(lifecycle("saved", "Saved", "neutral"));
      }
      return withAttention(attention?.evidence === "current"
        ? lifecycle("needs_you", "Needs you", "attention")
        : lifecycle("unavailable", "Status unavailable", "neutral"));
    }
    if (session.presence.state === "closed") {
      // A stale turn cannot make a confirmed closed conversation look live.
      // History may still retain that turn as last-known attention context.
      return withAttention(lifecycle("closed", "Closed", "neutral"));
    }
    const turn = session.sessionState?.turn;
    if (attention?.evidence === "current") {
      return withAttention(lifecycle("needs_you", "Needs you", "attention"));
    }
    if (turn === "needs_you" && !hasLastKnownAttention) {
      return withAttention(lifecycle("needs_you", "Needs you", "attention"));
    }
    if (turn === "working") return withAttention(lifecycle("working", "Working", "working"));
    if (turn === "ready") return withAttention(lifecycle("ready", "Ready", "ready"));
    // A migrated provider may have explicit presence before it has supplied
    // turn evidence. Do not manufacture Working or Ready from presence.
    return withAttention(lifecycle("unavailable", "Status unavailable", "neutral"));
  }

  if (attention?.evidence === "current") {
    return withAttention(lifecycle("needs_you", "Needs you", "attention"));
  }

  if (session.lifecycleStatus) {
    switch (session.lifecycleStatus) {
      case "needs_you":
        return withAttention(hasLastKnownAttention
          ? lifecycle("unavailable", "Status unavailable", "neutral")
          : lifecycle("needs_you", "Needs you", "attention"));
      case "ready": return withAttention(lifecycle("ready", "Ready", "ready"));
      case "working": return withAttention(lifecycle("working", "Working", "working"));
      case "saved": return withAttention(lifecycle("saved", "Saved", "neutral"));
      case "closed": return withAttention(lifecycle("closed", "Closed", "neutral"));
      case "unavailable": return withAttention(lifecycle("unavailable", "Status unavailable", "neutral"));
      case "historical": return withAttention(lifecycle("historical", "Historical", "neutral"));
    }
  }

  const state = session.sessionState;
  if (state) {
    if (state.conversation === "archived") return withAttention(lifecycle("closed", "Closed", "neutral"));
    if (state.turn === "needs_you" && !hasLastKnownAttention) {
      return withAttention(lifecycle("needs_you", "Needs you", "attention"));
    }
    if (state.turn === "working") return withAttention(lifecycle("working", "Working", "working"));
    if (state.conversation === "open" && state.turn === "ready") {
      return withAttention(lifecycle("ready", "Ready", "ready"));
    }
    if (state.conversation === "unknown" || state.turn === "unknown") {
      return withAttention(lifecycle("unavailable", "Status unavailable", "neutral"));
    }
  }

  switch (session.section) {
    case "needs_you":
      return withAttention(hasLastKnownAttention
        ? lifecycle("unavailable", "Status unavailable", "neutral")
        : lifecycle("needs_you", "Needs you", "attention"));
    case "working": return withAttention(lifecycle("working", "Working", "working"));
    case "ready": return withAttention(lifecycle("ready", "Ready", "ready"));
    case "history": return withAttention(lifecycle("historical", "Historical", "neutral"));
  }
}

export type SessionPresenceGroup = "current" | "unavailable" | "history";
export type SessionPresenceSubgroup = Extract<SessionSection, "needs_you" | "working" | "ready">;
export type SessionPresencePresentation = {
  group: SessionPresenceGroup;
  subgroup?: SessionPresenceSubgroup;
  status: SessionLifecycleStatus;
  label: string;
  tone: SessionLifecycleTone;
  attention?: SessionAttentionPresentation;
};

/**
 * Resolve Sessions placement from explicit runtime presence while preserving
 * turn meaning as a separate fact. Rows without presence use the historical
 * section/lifecycle projection until their adapter is migrated.
 */
export function sessionPresencePresentation(
  session: Pick<SessionSummary, "section" | "sessionState" | "lifecycleStatus" | "presence" | "attention">,
): SessionPresencePresentation {
  const lifecycle = sessionLifecyclePresentation(session);
  const savedEvidence = isSavedPresenceEvidence(session.presence);
  const turn = session.sessionState?.turn;
  const subgroup: SessionPresenceSubgroup | undefined = session.presence?.state === "closed"
    ? undefined : lifecycle.attention?.evidence === "current"
      ? "needs_you" : turn === "needs_you"
    && lifecycle.attention?.evidence !== "last_known" ? "needs_you"
    : turn === "working" || turn === "ready" ? turn
    : lifecycle.status === "needs_you" || lifecycle.status === "working" || lifecycle.status === "ready"
      ? lifecycle.status : undefined;

  switch (session.presence?.state) {
    case "open":
      return {
        group: "current",
        ...(subgroup ? { subgroup } : {}),
        status: lifecycle.status,
        label: lifecycle.label,
        tone: lifecycle.tone,
        ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
      };
    case "closed":
      return {
        group: "history",
        status: lifecycle.status,
        label: lifecycle.label,
        tone: lifecycle.tone,
        ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
      };
    case "unknown":
      if (lifecycle.attention?.evidence === "current") {
        return {
          group: "current",
          subgroup: "needs_you",
          status: lifecycle.status,
          label: lifecycle.label,
          tone: lifecycle.tone,
          ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
        };
      }
      if (savedEvidence) {
        return {
          group: "history",
          status: lifecycle.status,
          label: lifecycle.label,
          tone: lifecycle.tone,
          ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
        };
      }
      return {
        group: "unavailable",
        ...(subgroup ? { subgroup } : {}),
        status: lifecycle.status,
        label: lifecycle.label,
        tone: lifecycle.tone,
        ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
      };
    default:
      return {
        group: session.section === "history" ? "history" : "current",
        ...(session.section === "history"
          ? {}
          : { subgroup: subgroup ?? session.section }),
        status: lifecycle.status,
        label: lifecycle.label,
        tone: lifecycle.tone,
        ...(lifecycle.attention ? { attention: lifecycle.attention } : {}),
      };
  }
}

const savedSubtitleBoilerplate = new Set([
  "check claude for current status",
  "closed terminal conversation",
  "cursor history · opens workspace",
  "from cursor history",
  "from pi history",
  "historical provider record",
  "auggie session hosted by zed",
  "claude code session hosted by zed",
  "codex session hosted by zed",
  "cursor session hosted by zed",
  "pi session hosted by zed",
]);

/**
 * Return context that remains truthful for a Saved row. Provider turn labels
 * describe the last observed turn, not current activity, once live presence
 * is unknown; a project path is the safe fallback when no useful preview was
 * retained.
 */
export function sessionSavedSubtitle(
  session: Pick<SessionSummary, "subtitle" | "cwd">,
): string {
  const subtitle = session.subtitle.trim();
  const turnCopy = subtitle.replace(/^Managed by [^·]+ · /i, "").trim();
  const isUnqualifiedTurnCopy = /^(?:ready(?: to continue)?(?: in [^·]+)?|working(?: in [^·]+)?|in progress(?: in [^·]+)?|(?:agent|claude code) is working(?: in [^·]+)?)$/i.test(turnCopy)
    || savedSubtitleBoilerplate.has(turnCopy.toLowerCase());
  if (subtitle && !isUnqualifiedTurnCopy) {
    return subtitle;
  }
  return session.cwd;
}

function sessionAttentionPresentation(
  attention: SessionAttention | undefined,
): SessionAttentionPresentation | undefined {
  if (!attention) return undefined;
  const current = attention.evidence === "current";
  return {
    kind: attention.kind,
    evidence: attention.evidence,
    label: current ? "Needs you" : "Last known: Needs you",
    tone: current ? "attention" : "neutral",
  };
}

function lifecycle(
  status: SessionLifecycleStatus,
  label: string,
  tone: SessionLifecycleTone,
): SessionLifecyclePresentation {
  return { status, label, tone };
}

export * from "./transcript-phase.js";
export * from "./duration.js";
