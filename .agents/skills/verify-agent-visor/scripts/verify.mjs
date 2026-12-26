#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { layout } from "./layout.mjs";
import { watchStatus } from "./status.mjs";
import { navigate } from "./navigation.mjs";
import { discover } from "./discovery.mjs";
import { providers } from "./providers.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const command = process.argv[2];
const run = (bin, ...args) => execFileSync(bin, args, {
  cwd: root, encoding: "utf8", timeout: 12000, stdio: ["ignore", "pipe", "ignore"],
}).trim();
class Blocked extends Error {}
const requireCheck = (ok, reason) => { if (!ok) throw new Blocked(reason); };

// Attach only to the checkout that owns this skill. Never read process environments.
function instance(feature) {
  const processes = run("/bin/ps", "-axo", "pid=,ppid=,comm=").split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    return match ? [{ pid: match[1], parent: match[2], binary: match[3] }] : [];
  });
  const electron = root + "/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron";
  const server = root + "/packages/server/dist/bin.js";
  const argv = p => run("/bin/ps", "-p", p.pid, "-o", "command=");
  const daemons = processes.filter(p => p.binary === electron && argv(p).endsWith(" " + server));
  const helpers = processes.filter(p => p.binary.endsWith("/AgentVisorNativeHelper"));
  requireCheck(daemons.length === 1 && helpers.length === 1 &&
    helpers[0].binary.startsWith(root + "/build/"), "Need one running development app and helper from this checkout");
  const daemon = daemons[0], helper = helpers[0];
  run("/usr/bin/codesign", "--verify", "--strict", helper.binary);
  const shell = processes.find(p => p.pid === daemon.parent && p.binary === electron);
  requireCheck(shell && argv(shell).includes("packages/desktop/dist/main.js"), "Unexpected Electron owner");
  const port = run("/usr/sbin/lsof", "-nP", "-a", "-p", daemon.pid, "-iTCP", "-sTCP:LISTEN", "-Fn")
    .match(/^n127\.0\.0\.1:(\d+)$/m)?.[1];
  requireCheck(port, "No loopback listener owned by the daemon");
  const started = Date.parse(run("/bin/ps", "-p", daemon.pid, "-o", "lstart="));
  const reader = root + "/packages/server/dist/usage.js";
  requireCheck(statSync(reader).mtimeMs < started + 1000 && statSync(server).mtimeMs < started + 1000,
    "Daemon predates its build or start time is unknown");
  const settings = JSON.parse(readFileSync(resolve(homedir(),
    "Library/Application Support/Agent Visor/settings.json"), "utf8")).settings;
  requireCheck(settings?.pillsEnabled, "Session pills disabled");
  if (feature === "weekly") requireCheck(settings.codexUsageGlanceEnabled, "Codex usage disabled");
  const discovery = createHash("sha256");
  for (const part of ["alfred", "sessions", "providers/codex", "providers/claude", "providers/antigravity"]) {
    const file = root + "/packages/server/dist/" + part + ".js";
    requireCheck(statSync(file).mtimeMs < started + 1000, "Daemon predates the discovery build");
    discovery.update(readFileSync(file));
  }
  return {
    ...(feature === "layout" ? {
      target: settings.pillScreen?.mode === "specific" ? settings.pillScreen.displayId : null,
      policy: settings.fullScreenPolicy ?? "onDemand",
      nativeBuild: createHash("sha256").update(readFileSync(helper.binary)).digest("hex").slice(0, 16),
    } : {}),
    checkout: run("git", "rev-parse", "--short", "HEAD"),
    serverChanges: !!run("git", "status", "--porcelain", "--", "packages/server/src"),
    discoveryBuild: discovery.digest("hex").slice(0, 16),
    usageBuild: createHash("sha256").update(readFileSync(reader)).digest("hex").slice(0, 16),
    electron: shell.pid, daemon: daemon.pid, helper: helper.pid, port: Number(port),
  };
}

// Resolve from the operator's PATH, independently of the app's candidate list.
// Only account/rateLimits/read goes over the initialized stdio connection.
async function weeklyLimit() {
  let cli;
  try { cli = realpathSync(run("/usr/bin/which", "codex")); }
  catch { throw new Blocked("Independent reference unavailable. Put the signed-in Codex CLI on PATH"); }
  const version = run(cli, "--version").match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
  requireCheck(version, "Cannot verify Codex CLI version");
  const child = spawn(cli, ["app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const send = request => child.stdin.write(JSON.stringify(request) + "\n");
  try {
    const result = await new Promise((resolve, reject) => {
      const stop = () => reject(new Blocked("No rate-limit response from Codex"));
      child.once("error", stop);
      child.once("close", stop);
      child.stdin.once("error", stop);
      child.stdout.once("error", stop);
      child.once("spawn", () => send({ id: 1, method: "initialize",
        params: { clientInfo: { name: "agent-visor-verify", version: "1.0.0" } } }));
      lines.on("line", line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg?.id === 1 && msg.result) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        }
        if (msg?.id === 2) resolve(msg.result?.rateLimits);
      });
      const timer = setTimeout(() => { stop(); child.kill("SIGKILL"); }, 10000);
      child.once("close", () => clearTimeout(timer));
    });
    const weekly = [result?.primary, result?.secondary].find(w => w?.windowDurationMins === 7 * 24 * 60);
    const used = weekly?.usedPercent;
    requireCheck(Number.isFinite(used) && used >= 0 && used <= 100,
      "No authoritative seven-day window. Check the CLI account and quota response");
    return { version, used, remaining: 100 - Math.round(used) };
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  }
}

