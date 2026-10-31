import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

// Fixture-only framed Unix-socket regression. The helper runs with its
// status-item and Ghostty probe replaced by owned test seams; no user app,
// terminal, accessibility prompt, or running session is touched.
const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-helper-queue-"));
const socketPath = path.join(root, "helper.sock");
const dataRoot = path.join(root, "data");
const helperRoot = path.resolve("build/native-helper-queue-tests", String(process.pid));
const build = spawnSync(
  "swift",
  ["build", "--package-path", "AgentVisorCore", "--product", "AgentVisorNativeHelper"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 4 * 1_024 * 1_024 },
);
if (build.status !== 0) throw new Error(`native helper fixture build failed:\n${build.stderr}`);
const binPath = spawnSync(
  "swift",
  ["build", "--package-path", "AgentVisorCore", "--show-bin-path"],
  { encoding: "utf8", timeout: 10_000, maxBuffer: 1_024 * 1_024 },
).stdout.trim();
if (!binPath) throw new Error("native helper build path was empty");
const helperApp = path.join(helperRoot, "Helper Host.app");
const helperExecutable = path.join(helperApp, "Contents/MacOS/AgentVisorNativeHelper");
await mkdir(path.dirname(helperExecutable), { recursive: true });
await copyFile(path.join(binPath, "AgentVisorNativeHelper"), helperExecutable);
await writePlist(helperApp);
const signed = spawnSync("codesign", ["--force", "--sign", "-", helperApp], {
  encoding: "utf8", timeout: 10_000, maxBuffer: 1_024 * 1_024,
});
if (signed.status !== 0) throw new Error(signed.stderr || "helper codesign failed");

const helper = spawn(helperExecutable, ["--socket", socketPath], {
  env: {
    ...process.env,
    AGENT_VISOR_DATA_DIR: dataRoot,
    AGENT_VISOR_TEST_HELPER_FIXTURE: "1",
    AGENT_VISOR_TEST_GHOSTTY_VIEWS_DELAY_MS: "600",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
helper.stderr.on("data", data => { stderr = (stderr + data.toString()).slice(-65_536); });
let socket;

try {
  await waitForSocket(socketPath, stderr);
  socket = net.createConnection(socketPath);
  const responses = new Map();
  const responseOrder = [];
  let buffer = Buffer.alloc(0);
  socket.on("data", data => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32BE(0);
      if (size > 1_024 * 1_024) {
        socket.destroy(new Error("fixture response exceeds its bounded frame size"));
        return;
      }
      if (buffer.length < size + 4) return;
      const value = JSON.parse(buffer.subarray(4, size + 4).toString("utf8"));
      responses.set(value.id, value);
      responseOrder.push(value.id);
      buffer = buffer.subarray(size + 4);
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(frame({
    version: 1,
    id: "slow-ghostty-probe",
    method: "ghostty_terminal_views",
    params: { conversationTitles: [] },
  }));
  socket.write(frame({
    version: 1,
    id: "ordered-control",
    method: "screen_topology",
  }));
  socket.write(frame({
    version: 1,
    id: "fresh-pills",
    method: "present_pills",
    params: { pills: [] },
  }));

  const started = performance.now();
  await waitForResponse(responses, "fresh-pills", 250);
  const elapsed = performance.now() - started;
  const pillResponse = responses.get("fresh-pills");
  if (pillResponse?.ok !== true || pillResponse.result?.type !== "accepted") {
    throw new Error(`pill presentation failed: ${JSON.stringify(pillResponse)}`);
  }
  if (elapsed >= 250) throw new Error(`pill presentation waited ${elapsed.toFixed(1)}ms`);
  if (responses.has("slow-ghostty-probe") || responses.has("ordered-control")) {
    throw new Error(`control lane was not held behind the delayed probe: ${responseOrder.join(", ")}`);
  }
  await waitForResponse(responses, "slow-ghostty-probe", 1_000);
  await waitForResponse(responses, "ordered-control", 1_000);
  const probeIndex = responseOrder.indexOf("slow-ghostty-probe");
  const controlIndex = responseOrder.indexOf("ordered-control");
  if (probeIndex < 0 || controlIndex < 0 || probeIndex >= controlIndex) {
    throw new Error(`non-presentation controls reordered: ${responseOrder.join(", ")}`);
  }
  socket.write(frame({ version: 1, id: "invalid-fixture", method: "unsupported_fixture_method" }));
  await waitForResponse(responses, "invalid-fixture", 250);
  if (responses.get("invalid-fixture")?.ok !== false) {
    throw new Error("invalid request was not rejected with its original request ID");
  }
  socket.write(frame({ version: 1, id: "after-invalid", method: "present_pills", params: { pills: [] } }));
  await waitForResponse(responses, "after-invalid", 250);
  if (responses.get("after-invalid")?.ok !== true) {
    throw new Error("an invalid request prevented later valid presentation");
  }
  console.log(`Native helper presentation queue PASS: accepted in ${elapsed.toFixed(1)}ms while Ghostty probe was delayed; control FIFO preserved.`);
  socket.end();
} finally {
  socket?.destroy();
  await stopOwnedHelper(helper);
  await rm(root, { recursive: true, force: true });
  await rm(helperRoot, { recursive: true, force: true });
  if (helper.exitCode) process.stderr.write(stderr);
}

async function stopOwnedHelper(child) {
  const running = () => child.exitCode === null && child.signalCode === null;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!running()) return;
    child.kill(signal);
    const deadline = performance.now() + 1_000;
    while (running() && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  if (running()) throw new Error("owned helper did not stop within its cleanup deadline");
}

async function writePlist(app) {
  const info = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>AgentVisorNativeHelper</string>
<key>CFBundleIdentifier</key><string>com.824zzy.AgentVisor.HelperQueueTests</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`;
  await writeFile(path.join(app, "Contents/Info.plist"), info);
}

async function waitForSocket(socket, stderr) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await stat(socket);
      return;
    } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  throw new Error(`native helper did not create its socket: ${stderr}`);
}

async function waitForResponse(responses, id, timeout) {
  const deadline = performance.now() + timeout;
  while (!responses.has(id)) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${id}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function frame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const result = Buffer.allocUnsafe(4 + payload.length);
  result.writeUInt32BE(payload.length, 0);
  payload.copy(result, 4);
  return result;
}
