#!/usr/bin/env node

// Fixture-only source-to-native bridge for the pill-freshness acceptance test.
// It uses real provider catalogs, lifecycle observation or hook ingestion,
// SessionRepository, menuPresentation, and native-helper serialization. All
// process, database, and terminal identities are synthetic and temporary.

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { WebSocketServer } from "ws";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootArgument = process.argv[2];
if (!rootArgument || !path.isAbsolute(rootArgument)) {
  throw new Error("Usage: native-freshness-fixture.mjs /absolute/fixture-root");
}
const root = realpathSync(rootArgument);
const frontend = process.argv[3] ?? "cli";
if (!new Set(["cli", "codex-hook", "desktop", "claude-direct", "claude-metadata", "claude-gui", "claude-gui-native", "claude-background", "paseo-claude", "paseo-copilot", "paseo-legacy-claude", "paseo-legacy-copilot", "pi", "auggie"]).has(frontend)) {
  throw new Error("unknown fixture source");
}
const isDesktop = frontend === "desktop";
const isClaudeHook = frontend === "claude-direct";
const isClaudeFile = ["claude-metadata", "claude-gui", "claude-gui-native", "claude-background"].includes(frontend);
const isClaude = isClaudeHook || isClaudeFile;
const isClaudeGUI = frontend === "claude-gui" || frontend === "claude-gui-native";
const isClaudeBackground = frontend === "claude-background";
const isPaseo = frontend.startsWith("paseo-");
const isLegacyPaseo = frontend.startsWith("paseo-legacy-");
const isPi = frontend === "pi";
const isAuggie = frontend === "auggie";
const isCodexHook = frontend === "codex-hook";
const isHook = isClaudeHook || isPi || isAuggie || isCodexHook;
const isCodex = isCodexHook || (!isHook && !isPaseo && !isClaudeFile);

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packagedApp = process.env.AV_FRESHNESS_PACKAGED_APP && realpathSync(process.env.AV_FRESHNESS_PACKAGED_APP);
if (packagedApp === "/Applications/Agent Visor.app") throw new Error("The fixture must not launch the installed app");
const serverDist = packagedApp ? path.join(packagedApp, "Contents/Resources/app/packages/server/dist")
  : path.join(repositoryRoot, "packages", "server", "dist");
