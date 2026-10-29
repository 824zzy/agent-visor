import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { nativeHelperResponseSchema } from "../packages/protocol/dist/index.js";

const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-helper-"));
const helperRoot = path.resolve("build/native-helper-tests", String(process.pid));
await rm(helperRoot, { recursive: true, force: true });
const socketPath = path.join(root, "helper.sock");
const dataRoot = path.join(root, "data");
const project = path.join(root, "project");
const sessionFile = path.join(root, "pi-1.jsonl");
await mkdir(project, { recursive: true });
await writeFile(sessionFile, "{}\n");
const bin = spawnSync(
  "swift",
  ["build", "--package-path", "AgentVisorCore", "--show-bin-path"],
  { encoding: "utf8" },
).stdout.trim();
const helperApp = path.join(helperRoot, "Helper Host.app");
const helperExecutable = path.join(helperApp, "Contents/MacOS/AgentVisorNativeHelper");
await mkdir(path.dirname(helperExecutable), { recursive: true });
await copyFile(path.join(bin, "AgentVisorNativeHelper"), helperExecutable);
await writeFile(path.join(helperApp, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>AgentVisorNativeHelper</string>
<key>CFBundleIdentifier</key><string>com.824zzy.AgentVisor.HelperTests</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`);
const signed = spawnSync("codesign", ["--force", "--sign", "-", helperApp], { encoding: "utf8" });
if (signed.status !== 0) throw new Error(signed.stderr);
const helper = spawn(helperExecutable, ["--socket", socketPath], {
  env: { ...process.env, AGENT_VISOR_DATA_DIR: dataRoot },
  stdio: ["ignore", "ignore", "pipe"],
});
const helperExited = new Promise((resolve) => helper.once("exit", (code, signal) => resolve({ code, signal })));
let stderr = "";
helper.stderr.on("data", (data) => { stderr += data.toString(); });

try {
  await waitForSocket(socketPath);
  const mode = (await stat(socketPath)).mode & 0o777;
  if (mode !== 0o600) throw new Error(`native helper socket mode is ${mode.toString(8)}`);

  const responses = await exchange(socketPath, [
    { version: 1, id: "screens", method: "screen_topology" },
    { version: 1, id: "access", method: "accessibility_status" },
    { version: 1, id: "notifications", method: "notification_status" },
    {
      version: 1,
      id: "notice",
      method: "reconcile_notifications",
      params: { notifications: [], presentNew: false },
    },
    {
      version: 1,
      id: "pi-restoration",
      method: "reconcile_pi_restoration",
      params: {
        candidates: [{
          sessionId: "pi-1",
          sessionFile,
          cwd: project,
          sessionName: "Restore Pi sessions",
          pid: process.pid,
          tty: "ttys001",
        }],
        liveSessionIds: ["pi-1"],
        removeCandidateSessionIds: [],
        cleanTermination: false,
      },
    },
    {
      version: 1,
      id: "pills",
      method: "present_pills",
      params: {
        pills: [{
          id: "session-1",
          title: "Review migration",
          phase: "ready",
          priority: 1,
          accessibilityLabel: "Review migration, ready",
        }],
      },
    },
    { version: 1, id: "bad", method: "parse_provider" },
  ]);

  if (
    responses[0]?.ok !== true
    || responses[0].result.type !== "screen_topology"
    || responses[0].result.screens.length === 0
  ) {
    throw new Error("screen topology response is missing");
  }
  if (responses[1]?.ok !== true || responses[1].result.type !== "accessibility_status") {
    throw new Error("Accessibility response is missing");
  }
  if (responses[2]?.ok !== true || responses[2].result.type !== "notification_status") {
    throw new Error("notification status is missing");
  }
  if (responses[3]?.ok !== true || responses[3].result.type !== "accepted") {
    throw new Error("notification reconciliation was not accepted");
  }
  if (responses[4]?.ok !== true || responses[4].result.type !== "accepted") {
    throw new Error("Pi restoration reconciliation was not accepted");
  }
  if (responses[5]?.ok !== true || responses[5].result.type !== "accepted") {
    throw new Error(`pill presentation was not accepted: ${JSON.stringify(responses[5])}`);
  }
  if (responses[6]?.ok !== false || responses[6].error.code !== "invalid_request") {
    throw new Error("invalid helper request was accepted");
  }
  const restoration = JSON.parse(await readFile(
    path.join(dataRoot, "pi-reboot-restoration.json"),
    "utf8",
  ));
  if (restoration.state !== "active" || restoration.sessionsByID?.["pi-1"]?.cwd !== project) {
    throw new Error("Pi restoration candidate was not persisted");
  }

  // exchange ends its socket. The desktop-owned daemon also closes this
  // connection on exit, so prove EOF terminates the helper without a kill.
  let exitDeadline;
  try {
    const result = await Promise.race([
      helperExited,
      new Promise((_, reject) => {
        exitDeadline = setTimeout(() => reject(new Error("Helper survived socket EOF")), 5_000);
      }),
    ]);
    if (result.code !== 0 || result.signal !== null) throw new Error("Helper exited uncleanly after EOF");
  } finally { clearTimeout(exitDeadline); }
  console.log("Native helper EOF shutdown PASS.");
  console.log("Native helper wire PASS: secure socket, framing, topology, Accessibility, Pi restoration, menu pills, and validation.");
} finally {
  if (helper.exitCode === null && helper.signalCode === null) {
    helper.kill("SIGTERM");
    await new Promise((resolve) => helper.once("exit", resolve));
  }
  if (helper.exitCode) process.stderr.write(stderr);
}

const { NativeHelperProcess } = await import("../packages/server/dist/native-helper.js");
const { NavigationDiagnostics } = await import("../packages/server/dist/navigation-diagnostics.js");
process.env.AGENT_VISOR_DATA_DIR = dataRoot;
const adapter = await NativeHelperProcess.start(helperExecutable, () => undefined);
try {
  if ((await adapter.screenTopology()).length === 0) {
    throw new Error("production helper adapter received no screens");
  }
  await adapter.notificationStatus();
  await adapter.reconcileNotifications([], false);
  let rejectedWrongOwner = false;
  const navigation = new NavigationDiagnostics(dataRoot);
  await navigation.run("adapter-non-Codex-owner", "standard", async () => {
    // Discovery/menu refreshes can inherit a click context but are not navigation.
    await adapter.screenTopology();
    try {
      await adapter.openCodexThread({
        pid: process.pid, home: "/tmp", threadId: "019f3931-ec11-7f31-8400-1c8624aa9e4d",
      });
    } catch {
      rejectedWrongOwner = true;
    }
  });
  if (!rejectedWrongOwner) throw new Error("Codex thread navigation accepted a non-Codex process");
  await navigation.flush();
  const trace = (await readFile(path.join(dataRoot, "diagnostics/pill-navigation.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  const reply = trace.find(record => record.stage === "helper_response");
  const request = trace.find(record => record.stage === "helper_request");
  if (trace.length !== 3) throw new Error("Click trace includes unrelated helper requests");
  if (!["process_missing", "bundle_mismatch"].includes(reply?.reason) || reply.requestId !== request?.requestId
    || reply.clickId !== request.clickId) throw new Error("Native focus failure trace is missing its request identity or reason");
  let rejectedMissingProject = false;
  try {
    await adapter.openClaudeAttach({
      cwd: path.join(root, "missing-project"), executable: "/usr/bin/true", jobId: "62c740e7",
    });
  } catch (error) {
    rejectedMissingProject = String(error).includes("could not open the Claude background session");
  }
  if (!rejectedMissingProject) throw new Error("Claude attach accepted a missing project directory");
  await adapter.presentPills([{
    id: "adapter-session",
    title: "Adapter session",
    subtitle: "Agent is working",
    source: "Pi",
    project: "agent-visor",
    owner: "Ghostty",
    phase: "working",
    priority: 0,
    accessibilityLabel: "Adapter session, in progress",
  }], [], "controlCommand", "shift", null, undefined, undefined, undefined, false);
} finally {
  await adapter.close();
}
const invalidatedRestoration = JSON.parse(await readFile(
  path.join(dataRoot, "pi-reboot-restoration.json"),
  "utf8",
));
if (invalidatedRestoration.state !== "invalidated") {
  throw new Error("clean helper shutdown did not invalidate Pi restoration");
}
await rm(root, { recursive: true, force: true });
await rm(helperRoot, { recursive: true, force: true });
console.log("Native helper adapter PASS: lifecycle, framed requests, Pi invalidation, menu updates, and cleanup.");

async function waitForSocket(socket) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await stat(socket);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`native helper did not create its socket: ${stderr}`);
}

async function exchange(socketPath, messages) {
  const socket = net.createConnection(socketPath);
  let buffer = Buffer.alloc(0);
  const responses = [];

  socket.on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32BE(0);
      if (buffer.length < size + 4) return;
      const value = JSON.parse(buffer.subarray(4, size + 4).toString("utf8"));
      const message = nativeHelperResponseSchema.parse(value);
      if ("id" in message) responses.push(message);
      buffer = buffer.subarray(size + 4);
    }
  });

  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  for (const message of messages) socket.write(frame(message));

  for (let attempt = 0; responses.length < messages.length && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  socket.end();
  if (responses.length !== messages.length) {
    throw new Error(`expected ${messages.length} responses, received ${responses.length}`);
  }
  const responsesByID = new Map(responses.map((response) => [response.id, response]));
  return messages.map((message) => {
    const response = responsesByID.get(message.id);
    if (!response) throw new Error(`native helper omitted response ${message.id}`);
    return response;
  });
}

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
