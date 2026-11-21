import { describe, expect, it } from "vitest";
import { readCodexDesktopRollouts, type CodexDesktopIO } from "./codex-desktop.js";
import type { ProcessRecord } from "./environment.js";
import { processInstanceToken } from "./shared.js";

const desktop = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
const backend = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const home = "/fixture/.codex";
const rollout = `${home}/sessions/2026/10/27/rollout-2026-10-27T18-18-19-01a18016-2d8e-7040-8f7d-7b2439671b7c.jsonl`;
const processes: ProcessRecord[] = [
  { pid: 100, parentPID: 1, command: desktop, arguments: desktop,
    processStartToken: processInstanceToken(100, "Tue Oct 27 18:10:48 2026") },
  { pid: 101, parentPID: 100, command: backend, arguments: `${backend} -c redacted app-server` },
];
const metadata = (pid: number, parent: number, command: string, start = "Tue Oct 27 18:10:48 2026") =>
  `${pid} ${parent} 501 ?? ${start} ${command}\n`;
const processTable = metadata(100, 1, desktop) + metadata(101, 100, backend);
const files = (access = "u", file = rollout) => `p101\0\nf89\0a${access}\0tREG\0n${file}\0\n`;

function fixture() {
  const calls: string[] = [];
  const io: CodexDesktopIO = {
    uid: 501,
    realpath: async value => String(value),
    run: async executable => {
      calls.push(executable);
      return { status: "success", exitCode: 0, stderr: "",
        stdout: executable === "/bin/ps" ? processTable : files() };
    },
  };
  return { io, calls };
}

describe("Codex Desktop runtime observation", () => {
  it("observes the exact writable transcript of the bound Desktop backend without navigation", async () => {
    const { io, calls } = fixture();
    expect(await readCodexDesktopRollouts(100, home, processes, io)).toEqual([rollout]);
    expect(calls).toEqual(["/bin/ps", "/usr/sbin/lsof", "/bin/ps"]);
  });

  it.each(["read-only", "foreign-home", "foreign-writer", "deleted", "malformed", "failed", "symlink", "pid-reused", "wrong-uid", "tty"])(
    "does not grant Desktop presence from %s evidence", async change => {
      const { io } = fixture();
      let reads = 0;
      const run = io.run;
      io.run = async (...args) => {
        const result = await run(...args);
        if (args[0] === "/bin/ps") {
          reads++;
          if (change === "pid-reused" && reads === 2) result.stdout = processTable.replace("18:10:48", "18:20:48");
          if (change === "wrong-uid") result.stdout = processTable.replaceAll("501", "502");
          if (change === "tty") result.stdout = processTable.replaceAll("??", "ttys001");
        } else {
          if (change === "read-only") result.stdout = files("r");
          if (change === "foreign-home") result.stdout = files("u", rollout.replace("/fixture", "/other"));
          if (change === "foreign-writer") result.stdout = files().replace("p101", "p102");
          if (change === "deleted") result.stdout = files("u", rollout + " (deleted)");
          if (change === "malformed") result.stdout = files().slice(0, -2);
          if (change === "failed") return { status: "timed_out", stdout: files(), stderr: "" };
        }
        return result;
      };
      if (change === "symlink") io.realpath = async value => String(value) === rollout ? rollout.replace("/fixture", "/other") : String(value);
      expect(await readCodexDesktopRollouts(100, home, processes, io)).toEqual([]);
    },
  );

  describe("when ChatGPT runs the Codex backend under its bundled framework helper", () => {
    const helper = "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Versions/158.0.8127.37/"
      + "Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)";
    const nested = (helperCommand = helper, helperTTY?: string): ProcessRecord[] => [
      processes[0]!,
      { pid: 102, parentPID: 100, command: helperCommand, arguments: helperCommand, ...(helperTTY ? { tty: helperTTY } : {}) },
      { ...processes[1]!, parentPID: 102 },
    ];
    const nestedIO = (helperCommand = helper, helperTTY = "??") => {
      const calls: string[] = [];
      const io: CodexDesktopIO = {
        uid: 501,
        realpath: async value => String(value),
        run: async executable => {
          calls.push(executable);
          return { status: "success", exitCode: 0, stderr: "", stdout: executable === "/bin/ps"
            ? metadata(100, 1, desktop) + `102 100 501 ${helperTTY} Tue Oct 27 18:10:48 2026 ${helperCommand}\n`
              + metadata(101, 102, backend)
            : files() };
        },
      };
      return { io, calls };
    };

    it("observes the backend's writable transcript", async () => {
      const { io, calls } = nestedIO();
      expect(await readCodexDesktopRollouts(100, home, nested(), io)).toEqual([rollout]);
      expect(calls).toEqual(["/bin/ps", "/usr/sbin/lsof", "/bin/ps"]);
    });

    it("ignores the app's other framework helpers that own no backend", async () => {
      const renderer = helper.replaceAll("Codex (Aperitif)", "Codex (Aperitif Renderer)");
      const others = Array.from({ length: 12 }, (_, index) =>
        ({ pid: 200 + index, parentPID: 100, command: renderer, arguments: renderer }));
      const { io, calls } = nestedIO();
      expect(await readCodexDesktopRollouts(100, home, [...nested(), ...others], io)).toEqual([rollout]);
      expect(calls).toEqual(["/bin/ps", "/usr/sbin/lsof", "/bin/ps"]);
    });

    it("does not trust a helper outside the bound app bundle", async () => {
      const outside = "/tmp/Codex Framework.framework/Versions/1/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)";
      const { io, calls } = nestedIO(outside);
      expect(await readCodexDesktopRollouts(100, home, nested(outside), io)).toEqual([]);
      expect(calls).toEqual([]);
    });

    it("does not trust a helper attached to a terminal", async () => {
      const { io, calls } = nestedIO(helper, "ttys001");
      expect(await readCodexDesktopRollouts(100, home, nested(helper, "ttys001"), io)).toEqual([]);
      expect(calls).toEqual([]);
    });

    it("does not grant presence when the helper's live parent no longer matches", async () => {
      const { io } = nestedIO();
      const run = io.run;
      io.run = async (...args) => {
        const result = await run(...args);
        if (args[0] === "/bin/ps") result.stdout = result.stdout.replace("102 100 501", "102 1 501");
        return result;
      };
      expect(await readCodexDesktopRollouts(100, home, nested(), io)).toEqual([]);
    });

    it("does not treat a backend under an arbitrary Desktop child as owned", async () => {
      const { io, calls } = nestedIO("/bin/zsh");
      expect(await readCodexDesktopRollouts(100, home, nested("/bin/zsh"), io)).toEqual([]);
      expect(calls).toEqual([]);
    });
  });

  it("does not inspect terminal clients, shared servers or unrelated children as Desktop backends", async () => {
    const { io, calls } = fixture();
    expect(await readCodexDesktopRollouts(100, home, [processes[0]!,
      { ...processes[1]!, parentPID: 1 },
      { ...processes[1]!, pid: 102, tty: "ttys001" },
      { ...processes[1]!, pid: 103, command: "/bin/zsh" }], io)).toEqual([]);
    expect(calls).toEqual([]);
  });
});
