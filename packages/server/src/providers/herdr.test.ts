import { createServer, type Socket } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it } from "vitest";
import { HerdrClient, type HerdrProcessContext, type HerdrSystem } from "./herdr.js";
import { processInstanceToken } from "./shared.js";
import { ClaudeProvider } from "./claude.js";
import { PaseoProvider } from "./paseo.js";
import { CodexProvider } from "./codex.js";
import { SessionRepository } from "../sessions.js";
import { activateMenuPill, menuPresentation } from "../menu.js";
import { NativeSessionControls } from "../session-controls.js";
import { FakeNativeHelper } from "../native-helper.js";
import { NavigationDiagnostics } from "../navigation-diagnostics.js";
import { alfredResults } from "../alfred.js";

const now = new Date("2026-10-20T03:00:00Z");
const sessionId = "5118cfe0-3f5b-418e-8bf1-5260f6747f39";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(beforeReply?: (method: string, socket: Socket) => void) {
  const root = await mkdtemp(path.join(os.tmpdir(), "av-hnav-"));
  const socketPath = path.join(root, "api.sock");
  const context: HerdrProcessContext = { provider: "claude_code", pid: 42,
    processStartToken: processInstanceToken(42, now)!, sessionId, cwd: "/fixture/Codes",
    serverPID: 10, serverProcessStartToken: processInstanceToken(10, now)!, socketPath, paneId: "w1:p7" };
  const target = { boot_id: "boot-one", pane_id: "w1:p7", terminal_id: "terminal-seven",
    process: { pid: 42, start: 1792465200000123 }, session: null as unknown };
  const client = { client: { boot_id: "boot-one", client_id: 1, generation: 1 }, presentation_capable: true,
    binding_capable: true, surface_active: true, projection_revision: 4,
    local_process: { pid: 70, start: 1792465200000111 }, pane_id: "w1:p1", terminal_id: "terminal-one",
    binding: null as null | { nonce: string; state: string },
    pending_navigation: null, applied_navigation: null as unknown };
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const clients = [client];
  const catalog = { boot_id: "boot-one", view_revision: 2, clients, unclassified_connections: 0 };
  const peers = new Set<Socket>();
  let contextEnabled = true;
  const server = createServer(socket => {
    peers.add(socket); socket.on("close", () => peers.delete(socket));
    let input = ""; socket.setEncoding("utf8"); socket.on("data", chunk => {
      input += chunk;
      if (!input.includes("\n")) return;
      const request = JSON.parse(input.slice(0, input.indexOf("\n")));
      requests.push({ method: request.method, params: request.params });
      if (request.method === "client.bind_begin") client.binding = { nonce: request.params.nonce, state: "applied" };
      if (request.method === "client.bind_end") client.binding = { nonce: request.params.nonce, state: "released" };
      if (request.method === "client.focus_exclusive") {
        client.pane_id = target.pane_id; client.terminal_id = target.terminal_id;
        client.applied_navigation = { projection: { client: client.client, navigation_id: request.params.navigation_id,
          minimum_projection_revision: 5, target }, projection_revision: 5, surface_revision: 9 };
      }
      const result = request.method === "client.focus_exclusive"
        ? { status: "accepted", client: client.client, navigation_id: request.params.navigation_id, minimum_projection_revision: 5 }
        : request.method.startsWith("client.bind_") ? { status: "accepted" }
        : request.method === "client.target" ? { target }
        : request.method === "client.list" ? catalog
        : { view_revision: 2, client };
      beforeReply?.(request.method, socket);
      socket.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const socket of peers) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { context, target, client, catalog, requests, disableContext: () => { contextEnabled = false; },
    herdr: new HerdrClient(async () => contextEnabled ? structuredClone(context) : undefined) };
}

function nativeHost() {
  const focused: unknown[] = [];
  return {
    focused,
    ghosttyBindingStatus: async () => true,
    resolveGhosttyBinding: async (nonce: string) => ({ applicationPID: 900,
      processStartToken: processInstanceToken(900, now)!, windowId: "window-seven",
      tabId: "tab-client", terminalId: "outer-client", nonce }),
    focusGhosttyBinding: async (binding: unknown) => { focused.push(binding); },
  };
}

async function parkedClaudeFixture(beforeReply?: (method: string, socket: Socket) => void) {
  const f = await fixture(beforeReply);
  f.target.session = { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId };
  const metadata: Record<string, unknown> = { pid: 42, sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    cwd: "/fixture/Codes", kind: "interactive", parkedJobId: "5118cfe0", status: "idle",
    procStart: "Tue Oct 20 03:00:00 2026" };
  const processTable = [
    "42 20 Tue Oct 20 03:00:00 2026 /usr/local/bin/claude",
    "20 10 Tue Oct 20 03:00:00 2026 /bin/zsh",
    "10 1 Tue Oct 20 03:00:00 2026 /usr/local/bin/herdr",
  ].join("\n");
  const system: HerdrSystem = {
    run: async (_executable, args) => ({ status: "success", exitCode: 0, stderr: "",
      stdout: args.includes("pid=,ppid=,lstart=,comm=") ? processTable
        : `claude HERDR_PANE_ID=w1:p7 HERDR_SOCKET_PATH=${f.context.socketPath}` }),
    readClaudeMetadata: async () => JSON.stringify(metadata),
  };
  return { ...f, metadata, system, herdr: new HerdrClient(undefined, 400, system) };
}

function parkedClaudeEnvironment(f: Awaited<ReturnType<typeof parkedClaudeFixture>>, herdr: HerdrClient) {
  const worker = { pid: 43, sessionId, jobId: "5118cfe0", cwd: "/fixture/Codes", kind: "bg", status: "busy" };
  const processes = [
    { pid: 10, parentPID: 1, command: "/usr/local/bin/herdr", arguments: "herdr server" },
    { pid: 20, parentPID: 10, tty: "ttys023", command: "/bin/zsh", arguments: "zsh" },
    { pid: 42, parentPID: 20, tty: "ttys023", command: "/usr/local/bin/claude", arguments: "claude" },
    { pid: 43, parentPID: 10, tty: "ttys024", command: "/usr/local/bin/claude", arguments: "claude bg-spare" },
  ];
  return {
    home: "/fixture", observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
    processes: async () => processes, cwd: async () => "/fixture/Codes", processStartedAt: async () => now,
    directory: async (directory: string) => directory === "/fixture/.claude/sessions" ? ["42.json", "43.json"] : [],
    isDirectory: async () => false,
    stamp: async (file: string) => file.includes("/sessions/") ? { modifiedAt: now, size: 300 } : undefined,
    read: async (file: string) => file.endsWith("/42.json") ? JSON.stringify(f.metadata)
      : file.endsWith("/43.json") ? JSON.stringify(worker) : undefined,
    readHeadTail: async () => undefined,
    scanLinePrefixes: async () => 0, sqlite: async () => [],
    claudeExecutable: async () => "/usr/local/bin/claude",
    claudeAgentInventory: async () => ({ kind: "success" as const, root: "/fixture/.claude",
      rows: [{ kind: "background", id: "5118cfe0", sessionId, name: "channel-provisioning", cwd: worker.cwd,
        startedAt: now.valueOf(), pid: 43, state: "working", status: worker.status }],
      authoritative: true, freshness: "fresh" as const, startedAt: now.valueOf(), completedAt: now.valueOf() }),
    herdrClaudeAttachment: async (pid: number, cwd: string) => herdr.resolveClaudeAttachment(pid, cwd),
  };
}

async function claudeToolFixture() {
  const f = await parkedClaudeFixture();
  delete f.metadata.parkedJobId;
  f.metadata.sessionId = sessionId;
  f.target.session = null;
  f.target.process = { pid: 52, start: 1792465200000456 };
  const run = f.system.run;
  const job = [
    "42 20 Tue Oct 20 03:00:00 2026 ttys023 42 42",
    "51 42 Tue Oct 20 03:00:00 2026 ttys023 42 42",
    "52 51 Tue Oct 20 03:00:00 2026 ttys023 42 42",
  ];
  f.system.run = async (executable, args, options) => args.includes("pid=,ppid=,lstart=,tty=,pgid=,tpgid=")
    ? { status: "success", exitCode: 0, stderr: "", stdout: job.join("\n") }
    : run(executable, args, options);
  const environment = { ...parkedClaudeEnvironment(f, f.herdr),
    herdrSurface: async (pid: number, id: string, cwd: string) => f.herdr.resolve(pid, id, cwd) };
  return { ...f, job, environment };
}

it("keeps a Claude pill focused on its exact Herdr pane while a descendant tool is foreground", async () => {
  const f = await claudeToolFixture();
  const guarded: Array<Array<{ pid: number; processStartToken: string }>> = [];
  const helper = new FakeNativeHelper();
  const native = { ...nativeHost(), prepareGhosttyBinding: async (_binding: unknown,
    processes: Array<{ pid: number; processStartToken: string }>) => { guarded.push(processes); } };
  Object.assign(helper, native);
  const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => f.herdr.focus(target, helper, isCurrent),
    target => f.herdr.prepare(target, helper));
  const source = new SessionRepository([new ClaudeProvider(f.environment)], { now: () => now });
  source.setControls(controls);
  const snapshot = await source.refresh();
  expect(menuPresentation(snapshot, [], now.valueOf()).pills.map(pill => pill.id)).toContain(sessionId);
  expect(snapshot.sessions).toMatchObject([{ id: sessionId, owner: "Herdr", canOpenOwner: true }]);
  const route = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  await f.herdr.prepare(route, helper);
  f.system.run = async () => { throw new Error("Prepared clicks must not scan process inventory"); };
  const effects: unknown[] = [];
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, source, effect => effects.push(effect));
  expect(effects).toEqual([]);
  expect(f.client.pane_id).toBe("w1:p7");
  expect(native.focused).toHaveLength(1);
  expect(guarded.every(processes => [70, 42, 10, 52].every(pid => processes.some(process => process.pid === pid)))).toBe(true);
  expect(guarded.length).toBeGreaterThan(0);
  expect(helper.terminalFocusRequests).toEqual([]);
});

it("removes a stale Claude pill after exact lookup fails and restores it on verified discovery", async () => {
  const f = await claudeToolFixture();
  const environment = { ...f.environment, claudeAgentInventory: async () => ({
    kind: "success" as const, root: "/fixture/.claude", rows: [],
    authoritative: true, freshness: "fresh" as const, startedAt: now.valueOf(), completedAt: now.valueOf(),
  }) };
  const helper = new FakeNativeHelper();
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  Object.assign(helper, native);
  const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => f.herdr.focus(target, helper, isCurrent),
    target => f.herdr.prepare(target, helper));
  const source = new SessionRepository([new ClaudeProvider(environment)], { now: () => now });
  source.setControls(controls);
  const original = (await source.refresh()).sessions.find(row => row.id === sessionId)!;
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).toContain(sessionId);

  // The same frontend now belongs to a different conversation before the
  // ambient refresh has replaced the pill the user can still click.
  f.metadata.sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const effects: Array<{ message?: string }> = [];
  const diagnostics = new NavigationDiagnostics(path.dirname(f.context.socketPath));
  await diagnostics.run(sessionId, "standard", () => activateMenuPill({
    version: 1, type: "event", event: "activate_pill", sessionId,
  }, source, effect => effects.push(effect)));
  expect(effects).toMatchObject([{ action: "session_focus_failed",
    message: "Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.",
  }]);
  await diagnostics.flush();
  const trace = await readFile(path.join(path.dirname(f.context.socketPath), "diagnostics/pill-navigation.jsonl"), "utf8");
  const events = trace.trim().split("\n").map(line => JSON.parse(line));
  expect(events).toContainEqual(expect.objectContaining({ stage: "focus_check", focusReason: "identity_changed", outcome: "failed" }));
  expect(events).toContainEqual(expect.objectContaining({ stage: "route_invalidated", focusReason: "lookup_unavailable" }));
  expect(trace).not.toContain(sessionId);
  expect(trace).not.toContain("/fixture");
  expect(native.focused).toEqual([]);
  expect(source.current().sessions.find(row => row.id === sessionId)).toMatchObject({
    canOpenOwner: false,
    ambientEligible: false,
    presence: original.presence,
    section: original.section,
    sessionState: { conversation: original.sessionState!.conversation, turn: original.sessionState!.turn },
  });
  expect(source.current().sessions.find(row => row.id === sessionId)?.completionUnseen).toBe(original.completionUnseen);
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).not.toContain(sessionId);

  f.metadata.sessionId = sessionId;
  await source.refresh();
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).toContain(sessionId);
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, source,
    effect => effects.push(effect));
  expect(effects).toHaveLength(1);
  expect(f.client.pane_id).toBe("w1:p7");
  expect(native.focused).toHaveLength(1);
});

