import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { RetainedHistoryStore } from "../retained-history.js";
import { SessionRepository } from "../sessions.js";
import { menuPresentation } from "../menu.js";
import { NativeSessionControls } from "../session-controls.js";
import { FakeNativeHelper } from "../native-helper.js";
import type { FileStamp, ProcessRecord, ProviderEnvironment } from "./environment.js";
import { ClaudeProvider } from "./claude.js";

const home = "/fixture";
const cwd = "/fixture/project";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const localId = "local_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const account = "11111111-1111-4111-8111-111111111111";
const org = "22222222-2222-4222-8222-222222222222";
const profile = "Claude-3p";
const root = `${home}/Library/Application Support/${profile}/claude-code-sessions`;
const directory = `${root}/${account}/${org}`;
const desktopFile = `${directory}/${localId}.json`;
const transcript = `${home}/.claude/projects/-fixture-project/${id}.jsonl`;

class DesktopEnvironment implements ProviderEnvironment {
  readonly home = home;
  readonly observedWindowMs = 42 * 60 * 60_000;
  clock = new Date("2026-11-05T18:00:00Z");
  activeProfile: "Claude" | "Claude-3p" | undefined = profile;
  processRows: ProcessRecord[] = [
    { pid: 42, parentPID: 8, command: `${home}/Library/Application Support/${profile}/claude-code/2.1.317/hash/claude.app/Contents/MacOS/claude`, arguments: "claude" },
    { pid: 8, parentPID: 7, command: "/Applications/Claude.app/Contents/Helpers/disclaimer", arguments: "disclaimer" },
    { pid: 7, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
  ];
  files = new Map([
    [desktopFile, JSON.stringify({ sessionId: localId, cliSessionId: id, title: "Known Desktop conversation", isArchived: false })],
    [`${home}/.claude/sessions/42.json`, JSON.stringify({ sessionId: id, cwd, kind: "interactive", entrypoint: "claude-desktop-3p", status: "idle" })],
  ]);
  directories = new Map([
    [`${home}/.claude/sessions`, ["42.json"]], [root, [account]],
    [`${root}/${account}`, [org]], [directory, [`${localId}.json`]],
  ]);
  body = JSON.stringify({ type: "assistant", timestamp: "2026-11-05T17:59:00Z", message: {
    content: [{ type: "text", text: "Completed fixture turn" }], stop_reason: "end_turn",
  } }) + "\n";
  now(): Date { return this.clock; }
  async processes(): Promise<ProcessRecord[]> { return this.processRows; }
  async processesFresh(): Promise<ProcessRecord[]> { return this.processRows; }
  async cwd(): Promise<string> { return cwd; }
  async processStartedAt(): Promise<Date> { return new Date("2026-11-05T17:00:00Z"); }
  async claudeDesktopProfile(): Promise<"Claude" | "Claude-3p" | undefined> { return this.activeProfile; }
  async directory(file: string): Promise<string[]> { return this.directories.get(file) ?? []; }
  async isDirectory(file: string): Promise<boolean> { return this.directories.has(file); }
  async stamp(file: string): Promise<FileStamp | undefined> {
    return this.files.has(file) || file === transcript ? { modifiedAt: this.clock, size: file === transcript ? this.body.length : this.files.get(file)!.length } : undefined;
  }
  async read(file: string): Promise<string | undefined> { return this.files.get(file); }
  async readHeadTail(file: string): Promise<{ head: string; tail: string } | undefined> {
    const body = file === transcript ? this.body : this.files.get(file);
    return body === undefined ? undefined : { head: body, tail: body };
  }
  async sqlite(): Promise<unknown[]> { return []; }
  async scanLinePrefixes(): Promise<number> { return 0; }
}

function fixture() {
  const state = mkdtempSync(path.join(tmpdir(), "av-desktop-recovery-"));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  const environment = new DesktopEnvironment();
  const repository = () => new SessionRepository([new ClaudeProvider(environment)], {
    now: () => environment.now(), retainedHistoryPath: path.join(state, "history.json"),
    completionAttentionPath: path.join(state, "attention.json"),
  });
  return { environment, repository, state };
}

function savedDesktopFixture(clock = "2026-11-16T18:00:00Z") {
  const { environment, repository, state } = fixture();
  environment.processRows = environment.processRows.filter(process => process.pid !== 42);
  environment.clock = new Date(clock);
  const updatedAt = "2026-11-05T17:59:00.000Z";
  const history = new RetainedHistoryStore({ path: path.join(state, "history.json"), now: () => environment.now() });
  history.observe({
    id, provider: "claude_code", owner: "Claude", cwd, transcriptPath: transcript,
    desktop: { profile, localSessionId: localId }, updatedAt, observedAt: updatedAt,
    completionIdentity: `completion:${updatedAt}`, completionUnseen: true,
  });
  const restart = () => {
    const repo = repository();
    repo.setControls(new NativeSessionControls(new FakeNativeHelper(), async () => {}));
    return repo;
  };
  const source = restart();
  const pills = (repo = source) => menuPresentation(repo.current(), [], environment.clock.valueOf()).pills;
  return { environment, restart, source, pills };
}

describe("Claude Desktop worker recovery", () => {
  it("keeps a previously verified Desktop conversation as a gray Saved shortcut after its worker exits", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills).toMatchObject([{ id, phase: "ready" }]);
    source.acknowledgeReady(id);

    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    await source.refresh();

    expect(source.current().sessions).toMatchObject([{
      id, owner: "Claude", canOpenOwner: true, section: "history",
      presence: { state: "unknown", evidence: "catalog" },
    }]);
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills).toMatchObject([{
      id, phase: "history", owner: "Claude",
    }]);
  });

  it("keeps an old reviewed pill gray and in order when Claude Desktop reopens it", async () => {
    const { environment, repository } = fixture();
    const newerId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const newerLocal = "local_dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    environment.processRows.push({ ...environment.processRows[0], pid: 43 });
    environment.directories.set(`${home}/.claude/sessions`, ["42.json", "43.json"]);
    environment.files.set(`${home}/.claude/sessions/43.json`, JSON.stringify({
      sessionId: newerId, cwd, kind: "interactive", entrypoint: "claude-desktop-3p", status: "idle",
    }));
    environment.directories.set(directory, [`${localId}.json`, `${newerLocal}.json`]);
    environment.files.set(`${directory}/${newerLocal}.json`, JSON.stringify({
      sessionId: newerLocal, cliSessionId: newerId, title: "Newer Desktop conversation", isArchived: false,
    }));
    environment.files.set(`${home}/.claude/projects/-fixture-project/${newerId}.jsonl`,
      environment.body.replace("17:59:00Z", "17:59:30Z"));
    const source = repository();
    await source.refresh();
    source.acknowledgeReady(id);
    source.acknowledgeReady(newerId);

    environment.clock = new Date("2026-11-09T18:00:00Z");
    const worker = environment.processRows.shift()!;
    await source.refresh();
    const pills = () => menuPresentation(source.current(), [], environment.clock.valueOf()).pills;
    expect(pills()).toMatchObject([{ id: newerId, inactive: true }, { id, phase: "history" }]);

    environment.processRows.push(worker);
    await source.refresh();
    source.applyHook({ provider: "claude_code", sessionId: id, cwd, event: "SessionStart", status: "idle",
      receivedAt: environment.clock.toISOString() });

    expect(pills()).toMatchObject([{ id: newerId, inactive: true }, { id, inactive: true, phase: "ready" }]);
    expect(pills()[1].completionUnseen).not.toBe(true);
    expect(source.current().sessions.find(session => session.id === id)).toMatchObject({
      updatedAt: "2026-11-05T17:59:00.000Z", presence: { state: "open" }, canOpenOwner: true,
    });
  });

  it("keeps a genuine unopened completion on reopen until Agent Visor opens it", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    const worker = environment.processRows.shift()!;
    environment.clock = new Date("2026-11-09T18:00:00Z");
    await source.refresh();
    const pill = () => menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0];
    expect(pill()).toMatchObject({ id, completionUnseen: true, attentionTier: "ready" });

    environment.processRows.push(worker);
    await source.refresh();
    source.applyHook({ provider: "claude_code", sessionId: id, cwd, event: "SessionStart", status: "idle",
      receivedAt: environment.clock.toISOString() });
    expect(pill()).toMatchObject({ id, completionUnseen: true, attentionTier: "ready",
      inspector: { activityAt: "2026-11-05T17:59:00.000Z" } });

    const urls: string[] = [];
    source.setControls(new NativeSessionControls(new FakeNativeHelper(),
      async url => { urls.push(url); }));
    expect(await source.focusSession(id)).toBeUndefined();
    expect(urls).toEqual([`claude://claude.ai/epitaxy/${localId}`]);
    expect(pill()).toMatchObject({ id, phase: "ready", inactive: true, attentionTier: "history" });
    expect(pill().completionUnseen).not.toBe(true);
  });

  it("keeps an old saved Desktop completion out of the menu after opening, polling and restarting", async () => {
    const { environment, restart, source, pills } = savedDesktopFixture();
    await source.refresh();
    expect(pills()).toMatchObject([{ id, attentionTier: "ready", completionUnseen: true }]);
    expect(await source.focusSession(id)).toBeUndefined();
    // Only unopened completions bypass the seven-day menu cutoff.
    expect(pills()).toEqual([]);
    for (let poll = 0; poll < 3; poll++) {
      environment.clock = new Date(environment.clock.valueOf() + 3_000);
      await source.refresh();
      expect(source.current().sessions[0].completionUnseen).not.toBe(true);
      expect(pills()).toEqual([]);
    }
    const restarted = restart();
    await restarted.refresh();
    expect(restarted.current().sessions[0].completionUnseen).not.toBe(true);
    expect(pills(restarted)).toEqual([]);
  });

  it("rearms a reviewed Desktop shortcut only for a new completion and remembers its review", async () => {
    const { environment, restart, source, pills } = savedDesktopFixture();
    await source.refresh();
    expect(await source.focusSession(id)).toBeUndefined();
    environment.clock = new Date("2026-11-16T18:01:00Z");
    environment.body += JSON.stringify({ type: "user", timestamp: "2026-11-16T18:00:30Z",
      message: { content: "Another turn" } }) + "\n";
    await source.refresh();
    expect(source.current().sessions[0].completionUnseen).not.toBe(true);

    environment.clock = new Date("2026-11-16T18:02:00Z");
    environment.body += JSON.stringify({ type: "assistant", timestamp: "2026-11-16T18:01:30Z",
      message: { content: [{ type: "text", text: "New result" }], stop_reason: "end_turn" } }) + "\n";
    for (let poll = 0; poll < 2; poll++) {
      await source.refresh();
      expect(pills()).toMatchObject([{ id, attentionTier: "ready", completionUnseen: true }]);
    }
    const unread = restart();
    await unread.refresh();
    expect(pills(unread)).toMatchObject([{ id, attentionTier: "ready", completionUnseen: true }]);
    expect(await unread.focusSession(id)).toBeUndefined();
    await unread.refresh();
    expect(pills(unread)).toMatchObject([{ id, attentionTier: "history" }]);
    const restarted = restart();
    await restarted.refresh();
    expect(pills(restarted)).toMatchObject([{ id, attentionTier: "history" }]);
    expect(pills(restarted)[0].completionUnseen).not.toBe(true);
  });

  it("keeps a recent saved result reviewed when its Desktop worker returns", async () => {
    const { environment, source, pills } = savedDesktopFixture("2026-11-05T18:01:00Z");
    await source.refresh();
    expect(pills()).toMatchObject([{ id, completionUnseen: true }]);
    expect(await source.focusSession(id)).toBeUndefined();
    environment.processRows = new DesktopEnvironment().processRows;
    await source.refresh();
    expect(pills()[0].completionUnseen).not.toBe(true);
    expect(pills()[0].attentionTier).toBe("acknowledged_ready");
  });

  it("restores the exact known Desktop shortcut after both Desktop and Agent Visor restart", async () => {
    const { environment, repository } = fixture();
    const before = repository();
    await before.refresh();
    before.acknowledgeReady(id);

    environment.processRows = [{ pid: 17, parentPID: 1,
      command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" }];
    const after = repository();
    await after.refresh();

    expect(after.current().sessions).toMatchObject([{
      id, title: "Known Desktop conversation", section: "history", canOpenOwner: true,
      presence: { state: "unknown", evidence: "catalog" },
    }]);
    expect(menuPresentation(after.current(), [], environment.clock.valueOf()).pills).toMatchObject([{
      id, phase: "history", owner: "Claude",
    }]);
  });

  it("rejects a Desktop conversation archived after discovery without opening or acknowledging it", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    await source.refresh();
    const urls: string[] = [];
    source.setControls(new NativeSessionControls(new FakeNativeHelper(),
      async url => { urls.push(url); }));
    environment.files.set(desktopFile, JSON.stringify({ sessionId: localId, cliSessionId: id, isArchived: true }));
    environment.clock = new Date(environment.clock.valueOf() + 1);

    expect(await source.focusSession(id)).toBeDefined();
    expect(urls).toEqual([]);

    environment.files.set(desktopFile, JSON.stringify({ sessionId: localId, cliSessionId: id, isArchived: false }));
    environment.clock = new Date(environment.clock.valueOf() + 1);
    await source.refresh();
    expect(source.current().sessions.find(session => session.id === id)?.completionUnseen).toBe(true);
  });

  it.each([true, false])("recovers only known Desktop chats with their legacy review state (seen=%s)", async seen => {
    const { environment, repository, state } = fixture();
    // 2.9.3 saved completion IDs but did not retain Desktop origin records.
    writeFileSync(path.join(state, "attention.json"), JSON.stringify({ version: 1, entries: [
      [`claude_code:${id}`, { identity: "activity:2026-11-05T17:59:00.000Z", activityAt: "2026-11-05T17:59:00.000Z", seen }],
    ] }));
    environment.files.set(desktopFile, JSON.stringify({ sessionId: localId, cliSessionId: id,
      title: "Known Desktop conversation", cwd, lastActivityAt: Date.parse("2026-11-05T17:59:00Z"), isArchived: false }));
    const other = "local_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    environment.directories.set(directory, [`${localId}.json`, `${other}.json`]);
    environment.files.set(`${directory}/${other}.json`, JSON.stringify({ sessionId: other,
      cliSessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", cwd, title: "Never observed in Agent Visor", isArchived: false }));
    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    const source = repository();
    await source.refresh();

    expect(source.current().sessions.map(session => session.id)).toEqual([id]);
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills)
      .toMatchObject([{ id, phase: seen ? "history" : "ready" }]);
    expect(source.current().sessions[0].completionUnseen === true).toBe(!seen);
    environment.processRows = new DesktopEnvironment().processRows;
    await source.refresh();
    expect(source.current().sessions[0].completionUnseen === true).toBe(!seen);
  });

  it("recovers the whole known group and opens each same-title conversation by its exact Desktop ID", async () => {
    const { environment, repository } = fixture();
    const secondId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const secondLocal = "local_dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    environment.processRows.push({ ...environment.processRows[0], pid: 43 });
    environment.directories.set(`${home}/.claude/sessions`, ["42.json", "43.json"]);
    environment.files.set(`${home}/.claude/sessions/43.json`, JSON.stringify({
      sessionId: secondId, cwd, kind: "interactive", entrypoint: "claude-desktop-3p", status: "idle",
    }));
    environment.directories.set(directory, [`${localId}.json`, `${secondLocal}.json`]);
    environment.files.set(`${directory}/${secondLocal}.json`, JSON.stringify({
      sessionId: secondLocal, cliSessionId: secondId, title: "Known Desktop conversation", isArchived: false,
    }));
    const before = repository();
    await before.refresh();
    before.acknowledgeReady(id);
    environment.processRows = [{ pid: 17, parentPID: 1,
      command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" }];
    const after = repository();
    await after.refresh();
    expect(after.current().sessions.map(session => session.id).sort()).toEqual([id, secondId]);
    expect(menuPresentation(after.current(), [], environment.clock.valueOf()).pills.map(pill => pill.id).sort()).toEqual([id, secondId]);
    const urls: string[] = [];
    after.setControls(new NativeSessionControls(new FakeNativeHelper(),
      async url => { urls.push(url); }));
    expect(await after.focusSession(id)).toBeUndefined();
    expect(await after.focusSession(secondId)).toBeUndefined();
    expect(urls).toEqual([`claude://claude.ai/epitaxy/${localId}`, `claude://claude.ai/epitaxy/${secondLocal}`]);
  });

  it("does not retain Working after worker exit and adopts Working again when that worker returns", async () => {
    const { environment, repository } = fixture();
    const metadata = `${home}/.claude/sessions/42.json`;
    environment.files.set(metadata, JSON.stringify({ sessionId: id, cwd, kind: "interactive", entrypoint: "claude-desktop-3p", status: "busy" }));
    const source = repository();
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0].phase).toBe("working");
    const worker = environment.processRows.shift()!;
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0].phase).toBe("history");
    const restarted = repository();
    await restarted.refresh();
    expect(restarted.current().sessions[0].sessionState?.turn).toBe("unknown");
    environment.processRows.push(worker);
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0].phase).toBe("working");
  });

  it("keeps a current CLI owner and its click route ahead of an old Desktop shortcut", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = [
      { pid: 42, parentPID: 20, tty: "ttys001", command: "/usr/local/bin/claude", arguments: "claude" },
      { pid: 20, parentPID: 1, tty: "ttys001", command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "ghostty" },
      { pid: 7, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
    ];
    environment.files.set(`${home}/.claude/sessions/42.json`, JSON.stringify({ sessionId: id, cwd,
      kind: "interactive", entrypoint: "cli", status: "idle" }));
    await source.refresh();
    expect(source.current().sessions.find(session => session.id === id)?.owner).toBe("Ghostty");
    const urls: string[] = [];
    source.setControls(new NativeSessionControls(new FakeNativeHelper(),
      async url => { urls.push(url); }));
    expect(await source.focusSession(id)).toBeUndefined();
    expect(urls).toEqual([]);
  });

  it("withholds recovered Desktop pills when the current Desktop application is ambiguous", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = [
      { pid: 7, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
      { pid: 17, parentPID: 1, command: "/Users/me/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
    ];
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills).toEqual([]);
  });

  it.each(["archived", "missing", "malformed", "reassigned", "ambiguous"])(
    "does not restore an unsafe %s Desktop catalog entry", async state => {
      const { environment, repository } = fixture();
      const source = repository();
      await source.refresh();
      environment.processRows = environment.processRows.filter(process => process.pid !== 42);
      environment.clock = new Date(environment.clock.valueOf() + 1);
      if (state === "missing") environment.files.delete(desktopFile);
      else if (state === "malformed") environment.files.set(desktopFile, "{");
      else if (state === "archived") environment.files.set(desktopFile, JSON.stringify({
        sessionId: localId, cliSessionId: id, isArchived: true,
      }));
      else if (state === "reassigned") environment.files.set(desktopFile, JSON.stringify({
        sessionId: localId, cliSessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      }));
      else {
        const other = "local_dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        environment.directories.set(directory, [`${localId}.json`, `${other}.json`]);
        environment.files.set(`${directory}/${other}.json`, JSON.stringify({ sessionId: other, cliSessionId: id }));
      }
      const restarted = repository();
      await restarted.refresh();
      expect(menuPresentation(restarted.current(), [], environment.clock.valueOf()).pills).toEqual([]);
    });

  it("does not replace a previously verified terminal with a catalog-only Desktop route after restart", async () => {
    const { environment, repository } = fixture();
    environment.processRows = [
      { pid: 42, parentPID: 20, tty: "ttys001", command: "/usr/local/bin/claude", arguments: "claude" },
      { pid: 20, parentPID: 1, tty: "ttys001", command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "ghostty" },
      { pid: 7, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
    ];
    environment.files.set(`${home}/.claude/sessions/42.json`, JSON.stringify({ sessionId: id, cwd,
      kind: "interactive", entrypoint: "cli", status: "idle" }));
    const before = repository();
    await before.refresh();
    expect(before.current().sessions[0].owner).toBe("Ghostty");
    environment.processRows = environment.processRows.filter(process => process.pid === 7);
    const after = repository();
    await after.refresh();
    expect(menuPresentation(after.current(), [], environment.clock.valueOf()).pills).toEqual([]);
  });

  it("restores a known shortcut after Desktop closes and reopens without retaining a live claim", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    source.acknowledgeReady(id);
    environment.processRows = [];
    await source.refresh();
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills).toEqual([]);
    environment.processRows = [{ pid: 17, parentPID: 1,
      command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" }];
    const after = repository();
    await after.refresh();
    expect(menuPresentation(after.current(), [], environment.clock.valueOf()).pills).toMatchObject([{ id, phase: "history" }]);
    expect(after.current().sessions[0].presence?.state).toBe("unknown");
  });

  it("does not keep an old unopened completion current after newer user input with no worker", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    environment.clock = new Date("2026-11-05T18:01:00Z");
    environment.body += JSON.stringify({ type: "user", timestamp: "2026-11-05T18:00:30Z",
      message: { content: "A newer fixture turn" } }) + "\n";
    await source.refresh();
    expect(source.current().sessions[0].sessionState?.turn).toBe("unknown");
    expect(source.current().sessions[0].completionUnseen).not.toBe(true);
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0].phase).toBe("history");
  });

  it("keeps a final completion green when the worker exits before the next discovery", async () => {
    const { environment, repository } = fixture();
    environment.files.set(`${home}/.claude/sessions/42.json`, JSON.stringify({ sessionId: id, cwd,
      kind: "interactive", entrypoint: "claude-desktop-3p", status: "busy" }));
    const source = repository();
    await source.refresh();
    expect(source.current().sessions[0].section).toBe("working");
    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    environment.clock = new Date("2026-11-05T18:01:00Z");
    environment.body += JSON.stringify({ type: "assistant", timestamp: "2026-11-05T18:00:30Z",
      message: { content: [{ type: "text", text: "Final fixture result" }], stop_reason: "end_turn" } }) + "\n";
    await source.refresh();
    expect(source.current().sessions[0].presence?.state).toBe("unknown");
    expect(source.current().sessions[0].completionUnseen).toBe(true);
    expect(menuPresentation(source.current(), [], environment.clock.valueOf()).pills[0].attentionTier).toBe("ready");
  });

  it.each(["Claude", undefined] as const)("does not restore third-party shortcuts when the new Desktop profile is %s", async activeProfile => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = [{ pid: 17, parentPID: 1,
      command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" }];
    environment.activeProfile = activeProfile;
    const after = repository();
    await after.refresh();
    expect(menuPresentation(after.current(), [], environment.clock.valueOf()).pills).toEqual([]);
  });

  it("recovers a rejected Desktop click after a fresh app-instance reconciliation", async () => {
    const { environment, repository } = fixture();
    const source = repository();
    await source.refresh();
    environment.processRows = environment.processRows.filter(process => process.pid !== 42);
    await source.refresh();
    const urls: string[] = [];
    source.setControls(new NativeSessionControls(new FakeNativeHelper(),
      async url => { urls.push(url); }));
    environment.processRows = [{ pid: 17, parentPID: 1,
      command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" }];
    expect(await source.focusSession(id)).toBeDefined();
    expect(urls).toEqual([]);
    await source.refresh();
    expect(source.current().sessions.find(session => session.id === id)?.canOpenOwner).toBe(true);
    expect(await source.focusSession(id)).toBeUndefined();
    expect(urls).toEqual([`claude://claude.ai/epitaxy/${localId}`]);
  });
});
