import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NativeHelperFocusTarget } from "@agent-visor/protocol";
import type {
  DiscoveredProviderSession,
  ProviderAdapter,
  ProviderDiscoveryAuthority,
} from "../sessions.js";
import type { ProcessRecord, ProviderEnvironment } from "./environment.js";
import { applicationTargetForProcess, isRecord, iso } from "./shared.js";

export type AntigravityDataPaths = {
  readonly root: string;
  readonly summaryDatabase: string;
  readonly annotationsDirectory: string;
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

const AUTOMATION_SOURCE_PATTERN = /(?:^|_)(?:AUTO_CASCADE|AUTOMATION|SCHEDULED?|ASYNC)(?:_|$)/i;

export function antigravityDesktopPaths(home: string): AntigravityDataPaths {
  const root = path.join(home, ".gemini", "antigravity");
  return {
    root,
    summaryDatabase: path.join(root, "conversation_summaries.db"),
    annotationsDirectory: path.join(root, "annotations"),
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

export class AntigravityProvider implements ProviderAdapter {
  readonly id = "antigravity" as const;
  private lastDiscoveryAuthority: ProviderDiscoveryAuthority = "authoritative";
  private lastGoodSessions: DiscoveredProviderSession[] = [];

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

      const isActive = runtime.running && ACTIVE_RUN_STATUSES.has(text(row.status));
      const updatedAt = parseTimestamp(row.last_modified_time)
        ?? parseTimestamp(row.last_user_input_time)
        ?? (isActive ? nowDate : undefined);
      if (!updatedAt) continue;

      const automation = isAutomationConversation(sourceText, rawSummary.trajectorySource);
      if (automation && nowMs - updatedAt.valueOf() > this.environment.observedWindowMs) {
        continue;
      }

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
        subtitle: isActive ? "Working in Antigravity" : "Ready to continue in Antigravity",
        ...(workspace.project ? { project: workspace.project } : {}),
        ...(workspace.cwd ? { cwd: workspace.cwd } : {}),
        owner: runtime.owner,
        section: isActive ? "working" : "history",
        updatedAt: iso(updatedAt),
        canOpenOwner: controlTarget !== undefined,
        sessionClass: automation ? "automation" : "interactive",
        conversationState: isActive ? "open" : "unknown",
        turnState: isActive ? "working" : "ready",
        presence: {
          state: isActive ? "open" : "unknown",
          evidence: isActive ? "runtime" : "catalog",
          observedAt,
        },
        ...(controlTarget ? { controlTarget } : {}),
      });
    }
    this.lastGoodSessions = structuredClone(sessions);
    return sessions;
  }
}

function unavailablePresence(
  session: DiscoveredProviderSession,
  observedAt: string,
): DiscoveredProviderSession {
  return {
    ...session,
    presence: {
      state: "unknown",
      evidence: "unavailable",
      observedAt,
    },
  };
}

type DecodedRawSummary = {
  trajectorySource?: number;
  trajectoryType?: number;
};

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
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return {};
  const buffer = Buffer.from(hex, "hex");
  const result: DecodedRawSummary = {};
  let offset = 0;

  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    if (!tag) return {};
    offset = tag.nextOffset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0) return {};

    if (wireType === 0) {
      const value = readVarint(buffer, offset);
      if (!value) return {};
      offset = value.nextOffset;
      if (fieldNumber === 20) result.trajectorySource = Number(value.value);
      else if (fieldNumber === 22) result.trajectoryType = Number(value.value);
    } else if (wireType === 1) {
      if (offset + 8 > buffer.length) return {};
      offset += 8;
    } else if (wireType === 2) {
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length - length.nextOffset)) return {};
      offset = length.nextOffset + Number(length.value);
    } else if (wireType === 5) {
      if (offset + 4 > buffer.length) return {};
      offset += 4;
    } else {
      return {};
    }
  }

  return result;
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
  if (!isSafeAnnotationId(conversationId)) return undefined;
  const content = await environment.read(
    path.join(annotationsDirectory, `${conversationId}.pbtxt`),
    64 * 1_024,
  );
  if (content === undefined) return undefined;
  return parseAnnotationPbtxt(content);
}

function isSafeAnnotationId(id: string): boolean {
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
      const value = peek();
      if (value?.kind === "atom") {
        next();
        if (value.value === "true" || value.value === "1") result.archived = true;
        else if (value.value === "false" || value.value === "0") result.archived = false;
      } else {
        skipValue();
      }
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