it("withdraws a Claude pill when its native Herdr target changes and restores only a freshly verified route", async () => {
  const f = await claudeToolFixture();
  f.metadata.status = "busy";
  const environment = { ...f.environment, claudeAgentInventory: async () => ({
    kind: "success" as const, root: "/fixture/.claude", rows: [],
    authoritative: true, freshness: "fresh" as const, startedAt: now.valueOf(), completedAt: now.valueOf(),
  }) };
  const helper = new FakeNativeHelper();
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  Object.assign(helper, native);
  const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => f.herdr.focus(target, helper, isCurrent),
    target => f.herdr.prepare(target, helper));
  const source = new SessionRepository([new ClaudeProvider(environment)], { now: () => now });
  source.setControls(controls);
  await source.refresh();
  // Metadata still names this conversation, but the host now exposes a new
  // process instance. The native route guard must reject the cached route.
  f.target.process.start += 1_000_000;
  const effects: unknown[] = [];
  const diagnostics = new NavigationDiagnostics(path.dirname(f.context.socketPath));
  await diagnostics.run(sessionId, "standard", () => activateMenuPill({
    version: 1, type: "event", event: "activate_pill", sessionId,
  }, source, effect => effects.push(effect)));
  await diagnostics.flush();
  const events = (await readFile(path.join(path.dirname(f.context.socketPath), "diagnostics/pill-navigation.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  expect(events).toContainEqual(expect.objectContaining({ stage: "focus_check", focusReason: "process_changed", outcome: "failed" }));
  expect(effects).toMatchObject([{ action: "session_focus_failed" }]);
  expect(native.focused).toEqual([]);
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).not.toContain(sessionId);
  expect(source.current().sessions.find(row => row.id === sessionId)).toMatchObject({
    canOpenOwner: false, presence: { state: "open" },
    sessionState: { conversation: "open", turn: "working" },
  });
  await source.refresh();
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).not.toContain(sessionId);

  // A valid busy-to-idle foreground transition is rediscovered in the
  // background. No click is allowed to select an unverified replacement.
  f.metadata.status = "idle";
  f.target.process = { pid: 42, start: 1792465200000123 };
  await source.refresh();
  expect(menuPresentation(source.current(), [], now.valueOf()).pills.map(pill => pill.id)).toContain(sessionId);
  expect(source.current().sessions.find(row => row.id === sessionId)?.sessionState?.turn).toBe("ready");
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, source,
    effect => effects.push(effect));
  expect(effects).toHaveLength(1);
  expect(native.focused).toHaveLength(1);
});