const [
  { LiveProviderEnvironment },
  { CodexProvider },
  { SessionRepository },
  { menuPresentation },
  { serializeNativeHelperRequest, NativeHelperProcess, FakeNativeHelper },
  { processInstanceToken },
  { ClaudeProvider },
  { startHookSocket },
  { PaseoClient },
  { PaseoProvider },
  { PiProvider },
  { AuggieProvider },
  { NativeSessionControls },
] = await Promise.all([
  import(pathToFileURL(path.join(serverDist, "providers", "environment.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "codex.js")).href),
  import(pathToFileURL(path.join(serverDist, "sessions.js")).href),
  import(pathToFileURL(path.join(serverDist, "menu.js")).href),
  import(pathToFileURL(path.join(serverDist, "native-helper.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "shared.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "claude.js")).href),
  import(pathToFileURL(path.join(serverDist, "hook-socket.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "paseo-client.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "paseo.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "pi.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "auggie.js")).href),
  import(pathToFileURL(path.join(serverDist, "session-controls.js")).href),
]);

const threadID = isPaseo ? "paseo:srv_fixture:agent_one" : isClaude ? "33333333-3333-4333-8333-333333333333" : isDesktop
  ? "22222222-2222-4222-8222-222222222222"
  : "11111111-1111-4111-8111-111111111111";
const cwd = path.join(root, "project");
const auxiliaryCWD = path.join(root, "auxiliary");
const auxiliaryID = "44444444-4444-4444-8444-444444444444";
const auxiliaryTranscript = path.join(root, ".pi/agent/sessions/auxiliary/pi.jsonl");
const codexHome = path.join(root, ".codex");
const database = path.join(codexHome, "sqlite", "state_5.sqlite");
const rollout = path.join(
  codexHome,
  "sessions",
  isDesktop ? `rollout-2026-10-30T13-00-00-${threadID}.jsonl` : `${threadID}.jsonl`,
);
const observer = path.join(codexHome, "agent-visor", "cli", "42.json");
const index = path.join(codexHome, "session_index.jsonl");
let virtualNowMs = Date.now();
const processStartedAt = new Date(virtualNowMs - 1_000);
const codexPID = isDesktop ? 44 : 42;
const ghosttyPID = 43;
const desktopBackendPID = 45;
const desktopCommand = "/Applications/Codex.app/Contents/MacOS/Codex";
const desktopBackendCommand = "/Applications/Codex.app/Contents/Resources/codex";
const processStartToken = processInstanceToken(codexPID, processStartedAt);
const claudeMetadata = path.join(root, ".claude/sessions/42.json");
const claudeTranscript = path.join(root, ".claude/projects", cwd.replaceAll("/", "-").replaceAll(".", "-").replaceAll("_", "-"), `${threadID}.jsonl`);
const claudeJobPath = path.join(root, ".claude/jobs/33333333/state.json");
function writeClaudeMetadata(status) {
  writeFileSync(claudeMetadata + ".next", JSON.stringify({ sessionId: threadID, cwd,
    kind: isClaudeBackground ? "bg" : "interactive", ...(isClaudeBackground ? { jobId: "33333333" } : {}),
    entrypoint: isClaudeGUI ? frontend === "claude-gui-native" ? "claude-desktop" : "claude-desktop-3p" : "cli", ...(isClaudeGUI ? {} : { status }),
    name: "fixture freshness", startedAt: processStartedAt.valueOf() }));
  renameSync(claudeMetadata + ".next", claudeMetadata);
}
let activeTurnID;

mkdirSync(path.dirname(database), { recursive: true });
mkdirSync(path.dirname(rollout), { recursive: true });
if (isCodex && !isDesktop) mkdirSync(path.dirname(observer), { recursive: true });
mkdirSync(cwd, { recursive: true });
if (packagedApp) {
  mkdirSync(auxiliaryCWD);
  if (isAuggie) {
    mkdirSync(path.dirname(auxiliaryTranscript), { recursive: true });
    writeFileSync(auxiliaryTranscript, [
      { type: "session", id: auxiliaryID, cwd: auxiliaryCWD, timestamp: processStartedAt.toISOString() },
      { type: "session_info", id: "name", parentId: "root", name: "auxiliary" },
      { type: "message", id: "message", parentId: "name", role: "user", content: "Fixture" },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
  }
}
if (isCodex) {
execFileSync("/usr/bin/sqlite3", [database, [
  "create table threads (id text primary key, rollout_path text, cwd text, title text, updated_at integer, archived integer, source text)",
  `insert into threads values ('${threadID}', '${rollout}', '${cwd}', 'fixture freshness', ${Math.floor(virtualNowMs / 1000)}, 0, '${isDesktop ? "vscode" : "cli"}')`,
].join("; ")], {
  timeout: 2_000,
  maxBuffer: 256 * 1_024,
});
}

const isoNow = () => new Date(virtualNowMs).toISOString();
const appendEvent = (type, payload) => {
  virtualNowMs += 1;
  appendFileSync(rollout, JSON.stringify({ type, timestamp: isoNow(), payload }) + "\n");
};
// A completed bootstrap turn makes the initial native request a real source
// panel. Later source revisions keep the catalog title/index unchanged.
const piTranscript = path.join(root, ".pi", "agent", "sessions", "fixture", "pi.jsonl");
if (isCodex) {
  appendEvent("session_meta", { id: threadID, originator: isDesktop ? "Codex Desktop" : "codex-tui" });
  if (!isCodexHook) appendEvent("event_msg", { type: "task_complete", turn_id: "bootstrap-turn" });
} else if (isPi) {
  mkdirSync(path.dirname(piTranscript), { recursive: true });
  writeFileSync(piTranscript, [
    { type: "session", id: threadID, cwd, timestamp: processStartedAt.toISOString() },
    { type: "session_info", id: "name", parentId: "root", name: "fixture freshness" },
    { type: "message", id: "message", parentId: "name", role: "user", content: "Fixture" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
} else if (isClaude) {
  const metadataRoot = path.join(root, ".claude", "sessions");
  const transcriptRoot = path.dirname(claudeTranscript);
  mkdirSync(metadataRoot, { recursive: true });
  mkdirSync(transcriptRoot, { recursive: true });
  writeClaudeMetadata("idle");
  writeFileSync(path.join(transcriptRoot, `${threadID}.jsonl`), JSON.stringify({
    type: "assistant", timestamp: isoNow(), message: { stop_reason: "end_turn", content: [] },
  }) + "\n");
  if (isClaudeBackground) {
    mkdirSync(path.dirname(claudeJobPath), { recursive: true });
    writeFileSync(claudeJobPath, JSON.stringify({ sessionId: threadID, cwd, state: "done", updatedAt: isoNow() }));
  }
}
writeFileSync(index, "");
if (isCodex && !isDesktop) {
  writeFileSync(observer, JSON.stringify({
    version: 1,
    sessionId: threadID,
    pid: codexPID,
    tty: "ttys001",
    cwd,
    home: codexHome,
    observedAt: isoNow(),
    processStartToken,
    ended: false,
    sessionFile: rollout,
  }) + "\n", { mode: 0o600 });
}

class FixtureEnvironment extends LiveProviderEnvironment {
  constructor() {
    super(root, { now: () => new Date(isClaudeFile ? Date.now() : virtualNowMs) });
  }

  async processes() {
    const withAuxiliary = rows => packagedApp ? [...rows,
      { pid: 66, parentPID: 67, tty: "ttys002", command: `/usr/local/bin/${isAuggie ? "pi" : "auggie"}`,
        arguments: isAuggie ? "pi" : "auggie" },
      { pid: 67, parentPID: 1, command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "Ghostty" },
    ] : rows;
    if (isClaudeGUI) return withAuxiliary([
      { pid: codexPID, parentPID: ghosttyPID, processStartToken,
        command: path.join(root, `Library/Application Support/${frontend === "claude-gui-native" ? "Claude" : "Claude-3p"}/claude-code/claude`), arguments: "claude" },
      { pid: ghosttyPID, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
    ]);
    if (isDesktop) {
      return withAuxiliary([
        { pid: codexPID, parentPID: 1, processStartToken,
          command: desktopCommand, arguments: desktopCommand },
        { pid: desktopBackendPID, parentPID: codexPID,
          command: desktopBackendCommand, arguments: `${desktopBackendCommand} app-server` },
      ]);
    }
    return withAuxiliary([
      { pid: codexPID, parentPID: ghosttyPID, processStartToken, tty: "ttys001",
        command: `/usr/local/bin/${isClaude ? "claude" : isPi ? "pi" : isAuggie ? "auggie" : "codex"}`,
        arguments: isClaude ? "claude" : isPi ? "pi" : isAuggie ? "auggie" : "codex" },
      { pid: ghosttyPID, parentPID: 1,
        command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "Ghostty" },
    ]);
  }

  async cwd(pid) { return pid === 66 ? auxiliaryCWD : pid === codexPID || pid === desktopBackendPID ? cwd : undefined; }
  async processStartedAt(pid) { return [codexPID, ghosttyPID, 66, 67].includes(pid) ? processStartedAt : undefined; }
  async codexProcessHome(pid) { return pid === codexPID ? codexHome : undefined; }
  async codexDesktopCommand(pid) { return isDesktop && pid === codexPID ? desktopCommand : undefined; }
  async codexDesktopRollouts(pid) { return isDesktop && pid === codexPID ? [rollout] : []; }
  async claudeExecutable() { return isClaudeBackground ? "/usr/local/bin/claude" : undefined; }
  async claudeAgentInventory() { return { kind: "success", root: path.join(root, ".claude"),
    rows: isClaudeBackground ? [{ id: "33333333", kind: "background", sessionId: threadID,
      cwd, name: "fixture freshness", state: "done", startedAt: processStartedAt.valueOf() }] : [],
    authoritative: true, freshness: "fresh", startedAt: processStartedAt.valueOf(), completedAt: processStartedAt.valueOf() }; }
  ghosttyTerminalViews = async () => isClaudeBackground ? [{ applicationPID: ghosttyPID,
    processStartToken: processInstanceToken(ghosttyPID, processStartedAt), terminalId: "fixture", title: "fixture freshness", cwd,
    viewMode: "conversation" }] : [];

  // Prevent the fixture from consulting Herdr, cmux, or any running terminal.
  async herdrCodexSurface() { return undefined; }
  async herdrSurface() { return undefined; }
  async cmuxSurface() { return undefined; }
}

const environment = new FixtureEnvironment();
let paseoServer;
let paseoPeer;
let paseoSequence = 0;
let paseoAgent;
if (isPaseo) {
  const directory = path.join(root, ".paseo");
  mkdirSync(directory, { mode: 0o700 });
  paseoServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => paseoServer.once("listening", resolve));
  const address = paseoServer.address();
  writeFileSync(path.join(directory, "paseo.pid"), JSON.stringify({
    serverId: "srv_fixture", listen: `127.0.0.1:${address.port}`, pid: process.pid,
  }));
  writeFileSync(path.join(directory, "local-credential"), "fixture-local-token", { mode: 0o600 });
  writeFileSync(path.join(directory, "config.json"), JSON.stringify({
    agents: { providers: { "claude-copilot": { extends: "claude" } } },
  }));
  paseoAgent = { id: "agent_one", provider: frontend.endsWith("copilot") ? "claude-copilot" : "claude",
    cwd, title: "fixture freshness", status: "running", updatedAt: isoNow(),
    pendingPermissions: [], requiresAttention: false, archivedAt: null };
  paseoServer.on("connection", socket => {
    paseoPeer = socket;
    socket.on("message", data => {
      const frame = JSON.parse(data.toString());
      const message = frame.message ?? frame;
      if (message.type === "hello") socket.send(JSON.stringify({ type: "session", message: {
        type: "status", payload: { status: "server_info", serverId: "srv_fixture",
          features: { ownedSubscriptions: !isLegacyPaseo, directorySync: !isLegacyPaseo } },
      } }));
      if (message.type === "fetch_agents_request") socket.send(JSON.stringify({ type: "session", message: {
        type: "fetch_agents_response", payload: { requestId: message.requestId,
          ...(!isLegacyPaseo ? { subscriptionId: "fixture:agents",
            sync: { generation: "fixture:generation", headSeq: paseoSequence, mode: "snapshot", removals: [] } } : {}),
          entries: [{ agent: paseoAgent }], pageInfo: { hasMore: false, nextCursor: null },
        },
      } }));
    });
  });
}
function updatePaseo(phase) {
  virtualNowMs += 1;
  paseoAgent = { ...paseoAgent, status: phase === "ready" ? "idle" : "running", updatedAt: isoNow(),
    requiresAttention: phase === "ready", attentionReason: phase === "ready" ? "finished" : null,
    attentionTimestamp: phase === "ready" ? isoNow() : null };
  paseoPeer.send(JSON.stringify({ type: "session", message: { type: "agent_update", payload: {
    ...(!isLegacyPaseo ? { subscriptionId: "fixture:agents", generation: "fixture:generation", seq: ++paseoSequence } : {}),
    kind: "upsert", agent: paseoAgent,
  } } }));
}
const provider = isPaseo ? new PaseoProvider(new PaseoClient(root))
  : isClaude ? new ClaudeProvider(environment) : isPi ? new PiProvider(environment)
  : isAuggie ? new AuggieProvider(environment) : new CodexProvider(environment);
let releaseReconciliation;
const stalledReconciliation = new Promise(resolve => { releaseReconciliation = () => resolve([]); });
let stallDiscovery = false;
const repository = new SessionRepository([provider, ...(packagedApp
  ? [isAuggie ? new PiProvider(environment) : new AuggieProvider(environment)] : []), { id: "zed",
  discover: async () => stallDiscovery ? stalledReconciliation : [] }], { now: () => environment.now() });
// Run the real control reconciliation with fixture app controls. Physical
// presentation uses the packaged client/helper; navigation never reaches a user app.
const fixtureControls = new NativeSessionControls(new FakeNativeHelper(), path.join(root, "chat-images"));
repository.setControls(fixtureControls);
let helper;
const deliveries = new Map();
if (packagedApp) {
  process.env.AGENT_VISOR_TEST_HELPER_FIXTURE = "1";
  process.env.AGENT_VISOR_TEST_GHOSTTY_VIEWS_DELAY_MS = "600";
  process.env.AGENT_VISOR_DATA_DIR = root;
  helper = await NativeHelperProcess.start(path.join(packagedApp,
    "Contents/Helpers/Agent Visor Native Helper.app/Contents/MacOS/AgentVisorNativeHelper"), () => {});
}
const hookRoot = isHook || packagedApp ? mkdtempSync("/tmp/av-fresh-hook-") : undefined;
const hookPath = hookRoot && path.join(hookRoot, "hook.sock");
const hookServer = hookPath ? await startHookSocket({ socketPath: hookPath, repository }) : undefined;
async function sendHook(event, status, auxiliary = false) {
  virtualNowMs = Date.now();
  await new Promise((resolve, reject) => {
    const socket = net.createConnection(hookPath);
    socket.setTimeout(1_000, () => socket.destroy(new Error("fixture hook timeout")));
    socket.once("error", reject);
    socket.once("connect", () => socket.end(JSON.stringify({
      agent: auxiliary ? isAuggie ? "pi" : "auggie" : isPi ? "pi" : isAuggie ? "auggie" : isCodexHook ? "codex" : "claude",
      session_id: auxiliary ? auxiliaryID : threadID,
      cwd: auxiliary ? auxiliaryCWD : cwd, pid: auxiliary ? 66 : codexPID,
      tty: auxiliary ? "/dev/ttys002" : "/dev/ttys001", event, status,
      ...(auxiliary ? isAuggie ? { session_file: auxiliaryTranscript } : {}
        : isPi ? { session_file: piTranscript } : isCodexHook ? { session_file: rollout } : {}),
    })));
    socket.once("close", resolve);
  });
}
const pending = [];
let emissionIndex = 0;
let ready = false;
let stopped = false;

function present(snapshot, correlationId = null, commandPhase = null) {
  if (emissionIndex > 0xffff) throw new Error("fixture emission index overflow");
  const presentation = menuPresentation(snapshot, [], Date.now());
  const pill = presentation.pills.find((candidate) => candidate.id === threadID);
  const session = snapshot.sessions.find((candidate) => candidate.id === threadID);
  if (!pill || !session) {
    throw new Error(`fixture session was not in physical pills: ${JSON.stringify({
      sessions: snapshot.sessions.map(({ id, section, owner, canOpenOwner }) => ({ id, section, owner, canOpenOwner })),
      pillIDs: presentation.pills.map(({ id }) => id),
      navigatorIDs: presentation.navigatorPills.map(({ id }) => id),
    })}`);
  }
  const requestID = correlationId ?? `fixture-emission-${emissionIndex + 1}`;
  const serialized = serializeNativeHelperRequest("present_pills", {
    pills: presentation.pills,
    navigatorPills: presentation.navigatorPills,
    usageGlances: presentation.usageGlances,
  }, requestID);
  if (helper) deliveries.set(requestID, helper.presentPills(presentation.pills, presentation.usageGlances,
    undefined, undefined, undefined, presentation.navigatorPills));
  return {
    ok: true,
    kind: "emission",
    emissionIndex: emissionIndex++,
    correlationId,
    requestID,
    sessionId: pill.id,
    phase: pill.phase,
    commandPhase,
    // SessionSnapshot intentionally exposes the bounded state revision rather
    // than transcript file stamps. It is the renderer's exact lifecycle
    // revision and remains stable across title/index metadata.
    revision: String(session.stateRevision ?? 0),
    turnId: session.turnId ?? "",
    pillPhase: pill.phase,
    pillTitle: pill.title,
    payload: serialized.frame.subarray(4).toString("base64"),
  };
}

function primaryEvidence(snapshot) {
  const session = snapshot.sessions.find(candidate => candidate.id === threadID);
  const hook = isHook ? repository.hookRecord(threadID) : undefined;
  return JSON.stringify([session?.section, session?.updatedAt, hook?.receivedAt, hook?.event]);
}

function matchPending(snapshot) {
  const session = snapshot.sessions.find((candidate) => candidate.id === threadID);
  if (!session) return undefined;
  const phase = session.section === "working" ? "working" : session.section === "ready" ? "ready" : undefined;
  if (!phase) return undefined;
  // The public SessionSnapshot intentionally does not expose provider turn
  // IDs. Commands are serialized by the bridge, so FIFO phase matching keeps
  // the opaque source identity inside the provider while preserving every
  // watcher emission.
  // An auxiliary publication cannot acknowledge a primary command merely
  // because its unchanged phase happens to match. Require new evidence for
  // this exact source session through the public repository projection.
  const evidence = primaryEvidence(snapshot);
  const index = pending.findIndex((candidate) => candidate.phase === phase && candidate.previousEvidence !== evidence);
  if (index < 0) return undefined;
  return pending.splice(index, 1)[0];
}

const unsubscribe = repository.subscribe((snapshot) => {
  if (!ready || stopped) return;
  try {
    const matched = matchPending(snapshot);
    const response = present(snapshot, matched?.correlationId ?? null, matched?.commandPhase ?? null);
    if (helper) {
      const delivery = deliveries.get(response.requestID);
      delivery.then(() => process.stdout.write(JSON.stringify(response) + "\n"))
        .catch(error => process.stdout.write(JSON.stringify({ ok: false, kind: "error", error: String(error) }) + "\n"))
        .finally(() => deliveries.delete(response.requestID));
    } else process.stdout.write(JSON.stringify(response) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, kind: "error",
      error: error instanceof Error ? error.message : String(error) }) + "\n");
  }
});

if (isPi || isAuggie || isCodexHook) {
  await sendHook("SessionStart", "idle");
  await sendHook("Stop", "waiting_for_input");
}
if (packagedApp) await sendHook("SessionStart", "idle", true);
await repository.refresh();
if (packagedApp) await sendHook("PreToolUse", "running_tool", true);
if (isPaseo) {
  // Preserve the admitted runtime/route while a genuine completed turn
  // establishes the already-visible Ready baseline. No inventory shortcut.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Paseo bootstrap completion missing")), 1_000);
    const stop = repository.subscribe(snapshot => {
      if (snapshot.sessions.find(session => session.id === threadID)?.section === "ready") {
        clearTimeout(timer); stop(); resolve();
      }
    });
    updatePaseo("ready");
  });
}
const initial = present(repository.current(), null, "initial");
if (helper) {
  await deliveries.get(initial.requestID); deliveries.delete(initial.requestID);
  const windows = JSON.parse(readFileSync(path.join(root, "fixture-windows.json"), "utf8"));
  initial.fixtureWindow = windows.find(window => window.id === threadID);
  if (!initial.fixtureWindow) throw new Error("The owned helper did not report the fixture window");
  stallDiscovery = true;
  void repository.refresh();
  // Exercise the real client/socket while a bounded unrelated native probe
  // is stalled. This request never inspects a real terminal in fixture mode.
  void helper.ghosttyTerminalViews([]).catch(error => process.stderr.write(`fixture probe failed: ${error}\n`));
}
initial.kind = "ready";
ready = true;
process.stdout.write(JSON.stringify(initial) + "\n");
const auxiliaryTimer = helper ? setInterval(() => {
  void sendHook("PostToolUse", "processing", true).catch(error => {
    if (!stopped) process.stderr.write(`fixture auxiliary update failed: ${error}\n`);
  });
}, 125) : undefined;

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  for await (const line of input) {
    if (stopped || !line.trim()) continue;
    let command;
    try {
      command = JSON.parse(line);
      if (!command || typeof command !== "object") throw new Error("command must be an object");
      const correlationId = boundedString(command.correlationId, "correlationId");
      const commandPhase = boundedString(command.phase, "phase");
      const revision = boundedString(command.revision, "revision");
      if (!["working", "progress", "ready"].includes(commandPhase)) {
        throw new Error("phase must be working, progress, or ready");
      }
      if (commandPhase === "working") activeTurnID = `turn-${revision}`;
      const turnID = activeTurnID ?? `turn-${revision}`;
      pending.push({ correlationId, commandPhase,
        previousEvidence: primaryEvidence(repository.current()),
        phase: commandPhase === "ready" ? "ready" : "working",
        turnId: commandPhase === "ready" ? (activeTurnID ?? turnID) : turnID });
      if (isClaudeFile) {
        virtualNowMs = Date.now();
        if (isClaudeGUI) {
          appendFileSync(claudeTranscript, JSON.stringify({ type: commandPhase === "working" ? "user" : "assistant",
            timestamp: isoNow(), message: { stop_reason: commandPhase === "ready" ? "end_turn" : "tool_use" } }) + "\n");
        } else {
          writeClaudeMetadata(commandPhase === "ready" ? "idle" : "busy");
          if (isClaudeBackground && commandPhase === "ready") writeFileSync(claudeJobPath,
            JSON.stringify({ sessionId: threadID, cwd, state: "done", updatedAt: new Date().toISOString() }));
        }
      } else if (isPaseo) {
        updatePaseo(commandPhase);
      } else if (isHook) {
        const event = commandPhase === "working" ? isPi ? "AgentStart" : isAuggie ? "PreToolUse" : "UserPromptSubmit"
          : commandPhase === "progress" ? "PostToolUse" : "Stop";
        await sendHook(event, commandPhase === "ready" ? "waiting_for_input"
          : event === "PreToolUse" ? "running_tool" : "processing");
      } else if (commandPhase === "working") {
        appendEvent("event_msg", { type: "task_started", turn_id: turnID });
      } else if (commandPhase === "progress") {
        if (!activeTurnID) throw new Error("progress requires an active turn");
        appendEvent("event_msg", { type: "agent_reasoning", turn_id: activeTurnID, summary: "fixture progress" });
      } else {
        appendEvent("event_msg", { type: "task_complete", turn_id: activeTurnID ?? turnID });
      }
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, kind: "error",
        correlationId: command && typeof command === "object" && typeof command.correlationId === "string"
          ? command.correlationId : "unknown",
        error: error instanceof Error ? error.message : String(error) }) + "\n");
    }
  }
} finally {
  stopped = true;
  clearInterval(auxiliaryTimer);
  unsubscribe();
  releaseReconciliation();
  await hookServer?.close();
  await repository.close();
  await fixtureControls.close();
  await Promise.allSettled(deliveries.values());
  await helper?.close();
  if (paseoServer) await new Promise(resolve => paseoServer.close(resolve));
  if (hookRoot) rmSync(hookRoot, { recursive: true, force: true });
}

function boundedString(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || /[\u0000\r\n]/.test(value)) {
    throw new Error(`${name} must be a bounded non-empty string`);
  }
  return value;
}
