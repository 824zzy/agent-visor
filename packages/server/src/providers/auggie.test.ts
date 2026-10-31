import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { expect, it } from "vitest";
import { AuggieProvider } from "./auggie.js";
import { LiveProviderEnvironment } from "./environment.js";
import { SessionRepository } from "../sessions.js";
import { startHookSocket } from "../hook-socket.js";
import { menuPresentation } from "../menu.js";
import { FakeNativeHelper } from "../native-helper.js";
import { NativeSessionControls } from "../session-controls.js";

it("verifies the released Auggie hook runtime before showing and focusing its terminal pill", async () => {
  const root = await mkdtemp("/tmp/av-auggie-");
  const startedAt = new Date(Date.now() - 1_000);
  let running = true;
  let token = `42:${startedAt.valueOf()}`;
  class Environment extends LiveProviderEnvironment {
    override async processes() { return running ? [
      { pid: 42, parentPID: 43, tty: "ttys001", processStartToken: token, command: "/fixture/auggie", arguments: "auggie" },
      { pid: 43, parentPID: 1, command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "Ghostty" },
    ] : []; }
    override async cwd() { return root; }
    override async processStartedAt() { return startedAt; }
  }
  const source = new SessionRepository([new AuggieProvider(new Environment(root))]);
  const helper = new FakeNativeHelper(); source.setControls(new NativeSessionControls(helper));
  const socketPath = root + "/hook.sock";
  const socket = await startHookSocket({ socketPath, repository: source });
  async function hook(event: string, status: string) {
    await new Promise<void>((resolve, reject) => {
      const peer = net.createConnection(socketPath);
      peer.once("error", reject);
      peer.once("connect", () => peer.end(JSON.stringify({ agent: "auggie", session_id: "auggie-fixture",
        cwd: root, pid: 42, tty: "/dev/ttys001", event, status })));
      peer.once("close", () => resolve());
    });
  }
  try {
    await hook("SessionStart", "idle"); await source.refresh();
    expect(menuPresentation(source.current(), []).pills).toMatchObject([{ id: "auggie-fixture", phase: "ready", owner: "Ghostty" }]);
    await hook("PreToolUse", "running_tool");
    expect(menuPresentation(source.current(), []).pills[0]?.phase).toBe("working");
    await hook("PostToolUse", "processing");
    expect(menuPresentation(source.current(), []).pills[0]?.phase).toBe("working");
    await hook("Stop", "waiting_for_input");
    expect(menuPresentation(source.current(), []).pills[0]?.phase).toBe("ready");
    expect(await source.focusSession("auggie-fixture")).toBeUndefined();
    expect(helper.terminalFocusRequests).toMatchObject([{ application: "Ghostty", pid: 42, tty: "ttys001", cwd: root }]);
    token = "42:replacement-process";
    await source.refresh();
    expect(menuPresentation(source.current(), []).pills).toEqual([]);
    running = false; await source.refresh();
    expect(menuPresentation(source.current(), []).pills).toEqual([]);
  } finally { await socket.close(); await source.close(); await rm(root, { recursive: true, force: true }); }
});
