import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { hookEventSchema, sessionLifecyclePresentation } from "@agent-visor/protocol";
import { startHookSocket, type RunningHookSocket } from "./hook-socket.js";
import { SessionRepository } from "./sessions.js";

let root: string | undefined;
let running: RunningHookSocket | undefined;
const hooks = new Set<ChildProcess>();

afterEach(async () => {
  for (const hook of hooks) hook.kill();
  hooks.clear();
  await running?.close();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  running = undefined;
});

describe("hook socket", () => {
  it("downgrades a disconnected hook question to last-known attention", () => {
    const repository = new SessionRepository([]);
    const receivedAt = new Date().toISOString();
    repository.applyHook({
      sessionId: "claude-question-disconnected",
      cwd: "/Users/me/Codes/agent-visor",
      provider: "claude_code",
      tty: "/dev/ttys001",
      event: "PreToolUse",
      status: "waiting_for_approval",
      expectsResponse: true,
      receivedAt,
      tool: "AskUserQuestion",
      toolUseId: "question-1",
      toolInput: { questions: [{ question: "Continue?" }] },
    });

    expect(repository.current().sessions[0]).toMatchObject({
      attention: { kind: "question", evidence: "current", observedAt: receivedAt },
    });
    const unregister = repository.registerHookResponder(
      "claude-question-disconnected", "question-1", () => undefined,
    );
    unregister();

    const snapshot = repository.current();
    expect(snapshot.sessions[0]).toMatchObject({
      attention: { kind: "question", evidence: "last_known", observedAt: receivedAt },
    });
    expect(sessionLifecyclePresentation(snapshot.sessions[0]!)).toMatchObject({
      status: "unavailable", label: "Status unavailable", tone: "neutral",
      attention: { evidence: "last_known", label: "Last known: Needs you", tone: "neutral" },
    });
  });

  it("answers the real Claude PreToolUse question in bypass mode after sibling activity", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    const output = pythonHook(socketPath, {
      session_id: "claude-question", cwd: root, hook_event_name: "PreToolUse",
      permission_mode: "bypassPermissions", tool_name: "AskUserQuestion", tool_use_id: "question-1",
      tool_input: { questions: [{ question: "Which strategy?", options: [{ label: "Minimal" }] }] },
    });
    await expect.poll(() => repository.pendingAction("claude-question")?.type).toBe("question");
    await send(socketPath, {
      session_id: "claude-question", cwd: root, event: "PostToolUse", status: "processing",
      agent: "claude", tty: "/dev/ttys999", tool: "Read", tool_use_id: "sibling",
    });
    expect(repository.current().sessions[0]?.section).toBe("needs_you");
    expect(await repository.respondToPendingAction({ sessionId: "claude-question",
      toolUseId: "question-1", decision: "allow" })).toMatch(/answer/i);
    expect(await repository.respondToPendingAction({
      sessionId: "claude-question",
      toolUseId: "question-1", decision: "answer", answers: { "Which strategy?": "Minimal" },
    })).toBeUndefined();
    expect(JSON.parse(await output)).toMatchObject({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "allow",
      updatedInput: { questions: [{ question: "Which strategy?" }], answers: { "Which strategy?": "Minimal" } },
    } });
    expect(repository.pendingAction("claude-question")).toBeUndefined();
  });
  it("validates a provider event and updates session state", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });

    await send(socketPath, {
      session_id: "auggie-1",
      cwd: "/Users/me/Codes/agent-visor",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      agent: "auggie",
    });

    await expect.poll(() => repository.current().sessions.length).toBe(1);
    expect(repository.current().sessions[0]).toMatchObject({
      id: "auggie-1",
      source: "Auggie",
      section: "needs_you",
    });
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  });

  it("delivers a Claude answer larger than one socket read", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    const output = pythonHook(socketPath, { session_id: "large-answer", cwd: root, hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion", tool_use_id: "large", tool_input: { questions: [{ question: "Explain", options: [] }] } });
    await expect.poll(() => repository.pendingAction("large-answer")?.type).toBe("question");
    const answer = "a".repeat(9000);
    expect(await repository.respondToPendingAction({ sessionId: "large-answer",
      toolUseId: "large", decision: "answer", answers: { Explain: answer } })).toBeUndefined();
    expect(JSON.parse(await output).hookSpecificOutput.updatedInput.answers.Explain).toBe(answer);
  });

  it("correlates the real PermissionRequest without an ID only to an exact unique PreToolUse", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    await pythonHook(socketPath, { session_id: "permission", cwd: root, hook_event_name: "PreToolUse",
      tool_name: "Bash", tool_use_id: "exact", tool_input: { command: "true" } });
    const output = pythonHook(socketPath, { session_id: "permission", cwd: root, hook_event_name: "PermissionRequest",
      tool_name: "Bash", tool_input: { command: "true" } });
    await expect.poll(() => repository.pendingAction("permission")?.toolUseId).toBe("exact");
    expect(await repository.respondToPendingAction({ sessionId: "permission",
      toolUseId: "exact", decision: "allow" })).toBeUndefined();
    expect(JSON.parse(await output)).toMatchObject({ hookSpecificOutput: { decision: { behavior: "allow" } } });
    // A consumed match, another session, or ambiguous identical calls must
    // fall back to Claude; none may borrow the old response authority.
    expect(await pythonHook(socketPath, { session_id: "permission", cwd: root, hook_event_name: "PermissionRequest",
      tool_name: "Bash", tool_input: { command: "true" } })).toBe("");
    for (const tool_use_id of ["first", "second"]) await pythonHook(socketPath, {
      session_id: "ambiguous", cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id,
      tool_input: { command: "true" },
    });
    expect(await pythonHook(socketPath, { session_id: "ambiguous", cwd: root, hook_event_name: "PermissionRequest",
      tool_name: "Bash", tool_input: { command: "true" } })).toBe("");
    expect(repository.pendingAction("ambiguous")).toBeUndefined();
  });

  it("keeps Claude permission sockets open for in-app approval responses", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    const response = new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(socketPath, () => socket.write(JSON.stringify({
        session_id: "claude-1",
        cwd: "/Users/me/Codes/agent-visor",
        event: "PermissionRequest",
        status: "waiting_for_approval",
        agent: "claude",
        tool: "Bash",
        tool_use_id: "tool-1",
        tool_input: { command: "npm test" },
        permission_suggestions: [{ type: "addRules", rules: ["npm test"] }],
      })));
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.once("error", reject);
    });

    await expect.poll(() => repository.pendingAction("claude-1"))
      .toMatchObject({ type: "approval", toolUseId: "tool-1", canPersist: true });
    const error = await repository.respondToPendingAction({
      sessionId: "claude-1",
      toolUseId: "tool-1",
      decision: "allow_always",
    });

    expect(error).toBeUndefined();
    expect(JSON.parse(await response)).toEqual({
      decision: "allow",
      updated_permissions: [{ type: "addRules", rules: ["npm test"] }],
    });
  });

  it("removes a Claude approval when its response socket disconnects", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    const socket = net.createConnection(socketPath, () => socket.write(JSON.stringify({
      session_id: "claude-disconnected",
      cwd: "/Users/me/Codes/agent-visor",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      agent: "claude",
      pid: 42,
      tty: "/dev/ttys001",
      tool: "Bash",
      tool_use_id: "tool-disconnected",
      tool_input: { command: "npm test" },
    })));

    await expect.poll(() => repository.current().sessions[0]?.section).toBe("needs_you");
    socket.destroy();

    await expect.poll(() => repository.current().sessions).toEqual([]);
  });

  it("does not unlink an active hook owner", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });

    await expect(startHookSocket({ socketPath, repository })).rejects.toThrow(
      "Hook socket is already active",
    );
    await send(socketPath, {
      session_id: "pi-1",
      cwd: "/Users/me/Codes/agent-visor",
      event: "Stop",
      status: "idle",
      agent: "pi",
    });

    await expect.poll(() => repository.hookRecord("pi-1")?.event).toBe("Stop");
  });

  it("drops malformed and oversized events", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository, maxPayloadBytes: 64 });

    await sendRaw(socketPath, Buffer.from("not-json"));
    await sendRaw(socketPath, Buffer.alloc(65, "x"));

    expect(repository.current().sessions).toEqual([]);
  });

  it("accepts hook events without cwd and omits the cwd property while dropping empty cwd", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });

    await send(socketPath, {
      session_id: "empty-cwd",
      cwd: "",
      event: "Stop",
      status: "idle",
      agent: "auggie",
    });
    await send(socketPath, {
      session_id: "personal-1",
      event: "Stop",
      status: "idle",
      agent: "auggie",
    });

    await expect.poll(() => repository.hookRecord("personal-1")?.event).toBe("Stop");
    const record = repository.hookRecord("personal-1");
    expect(record).toBeDefined();
    expect("cwd" in record!).toBe(false);
    expect(repository.hookRecord("empty-cwd")).toBeUndefined();
    const published = repository.current().sessions.find((session) => session.id === "personal-1");
    expect(published).toBeDefined();
    expect("cwd" in published!).toBe(false);
    expect("project" in published!).toBe(false);
  });

  it("runs the real Antigravity Python hook script across lifecycle, ask_question, and Stop outcomes with strict protojson stdout", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-ag-hooks-"));
    const socketPath = path.join(root, "hooks.sock");
    const receivedRaw: Record<string, unknown>[] = [];
    const rawServer = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () => {
        receivedRaw.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      });
    });
    await new Promise<void>((resolve, reject) => {
      rawServer.once("listening", resolve);
      rawServer.once("error", reject);
      rawServer.listen(socketPath);
    });

    try {
      const startOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-personal",
        hookEventName: "SessionStart",
        workspacePaths: [],
      });
      expect(startOut.stdout.trim()).toBe("{}");
      expect(startOut.stderr).toBe("");

      const preInvOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "PreInvocation",
        workspacePaths: ["/Users/me/Code/agent-visor"],
        transcriptPath: "/Users/me/.gemini/antigravity/brain/ag-work/transcript.jsonl",
      });
      expect(preInvOut.stdout.trim()).toBe("{}");

      const preToolOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "PreToolUse",
        cwd: "/Users/me/Code/agent-visor",
        toolCall: { id: "tc-1", name: "run_command", args: { command: "npm test" } },
      });
      expect(preToolOut.stdout.trim()).toBe("{}");

      const askOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "PreToolUse",
        cwd: "/Users/me/Code/agent-visor",
        toolCall: { id: "tc-2", name: "ask_question", args: { question: "Ship?" } },
      });
      expect(askOut.stdout.trim()).toBe("{}");

      const postToolOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "PostToolUse",
        cwd: "/Users/me/Code/agent-visor",
        toolCall: { id: "tc-2", name: "ask_question", args: {} },
      });
      expect(postToolOut.stdout.trim()).toBe("{}");

      const stopNormalOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
      });
      expect(stopNormalOut.stdout.trim()).toBe('{"decision":"allow"}');

      const stopCanceledOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "Stop",
        terminationReason: "EXECUTOR_TERMINATION_REASON_USER_CANCELED",
      });
      expect(stopCanceledOut.stdout.trim()).toBe('{"decision":"allow"}');

      const stopErrorOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "Stop",
        terminationReason: "ERROR",
        error: "Rate limit exceeded",
      });
      expect(stopErrorOut.stdout.trim()).toBe('{"decision":"allow"}');

      const stopBudgetOut = await antigravityPythonHook(socketPath, {
        conversationId: "ag-work",
        hookEventName: "Stop",
        terminationReason: "EXECUTOR_TERMINATION_REASON_MAX_TOKEN_BUDGET_EXCEEDED",
        error: "x".repeat(2_000),
      });
      expect(stopBudgetOut.stdout.trim()).toBe('{"decision":"allow"}');

      await expect.poll(() => receivedRaw.length).toBe(9);
      for (const payload of receivedRaw) {
        expect(hookEventSchema.strict().safeParse(payload).success).toBe(true);
      }

      expect(receivedRaw[0]).toEqual({
        agent: "antigravity",
        session_id: "ag-personal",
        event: "SessionStart",
        status: "idle",
      });
      expect(receivedRaw[1]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        cwd: "/Users/me/Code/agent-visor",
        session_file: "/Users/me/.gemini/antigravity/brain/ag-work/transcript.jsonl",
        event: "PreInvocation",
        status: "processing",
      });
      expect(receivedRaw[2]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        cwd: "/Users/me/Code/agent-visor",
        event: "PreToolUse",
        status: "running_tool",
        tool: "run_command",
      });
      expect(receivedRaw[3]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        cwd: "/Users/me/Code/agent-visor",
        event: "PreToolUse",
        status: "waiting_for_input",
        tool: "ask_question",
      });
      expect(receivedRaw[4]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        cwd: "/Users/me/Code/agent-visor",
        event: "PostToolUse",
        status: "processing",
        tool: "ask_question",
      });
      expect(receivedRaw[5]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        event: "Stop",
        status: "idle",
      });
      expect(receivedRaw[6]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        event: "Stop",
        status: "idle",
      });
      expect(receivedRaw[7]).toEqual({
        agent: "antigravity",
        session_id: "ag-work",
        event: "StopFailure",
        status: "error",
        message: "Rate limit exceeded",
      });
      expect(receivedRaw[8]).toMatchObject({
        agent: "antigravity",
        session_id: "ag-work",
        event: "StopFailure",
        status: "error",
      });
      expect((receivedRaw[8]!.message as string).length).toBeLessThanOrEqual(1_024);
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });

  it("delivers Antigravity hook script payloads to startHookSocket as fire-and-forget and exits cleanly offline or on malformed stdin", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-ag-offline-"));
    const missingSocket = path.join(root, "does-not-exist.sock");

    const offlineStart = Date.now();
    const offlinePre = await antigravityPythonHook(missingSocket, {
      conversationId: "ag-offline",
      hookEventName: "PreInvocation",
    });
    const offlineStop = await antigravityPythonHook(missingSocket, {
      conversationId: "ag-offline",
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
    });
    expect(Date.now() - offlineStart).toBeLessThan(2_000);
    expect(offlinePre.stdout.trim()).toBe("{}");
    expect(offlinePre.stderr).toBe("");
    expect(offlineStop.stdout.trim()).toBe('{"decision":"allow"}');
    expect(offlineStop.stderr).toBe("");

    const malformed = await antigravityPythonHookRaw(missingSocket, "{not-valid-json");
    expect(malformed.stdout.trim()).toBe("{}");
    expect(malformed.stderr).toBe("");

    const socketPath = path.join(root, "live.sock");
    const repository = new SessionRepository([]);
    running = await startHookSocket({ socketPath, repository });
    const liveOut = await antigravityPythonHook(socketPath, {
      conversationId: "ag-live",
      hookEventName: "PreToolUse",
      toolCall: { name: "ask_question" },
    });
    expect(liveOut.stdout.trim()).toBe("{}");
    await expect.poll(() => repository.hookRecord("ag-live")).toMatchObject({
      provider: "antigravity",
      event: "PreToolUse",
      status: "waiting_for_input",
      tool: "ask_question",
      expectsResponse: false,
    });
    expect(repository.pendingAction("ag-live")).toBeUndefined();
  });
});

