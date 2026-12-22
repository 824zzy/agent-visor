import { createHash } from "node:crypto";
import path from "node:path";
import type {
  NativeHelperFocusTarget,
  NativeHelperTerminalTarget,
  SessionSummary,
} from "@agent-visor/protocol";
import type { ProcessRecord } from "./environment.js";

export function ownerForProcess(pid: number, processes: ProcessRecord[]): string {
  const byPID = new Map(processes.map((process) => [process.pid, process]));
  let process = byPID.get(pid);
  const visited = new Set<number>();

  while (process && !visited.has(process.pid)) {
    visited.add(process.pid);
    // Detached multiplexer panes are not Apple Terminal tabs. Stop at the
    // server boundary; the visible client has a separate process ancestry.
    if (path.basename(process.command) === "herdr") return "Herdr";
    if (process.command.endsWith("/cmux.app/Contents/MacOS/cmux")) return "cmux";
    const identity = `${process.command} ${process.arguments}`.toLowerCase();
    if (identity.includes("ghostty")) return "Ghostty";
    if (identity.includes("iterm")) return "iTerm2";
    if (identity.includes("/terminal.app/") || path.basename(process.command) === "Terminal") {
      return "Terminal";
    }
    if (identity.includes("/visual studio code.app/")
      || identity.includes("/visual studio code - insiders.app/")) return "VS Code";
    if (identity.includes("/cursor.app/")) return "Cursor";
    if (identity.includes("/zed") && identity.includes(".app/")) return "Zed";
    if (identity.includes("/claude.app/")) return "Claude";
    if (identity.includes("/codex.app/")) return "Codex";
    if (identity.includes("/antigravity.app/")) return "Antigravity";
    process = byPID.get(process.parentPID);
  }

  return "Unknown";
}

export function applicationTargetForProcess(
  pid: number,
  processes: ProcessRecord[],
): NativeHelperFocusTarget | undefined {
  const byPID = new Map(processes.map((process) => [process.pid, process]));
  let current = byPID.get(pid);
  const visited = new Set<number>();
  while (current && !visited.has(current.pid)) {
    visited.add(current.pid);
    // Match the GUI executable, not its embedded CLI/helper or a path quoted
    // in the prompt. Claude Desktop also ships a lowercase claude.app worker.
    const command = current.command;
    const bundleIdentifier = command.endsWith("/Claude.app/Contents/MacOS/Claude")
      ? "com.anthropic.claudefordesktop"
      : command.endsWith("/Cursor.app/Contents/MacOS/Cursor")
        ? "com.todesktop.230313mzl4w4u92"
        : command.endsWith("/Visual Studio Code.app/Contents/MacOS/Code")
          ? "com.microsoft.VSCode"
        : command.endsWith("/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders")
          ? "com.microsoft.VSCodeInsiders"
        : /\/Zed(?: Preview| Nightly| Dev)?\.app\/Contents\/MacOS\/zed$/.test(command)
          ? "dev.zed.Zed"
        : command.endsWith("/Antigravity.app/Contents/MacOS/Antigravity")
          ? "com.google.antigravity"
          : undefined;
    if (bundleIdentifier) return { pid: current.pid, bundleIdentifier };
    current = byPID.get(current.parentPID);
  }
  return undefined;
}

export function terminalTargetForProcess(
  process: ProcessRecord,
  cwd: string,
  processes: ProcessRecord[],
  processStartToken?: string,
): NativeHelperTerminalTarget | undefined {
  if (!process.tty) return undefined;
  const owner = ownerForProcess(process.pid, processes);
  if (!(["Ghostty", "iTerm2", "Terminal"] as const).includes(
    owner as "Ghostty" | "iTerm2" | "Terminal",
  )) return undefined;
  return {
    application: owner as "Ghostty" | "iTerm2" | "Terminal",
    pid: process.pid,
    ...(processStartToken ?? process.processStartToken
      ? { processStartToken: processStartToken ?? process.processStartToken } : {}),
    tty: process.tty,
    cwd,
  };
}

/**
 * Derive an opaque process-instance identity from the PID and the live launch
 * timestamp discovered by the provider environment. The native helper
 * recomputes the same value immediately before every terminal action.
 *
 * ponytail: this is a wire contract. Changes must be coordinated with the
 * Swift process resolver and the native-helper/TS target schemas together.
 */
export function processInstanceToken(
  pid: number,
  startedAt: Date | string | undefined,
): string | undefined {
  if (startedAt === undefined) return undefined;
  const date = startedAt instanceof Date ? startedAt : new Date(startedAt);
  const millis = date.valueOf();
  if (!Number.isFinite(millis)) return undefined;
  const canonical = `${pid}|${Math.trunc(millis)}`;
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `v1:${pid}:${Math.trunc(millis)}:${digest}`;
}

export function isVerifiableProcessInstanceToken(
  pid: number | undefined,
  token: string | undefined,
): boolean {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0 || token === undefined) return false;
  const match = /^v1:(\d+):(\d+):([0-9a-f]{64})$/.exec(token);
  if (!match || Number(match[1]) !== pid) return false;
  const expected = createHash("sha256")
    .update(`${match[1]}|${match[2]}`, "utf8")
    .digest("hex");
  return match[3] === expected;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function iso(value: Date | number): string {
  return new Date(value).toISOString();
}

export type RunningAgents = NonNullable<SessionSummary["runningAgents"]>;

export function clearRunningAgentsMainReady(agents: RunningAgents): RunningAgents {
  const { mainReady: _cleared, ...rest } = agents;
  return rest;
}

export function markRunningAgentsMainReady(agents: RunningAgents): RunningAgents {
  return { ...agents, mainReady: true };
}

export function runningAgentsSubtitle(agents: RunningAgents): string {
  const count = `${agents.count} agent${agents.count === 1 ? "" : "s"} running`;
  return [
    ...(agents.mainReady === true ? ["Main ready"] : []),
    count,
    agents.description,
  ].filter(Boolean).join(" · ");
}