it.each(["unrelated", "different-tty", "background-group", "reused-owner", "reused-child", "conflicting-session", "cycle", "parked", "missing-proof"])(
  "rejects a Claude foreground child without current owning-conversation proof (%s)", async change => {
  const f = await claudeToolFixture();
  if (change === "unrelated") f.job[1] = f.job[1]!.replace("51 42", "51 20");
  if (change === "different-tty") f.job[2] = f.job[2]!.replace("ttys023", "ttys024");
  if (change === "background-group") f.job[2] = f.job[2]!.replace("ttys023 42 42", "ttys023 52 42");
  if (change === "reused-owner") f.job[0] = f.job[0]!.replace("03:00:00", "02:59:59");
  if (change === "reused-child") f.target.process.start += 1_000_000;
  if (change === "conflicting-session") f.target.session = { agent: "codex", kind: "id", value: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  if (change === "cycle") f.job[1] = f.job[1]!.replace("51 42", "51 52");
  if (change === "parked") f.metadata.parkedJobId = "5118cfe0";
  if (change === "missing-proof") f.job.length = 0;
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
  expect(f.requests.every(({ method }) => ["client.target", "client.list"].includes(method))).toBe(true);
});

it.each(["reused-child", "conflicting-session", "parent-foreground"])(
  "rejects a prepared Claude tool route before selecting a changed target (%s)", async change => {
  const f = await claudeToolFixture();
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  const route = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  await f.herdr.prepare(route, native);
  if (change === "reused-child") f.target.process.start += 1_000_000;
  if (change === "conflicting-session") f.target.session = { agent: "codex", kind: "id", value: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  if (change === "parent-foreground") f.target.process.pid = 42;
  const start = f.requests.length;
  await expect(f.herdr.focus(route, native)).rejects.toThrow("Exact Herdr navigation is unavailable");
  expect(f.requests.slice(start).some(({ method }) => method === "client.focus_exclusive")).toBe(false);
  expect(native.focused).toEqual([]);
});

it.each(["5118cfe0", "deadbeef"])("resolves a parked Claude frontend through its current Herdr identity, not its job hint (%s)", async jobHint => {
  const f = await parkedClaudeFixture();
  f.metadata.parkedJobId = jobHint;
  const route = await f.herdr.resolve(42, sessionId, "/fixture/Codes");
  expect(route).toMatchObject({ pid: 42, sessionId, paneId: "w1:p7",
    target: { session: { agent: "claude", kind: "id", value: sessionId } } });
  expect(f.requests.every(({ method }) => ["client.target", "client.list"].includes(method))).toBe(true);
});

it("rejects a Claude attachment when the native conversation changes during discovery", async () => {
  let reads = 0;
  const f = await parkedClaudeFixture(method => {
    if (method === "client.target" && ++reads === 2) {
      f.target.session = { agent: "claude", kind: "id", value: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
    }
  });
  expect(await f.herdr.resolveClaudeAttachment(42, "/fixture/Codes")).toBeUndefined();
  expect(f.requests.every(({ method }) => ["client.target", "client.list"].includes(method))).toBe(true);
});

it.each([false, true])("restores a parked Claude conversation's pill and exact Herdr focus across provider restarts (matching frontend UUID: %s)", async matchingFrontendUUID => {
  const f = await parkedClaudeFixture();
  if (matchingFrontendUUID) f.metadata.sessionId = sessionId;
  for (let restart = 0; restart < 2; restart++) {
    const herdr = new HerdrClient(undefined, 400, f.system);
    const helper = new FakeNativeHelper();
    const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
    Object.assign(helper, native);
    const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, (target, isCurrent) => herdr.focus(target, helper, isCurrent),
      target => herdr.prepare(target, helper));
    const environment = parkedClaudeEnvironment(f, herdr);
    const repository = new SessionRepository([new ClaudeProvider(environment)], { now: () => now });
    repository.setControls(controls);
    const snapshot = await repository.refresh();
    expect(menuPresentation(snapshot, [], now.valueOf()).pills).toMatchObject([{ id: sessionId, title: "channel-provisioning" }]);
    expect(snapshot.sessions).toMatchObject([{ id: sessionId, owner: "Herdr", canOpenOwner: true,
      presence: { state: "open", evidence: "frontend" } }]);
    environment.claudeAgentInventory = async () => { throw new Error("Broad provider discovery is unavailable during the click"); };
    const effects: unknown[] = [];
    await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, repository, effect => effects.push(effect));
    expect(effects).toEqual([]);
    expect(f.client.pane_id).toBe("w1:p7");
    expect(native.focused).toHaveLength(1);
    expect(helper.focusRequests).toEqual([]);
    expect(helper.terminalFocusRequests).toEqual([]);
  }
});

it.each(["overview", "different-session", "no-client", "stale-metadata", "spare", "malformed-job"])(
  "does not publish a parked Claude pill without exact live frontend proof (%s)", async change => {
  const f = await parkedClaudeFixture();
  if (change === "overview") f.target.session = null;
  if (change === "different-session") f.target.session = { agent: "claude", kind: "id", value: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  if (change === "no-client") f.catalog.clients.length = 0;
  if (change === "stale-metadata") f.metadata.procStart = "Tue Oct 20 02:59:59 2026";
  if (change === "spare") f.metadata.spare = true;
  if (change === "malformed-job") f.metadata.parkedJobId = null;
  const source = new SessionRepository([new ClaudeProvider(parkedClaudeEnvironment(f, f.herdr))], { now: () => now });
  const snapshot = await source.refresh();
  expect(menuPresentation(snapshot, [], now.valueOf()).pills).toEqual([]);
  expect(snapshot.sessions.every(session => !session.canOpenOwner)).toBe(true);
  expect(f.requests.every(({ method }) => ["client.target", "client.list"].includes(method))).toBe(true);
});

it.each(["stale", "outage"])("does not restore a parked Herdr pill from non-current Claude inventory (%s)", async mode => {
  const f = await parkedClaudeFixture();
  const environment = parkedClaudeEnvironment(f, f.herdr);
  const lastGood = await environment.claudeAgentInventory();
  const inventory = mode === "stale" ? { ...lastGood, authoritative: false, freshness: "stale" as const }
    : { kind: "failure" as const, root: lastGood.root, reason: "process_failed" as const,
      startedAt: now.valueOf(), completedAt: now.valueOf(), lastGood };
  const source = new SessionRepository([new ClaudeProvider({ ...environment,
    claudeAgentInventory: async () => inventory })], { now: () => now });
  const snapshot = await source.refresh();
  expect(menuPresentation(snapshot, [], now.valueOf()).pills).toEqual([]);
  expect(snapshot.sessions.every(session => !session.canOpenOwner)).toBe(true);
});

it("keeps real permission requests on a verified Herdr attachment when its frontend UUID matches the job", async () => {
  const f = await parkedClaudeFixture();
  f.metadata.sessionId = sessionId;
  const source = new SessionRepository([new ClaudeProvider(parkedClaudeEnvironment(f, f.herdr))], { now: () => now });
  await source.refresh();
  const snapshot = source.applyHook({ sessionId, provider: "claude_code", cwd: "/fixture/Codes",
    event: "PermissionRequest", status: "waiting_for_approval", expectsResponse: true, receivedAt: now.toISOString(),
    tool: "Bash", toolUseId: "permission-on-attached-job", toolInput: { command: "echo fixture" } });
  expect(menuPresentation(snapshot, [], now.valueOf()).pills).toMatchObject([{ id: sessionId, phase: "needs_you" }]);
});

it.each(["overview", "different-session", "reused-process", "changed-client"])(
  "rejects a prepared parked-Claude click when its current Herdr identity changes (%s)", async change => {
  const f = await parkedClaudeFixture();
  const helper = new FakeNativeHelper();
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  Object.assign(helper, native);
  const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => f.herdr.focus(target, helper, isCurrent),
    target => f.herdr.prepare(target, helper));
  const source = new SessionRepository([new ClaudeProvider(parkedClaudeEnvironment(f, f.herdr))], { now: () => now });
  source.setControls(controls);
  const snapshot = await source.refresh();
  expect(menuPresentation(snapshot, [], now.valueOf()).pills.map(pill => pill.id)).toEqual([sessionId]);
  const route = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  await f.herdr.prepare(route, helper);
  if (change === "overview") f.target.session = null;
  if (change === "different-session") f.target.session = { agent: "claude", kind: "id", value: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  if (change === "reused-process") f.target.process.start += 1_000_000;
  if (change === "changed-client") f.client.client.generation++;
  const afterPreparation = f.requests.length;
  const effects: unknown[] = [];
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, source, effect => effects.push(effect));
  expect(effects).toMatchObject([{ type: "native_effect", action: "session_focus_failed" }]);
  expect(f.requests.slice(afterPreparation).some(({ method }) => method === "client.focus_exclusive")).toBe(false);
  expect(native.focused).toEqual([]);
  expect(helper.focusRequests).toEqual([]);
});

it("prepares a Herdr surface without selecting it and focuses without a click-time title lease or process inventory", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const prepared: unknown[] = [];
  const native = { ...nativeHost(), prepareGhosttyBinding: async (binding: unknown, processes: unknown) => {
    prepared.push({ binding, processes });
  } };
  await f.herdr.prepare(target, native);
  expect(prepared).toHaveLength(1);
  expect(native.focused).toEqual([]);
  expect(f.client.terminal_id).toBe("terminal-one");
  expect(f.client.binding?.state).toBe("released");
  const beforeClick = f.requests.length;
  f.disableContext();
  const diagnostics = new NavigationDiagnostics(path.dirname(f.context.socketPath));
  await diagnostics.run(sessionId, "standard", () => f.herdr.focus(target, native));
  await diagnostics.flush();
  const trace = await readFile(path.join(path.dirname(f.context.socketPath), "diagnostics/pill-navigation.jsonl"), "utf8");
  const stages = trace.trim().split("\n").map(line => JSON.parse(line).stage);
  expect(stages).toContain("route_prepared");
  expect(stages).toContain("herdr_readback");
  expect(stages).toContain("herdr_rpc_request");
  expect(stages).toContain("herdr_rpc_response");
  expect(stages).toContain("process_validated");
  expect(stages).not.toContain("route_recovery");
  expect(native.focused).toHaveLength(1);
  expect(f.client.terminal_id).toBe("terminal-seven");
  expect(f.requests.slice(beforeClick).some(request => request.method.startsWith("client.bind_"))).toBe(false);
});