function antigravityPythonHook(
  socketPath: string,
  input: unknown,
): Promise<{ stdout: string; stderr: string }> {
  return antigravityPythonHookRaw(socketPath, JSON.stringify(input));
}

function antigravityPythonHookRaw(
  socketPath: string,
  stdin: string,
): Promise<{ stdout: string; stderr: string }> {
  const scriptPath = path.resolve("../../AgentVisor/Resources/agent-visor-antigravity-state.py");
  const child = spawn("python3", [scriptPath], {
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
      AGENT_VISOR_HOOK_SOCKET: socketPath,
    },
  });
  hooks.add(child);
  child.stdin!.end(stdin);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (value) => { stdout += value; });
  child.stderr!.on("data", (value) => { stderr += value; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      hooks.delete(child);
      code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`Antigravity hook exited ${code}: ${stderr}`));
    });
  });
}

function pythonHook(socketPath: string, input: unknown): Promise<string> {
  const child = spawn("python3", ["-c", `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("hook", sys.argv[1])
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)
hook.SOCKET_PATH = sys.argv[2]
hook.DECISION_TIMEOUT = 3
hook.get_tty = lambda: "/dev/ttys999"
hook.main()
`, path.resolve("../../AgentVisor/Resources/agent-visor-state.py"), socketPath]);
  hooks.add(child);
  child.stdin!.end(JSON.stringify(input));
  let output = "";
  child.stdout!.on("data", (value) => { output += value; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => { hooks.delete(child); code === 0 ? resolve(output) : reject(new Error(`Hook exited ${code}`)); });
  });
}

async function send(socketPath: string, value: unknown): Promise<void> {
  await sendRaw(socketPath, Buffer.from(JSON.stringify(value)));
}

async function sendRaw(socketPath: string, value: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(socketPath, () => socket.end(value));
    socket.once("close", () => resolve());
    socket.once("error", reject);
  });
}
