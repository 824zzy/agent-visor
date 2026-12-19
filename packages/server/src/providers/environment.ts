import { createReadStream, watch as watchFile } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { NativeHelperGhosttyTerminalView } from "@agent-visor/protocol";
import { machineWork, runProcess, summaryWork } from "../machine.js";
import { readCodexCliObservation, type CodexCliObservation } from "./codex-cli-observer.js";
import { readCodexDesktopRollouts } from "./codex-desktop.js";
import { processInstanceToken } from "./shared.js";
import type { CodexTuiBinding, CodexTuiTransportCapability } from "./codex-tui-client.js";
export type { CodexTuiTransportCapability } from "./codex-tui-client.js";
import { CmuxClient, type CmuxSurfaceTarget } from "./cmux.js";
import { HerdrClient, type HerdrSurfaceTarget } from "./herdr.js";
import {
  ClaudeAgentInventory,
  resolveClaudeExecutable,
  type ClaudeAgentInventoryResult,
} from "./claude-agent-inventory.js";
import {
  UnavailableProcessProvenanceReader,
  type ProcessProvenanceReader,
} from "./process-provenance.js";

export type ProcessRecord = {
  pid: number;
  parentPID: number;
  /** Stable process instance token, when available. */
  processStartToken?: string;
  tty?: string;
  command: string;
  arguments: string;
};

export type FreshProcessInventory =
  | { state: "authoritative"; observedAt: string; processes: ProcessRecord[] }
  | { state: "unknown"; observedAt: string; reason: "scan_failed" | "permission" | "timeout" | "malformed" };

export type FileStamp = {
  modifiedAt: Date;
  size: number;
};

const processMetadataLine = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/;

export interface ProviderEnvironment {
  readonly home: string;
  readonly observedWindowMs: number;
  now(): Date;
  processes(): Promise<ProcessRecord[]>;
  /** Bypass the short ambient process cache for an explicit focus recheck. */
  processesFresh?(): Promise<ProcessRecord[]>;
  /** Explicit-resume probe; unlike processesFresh(), failure is never []. */
  processesFreshInventory?(): Promise<FreshProcessInventory>;
  /** Boundary-preserving argv evidence used only by explicit resume. */
  processProvenance?(pid: number, expected: "claude_code" | "codex_cli", processStartToken?: string): ReturnType<ProcessProvenanceReader["read"]>;
  cwd(pid: number): Promise<string | undefined>;
  processStartedAt(pid: number): Promise<Date | undefined>;
  /** Read-only proof of the Desktop process's active Electron data profile. */
  claudeDesktopProfile?(pid: number): Promise<"Claude" | "Claude-3p" | undefined>;
  codexDesktopCommand?(pid: number): Promise<string | undefined>;
  /** Exact writable rollouts owned by this Desktop runtime, observed without navigation. */
  codexDesktopRollouts?(pid: number, home: string, processes: ProcessRecord[]): Promise<string[]>;
  codexProcessHome?(pid: number): Promise<string | undefined>;
  /** Owned, bounded observer record; generic JSON is not navigation authority. */
  codexCliObservation?(pid: number, home: string): Promise<CodexCliObservation | undefined>;
  /** Host-independent read-only identity for a modern Codex TUI server. */
  readCodexTuiBinding?(pid: number, home: string): Promise<CodexTuiBinding | undefined>;
  /** Explicitly distinguishes a cleanly absent modern listener from probe failure. */
  codexTuiTransportCapability?(pid: number, home: string): Promise<CodexTuiTransportCapability>;
  directory(path: string): Promise<string[]>;
  isDirectory(path: string): Promise<boolean>;
  stamp(path: string): Promise<FileStamp | undefined>;
  read(path: string, maxBytes?: number): Promise<string | undefined>;
  readHeadTail(path: string, bytes?: number): Promise<{ head: string; tail: string } | undefined>;
  scanLinePrefixes(
    path: string,
    prefixBytes: number,
    visit: (line: string) => void,
    startAt?: number,
  ): Promise<number>;
  /** Notify a provider of rollout updates; report an exhausted unavailable handle for normal-cadence recovery. */
  watchCodexTranscript?(file: string, onChange: () => void, onUnavailable?: () => void): () => void;
  /** Read-only observation of an already verified provider lifecycle file. */
  watchLifecycleFile?(file: string, onChange: () => void, onUnavailable?: () => void): () => void;
  sqlite(database: string, sql: string): Promise<unknown[]>;
  /** Optional Claude inventory seam; fixture environments leave this unset. */
  claudeAgentInventory?(): Promise<ClaudeAgentInventoryResult>;
  /** Bounded fresh inventory used only to revalidate an explicit click. */
  claudeAgentInventoryFresh?(): Promise<ClaudeAgentInventoryResult>;
  /** Resolve the trusted Claude executable used by exact background attach. */
  claudeExecutable?(): Promise<string | undefined>;
  /** Current Ghostty titles; runtime ownership alone cannot identify an attached job. */
  ghosttyTerminalViews?(conversationTitles?: readonly string[]): Promise<GhosttyTerminalView[]>;
  /** Exact local cmux surface; discovery never focuses or sends input. */
  herdrSurface?(pid: number, sessionId: string, cwd: string): Promise<HerdrSurfaceTarget | undefined>;
  /** Current native Claude identity for a parked frontend; never inferred from a title or parked job hint. */
  herdrClaudeAttachment?(pid: number, cwd: string): Promise<HerdrSurfaceTarget | undefined>;
  /** Current Codex identity from its host, independent of the Desktop catalog source. */
  herdrCodexSurface?(pid: number, cwd: string, home: string): Promise<HerdrSurfaceTarget | undefined>;
  cmuxSurface?(pid: number, sessionId: string, cwd: string): Promise<CmuxSurfaceTarget | undefined>;
}

