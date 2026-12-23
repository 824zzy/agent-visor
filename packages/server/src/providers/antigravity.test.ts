import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AntigravityProvider } from "./antigravity.js";
import {
  LiveProviderEnvironment,
  type FileStamp,
  type ProcessRecord,
  type ProviderEnvironment,
} from "./environment.js";
import { liveProviders } from "./index.js";
import { startHookSocket } from "../hook-socket.js";
import { SessionRepository } from "../sessions.js";
import { activateMenuPill, menuPresentation } from "../menu.js";
import { DesktopSessionNavigation } from "../desktop-navigation.js";
import { NativeSessionControls } from "../session-controls.js";
import { FakeNativeHelper } from "../native-helper.js";
import { switcherResults, switcherRow } from "../../../app/src/switcher-model.js";

const home = "/Users/me";
const antigravityDatabase = `${home}/.gemini/antigravity/conversation_summaries.db`;
const now = new Date("2026-12-19T08:00:00.000Z");

const runningAntigravityProcesses: ProcessRecord[] = [
  {
    pid: 78,
    parentPID: 77,
    command: "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper",
    arguments: "Antigravity Helper --type=renderer",
  },
  {
    pid: 79,
    parentPID: 77,
    command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
    arguments: "language_server --stdio",
  },
  {
    pid: 77,
    parentPID: 1,
    command: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
    arguments: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
  },
];

class AntigravityFixtureEnvironment implements ProviderEnvironment {
  readonly home = home;
  readonly observedWindowMs = 42 * 60 * 60 * 1_000;
  currentNow = now;
  processRows: ProcessRecord[] = [...runningAntigravityProcesses];
  directories = new Map<string, string[]>();
  stamps = new Map<string, FileStamp>([
    [antigravityDatabase, { modifiedAt: now, size: 4_096 }],
  ]);
  files = new Map<string, string>();
  headTails = new Map<string, { head: string; tail: string }>();
  sqliteRows = new Map<string, unknown[]>();
  sqliteError?: Error;

  now(): Date { return this.currentNow; }
  async processes(): Promise<ProcessRecord[]> { return this.processRows; }
  async cwd(): Promise<string | undefined> { return undefined; }
  async processStartedAt(): Promise<Date | undefined> { return undefined; }
  async directory(target: string): Promise<string[]> { return this.directories.get(target) ?? []; }
  async isDirectory(target: string): Promise<boolean> { return this.directories.has(target); }
  async stamp(target: string): Promise<FileStamp | undefined> { return this.stamps.get(target); }
  async read(target: string): Promise<string | undefined> { return this.files.get(target); }
  async readHeadTail(target: string): Promise<{ head: string; tail: string } | undefined> {
    return this.headTails.get(target);
  }
  async scanLinePrefixes(): Promise<number> { return 0; }
  async sqlite(database: string): Promise<unknown[]> {
    if (this.sqliteError) throw this.sqliteError;
    return this.sqliteRows.get(database) ?? [];
  }
}

function summaryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversation_id: "conv-1",
    title: "Refactor discovery pipeline",
    status: "CASCADE_RUN_STATUS_IDLE",
    source: "",
    workspace_uris: JSON.stringify(["file:///Users/me/Code/agent-visor"]),
    last_modified_time: "2026-12-19 07:58:00.000000+00:00",
    parent_conversation_id: "",
    nesting_depth: 0,
    killed: 0,
    agent_name: "",
    not_fully_idle: 0,
    raw_summary_hex: "",
    fts_archived: 0,
    ...overrides,
  };
}

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return bytes;
}

type WaitingStepFixture =
  | { stepType?: number; stepIndex?: number; status?: number }
  | { rawBytes: number[] };

function encodeWaitingStepBytes(entry: WaitingStepFixture): number[] {
  if ("rawBytes" in entry) return entry.rawBytes;
  const stepBytes: number[] = [];
  if (entry.stepType !== undefined) {
    stepBytes.push((1 << 3) | 0, ...encodeVarint(entry.stepType));
  }
  if (entry.status !== undefined) {
    stepBytes.push((4 << 3) | 0, ...encodeVarint(entry.status));
  }
  const wrapper: number[] = [];
  if (stepBytes.length > 0) {
    wrapper.push((1 << 3) | 2, ...encodeVarint(stepBytes.length), ...stepBytes);
  }
  if (entry.stepIndex !== undefined) {
    wrapper.push((2 << 3) | 0, ...encodeVarint(entry.stepIndex));
  }
  return wrapper;
}

function encodeRawSummaryHex(fields: {
  summary?: string;
  waitingSteps?: WaitingStepFixture[];
  source?: number;
  trajectoryType?: number;
}): string {
  const bytes: number[] = [];
  if (fields.summary !== undefined) {
    const encoded = Buffer.from(fields.summary, "utf8");
    bytes.push((1 << 3) | 2, ...encodeVarint(encoded.length), ...encoded);
  }
  for (const waiting of fields.waitingSteps ?? []) {
    const payload = encodeWaitingStepBytes(waiting);
    bytes.push((8 << 3) | 2, ...encodeVarint(payload.length), ...payload);
  }
  if (fields.source !== undefined) {
    bytes.push(...encodeVarint((20 << 3) | 0), ...encodeVarint(fields.source));
  }
  if (fields.trajectoryType !== undefined) {
    bytes.push(...encodeVarint((22 << 3) | 0), ...encodeVarint(fields.trajectoryType));
  }
  return Buffer.from(bytes).toString("hex").toUpperCase();
}

