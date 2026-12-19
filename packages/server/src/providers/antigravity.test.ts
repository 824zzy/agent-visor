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

  it("keeps non-archived chats Saved and launchable when Antigravity.app is closed without using a stale PID", async () => {
    const environment = new AntigravityFixtureEnvironment();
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
    repository.setControls(new NativeSessionControls(
      helper,
      (url) => desktop.open(url),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (application) => desktop.openApplication(application),
    ));

    // While Antigravity.app is running, clicks focus the live PID and do not launch a duplicate instance.
    await repository.refresh();
    const runningEffects: unknown[] = [];
    await activateMenuPill(
      { version: 1, type: "event", event: "activate_pill", sessionId: "stale-running" },
      repository,
      (message) => runningEffects.push(message),
    );
    expect(runningEffects).toEqual([]);
    expect(helper.focusRequests).toEqual([{ pid: 77, bundleIdentifier: "com.google.antigravity" }]);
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
    expect(helper.focusRequests).toHaveLength(1);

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
    repository.setControls(new NativeSessionControls(
      helper,
      (url) => desktop.open(url),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (application) => desktop.openApplication(application),
    ));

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

  it.skipIf(process.platform !== "darwin")("rediscovers real SQLite WAL conversations and annotations cleanly across restarts", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "agent-visor-antigravity-e2e-"));
    try {
      const antigravityDir = path.join(tempHome, ".gemini", "antigravity");
      const annotationsDir = path.join(antigravityDir, "annotations");
      const database = path.join(antigravityDir, "conversation_summaries.db");
      mkdirSync(annotationsDir, { recursive: true });

      const interactiveBlobHex = encodeRawSummaryHex({ summary: "Live chat", source: 1, trajectoryType: 4 });
      const internalBlobHex = encodeRawSummaryHex({ summary: "Commit msg", source: 1, trajectoryType: 23 });

      execFileSync("/usr/bin/sqlite3", [database, [
        "PRAGMA journal_mode=WAL;",
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER, killed INTEGER, last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT, raw_summary BLOB, group_id TEXT);",
        "CREATE TABLE conversations_fts (conversation_id TEXT, chunk_index INTEGER, archived INTEGER);",
        `INSERT INTO conversation_summaries VALUES ('conv-live', 'SQL title', '', 3, '2026-12-19 07:59:00.000000+00:00', '["file:///Users/me/Code/agent-visor"]', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', '', 0, '', '', 0, 0, '2026-12-19 07:58:00.000000+00:00', 1, '', X'${interactiveBlobHex}', '');`,
        "INSERT INTO conversation_summaries VALUES ('conv-archived', 'Archived via FTS', '', 2, '2026-12-19 07:55:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', NULL, '');",
        `INSERT INTO conversation_summaries VALUES ('conv-internal', 'Commit helper', '', 1, '2026-12-19 07:56:00.000000+00:00', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', '', 0, '', '', 0, 0, '0001-01-01 00:00:00+00:00', 0, '', X'${internalBlobHex}', '');`,
        "INSERT INTO conversations_fts VALUES ('conv-live', -1, 0);",
        "INSERT INTO conversations_fts VALUES ('conv-archived', -1, 1);",
      ].join(" ")]);

      writeFileSync(
        path.join(annotationsDir, "conv-live.pbtxt"),
        'title:"Renamed live chat" last_user_view_time:{seconds:1797627781}',
      );

      class RealDbEnvironment extends LiveProviderEnvironment {
        override async processes(): Promise<ProcessRecord[]> {
          return runningAntigravityProcesses;
        }
      }

      const firstEnv = new RealDbEnvironment(tempHome, { now: () => now });
      const firstRepo = new SessionRepository([new AntigravityProvider(firstEnv)], { now: () => now });
      const firstSnapshot = await firstRepo.refresh();
      expect(firstSnapshot.sessions).toMatchObject([{
        id: "conv-live",
        title: "Renamed live chat",
        source: "Antigravity",
        project: "agent-visor",
        cwd: "/Users/me/Code/agent-visor",
        lifecycleStatus: "working",
        canOpenOwner: true,
      }]);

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