it.each([{ identity: "native", verified: true }, { identity: "tui", verified: true }, { identity: "tui", verified: false }])(
  "validates a prepared Codex pill without broad provider discovery ($identity, valid: $verified)", async ({ identity, verified }) => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const binding = { sessionIds: [sessionId], origin: "http://127.0.0.1:60119",
    socketPath: "/fixture/codex.sock", socketIdentity: "fixture",
    inventory: { loaded: [sessionId], roots: [{ id: sessionId, path: "/fixture/.codex/sessions/root.jsonl" }] } };
  f.target.session = identity === "native" ? { agent: "codex", kind: "id", value: sessionId } : null;
  const herdr = identity === "native" ? f.herdr : new HerdrClient(async () => structuredClone(f.context), 400, {
    readCodexTuiBinding: async () => structuredClone(binding), verifyCodexTuiBinding: async () => verified,
  } as unknown as HerdrSystem);
  let discoveryAvailable = true;
  const records = JSON.stringify({ type: "session_meta", payload: { id: sessionId, source: "vscode" } }) + "\n";
  const environment = {
    home: "/fixture", observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
    processes: async () => [{ pid: 42, parentPID: 10, tty: "ttys023", command: "/usr/local/bin/codex", arguments: "codex" }],
    cwd: async () => "/fixture/Codes", processStartedAt: async () => now,
    directory: async () => [], isDirectory: async () => false,
    stamp: async () => ({ modifiedAt: now, size: records.length }), read: async () => undefined,
    readHeadTail: async () => ({ head: records, tail: records }),
    scanLinePrefixes: async (_file: string, _bytes: number, visit: (line: string) => void) => {
      visit(records.trim()); return records.length;
    },
    sqlite: async () => [{ id: sessionId, cwd: "/fixture/Codes", rollout_path: "/fixture/rollout.jsonl",
      title: "AR", updated_at: now.valueOf() / 1000, archived: 0, source: "vscode" }],
    herdrCodexSurface: async (pid: number, cwd: string) => {
      if (!discoveryAvailable) throw new Error("Broad discovery is busy");
      return herdr.resolveCodex(pid, cwd, "/fixture/.codex");
    },
  };
  const helper = new FakeNativeHelper();
  Object.assign(helper, nativeHost(), { prepareGhosttyBinding: async () => {} });
  const controls = new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => herdr.focus(target, helper, isCurrent),
    target => herdr.prepare(target, helper));
  const repository = new SessionRepository([new CodexProvider(environment)], { now: () => now });
  repository.setControls(controls);
  await repository.refresh();
  const route = (await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex"))!;
  await herdr.prepare(route, helper);
  repository.applyHook({ sessionId, provider: "codex", cwd: f.context.cwd, event: "Stop",
    status: "waiting_for_input", receivedAt: now.toISOString() });
  expect(repository.current().sessions.find(row => row.id === sessionId)?.completionUnseen).toBe(true);
  discoveryAvailable = false;
  const effects: unknown[] = [];
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, repository,
    effect => effects.push(effect));
  if (verified) {
    expect(effects).toEqual([]);
    expect(f.client.terminal_id).toBe("terminal-seven");
    expect(repository.current().sessions.find(row => row.id === sessionId)?.completionUnseen).toBeUndefined();
  } else {
    expect(effects).toMatchObject([{ action: "session_focus_failed" }]);
    expect(f.client.terminal_id).toBe("terminal-one");
    expect(repository.current().sessions.find(row => row.id === sessionId)?.completionUnseen).toBe(true);
  }
  expect(helper.codexThreadRequests).toEqual([]);
});

it("keeps exact discovery available while its own background preparation is applying a title lease", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  let started!: () => void; let release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = nativeHost();
  const native = { ...host, prepareGhosttyBinding: async () => {}, resolveGhosttyBinding: async (nonce: string) => {
    started(); await gate; return host.resolveGhosttyBinding(nonce);
  } };
  const preparing = f.herdr.prepare(target, native);
  await reading;
  try {
    expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toMatchObject({ paneId: "w1:p7", sessionId });
    expect(native.focused).toEqual([]);
  } finally { release(); await preparing; }
  expect(f.client.binding?.state).toBe("released");
});

it("rebuilds a lost helper capability once so later clicks use the prepared route again", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const capabilities = new Set<string>();
  const host = nativeHost();
  const native = { ...host, prepareGhosttyBinding: async (binding: { nonce: string }) => {
    if (!capabilities.has(binding.nonce) && f.client.binding?.state !== "applied") throw new Error("helper restarted");
    capabilities.add(binding.nonce);
  } };
  await f.herdr.prepare(target, native);
  capabilities.clear();
  await f.herdr.focus(target, native);
  expect(f.client.binding?.state).toBe("released");
  const beforeNextClick = f.requests.length;
  f.disableContext();
  await f.herdr.focus(target, native);
  expect(native.focused).toHaveLength(2);
  expect(f.requests.slice(beforeNextClick).some(request => request.method.startsWith("client.bind_"))).toBe(false);
});

it("bounds queued background preparation while native metadata is unavailable", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  let started!: () => void; let release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = nativeHost();
  const native = { ...host, prepareGhosttyBinding: async () => {}, resolveGhosttyBinding: async (nonce: string) => {
    started(); await gate; return host.resolveGhosttyBinding(nonce);
  } };
  const pending = Array.from({ length: 32 }, () => f.herdr.prepare(target, native));
  await reading;
  const overflow = f.herdr.prepare(target, native);
  try {
    expect(await Promise.race([overflow.then(() => "accepted", () => "rejected"),
      new Promise(resolve => setTimeout(() => resolve("queued"), 20))])).toBe("rejected");
    expect(native.focused).toEqual([]);
  } finally { release(); await Promise.allSettled([...pending, overflow]); }
});


