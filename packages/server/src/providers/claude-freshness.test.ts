import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ClaudeProvider } from "./claude.js";
import { LiveProviderEnvironment } from "./environment.js";
import { SessionRepository } from "../sessions.js";
import { menuPresentation } from "../menu.js";
import { processInstanceToken } from "./shared.js";

const id = "33333333-3333-4333-8333-333333333333";

async function fixture(desktop = false, background = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "av-claude-freshness-"));
  const cwd = path.join(root, "project");
  const metadata = path.join(root, ".claude/sessions/42.json");
  const transcript = path.join(root, ".claude/projects", cwd.replaceAll("/", "-").replaceAll(".", "-").replaceAll("_", "-"), `${id}.jsonl`);
  await mkdir(path.dirname(metadata), { recursive: true });
  await mkdir(path.dirname(transcript), { recursive: true });
  await mkdir(cwd);
  const startedAt = new Date(Date.now() - 1_000);
  const jobPath = path.join(root, ".claude/jobs/33333333/state.json");
  if (background) {
    await mkdir(path.dirname(jobPath), { recursive: true });
    await writeFile(jobPath, JSON.stringify({ sessionId: id, cwd, state: "done", updatedAt: startedAt.toISOString() }));
  }
  class Environment extends LiveProviderEnvironment {
    override readonly ghosttyTerminalViews = async () => background ? [{ applicationPID: 43,
      processStartToken: processInstanceToken(43, startedAt)!, terminalId: "fixture", title: "Fixture conversation", cwd,
      viewMode: "conversation" as const }] : [];
    override async processes() { return desktop ? [
      { pid: 42, parentPID: 43, command: path.join(root, "Library/Application Support/Claude-3p/claude-code/claude"), arguments: "claude" },
      { pid: 43, parentPID: 1, command: "/Applications/Claude.app/Contents/MacOS/Claude", arguments: "Claude" },
    ] : [
      { pid: 42, parentPID: 43, tty: "ttys001", command: "/usr/local/bin/claude", arguments: "claude" },
      { pid: 43, parentPID: 1, command: "/Applications/Ghostty.app/Contents/MacOS/ghostty", arguments: "Ghostty" },
    ]; }
    override async cwd() { return cwd; }
    override async processStartedAt() { return startedAt; }
    override async claudeAgentInventory() { return {
      kind: "success" as const, root: path.join(root, ".claude"), rows: background ? [{
        id: "33333333", kind: "background", sessionId: id, cwd, name: "Fixture conversation",
        state: "done", startedAt: startedAt.valueOf(),
      }] : [],
      authoritative: true, freshness: "fresh" as const, startedAt: Date.now(), completedAt: Date.now(),
    }; }
    override async claudeExecutable() { return background ? "/usr/local/bin/claude" : undefined; }
  }
  async function status(value: string) {
    await writeFile(metadata + ".next", JSON.stringify({ sessionId: id, cwd, kind: background ? "bg" : "interactive",
      ...(background ? { jobId: "33333333" } : {}),
      entrypoint: desktop ? "claude-desktop-3p" : "cli", ...(desktop ? {} : { status: value }),
      name: "Fixture conversation", startedAt: startedAt.valueOf() }));
    await rename(metadata + ".next", metadata);
  }
  await status("idle");
  await writeFile(transcript, JSON.stringify({ type: "system", subtype: "turn_duration",
    timestamp: startedAt.toISOString() }) + "\n");
  return { root, cwd, metadata, transcript, jobPath, status, environment: new Environment(root) };
}

it("publishes verified Claude metadata changes without waiting for discovery or terminal probes", async () => {
  const f = await fixture();
  let block = false;
  let release!: () => void;
  const gate = new Promise<[]>(resolve => { release = () => resolve([]); });
  const repository = new SessionRepository([new ClaudeProvider(f.environment), {
    id: "auggie", discover: async () => block ? gate : [],
  }]);
  let refresh: Promise<unknown> | undefined;
  try {
    await repository.refresh();
    expect(menuPresentation(repository.current(), []).pills[0]?.phase).toBe("ready");
    block = true;
    refresh = repository.refresh();
    await f.status("busy");
    await expect.poll(() => menuPresentation(repository.current(), []).pills[0]?.phase,
      { interval: 5, timeout: 300 }).toBe("working");
    repository.applyHook({ provider: "claude_code", sessionId: id, cwd: f.cwd,
      event: "Stop", status: "idle", receivedAt: new Date().toISOString() });
    expect(menuPresentation(repository.current(), []).pills[0]?.phase).toBe("working");
    await f.status("idle");
    await expect.poll(() => menuPresentation(repository.current(), []).pills[0]?.phase,
      { interval: 5, timeout: 300 }).toBe("ready");
    release(); await refresh;
    expect(repository.current().sessions[0]).toMatchObject({ id, section: "ready", owner: "Ghostty" });
  } finally {
    release(); await refresh; await repository.close(); await rm(f.root, { recursive: true, force: true });
  }
});

