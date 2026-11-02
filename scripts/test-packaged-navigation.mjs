import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Load every product module from the selected artifact. There is no checkout
// fallback, host discovery, real native helper, terminal input, or UI focus.
if (!process.argv[2]) throw new Error("Usage: node scripts/test-packaged-navigation.mjs /path/to/Agent Visor.app");
const dist = path.join(path.resolve(process.argv[2]), "Contents/Resources/app/packages/server/dist");
const load = file => import(pathToFileURL(path.join(dist, file)).href);
const { SessionRepository } = await load("sessions.js");
const { ClaudeProvider } = await load("providers/claude.js");
const { CodexProvider } = await load("providers/codex.js");
const { RetainedHistoryStore } = await load("retained-history.js");
const { HerdrClient } = await load("providers/herdr.js");
const { FakeNativeHelper } = await load("native-helper.js");
const { NativeSessionControls } = await load("session-controls.js");
const { activateMenuPill, menuPresentation } = await load("menu.js");
const { processInstanceToken } = await load("providers/shared.js");
const now = new Date("2026-10-20T03:00:00Z");
const sessionId = "5118cfe0-3f5b-418e-8bf1-5260f6747f39";

for (const host of ["Ghostty", "Herdr"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "av-artifact-"));
  const socketPath = path.join(root, "h.sock");
  const peers = new Set();
  const context = { provider: "claude_code", pid: 42, processStartToken: processInstanceToken(42, now),
    sessionId, cwd: "/fixture/project", serverPID: 10, serverProcessStartToken: processInstanceToken(10, now),
    socketPath, paneId: "w1:p7" };
  const target = { boot_id: "fixture-boot", pane_id: "w1:p7", terminal_id: "fixture-terminal",
    process: { pid: 42, start: now.valueOf() * 1000 }, session: null };
  const client = { client: { boot_id: target.boot_id, client_id: 1, generation: 1 }, presentation_capable: true,
    binding_capable: true, surface_active: true, projection_revision: 4,
    local_process: { pid: 70, start: now.valueOf() * 1000 }, pane_id: "w1:p1", terminal_id: "fixture-other",
    binding: null, pending_navigation: null, applied_navigation: null };
  const server = createServer(socket => {
    peers.add(socket); socket.once("close", () => peers.delete(socket));
    let input = "";
    socket.setEncoding("utf8").on("data", chunk => {
      input += chunk;
      if (!input.includes("\n")) return;
      const request = JSON.parse(input.slice(0, input.indexOf("\n")));
      assert.ok(["client.target", "client.list", "client.get", "client.bind_begin", "client.bind_end", "client.focus_exclusive"]
        .includes(request.method), "Unexpected host operation in navigation acceptance");
      if (request.method === "client.bind_begin") client.binding = { nonce: request.params.nonce, state: "applied" };
      if (request.method === "client.bind_end") client.binding = { nonce: request.params.nonce, state: "released" };
      if (request.method === "client.focus_exclusive") {
        assert.equal(request.params.pane_id, "w1:p7");
        assert.equal(request.params.terminal_id, "fixture-terminal");
        assert.deepEqual(request.params.client, client.client);
        assert.deepEqual(request.params.target, target);
        client.pane_id = target.pane_id; client.terminal_id = target.terminal_id;
        client.applied_navigation = { projection: { client: client.client, navigation_id: request.params.navigation_id,
          minimum_projection_revision: 5, target }, projection_revision: 5, surface_revision: 9 };
      }
      const result = request.method === "client.target" ? { target }
        : request.method === "client.list" ? { boot_id: target.boot_id, view_revision: 2, clients: [client], unclassified_connections: 0 }
        : request.method === "client.focus_exclusive" ? { status: "accepted", client: client.client,
          navigation_id: request.params.navigation_id, minimum_projection_revision: 5 }
        : request.method.startsWith("client.bind_") ? { status: "accepted" } : { view_revision: 2, client };
      socket.end(JSON.stringify({ id: request.id, result }) + "\n");
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    let metadataPresent = true, nativeAvailable = true;
    const metadata = { pid: 42, sessionId, cwd: context.cwd, name: "Artifact fixture", kind: "interactive",
      status: "busy", procStart: "Tue Oct 20 03:00:00 2026" };
    let herdr = new HerdrClient(async () => structuredClone(context));
    const environment = {
      home: "/fixture", observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
      processes: async () => [
        { pid: 10, parentPID: 1, command: host === "Herdr" ? "/fixture/herdr" : "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "" },
        { pid: 20, parentPID: 10, tty: "ttys023", command: "/bin/zsh", arguments: "" },
        { pid: 42, parentPID: 20, tty: "ttys023", command: "/fixture/claude", arguments: "claude" },
      ],
      cwd: async () => context.cwd, processStartedAt: async () => now,
      directory: async directory => metadataPresent && directory === "/fixture/.claude/sessions" ? ["42.json"] : [],
      read: async file => metadataPresent && file.endsWith("/42.json") ? JSON.stringify(metadata) : undefined,
      isDirectory: async () => false, readHeadTail: async () => undefined, scanLinePrefixes: async () => 0,
      sqlite: async () => [], stamp: async file => file.includes("/sessions/") ? { modifiedAt: now, size: 300 } : undefined,
      claudeAgentInventory: async () => ({ kind: "success", root: "/fixture/.claude", rows: [],
        authoritative: true, freshness: "fresh", startedAt: now.valueOf(), completedAt: now.valueOf() }),
      ...(host === "Herdr" ? { herdrSurface: (pid, id, cwd) => herdr.resolve(pid, id, cwd) } : {}),
    };
    const focused = [];
    const helper = new FakeNativeHelper();
    Object.assign(helper, {
      ghosttyBindingStatus: async () => true,
      prepareGhosttyBinding: async (_binding, processes) => {
        assert.deepEqual(processes.map(process => process.pid).sort((a, b) => a - b), [10, 42, 70]);
      },
      resolveGhosttyBinding: async nonce => ({ applicationPID: 900, processStartToken: processInstanceToken(900, now),
        windowId: "fixture-window", tabId: "fixture-tab", terminalId: "fixture-outer", nonce }),
      focusGhosttyBinding: async binding => {
        if (!nativeAvailable) throw new Error("Fixture surface unavailable.");
        assert.equal(binding.windowId, "fixture-window"); focused.push("Herdr");
      },
      focusTerminal: async target => {
        if (!nativeAvailable) throw new Error("Fixture surface unavailable.");
        assert.equal(target.pid, 42); assert.equal(target.application, "Ghostty"); focused.push("Ghostty");
      },
    });
    const repository = () => {
      const source = new SessionRepository([new ClaudeProvider(environment)], { now: () => now });
      source.setControls(new NativeSessionControls(helper, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, (target, current) => herdr.focus(target, helper, current),
        target => herdr.prepare(target, helper)));
      return source;
    };
    const source = repository();
    const pills = () => menuPresentation(source.current(), [], now.valueOf()).pills;
    const click = async () => {
      const effects = [];
      await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId }, source, effect => effects.push(effect));
      return effects;
    };
    await source.refresh();
    assert.equal(pills()[0]?.id, sessionId, `${host}: live pill missing`);
    assert.deepEqual(await click(), []);
    assert.equal(focused.at(-1), host);
    nativeAvailable = false;
    assert.equal((await click())[0]?.action, "session_focus_failed");
    assert.equal(source.current().sessions[0]?.canOpenOwner, false, `${host}: stale native route remained clickable`);
    assert.equal(source.current().sessions[0]?.sessionState?.turn, "working");
    assert.deepEqual(pills(), []);
    nativeAvailable = true;
    metadata.status = "idle";
    await source.refresh();
    assert.equal(pills()[0]?.phase, "ready");
    assert.deepEqual(await click(), []);
    metadataPresent = false;
    assert.equal((await click())[0]?.action, "session_focus_failed");
    assert.deepEqual(pills(), [], `${host}: failed lookup left a clickable pill`);
    assert.equal(source.current().sessions[0]?.presence?.state, "open", `${host}: failed lookup asserted closure`);
    metadataPresent = true;
    await source.refresh();
    assert.deepEqual(await click(), []);
    herdr = new HerdrClient(async () => structuredClone(context));
    const restarted = repository();
    await restarted.refresh();
    assert.equal(restarted.current().sessions[0]?.canOpenOwner, true);
    assert.equal(await restarted.focusSession(sessionId), undefined);
    assert.deepEqual(helper.terminalSendRequests, []);
    assert.deepEqual(helper.claudeAttachRequests, []);
    assert.deepEqual(helper.focusRequests, []);
    console.log(`Packaged navigation PASS: ${host} exact fixture focus, route loss/recovery, busy/idle, and fresh repository.`);
  } finally {
    for (const peer of peers) peer.destroy();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

// The artifact must recover this exact historical terminal identity without
// needing a loaded Desktop rollout or creating a terminal/attachment.
{
  const root = await mkdtemp(path.join(os.tmpdir(), "av-artifact-codex-"));
  const id = "01a06eb9-75aa-71b0-a629-ad5bd8693ec4";
  const completedAt = "2026-10-20T02:59:00Z";
  const app = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
  const desktop = { pid: 9000, parentPID: 1, command: app, arguments: app,
    processStartToken: processInstanceToken(9000, now) };
  const rollout = `/fixture/.codex/sessions/rollout-2026-10-20T02-00-00-${id}.jsonl`;
  let inventoryAvailable = true;
  const environment = {
    home: "/fixture", observedWindowMs: 42 * 60 * 60 * 1000, now: () => now,
    processes: async () => [desktop], codexDesktopCommand: async () => app,
    processesFreshInventory: async () => inventoryAvailable
      ? { state: "authoritative", observedAt: now.toISOString(), processes: [desktop] }
      : { state: "unknown", observedAt: now.toISOString(), reason: "timeout" },
    codexDesktopRollouts: async () => [], directory: async () => [], read: async () => undefined,
    stamp: async file => file.endsWith("state_5.sqlite") || file === rollout ? { modifiedAt: now, size: 100 } : undefined,
    sqlite: async () => [{ id, cwd: "/fixture/project", rollout_path: rollout, title: "ic-digital-twin-improve",
      source: "vscode", updated_at: now.valueOf() / 1000, archived: 0 }],
    scanLinePrefixes: async (_file, _bytes, visit) => {
      visit(JSON.stringify({ type: "session_meta", payload: { id, originator: "Codex Desktop" } }));
      visit(JSON.stringify({ type: "event_msg", timestamp: completedAt,
        payload: { type: "task_complete", turn_id: "artifact-turn" } }));
      return 100;
    },
  };
  const historyPath = path.join(root, "history.json");
  const history = new RetainedHistoryStore({ path: historyPath, now: () => now });
  history.observe({ provider: "codex", id, canonicalId: `codex:native:${id}`, owner: "Herdr", host: "Herdr",
    configHome: "/fixture/.codex", cwd: "/fixture/project", updatedAt: completedAt, observedAt: completedAt });
  history.closeMissing(new Set(), "codex");
  const provider = new CodexProvider(environment);
  const repository = new SessionRepository([provider], { now: () => now, retainedHistoryPath: historyPath });
  const helper = new FakeNativeHelper();
  repository.setControls(new NativeSessionControls(helper));
  try {
    let snapshot = await repository.refresh();
    assert.equal(snapshot.sessions[0]?.lifecycleStatus, "saved");
    assert.equal(menuPresentation(snapshot, [], now.valueOf()).pills[0]?.id, id, "Unloaded unopened Desktop pill missing");
    assert.equal(await repository.focusSession(id), undefined);
    assert.deepEqual(helper.codexThreadRequests, [{ pid: 9000, home: "/fixture/.codex", threadId: id }]);
    assert.notEqual(repository.current().sessions[0]?.completionUnseen, true);
    inventoryAvailable = false;
    snapshot = await repository.refresh();
    assert.equal(snapshot.sessions[0]?.canOpenOwner, false, "Unavailable inventory retained Desktop takeover authority");
    assert.deepEqual(helper.terminalSendRequests, []);
    assert.deepEqual(helper.claudeAttachRequests, []);
    console.log("Packaged navigation PASS: unloaded Codex Desktop recovery, exact focus, successful-only review, and failed-inventory rejection.");
  } finally { await repository.close(); await rm(root, { recursive: true, force: true }); }
}