it.each(["native", "observer", "tui"])("opens a resumed CLI in its exact Herdr pane despite a different catalog cwd and Desktop history (%s identity)", async identity => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  f.target.session = identity === "native" ? { agent: "codex", kind: "id", value: sessionId } : null;
  const observation = { version: 1 as const, sessionId, pid: 42, tty: "ttys023", cwd: "/fixture/Agent Room",
    home: "/fixture/.codex", processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false };
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400,
    { readCodexObservation: async () => identity === "observer" ? observation : undefined,
      ...(identity === "tui" ? { readCodexTuiBinding: async () => ({ sessionIds: [sessionId],
        origin: "http://127.0.0.1:60119", socketPath: "/fixture/codex.sock", socketIdentity: "fixture" }) } : {}),
    } as unknown as HerdrSystem);
  const records = [
    { type: "session_meta", payload: { id: sessionId, originator: "Codex Desktop", source: "vscode" } },
    { type: "event_msg", timestamp: now.toISOString(), payload: { type: "task_complete", turn_id: "done" } },
  ].map(record => JSON.stringify(record)).join("\n") + "\n";
  const environment = {
    home: "/fixture", observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
    processes: async () => [
      { pid: 42, parentPID: 10, tty: "ttys023", command: "/usr/local/bin/codex", arguments: "codex" },
      { pid: 10, parentPID: 1, command: "/usr/local/bin/herdr", arguments: "herdr server" },
    ],
    cwd: async () => "/fixture/Codes", processStartedAt: async () => now,
    directory: async () => [], isDirectory: async () => false,
    stamp: async () => ({ modifiedAt: now, size: Buffer.byteLength(records) }),
    read: async () => undefined, readHeadTail: async () => ({ head: records, tail: records }),
    scanLinePrefixes: async (_file: string, _bytes: number, visit: (line: string) => void) => {
      records.trim().split("\n").forEach(visit); return Buffer.byteLength(records);
    },
    sqlite: async () => [{ id: sessionId, cwd: "/fixture/Agent Room", rollout_path: "/fixture/rollout.jsonl",
      title: "AR", updated_at: now.valueOf() / 1000, archived: 0, source: "vscode" },
      ...(identity === "tui" ? [{ id: "11111111-1111-4111-8111-111111111111", cwd: "/fixture/Agent Room",
        rollout_path: "/fixture/parent.jsonl", title: "AR", updated_at: now.valueOf() / 1000, archived: 0, source: "vscode" }] : [])],
    herdrCodexSurface: async (pid: number, cwd: string) => herdr.resolveCodex(pid, cwd, "/fixture/.codex"),
  };
  const helper = new FakeNativeHelper();
  const native = nativeHost(); Object.assign(helper, native);
  const repository = new SessionRepository([new CodexProvider(environment)], { now: () => now });
  repository.setControls(new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => herdr.focus(target, helper, isCurrent),
    target => herdr.prepare(target, helper)));
  await repository.refresh();
  repository.applyHook({ sessionId, provider: "codex", cwd: "/fixture/Codes", event: "Stop",
    status: "waiting_for_input", receivedAt: now.toISOString() });
  const effects: unknown[] = [];
  const diagnostics = new NavigationDiagnostics(path.dirname(f.context.socketPath));
  await diagnostics.run(sessionId, "standard", () => activateMenuPill(
    { version: 1, type: "event", event: "activate_pill", sessionId }, repository, effect => effects.push(effect),
  ));
  await diagnostics.flush();
  const trace = await readFile(path.join(path.dirname(f.context.socketPath), "diagnostics/pill-navigation.jsonl"), "utf8");
  expect(trace.split("\n").filter(Boolean).map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
    stage: "target", targetKind: "herdr_surface",
  }));
  expect(repository.current().sessions.find(row => row.id === sessionId)).toMatchObject({ owner: "Herdr", canOpenOwner: true });
  if (identity === "tui") {
    expect(repository.current().sessions.filter(row => row.title === "AR")).toHaveLength(2);
    expect(repository.current().sessions.find(row => row.id !== sessionId)?.owner).not.toBe("Herdr");
    const restarted = new SessionRepository([new CodexProvider(environment)], { now: () => now });
    await restarted.refresh();
    expect(restarted.current().sessions.find(row => row.id === sessionId)).toMatchObject({ owner: "Herdr", canOpenOwner: true });
  }
  expect(native.focused).toHaveLength(1);
  expect(helper.codexThreadRequests).toEqual([]);
  expect(helper.terminalFocusRequests).toEqual([]);
  expect(effects).toEqual([]);
});

it("discovers the current Codex thread from the host without guessing from cwd or source", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  f.target.session = { agent: "codex", kind: "id", value: sessionId };
  const target = await f.herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex");
  expect(target).toMatchObject({ provider: "codex", sessionId, pid: 42, paneId: "w1:p7" });
  expect(f.requests.every(request => ["client.target", "client.list"].includes(request.method))).toBe(true);
});

it.each(["wrong-home", "missing-session", "wrong-provider", "replaced-process", "second-client"])("does not bind an unverifiable Codex frontend (%s)", async change => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  f.target.session = { agent: "codex", kind: "id", value: sessionId };
  if (change === "wrong-home") f.context.codexHome = "/fixture/copilot";
  if (change === "missing-session") f.target.session = null;
  if (change === "wrong-provider") f.target.session = { agent: "claude", kind: "id", value: sessionId };
  if (change === "replaced-process") f.target.process.pid = 99;
  if (change === "second-client") f.catalog.clients.push(structuredClone(f.client));
  expect(await f.herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex")).toBeUndefined();
  expect(f.requests.some(request => request.method.startsWith("client.bind"))).toBe(false);
});

it.each(["valid", "duplicate-child", "wrong-wrapper-start"])("validates an npm Codex frontend wrapper (%s)", async change => {
  const f = await fixture();
  f.target.process.pid = 41;
  f.target.session = { agent: "codex", kind: "id", value: sessionId };
  if (change === "wrong-wrapper-start") f.target.process.start += 1_000_000;
  const processTable = [
    "42 41 Tue Oct 20 03:00:00 2026 /usr/local/bin/codex",
    "41 10 Tue Oct 20 03:00:00 2026 node",
    "10 1 Tue Oct 20 03:00:00 2026 /usr/local/bin/herdr",
    ...(change === "duplicate-child" ? ["43 41 Tue Oct 20 03:00:00 2026 /usr/local/bin/codex"] : []),
  ].join("\n");
  const system = {
    run: async (_executable: string, args: readonly string[]) => ({ status: "success" as const, exitCode: 0, stderr: "",
      stdout: args.includes("pid=,ppid=,lstart=,comm=") ? processTable
        : `codex HERDR_PANE_ID=w1:p7 HERDR_SOCKET_PATH=${f.context.socketPath} CODEX_HOME=/fixture/.codex` }),
    readClaudeMetadata: async () => undefined,
  };
  const client = new HerdrClient(undefined, 400, system);
  const target = await client.resolveCodex(42, "/fixture/Codes", "/fixture/.codex");
  if (change !== "valid") { expect(target).toBeUndefined(); return; }
  expect(target).toMatchObject({ provider: "codex", pid: 42, target: { process: { pid: 41 } } });
  await expect(client.focus(target!, nativeHost())).resolves.toBeUndefined();
});

it.each(["second-client", "unknown-client", "unsupported"])("does not admit an unsafe client catalog: %s", async reason => {
  const f = await fixture();
  if (reason === "second-client") f.catalog.clients.push(structuredClone(f.client));
  if (reason === "unknown-client") f.catalog.unclassified_connections = 1;
  if (reason === "unsupported") f.client.binding_capable = false;
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
  expect(f.requests.some(({ method }) => method.startsWith("client.bind"))).toBe(false);
});

