import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProcess } from "./machine.js";
import { processInstanceToken } from "./providers/shared.js";

/** VS Code editions whose Claude Code extension serves `/open?session=`. */
export const vscodeEditions = {
  "com.microsoft.VSCode": { userData: "Code", scheme: "vscode" },
  "com.microsoft.VSCodeInsiders": { userData: "Code - Insiders", scheme: "vscode-insiders" },
} as const;

export type VSCodeBundleIdentifier = keyof typeof vscodeEditions;

export function isVSCodeBundle(bundleIdentifier: string | undefined): bundleIdentifier is VSCodeBundleIdentifier {
  return bundleIdentifier !== undefined && Object.hasOwn(vscodeEditions, bundleIdentifier);
}

/** A Claude Code conversation running in one VS Code window's extension host. */
export type VSCodeClaudeTabTarget = {
  /** The VS Code main process. */
  pid: number;
  bundleIdentifier: VSCodeBundleIdentifier;
  /** The Claude worker the extension started for this conversation. */
  workerPID: number;
  processStartToken: string;
};

export type VSCodeClaudeTabEnvironment = {
  processInfo(pid: number): Promise<{ parentPID: number; startedAt: Date } | undefined>;
  logsRoot(bundleIdentifier: VSCodeBundleIdentifier): string;
  directory(directory: string): Promise<string[]>;
  read(file: string): Promise<string | undefined>;
  open(bundleIdentifier: VSCodeBundleIdentifier, url: string): Promise<void>;
};

export const vscodeWindowUnknown
  = "Agent Visor couldn’t tell which VS Code window has this conversation. Select it directly in VS Code.";
export const vscodeConversationGone = "This Claude Code conversation is no longer open in VS Code.";

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const logSessionPattern = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/;
/** VS Code names a log session folder when its main process starts. */
const logSessionSkewMs = 120_000;

/**
 * The extension's link opens the conversation in whichever window receives
 * it, and a window that does not hold it starts a second Claude process for
 * the same transcript. So the link carries the exact window id: VS Code routes
 * `windowId=N` to window N, and names that window's log folder `windowN`,
 * where its renderer records each extension host it starts.
 */
export async function vscodeClaudeTabURL(
  target: VSCodeClaudeTabTarget,
  sessionId: string,
  environment: VSCodeClaudeTabEnvironment,
): Promise<string> {
  if (!sessionIdPattern.test(sessionId) || !isVSCodeBundle(target.bundleIdentifier)) {
    throw new Error(vscodeWindowUnknown);
  }
  const worker = await environment.processInfo(target.workerPID);
  if (!worker || processInstanceToken(target.workerPID, worker.startedAt) !== target.processStartToken) {
    throw new Error(vscodeConversationGone);
  }
  const extensionHostPID = worker.parentPID;
  const [extensionHost, application] = await Promise.all([
    environment.processInfo(extensionHostPID), environment.processInfo(target.pid),
  ]);
  if (!extensionHost || extensionHost.parentPID !== target.pid || !application) {
    throw new Error(vscodeConversationGone);
  }

  const root = environment.logsRoot(target.bundleIdentifier);
  const started = new RegExp(
    `^(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d{3}) \\[\\w+\\] Started local extension host with pid ${extensionHostPID}\\.$`,
    "gm",
  );
  let found: { windowId: number; at: string; windowIds: number[] } | undefined;
  for (const name of await environment.directory(root)) {
    const match = logSessionPattern.exec(name);
    if (!match) continue;
    const [, year, month, day, hour, minute, second] = match.map(Number);
    const openedAt = new Date(year!, month! - 1, day!, hour!, minute!, second!).valueOf();
    if (Math.abs(openedAt - application.startedAt.valueOf()) > logSessionSkewMs) continue;
    const windowIds = (await environment.directory(path.join(root, name)))
      .map(entry => /^window(\d+)$/.exec(entry)?.[1]).filter(id => id !== undefined).map(Number);
    for (const windowId of windowIds) {
      const log = await environment.read(path.join(root, name, `window${windowId}`, "renderer.log"));
      for (const line of log?.matchAll(started) ?? []) {
        // A PID is reused only after its process exits, so the latest start is the live host.
        if (!found || line[1]! > found.at) found = { windowId, at: line[1]!, windowIds };
      }
    }
  }
  if (!found) throw new Error(vscodeWindowUnknown);
  // VS Code matches `window:N` unanchored, so window 2 would also match 21.
  const { windowId, windowIds } = found;
  if (windowIds.some(other => other !== windowId && String(other).startsWith(String(windowId)))) {
    throw new Error(vscodeWindowUnknown);
  }
  const { scheme } = vscodeEditions[target.bundleIdentifier];
  return `${scheme}://anthropic.claude-code/open?session=${sessionId.toLowerCase()}&windowId=${windowId}`;
}

export async function openVSCodeClaudeTab(
  target: VSCodeClaudeTabTarget,
  sessionId: string,
  environment: VSCodeClaudeTabEnvironment = liveVSCodeEnvironment,
): Promise<void> {
  await environment.open(target.bundleIdentifier, await vscodeClaudeTabURL(target, sessionId, environment));
}

export const liveVSCodeEnvironment: VSCodeClaudeTabEnvironment = {
  async processInfo(pid) {
    const result = await runProcess("/bin/ps", ["-p", String(pid), "-o", "ppid=,lstart="],
      { deadlineMs: 1_000, env: { ...process.env, LC_ALL: "C" } });
    if (result.status !== "success") return undefined;
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(result.stdout);
    const startedAt = match ? new Date(match[2]!) : undefined;
    return match && startedAt && Number.isFinite(startedAt.valueOf())
      ? { parentPID: Number(match[1]), startedAt } : undefined;
  },
  logsRoot: bundleIdentifier => path.join(
    os.homedir(), "Library", "Application Support", vscodeEditions[bundleIdentifier].userData, "logs"),
  directory: directory => readdir(directory).catch(() => []),
  read: file => readFile(file, "utf8").catch(() => undefined),
  async open(bundleIdentifier, url) {
    // An explicit bundle ID keeps the link away from other VS Code editions and forks.
    const opened = await runProcess("/usr/bin/open", ["-b", bundleIdentifier, url],
      { deadlineMs: 5_000, maxOutputBytes: 4_096 });
    if (opened.status !== "success") throw new Error("VS Code could not open this conversation.");
  },
};