describe("Antigravity Desktop connector", () => {
  it("registers Antigravity as a live provider", () => {
    expect(liveProviders(home).map((provider) => provider.id)).toContain("antigravity");
  });

  it("discovers Working and Saved chats, renders hover cards and Quick Switcher rows, and focuses the running app", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-idle.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:20:00.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-running",
        title: "Build Antigravity provider",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "ag-busy",
        title: "Investigate WAL reader",
        status: "CASCADE_RUN_STATUS_BUSY",
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "ag-canceling",
        title: "Cancel long search",
        status: "CASCADE_RUN_STATUS_CANCELING",
        last_modified_time: "2026-12-19 07:57:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "ag-idle",
        title: "Review domain glossary",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:15:00.000000+00:00",
      }),
    ]);

    const helper = new FakeNativeHelper();
    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    repository.setControls(new NativeSessionControls(helper));

    const snapshot = await repository.refresh();
    expect(snapshot.sessions).toHaveLength(4);

    for (const id of ["ag-running", "ag-busy", "ag-canceling"]) {
      expect(snapshot.sessions.find((session) => session.id === id)).toMatchObject({
        id,
        source: "Antigravity",
        owner: "Antigravity",
        project: "agent-visor",
        cwd: "/Users/me/Code/agent-visor",
        section: "working",
        lifecycleStatus: "working",
        presence: { state: "open", evidence: "runtime" },
        sessionState: { conversation: "open", turn: "working" },
        canOpenOwner: true,
      });
    }

    const idleSession = snapshot.sessions.find((session) => session.id === "ag-idle")!;
    expect(idleSession).toMatchObject({
      id: "ag-idle",
      title: "Review domain glossary",
      source: "Antigravity",
      owner: "Antigravity",
      project: "agent-visor",
      cwd: "/Users/me/Code/agent-visor",
      section: "history",
      lifecycleStatus: "saved",
      presence: { state: "unknown", evidence: "catalog" },
      sessionState: { conversation: "unknown", turn: "ready" },
      canOpenOwner: true,
    });

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id)).toEqual([
      "ag-running",
      "ag-busy",
      "ag-canceling",
      "ag-idle",
    ]);
    expect(menu.pills[0]).toMatchObject({
      id: "ag-running",
      title: "Build Antigravity provider",
      source: "Antigravity",
      project: "agent-visor",
      phase: "working",
      lifecycleStatus: "working",
      inspector: {
        status: "Working",
        runtimeItems: ["Antigravity"],
        detailRows: [],
        projectPath: "/Users/me/Code/agent-visor",
        activityAt: "2026-12-19T07:59:00.000Z",
      },
    });
    expect(menu.pills[3]).toMatchObject({
      id: "ag-idle",
      title: "Review domain glossary",
      source: "Antigravity",
      project: "agent-visor",
      phase: "history",
      lifecycleStatus: "saved",
      inspector: {
        status: "Saved",
        runtimeItems: ["Antigravity"],
        detailRows: [],
        projectPath: "/Users/me/Code/agent-visor",
        activityAt: "2026-12-19T07:15:00.000Z",
      },
    });

    // Quick Switcher search by title, source, and project
    expect(switcherResults(snapshot.sessions, "glossary", now).map((s) => s.id)).toEqual(["ag-idle"]);
    expect(switcherResults(snapshot.sessions, "Antigravity", now)).toHaveLength(4);
    expect(switcherResults(snapshot.sessions, "agent-visor", now)).toHaveLength(4);

    expect(switcherRow(idleSession, now)).toMatchObject({
      id: "ag-idle",
      title: "Review domain glossary",
      statusLabel: "Saved",
      tone: "neutral",
      canOpen: true,
      meta: "Saved · Antigravity · agent-visor · 45m",
    });

    // Clicking a pill routes to conversation-level focus on the running Antigravity GUI process
    const dispatched: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-running" },
      repository,
      (message) => dispatched.push(message),
    );
    expect(dispatched).toEqual([]);
    expect(helper.antigravityConversationRequests).toEqual([
      {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "ag-running",
        projectName: "agent-visor",
      },
    ]);
    expect(helper.focusRequests).toEqual([]);
  });

  it("formats 0-folder personal chats, decoded 1-folder workspaces, and multi-folder workspaces cleanly", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/multi-folder.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:55:00.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "personal-empty",
        title: "Plan weekend trip",
        status: "CASCADE_RUN_STATUS_RUNNING",
        workspace_uris: "",
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "personal-array",
        title: "Draft grocery list",
        status: "CASCADE_RUN_STATUS_IDLE",
        workspace_uris: "[]",
        last_modified_time: "2026-12-19 07:56:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "encoded-single",
        title: "Fix URI decoding",
        status: "CASCADE_RUN_STATUS_IDLE",
        workspace_uris: JSON.stringify(["file:///Users/me/My%20Projects/agent-visor/"]),
        last_modified_time: "2026-12-19 07:55:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "multi-folder",
        title: "Coordinate cross-repo change",
        status: "CASCADE_RUN_STATUS_IDLE",
        workspace_uris: JSON.stringify([
          "file:///Users/me/Code/agent-visor",
          "file:///Users/me/Code/docs",
          "file:///Users/me/Code/infra",
        ]),
        last_modified_time: "2026-12-19 07:54:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "invalid-uri",
        title: "Fallback personal chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        workspace_uris: "not-valid-json",
        last_modified_time: "2026-12-19 07:53:00.000000+00:00",
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    const personal = byID.get("personal-empty")!;
    expect(personal.cwd).toBeUndefined();
    expect(personal.project).toBeUndefined();
    expect(byID.get("personal-array")!.cwd).toBeUndefined();
    expect(byID.get("personal-array")!.project).toBeUndefined();
    expect(byID.get("invalid-uri")!.cwd).toBeUndefined();
    expect(byID.get("invalid-uri")!.project).toBeUndefined();

    expect(byID.get("encoded-single")).toMatchObject({
      cwd: "/Users/me/My Projects/agent-visor",
      project: "agent-visor",
    });

    const multi = byID.get("multi-folder")!;
    expect(multi).toMatchObject({
      cwd: "/Users/me/Code/agent-visor",
      project: "agent-visor +2",
    });

    const menu = menuPresentation(snapshot, [], now.valueOf());
    const personalPill = menu.pills.find((pill) => pill.id === "personal-empty")!;
    expect(personalPill.project).toBeUndefined();
    expect(personalPill.inspector.projectPath).toBeUndefined();
    expect(personalPill.accessibilityLabel).toBe("Plan weekend trip, Working, Antigravity");

    expect(switcherRow(personal, now)).toMatchObject({
      meta: "Working · Antigravity · 2m",
    });
    expect(switcherRow(multi, now)).toMatchObject({
      meta: "Ready · Antigravity · agent-visor +2 · 6m",
    });
    expect(switcherResults(snapshot.sessions, "weekend", now).map((s) => s.id)).toEqual(["personal-empty"]);
    expect(switcherResults(snapshot.sessions, "Antigravity", now)).toHaveLength(5);

    // Conversation focus targets omit projectName for personal chats and use primary folder name for multi-folder chats.
    const discovered = await new AntigravityProvider(environment).discover();
    const controlByID = new Map(discovered.map((item) => [item.id, item.controlTarget]));
    expect(controlByID.get("personal-empty")).toEqual({
      kind: "antigravity_conversation",
      target: {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "personal-empty",
      },
    });
    expect(controlByID.get("encoded-single")).toEqual({
      kind: "antigravity_conversation",
      target: {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "encoded-single",
        projectName: "agent-visor",
      },
    });
    expect(controlByID.get("multi-folder")).toEqual({
      kind: "antigravity_conversation",
      target: {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "multi-folder",
        projectName: "agent-visor",
      },
    });
  });

  it("parses .pbtxt annotations structurally for custom titles and archive status with FTS fallback", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const annotationsDir = `${home}/.gemini/antigravity/annotations`;
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "quoted-archived",
        title: "Original SQL title",
        fts_archived: 0,
      }),
      summaryRow({
        conversation_id: "utf8-custom-title",
        title: "Fallback title",
        fts_archived: 0,
      }),
      summaryRow({
        conversation_id: "pbtxt-archived",
        title: "Should hide via pbtxt",
        fts_archived: 0,
      }),
      summaryRow({
        conversation_id: "fts-archived-no-pbtxt",
        title: "Should hide via FTS",
        fts_archived: 1,
      }),
      summaryRow({
        conversation_id: "unarchived-in-pbtxt",
        title: "Restored chat",
        fts_archived: 1,
      }),
      summaryRow({
        conversation_id: "nested-and-comment",
        title: "Nested metadata chat",
        fts_archived: 0,
      }),
    ]);

    environment.files.set(
      `${annotationsDir}/quoted-archived.pbtxt`,
      'title:"Fix \\"archived:true\\" parser" last_user_view_time:{seconds:1797627781 nanos:809000000} permission_preset:AGENT_PERMISSION_PRESET_TURBO',
    );
    environment.files.set(
      `${annotationsDir}/utf8-custom-title.pbtxt`,
      'title: "Design \\342\\200\\224 " "Antigravity"',
    );
    environment.files.set(
      `${annotationsDir}/pbtxt-archived.pbtxt`,
      'title:"Old work" archived:true',
    );
    // fts-archived-no-pbtxt intentionally has no .pbtxt file
    environment.files.set(
      `${annotationsDir}/unarchived-in-pbtxt.pbtxt`,
      'title:"Restored chat" last_user_view_time:{seconds:1797627781}',
    );
    environment.files.set(
      `${annotationsDir}/nested-and-comment.pbtxt`,
      '# archived:true\nnested_meta: { archived: true }\ntitle: "Visible despite nested field"',
    );

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect([...byID.keys()].sort()).toEqual([
      "nested-and-comment",
      "quoted-archived",
      "unarchived-in-pbtxt",
      "utf8-custom-title",
    ]);
    expect(byID.get("quoted-archived")!.title).toBe('Fix "archived:true" parser');
    expect(byID.get("utf8-custom-title")!.title).toBe("Design — Antigravity");
    expect(byID.get("nested-and-comment")!.title).toBe("Visible despite nested field");
  });

  it("distinguishes CLI source 17 from trajectory type 17 and keeps untitled desktop chats", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "cli-proto",
        title: "Background job",
        raw_summary_hex: encodeRawSummaryHex({ source: 17, trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "desktop",
        title: "",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 17 }),
      }),
    ]);
    const sessions = await new AntigravityProvider(environment).discover();
    expect(sessions.map((row) => row.id)).toEqual(["desktop"]);
    expect(sessions[0]?.completionUnseen).toBe(true);
  });

  it("excludes subagents and internal utility trajectories while keeping interactive chats and surviving malformed raw_summary", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const internalTypes = [1, 2, 3, 6, 11, 12, 13, 14, 16, 20, 21, 22, 23];
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "interactive-cascade",
        title: "Interactive Cascade",
        raw_summary_hex: encodeRawSummaryHex({ summary: "Interactive Cascade", source: 1, trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "interactive-unspecified",
        title: "Interactive Unspecified",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 0 }),
      }),
      summaryRow({
        conversation_id: "interactive-legacy",
        title: "Interactive Legacy",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 17 }),
      }),
      summaryRow({
        conversation_id: "interactive-no-blob",
        title: "Interactive No Blob",
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "malformed-blob",
        title: "Malformed Blob Fails Safe",
        raw_summary_hex: "0AFF", // truncated length-delimited field
      }),
      summaryRow({
        conversation_id: "invalid-hex",
        title: "Invalid Hex Fails Safe",
        raw_summary_hex: "ZZZZ",
      }),
      summaryRow({
        conversation_id: "subagent-nested",
        title: "Explorer subagent",
        parent_conversation_id: "interactive-cascade",
        nesting_depth: 1,
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "subagent-parent-link",
        title: "Parent-linked subagent",
        parent_conversation_id: "interactive-cascade",
        nesting_depth: 0,
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "subagent-source-enum",
        title: "Source-enum subagent",
        raw_summary_hex: encodeRawSummaryHex({ source: 16, trajectoryType: 4 }),
      }),
      ...internalTypes.map((trajectoryType) =>
        summaryRow({
          conversation_id: `internal-${trajectoryType}`,
          title: `Internal ${trajectoryType}`,
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType }),
        })),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    expect(snapshot.sessions.map((session) => session.id).sort()).toEqual([
      "interactive-cascade",
      "interactive-legacy",
      "interactive-no-blob",
      "interactive-unspecified",
      "invalid-hex",
      "malformed-blob",
    ]);
  });

  it("classifies scheduled automations within the observed window without menu pills and keeps old interactive chats searchable", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "auto-recent-proto",
        title: "Nightly PR review",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 06:00:00.000000+00:00", // 2h ago (within 42h)
        raw_summary_hex: encodeRawSummaryHex({ source: 6, trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "auto-recent-sql",
        title: "Scheduled triage",
        status: "CASCADE_RUN_STATUS_IDLE",
        source: "AUTO_CASCADE",
        last_modified_time: "2026-12-18 08:00:00.000000+00:00", // 24h ago (within 42h)
      }),
      summaryRow({
        conversation_id: "auto-stale",
        title: "Old automation",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-17 01:00:00.000000+00:00", // 55h ago (> 42h)
        raw_summary_hex: encodeRawSummaryHex({ source: 7, trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "interactive-3d",
        title: "Recent interactive chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-16 08:00:00.000000+00:00", // 3d ago (> 42h, < 7d)
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "interactive-10d",
        title: "Older searchable chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-09 08:00:00.000000+00:00", // 10d ago (> 7d)
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect([...byID.keys()].sort()).toEqual([
      "auto-recent-proto",
      "auto-recent-sql",
      "interactive-10d",
      "interactive-3d",
    ]);
    expect(byID.get("auto-recent-proto")).toMatchObject({ sessionClass: "automation" });
    expect(byID.get("auto-recent-sql")).toMatchObject({ sessionClass: "automation" });
    expect(byID.get("auto-recent-proto")?.completionUnseen).not.toBe(true);

    // Menu bar excludes automations and excludes interactive chats older than 7 days
    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id)).toEqual(["interactive-3d"]);

    // Quick Switcher searches recent automations AND interactive chats older than 7 days
    expect(switcherResults(snapshot.sessions, "Nightly", now).map((s) => s.id)).toEqual(["auto-recent-proto"]);
    expect(switcherResults(snapshot.sessions, "Older searchable", now).map((s) => s.id)).toEqual(["interactive-10d"]);
    expect(switcherResults(snapshot.sessions, "Antigravity", now).map((s) => s.id).sort()).toEqual([
      "auto-recent-proto",
      "auto-recent-sql",
      "interactive-10d",
      "interactive-3d",
    ]);
  });

  it("keeps unknown future trajectory_type values as interactive and classifies legacy automation trajectory_type rows instead of dropping them", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "future-interactive-99",
        title: "Future interactive mode",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 99 }),
      }),
      summaryRow({
        conversation_id: "legacy-auto-sql",
        title: "Legacy auto cascade manager",
        status: "CASCADE_RUN_STATUS_IDLE",
        source: "AUTO_CASCADE_MANAGER",
        last_modified_time: "2026-12-19 07:00:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 5 }),
      }),
      summaryRow({
        conversation_id: "legacy-auto-async-source",
        title: "Legacy async PR review",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:30:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ source: 6, trajectoryType: 18 }),
      }),
      summaryRow({
        conversation_id: "internal-commit-23",
        title: "Internal commit message",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 23 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect([...byID.keys()].sort()).toEqual([
      "future-interactive-99",
      "legacy-auto-async-source",
      "legacy-auto-sql",
    ]);
    expect(byID.get("future-interactive-99")).toMatchObject({
      sessionClass: "interactive",
      section: "working",
      lifecycleStatus: "working",
    });
    expect(byID.get("legacy-auto-sql")).toMatchObject({
      sessionClass: "automation",
    });
    expect(byID.get("legacy-auto-sql")?.completionUnseen).not.toBe(true);
    expect(byID.get("legacy-auto-async-source")).toMatchObject({
      sessionClass: "automation",
    });
    expect(byID.get("legacy-auto-async-source")?.completionUnseen).not.toBe(true);

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id)).toEqual(["future-interactive-99"]);
    expect(switcherResults(snapshot.sessions, "Legacy", now).map((s) => s.id).sort()).toEqual([
      "legacy-auto-async-source",
      "legacy-auto-sql",
    ]);
  });

  it("keeps non-archived chats Saved and launchable when Antigravity.app is closed without using a stale PID", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/saved-idle.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "stale-running",
        title: "Was running before quit",
        status: "CASCADE_RUN_STATUS_RUNNING",
      }),
      summaryRow({
        conversation_id: "saved-idle",
        title: "Finished chat",
        status: "CASCADE_RUN_STATUS_IDLE",
      }),
    ]);

    const helper = new FakeNativeHelper();
    const sentMessages: Array<{ type: string; action: string; application?: string; requestId: string }> = [];
    const desktop = new DesktopSessionNavigation((message) => { sentMessages.push(message); });
    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    repository.setControls(new NativeSessionControls(helper, {
      openURL: (url) => desktop.open(url),
      openApplication: (application) => desktop.openApplication(application),
    }));

    // While Antigravity.app is running, clicks focus the exact conversation on the live PID and do not launch a duplicate instance.
    await repository.refresh();
    const runningEffects: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "stale-running" },
      repository,
      (message) => runningEffects.push(message),
    );
    expect(runningEffects).toEqual([]);
    expect(helper.antigravityConversationRequests).toEqual([
      {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "stale-running",
        projectName: "agent-visor",
      },
    ]);
    expect(helper.focusRequests).toEqual([]);
    expect(sentMessages).toEqual([]);

    // Quit Antigravity.app (only a leftover helper/language_server remains — no main GUI process).
    environment.processRows = [
      {
        pid: 79,
        parentPID: 1,
        command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        arguments: "language_server --stdio",
      },
    ];
    const snapshot = await repository.refresh();
    expect(snapshot.sessions).toHaveLength(2);
    for (const session of snapshot.sessions) {
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        sessionState: { conversation: "unknown", turn: "ready" },
        canOpenOwner: true,
      });
      expect(switcherRow(session, now)).toMatchObject({
        statusLabel: "Saved",
        canOpen: true,
      });
    }

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id).sort()).toEqual(["saved-idle", "stale-running"]);
    expect(switcherResults(snapshot.sessions, "Antigravity", now).map((s) => s.id).sort()).toEqual([
      "saved-idle",
      "stale-running",
    ]);

    // Clicking a closed-app Saved pill launches Antigravity via DesktopSessionNavigation instead of stale PID 77.
    const launchEffects: unknown[] = [];
    const launchClick = activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "saved-idle" },
      repository,
      (message) => launchEffects.push(message),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      type: "native_action",
      action: "open_application",
      application: "Antigravity",
    });
    desktop.receive({
      type: "session_application_result",
      requestId: sentMessages[0]!.requestId,
      ok: true,
    });
    await launchClick;
    expect(launchEffects).toEqual([]);
    expect(helper.antigravityConversationRequests).toHaveLength(1);
    expect(helper.focusRequests).toEqual([]);

    // A failed launch reports an honest failure notice.
    const failedEffects: unknown[] = [];
    const failedClick = activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "stale-running" },
      repository,
      (message) => failedEffects.push(message),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sentMessages).toHaveLength(2);
    desktop.receive({
      type: "session_application_result",
      requestId: sentMessages[1]!.requestId,
      ok: false,
    });
    await failedClick;
    expect(failedEffects).toEqual([{
      type: "native_effect",
      action: "session_focus_failed",
      message: "Antigravity could not be opened.",
    }]);
    desktop.close();
  });

  it("acknowledges only the clicked Saved Antigravity Unopened completion after launch succeeds and keeps attention on failure", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.processRows = [];
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-unseen-1",
        title: "First unread saved chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "ag-unseen-2",
        title: "Second unread saved chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:57:00.000000+00:00",
      }),
    ]);

    const baseProvider = new AntigravityProvider(environment);
    const providerWithUnseenCompletions = {
      id: baseProvider.id,
      discover: async () => (await baseProvider.discover()).map((session) => ({
        ...session,
        completionAt: session.updatedAt,
        completionUnseen: true,
      })),
    };

    const helper = new FakeNativeHelper();
    const sentMessages: Array<{ type: string; action: string; application?: string; requestId: string }> = [];
    const desktop = new DesktopSessionNavigation((message) => { sentMessages.push(message); });
    const repository = new SessionRepository([providerWithUnseenCompletions], { now: () => now });
    repository.setControls(new NativeSessionControls(helper, {
      openURL: (url) => desktop.open(url),
      openApplication: (application) => desktop.openApplication(application),
    }));

    const initial = await repository.refresh();
    expect(menuPresentation(initial, [], now.valueOf()).pills).toMatchObject([
      {
        id: "ag-unseen-1",
        lifecycleStatus: "saved",
        completionUnseen: true,
        attentionTier: "ready",
        inspector: { status: "Saved", detailRows: [{ label: "Review", value: "Unopened" }] },
      },
      {
        id: "ag-unseen-2",
        lifecycleStatus: "saved",
        completionUnseen: true,
        attentionTier: "ready",
        inspector: { status: "Saved", detailRows: [{ label: "Review", value: "Unopened" }] },
      },
    ]);

    // Launch failure keeps attention intact on both chats and emits an honest failure notice.
    const failedEffects: unknown[] = [];
    const failedClick = activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-unseen-1" },
      repository,
      (message) => failedEffects.push(message),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sentMessages).toHaveLength(1);
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-1")?.completionUnseen).toBe(true);
    desktop.receive({ type: "session_application_result", requestId: sentMessages[0]!.requestId, ok: false });
    await failedClick;

    expect(failedEffects).toEqual([{
      type: "native_effect",
      action: "session_focus_failed",
      message: "Antigravity could not be opened.",
    }]);
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-1")).toMatchObject({
      completionUnseen: true,
      canOpenOwner: true,
    });
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-2")?.completionUnseen).toBe(true);

    // Launch success acknowledges ONLY the clicked chat while leaving the other chat unopened.
    const okEffects: unknown[] = [];
    const okClick = activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-unseen-1" },
      repository,
      (message) => okEffects.push(message),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sentMessages).toHaveLength(2);
    // Unrelated correlation ID or wrong reply type must not acknowledge early.
    desktop.receive({ type: "session_url_result", requestId: sentMessages[1]!.requestId, ok: true });
    desktop.receive({ type: "session_application_result", requestId: "unrelated", ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-1")?.completionUnseen).toBe(true);

    desktop.receive({ type: "session_application_result", requestId: sentMessages[1]!.requestId, ok: true });
    await okClick;

    expect(okEffects).toEqual([]);
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-1")?.completionUnseen).toBeUndefined();
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-2")?.completionUnseen).toBe(true);

    // Persists acknowledgment across a subsequent refresh while the other completion remains unopened.
    const refreshed = await repository.refresh();
    expect(refreshed.sessions.find((s) => s.id === "ag-unseen-1")?.completionUnseen).toBeUndefined();
    expect(refreshed.sessions.find((s) => s.id === "ag-unseen-2")?.completionUnseen).toBe(true);

    // Disconnecting the desktop channel mid-launch also preserves attention and reports failure.
    const disconnectEffects: unknown[] = [];
    const disconnectClick = activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-unseen-2" },
      repository,
      (message) => disconnectEffects.push(message),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    desktop.close();
    await disconnectClick;

    expect(disconnectEffects).toEqual([{
      type: "native_effect",
      action: "session_focus_failed",
      message: "Antigravity could not be opened.",
    }]);
    expect(repository.current().sessions.find((s) => s.id === "ag-unseen-2")?.completionUnseen).toBe(true);
    expect(helper.focusRequests).toEqual([]);
  });

  it("parses Go/GORM microsecond timestamps and treats 0001-01-01 zero-time sentinels as absent", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "microseconds",
        title: "Microsecond timestamp",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:56:24.494464+00:00",
      }),
      summaryRow({
        conversation_id: "zero-idle-no-fallback",
        title: "Empty zero-time draft",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "0001-01-01 00:00:00+00:00",
      }),
      summaryRow({
        conversation_id: "zero-active",
        title: "Brand new running chat",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "0001-01-01 00:00:00+00:00",
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect([...byID.keys()].sort()).toEqual(["microseconds", "zero-active"]);
    expect(byID.get("microseconds")!.updatedAt).toBe("2026-12-19T07:56:24.494Z");
    expect(byID.get("zero-active")!.updatedAt).toBe(now.toISOString());
  });

  it("preserves last known sessions with Status unavailable during temporary DB read errors and recovers", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-saved.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:20:00.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-working",
        title: "Active work",
        status: "CASCADE_RUN_STATUS_RUNNING",
      }),
      summaryRow({
        conversation_id: "ag-saved",
        title: "Saved work",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:15:00.000000+00:00",
      }),
    ]);

    const provider = new AntigravityProvider(environment);
    const repository = new SessionRepository([provider], { now: () => now });
    const initial = await repository.refresh();
    expect(provider.discoveryAuthority()).toBe("authoritative");
    expect(initial.sessions).toHaveLength(2);
    expect(initial.sessions.find((s) => s.id === "ag-working")?.lifecycleStatus).toBe("working");
    expect(initial.sessions.find((s) => s.id === "ag-saved")?.lifecycleStatus).toBe("saved");

    environment.sqliteError = new Error("Provider database read failed");
    const unavailable = await repository.refresh();
    expect(provider.discoveryAuthority()).toBe("unavailable");
    expect(unavailable.sessions).toHaveLength(2);
    for (const session of unavailable.sessions) {
      expect(session).toMatchObject({
        lifecycleStatus: "unavailable",
        presence: { state: "unknown", evidence: "unavailable" },
      });
      expect(switcherRow(session, now).statusLabel).toBe("Status unavailable");
    }
    const unavailableMenu = menuPresentation(unavailable, [], now.valueOf());
    expect(unavailableMenu.navigatorPills.find((pill) => pill.id === "ag-working")).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: {
        status: "Status unavailable",
        detailRows: [{
          label: "Presence",
          value: "Status unavailable: Agent Visor could not verify whether this conversation is open.",
        }],
      },
    });
    expect(unavailableMenu.pills.map((pill) => pill.id)).toContain("ag-working");

    environment.sqliteError = undefined;
    const recovered = await repository.refresh();
    expect(provider.discoveryAuthority()).toBe("authoritative");
    expect(recovered.sessions.find((s) => s.id === "ag-working")).toMatchObject({
      lifecycleStatus: "working",
      presence: { state: "open", evidence: "runtime" },
    });
    expect(recovered.sessions.find((s) => s.id === "ag-saved")).toMatchObject({
      lifecycleStatus: "saved",
      presence: { state: "unknown", evidence: "catalog" },
    });
  });

  it("aggregates active non-killed descendant subagents across depths onto their root Working parent and guards against cycles", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const longRole = `planner-${"x".repeat(260)}`;
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "root-parent",
        title: "Coordinate multi-agent refactor",
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
        last_modified_time: "2026-12-19 07:55:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "child-running-1",
        title: "Explore files",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "root-parent",
        nesting_depth: 1,
        killed: 0,
        agent_name: "explorer",
        last_modified_time: "2026-12-19 07:59:30.000000+00:00",
      }),
      summaryRow({
        conversation_id: "child-idle-intermediate",
        title: "Coordinate patch",
        status: "CASCADE_RUN_STATUS_IDLE",
        parent_conversation_id: "root-parent",
        nesting_depth: 1,
        killed: 0,
        agent_name: "coordinator",
        last_modified_time: "2026-12-19 07:58:30.000000+00:00",
      }),
      summaryRow({
        conversation_id: "grandchild-busy",
        title: "Apply edits",
        status: "CASCADE_RUN_STATUS_BUSY",
        parent_conversation_id: "child-idle-intermediate",
        nesting_depth: 2,
        killed: 0,
        agent_name: "coder",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "great-grandchild-canceling",
        title: "Run checks",
        status: "CASCADE_RUN_STATUS_CANCELING",
        parent_conversation_id: "grandchild-busy",
        nesting_depth: 3,
        killed: 0,
        agent_name: "explorer", // duplicate role name should not repeat in description
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "child-killed",
        title: "Aborted helper",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "root-parent",
        nesting_depth: 1,
        killed: 1,
        agent_name: "killed-agent",
        last_modified_time: "2026-12-19 07:59:45.000000+00:00",
      }),
      summaryRow({
        conversation_id: "root-long-role",
        title: "Long role summary cap",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:54:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "child-long-role",
        title: "Long role worker",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "root-long-role",
        nesting_depth: 1,
        killed: 0,
        agent_name: longRole,
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "root-unnamed-child",
        title: "Unnamed worker chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:53:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "child-unnamed",
        title: "Nameless helper",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "root-unnamed-child",
        nesting_depth: 1,
        killed: 0,
        agent_name: "",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      }),
      // Cycles and orphans must never hang discovery or become top-level rows
      summaryRow({
        conversation_id: "cycle-a",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "cycle-b",
        nesting_depth: 1,
        killed: 0,
        agent_name: "loop-a",
      }),
      summaryRow({
        conversation_id: "cycle-b",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "cycle-a",
        nesting_depth: 1,
        killed: 0,
        agent_name: "loop-b",
      }),
      summaryRow({
        conversation_id: "self-cycle",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "self-cycle",
        nesting_depth: 1,
        killed: 0,
        agent_name: "self-loop",
      }),
      summaryRow({
        conversation_id: "orphan-subagent",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "missing-parent",
        nesting_depth: 1,
        killed: 0,
        agent_name: "orphan",
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();

    expect(snapshot.sessions.map((s) => s.id).sort()).toEqual([
      "root-long-role",
      "root-parent",
      "root-unnamed-child",
    ]);

    const parent = snapshot.sessions.find((s) => s.id === "root-parent")!;
    expect(parent).toMatchObject({
      id: "root-parent",
      section: "working",
      lifecycleStatus: "working",
      presence: { state: "open", evidence: "runtime" },
      sessionState: { conversation: "open", turn: "working" },
      subtitle: "Main ready · 3 agents running · explorer, coder",
      runningAgents: { count: 3, description: "explorer, coder", mainReady: true },
    });

    const longRoleParent = snapshot.sessions.find((s) => s.id === "root-long-role")!;
    expect(longRoleParent.runningAgents?.count).toBe(1);
    expect(longRoleParent.runningAgents?.description?.length).toBeLessThanOrEqual(256);

    const unnamedParent = snapshot.sessions.find((s) => s.id === "root-unnamed-child")!;
    expect(unnamedParent.runningAgents).toEqual({ count: 1, mainReady: true });
    expect(unnamedParent.subtitle).toBe("Main ready · 1 agent running");

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.find((pill) => pill.id === "root-unnamed-child")?.inspector.detailRows).toEqual([
      { label: "Agents", value: "Main ready · 1 running" },
    ]);
    const parentPill = menu.pills.find((pill) => pill.id === "root-parent")!;
    expect(parentPill).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      subtitle: "Main ready · 3 agents running · explorer, coder",
      backgroundAgentCount: 3,
      mainAgentReady: true,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "Main ready · 3 running · explorer, coder" }],
      },
    });
    expect(parentPill.accessibilityLabel).toContain("Main ready, 3 agents running");

    // Closing Antigravity.app drops live Working & runningAgents and settles to Saved without false unopened completion
    environment.processRows = [];
    const closedSnapshot = await repository.refresh();
    const closedParent = closedSnapshot.sessions.find((s) => s.id === "root-parent")!;
    expect(closedParent).toMatchObject({
      section: "history",
      lifecycleStatus: "saved",
      presence: { state: "unknown", evidence: "catalog" },
      sessionState: { conversation: "unknown", turn: "ready" },
    });
    expect(closedParent.runningAgents).toBeUndefined();
    expect(closedParent.completionUnseen).not.toBe(true);
  });

  it("settles not_fully_idle idle chats, lights up Ready + Unopened completion for fresh unviewed replies, and syncs external reads from .pbtxt", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const annotationsDir = `${home}/.gemini/antigravity/annotations`;
    const replyAt = "2026-12-19 07:58:00.500000+00:00";
    const replyMs = Date.parse("2026-12-19T07:58:00.500Z");
    const replySec = Math.floor(replyMs / 1_000);

    const parentRow = summaryRow({
      conversation_id: "unviewed-not-fully-idle",
      title: "Background server left running",
      status: "CASCADE_RUN_STATUS_IDLE",
      not_fully_idle: 1,
      last_modified_time: replyAt,
    });
    const childRow = summaryRow({
      conversation_id: "finished-helper",
      title: "Helper",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "unviewed-not-fully-idle",
      nesting_depth: 1,
      killed: 0,
      agent_name: "tester",
      last_modified_time: "2026-12-19 07:59:00.000000+00:00",
    });
    const olderViewRow = summaryRow({
      conversation_id: "replied-after-view",
      title: "New answer after prior view",
      status: "CASCADE_RUN_STATUS_IDLE",
      not_fully_idle: 1,
      last_modified_time: replyAt,
    });
    const quotedTrapRow = summaryRow({
      conversation_id: "quoted-read-fields",
      title: "Original title",
      status: "CASCADE_RUN_STATUS_IDLE",
      not_fully_idle: 1,
      last_modified_time: replyAt,
    });
    // Viewing 1ms before reply (nanos: 499000000 vs .500) is still unviewed
    environment.files.set(
      `${annotationsDir}/replied-after-view.pbtxt`,
      `title:"New answer after prior view" last_user_view_time:{seconds:${replySec} nanos:499000000}`,
    );
    // Quoted title + comment + nested block containing marked_as_unread:true must not override top-level read state
    environment.files.set(
      `${annotationsDir}/quoted-read-fields.pbtxt`,
      [
        '# marked_as_unread:true',
        'nested_meta: { marked_as_unread: true last_user_view_time: { seconds: 100 } }',
        `title: "Inspect \\"marked_as_unread:true\\" and last_user_view_time:{seconds:100}"`,
        `last_user_view_time { seconds: ${replySec} nanos: 500000000 }`,
      ].join("\n"),
    );

    const killedHelperRow = summaryRow({
      conversation_id: "killed-helper-on-idle",
      title: "Killed helper",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "replied-after-view",
      nesting_depth: 1,
      killed: 1,
      agent_name: "aborted",
    });
    environment.sqliteRows.set(antigravityDatabase, [
      parentRow,
      childRow,
      olderViewRow,
      killedHelperRow,
      quotedTrapRow,
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });

    // Phase 1: parent with active child is Working; older-view idle chat with not_fully_idle=1 is Ready + Unopened; fresh viewed quoted-trap chat is acknowledged Ready (steady green, not pulsing)
    const first = await repository.refresh();
    expect(first.sessions.find((s) => s.id === "unviewed-not-fully-idle")).toMatchObject({
      lifecycleStatus: "working",
      runningAgents: { count: 1, description: "tester" },
    });
    expect(first.sessions.find((s) => s.id === "replied-after-view")).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
      presence: { state: "open", evidence: "runtime" },
      sessionState: { conversation: "open", turn: "ready" },
    });
    const viewedTrap = first.sessions.find((s) => s.id === "quoted-read-fields")!;
    expect(viewedTrap).toMatchObject({
      title: 'Inspect "marked_as_unread:true" and last_user_view_time:{seconds:100}',
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
      presence: { state: "open", evidence: "runtime" },
      sessionState: { conversation: "open", turn: "ready" },
    });
    expect(viewedTrap.completionUnseen).not.toBe(true);

    const firstMenu = menuPresentation(first, [], now.valueOf());
    expect(firstMenu.pills.find((p) => p.id === "replied-after-view")).toMatchObject({
      phase: "ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
      inspector: { status: "Ready", detailRows: [] },
    });
    expect(switcherRow(first.sessions.find((s) => s.id === "replied-after-view")!, now)).toMatchObject({
      statusLabel: "Ready",
      tone: "ready",
    });

    // Phase 2: child finishes while parent still has not_fully_idle=1 and no last_user_view_time -> settles to Ready + Unopened completion
    childRow.status = "CASCADE_RUN_STATUS_IDLE";
    const settled = await repository.refresh();
    const settledParent = settled.sessions.find((s) => s.id === "unviewed-not-fully-idle")!;
    expect(settledParent).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
      presence: { state: "open", evidence: "runtime" },
      sessionState: { conversation: "open", turn: "ready" },
    });
    expect(settledParent.runningAgents).toBeUndefined();

    // Phase 3: user reads both chats directly inside Antigravity -> last_user_view_time >= replyTime clears Unopened completion (steady green Ready while < 30m), then grays to Saved past 30m
    environment.files.set(
      `${annotationsDir}/unviewed-not-fully-idle.pbtxt`,
      `last_user_view_time:<seconds:${replySec} nanos:500000000>`,
    );
    environment.files.set(
      `${annotationsDir}/replied-after-view.pbtxt`,
      `title:"New answer after prior view" last_user_view_time:{seconds:${replySec + 10} nanos:0} marked_as_unread:false`,
    );
    const viewed = await repository.refresh();
    for (const id of ["unviewed-not-fully-idle", "replied-after-view"]) {
      const session = viewed.sessions.find((s) => s.id === id)!;
      expect(session).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "acknowledged_ready",
        presence: { state: "open", evidence: "runtime" },
        sessionState: { conversation: "open", turn: "ready" },
      });
      expect(session.completionUnseen).not.toBe(true);
    }
    const viewedMenu = menuPresentation(viewed, [], now.valueOf());
    expect(viewedMenu.pills.find((p) => p.id === "unviewed-not-fully-idle")).toMatchObject({
      phase: "ready",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
      inspector: { status: "Ready", detailRows: [] },
    });
    expect(viewedMenu.pills.find((p) => p.id === "unviewed-not-fully-idle")?.completionUnseen).toBeUndefined();

    // After 30 minutes since reply, viewed chats settle to gray Saved
    environment.currentNow = new Date("2026-12-19T08:30:00.000Z");
    const aged = await repository.refresh();
    for (const id of ["unviewed-not-fully-idle", "replied-after-view"]) {
      const session = aged.sessions.find((s) => s.id === id)!;
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        attentionTier: "history",
        presence: { state: "unknown", evidence: "catalog" },
      });
    }
  });

  it("keeps and re-activates Unopened completion for marked_as_unread chats including old chats and persists local acknowledgment", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "agent-visor-ag-unread-"));
    const attentionPath = path.join(tempRoot, "attention.json");
    try {
      const environment = new AntigravityFixtureEnvironment();
      const annotationsDir = `${home}/.gemini/antigravity/annotations`;
      const recentReply = "2026-12-19 07:58:00.000000+00:00";
      const recentViewSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
      const oldReply = "2026-12-09 07:00:00.000000+00:00"; // 10 days old (> 30m and > 7d)
      const oldViewSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);

      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "toggled-unread",
          title: "Recently viewed chat",
          status: "CASCADE_RUN_STATUS_IDLE",
          last_modified_time: recentReply,
        }),
        summaryRow({
          conversation_id: "old-marked-unread",
          title: "Ten-day-old flagged chat",
          status: "CASCADE_RUN_STATUS_IDLE",
          last_modified_time: oldReply,
        }),
      ]);
      // Start with toggled-unread already viewed, old-marked-unread explicitly marked unread despite recent view
      environment.files.set(
        `${annotationsDir}/toggled-unread.pbtxt`,
        `last_user_view_time:{seconds:${recentViewSec}} marked_as_unread:false`,
      );
      environment.files.set(
        `${annotationsDir}/old-marked-unread.pbtxt`,
        `last_user_view_time:{seconds:${oldViewSec}} marked_as_unread:true`,
      );

      const helper = new FakeNativeHelper();
      let repository = new SessionRepository([new AntigravityProvider(environment)], {
        now: () => now,
        completionAttentionPath: attentionPath,
      });
      repository.setControls(new NativeSessionControls(helper));

      const initial = await repository.refresh();
      expect(initial.sessions.find((s) => s.id === "toggled-unread")).toMatchObject({
        lifecycleStatus: "ready",
        section: "ready",
        attentionTier: "acknowledged_ready",
      });
      expect(initial.sessions.find((s) => s.id === "toggled-unread")?.completionUnseen).not.toBe(true);

      expect(initial.sessions.find((s) => s.id === "old-marked-unread")).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "ready",
        completionUnseen: true,
        presence: { state: "open", evidence: "runtime" },
      });
      expect(menuPresentation(initial, [], now.valueOf()).pills.map((p) => p.id)).toContain("old-marked-unread");

      // User manually marks the previously-viewed chat as unread inside Antigravity -> Unopened completion activates
      environment.files.set(
        `${annotationsDir}/toggled-unread.pbtxt`,
        `last_user_view_time:{seconds:${recentViewSec}} marked_as_unread:true`,
      );
      const remarked = await repository.refresh();
      expect(remarked.sessions.find((s) => s.id === "toggled-unread")).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "ready",
        completionUnseen: true,
        presence: { state: "open", evidence: "runtime" },
      });

      // Clicking the 10-day-old marked_as_unread pill acknowledges it cleanly and survives refresh + restart
      expect(await repository.focusSession("old-marked-unread")).toBeUndefined();
      expect(repository.current().sessions.find((s) => s.id === "old-marked-unread")?.completionUnseen).not.toBe(true);
      expect(repository.current().sessions.find((s) => s.id === "old-marked-unread")?.attentionTier).toBe("acknowledged_ready");

      const afterPoll = await repository.refresh();
      expect(afterPoll.sessions.find((s) => s.id === "old-marked-unread")?.completionUnseen).not.toBe(true);
      expect(afterPoll.sessions.find((s) => s.id === "old-marked-unread")?.attentionTier).toBe("acknowledged_ready");

      await repository.close();
      repository = new SessionRepository([new AntigravityProvider(environment)], {
        now: () => now,
        completionAttentionPath: attentionPath,
      });
      const afterRestart = await repository.refresh();
      expect(afterRestart.sessions.find((s) => s.id === "old-marked-unread")?.completionUnseen).not.toBe(true);
      expect(afterRestart.sessions.find((s) => s.id === "old-marked-unread")?.attentionTier).toBe("acknowledged_ready");
      // Meanwhile toggled-unread was never clicked or read -> still Unopened completion after restart
      expect(afterRestart.sessions.find((s) => s.id === "toggled-unread")).toMatchObject({
        lifecycleStatus: "ready",
        attentionTier: "ready",
        completionUnseen: true,
      });

      // Clearing marked_as_unread inside Antigravity clears Unopened completion back to steady green Ready while fresh
      environment.files.set(
        `${annotationsDir}/toggled-unread.pbtxt`,
        `last_user_view_time:{seconds:${recentViewSec}} marked_as_unread:false`,
      );
      const cleared = await repository.refresh();
      expect(cleared.sessions.find((s) => s.id === "toggled-unread")).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "acknowledged_ready",
        presence: { state: "open", evidence: "runtime" },
      });
      expect(cleared.sessions.find((s) => s.id === "toggled-unread")?.completionUnseen).not.toBe(true);
      await repository.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("moves unread chats to Saved while preserving Unopened completion when Antigravity.app quits, and retains Review: Unopened past 30m", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const annotationsDir = `${home}/.gemini/antigravity/annotations`;
    const recentReply = "2026-12-19 07:58:00.000000+00:00";
    const twoHoursAgo = "2026-12-19 06:00:00.000000+00:00";
    const viewSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "fresh-unviewed",
        title: "Fresh unviewed reply",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: recentReply,
      }),
      summaryRow({
        conversation_id: "marked-unread-closed",
        title: "Marked unread before quit",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: twoHoursAgo,
      }),
      summaryRow({
        conversation_id: "running-at-quit",
        title: "Interrupted turn",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      }),
      summaryRow({
        conversation_id: "clicked-before-quit",
        title: "Already clicked in Visor",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: recentReply,
      }),
    ]);
    environment.files.set(
      `${annotationsDir}/marked-unread-closed.pbtxt`,
      `last_user_view_time:{seconds:${viewSec}} marked_as_unread:true`,
    );

    const helper = new FakeNativeHelper();
    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    repository.setControls(new NativeSessionControls(helper));

    // While Antigravity.app is running: unread chats are Ready + Unopened
    const running = await repository.refresh();
    expect(running.sessions.find((s) => s.id === "fresh-unviewed")).toMatchObject({
      lifecycleStatus: "ready",
      completionUnseen: true,
      attentionTier: "ready",
    });
    expect(running.sessions.find((s) => s.id === "marked-unread-closed")).toMatchObject({
      lifecycleStatus: "ready",
      completionUnseen: true,
      attentionTier: "ready",
    });

    // Locally click one unread chat before quitting
    expect(await repository.focusSession("clicked-before-quit")).toBeUndefined();
    expect(repository.current().sessions.find((s) => s.id === "clicked-before-quit")?.completionUnseen).not.toBe(true);

    // Advance clock 35 minutes while still running: fresh-unviewed transitions to Saved presence
    // yet keeps its Unopened completion review cue on the pill and hover card
    environment.currentNow = new Date("2026-12-19T08:35:00.000Z");
    const agedRunning = await repository.refresh();
    expect(agedRunning.sessions.find((s) => s.id === "fresh-unviewed")).toMatchObject({
      lifecycleStatus: "saved",
      presence: { state: "unknown", evidence: "catalog" },
      completionUnseen: true,
      attentionTier: "ready",
    });
    const agedPill = menuPresentation(agedRunning, [], environment.now().valueOf()).pills
      .find((pill) => pill.id === "fresh-unviewed")!;
    expect(agedPill).toMatchObject({
      lifecycleStatus: "saved",
      attentionTier: "ready",
      completionUnseen: true,
      inspector: {
        status: "Saved",
        detailRows: [{ label: "Review", value: "Unopened" }],
      },
    });

    // Quit Antigravity.app: all conversations move to Saved (remaining launchable via Ticket 06) while preserving Unopened completion cues
    environment.currentNow = now;
    environment.processRows = [];
    const closed = await repository.refresh();

    for (const id of ["fresh-unviewed", "marked-unread-closed"]) {
      const session = closed.sessions.find((s) => s.id === id)!;
      expect(session).toMatchObject({
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        sessionState: { conversation: "unknown", turn: "ready" },
        completionUnseen: true,
        attentionTier: "ready",
        canOpenOwner: true,
      });
      expect(switcherRow(session, now)).toMatchObject({
        statusLabel: "Saved",
        tone: "neutral",
      });
      expect(switcherRow(session, now).meta).toContain("Unopened");
    }
    const closedMenu = menuPresentation(closed, [], now.valueOf());
    for (const id of ["fresh-unviewed", "marked-unread-closed"]) {
      expect(closedMenu.pills.find((pill) => pill.id === id)).toMatchObject({
        lifecycleStatus: "saved",
        attentionTier: "ready",
        completionUnseen: true,
        inspector: {
          status: "Saved",
          detailRows: [{ label: "Review", value: "Unopened" }],
        },
      });
    }

    // Interrupted running chat and already-clicked chat become plain Saved without Unopened completion
    for (const id of ["running-at-quit", "clicked-before-quit"]) {
      const session = closed.sessions.find((s) => s.id === id)!;
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        attentionTier: "history",
        canOpenOwner: true,
      });
      expect(session.completionUnseen).not.toBe(true);
    }

    // Cold-starting a fresh repository while Antigravity.app is already closed still preserves Unopened completion on Saved rows
    const coldClosedRepo = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => now,
    });
    const coldClosed = await coldClosedRepo.refresh();
    for (const id of ["fresh-unviewed", "marked-unread-closed"]) {
      expect(coldClosed.sessions.find((s) => s.id === id)).toMatchObject({
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        completionUnseen: true,
        attentionTier: "ready",
      });
    }
  });

  it("acknowledges an Antigravity Unopened completion pill locally only after focus succeeds", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const replyRow = summaryRow({
      conversation_id: "focus-gated",
      title: "Needs focus to acknowledge",
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-19 07:58:00.000000+00:00",
    });
    environment.sqliteRows.set(antigravityDatabase, [replyRow]);

    let shouldFailFocus = true;
    const helper = new FakeNativeHelper();
    const originalFocusConversation = helper.focusAntigravityConversation.bind(helper);
    helper.focusAntigravityConversation = async (target) => {
      if (shouldFailFocus) throw new Error("Antigravity activation failed");
      return originalFocusConversation(target);
    };

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    repository.setControls(new NativeSessionControls(helper));

    const initial = await repository.refresh();
    expect(initial.sessions[0]).toMatchObject({
      id: "focus-gated",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });

    // Failed pill click reports error and leaves Unopened completion intact
    const dispatched: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "focus-gated" },
      repository,
      (message) => dispatched.push(message),
    );
    expect(dispatched).toEqual([{
      type: "native_effect",
      action: "session_focus_failed",
      message: "Antigravity activation failed",
    }]);
    expect(repository.current().sessions[0]).toMatchObject({
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });
    expect(menuPresentation(repository.current(), [], now.valueOf()).pills[0]).toMatchObject({
      id: "focus-gated",
      attentionTier: "ready",
      completionUnseen: true,
    });

    // Successful pill click focuses Antigravity and clears Unopened completion
    shouldFailFocus = false;
    dispatched.length = 0;
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "focus-gated" },
      repository,
      (message) => dispatched.push(message),
    );
    expect(dispatched).toEqual([]);
    expect(helper.antigravityConversationRequests).toEqual([
      {
        pid: 77,
        bundleIdentifier: "com.google.antigravity",
        conversationId: "focus-gated",
        projectName: "agent-visor",
      },
    ]);
    expect(helper.focusRequests).toEqual([]);
    expect(repository.current().sessions[0]?.completionUnseen).not.toBe(true);
    expect(repository.current().sessions[0]?.attentionTier).toBe("acknowledged_ready");
    expect(menuPresentation(repository.current(), [], now.valueOf()).pills[0]).toMatchObject({
      id: "focus-gated",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
    });
    expect(menuPresentation(repository.current(), [], now.valueOf()).pills[0]?.completionUnseen).toBeUndefined();

    // Subsequent poll before user clicks the chat in Antigravity does not re-pulse the same reply
    const nextPoll = await repository.refresh();
    expect(nextPoll.sessions[0]?.completionUnseen).not.toBe(true);
    expect(nextPoll.sessions[0]?.attentionTier).toBe("acknowledged_ready");

    // A newer reply re-arms Unopened completion
    replyRow.last_modified_time = "2026-12-19 07:59:30.000000+00:00";
    const newerReply = await repository.refresh();
    expect(newerReply.sessions[0]).toMatchObject({
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });
  });

  it("keeps a clicked finished Antigravity pill steady green after Antigravity updates last_user_view_time, then grays out at 30 minutes", async () => {
    let currentTime = new Date("2026-12-19T08:00:00.000Z");
    const environment = new AntigravityFixtureEnvironment();
    environment.currentNow = currentTime;
    const replyIso = "2026-12-19 07:58:00.000000+00:00"; // 2m before currentTime
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-clicked-ready",
        title: "Finished Antigravity turn",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: replyIso,
      }),
    ]);

    const helper = new FakeNativeHelper();
    const originalFocusConversation = helper.focusAntigravityConversation.bind(helper);
    helper.focusAntigravityConversation = async (target) => {
      await originalFocusConversation(target);
      // Real UUID-verified switching opens the chat inside Antigravity, which writes last_user_view_time.
      const viewSec = Math.floor(currentTime.valueOf() / 1_000);
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/${target.conversationId}.pbtxt`,
        `title:"Finished Antigravity turn" last_user_view_time:{seconds:${viewSec} nanos:0}`,
      );
    };

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => currentTime,
    });
    repository.setControls(new NativeSessionControls(helper));

    // 1. Before click: unviewed finished turn is Ready + pulsing Unopened completion
    await repository.refresh();
    expect(menuPresentation(repository.current(), [], currentTime.valueOf()).pills[0]).toMatchObject({
      id: "ag-clicked-ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });

    // 2. User clicks the pill -> Antigravity focuses the conversation and writes last_user_view_time
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-clicked-ready" },
      repository,
      () => {},
    );

    // 3. Next poll 2s later (still 2m after reply, well under the 30m ceiling):
    // Pulse stops, pill remains Ready + steady green (NOT gray / Saved).
    currentTime = new Date("2026-12-19T08:00:02.000Z");
    environment.currentNow = currentTime;
    const afterViewPoll = await repository.refresh();
    const pillAfterClick = menuPresentation(afterViewPoll, [], currentTime.valueOf()).pills[0]!;
    expect(pillAfterClick).toMatchObject({
      id: "ag-clicked-ready",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
    });
    expect(pillAfterClick.completionUnseen).toBeUndefined();
    expect(pillAfterClick.inactive).toBeUndefined();

    // 4. At 29m59s after last agent reply (08:27:59Z): still steady green Ready.
    currentTime = new Date("2026-12-19T08:27:59.000Z");
    environment.currentNow = currentTime;
    const before30m = await repository.refresh();
    const pillBefore30m = menuPresentation(before30m, [], currentTime.valueOf()).pills[0]!;
    expect(pillBefore30m).toMatchObject({
      id: "ag-clicked-ready",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
    });
    expect(pillBefore30m.inactive).toBeUndefined();

    // 5. At exactly 30m after last agent reply (08:28:00Z): pill grays out to history tier.
    currentTime = new Date("2026-12-19T08:28:00.000Z");
    environment.currentNow = currentTime;
    const after30m = await repository.refresh();
    const pillAfter30m = menuPresentation(after30m, [], currentTime.valueOf()).pills[0]!;
    expect(pillAfter30m).toMatchObject({
      id: "ag-clicked-ready",
      lifecycleStatus: "saved",
      attentionTier: "history",
    });
    expect(pillAfter30m.completionUnseen).toBeUndefined();
  });

  it.skipIf(process.platform !== "darwin")("rediscovers desktop chats without importing CLI rows from the shared SQLite catalog across restarts", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "agent-visor-antigravity-e2e-"));
    try {
      const antigravityDir = path.join(tempHome, ".gemini", "antigravity");
      const annotationsDir = path.join(antigravityDir, "annotations");
      const database = path.join(antigravityDir, "conversation_summaries.db");
      mkdirSync(annotationsDir, { recursive: true });

      const interactiveBlobHex = encodeRawSummaryHex({ summary: "Live chat", source: 1, trajectoryType: 4 });
      const internalBlobHex = encodeRawSummaryHex({ summary: "Commit msg", source: 1, trajectoryType: 23 });
      const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);

      execFileSync("/usr/bin/sqlite3", [database, [
        "PRAGMA journal_mode=WAL;",
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, raw_summary BLOB, group_id TEXT);",
        "CREATE TABLE conversations_fts (conversation_id TEXT, chunk_index INTEGER, archived INTEGER);",
        `INSERT INTO conversation_summaries VALUES ('conv-live', 'SQL title', '', 3, '2026-12-19 07:59:00.000000+00:00', '["file:///Users/me/Code/agent-visor"]', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 1, 0, '2026-12-19 07:58:00.000000+00:00', 1, '', X'${interactiveBlobHex}', '');`,
        "INSERT INTO conversation_summaries VALUES ('conv-subagent', 'Subagent work', '', 1, '2026-12-19 07:59:10.000000+00:00', '', 'CASCADE_RUN_STATUS_RUNNING', '', '', 'explorer', 'conv-live', 1, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', NULL, '');",
        `INSERT INTO conversation_summaries VALUES ('conv-unread', 'Fresh answer', '', 2, '2026-12-19 07:58:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 1, 0, '2026-12-19 07:57:00.000000+00:00', 1, '', X'${interactiveBlobHex}', '');`,
        `INSERT INTO conversation_summaries VALUES ('conv-viewed', 'Already read', '', 2, '2026-12-19 07:15:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 1, 0, '2026-12-19 07:14:00.000000+00:00', 1, '', X'${interactiveBlobHex}', '');`,
        "INSERT INTO conversation_summaries VALUES ('conv-archived', 'Archived via FTS', '', 2, '2026-12-19 07:55:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', NULL, '');",
        `INSERT INTO conversation_summaries VALUES ('conv-internal', 'Commit helper', '', 1, '2026-12-19 07:56:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', X'${internalBlobHex}', '');`,
        // Desktop 2.43 also indexes CLI jobs. Neither a fresh untitled job nor
        // a CLI worker should generate a desktop completion or change its parent.
        `INSERT INTO conversation_summaries
          (conversation_id, title, status, source, app_data_dir, last_modified_time, nesting_depth, parent_conversation_id)
          VALUES
          ('cli-job', '', 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'antigravity-cli', '2026-12-19 07:59:30+00:00', 0, ''),
          ('cli-worker', 'Worker', 'CASCADE_RUN_STATUS_RUNNING', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'antigravity-cli', '2026-12-19 07:59:31+00:00', 1, 'conv-unread');`,
        "INSERT INTO conversations_fts VALUES ('conv-live', -1, 0);",
        "INSERT INTO conversations_fts VALUES ('conv-unread', -1, 0);",
        "INSERT INTO conversations_fts VALUES ('conv-viewed', -1, 0);",
        "INSERT INTO conversations_fts VALUES ('conv-archived', -1, 1);",
      ].join(" ")]);

      writeFileSync(
        path.join(annotationsDir, "conv-live.pbtxt"),
        'title:"Renamed live chat" last_user_view_time:{seconds:1797627781}',
      );
      writeFileSync(
        path.join(annotationsDir, "conv-unread.pbtxt"),
        'last_user_view_time:{seconds:} marked_as_unread:true',
      );
      writeFileSync(
        path.join(annotationsDir, "conv-viewed.pbtxt"),
        `last_user_view_time:{seconds:${viewedSec} nanos:0}`,
      );

      class RealDbEnvironment extends LiveProviderEnvironment {
        override async processes(): Promise<ProcessRecord[]> {
          return runningAntigravityProcesses;
        }
      }

      const firstEnv = new RealDbEnvironment(tempHome, { now: () => now });
      const firstRepo = new SessionRepository([new AntigravityProvider(firstEnv)], { now: () => now });
      const firstSnapshot = await firstRepo.refresh();
      expect(firstSnapshot.sessions).toMatchObject([
        {
          id: "conv-live",
          title: "Renamed live chat",
          source: "Antigravity",
          project: "agent-visor",
          cwd: "/Users/me/Code/agent-visor",
          lifecycleStatus: "working",
          runningAgents: { count: 1, description: "explorer" },
          canOpenOwner: true,
        },
        {
          id: "conv-unread",
          title: "Fresh answer",
          lifecycleStatus: "ready",
          completionUnseen: true,
          attentionTier: "ready",
          canOpenOwner: true,
        },
        {
          id: "conv-viewed",
          title: "Already read",
          lifecycleStatus: "saved",
          attentionTier: "history",
          canOpenOwner: true,
        },
      ]);
      expect(firstSnapshot.sessions.find((s) => s.id === "conv-viewed")?.completionUnseen).not.toBe(true);

      // Simulate Agent Visor restart with a brand new environment + provider + repository
      const restartedEnv = new RealDbEnvironment(tempHome, { now: () => now });
      const restartedRepo = new SessionRepository([new AntigravityProvider(restartedEnv)], { now: () => now });
      const restartedSnapshot = await restartedRepo.refresh();
      expect(restartedSnapshot.sessions).toEqual(firstSnapshot.sessions);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("projects Needs you from raw_summary waiting_steps for questions and command approvals, prefers question, skips transcript reads when step type is clear, and clears once resolved", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const transcriptReads = vi.spyOn(environment, "readHeadTail");
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-question",
        title: "Choose deployment target",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:57:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ stepType: 138, status: 9, stepIndex: 12 }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-approval",
        title: "Run database migration",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:58:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ stepType: 21, status: 9, stepIndex: 7 }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-both",
        title: "Mixed waiting steps",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:56:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [
            { stepType: 21, status: 9, stepIndex: 4 },
            { stepType: 138, status: 9, stepIndex: 5 },
          ],
        }),
      }),
      summaryRow({
        conversation_id: "ag-working",
        title: "Still building",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect(transcriptReads).not.toHaveBeenCalled();

    expect(byID.get("ag-question")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      presence: { state: "open", evidence: "runtime", observedAt: now.toISOString() },
      sessionState: { conversation: "open", turn: "needs_you" },
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });
    expect(byID.get("ag-approval")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      presence: { state: "open", evidence: "runtime", observedAt: now.toISOString() },
      sessionState: { conversation: "open", turn: "needs_you" },
      attention: { kind: "permission", evidence: "current", observedAt: now.toISOString() },
    });
    expect(byID.get("ag-both")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id)).toEqual([
      "ag-approval",
      "ag-question",
      "ag-both",
      "ag-working",
    ]);
    expect(menu.pills[0]).toMatchObject({
      id: "ag-approval",
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      inspector: { status: "Needs you" },
    });
    expect(menu.pills[1]).toMatchObject({
      id: "ag-question",
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      inspector: { status: "Needs you" },
    });
    expect(switcherRow(byID.get("ag-question")!, now)).toMatchObject({
      statusLabel: "Needs you",
      tone: "attention",
    });

    // Next poll: waiting steps resolved (and user viewed the resolved approval chat)
    environment.currentNow = new Date("2026-12-19T08:00:10.000Z");
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-approval.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T08:00:10.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-question",
        title: "Choose deployment target",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 08:00:08.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-approval",
        title: "Run database migration",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 08:00:09.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const resolved = await repository.refresh();
    const resolvedByID = new Map(resolved.sessions.map((session) => [session.id, session]));
    expect(resolvedByID.get("ag-question")).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      sessionState: { conversation: "open", turn: "working" },
    });
    expect(resolvedByID.get("ag-question")?.attention).toBeUndefined();
    expect(resolvedByID.get("ag-approval")).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "acknowledged_ready",
      sessionState: { conversation: "open", turn: "ready" },
    });
    expect(resolvedByID.get("ag-approval")?.attention).toBeUndefined();
    expect(transcriptReads).not.toHaveBeenCalled();
  });

  it("falls back to bounded transcript tail inspection when waiting_steps lacks a clear step type, distinguishing ask_question from default approval", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const transcriptReads = vi.spyOn(environment, "readHeadTail");
    const questionTranscriptPath = `${home}/.gemini/antigravity/brain/ag-opaque-question/.system_generated/logs/transcript.jsonl`;
    const approvalTranscriptPath = `${home}/.gemini/antigravity/brain/ag-opaque-approval/.system_generated/logs/transcript.jsonl`;

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-opaque-question",
        title: "Clarify schema choice",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          // waiting_steps present with step_index only (no inner Step)
          waitingSteps: [{ stepIndex: 9 }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-opaque-approval",
        title: "Approve terraform apply",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          // valid waiting_steps entry with inner Step status only (no step type)
          waitingSteps: [{ status: 9, stepIndex: 2 }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-unspecified-no-transcript",
        title: "Approve file write without transcript",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          // waiting_steps present with CORTEX_STEP_TYPE_UNSPECIFIED (0)
          waitingSteps: [{ stepType: 0, status: 9, stepIndex: 3 }],
        }),
      }),
    ]);

    const questionTail = [
      'partial_truncated_prefix","status":"DONE"}',
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 7 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 8,
        tool_calls: [{ name: "ask_question", args: { question: "Use SQLite?" } }],
      }),
    ].join("\n");
    environment.headTails.set(questionTranscriptPath, { head: "", tail: questionTail });

    const approvalTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "run_command", args: { CommandLine: "terraform apply" } }],
      }),
    ].join("\n");
    environment.headTails.set(approvalTranscriptPath, { head: approvalTail, tail: approvalTail });

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect(transcriptReads).toHaveBeenCalledWith(questionTranscriptPath, 65_536);
    expect(transcriptReads).toHaveBeenCalledWith(approvalTranscriptPath, 65_536);
    expect(transcriptReads).toHaveBeenCalledTimes(3);

    expect(byID.get("ag-opaque-question")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });
    expect(byID.get("ag-opaque-approval")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      attention: { kind: "permission", evidence: "current", observedAt: now.toISOString() },
    });
    expect(byID.get("ag-unspecified-no-transcript")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      attention: { kind: "permission", evidence: "current", observedAt: now.toISOString() },
    });
  });

  it("fails closed on malformed or wire-shifted inner waiting_steps bytes without triggering false Approval required alerts", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-shifted-waiting-wrapper.pbtxt`,
      `last_user_view_time:{seconds:${viewedSec}}`,
    );
    const transcriptPath = (id: string) =>
      `${home}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-truncated-waiting-step",
        title: "Truncated bytes inside waiting_steps",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ rawBytes: [0x0a, 0x05, 0x08] }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-shifted-waiting-wrapper",
        title: "Shifted field #1 wire type inside waiting_steps",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ rawBytes: [0x08, 0x01] }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-truncated-inner-step",
        title: "Truncated nested Step payload inside waiting_steps",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ rawBytes: [0x0a, 0x03, 0x0a, 0x05, 0x01] }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-malformed-waiting-with-question",
        title: "Malformed waiting_steps falls back to transcript ask_question",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ rawBytes: [0x0a, 0x05, 0x08] }],
        }),
      }),
    ]);

    const runCommandTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-truncated-waiting-step"), {
      head: runCommandTail,
      tail: runCommandTail,
    });

    const askQuestionTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: { question: "Continue?" } }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-malformed-waiting-with-question"), {
      head: askQuestionTail,
      tail: askQuestionTail,
    });

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    expect(snapshot.sessions).toHaveLength(4);
    expect(byID.get("ag-truncated-waiting-step")).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
    });
    expect(byID.get("ag-truncated-waiting-step")?.attention).toBeUndefined();

    expect(byID.get("ag-shifted-waiting-wrapper")).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
    });
    expect(byID.get("ag-shifted-waiting-wrapper")?.attention).toBeUndefined();

    expect(byID.get("ag-truncated-inner-step")).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
    });
    expect(byID.get("ag-truncated-inner-step")?.attention).toBeUndefined();

    expect(byID.get("ag-malformed-waiting-with-question")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });
  });

  it("fails closed when raw_summary_hex is missing, truncated, or wire-shifted, detecting unanswered ask_question from transcript tail and clearing once answered", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
    for (const id of [
      "ag-shifted-wire",
      "ag-missing-answered",
      "ag-missing-superseded",
      "ag-missing-followed-by-reply",
      "ag-missing-canceled",
    ]) {
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/${id}.pbtxt`,
        `last_user_view_time:{seconds:${viewedSec}}`,
      );
    }
    const transcriptPath = (id: string) =>
      `${home}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-truncated-blob",
        title: "Truncated blob with multi-tool ask_question",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: "0AFF",
      }),
      summaryRow({
        conversation_id: "ag-shifted-wire",
        title: "Shifted field #8 wire type",
        status: "CASCADE_RUN_STATUS_IDLE",
        // Field #8 encoded with wire type 0 (varint) instead of length-delimited message (wire type 2)
        raw_summary_hex: "4001",
      }),
      summaryRow({
        conversation_id: "ag-missing-answered",
        title: "Missing blob already answered",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "ag-missing-superseded",
        title: "Missing blob superseded by user input",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "ag-missing-followed-by-reply",
        title: "Missing blob followed by planner reply",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "ag-missing-canceled",
        title: "Missing blob with canceled planner response",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: "",
      }),
    ]);

    const partialMultiTool = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [
          { name: "read_file", args: { Path: "/tmp/a" } },
          { name: "ask_question", args: { question: "Proceed?" } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", status: "DONE", step_index: 3 }),
      JSON.stringify({ type: "CHECKPOINT", status: "DONE", step_index: 4 }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-truncated-blob"), {
      head: partialMultiTool,
      tail: partialMultiTool,
    });

    const singleUnanswered = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: { question: "Pick env" } }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-shifted-wire"), {
      head: singleUnanswered,
      tail: singleUnanswered,
    });

    const fullyAnswered = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [
          { name: "read_file", args: {} },
          { name: "ask_question", args: {} },
        ],
      }),
      JSON.stringify({ type: "GENERIC", status: "DONE", step_index: 3 }),
      JSON.stringify({ type: "GENERIC", status: "DONE", step_index: 4 }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-missing-answered"), {
      head: fullyAnswered,
      tail: fullyAnswered,
    });

    const superseded = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: {} }],
      }),
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 3 }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-missing-superseded"), {
      head: superseded,
      tail: superseded,
    });

    const followedByReply = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: {} }],
      }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", step_index: 3, content: "Done." }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-missing-followed-by-reply"), {
      head: followedByReply,
      tail: followedByReply,
    });

    const canceledPlanner = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: {} }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-missing-canceled"), {
      head: canceledPlanner,
      tail: canceledPlanner,
    });

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));

    // Zero conversations dropped despite malformed/shifted/missing blobs
    expect(snapshot.sessions).toHaveLength(6);

    expect(byID.get("ag-truncated-blob")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });
    expect(byID.get("ag-shifted-wire")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });
    for (const id of [
      "ag-missing-answered",
      "ag-missing-superseded",
      "ag-missing-followed-by-reply",
      "ag-missing-canceled",
    ]) {
      expect(byID.get(id)).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
      });
      expect(byID.get(id)?.attention).toBeUndefined();
    }

    // Next refresh: matching GENERIC tool result is written -> Needs you clears promptly
    const nowAnswered = `${singleUnanswered}\n${JSON.stringify({ type: "GENERIC", status: "DONE", step_index: 3 })}`;
    environment.headTails.set(transcriptPath("ag-shifted-wire"), {
      head: nowAnswered,
      tail: nowAnswered,
    });
    const cleared = await repository.refresh();
    const clearedRow = cleared.sessions.find((session) => session.id === "ag-shifted-wire")!;
    expect(clearedRow).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
    });
    expect(clearedRow.attention).toBeUndefined();
  });

  it("downgrades current Needs you attention to last_known during temporary DB read errors and recovers cleanly", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-waiting-question",
        title: "Need user answer",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ stepType: 138, status: 9, stepIndex: 5 }],
        }),
      }),
    ]);

    const repository = new SessionRepository(
      [new AntigravityProvider(environment)],
      { now: () => environment.now() },
    );
    const initial = await repository.refresh();
    expect(initial.sessions[0]).toMatchObject({
      id: "ag-waiting-question",
      lifecycleStatus: "needs_you",
      attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
    });

    environment.currentNow = new Date("2026-12-19T08:00:15.000Z");
    environment.sqliteError = new Error("Provider database read failed");
    const unavailable = await repository.refresh();
    expect(unavailable.sessions[0]).toMatchObject({
      id: "ag-waiting-question",
      lifecycleStatus: "unavailable",
      presence: { state: "unknown", evidence: "unavailable", observedAt: "2026-12-19T08:00:15.000Z" },
      attention: { kind: "question", evidence: "last_known", observedAt: now.toISOString() },
    });
    const unavailableMenu = menuPresentation(unavailable, [], environment.currentNow.valueOf());
    expect(unavailableMenu.navigatorPills[0]).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: {
        status: "Status unavailable",
        detailRows: [
          {
            label: "Presence",
            value: "Status unavailable: Agent Visor could not verify whether this conversation is open.",
          },
          {
            label: "Attention",
            value: "Last known: Needs you",
          },
        ],
      },
    });

    environment.sqliteError = undefined;
    environment.currentNow = new Date("2026-12-19T08:00:25.000Z");
    const recovered = await repository.refresh();
    expect(recovered.sessions[0]).toMatchObject({
      id: "ag-waiting-question",
      lifecycleStatus: "needs_you",
      presence: { state: "open", evidence: "runtime", observedAt: "2026-12-19T08:00:25.000Z" },
      attention: { kind: "question", evidence: "current", observedAt: "2026-12-19T08:00:25.000Z" },
    });
  });

  it("never mistakes historical RUNNING background command lines for live Working or Needs you", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
    for (const id of ["ag-bg-trailing-running", "ag-bg-running-then-reply"]) {
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/${id}.pbtxt`,
        `last_user_view_time:{seconds:${viewedSec}}`,
      );
    }
    const transcriptReads = vi.spyOn(environment, "readHeadTail");
    const transcriptPath = (id: string) =>
      `${home}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-bg-trailing-running",
        title: "Started dev server earlier",
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "ag-bg-running-then-reply",
        title: "Finished after background launch",
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
        raw_summary_hex: "0AFF",
      }),
    ]);

    const trailingRunning = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm run dev" } }],
      }),
      JSON.stringify({ type: "GENERIC", status: "RUNNING", step_index: 3 }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-bg-trailing-running"), {
      head: trailingRunning,
      tail: trailingRunning,
    });

    const runningThenReply = [
      trailingRunning,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 4,
        content: "The dev server is now running in the background.",
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-bg-running-then-reply"), {
      head: runningThenReply,
      tail: runningThenReply,
    });

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();

    // Transcript tail WAS inspected because raw_summary_hex was missing/malformed
    expect(transcriptReads).toHaveBeenCalledTimes(2);
    expect(snapshot.sessions).toHaveLength(2);
    for (const session of snapshot.sessions) {
      expect(session).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "acknowledged_ready",
        presence: { state: "open", evidence: "runtime" },
        sessionState: { conversation: "open", turn: "ready" },
      });
      expect(session.attention).toBeUndefined();
    }
  });

  it("never reads transcripts for routine idle chats with valid raw_summary_hex or when Antigravity.app is closed", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
    for (const id of ["ag-routine-idle-1", "ag-routine-idle-2"]) {
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/${id}.pbtxt`,
        `last_user_view_time:{seconds:${viewedSec}}`,
      );
    }
    const transcriptReads = vi.spyOn(environment, "readHeadTail");
    const transcriptPath = (id: string) =>
      `${home}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

    const staleQuestionTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: { question: "Stale?" } }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-routine-idle-1"), {
      head: staleQuestionTail,
      tail: staleQuestionTail,
    });
    environment.headTails.set(transcriptPath("ag-routine-idle-2"), {
      head: staleQuestionTail,
      tail: staleQuestionTail,
    });
    environment.headTails.set(transcriptPath("ag-closed-waiting"), {
      head: staleQuestionTail,
      tail: staleQuestionTail,
    });

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-routine-idle-1",
        title: "Routine idle chat one",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: encodeRawSummaryHex({ summary: "Routine idle chat one", trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-routine-idle-2",
        title: "Routine idle chat two",
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
        raw_summary_hex: encodeRawSummaryHex({ summary: "Routine idle chat two", trajectoryType: 4 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const idleSnapshot = await repository.refresh();
    expect(transcriptReads).not.toHaveBeenCalled();
    expect(idleSnapshot.sessions).toHaveLength(2);
    for (const session of idleSnapshot.sessions) {
      expect(session).toMatchObject({
        section: "ready",
        lifecycleStatus: "ready",
      });
      expect(session.attention).toBeUndefined();
    }

    // When Antigravity.app is closed, even waiting_steps and malformed blobs stay Saved with zero transcript reads
    environment.processRows = [];
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-closed-waiting",
        title: "Was waiting before quit",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ stepType: 138, status: 9, stepIndex: 4 }],
        }),
      }),
      summaryRow({
        conversation_id: "ag-closed-malformed",
        title: "Malformed blob while closed",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: "0AFF",
      }),
    ]);

    const closedSnapshot = await repository.refresh();
    expect(transcriptReads).not.toHaveBeenCalled();
    expect(closedSnapshot.sessions).toHaveLength(2);
    for (const session of closedSnapshot.sessions) {
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        canOpenOwner: true,
      });
      expect(session.attention).toBeUndefined();
    }
  });

  it.skipIf(process.platform !== "darwin")("tail-reads only the bounded end of a large on-disk transcript.jsonl and skips truncated leading partial lines", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "agent-visor-antigravity-tail-"));
    try {
      const antigravityDir = path.join(tempHome, ".gemini", "antigravity");
      const database = path.join(antigravityDir, "conversation_summaries.db");
      const transcriptDir = path.join(antigravityDir, "brain", "conv-large-tail", ".system_generated", "logs");
      mkdirSync(transcriptDir, { recursive: true });

      const opaqueWaitingHex = encodeRawSummaryHex({
        trajectoryType: 4,
        waitingSteps: [{ stepIndex: 99 }],
      });

      execFileSync("/usr/bin/sqlite3", [database, [
        "PRAGMA journal_mode=WAL;",
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, raw_summary BLOB, group_id TEXT);",
        "CREATE TABLE conversations_fts (conversation_id TEXT, chunk_index INTEGER, archived INTEGER);",
        `INSERT INTO conversation_summaries VALUES ('conv-large-tail', 'Large transcript chat', '', 99, '2026-12-19 07:59:00.000000+00:00', '', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', '', 0, '', '', 0, 0, '2026-12-19 07:58:00.000000+00:00', 98, '', X'${opaqueWaitingHex}', '');`,
      ].join(" ")]);

      // Build a >90 KB transcript so the 65,536-byte tail starts mid-line inside filler JSON
      const fillerLine = JSON.stringify({
        type: "GENERIC",
        status: "DONE",
        content: "x".repeat(900),
      });
      const lines = Array.from({ length: 100 }, () => fillerLine);
      lines.push(JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 98 }));
      lines.push(JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 99,
        tool_calls: [{ name: "ask_question", args: { question: "Deploy now?" } }],
      }));
      writeFileSync(path.join(transcriptDir, "transcript.jsonl"), `${lines.join("\n")}\n`);

      class RealTailEnvironment extends LiveProviderEnvironment {
        override async processes(): Promise<ProcessRecord[]> {
          return runningAntigravityProcesses;
        }
      }

      const env = new RealTailEnvironment(tempHome, { now: () => now });
      const repo = new SessionRepository([new AntigravityProvider(env)], { now: () => now });
      const snapshot = await repo.refresh();

      expect(snapshot.sessions).toMatchObject([{
        id: "conv-large-tail",
        section: "needs_you",
        lifecycleStatus: "needs_you",
        subtitle: "Answer required",
        attention: { kind: "question", evidence: "current", observedAt: now.toISOString() },
      }]);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("drives instant Working, ask_question Needs you, PostToolUse recovery, and clean Stop/USER_CANCELED settlement over the real hook socket", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "agent-visor-ag-hook-flow-"));
    const socketPath = path.join(tempDir, "hooks.sock");
    const environment = new AntigravityFixtureEnvironment();
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-hook-1.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:20:00.000Z") / 1_000)}}`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-hook-1",
        title: "Hook lifecycle chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:15:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    const hookSocket = await startHookSocket({ socketPath, repository });
    try {
      const initial = await repository.refresh();
      expect(initial.sessions).toMatchObject([{
        id: "ag-hook-1",
        section: "history",
        lifecycleStatus: "saved",
      }]);

      // 1. PreInvocation -> instant Working (before DB updates, and survives a refresh while DB lags)
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-hook-1",
        hookEventName: "PreInvocation",
        workspacePaths: ["/Users/me/Code/agent-visor"],
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "working",
        lifecycleStatus: "working",
        presence: { state: "open", evidence: "runtime" },
        sessionState: { conversation: "open", turn: "working" },
      });
      expect(menuPresentation(repository.current(), [], Date.now()).pills[0]).toMatchObject({
        id: "ag-hook-1",
        phase: "working",
        lifecycleStatus: "working",
        inspector: { status: "Working" },
      });
      // Still Working across a DB poll before SQLite flushes RUNNING
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "working",
        lifecycleStatus: "working",
      });

      // 2. PreToolUse (ask_question) -> instant Needs you ("Answer required", kind: "question")
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-hook-1",
        hookEventName: "PreToolUse",
        toolCall: { id: "tc-q", name: "ask_question", args: { question: "Proceed?" } },
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "needs_you",
        lifecycleStatus: "needs_you",
        subtitle: "Answer required",
        presence: { state: "open", evidence: "runtime" },
        attention: { kind: "question", evidence: "current" },
      });
      expect(menuPresentation(repository.current(), [], Date.now()).pills[0]).toMatchObject({
        id: "ag-hook-1",
        phase: "needs_you",
        lifecycleStatus: "needs_you",
        subtitle: "Answer required",
        inspector: { status: "Needs you" },
      });

      // Simulate DB catching up to waiting_steps for ask_question
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-hook-1",
          title: "Hook lifecycle chat",
          status: "CASCADE_RUN_STATUS_RUNNING",
          last_modified_time: "2026-12-19 07:59:30.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({
            trajectoryType: 4,
            waitingSteps: [{ stepType: 138, status: 9, stepIndex: 5 }],
          }),
        }),
      ]);
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "needs_you",
        subtitle: "Answer required",
        attention: { kind: "question", evidence: "current" },
      });

      // 3. PostToolUse (ask_question) -> instantly clears Needs you back to Working even before DB clears waiting_steps
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-hook-1",
        hookEventName: "PostToolUse",
        toolCall: { id: "tc-q", name: "ask_question", args: {} },
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "working",
        lifecycleStatus: "working",
        presence: { state: "open", evidence: "runtime" },
        sessionState: { conversation: "open", turn: "working" },
      });
      expect(repository.current().sessions[0]?.attention).toBeUndefined();
      // Survives poll even if DB briefly still holds the pre-PostToolUse waiting_steps row
      const duringLag = await repository.refresh();
      expect(duringLag.sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "working",
        lifecycleStatus: "working",
      });
      expect(duringLag.sessions[0]?.attention).toBeUndefined();

      // 4. Stop with USER_CANCELED -> clean idle settlement, never failureAlert or Needs you
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-hook-1",
        hookEventName: "Stop",
        terminationReason: "USER_CANCELED",
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "ready",
        lifecycleStatus: "ready",
      });
      expect(repository.current().sessions[0]?.failureAlert).toBeUndefined();
      expect(repository.current().sessions[0]?.attention).toBeUndefined();

      // 5. DB settles to IDLE and user views chat -> clears Unopened completion and stays steady green Ready while < 30m, then grays to Saved past 30m
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-hook-1",
          title: "Hook lifecycle chat",
          status: "CASCADE_RUN_STATUS_IDLE",
          last_modified_time: "2026-12-19 07:59:45.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
        }),
      ]);
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/ag-hook-1.pbtxt`,
        `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T08:00:00.000Z") / 1_000)}}`,
      );
      const settled = await repository.refresh();
      expect(settled.sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "ready",
        lifecycleStatus: "ready",
        attentionTier: "acknowledged_ready",
        presence: { state: "open", evidence: "runtime" },
      });
      expect(settled.sessions[0]?.completionUnseen).toBeUndefined();
      expect(settled.sessions[0]?.failureAlert).toBeUndefined();

      environment.currentNow = new Date("2026-12-19T08:30:00.000Z");
      const agedSettled = await repository.refresh();
      expect(agedSettled.sessions[0]).toMatchObject({
        id: "ag-hook-1",
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
      });
    } finally {
      await hookSocket.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("alerts on Stop ERROR and MAX_TOKEN_BUDGET_EXCEEDED, dismisses via right-click Dismiss failure, recovers on next turn, and clears on app quit", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "agent-visor-ag-failure-"));
    const socketPath = path.join(tempDir, "hooks.sock");
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-err-1",
        title: "Failing turn chat",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    const hookSocket = await startHookSocket({ socketPath, repository });
    try {
      await repository.refresh();

      // 1. Stop with ERROR -> instant Needs you ("Stopped with an error", failureAlert: true)
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-err-1",
        hookEventName: "Stop",
        terminationReason: "ERROR",
        error: "Upstream 500",
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "needs_you",
        lifecycleStatus: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
        presence: { state: "open", evidence: "runtime" },
      });
      expect(menuPresentation(repository.current(), [], Date.now()).pills).toContainEqual(
        expect.objectContaining({
          id: "ag-err-1",
          phase: "needs_you",
          lifecycleStatus: "needs_you",
          subtitle: "Stopped with an error",
          failureAlert: true,
        }),
      );

      // Survives refresh when DB flushes to IDLE (and also while DB briefly lags at RUNNING)
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
      });
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-err-1",
          title: "Failing turn chat",
          status: "CASCADE_RUN_STATUS_IDLE",
          last_modified_time: "2026-12-19 07:59:10.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
        }),
      ]);
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
      });

      // 2. Right-click Dismiss failure -> history, "Antigravity session failed", failureAlert: false, removed from pills
      const dispatched: unknown[] = [];
      await activateMenuPill(
        { version: 1, type: "event", event: "activate_pill", sessionId: "ag-err-1", intent: "dismiss" },
        repository,
        (message) => dispatched.push(message),
      );
      expect(dispatched).toEqual([]);
      expect(repository.current().sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "history",
        subtitle: "Antigravity session failed",
        failureAlert: false,
        lifecycleStatus: "saved",
      });
      const afterDismissMenu = menuPresentation(repository.current(), [], Date.now());
      expect(afterDismissMenu.pills).not.toContainEqual(expect.objectContaining({ id: "ag-err-1" }));
      expect(afterDismissMenu.navigatorPills).toContainEqual(
        expect.objectContaining({ id: "ag-err-1", failureAlert: false }),
      );

      // Stays dismissed across subsequent DB refresh
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "history",
        subtitle: "Antigravity session failed",
        failureAlert: false,
      });

      // 3. Starting a new turn clears failureAlert cleanly
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-err-1",
        hookEventName: "PreInvocation",
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "working",
        lifecycleStatus: "working",
      });
      expect(repository.current().sessions[0]?.failureAlert).toBeUndefined();

      // 4. Subsequent MAX_TOKEN_BUDGET_EXCEEDED re-alerts, and can be dismissed BEFORE refresh() runs
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-err-1",
        hookEventName: "Stop",
        terminationReason: "EXECUTOR_TERMINATION_REASON_MAX_TOKEN_BUDGET_EXCEEDED",
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
      });

      repository.acknowledgeFailure("ag-err-1");
      expect(repository.current().sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "history",
        subtitle: "Antigravity session failed",
        failureAlert: false,
      });

      // 5. DB starting a new active run clears dismissed failure; quitting Antigravity clears active failure to Saved
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-err-1",
          title: "Failing turn chat",
          status: "CASCADE_RUN_STATUS_RUNNING",
          last_modified_time: "2026-12-19 07:59:50.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
        }),
      ]);
      const resumed = await repository.refresh();
      expect(resumed.sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "working",
        lifecycleStatus: "working",
      });
      expect(resumed.sessions[0]?.failureAlert).toBeUndefined();

      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-err-1",
        hookEventName: "Stop",
        terminationReason: "ERROR",
      });
      await expect.poll(() => repository.current().sessions[0]?.failureAlert).toBe(true);

      environment.processRows = [];
      environment.files.set(
        `${home}/.gemini/antigravity/annotations/ag-err-1.pbtxt`,
        `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T08:00:00.000Z") / 1_000)}}`,
      );
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-err-1",
          title: "Failing turn chat",
          status: "CASCADE_RUN_STATUS_IDLE",
          last_modified_time: "2026-12-19 07:59:55.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
        }),
      ]);
      const afterQuit = await repository.refresh();
      expect(afterQuit.sessions[0]).toMatchObject({
        id: "ag-err-1",
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
      });
      expect(afterQuit.sessions[0]?.failureAlert).toBeUndefined();
    } finally {
      await hookSocket.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("suppresses unmatched subagent hooks without synthesizing phantom sessions and reconciles parent subagent state automatically", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "agent-visor-ag-subagent-hook-"));
    const socketPath = path.join(tempDir, "hooks.sock");
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-parent",
        title: "Coordinate subagent work",
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-sub-1",
        title: "Explorer helper",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "ag-parent",
        nesting_depth: 1,
        killed: 0,
        agent_name: "explorer",
        last_modified_time: "2026-12-19 07:59:10.000000+00:00",
      }),
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    const hookSocket = await startHookSocket({ socketPath, repository });
    try {
      const initial = await repository.refresh();
      expect(initial.sessions.map((session) => session.id)).toEqual(["ag-parent"]);
      expect(initial.sessions[0]).toMatchObject({
        id: "ag-parent",
        section: "working",
        runningAgents: { count: 1, description: "explorer" },
      });

      // Subagent fires every lifecycle/question/error hook -> never appears as a top-level session or pill
      for (const payload of [
        { conversationId: "ag-sub-1", hookEventName: "SessionStart" },
        { conversationId: "ag-sub-1", hookEventName: "PreInvocation" },
        { conversationId: "ag-sub-1", hookEventName: "PreToolUse", toolCall: { name: "ask_question" } },
        { conversationId: "ag-sub-1", hookEventName: "PostToolUse", toolCall: { name: "ask_question" } },
        { conversationId: "ag-sub-1", hookEventName: "Stop", terminationReason: "ERROR", error: "Subagent error" },
      ]) {
        await runAntigravityHookScript(socketPath, payload);
      }
      await repository.refresh();
      expect(repository.current().sessions.map((session) => session.id)).toEqual(["ag-parent"]);
      expect(menuPresentation(repository.current(), [], Date.now()).pills.map((pill) => pill.id))
        .toEqual(["ag-parent"]);
      expect(repository.current().sessions[0]).toMatchObject({
        id: "ag-parent",
        section: "working",
        runningAgents: { count: 1, description: "explorer" },
      });

      // Parent Stop while child subagent is still running must NOT prematurely settle parent to Ready
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-parent",
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
      });
      await expect.poll(() => repository.current().sessions[0]?.section).toBe("working");
      expect(repository.current().sessions[0]).toMatchObject({
        id: "ag-parent",
        section: "working",
        runningAgents: { count: 1, description: "explorer" },
      });

      // Subagent finishes in DB and fires Stop -> unmatched subagent hook triggers reconciliation so parent settles automatically
      environment.sqliteRows.set(antigravityDatabase, [
        summaryRow({
          conversation_id: "ag-parent",
          title: "Coordinate subagent work",
          status: "CASCADE_RUN_STATUS_IDLE",
          not_fully_idle: 0,
          last_modified_time: "2026-12-19 07:59:30.000000+00:00",
          raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
        }),
        summaryRow({
          conversation_id: "ag-sub-1",
          title: "Explorer helper",
          status: "CASCADE_RUN_STATUS_IDLE",
          parent_conversation_id: "ag-parent",
          nesting_depth: 1,
          killed: 0,
          agent_name: "explorer",
          last_modified_time: "2026-12-19 07:59:30.000000+00:00",
        }),
      ]);
      await runAntigravityHookScript(socketPath, {
        conversationId: "ag-sub-1",
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
      });
      await expect.poll(() => repository.current().sessions[0]).toMatchObject({
        id: "ag-parent",
        section: "ready",
        lifecycleStatus: "ready",
        completionUnseen: true,
      });
      expect(repository.current().sessions.map((session) => session.id)).toEqual(["ag-parent"]);
    } finally {
      await hookSocket.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps a clicked Stop-hook Unopened completion cleared across lagging and caught-up DB polls, and clears stale turnId on new Stop hooks", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const annotationsDir = `${home}/.gemini/antigravity/annotations`;
    environment.files.set(
      `${annotationsDir}/ag-stale-turn.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:50:00.000Z") / 1_000)}} marked_as_unread:true`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-stop-ack",
        title: "Stop hook click ack",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-stale-turn",
        title: "Previously marked unread chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:50:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    const helper = new FakeNativeHelper();
    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    repository.setControls(new NativeSessionControls(helper));

    await repository.refresh();
    // Acknowledge the prior marked_as_unread completion on ag-stale-turn (which gave it a turnId)
    expect(await repository.focusSession("ag-stale-turn")).toBeUndefined();
    expect(repository.current().sessions.find((s) => s.id === "ag-stale-turn")?.completionUnseen).not.toBe(true);

    // 1. Stop hook arrives on ag-stop-ack -> immediate green Unopened completion
    repository.applyHook({
      sessionId: "ag-stop-ack",
      provider: "antigravity",
      event: "Stop",
      status: "idle",
      receivedAt: "2026-12-19T07:59:30.000Z",
    });
    expect(repository.current().sessions.find((s) => s.id === "ag-stop-ack")).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });
    expect(menuPresentation(repository.current(), [], environment.now().valueOf()).pills
      .find((pill) => pill.id === "ag-stop-ack")).toMatchObject({
      attentionTier: "ready",
      completionUnseen: true,
    });

    // 2. User clicks the green pill before SQLite catches up -> focus succeeds, green badge clears
    const dispatched: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-stop-ack" },
      repository,
      (message) => dispatched.push(message),
    );
    expect(dispatched).toEqual([]);
    expect(repository.current().sessions.find((s) => s.id === "ag-stop-ack")?.completionUnseen).not.toBe(true);
    expect(repository.current().sessions.find((s) => s.id === "ag-stop-ack")?.attentionTier).toBe("acknowledged_ready");

    // 3. Next DB poll arrives while SQLite still briefly lags at RUNNING -> badge stays cleared
    const lagging = await repository.refresh();
    expect(lagging.sessions.find((s) => s.id === "ag-stop-ack")?.completionUnseen).not.toBe(true);
    expect(lagging.sessions.find((s) => s.id === "ag-stop-ack")?.attentionTier).toBe("acknowledged_ready");

    // 4. DB catches up to IDLE with last_modified_time 2s after the Stop hook -> badge MUST NOT re-arm
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-stop-ack",
        title: "Stop hook click ack",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:59:32.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-stale-turn",
        title: "Previously marked unread chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:50:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);
    const caughtUp = await repository.refresh();
    expect(caughtUp.sessions.find((s) => s.id === "ag-stop-ack")?.completionUnseen).not.toBe(true);
    expect(caughtUp.sessions.find((s) => s.id === "ag-stop-ack")?.attentionTier).toBe("acknowledged_ready");
    expect(menuPresentation(caughtUp, [], environment.now().valueOf()).pills
      .find((pill) => pill.id === "ag-stop-ack")?.completionUnseen).toBeUndefined();

    // 5. Repeat poll with the same DB row still stays cleared
    const repeated = await repository.refresh();
    expect(repeated.sessions.find((s) => s.id === "ag-stop-ack")?.completionUnseen).not.toBe(true);
    expect(repeated.sessions.find((s) => s.id === "ag-stop-ack")?.attentionTier).toBe("acknowledged_ready");

    // 6. A genuinely newer reply later re-arms Unopened completion
    environment.currentNow = new Date("2026-12-19T08:02:00.000Z");
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-stop-ack",
        title: "Stop hook click ack",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 08:01:30.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-stale-turn",
        title: "Previously marked unread chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:50:00.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);
    const newer = await repository.refresh();
    expect(newer.sessions.find((s) => s.id === "ag-stop-ack")).toMatchObject({
      attentionTier: "ready",
      completionUnseen: true,
    });

    // 7. Stop hook on ag-stale-turn clears stale prior turnId -> lights up green -> click clears -> DB poll with timestamp 1s earlier stays cleared
    repository.applyHook({
      sessionId: "ag-stale-turn",
      provider: "antigravity",
      event: "Stop",
      status: "idle",
      receivedAt: "2026-12-19T08:01:55.000Z",
    });
    expect(repository.current().sessions.find((s) => s.id === "ag-stale-turn")).toMatchObject({
      section: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });
    expect(await repository.focusSession("ag-stale-turn")).toBeUndefined();
    expect(repository.current().sessions.find((s) => s.id === "ag-stale-turn")?.completionUnseen).not.toBe(true);

    environment.files.set(
      `${annotationsDir}/ag-stale-turn.pbtxt`,
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:50:00.000Z") / 1_000)}} marked_as_unread:false`,
    );
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-stale-turn",
        title: "Previously marked unread chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 08:01:54.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);
    const staleSettled = await repository.refresh();
    expect(staleSettled.sessions.find((s) => s.id === "ag-stale-turn")?.completionUnseen).not.toBe(true);
    expect(staleSettled.sessions.find((s) => s.id === "ag-stale-turn")?.attentionTier).toBe("acknowledged_ready");
  });

  it("keeps a first-turn StopFailure alert visible when the initial DB poll briefly reports RUNNING until dismissed or a new turn begins", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-first-turn-err",
        title: "Brand-new failing chat",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:55.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-first-turn-retry",
        title: "Brand-new chat that retries",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 07:59:55.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);

    // Never refreshed yet -> dbSnap is undefined when StopFailure arrives
    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });

    repository.applyHook({
      sessionId: "ag-first-turn-err",
      provider: "antigravity",
      event: "StopFailure",
      status: "error",
      receivedAt: "2026-12-19T07:59:56.000Z",
    });
    repository.applyHook({
      sessionId: "ag-first-turn-retry",
      provider: "antigravity",
      event: "StopFailure",
      status: "error",
      receivedAt: "2026-12-19T07:59:56.000Z",
    });

    // First DB poll still briefly reports RUNNING -> Needs you failure alert MUST stay visible
    const firstPoll = await repository.refresh();
    for (const id of ["ag-first-turn-err", "ag-first-turn-retry"]) {
      expect(firstPoll.sessions.find((s) => s.id === id)).toMatchObject({
        id,
        section: "needs_you",
        lifecycleStatus: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
      });
    }
    expect(menuPresentation(firstPoll, [], now.valueOf()).pills).toContainEqual(
      expect.objectContaining({
        id: "ag-first-turn-err",
        phase: "needs_you",
        failureAlert: true,
      }),
    );

    // Second lagging DB poll still reporting same RUNNING row keeps alert visible
    const stillLagging = await repository.refresh();
    expect(stillLagging.sessions.find((s) => s.id === "ag-first-turn-err")).toMatchObject({
      section: "needs_you",
      failureAlert: true,
    });

    // DB settles to IDLE -> alert remains visible
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-first-turn-err",
        title: "Brand-new failing chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:59:57.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-first-turn-retry",
        title: "Brand-new chat that retries",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:59:57.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);
    const settled = await repository.refresh();
    for (const id of ["ag-first-turn-err", "ag-first-turn-retry"]) {
      expect(settled.sessions.find((s) => s.id === id)).toMatchObject({
        section: "needs_you",
        subtitle: "Stopped with an error",
        failureAlert: true,
      });
    }

    // Dismissing ag-first-turn-err clears its alert; starting a new turn on ag-first-turn-retry clears its alert to Working
    repository.acknowledgeFailure("ag-first-turn-err");
    expect(repository.current().sessions.find((s) => s.id === "ag-first-turn-err")).toMatchObject({
      section: "history",
      subtitle: "Antigravity session failed",
      failureAlert: false,
    });

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-first-turn-err",
        title: "Brand-new failing chat",
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-19 07:59:57.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
      summaryRow({
        conversation_id: "ag-first-turn-retry",
        title: "Brand-new chat that retries",
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-19 08:00:05.000000+00:00",
        raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
      }),
    ]);
    const afterNextTurn = await repository.refresh();
    expect(afterNextTurn.sessions.find((s) => s.id === "ag-first-turn-err")).toMatchObject({
      section: "history",
      subtitle: "Antigravity session failed",
      failureAlert: false,
    });
    expect(afterNextTurn.sessions.find((s) => s.id === "ag-first-turn-retry")).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
    });
    expect(afterNextTurn.sessions.find((s) => s.id === "ag-first-turn-retry")?.failureAlert).toBeUndefined();
  });

  it("skips missing-raw_summary transcript fallback when Antigravity hooks are connected, caches hooks.json by stamp, and runs fallback when disconnected", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const hooksConfigPath = `${home}/.gemini/config/hooks.json`;
    const viewedSec = Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000);
    environment.files.set(
      `${home}/.gemini/antigravity/annotations/ag-missing-blob-idle.pbtxt`,
      `last_user_view_time:{seconds:${viewedSec}}`,
    );
    const transcriptPath = (id: string) =>
      `${home}/.gemini/antigravity/brain/${id}/.system_generated/logs/transcript.jsonl`;

    const askQuestionTail = [
      JSON.stringify({ type: "USER_INPUT", status: "DONE", step_index: 1 }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 2,
        tool_calls: [{ name: "ask_question", args: { question: "Ship now?" } }],
      }),
    ].join("\n");
    environment.headTails.set(transcriptPath("ag-missing-blob-idle"), {
      head: askQuestionTail,
      tail: askQuestionTail,
    });
    environment.headTails.set(transcriptPath("ag-opaque-waiting-connected"), {
      head: askQuestionTail,
      tail: askQuestionTail,
    });

    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-missing-blob-idle",
        title: "Missing raw summary while idle",
        status: "CASCADE_RUN_STATUS_IDLE",
        raw_summary_hex: "",
      }),
      summaryRow({
        conversation_id: "ag-opaque-waiting-connected",
        title: "Opaque waiting step with hooks connected",
        status: "CASCADE_RUN_STATUS_RUNNING",
        raw_summary_hex: encodeRawSummaryHex({
          trajectoryType: 4,
          waitingSteps: [{ stepIndex: 5 }],
        }),
      }),
    ]);

    const connectedHooksJson = JSON.stringify({
      lcu: { Stop: [{ type: "command", command: "lcu-hook" }] },
      "agent-visor": {
        PreToolUse: [{
          matcher: "*",
          hooks: [{ type: "command", command: "python3 '/Users/me/.gemini/antigravity/hooks/agent-visor-antigravity-state.py'", timeout: 5 }],
        }],
      },
    });
    environment.files.set(hooksConfigPath, connectedHooksJson);
    environment.stamps.set(hooksConfigPath, {
      modifiedAt: new Date("2026-12-19T07:50:00.000Z"),
      size: connectedHooksJson.length,
    });

    const transcriptReads = vi.spyOn(environment, "readHeadTail");
    const fileReads = vi.spyOn(environment, "read");
    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });

    // Poll 1: hooks connected -> skips missing-raw_summary fallback on idle chat, still disambiguates valid opaque waiting_steps
    const connectedPoll1 = await repository.refresh();
    const byID1 = new Map(connectedPoll1.sessions.map((session) => [session.id, session]));
    expect(byID1.get("ag-missing-blob-idle")).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
    });
    expect(byID1.get("ag-missing-blob-idle")?.attention).toBeUndefined();
    expect(byID1.get("ag-opaque-waiting-connected")).toMatchObject({
      section: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current" },
    });
    expect(transcriptReads).toHaveBeenCalledTimes(1);
    expect(transcriptReads).toHaveBeenCalledWith(transcriptPath("ag-opaque-waiting-connected"), 65_536);
    expect(fileReads.mock.calls.filter(([target]) => target === hooksConfigPath)).toHaveLength(1);

    // Poll 2: hooks.json stamp unchanged -> zero extra reads of hooks.json, still skips idle missing-raw_summary fallback
    transcriptReads.mockClear();
    fileReads.mockClear();
    const connectedPoll2 = await repository.refresh();
    expect(connectedPoll2.sessions.find((s) => s.id === "ag-missing-blob-idle")?.attention).toBeUndefined();
    expect(transcriptReads).toHaveBeenCalledTimes(1);
    expect(transcriptReads).toHaveBeenCalledWith(transcriptPath("ag-opaque-waiting-connected"), 65_536);
    expect(fileReads.mock.calls.filter(([target]) => target === hooksConfigPath)).toHaveLength(0);

    // Poll 3: disconnect hooks (only lcu remains, new stamp) -> missing-raw_summary transcript fallback runs again
    const disconnectedHooksJson = JSON.stringify({
      lcu: { Stop: [{ type: "command", command: "lcu-hook" }] },
    });
    environment.files.set(hooksConfigPath, disconnectedHooksJson);
    environment.stamps.set(hooksConfigPath, {
      modifiedAt: new Date("2026-12-19T08:00:00.000Z"),
      size: disconnectedHooksJson.length,
    });
    transcriptReads.mockClear();
    fileReads.mockClear();

    const disconnectedPoll = await repository.refresh();
    expect(disconnectedPoll.sessions.find((s) => s.id === "ag-missing-blob-idle")).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      attention: { kind: "question", evidence: "current" },
    });
    expect(transcriptReads).toHaveBeenCalledWith(transcriptPath("ag-missing-blob-idle"), 65_536);
    expect(fileReads.mock.calls.filter(([target]) => target === hooksConfigPath)).toHaveLength(1);
  });

  it("separates main-agent activity from active child subagents during discovery without false Ready promotion", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const idleMainRow = summaryRow({
      conversation_id: "ag-main-idle",
      title: "Main idle waiting on worker",
      status: "CASCADE_RUN_STATUS_IDLE",
      not_fully_idle: 1,
      last_modified_time: "2026-12-19 07:59:30.000000+00:00",
    });
    const idleMainChild = summaryRow({
      conversation_id: "ag-main-idle-child",
      title: "Explorer worker",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "ag-main-idle",
      nesting_depth: 1,
      killed: 0,
      agent_name: "explorer",
      last_modified_time: "2026-12-19 07:59:40.000000+00:00",
    });
    const busyMainRow = summaryRow({
      conversation_id: "ag-main-busy",
      title: "Main and worker both active",
      status: "CASCADE_RUN_STATUS_RUNNING",
      last_modified_time: "2026-12-19 07:59:35.000000+00:00",
    });
    const busyMainChild = summaryRow({
      conversation_id: "ag-main-busy-child",
      title: "Coder worker",
      status: "CASCADE_RUN_STATUS_BUSY",
      parent_conversation_id: "ag-main-busy",
      nesting_depth: 1,
      killed: 0,
      agent_name: "coder",
      last_modified_time: "2026-12-19 07:59:40.000000+00:00",
    });
    const readyRow = summaryRow({
      conversation_id: "ag-unopened-ready",
      title: "Truly finished task",
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-19 07:58:00.000000+00:00",
    });
    environment.sqliteRows.set(antigravityDatabase, [
      idleMainRow,
      idleMainChild,
      busyMainRow,
      busyMainChild,
      readyRow,
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();

    const mainIdle = snapshot.sessions.find((session) => session.id === "ag-main-idle")!;
    expect(mainIdle).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      attentionTier: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer", mainReady: true },
    });
    expect(mainIdle.completionUnseen).not.toBe(true);

    const mainBusy = snapshot.sessions.find((session) => session.id === "ag-main-busy")!;
    expect(mainBusy).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      subtitle: "1 agent running · coder",
      runningAgents: { count: 1, description: "coder" },
    });
    expect(mainBusy.runningAgents?.mainReady).toBeUndefined();

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.map((pill) => pill.id)).toEqual([
      "ag-unopened-ready",
      "ag-main-busy",
      "ag-main-idle",
    ]);
    const mainIdlePill = menu.pills.find((pill) => pill.id === "ag-main-idle")!;
    expect(mainIdlePill).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      backgroundAgentCount: 1,
      mainAgentReady: true,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "Main ready · 1 running · explorer" }],
      },
    });
    expect(mainIdlePill.accessibilityLabel).toContain("Working, Main ready, 1 agent running");
    expect(mainIdlePill.completionUnseen).toBeUndefined();

    const mainBusyPill = menu.pills.find((pill) => pill.id === "ag-main-busy")!;
    expect(mainBusyPill).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      subtitle: "1 agent running · coder",
      backgroundAgentCount: 1,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "1 running · coder" }],
      },
    });
    expect(mainBusyPill.mainAgentReady).toBeUndefined();
    expect(mainBusyPill.accessibilityLabel).toContain("Working, 1 agent running");
    expect(mainBusyPill.accessibilityLabel).not.toContain("Main ready");

    // When the child finishes, main-idle settles cleanly to Ready with Unopened completion and no agent markers
    idleMainChild.status = "CASCADE_RUN_STATUS_IDLE";
    const settled = await repository.refresh();
    const settledIdle = settled.sessions.find((session) => session.id === "ag-main-idle")!;
    expect(settledIdle).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      attentionTier: "ready",
      completionUnseen: true,
    });
    expect(settledIdle.runningAgents).toBeUndefined();
    const settledMenu = menuPresentation(settled, [], now.valueOf());
    const settledPill = settledMenu.pills.find((pill) => pill.id === "ag-main-idle")!;
    expect(settledPill.backgroundAgentCount).toBeUndefined();
    expect(settledPill.mainAgentReady).toBeUndefined();

    // Closing Antigravity clears active subagents and mainReady on remaining rows cleanly
    environment.processRows = [];
    const closed = await repository.refresh();
    const closedBusy = closed.sessions.find((session) => session.id === "ag-main-busy")!;
    expect(closedBusy).toMatchObject({
      section: "history",
      lifecycleStatus: "saved",
    });
    expect(closedBusy.runningAgents).toBeUndefined();
    const closedPill = menuPresentation(closed, [], now.valueOf()).pills.find((pill) => pill.id === "ag-main-busy")!;
    expect(closedPill.backgroundAgentCount).toBeUndefined();
    expect(closedPill.mainAgentReady).toBeUndefined();
  });

  it("flips mainReady immediately on Stop and active working hooks while child subagents run and survives lagging DB polls", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const parentRow = summaryRow({
      conversation_id: "ag-hook-two-dot",
      title: "Two-dot hook transitions",
      status: "CASCADE_RUN_STATUS_RUNNING",
      last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
    });
    const childRow = summaryRow({
      conversation_id: "ag-hook-two-dot-child",
      title: "Background researcher",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "ag-hook-two-dot",
      nesting_depth: 1,
      killed: 0,
      agent_name: "explorer",
      last_modified_time: "2026-12-19 07:59:05.000000+00:00",
    });
    environment.sqliteRows.set(antigravityDatabase, [parentRow, childRow]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    await repository.refresh();

    // Initially both main and child are running -> mainReady absent
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      subtitle: "1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(repository.current().sessions[0]?.runningAgents?.mainReady).toBeUndefined();

    // Stop hook arrives while DB still reports parent RUNNING -> flips mainReady immediately without Ready/completionUnseen
    const afterStop = repository.applyHook({
      sessionId: "ag-hook-two-dot",
      provider: "antigravity",
      event: "Stop",
      status: "idle",
      receivedAt: "2026-12-19T08:00:01.000Z",
    });
    expect(afterStop.sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      attentionTier: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer", mainReady: true },
    });
    expect(afterStop.sessions[0]?.completionUnseen).not.toBe(true);
    expect(menuPresentation(afterStop, [], Date.parse("2026-12-19T08:00:01.000Z")).pills[0]).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      backgroundAgentCount: 1,
      mainAgentReady: true,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "Main ready · 1 running · explorer" }],
      },
    });

    // Lagging DB poll (parent still RUNNING with unchanged timestamp) keeps mainReady true
    const laggingAfterStop = await repository.refresh();
    expect(laggingAfterStop.sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer", mainReady: true },
    });
    expect(laggingAfterStop.sessions[0]?.completionUnseen).not.toBe(true);

    // DB catches up: parent becomes IDLE while child still runs -> stays mainReady true
    parentRow.status = "CASCADE_RUN_STATUS_IDLE";
    parentRow.last_modified_time = "2026-12-19 08:00:02.000000+00:00";
    const caughtUpIdle = await repository.refresh();
    expect(caughtUpIdle.sessions[0]?.runningAgents).toEqual({
      count: 1,
      description: "explorer",
      mainReady: true,
    });

    // User replies -> active working hook clears mainReady immediately without waiting for DB
    const afterResume = repository.applyHook({
      sessionId: "ag-hook-two-dot",
      provider: "antigravity",
      event: "PreInvocation",
      status: "working",
      receivedAt: "2026-12-19T08:00:05.000Z",
    });
    expect(afterResume.sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      subtitle: "1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(afterResume.sessions[0]?.runningAgents?.mainReady).toBeUndefined();
    const afterResumePill = menuPresentation(afterResume, [], Date.parse("2026-12-19T08:00:05.000Z")).pills[0]!;
    expect(afterResumePill.mainAgentReady).toBeUndefined();
    expect(afterResumePill.inspector.detailRows).toEqual([
      { label: "Agents", value: "1 running · explorer" },
    ]);

    // Lagging DB poll (parent still IDLE with unchanged timestamp) keeps mainReady cleared
    const laggingAfterResume = await repository.refresh();
    expect(laggingAfterResume.sessions[0]?.runningAgents).toEqual({
      count: 1,
      description: "explorer",
    });
    expect(laggingAfterResume.sessions[0]?.runningAgents?.mainReady).toBeUndefined();
  });

  it("preserves runningAgents without mainReady during DB-discovered Needs you (question and permission) and clears on subagent completion or app close", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const now = environment.now();
    const questionParent = summaryRow({
      conversation_id: "ag-question-agents",
      title: "Question with background worker",
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-19 07:59:10.000000+00:00",
      raw_summary_hex: encodeRawSummaryHex({
        trajectoryType: 4,
        waitingSteps: [{ stepType: 138, status: 9, stepIndex: 12 }],
      }),
    });
    const questionChild = summaryRow({
      conversation_id: "ag-question-agents-child",
      title: "Explorer worker",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "ag-question-agents",
      nesting_depth: 1,
      killed: 0,
      agent_name: "explorer",
      last_modified_time: "2026-12-19 07:59:15.000000+00:00",
    });
    const approvalParent = summaryRow({
      conversation_id: "ag-approval-agents",
      title: "Approval with background worker",
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-19 07:59:20.000000+00:00",
      raw_summary_hex: encodeRawSummaryHex({
        trajectoryType: 4,
        waitingSteps: [{ stepType: 21, status: 9, stepIndex: 7 }],
      }),
    });
    const approvalChild = summaryRow({
      conversation_id: "ag-approval-agents-child",
      title: "Coder worker",
      status: "CASCADE_RUN_STATUS_BUSY",
      parent_conversation_id: "ag-approval-agents",
      nesting_depth: 1,
      killed: 0,
      agent_name: "coder",
      last_modified_time: "2026-12-19 07:59:25.000000+00:00",
    });
    environment.sqliteRows.set(antigravityDatabase, [
      questionParent,
      questionChild,
      approvalParent,
      approvalChild,
    ]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();

    const questionSession = snapshot.sessions.find((session) => session.id === "ag-question-agents")!;
    expect(questionSession).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(questionSession.runningAgents?.mainReady).toBeUndefined();

    const approvalSession = snapshot.sessions.find((session) => session.id === "ag-approval-agents")!;
    expect(approvalSession).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      runningAgents: { count: 1, description: "coder" },
    });
    expect(approvalSession.runningAgents?.mainReady).toBeUndefined();

    const menu = menuPresentation(snapshot, [], now.valueOf());
    const questionPill = menu.pills.find((pill) => pill.id === "ag-question-agents")!;
    expect(questionPill).toMatchObject({
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      backgroundAgentCount: 1,
    });
    expect(questionPill.mainAgentReady).toBeUndefined();

    const approvalPill = menu.pills.find((pill) => pill.id === "ag-approval-agents")!;
    expect(approvalPill).toMatchObject({
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Approval required",
      backgroundAgentCount: 1,
    });
    expect(approvalPill.mainAgentReady).toBeUndefined();

    // When the question session's subagent finishes, it stays Needs you without any satellite dot.
    questionChild.status = "CASCADE_RUN_STATUS_IDLE";
    const afterSubagentDone = await repository.refresh();
    const settledQuestion = afterSubagentDone.sessions.find((session) => session.id === "ag-question-agents")!;
    expect(settledQuestion).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
    });
    expect(settledQuestion.runningAgents).toBeUndefined();
    const settledQuestionPill = menuPresentation(afterSubagentDone, [], now.valueOf())
      .pills.find((pill) => pill.id === "ag-question-agents")!;
    expect(settledQuestionPill.backgroundAgentCount).toBeUndefined();
    expect(settledQuestionPill.mainAgentReady).toBeUndefined();

    // Closing Antigravity clears Needs you and runningAgents cleanly.
    environment.processRows = [];
    const afterClose = await repository.refresh();
    const closedApproval = afterClose.sessions.find((session) => session.id === "ag-approval-agents")!;
    expect(closedApproval).toMatchObject({
      section: "history",
      lifecycleStatus: "saved",
    });
    expect(closedApproval.runningAgents).toBeUndefined();
    const closedApprovalPill = menuPresentation(afterClose, [], now.valueOf())
      .pills.find((pill) => pill.id === "ag-approval-agents")!;
    expect(closedApprovalPill.backgroundAgentCount).toBeUndefined();
    expect(closedApprovalPill.mainAgentReady).toBeUndefined();
  });

  it("preserves runningAgents with mainReady cleared across question and StopFailure hooks and lagging DB polls", async () => {
    const environment = new AntigravityFixtureEnvironment();
    const parentRow = summaryRow({
      conversation_id: "ag-hook-needs-you",
      title: "Hook Needs you with subagent",
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-19 07:59:00.000000+00:00",
      raw_summary_hex: encodeRawSummaryHex({ trajectoryType: 4 }),
    });
    const childRow = summaryRow({
      conversation_id: "ag-hook-needs-you-child",
      title: "Background researcher",
      status: "CASCADE_RUN_STATUS_RUNNING",
      parent_conversation_id: "ag-hook-needs-you",
      nesting_depth: 1,
      killed: 0,
      agent_name: "explorer",
      last_modified_time: "2026-12-19 07:59:05.000000+00:00",
    });
    environment.sqliteRows.set(antigravityDatabase, [parentRow, childRow]);

    const repository = new SessionRepository([new AntigravityProvider(environment)], {
      now: () => environment.now(),
    });
    await repository.refresh();

    // Initially parent is IDLE while child runs -> mainReady: true.
    expect(repository.current().sessions[0]?.runningAgents).toEqual({
      count: 1,
      description: "explorer",
      mainReady: true,
    });

    // ask_question hook enters Needs you immediately, preserving runningAgents and clearing mainReady.
    const afterQuestion = repository.applyHook({
      sessionId: "ag-hook-needs-you",
      provider: "antigravity",
      event: "PreToolUse",
      tool: "ask_question",
      status: "waiting_for_input",
      receivedAt: "2026-12-19T08:00:01.000Z",
    });
    expect(afterQuestion.sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(afterQuestion.sessions[0]?.runningAgents?.mainReady).toBeUndefined();
    const questionPill = menuPresentation(afterQuestion, [], Date.parse("2026-12-19T08:00:01.000Z")).pills[0]!;
    expect(questionPill).toMatchObject({
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      backgroundAgentCount: 1,
    });
    expect(questionPill.mainAgentReady).toBeUndefined();

    // Lagging DB poll keeps Needs you + runningAgents without mainReady.
    const laggingQuestion = await repository.refresh();
    expect(laggingQuestion.sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(laggingQuestion.sessions[0]?.runningAgents?.mainReady).toBeUndefined();

    // PostToolUse resumes main work -> Working with mainReady cleared.
    parentRow.status = "CASCADE_RUN_STATUS_RUNNING";
    parentRow.last_modified_time = "2026-12-19 08:00:02.000000+00:00";
    repository.applyHook({
      sessionId: "ag-hook-needs-you",
      provider: "antigravity",
      event: "PostToolUse",
      tool: "ask_question",
      status: "working",
      receivedAt: "2026-12-19T08:00:02.000Z",
    });
    await repository.refresh();

    // Stop sets mainReady: true, then StopFailure moves to Needs you with runningAgents preserved and mainReady cleared.
    repository.applyHook({
      sessionId: "ag-hook-needs-you",
      provider: "antigravity",
      event: "Stop",
      status: "idle",
      receivedAt: "2026-12-19T08:00:03.000Z",
    });
    expect(repository.current().sessions[0]?.runningAgents?.mainReady).toBe(true);

    const afterFailure = repository.applyHook({
      sessionId: "ag-hook-needs-you",
      provider: "antigravity",
      event: "StopFailure",
      status: "error",
      receivedAt: "2026-12-19T08:00:04.000Z",
    });
    expect(afterFailure.sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Stopped with an error",
      failureAlert: true,
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(afterFailure.sessions[0]?.runningAgents?.mainReady).toBeUndefined();
    const failurePill = menuPresentation(afterFailure, [], Date.parse("2026-12-19T08:00:04.000Z")).pills[0]!;
    expect(failurePill).toMatchObject({
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      failureAlert: true,
      backgroundAgentCount: 1,
    });
    expect(failurePill.mainAgentReady).toBeUndefined();

    // DB flushes the failed parent to IDLE with a newer timestamp while child is still RUNNING:
    // failure alert stays Needs you with runningAgents preserved and mainReady cleared.
    parentRow.status = "CASCADE_RUN_STATUS_IDLE";
    parentRow.last_modified_time = "2026-12-19 08:00:04.500000+00:00";
    const afterFailureFlush = await repository.refresh();
    expect(afterFailureFlush.sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      failureAlert: true,
      runningAgents: { count: 1, description: "explorer" },
    });
    expect(afterFailureFlush.sessions[0]?.runningAgents?.mainReady).toBeUndefined();

    // Dismissing the failure moves to Saved and clears runningAgents completely.
    repository.acknowledgeFailure("ag-hook-needs-you");
    expect(repository.current().sessions[0]).toMatchObject({
      section: "history",
      lifecycleStatus: "saved",
      failureAlert: false,
    });
    expect(repository.current().sessions[0]?.runningAgents).toBeUndefined();
    const afterAckRefresh = await repository.refresh();
    expect(afterAckRefresh.sessions[0]?.runningAgents).toBeUndefined();
  });

  it("strips runningAgents and clears stale Main ready / agents running subtitles on Status unavailable", async () => {
    const environment = new AntigravityFixtureEnvironment();
    environment.sqliteRows.set(antigravityDatabase, [
      summaryRow({
        conversation_id: "ag-main-ready",
        title: "Waiting on subagents",
        status: "CASCADE_RUN_STATUS_IDLE",
      }),
      summaryRow({
        conversation_id: "ag-main-ready-child",
        title: "Subagent",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "ag-main-ready",
        agent_name: "explorer",
        source: "TRAJECTORY_SOURCE_SUBAGENT",
      }),
      summaryRow({
        conversation_id: "ag-both-busy",
        title: "Both busy",
        status: "CASCADE_RUN_STATUS_RUNNING",
      }),
      summaryRow({
        conversation_id: "ag-both-busy-child",
        title: "Subagent",
        status: "CASCADE_RUN_STATUS_RUNNING",
        parent_conversation_id: "ag-both-busy",
        agent_name: "coder",
        source: "TRAJECTORY_SOURCE_SUBAGENT",
      }),
    ]);

    const provider = new AntigravityProvider(environment);
    const repository = new SessionRepository([provider], { now: () => now });
    const initial = await repository.refresh();
    expect(initial.sessions.find((s) => s.id === "ag-main-ready")).toMatchObject({
      lifecycleStatus: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer", mainReady: true },
    });
    expect(initial.sessions.find((s) => s.id === "ag-both-busy")).toMatchObject({
      lifecycleStatus: "working",
      subtitle: "1 agent running · coder",
      runningAgents: { count: 1, description: "coder" },
    });

    environment.sqliteError = new Error("Provider database read failed");
    const unavailable = await repository.refresh();
    expect(provider.discoveryAuthority()).toBe("unavailable");
    const unavailableMenu = menuPresentation(unavailable, [], now.valueOf());

    for (const id of ["ag-main-ready", "ag-both-busy"]) {
      const session = unavailable.sessions.find((candidate) => candidate.id === id)!;
      expect(session).toMatchObject({
        lifecycleStatus: "unavailable",
        presence: { state: "unknown", evidence: "unavailable" },
        subtitle: "",
      });
      expect(session.runningAgents).toBeUndefined();

      const pill = unavailableMenu.navigatorPills.find((candidate) => candidate.id === id)!;
      expect(pill).toMatchObject({
        lifecycleStatus: "unavailable",
        subtitle: "",
      });
      expect(pill.backgroundAgentCount).toBeUndefined();
      expect(pill.mainAgentReady).toBeUndefined();
      expect(pill.inspector.detailRows.some((row) => row.label === "Agents")).toBe(false);
      expect(pill.accessibilityLabel).not.toContain("Main ready");
      expect(pill.accessibilityLabel).not.toContain("running");
    }

    environment.sqliteError = undefined;
    const recovered = await repository.refresh();
    expect(recovered.sessions.find((s) => s.id === "ag-main-ready")).toMatchObject({
      lifecycleStatus: "working",
      subtitle: "Main ready · 1 agent running · explorer",
      runningAgents: { count: 1, description: "explorer", mainReady: true },
    });
  });
});

function runAntigravityHookScript(socketPath: string, payload: unknown): Promise<string> {
  const scriptPath = path.resolve("../../AgentVisor/Resources/agent-visor-antigravity-state.py");
  const child = spawn("python3", [scriptPath], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      AGENT_VISOR_HOOK_SOCKET: socketPath,
    },
  });
  child.stdin!.end(JSON.stringify(payload));
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => { stdout += chunk; });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      code === 0 ? resolve(stdout) : reject(new Error(`Hook exited ${code}: ${stderr}`));
    });
  });
}
