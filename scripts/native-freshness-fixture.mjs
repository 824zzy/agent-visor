#!/usr/bin/env node

// Fixture-only source-to-native bridge for the pill-freshness acceptance test.
// It deliberately uses the built production server modules: a real Codex
// rollout parser, SQLite catalog, SessionRepository, menuPresentation, and
// native-helper serializer. The process/terminal identities are synthetic so
// no live session or application is inspected or changed.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.argv[2];
if (!root || !path.isAbsolute(root)) {
  throw new Error("Usage: native-freshness-fixture.mjs /absolute/fixture-root");
}

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverDist = path.join(repositoryRoot, "packages", "server", "dist");
const [{ LiveProviderEnvironment }, { CodexProvider }, { SessionRepository }, { menuPresentation }, { serializeNativeHelperRequest }] = await Promise.all([
  import(pathToFileURL(path.join(serverDist, "providers", "environment.js")).href),
  import(pathToFileURL(path.join(serverDist, "providers", "codex.js")).href),
  import(pathToFileURL(path.join(serverDist, "sessions.js")).href),
  import(pathToFileURL(path.join(serverDist, "menu.js")).href),
  import(pathToFileURL(path.join(serverDist, "native-helper.js")).href),
]);

const threadID = "11111111-1111-4111-8111-111111111111";
const cwd = path.join(root, "project");
const codexHome = path.join(root, ".codex");
const database = path.join(codexHome, "sqlite", "state_5.sqlite");
const rollout = path.join(codexHome, "sessions", `${threadID}.jsonl`);
const index = path.join(codexHome, "session_index.jsonl");
const now = new Date();
const processStartToken = "fixture-process-start";
const codexPID = 42;
const ghosttyPID = 43;
let activeTurnID;

mkdirSync(path.dirname(database), { recursive: true });
mkdirSync(path.dirname(rollout), { recursive: true });
mkdirSync(cwd, { recursive: true });
execFileSync("/usr/bin/sqlite3", [database, [
  "create table threads (id text primary key, rollout_path text, cwd text, title text, updated_at integer, archived integer, source text)",
  `insert into threads values ('${threadID}', '${rollout}', '${cwd}', 'fixture freshness', ${now.valueOf() / 1000}, 0, 'cli')`,
].join("; ")]);
writeFileSync(rollout, JSON.stringify({
  type: "session_meta",
  timestamp: now.toISOString(),
  payload: { id: threadID, originator: "codex-tui" },
}) + "\n");
writeFileSync(index, "");

class FixtureEnvironment extends LiveProviderEnvironment {
  constructor() {
    super(root, { now: () => now });
  }

  async processes() {
    return [
      {
        pid: codexPID,
        parentPID: ghosttyPID,
        processStartToken,
        tty: "ttys001",
        command: "/usr/local/bin/codex",
        arguments: "codex",
      },
      {
        pid: ghosttyPID,
        parentPID: 1,
        command: "/Applications/Ghostty.app/Contents/MacOS/ghostty",
        arguments: "Ghostty",
      },
    ];
  }

  async cwd(pid) {
    return pid === codexPID ? cwd : undefined;
  }

  async processStartedAt(pid) {
    return pid === codexPID ? new Date(now.valueOf() - 1_000) : undefined;
  }

  async codexProcessHome(pid) {
    return pid === codexPID ? codexHome : undefined;
  }

  async codexCliObservation(pid, home) {
    return pid === codexPID && home === codexHome ? {
      version: 1,
      sessionId: threadID,
      pid,
      tty: "ttys001",
      cwd,
      home,
      observedAt: now.toISOString(),
      processStartToken,
      ended: false,
      sessionFile: rollout,
    } : undefined;
  }

  // Prevent the fixture from consulting Herdr, cmux, or any running terminal.
  async herdrCodexSurface() { return undefined; }
  async herdrSurface() { return undefined; }
  async cmuxSurface() { return undefined; }
}

const repository = new SessionRepository([new CodexProvider(new FixtureEnvironment())]);
await repository.refresh();

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  let command;
  try {
    command = JSON.parse(line);
    if (!command || typeof command !== "object") throw new Error("command must be an object");
    const correlationId = boundedString(command.correlationId, "correlationId");
    const phase = command.phase;
    const revision = boundedString(command.revision, "revision");
    if (!["working", "ready"].includes(phase)) throw new Error("phase must be working or ready");

    const eventType = phase === "working" ? "task_started" : "task_complete";
    if (phase === "working") activeTurnID = revision;
    const turnID = activeTurnID ?? revision;
    appendFileSync(rollout, JSON.stringify({
      type: "event_msg",
      timestamp: now.toISOString(),
      payload: { type: eventType, turn_id: turnID },
    }) + "\n");
    // The title is fixture-only revision evidence. It is rendered by the same
    // title/index path as a normal Codex conversation, not painted by Swift.
    appendFileSync(index, JSON.stringify({ id: threadID, thread_name: `fixture-${phase}-${revision}` }) + "\n");

    const snapshot = await repository.refresh();
    const presentation = menuPresentation(snapshot, [], now.valueOf());
    const pill = presentation.pills.find((candidate) => candidate.id === threadID);
    if (!pill) {
      throw new Error(`fixture session was not in physical pills: ${JSON.stringify({
        sessions: snapshot.sessions.map(({ id, section, owner, canOpenOwner }) => ({ id, section, owner, canOpenOwner })),
        pillIDs: presentation.pills.map(({ id }) => id),
        navigatorIDs: presentation.navigatorPills.map(({ id }) => id),
      })}`);
    }
    const serialized = serializeNativeHelperRequest("present_pills", {
      pills: presentation.pills,
      navigatorPills: presentation.navigatorPills,
      usageGlances: presentation.usageGlances,
    }, correlationId);
    process.stdout.write(JSON.stringify({
      ok: true,
      correlationId,
      sessionId: pill.id,
      phase,
      revision,
      pillPhase: pill.phase,
      pillTitle: pill.title,
      payload: serialized.frame.subarray(4).toString("base64"),
    }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({
      ok: false,
      correlationId: command && typeof command === "object" && typeof command.correlationId === "string"
        ? command.correlationId : "unknown",
      error: error instanceof Error ? error.message : String(error),
    }) + "\n");
  }
}

function boundedString(value, name) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || /[\u0000\r\n]/.test(value)) {
    throw new Error(`${name} must be a bounded non-empty string`);
  }
  return value;
}
