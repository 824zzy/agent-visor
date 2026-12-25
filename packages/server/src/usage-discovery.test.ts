import { constants } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCodexUsage } from "./usage.js";

// Keep discovery independent of the developer's actual installs and account.
const { installed, launch } = vi.hoisted(() => ({
  installed: new Set<string>(),
  launch: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  access: async (file: string, mode: number) => {
    if (mode !== constants.X_OK || !installed.has(file)) throw new Error("unavailable");
  },
  stat: async (file: string) => ({ isFile: () => installed.has(file) && file !== "/directory" }),
}));
vi.mock("node:child_process", async (original) => {
  const { spawn } = await original<typeof import("node:child_process")>();
  return { spawn: (file: string, args: string[]) => {
    launch(file, args);
    return spawn(process.execPath, ["-e", `
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const {id, method} = JSON.parse(line);
        if (method === "initialize") console.log(JSON.stringify({id, result: {}}));
        if (method === "account/rateLimits/read") console.log(JSON.stringify({id, result: {
          rateLimits: {primary: {usedPercent: 91, windowDurationMins: 10080}}
        }}));
      });
    `]);
  }};
});

const chatGPT = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const codex = "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

afterEach(() => {
  installed.clear();
  launch.mockClear();
  vi.unstubAllEnvs();
});

describe("Codex usage executable discovery", () => {
  it.each([chatGPT, codex, "/Applications/Codex.app/Contents/Resources/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex"])("reads a weekly-only window from %s", async file => {
    vi.stubEnv("CODEX_BINARY", undefined);
    installed.add(file);
    await expect(readCodexUsage()).resolves.toMatchObject({ label: "7d 9%", width: 64 });
    expect(launch).toHaveBeenCalledWith(file, ["app-server", "--listen", "stdio://"]);
  });

  it("keeps overrides and standalone installs ahead of app bundles", async () => {
    vi.stubEnv("CODEX_BINARY", "/custom/codex");
    for (const file of [chatGPT, codex, "/opt/homebrew/bin/codex", "/custom/codex"]) installed.add(file);
    await readCodexUsage();
    installed.delete("/custom/codex");
    await readCodexUsage();
    installed.delete("/opt/homebrew/bin/codex");
    await readCodexUsage();
    expect(launch.mock.calls.map(([file]) => file)).toEqual(["/custom/codex", "/opt/homebrew/bin/codex", chatGPT]);
  });

  it("skips searchable directories and hides the pill when no CLI is executable", async () => {
    vi.stubEnv("CODEX_BINARY", "/directory");
    installed.add("/directory");
    await expect(readCodexUsage()).resolves.toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });
});