it.each(["pending", "applied"])("does not advertise a client with a foreign %s title lease", async state => {
  const f = await fixture();
  f.client.binding = { nonce: "b".repeat(32), state };
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
});

it("does not advertise a malformed released title lease", async () => {
  const f = await fixture();
  f.client.binding = { nonce: "invalid", state: "released" };
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
});

it("requires native access before emitting any title marker", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const native = { ...nativeHost(), ghosttyBindingStatus: async () => false };
  await expect(f.herdr.focus(target, native)).rejects.toThrow("Automation access");
  expect(native.focused).toEqual([]);
  expect(f.requests.map(({ method }) => method)).toEqual(["client.target", "client.list"]);
});

it("releases an admitted title lease even if its response was lost", async () => {
  const f = await fixture((method, socket) => { if (method === "client.bind_begin") socket.destroy(); });
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const native = nativeHost();
  await expect(f.herdr.focus(target, native)).rejects.toThrow("Exact Herdr navigation");
  expect(native.focused).toEqual([]);
  expect(f.client.binding?.state).toBe("released");
});

it("releases the title lease when a newer click supersedes native resolution", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  let current = true;
  const native = nativeHost();
  const resolve = native.resolveGhosttyBinding;
  native.resolveGhosttyBinding = async nonce => { current = false; return resolve(nonce); };
  await expect(f.herdr.focus(target, native, () => current)).rejects.toThrow("Exact Herdr navigation");
  expect(native.focused).toEqual([]);
  expect(f.client.binding?.state).toBe("released");
  expect(f.requests.some(({ method }) => method === "client.focus_exclusive")).toBe(false);
});

it("compares structured identities independently of JSON property order", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const native = nativeHost();
  const resolve = native.resolveGhosttyBinding;
  native.resolveGhosttyBinding = async nonce => {
    const { boot_id, client_id, generation } = f.client.client;
    f.client.client = { generation, client_id, boot_id };
    return resolve(nonce);
  };
  await expect(f.herdr.focus(target, native)).resolves.toBeUndefined();
  expect(native.focused).toHaveLength(1);
});

it.each(["pane-replaced", "client-replaced", "second-client"])("revalidates after native resolution: %s", async change => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const native = nativeHost();
  const resolve = native.resolveGhosttyBinding;
  native.resolveGhosttyBinding = async nonce => {
    if (change === "pane-replaced") f.target.process.start++;
    if (change === "client-replaced") f.client.client.generation++;
    if (change === "second-client") f.catalog.clients.push(structuredClone(f.client));
    return resolve(nonce);
  };
  await expect(f.herdr.focus(target, native)).rejects.toThrow("Exact Herdr navigation");
  expect(native.focused).toEqual([]);
  expect(f.requests.some(({ method }) => method === "client.focus_exclusive")).toBe(false);
  expect(f.client.binding?.state).toBe("released");
});

it("discovers the exact detached Herdr pane without selecting a client or emitting a marker", async () => {
  const f = await fixture();
  const resolved = await f.herdr.resolve(42, sessionId, "/fixture/Codes");
  expect(resolved).toMatchObject({ socketPath: f.context.socketPath, paneId: "w1:p7", sessionId,
    target: f.target, client: f.client.client });
  expect(f.requests.map(({ method }) => method)).toEqual(["client.target", "client.list"]);
});

it("selects the exact pane and native surface, then releases the marker before reporting success", async () => {
  const f = await fixture();
  const target = (await f.herdr.resolve(42, sessionId, "/fixture/Codes"))!;
  const focused: unknown[] = [];
  const native = {
    ghosttyBindingStatus: async () => true,
    resolveGhosttyBinding: async (nonce: string) => ({ applicationPID: 900,
      processStartToken: processInstanceToken(900, now)!, windowId: "window-seven",
      tabId: "tab-client", terminalId: "outer-client", nonce }),
    focusGhosttyBinding: async (binding: unknown) => { focused.push(binding); },
  };
  await expect(f.herdr.focus(target, native)).resolves.toBeUndefined();
  expect(focused).toMatchObject([{ applicationPID: 900, windowId: "window-seven", terminalId: "outer-client" }]);
  expect(f.client.binding?.state).toBe("released");
  expect(f.requests.filter(({ method }) => !["client.target", "client.list", "client.get"].includes(method))
    .map(({ method }) => method)).toEqual(["client.bind_begin", "client.focus_exclusive", "client.bind_end"]);
});

