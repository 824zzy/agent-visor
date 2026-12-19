import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityProvider } from "./antigravity.js";
import {
  LiveProviderEnvironment,
  type FileStamp,
  type ProcessRecord,
  type ProviderEnvironment,
} from "./environment.js";
import { liveProviders } from "./index.js";
import { SessionRepository } from "../sessions.js";
import { activateMenuPill, menuPresentation } from "../menu.js";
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
  async readHeadTail(): Promise<{ head: string; tail: string } | undefined> { return undefined; }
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

function encodeRawSummaryHex(fields: {
  summary?: string;
  source?: number;
  trajectoryType?: number;
}): string {
  const bytes: number[] = [];
  if (fields.summary !== undefined) {
    const encoded = Buffer.from(fields.summary, "utf8");
    bytes.push((1 << 3) | 2, ...encodeVarint(encoded.length), ...encoded);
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
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:55:00.000Z") / 1_000)}}`,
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
        last_modified_time: "2026-12-19 07:50:00.000000+00:00",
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
        activityAt: "2026-12-19T07:50:00.000Z",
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
      meta: "Saved · Antigravity · agent-visor · 10m",
    });

    // Clicking a pill activates the running Antigravity GUI process via its macOS bundle ID
    const dispatched: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "ag-running" },
      repository,
      (message) => dispatched.push(message),
    );
    expect(dispatched).toEqual([]);
    expect(helper.focusRequests).toEqual([
      { pid: 77, bundleIdentifier: "com.google.antigravity" },
    ]);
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
      meta: "Saved · Antigravity · agent-visor +2 · 6m",
    });
    expect(switcherResults(snapshot.sessions, "weekend", now).map((s) => s.id)).toEqual(["personal-empty"]);
    expect(switcherResults(snapshot.sessions, "Antigravity", now)).toHaveLength(5);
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

  it("emits Saved with canOpenOwner false for all chats when Antigravity.app is closed", async () => {
    const environment = new AntigravityFixtureEnvironment();
    // Only a leftover helper or unrelated process — main GUI app is closed
    environment.processRows = [
      {
        pid: 79,
        parentPID: 1,
        command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
        arguments: "language_server --stdio",
      },
    ];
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

    const repository = new SessionRepository([new AntigravityProvider(environment)], { now: () => now });
    const snapshot = await repository.refresh();
    expect(snapshot.sessions).toHaveLength(2);
    for (const session of snapshot.sessions) {
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        sessionState: { conversation: "unknown", turn: "ready" },
        canOpenOwner: false,
      });
    }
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
      `last_user_view_time:{seconds:${Math.floor(Date.parse("2026-12-19T07:59:00.000Z") / 1_000)}}`,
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
      runningAgents: { count: 3, description: "explorer, coder" },
    });

    const longRoleParent = snapshot.sessions.find((s) => s.id === "root-long-role")!;
    expect(longRoleParent.runningAgents?.count).toBe(1);
    expect(longRoleParent.runningAgents?.description?.length).toBeLessThanOrEqual(256);

    const unnamedParent = snapshot.sessions.find((s) => s.id === "root-unnamed-child")!;
    expect(unnamedParent.runningAgents).toEqual({ count: 1 });
    expect(unnamedParent.subtitle).toBe("1 agent running");

    const menu = menuPresentation(snapshot, [], now.valueOf());
    expect(menu.pills.find((pill) => pill.id === "root-unnamed-child")?.inspector.detailRows).toEqual([
      { label: "Agents", value: "1 running" },
    ]);
    const parentPill = menu.pills.find((pill) => pill.id === "root-parent")!;
    expect(parentPill).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      backgroundAgentCount: 3,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "3 running · explorer, coder" }],
      },
    });
    expect(parentPill.accessibilityLabel).toContain("3 agents running");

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

    // Phase 1: parent with active child is Working; older-view idle chat with not_fully_idle=1 is Ready + Unopened; viewed quoted-trap chat is Saved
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
      section: "history",
      lifecycleStatus: "saved",
      attentionTier: "history",
      presence: { state: "unknown", evidence: "catalog" },
      sessionState: { conversation: "unknown", turn: "ready" },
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

    // Phase 3: user reads both chats directly inside Antigravity -> last_user_view_time >= replyTime clears Unopened completion and transitions to Saved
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
        section: "history",
        lifecycleStatus: "saved",
        attentionTier: "history",
        presence: { state: "unknown", evidence: "catalog" },
        sessionState: { conversation: "unknown", turn: "ready" },
      });
      expect(session.completionUnseen).not.toBe(true);
    }
    const viewedMenu = menuPresentation(viewed, [], now.valueOf());
    expect(viewedMenu.pills.find((p) => p.id === "unviewed-not-fully-idle")).toMatchObject({
      phase: "history",
      lifecycleStatus: "saved",
      attentionTier: "history",
      inspector: { status: "Saved", detailRows: [] },
    });
    expect(viewedMenu.pills.find((p) => p.id === "unviewed-not-fully-idle")?.completionUnseen).toBeUndefined();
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
        lifecycleStatus: "saved",
        section: "history",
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

      // Clearing marked_as_unread inside Antigravity transitions toggled-unread back to Saved
      environment.files.set(
        `${annotationsDir}/toggled-unread.pbtxt`,
        `last_user_view_time:{seconds:${recentViewSec}} marked_as_unread:false`,
      );
      const cleared = await repository.refresh();
      expect(cleared.sessions.find((s) => s.id === "toggled-unread")).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        attentionTier: "history",
        presence: { state: "unknown", evidence: "catalog" },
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

    // Quit Antigravity.app: all conversations move to Saved while preserving Unopened completion cues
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
        canOpenOwner: false,
      });
      expect(switcherRow(session, now)).toMatchObject({
        statusLabel: "Saved",
        tone: "neutral",
      });
      expect(switcherRow(session, now).meta).toContain("Unopened");
    }

    // Interrupted running chat and already-clicked chat become plain Saved without Unopened completion
    for (const id of ["running-at-quit", "clicked-before-quit"]) {
      const session = closed.sessions.find((s) => s.id === id)!;
      expect(session).toMatchObject({
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        attentionTier: "history",
        canOpenOwner: false,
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
    const originalFocus = helper.focus.bind(helper);
    helper.focus = async (target) => {
      if (shouldFailFocus) throw new Error("Antigravity activation failed");
      return originalFocus(target);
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
    expect(helper.focusRequests).toEqual([
      { pid: 77, bundleIdentifier: "com.google.antigravity" },
    ]);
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

  it.skipIf(process.platform !== "darwin")("rediscovers real SQLite WAL conversations and annotations cleanly across restarts", async () => {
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
        `INSERT INTO conversation_summaries VALUES ('conv-viewed', 'Already read', '', 2, '2026-12-19 07:57:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 1, 0, '2026-12-19 07:56:00.000000+00:00', 1, '', X'${interactiveBlobHex}', '');`,
        "INSERT INTO conversation_summaries VALUES ('conv-archived', 'Archived via FTS', '', 2, '2026-12-19 07:55:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', NULL, '');",
        `INSERT INTO conversation_summaries VALUES ('conv-internal', 'Commit helper', '', 1, '2026-12-19 07:56:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', X'${internalBlobHex}', '');`,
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
});