export type GhosttyTerminalView = NativeHelperGhosttyTerminalView;

export class LiveProviderEnvironment implements ProviderEnvironment {
  private readonly observedWindow: number | (() => number);
  private processSnapshot: Promise<ProcessRecord[]> | undefined;
  private processSnapshotExpiresAt = 0;
  private readonly cwdByPID = new Map<number, Promise<string | undefined>>();
  private readonly startedAtByPID = new Map<number, Promise<Date | undefined>>();
  private readonly claudeInventory: ClaudeAgentInventory;
  private readonly provenanceReader: ProcessProvenanceReader;
  private claudeExecutablePath?: Promise<string | undefined>;
  private readonly cmux = new CmuxClient();
  private readonly herdr = new HerdrClient();
  readonly ghosttyTerminalViews?: (conversationTitles?: readonly string[]) => Promise<GhosttyTerminalView[]>;
  readonly readCodexTuiBinding?: (pid: number, home: string) => Promise<CodexTuiBinding | undefined>;
  readonly codexTuiTransportCapability?: (pid: number, home: string) => Promise<CodexTuiTransportCapability>;

  constructor(
    readonly home: string,
    options: {
      observedWindowMs?: number | (() => number); now?: () => Date;
      ghosttyTerminalViews?: (conversationTitles?: readonly string[]) => Promise<GhosttyTerminalView[]>;
      readCodexTuiBinding?: (pid: number, home: string) => Promise<CodexTuiBinding | undefined>;
      codexTuiTransportCapability?: (pid: number, home: string) => Promise<CodexTuiTransportCapability>;
      processProvenanceReader?: ProcessProvenanceReader;
    } = {},
  ) {
    this.observedWindow = options.observedWindowMs ?? 42 * 60 * 60 * 1_000;
    this.clock = options.now ?? (() => new Date());
    this.ghosttyTerminalViews = options.ghosttyTerminalViews;
    this.readCodexTuiBinding = options.readCodexTuiBinding;
    this.codexTuiTransportCapability = options.codexTuiTransportCapability;
    this.claudeInventory = new ClaudeAgentInventory({
      home,
      now: () => this.now(),
    });
    this.provenanceReader = options.processProvenanceReader
      ?? new UnavailableProcessProvenanceReader();
  }

  private readonly clock: () => Date;

  codexCliObservation(pid: number, home: string): Promise<CodexCliObservation | undefined> {
    return readCodexCliObservation(pid, home);
  }

  watchLifecycleFile(file: string, onChange: () => void, onUnavailable?: () => void): () => void {
    return this.watchCodexTranscript(file, onChange, onUnavailable);
  }