it("rejects contradictory native conversation identity rather than routing by pane name", async () => {
  const f = await fixture();
  f.target.session = { source: "integration", agent: "claude", kind: "id",
    value: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" };
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
  expect(f.requests.every(({ method }) => method === "client.target")).toBe(true);
});

it.each([
  ...["w1:p7", "w1:pA", "w1:pB", "w1:pC", "wA:p0", "w0:p11", "w11:pZ"]
    .map(paneId => ({ paneId, allowed: true })),
  ...["w1:pI", "wI:pC", "w1:pC:extra", "w1:pc", "w1:p", "w1/pC"]
    .map(paneId => ({ paneId, allowed: false })),
])("binds live discovery for $paneId to current process instances and Claude per-PID metadata (allowed: $allowed)", async ({ paneId, allowed }) => {
  const f = await fixture();
  f.context.paneId = paneId;
  f.target.pane_id = paneId;
  const processTable = [
    "42 20 Tue Oct 20 03:00:00 2026 /usr/local/bin/claude",
    "20 10 Tue Oct 20 03:00:00 2026 /bin/zsh",
    "10 1 Tue Oct 20 03:00:00 2026 /Users/me/.local/bin/herdr",
  ].join("\n");
  const system = {
    run: async (_executable: string, args: readonly string[]) => ({ status: "success" as const, exitCode: 0, stderr: "",
      stdout: args.includes("pid=,ppid=,lstart=,comm=") ? processTable
        : `claude TERM_PROGRAM=herdr HERDR_PANE_ID=${paneId} HERDR_SOCKET_PATH=${f.context.socketPath}` }),
    readClaudeMetadata: async () => JSON.stringify({ pid: 42, sessionId, cwd: "/fixture/Codes",
      kind: "interactive", procStart: "Tue Oct 20 03:00:00 2026" }),
  };
  const live = new HerdrClient(undefined, 400, system);
  const resolved = await live.resolve(42, sessionId, "/fixture/Codes");
  if (!allowed) {
    expect(resolved).toBeUndefined();
    expect(f.requests).toEqual([]);
    return;
  }
  expect(resolved).toMatchObject({
    pid: 42, serverPID: 10, processStartToken: f.context.processStartToken, target: f.target,
  });
});

it.each([
  "w1:pI", "w1:pL", "w1:pO", "w1:pU", "wI:pC", "w1:pc", "w1:p", "w:pC",
  "w1/pC", "w1:pC:extra", " w1:pC", "w1:pC\n", `w1:p${"A".repeat(128)}`,
])("rejects malformed Herdr pane references %j before contacting the server", async (paneId) => {
  const f = await fixture();
  f.context.paneId = paneId;
  f.target.pane_id = paneId;
  expect(await f.herdr.resolve(42, sessionId, "/fixture/Codes")).toBeUndefined();
  expect(f.requests).toEqual([]);
});

it.each([
  { label: "one current server", owners: "p10\nf4\n", allowed: true },
  { label: "multiple owners", owners: "p10\np20\n", allowed: false },
  { label: "non-Herdr owner", owners: "p20\n", allowed: false },
  { label: "missing process", owners: "p99\n", allowed: false },
  { label: "no owner", owners: "", allowed: false },
])("rediscovers a preserved Claude pane after handoff reparents its shell ($label)", async ({ owners, allowed }) => {
  const f = await fixture();
  const processTable = [
    "42 20 Tue Oct 20 03:00:00 2026 /usr/local/bin/claude",
    "20 1 Tue Oct 20 03:00:00 2026 /bin/zsh",
    "10 1 Tue Oct 20 03:00:00 2026 /Users/me/.local/bin/herdr",
  ].join("\n");
  const system = {
    run: async (executable: string, args: readonly string[]) => ({ status: "success" as const, exitCode: 0, stderr: "",
      stdout: args.includes("pid=,ppid=,lstart=,comm=") ? processTable
        : executable.endsWith("/lsof") ? owners
        : `claude HERDR_PANE_ID=w1:p7 HERDR_SOCKET_PATH=${f.context.socketPath}` }),
    readClaudeMetadata: async () => JSON.stringify({ pid: 42, sessionId, cwd: "/fixture/Codes",
      kind: "interactive", procStart: "Tue Oct 20 03:00:00 2026" }),
  };
  const resolved = await new HerdrClient(undefined, 400, system).resolve(42, sessionId, "/fixture/Codes");
  if (allowed) expect(resolved).toMatchObject({ serverPID: 10, target: f.target, client: f.client.client });
  else {
    expect(resolved).toBeUndefined();
    expect(f.requests).toEqual([]);
  }
});

it.each([
  { fail: false, reparented: false, paneId: "w1:p7", title: "codes-6e" },
  { fail: true, reparented: false, paneId: "w1:p7", title: "codes-6e" },
  { fail: false, reparented: true, paneId: "w1:p7", title: "codes-6e" },
  { fail: true, reparented: true, paneId: "w1:p7", title: "codes-6e" },
  { fail: false, reparented: false, paneId: "w1:pC", title: "ccx-deployment-improvement" },
  { fail: true, reparented: true, paneId: "w1:pC", title: "ccx-deployment-improvement" },
  { fail: false, reparented: false, paneId: "w1:pC", title: "ccx-deployment-improvement", paseoStatus: "idle" },
  { fail: false, reparented: false, paneId: "w1:p7", title: "ccx-thinking-block-sneha", lineage: true },
  { fail: true, reparented: false, paneId: "w1:p7", title: "ccx-thinking-block-sneha", lineage: true },
])("opens the $title pill in $paneId and acknowledges only successful navigation (native failure: $fail, reparented: $reparented, Paseo: $paseoStatus, lineage: $lineage)", async ({ fail, reparented, paneId, title, paseoStatus, lineage }) => {
  const f = await fixture();
  f.context.paneId = paneId;
  f.target.pane_id = paneId;
  const home = "/fixture";
  const records = JSON.stringify({ type: "assistant", timestamp: "2026-10-20T02:59:00Z",
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done" }] } }) + "\n";
  const environment = {
    home, observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
    processes: async () => [
      { pid: 42, parentPID: reparented ? 1 : 10, tty: "ttys023", command: "/usr/local/bin/claude", arguments: "claude" },
      { pid: 10, parentPID: 1, command: "/Users/me/.local/bin/herdr", arguments: "herdr server" },
    ],
    cwd: async () => "/fixture/Codes", processStartedAt: async () => now,
    directory: async (value: string) => value.endsWith("/.claude/sessions") ? ["42.json"] : [],
    isDirectory: async () => true,
    stamp: async () => ({ modifiedAt: now, size: 512 }),
    read: async (value: string) => value.endsWith("/sessions/42.json") ? JSON.stringify({
      pid: 42, sessionId, cwd: "/fixture/Codes", kind: "interactive", status: "idle", name: title,
    }) : lineage && value.endsWith("/jobs/9dd37798/state.json") ? JSON.stringify({
      state: "stopped", sessionId: "9dd37798-3563-4b95-9cd6-6ea3400e780f",
      resumeSessionId: sessionId, interactiveLineage: true, cwd: "/fixture/Codes",
    }) : undefined,
    ...(lineage ? { claudeAgentInventory: async () => ({ kind: "success" as const, root: "/fixture/.claude",
      startedAt: now.valueOf(), completedAt: now.valueOf(), freshness: "fresh" as const, authoritative: true,
      rows: [{ id: "9dd37798", sessionId: "9dd37798-3563-4b95-9cd6-6ea3400e780f",
        kind: "background", state: "stopped", name: title, cwd: "/fixture/Codes", startedAt: now.valueOf() }],
    }) } : {}),
    readHeadTail: async () => ({ head: records, tail: records }),
    scanLinePrefixes: async () => 0, sqlite: async () => [],
    herdrSurface: f.herdr.resolve.bind(f.herdr),
  };
  const helper = new FakeNativeHelper();
  const focused: string[] = [];
  Object.assign(helper, { ghosttyBindingStatus: async () => true,
    resolveGhosttyBinding: async (nonce: string) => ({ applicationPID: 900, processStartToken: processInstanceToken(900, now)!,
      windowId: "window-seven", tabId: "tab-client", terminalId: "outer-client", nonce }),
    focusGhosttyBinding: async (binding: { terminalId: string }) => {
      if (fail) throw new Error("Fixture native focus failed"); focused.push(binding.terminalId);
    } });
  const paseo = new PaseoProvider({ read: async () => ({ serverId: "srv_local",
    providers: { "claude-copilot": "claude" }, agents: paseoStatus ? [{
      id: "28a801ab-3b50-46ca-829c-783c202b79c4", provider: "claude-copilot", title: "Old Paseo copy",
      cwd: "/fixture/Codes", status: paseoStatus, updatedAt: now.toISOString(),
      requiresAttention: false, pendingPermissions: [], persistence: { sessionId },
    }] : [],
  }) });
  const repository = new SessionRepository([paseo, new ClaudeProvider(environment)], { now: () => now });
  repository.setControls(new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, (target, isCurrent) => f.herdr.focus(target, helper, isCurrent)));
  await repository.refresh();
  expect(repository.current().sessions).toMatchObject([{ id: sessionId, owner: "Herdr", canOpenOwner: true, completionUnseen: true }]);
  expect(menuPresentation(repository.current(), [], now.valueOf()).pills).toMatchObject([{ id: sessionId, title }]);
  if (lineage) expect(alfredResults(repository.current(), title).items.map(item => item.uid)).toEqual([sessionId]);
  const effects: unknown[] = [];
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, repository, effect => effects.push(effect));
  expect(focused).toEqual(fail ? [] : ["outer-client"]);
  if (fail) {
    expect(effects).toMatchObject([{ type: "native_effect", action: "session_focus_failed" }]);
    expect(repository.current().sessions[0]?.completionUnseen).toBe(true);
  } else {
    expect(effects).toEqual([]);
    expect(f.client.pane_id).toBe(paneId);
    expect(f.client.terminal_id).toBe("terminal-seven");
    expect(repository.current().sessions[0]?.completionUnseen).toBeUndefined();
  }
  expect(f.client.binding?.state).toBe("released");
  expect(helper.terminalFocusRequests).toEqual([]);
  expect(helper.claudeAttachRequests).toEqual([]);
});


it("recovers exact Herdr navigation from a process-bound observer when the host omits its Codex session", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  let observation = { version: 1 as const, sessionId, pid: 42, tty: "ttys023", cwd: "/fixture/Agent Room",
    home: "/fixture/.codex", processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false };
  const system = { readCodexObservation: async () => observation } as unknown as HerdrSystem;
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400, system);
  const route = await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex");
  expect(route).toMatchObject({ sessionId, pid: 42, paneId: "w1:p7" });
  const host = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  await herdr.prepare(route!, host);
  await herdr.focus(route!, host);
  expect(host.focused).toHaveLength(1);
  observation = { ...observation, sessionId: "22222222-2222-4222-8222-222222222222" };
  const before = f.requests.filter(request => request.method === "client.focus_exclusive").length;
  await expect(herdr.focus(route!, host)).rejects.toThrow();
  expect(f.requests.filter(request => request.method === "client.focus_exclusive")).toHaveLength(before);
});

