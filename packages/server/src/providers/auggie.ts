import path from "node:path";
import type { DiscoveredProviderSession, HookSessionEvent, ProviderAdapter } from "../sessions.js";
import type { ProviderEnvironment } from "./environment.js";
import { ownerForProcess, processInstanceToken, terminalTargetForProcess } from "./shared.js";

export class AuggieProvider implements ProviderAdapter {
  readonly id = "auggie" as const;

  private readonly runtimes = new Map<string, HookSessionEvent>();
  private readonly instances = new Map<string, string>();
  constructor(private readonly environment: ProviderEnvironment) {}

  noteHook(event: HookSessionEvent): void {
    if (event.event === "SessionStart" || event.event === "SessionEnd") this.instances.delete(event.sessionId);
    if (event.event === "SessionEnd") this.runtimes.delete(event.sessionId);
    else if (event.pid !== undefined && event.tty) {
      this.runtimes.set(event.sessionId, structuredClone(event));
      if (this.runtimes.size > 2_048) {
        const oldest = this.runtimes.keys().next().value!;
        this.runtimes.delete(oldest); this.instances.delete(oldest);
      }
    }
  }

  async discover(): Promise<DiscoveredProviderSession[]> {
    // Hook-only: verify its reported live process; never invent a transcript
    // or derive a terminal from the working directory alone.
    const processes = await this.environment.processes();
    const sessions: DiscoveredProviderSession[] = [];
    for (const event of this.runtimes.values()) {
      const process = processes.find(row => row.pid === event.pid && path.basename(row.command) === "auggie"
        && row.tty?.replace(/^\/dev\//, "") === event.tty?.replace(/^\/dev\//, ""));
      if (!process || await this.environment.cwd(process.pid) !== event.cwd) continue;
      const started = await this.environment.processStartedAt(process.pid);
      const token = process.processStartToken ?? processInstanceToken(process.pid, started);
      if (!token || !started || started.valueOf() > Date.parse(event.receivedAt)) continue;
      const previous = this.instances.get(event.sessionId);
      if (previous && previous !== token) continue;
      this.instances.set(event.sessionId, token);
      const target = terminalTargetForProcess(process, event.cwd, processes, token);
      if (!target) continue;
      sessions.push({ id: event.sessionId, provider: this.id, cwd: event.cwd,
        owner: ownerForProcess(process.pid, processes), section: "history", turnState: "unknown",
        updatedAt: event.activityAt ?? event.receivedAt, canOpenOwner: true, canEnterChat: false,
        sessionClass: "terminal", conversationState: "open",
        presence: { state: "open", evidence: "runtime", observedAt: this.environment.now().toISOString() },
        controlTarget: { kind: "terminal", target },
      });
    }
    return sessions;
  }
}
