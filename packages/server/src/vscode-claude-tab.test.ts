import path from "node:path";
import { describe, expect, it } from "vitest";
import { processInstanceToken } from "./providers/shared.js";
import {
  vscodeClaudeTabURL,
  vscodeConversationGone,
  vscodeWindowUnknown,
  type VSCodeClaudeTabEnvironment,
  type VSCodeClaudeTabTarget,
} from "./vscode-claude-tab.js";

const sessionId = "23724195-fd20-4372-a1aa-504a81c3ea29";
const appStart = new Date(2026, 10, 25, 11, 37, 30);
const workerStart = new Date(2026, 10, 25, 21, 33, 43);
const root = "/logs";

function fixture() {
  const processes = new Map<number, { parentPID: number; startedAt: Date }>([
    [27473, { parentPID: 1, startedAt: appStart }],
    [22165, { parentPID: 27473, startedAt: new Date(2026, 10, 25, 13, 33, 38) }],
    [23535, { parentPID: 22165, startedAt: workerStart }],
  ]);
  const directories = new Map<string, string[]>([
    [root, ["20261120T190405", "20261125T113731", "20261126T003928"]],
    // An older app run whose window 3 used the same extension host PID.
    [path.join(root, "20261120T190405"), ["main.log", "window3"]],
    [path.join(root, "20261125T113731"), ["main.log", "window1", "window2", "window3"]],
    // A later `code` CLI run writes only cli.log.
    [path.join(root, "20261126T003928"), ["cli.log"]],
  ]);
  const started = (at: string, pid: number) => `${at} [info] Started local extension host with pid ${pid}.`;
  const files = new Map<string, string>([
    [path.join(root, "20261120T190405", "window3", "renderer.log"), started("2026-11-20 19:04:09.000", 22165)],
    [path.join(root, "20261125T113731", "window1", "renderer.log"), started("2026-11-25 11:37:35.628", 28274)],
    [path.join(root, "20261125T113731", "window2", "renderer.log"), [
      started("2026-11-25 13:31:30.973", 8609),
      "2026-11-25 13:31:31.000 [info] Extension host with pid 8609 exited with code: 0, signal: unknown.",
      started("2026-11-25 13:33:38.805", 22165),
    ].join("\n")],
    [path.join(root, "20261125T113731", "window3", "renderer.log"), started("2026-11-25 15:32:56.701", 25287)],
  ]);
  const opened: string[] = [];
  const environment: VSCodeClaudeTabEnvironment = {
    processInfo: async pid => processes.get(pid),
    logsRoot: () => root,
    directory: async directory => directories.get(directory) ?? [],
    read: async file => files.get(file),
    open: async (_bundle, url) => { opened.push(url); },
  };
  const target: VSCodeClaudeTabTarget = { pid: 27473, bundleIdentifier: "com.microsoft.VSCode", workerPID: 23535,
    processStartToken: processInstanceToken(23535, workerStart)! };
  return { processes, directories, files, environment, target, opened };
}

describe("VS Code Claude tab link", () => {
  it("targets the window whose renderer started this worker's extension host", async () => {
    const { environment, target } = fixture();
    await expect(vscodeClaudeTabURL(target, sessionId, environment)).resolves
      .toBe(`vscode://anthropic.claude-code/open?session=${sessionId}&windowId=2`);
  });

  it("uses the latest start when a reused extension host PID appears in two windows", async () => {
    const { environment, target, files } = fixture();
    files.set(path.join(root, "20261125T113731", "window3", "renderer.log"),
      "2026-11-25 12:00:00.000 [info] Started local extension host with pid 22165.");
    await expect(vscodeClaudeTabURL(target, sessionId, environment)).resolves.toMatch(/&windowId=2$/);
    files.set(path.join(root, "20261125T113731", "window3", "renderer.log"),
      "2026-11-25 14:00:00.000 [info] Started local extension host with pid 22165.");
    await expect(vscodeClaudeTabURL(target, sessionId, environment)).resolves.toMatch(/&windowId=3$/);
  });

  it("uses the Insiders scheme for VS Code Insiders", async () => {
    const { environment, target } = fixture();
    await expect(vscodeClaudeTabURL({ ...target, bundleIdentifier: "com.microsoft.VSCodeInsiders" }, sessionId,
      environment)).resolves.toMatch(/^vscode-insiders:\/\/anthropic\.claude-code\/open\?/);
  });

  it("refuses a window id that VS Code's unanchored router could confuse with another", async () => {
    const { environment, target, directories } = fixture();
    directories.get(path.join(root, "20261125T113731"))!.push("window21");
    await expect(vscodeClaudeTabURL(target, sessionId, environment)).rejects.toThrow(vscodeWindowUnknown);
  });

  it("refuses when no window of this VS Code run started the extension host", async () => {
    const { environment, target, files } = fixture();
    files.delete(path.join(root, "20261125T113731", "window2", "renderer.log"));
    // The older run's window 3 used the same PID, but belongs to a different app process.
    await expect(vscodeClaudeTabURL(target, sessionId, environment)).rejects.toThrow(vscodeWindowUnknown);
  });

  it("refuses a restarted worker or one that no longer belongs to this VS Code", async () => {
    const restarted = fixture();
    restarted.processes.set(23535, { parentPID: 22165, startedAt: new Date(2026, 10, 26, 9, 0, 0) });
    await expect(vscodeClaudeTabURL(restarted.target, sessionId, restarted.environment))
      .rejects.toThrow(vscodeConversationGone);
    const moved = fixture();
    moved.processes.set(22165, { parentPID: 999, startedAt: appStart });
    await expect(vscodeClaudeTabURL(moved.target, sessionId, moved.environment))
      .rejects.toThrow(vscodeConversationGone);
  });

  it("refuses a session id that is not a full conversation UUID", async () => {
    const { environment, target } = fixture();
    await expect(vscodeClaudeTabURL(target, "23724195&prompt=hi", environment)).rejects.toThrow(vscodeWindowUnknown);
  });
});