it("focuses a prepared detached CLI without rereading its transcripts", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const binding = { sessionIds: [sessionId], origin: "http://127.0.0.1:60119",
    socketPath: "/fixture/codex.sock", socketIdentity: "fixture",
    inventory: { loaded: [sessionId], roots: [{ id: sessionId, path: "/fixture/.codex/sessions/root.jsonl" }] } };
  let discoveryAvailable = true;
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400, {
    readCodexTuiBinding: async () => {
      if (!discoveryAvailable) throw new Error("Transcript discovery unavailable");
      return structuredClone(binding);
    },
    verifyCodexTuiBinding: async () => true,
  } as unknown as HerdrSystem);
  const target = (await herdr.resolveCodex(42, f.context.cwd, "/fixture/.codex"))!;
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  await herdr.prepare(target, native);
  discoveryAvailable = false;
  await herdr.focus(target, native);
  expect(native.focused).toHaveLength(1);
  expect(f.client.pane_id).toBe("w1:p7");
  expect(f.client.terminal_id).toBe("terminal-seven");
});

it("does not queue a detached CLI click behind unfinished background preparation", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const binding = { sessionIds: [sessionId], origin: "http://127.0.0.1:60119",
    socketPath: "/fixture/codex.sock", socketIdentity: "fixture",
    inventory: { loaded: [sessionId], roots: [{ id: sessionId, path: "/fixture/.codex/sessions/root.jsonl" }] } };
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400, {
    readCodexTuiBinding: async () => structuredClone(binding), verifyCodexTuiBinding: async () => true,
  } as unknown as HerdrSystem);
  const route = (await herdr.resolveCodex(42, f.context.cwd, "/fixture/.codex"))!;
  let started!: () => void; let release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const helper = new FakeNativeHelper(); const host = nativeHost();
  Object.assign(helper, host, { prepareGhosttyBinding: async () => {}, resolveGhosttyBinding: async (nonce: string) => {
    started(); await gate; return host.resolveGhosttyBinding(nonce);
  } });
  const controls = new NativeSessionControls(helper, path.dirname(f.context.socketPath), undefined, undefined,
    undefined, undefined, undefined, undefined, undefined,
    (target, isCurrent) => herdr.focus(target, helper, isCurrent), target => herdr.prepare(target, helper));
  const session = { id: sessionId, provider: "codex" as const, cwd: f.context.cwd, owner: "Herdr",
    section: "ready" as const, updatedAt: now.toISOString(), canOpenOwner: true, canEnterChat: true,
    controlTarget: { kind: "herdr_surface" as const, target: route } };
  controls.reconcile(session);
  await reading;
  const click = controls.focus(session);
  try {
    expect(await Promise.race([click.then(() => "focused", () => "rejected"),
      new Promise(resolve => setTimeout(() => resolve("blocked"), 25))])).toBe("rejected");
    expect(host.focused).toEqual([]);
  } finally { release(); await Promise.allSettled([click]); }
});


it.each(["missing", "wrong-start", "ended", "wrong-home", "future", "pre-launch", "native-start-mismatch"])("refuses an unsafe observer route when Herdr has no native session (%s)", async change => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const observation = { version: 1 as const, sessionId, pid: 42, tty: "ttys023", cwd: "/fixture/Agent Room",
    home: "/fixture/.codex", processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false };
  if (change === "wrong-start") observation.processStartToken = processInstanceToken(42, new Date(now.valueOf() - 1000))!;
  if (change === "ended") observation.ended = true;
  if (change === "wrong-home") observation.home = "/fixture/copilot";
  if (change === "future") observation.observedAt = "2100-01-01T00:00:00Z";
  if (change === "pre-launch") observation.observedAt = new Date(now.valueOf() - 1000).toISOString();
  if (change === "native-start-mismatch") f.target.process.start += 1_000_000;
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400,
    { readCodexObservation: async () => change === "missing" ? undefined : observation } as unknown as HerdrSystem);
  expect(await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex")).toBeUndefined();
  expect(f.requests.some(request => request.method.startsWith("client.bind") || request.method === "client.focus_exclusive")).toBe(false);
});

it("never replaces a conflicting host identity with an observer identity", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  f.target.session = { agent: "claude", kind: "id", value: sessionId };
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400,
    { readCodexObservation: async () => ({ sessionId, pid: 42, home: "/fixture/.codex",
      processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false }) } as unknown as HerdrSystem);
  expect(await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex")).toBeUndefined();
});


it("rejects a missing Herdr session field even when an observer record exists", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  f.target.session = undefined;
  const observation = { version: 1 as const, sessionId, pid: 42, tty: "ttys023", cwd: "/fixture/Codes",
    home: "/fixture/.codex", processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false };
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400,
    { readCodexObservation: async () => observation } as unknown as HerdrSystem);
  expect(await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex")).toBeUndefined();
});

it.each(["switched", "ambiguous", "disconnected", "unavailable"])("rejects prepared CLI focus when its detached client is %s", async change => {
  const f = await fixture(); Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const binding = { sessionIds: [sessionId], origin: "http://127.0.0.1:60119", socketPath: "/fixture/codex.sock", socketIdentity: "fixture" };
  let unavailable = false;
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400,
    { readCodexTuiBinding: async () => unavailable ? undefined : structuredClone(binding),
      readCodexObservation: async () => ({ version: 1, sessionId, pid: 42, tty: "ttys023", cwd: f.context.cwd,
        home: f.context.codexHome, processStartToken: f.context.processStartToken, observedAt: now.toISOString(), ended: false }),
    } as unknown as HerdrSystem);
  const target = (await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex"))!;
  const native = { ...nativeHost(), prepareGhosttyBinding: async () => {} };
  await herdr.prepare(target, native);
  unavailable = change === "unavailable";
  binding.sessionIds = change === "switched" ? ["11111111-1111-4111-8111-111111111111"]
    : change === "ambiguous" ? [sessionId, "11111111-1111-4111-8111-111111111111"] : [];
  const before = f.requests.length;
  await expect(herdr.focus(target, native)).rejects.toThrow("Exact Herdr navigation is unavailable");
  expect(native.focused).toEqual([]);
  expect(f.requests.slice(before).some(request => request.method === "client.focus_exclusive")).toBe(false);
});

it("aborts click-triggered modern preparation after the requesting action is cancelled", async () => {
  const f = await fixture();
  Object.assign(f.context, { provider: "codex", codexHome: "/fixture/.codex" });
  const binding = { sessionIds: [sessionId], origin: "http://127.0.0.1:60119",
    socketPath: "/fixture/codex.sock", socketIdentity: "fixture",
    inventory: { loaded: [sessionId], roots: [{ id: sessionId, path: "/fixture/.codex/sessions/root.jsonl" }] } };
  const herdr = new HerdrClient(async () => structuredClone(f.context), 400, {
    readCodexTuiBinding: async () => structuredClone(binding), verifyCodexTuiBinding: async () => true,
  } as unknown as HerdrSystem);
  const target = (await herdr.resolveCodex(42, "/fixture/Codes", "/fixture/.codex"))!;
  let release!: () => void, enter!: () => void, current = true, prepared = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const base = nativeHost();
  const native = { ...base, prepareGhosttyBinding: async () => { prepared++; },
    resolveGhosttyBinding: async (nonce: string) => {
      enter(); await gate; return base.resolveGhosttyBinding(nonce);
    } };
  await expect(herdr.focus(target, native, () => current)).rejects.toThrow("Exact Herdr navigation");
  await entered;
  current = false; release();
  // A cancelled public preparation is a barrier behind the click's queued work.
  await expect(herdr.prepare(target, native, () => false)).rejects.toThrow("Exact Herdr navigation");
  expect(prepared).toBe(0);
  expect(base.focused).toEqual([]);
  expect(f.client.binding?.state).toBe("released");
});