it("keeps a conversation Working through idle metadata while its subagent still runs", async () => {
  const f = await fixture();
  const subagents = path.join(f.transcript.replace(/\.jsonl$/, ""), "subagents");
  const meta = path.join(subagents, "agent-ab2af3f54151b0690.meta.json");
  const agent = async (finished: boolean) => writeFile(meta, JSON.stringify({ agentType: "fork",
    description: "Talos review loop on 3 PRs", ...(finished ? { finished: true } : {}) }));
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const pill = () => menuPresentation(repository.current(), []).pills[0];
  try {
    await mkdir(subagents, { recursive: true });
    await f.status("busy");
    await agent(false);
    await repository.refresh();
    expect(pill()).toMatchObject({ phase: "working", backgroundAgentCount: 1 });
    await appendFile(f.transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
      message: { stop_reason: "end_turn" } }) + "\n");
    repository.applyHook({ provider: "claude_code", sessionId: id, cwd: f.cwd,
      event: "Stop", status: "idle", receivedAt: new Date().toISOString() });
    await f.status("idle");
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(pill()).toMatchObject({ phase: "working", backgroundAgentCount: 1 });
    expect(pill()?.completionUnseen).toBeUndefined();
    await agent(true);
    await f.status("idle");
    await expect.poll(() => pill()?.phase, { interval: 5, timeout: 500 }).toBe("ready");
    expect(pill()?.backgroundAgentCount).toBeUndefined();
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("publishes mainReady transitions via live metadata watcher while subagents run and clears when subagents finish", async () => {
  const f = await fixture();
  const subagents = path.join(f.transcript.replace(/\.jsonl$/, ""), "subagents");
  const meta = path.join(subagents, "agent-ab2af3f54151b0690.meta.json");
  const agent = async (finished: boolean) => writeFile(meta, JSON.stringify({ agentType: "fork",
    description: "Talos review loop on 3 PRs", ...(finished ? { finished: true } : {}) }));
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const pill = () => menuPresentation(repository.current(), []).pills[0];
  try {
    await mkdir(subagents, { recursive: true });
    await f.status("busy");
    await agent(false);
    await repository.refresh();
    expect(pill()).toMatchObject({ phase: "working", backgroundAgentCount: 1 });
    expect(pill()?.mainAgentReady).toBeUndefined();

    // Main flips to idle in metadata while subagent runs -> watcher sets mainAgentReady immediately without Ready.
    await f.status("idle");
    await expect.poll(() => pill()?.mainAgentReady, { interval: 5, timeout: 500 }).toBe(true);
    expect(pill()).toMatchObject({ phase: "working", backgroundAgentCount: 1, mainAgentReady: true });
    expect(pill()?.completionUnseen).toBeUndefined();

    // Main resumes busy in metadata -> watcher clears mainAgentReady immediately.
    await f.status("busy");
    await expect.poll(() => pill()?.mainAgentReady, { interval: 5, timeout: 500 }).toBeUndefined();
    expect(pill()).toMatchObject({ phase: "working", backgroundAgentCount: 1 });

    // Subagent finishes and main becomes idle -> settles cleanly to Ready with no agent flags.
    await agent(true);
    await f.status("idle");
    await expect.poll(() => pill()?.phase, { interval: 5, timeout: 500 }).toBe("ready");
    expect(pill()?.backgroundAgentCount).toBeUndefined();
    expect(pill()?.mainAgentReady).toBeUndefined();
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("observes an exact background worker and job completion without trusting late Stop receipts", async () => {
  const f = await fixture(false, true);
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const phase = () => menuPresentation(repository.current(), []).pills[0]?.phase;
  try {
    await repository.refresh(); expect(phase()).toBe("ready");
    await f.status("busy");
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("working");
    await appendFile(f.transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
      message: { stop_reason: "end_turn" } }) + "\n");
    repository.applyHook({ provider: "claude_code", sessionId: id, cwd: f.cwd,
      event: "Stop", status: "idle", receivedAt: new Date().toISOString() });
    expect(phase()).toBe("working");
    await writeFile(f.jobPath, JSON.stringify({ sessionId: id, cwd: f.cwd, state: "done", updatedAt: new Date().toISOString() }));
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("ready");
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("observes Claude Desktop transcript work, tool progress and current completion without a hook", async () => {
  const f = await fixture(true);
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const append = async (value: unknown) => appendFile(f.transcript, JSON.stringify(value) + "\n");
  const phase = () => menuPresentation(repository.current(), []).pills[0]?.phase;
  try {
    await repository.refresh(); expect(phase()).toBe("ready");
    await append({ type: "user", timestamp: new Date().toISOString(), message: { content: "Fixture" } });
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("working");
    await append({ type: "assistant", timestamp: new Date().toISOString(), message: { stop_reason: "tool_use" } });
    await expect.poll(() => repository.current().sessions[0]?.sessionState?.turn,
      { interval: 5, timeout: 300 }).toBe("working");
    await append({ type: "assistant", timestamp: new Date().toISOString(), message: { stop_reason: "end_turn" } });
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("ready");
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("does not publish an old idle file read after discovery has verified newer busy metadata", async () => {
  const f = await fixture();
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const originalRead = f.environment.read.bind(f.environment);
  // Control only the external notification in this ordering test. Other
  // tests and the native cohorts exercise the real filesystem watcher.
  let metadataChanged = () => {};
  f.environment.watchLifecycleFile = (file, changed) => {
    if (file === f.metadata) metadataChanged = changed;
    return () => {};
  };
  let hold = false;
  let didEnter = false;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.environment.read = async (file, maxBytes) => {
    const raw = await originalRead(file, maxBytes);
    if (file === f.metadata && hold) { hold = false; didEnter = true; entered(); await gate; }
    return raw;
  };
  try {
    await repository.refresh();
    await f.status("busy");
    metadataChanged();
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("working");
    hold = true; await f.status("idle");
    metadataChanged();
    await expect.poll(() => didEnter, { interval: 5, timeout: 500 }).toBe(true);
    await started;
    await f.status("busy"); await repository.refresh();
    const phases: string[] = [];
    repository.subscribe(snapshot => phases.push(snapshot.sessions[0]?.section ?? "missing"));
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(phases).not.toContain("ready");
    expect(repository.current().sessions[0]?.section).toBe("working");
  } finally { release(); await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("accepts a current background completion when its idle metadata is written just afterward", async () => {
  const f = await fixture(false, true);
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  try {
    await repository.refresh(); await f.status("busy");
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("working");
    await new Promise(resolve => setTimeout(resolve, 15));
    const completion = new Date().toISOString();
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.status("idle");
    await writeFile(f.jobPath, JSON.stringify({ sessionId: id, cwd: f.cwd, state: "done", updatedAt: completion }));
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("ready");
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("keeps a successfully opened observed Claude completion acknowledged through reconciliation", async () => {
  const f = await fixture();
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  repository.setControls({ focus: async () => {} });
  try {
    await repository.refresh(); await f.status("busy");
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("working");
    await appendFile(f.transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
      message: { stop_reason: "end_turn" } }) + "\n");
    await f.status("idle");
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("ready");
    expect(repository.current().sessions[0]?.completionUnseen).toBe(true);
    expect(await repository.focusSession(id)).toBeUndefined();
    expect(repository.current().sessions[0]?.completionUnseen).not.toBe(true);
    await repository.refresh();
    expect(repository.current().sessions[0]?.completionUnseen).not.toBe(true);
    await f.status("busy");
    await expect.poll(() => repository.current().sessions[0]?.section, { interval: 5, timeout: 300 }).toBe("working");
    await f.status("idle");
    await expect.poll(() => repository.current().sessions[0]?.completionUnseen,
      { interval: 5, timeout: 300 }).toBe(true);
    await repository.focusSession(id);
    await repository.refresh();
    expect(repository.current().sessions[0]?.completionUnseen).not.toBe(true);
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});

it("keeps healthy metadata observation when an optional transcript disappears and rebinds on recovery", async () => {
  const f = await fixture();
  const watch = f.environment.watchLifecycleFile.bind(f.environment);
  let loseTranscript!: () => void;
  f.environment.watchLifecycleFile = (file, changed, unavailable) => {
    const stop = watch(file, changed, unavailable);
    if (file === f.transcript) loseTranscript = () => { stop(); unavailable?.(); };
    return stop;
  };
  const repository = new SessionRepository([new ClaudeProvider(f.environment)]);
  const phase = () => menuPresentation(repository.current(), []).pills[0]?.phase;
  try {
    await repository.refresh();
    loseTranscript();
    await rm(f.transcript);
    await new Promise(resolve => setTimeout(resolve, 250));
    await f.status("busy");
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("working");
    await writeFile(f.transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
      message: { stop_reason: "end_turn" } }) + "\n");
    await repository.refresh();
    await f.status("idle");
    await expect.poll(phase, { interval: 5, timeout: 300 }).toBe("ready");
  } finally { await repository.close(); await rm(f.root, { recursive: true, force: true }); }
});