export function verdict(remaining, observation) {
  if (!Number.isInteger(remaining) || remaining < 0 || remaining > 100) return ["INCONCLUSIVE", "Missing weekly reference"];
  if (observation.blocked) return ["INCONCLUSIVE", observation.blocked];
  if (!observation.panelCount) return ["INCONCLUSIVE", "No visible menu panels. Check display and full-screen state"];
  const controls = observation.controls;
  if (controls.length !== 1) return ["FAIL", "Expected exactly one Codex usage pill"];
  const pill = controls[0];
  if (!pill.visible) return ["FAIL", "No visible helper panel matches the Codex control"];
  if (pill.stale) return ["FAIL", "Agent Visor reports stale usage"];
  if (!new RegExp(`^(5h [0-9]+% \\| )?7d ${remaining}%$`).test(pill.label) ||
      pill.weeklyDescription !== `weekly ${remaining} percent remaining`) {
    return ["FAIL", "Weekly title or accessibility description disagrees with the CLI"];
  }
  return ["PASS", "Visible weekly pill matches independent Codex usage"];
}

async function main() {
  const doctor = command === "doctor";
  const args = process.argv.slice(3);
  const feature = doctor ? args.shift() ?? "common" : command;
  const multi = ["passive","navigation","status"].includes(feature);
  let seconds = 60;
  if (!doctor && feature === "status" && args.at(-2) === "--seconds") {
    seconds = Number(args.pop());
    args.pop();
  }
  const scoped = multi && args.length === 2 && args[0] === "--provider" &&
    Object.hasOwn(providers, args[1]);
  if (!(doctor && feature === "common" || feature === "weekly" || feature === "layout" || multi) || (args.length && !scoped) ||
      !Number.isInteger(seconds) || seconds < 10 || seconds > 600) {
    console.error("Usage: verify.mjs [doctor] weekly|layout|passive|navigation|status [--provider codex|claude|antigravity] [--seconds 10..600 for status] or verify.mjs doctor");
    process.exitCode = 2;
    return;
  }
  const report = { command, feature, startedAt: new Date().toISOString(), status: "INCONCLUSIVE" };
  let step = "identify running Agent Visor build";
  try {
    report.instance = instance(feature);
    if (feature === "layout") {
      step = "probe menu layout and test windows";
      const result = layout(report.instance, doctor);
      requireCheck(JSON.stringify(instance(feature)) === JSON.stringify(report.instance), "Build or display preference changed during sample");
      Object.assign(report, result);
    } else if (multi) {
      const drive = feature === "status" ? watchStatus : feature === "navigation" ? navigate : discover;
      step = "read the daemon search socket and native accessibility panels";
      const result = await drive(report.instance, scoped ? [args[1]] : Object.keys(providers), doctor, seconds);
      requireCheck(JSON.stringify(instance(feature)) === JSON.stringify(report.instance), "Build changed during sample");
      Object.assign(report, result);
    } else {
      if (feature === "weekly") {
        step = "read independent Codex CLI usage";
        report.reference = await weeklyLimit();
      }
      step = "inspect native panels";
      report.observation = JSON.parse(run(resolve(import.meta.dirname, "pill.swift"), report.instance.helper));
      const { blocked, panelCount } = report.observation;
      requireCheck(!blocked && panelCount > 0, blocked || "No visible helper panels");
      if (doctor) {
        report.status = "READY";
        report.reason = "Development build and native panels available" + (feature === "weekly" ? " with weekly reference" : "");
      } else {
        [report.status, report.reason] = verdict(report.reference.remaining, report.observation);
      }
    }
  } catch (error) {
    // Never persist arbitrary subprocess errors, account details, or process arguments.
    report.reason = error instanceof Blocked ? error.message : "Unable to " + step;
  }
  report.completedAt = new Date().toISOString();
  const dir = resolve(root, "build/verify-agent-visor");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = report.startedAt.replaceAll(":", "-") + "-" + (doctor ? "doctor-" : "") + feature + ".json";
  writeFileSync(resolve(dir, file), JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(report.status, report.reason, "\nbuild/verify-agent-visor/" + file);
  process.exitCode = { PASS: 0, READY: 0, FAIL: 1, INCONCLUSIVE: 2 }[report.status];
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