  watchCodexTranscript(file: string, onChange: () => void, onUnavailable?: () => void): () => void {
    const directory = path.dirname(file);
    const basename = path.basename(file);
    let fileWatcher: ReturnType<typeof watchFile> | undefined;
    let directoryWatcher: ReturnType<typeof watchFile> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let verificationTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempts = 0;
    let unavailableNotified = false;
    let closed = false;

    const reportUnavailable = () => {
      if (closed || unavailableNotified) return;
      unavailableNotified = true;
      onUnavailable?.();
    };
    const scheduleRebind = () => {
      if (closed || retryTimer) return;
      if (retryAttempts >= 3) {
        // A directory watcher alone cannot observe rollout contents. Once
        // file attachment has exhausted its bounded retries, let the owner
        // discard this handle so normal discovery can reinstall it.
        if (!fileWatcher) reportUnavailable();
        return;
      }
      const delay = 25 * (2 ** retryAttempts);
      retryAttempts += 1;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        attach(true);
      }, delay);
      retryTimer.unref?.();
    };
    const attachFile = (): boolean => {
      if (closed || fileWatcher) return false;
      try {
        const watcher = watchFile(file, { persistent: false }, event => {
          if (closed) return;
          onChange();
          if (event === "rename" && fileWatcher === watcher) {
            fileWatcher = undefined;
            watcher.close();
            attach(true);
          }
        });
        fileWatcher = watcher;
        // Darwin can miss the first write while its new watch is arming.
        // Verify once after attachment; normal updates still publish on the
        // immediate notification path. This is not a repeating poll/delay.
        if (verificationTimer) clearTimeout(verificationTimer);
        verificationTimer = setTimeout(() => {
          verificationTimer = undefined;
          if (!closed && fileWatcher === watcher) onChange();
        }, 25);
        verificationTimer.unref?.();
        retryAttempts = 0;
        unavailableNotified = false;
        watcher.on("error", () => {
          if (fileWatcher === watcher) fileWatcher = undefined;
          watcher.close();
          scheduleRebind();
        });
        return true;
      } catch {
        scheduleRebind();
        return false;
      }
    };
    const attachDirectory = () => {
      if (closed || directoryWatcher) return;
      try {
        const watcher = watchFile(directory, { persistent: false }, (event, changed) => {
          if (closed) return;
          if (changed && changed.toString() !== basename) return;
          if (event !== "rename") return;
          onChange();
          retryAttempts = 0;
          fileWatcher?.close();
          fileWatcher = undefined;
          // An atomic replacement is already available at this notification.
          // Rebind now; delaying every normal rename by 25 ms consumes the
          // visible-frame budget and leaves a blind interval between writes.
          // Missing files still use the bounded exponential recovery below.
          attach(true);
        });
        directoryWatcher = watcher;
        watcher.on("error", () => {
          if (directoryWatcher === watcher) directoryWatcher = undefined;
          watcher.close();
          scheduleRebind();
        });
      } catch {
        scheduleRebind();
      }
    };
    function attach(notify: boolean): void {
      const rebound = attachFile();
      if (notify && rebound) {
        directoryWatcher?.close();
        directoryWatcher = undefined;
      }
      attachDirectory();
      if (notify && rebound) onChange();
    }
    attach(false);
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (verificationTimer) clearTimeout(verificationTimer);
      retryTimer = undefined;
      fileWatcher?.close();
      directoryWatcher?.close();
      fileWatcher = undefined;
      directoryWatcher = undefined;
    };
  }


  herdrSurface(pid: number, sessionId: string, cwd: string): Promise<HerdrSurfaceTarget | undefined> {
    return this.herdr.resolve(pid, sessionId, cwd);
  }

  herdrClaudeAttachment(pid: number, cwd: string): Promise<HerdrSurfaceTarget | undefined> {
    return this.herdr.resolveClaudeAttachment(pid, cwd);
  }

  herdrCodexSurface(pid: number, cwd: string, home: string): Promise<HerdrSurfaceTarget | undefined> {
    return this.herdr.resolveCodex(pid, cwd, home);
  }

  cmuxSurface(pid: number, sessionId: string, cwd: string): Promise<CmuxSurfaceTarget | undefined> {
    return this.cmux.resolve(pid, sessionId, cwd);
  }

  get observedWindowMs(): number {
    return typeof this.observedWindow === "function"
      ? this.observedWindow() : this.observedWindow;
  }

  now(): Date {
    return this.clock();
  }

  async processes(): Promise<ProcessRecord[]> {
    if (Date.now() >= this.processSnapshotExpiresAt) {
      this.processSnapshot = undefined;
      this.cwdByPID.clear();
      this.startedAtByPID.clear();
      this.processSnapshotExpiresAt = Date.now() + 1_000;
    }
    // macOS truncates comm when it precedes another column, even with -ww.
    // Put each variable-width field last and join by PID; executable paths
    // can contain spaces and must never be reconstructed from argv text.
    this.processSnapshot ??= Promise.all([
      "pid=,ppid=,tty=,lstart=,comm=", "pid=,args=",
    ].map(fields => machineWork.run(() => runProcess(
      "/bin/ps", ["-axww", "-o", fields],
      { deadlineMs: 1_000, maxOutputBytes: 4 * 1_048_576, env: { ...process.env, LC_ALL: "C" } },
    )))).then(([commands, args]) => {
      if (commands?.status !== "success" || args?.status !== "success") return [];
      const argumentsByPID = new Map(args.stdout.split("\n").flatMap(line => {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        return match ? [[Number(match[1]), match[2] ?? ""] as const] : [];
      }));
      return commands.stdout.split("\n").flatMap((line) => {
        const match = processMetadataLine.exec(line);
        if (!match) return [];
        const pid = Number(match[1]);
        const args = argumentsByPID.get(pid);
        if (args === undefined) return [];
        const rawTTY = match[3];
        return [{
          pid,
          parentPID: Number(match[2]),
          tty: rawTTY && !["?", "??", "-"].includes(rawTTY) ? rawTTY : undefined,
          processStartToken: processInstanceToken(pid, match[4]),
          command: match[5] ?? "",
          arguments: args,
        }];
      });
    });
    return this.processSnapshot;
  }

  async processesFresh(): Promise<ProcessRecord[]> {
    this.processSnapshot = undefined;
    this.processSnapshotExpiresAt = 0;
    this.cwdByPID.clear();
    this.startedAtByPID.clear();
    return this.processes();
  }

  async processesFreshInventory(): Promise<FreshProcessInventory> {
    this.cwdByPID.clear();
    this.startedAtByPID.clear();
    const result = await Promise.all([
      "pid=,ppid=,tty=,lstart=,comm=", "pid=,args=",
    ].map(fields => machineWork.run(() => runProcess(
      "/bin/ps", ["-axww", "-o", fields],
      { deadlineMs: 1_000, maxOutputBytes: 4 * 1_048_576, env: { ...process.env, LC_ALL: "C" } },
    ))));
    const observedAt = this.now().toISOString();
    if (result.some((value) => value.status === "timed_out")) {
      return { state: "unknown", observedAt, reason: "timeout" };
    }
    if (result.some((value) => value.status !== "success")) {
      return { state: "unknown", observedAt, reason: "scan_failed" };
    }
    const commands = result[0];
    const args = result[1];
    if (!commands || !args || commands.status !== "success" || args.status !== "success") {
      return { state: "unknown", observedAt, reason: "scan_failed" };
    }
    const argumentsByPID = new Map(args.stdout.split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match ? [[Number(match[1]), match[2] ?? ""] as const] : [];
    }));
    const processes: ProcessRecord[] = [];
    for (const line of commands.stdout.split("\n")) {
      const match = processMetadataLine.exec(line);
      if (!match) {
        if (line.trim()) return { state: "unknown", observedAt, reason: "malformed" };
        continue;
      }
      const pid = Number(match[1]);
      const commandLine = argumentsByPID.get(pid);
      if (commandLine === undefined) return { state: "unknown", observedAt, reason: "malformed" };
      const rawTTY = match[3];
      processes.push({
        pid,
        parentPID: Number(match[2]),
        tty: rawTTY && !["?", "??", "-"].includes(rawTTY) ? rawTTY : undefined,
        processStartToken: processInstanceToken(pid, match[4]),
        command: match[5] ?? "",
        arguments: commandLine,
      });
    }
    return { state: "authoritative", observedAt, processes };
  }

  processProvenance(pid: number, expected: "claude_code" | "codex_cli", processStartToken?: string) {
    return this.provenanceReader.read(pid, expected, processStartToken);
  }

  async cwd(pid: number): Promise<string | undefined> {
    let pending = this.cwdByPID.get(pid);
    if (!pending) {
      pending = machineWork.run(async () => {
        const result = await runProcess(
          "/usr/sbin/lsof",
          ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
          { deadlineMs: 1_000 },
        );
        if (result.status !== "success") return undefined;
        const line = result.stdout.split("\n").find((value) => value.startsWith("n"));
        return line?.slice(1) || undefined;
      });
      this.cwdByPID.set(pid, pending);
    }
    return pending;
  }

  async processStartedAt(pid: number): Promise<Date | undefined> {
    let pending = this.startedAtByPID.get(pid);
    if (!pending) {
      pending = machineWork.run(async () => {
        const result = await runProcess(
          "/bin/ps",
          ["-p", String(pid), "-o", "lstart="],
          { deadlineMs: 1_000, env: { ...process.env, LC_ALL: "C" } },
        );
        if (result.status !== "success") return undefined;
        const value = new Date(result.stdout.trim());
        return Number.isNaN(value.valueOf()) ? undefined : value;
      });
      this.startedAtByPID.set(pid, pending);
    }
    return pending;
  }

  async codexDesktopCommand(pid: number): Promise<string | undefined> {
    const result = await machineWork.run(() => runProcess(
      "/bin/ps", ["eww", "-p", String(pid), "-o", "command="],
      { deadlineMs: 1_000, maxOutputBytes: 64 * 1_024 },
    ));
    return result.status === "success" ? result.stdout : undefined;
  }

  async claudeDesktopProfile(pid: number): Promise<"Claude" | "Claude-3p" | undefined> {
    const result = await machineWork.run(() => runProcess("/usr/sbin/lsof", ["-a", "-p", String(pid), "-Fn"],
      { deadlineMs: 1_000, maxOutputBytes: 256 * 1_024 }));
    if (result.status !== "success") return undefined;
    const matches = (["Claude", "Claude-3p"] as const).filter(profile => {
      const root = path.join(this.home, "Library", "Application Support", profile) + path.sep;
      return result.stdout.split("\n").some(line => line.startsWith(`n${root}`)
        && /^(?:Local Storage|Session Storage|IndexedDB|WebStorage)\//.test(line.slice(root.length + 1)));
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  codexDesktopRollouts(pid: number, home: string, processes: ProcessRecord[]): Promise<string[]> {
    return readCodexDesktopRollouts(pid, home, processes);
  }

  async codexProcessHome(pid: number): Promise<string | undefined> {
    const command = await this.codexDesktopCommand(pid);
    if (!command) return undefined;
    const values = [...command.matchAll(/(?:^| )CODEX_HOME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/g)];
    if (values.length > 1) return undefined;
    const value = values[0]?.[1]?.trim() ?? path.join(this.home, ".codex");
    if (!path.isAbsolute(value) || /[\u0000-\u001f]/.test(value)) return undefined;
    return realpath(value).catch(() => path.resolve(value));
  }

  async directory(path: string): Promise<string[]> {
    return machineWork.run(async () => {
      try { return await readdir(path); } catch { return []; }
    });
  }

  async isDirectory(path: string): Promise<boolean> {
    return machineWork.run(async () => {
      try { return (await stat(path)).isDirectory(); } catch { return false; }
    });
  }

  async stamp(path: string): Promise<FileStamp | undefined> {
    return machineWork.run(async () => {
      try {
        const value = await stat(path);
        return value.isFile() ? { modifiedAt: value.mtime, size: value.size } : undefined;
      } catch {
        return undefined;
      }
    });
  }

  async read(path: string, maxBytes = 1_048_576): Promise<string | undefined> {
    return machineWork.run(() => readSlice(path, maxBytes));
  }

  async readHeadTail(
    path: string,
    bytes = 64 * 1_024,
  ): Promise<{ head: string; tail: string } | undefined> {
    return summaryWork.run(async () => {
      let handle;
      try {
        handle = await open(path, "r");
        const metadata = await handle.stat();
        const headLength = Math.min(bytes, metadata.size);
        const tailStart = Math.max(0, metadata.size - bytes);
        const head = Buffer.alloc(headLength);
        const tail = Buffer.alloc(metadata.size - tailStart);
        await handle.read(head, 0, head.length, 0);
        await handle.read(tail, 0, tail.length, tailStart);
        return { head: head.toString("utf8"), tail: tail.toString("utf8") };
      } catch {
        return undefined;
      } finally {
        await handle?.close();
      }
    });
  }

  async scanLinePrefixes(
    path: string,
    prefixBytes: number,
    visit: (line: string) => void,
    startAt = 0,
  ): Promise<number> {
    return summaryWork.run(async () => {
      const stream = createReadStream(path, { highWaterMark: 256 * 1_024, start: startAt });
      let prefix = Buffer.alloc(0);
      let position = startAt;
      let completeThrough = startAt;
      try {
        for await (const value of stream) {
          let chunk = value as Buffer;
          while (chunk.length > 0) {
            const newline = chunk.indexOf(0x0a);
            const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
            if (prefix.length < prefixBytes) {
              prefix = Buffer.concat([prefix, part.subarray(0, prefixBytes - prefix.length)]);
            }
            position += part.length;
            if (newline < 0) break;
            position += 1;
            completeThrough = position;
            visit(prefix.toString("utf8"));
            prefix = Buffer.alloc(0);
            chunk = chunk.subarray(newline + 1);
          }
        }
      } catch {
        stream.destroy();
      }
      return completeThrough;
    });
  }

  async sqlite(database: string, sql: string): Promise<unknown[]> {
    return machineWork.run(async () => {
      const options = { deadlineMs: 1_500, maxOutputBytes: 5 * 1_048_576 };
      let result = await runProcess(
        "/usr/bin/sqlite3",
        ["-readonly", "-cmd", ".timeout 500", "-json", database, sql],
        options,
      );
      if (result.status !== "success" && await isEmptyOrAbsentWal(`${database}-wal`)) {
        const immutableURI = `${pathToFileURL(path.resolve(database)).href}?mode=ro&immutable=1`;
        result = await runProcess(
          "/usr/bin/sqlite3",
          ["-readonly", "-cmd", ".timeout 500", "-json", immutableURI, sql],
          options,
        );
      }
      if (result.status !== "success") throw new Error("Provider database read failed");
      if (!result.stdout.trim()) return [];
      try {
        const value: unknown = JSON.parse(result.stdout);
        if (Array.isArray(value)) return value;
      } catch {
        throw new Error("Invalid provider database response");
      }
      throw new Error("Invalid provider database response");
    });
  }

  claudeAgentInventory(): Promise<ClaudeAgentInventoryResult> {
    if (path.resolve(this.home) !== path.resolve(os.homedir())) {
      const timestamp = this.now().valueOf();
      return Promise.resolve({
        kind: "unsupported",
        root: path.join(this.home, ".claude"),
        reason: "config_root",
        startedAt: timestamp,
        completedAt: timestamp,
      });
    }
    return this.claudeInventory.read();
  }

  claudeAgentInventoryFresh(): Promise<ClaudeAgentInventoryResult> {
    if (path.resolve(this.home) !== path.resolve(os.homedir())) {
      const timestamp = this.now().valueOf();
      return Promise.resolve({
        kind: "unsupported",
        root: path.join(this.home, ".claude"),
        reason: "config_root",
        startedAt: timestamp,
        completedAt: timestamp,
      });
    }
    return this.claudeInventory.refreshNow();
  }

  claudeExecutable(): Promise<string | undefined> {
    if (path.resolve(this.home) !== path.resolve(os.homedir())) return Promise.resolve(undefined);
    const pending = this.claudeExecutablePath ??= resolveClaudeExecutable(this.home);
    return pending.then((value) => {
      if (!value && this.claudeExecutablePath === pending) this.claudeExecutablePath = undefined;
      return value;
    });
  }
}

async function isEmptyOrAbsentWal(walPath: string): Promise<boolean> {
  try {
    const info = await stat(walPath);
    return info.isFile() && info.size === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

async function readSlice(path: string, maxBytes: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
    const metadata = await handle.stat();
    const length = Math.min(maxBytes, metadata.size);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    return buffer.toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}
