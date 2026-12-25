import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NATIVE_HELPER_MAX_FRAME_BYTES, type SessionSnapshot } from "@agent-visor/protocol";
import { NavigationDiagnostics } from "./navigation-diagnostics.js";
import { activateMenuPill } from "./menu.js";
import { NativeHelperProcess, type NativeHelperEvent } from "./native-helper.js";

const launch = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: launch.spawn }));

type Request = { version: number; id: string; method: string; params?: unknown };
const target = { pid: 42, bundleIdentifier: "com.anthropic.claudefordesktop" };
const greeting: SessionSnapshot = {
  type: "session_snapshot", revision: 1, sessions: [{
    id: "greeting", title: "Greeting", subtitle: "Agent is working", source: "Claude Code",
    project: "Codes", owner: "Claude", cwd: "/repo", section: "working",
    updatedAt: "2026-09-09T20:00:00.000Z", canOpenOwner: true
  }],
};

function frame(value: unknown): Buffer {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4); header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function accepted(request: Request) {
  return { version: 1, id: request.id, ok: true, result: { type: "accepted" } };
}

describe("native helper framed connection", () => {
  let dataRoot: string;
  let helper: NativeHelperProcess | undefined;
  let server: net.Server;
  let peer: Socket;
  let requests: Request[];
  let respond: (request: Request) => void;

  beforeEach(async () => {
    dataRoot = await mkdtemp(path.join(os.tmpdir(), "av-helper-test-"));
    vi.stubEnv("AGENT_VISOR_DATA_DIR", dataRoot);
    requests = [];
    respond = request => peer.write(frame(accepted(request)));
    launch.spawn.mockImplementation((_executable, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null, signalCode: null as string | null,
        stderr: new EventEmitter(),
        kill: vi.fn(() => { child.signalCode = "SIGTERM"; child.emit("exit"); return true; }),
      });
      server = net.createServer(socket => {
        peer = socket;
        let buffer = Buffer.alloc(0);
        socket.on("data", data => {
          buffer = Buffer.concat([buffer, data]);
          while (buffer.length >= 4 && buffer.length >= buffer.readUInt32BE(0) + 4) {
            const size = buffer.readUInt32BE(0);
            const request = JSON.parse(buffer.subarray(4, size + 4).toString()) as Request;
            buffer = buffer.subarray(size + 4);
            requests.push(request); respond(request);
          }
        });
        socket.on("error", () => undefined);
        socket.on("close", () => { child.exitCode = 0; child.emit("exit", 0); });
      });
      server.listen(args[args.indexOf("--socket") + 1]);
      return child;
    });
  });

  afterEach(async () => {
    respond = request => peer.write(frame(accepted(request)));
    await helper?.close().catch(() => undefined);
    peer?.destroy();
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("writes title-free window evidence on the failed pill click", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const diagnostics = new NavigationDiagnostics(dataRoot);
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const windowEvidence = { verificationStage: "initial_binding", windowReads: 14, waitedMs: 2410, slowestReadMs: 121,
      windows: [{ titleError: -25204, titleLength: 0, hasWorkspaceName: false, titleMatches: false }] };
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: false, error: {
      code: "failed", reason: "cursor_window_unreadable", message: "Cursor didn’t respond in time.",
      windowEvidence,
    } }));
    await expect(diagnostics.run(sessionId, "standard", () => helper!.focusCursorClaudeTab({
      pid: 7, workerPID: 42, processStartToken: "fixture", cwd: "/fixture/Codes", workspace: "/fixture/Codes",
      group: 1, index: 1, count: 14, title: "ibm-support", sessionId,
    }))).rejects.toThrow();
    await diagnostics.flush();
    const log = await readFile(path.join(dataRoot, "diagnostics/pill-navigation.jsonl"), "utf8");
    const records = log.trim().split("\n").map(line => JSON.parse(line));
    expect(records.find(record => record.stage === "helper_response")).toMatchObject({
      clickId: records[0].clickId, requestId: requests[0].id, method: "focus_cursor_claude_tab",
      outcome: "failed", reason: "cursor_window_unreadable", windowEvidence,
    });
    expect(log).not.toContain("ibm-support");
    expect(log).not.toContain(sessionId);
  });

  it("writes title-free tab-hit evidence when the helper could not click the tab", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const diagnostics = new NavigationDiagnostics(dataRoot);
    const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const tabHitEvidence = {
      step: "hit_missed", tabFrame: { x: 619, y: -1375, width: 135, height: 35 }, hitChecks: 17,
      lastHit: { owner: "other_app", ownerBundleId: "com.anthropic.claudefordesktop", role: "AXGroup",
        stoppedRole: "AXWebArea", depth: 3, durationMs: 9 },
      slowestHitMs: 121, elapsedMs: 1017,
    };
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: false, error: {
      code: "failed", reason: "cursor_tab_hit_unavailable",
      message: "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor.", tabHitEvidence,
    } }));
    await expect(diagnostics.run(sessionId, "standard", () => helper!.focusCursorClaudeTab({
      pid: 7, workerPID: 42, processStartToken: "fixture", cwd: "/fixture/Codes", workspace: "/fixture/Codes",
      group: 1, index: 6, count: 14, title: "swapnil-pr-review", sessionId,
    }))).rejects.toThrow();
    await diagnostics.flush();
    const log = await readFile(path.join(dataRoot, "diagnostics/pill-navigation.jsonl"), "utf8");
    const records = log.trim().split("\n").map(line => JSON.parse(line));
    expect(records.find(record => record.stage === "helper_response")).toMatchObject({
      outcome: "failed", reason: "cursor_tab_hit_unavailable", tabHitEvidence,
    });
    expect(log).not.toContain("swapnil-pr-review");
    expect(log).not.toContain(sessionId);
  });

  it("writes title-free tab-strip evidence when the helper could not read the tab strip", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const diagnostics = new NavigationDiagnostics(dataRoot);
    const sessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const tabStripEvidence = {
      stage: "revalidation", reads: 9, reusedBinding: true, groupCount: 1,
      groups: [{ children: 14, nonTabs: 0, unlabeled: 1, withoutGroup: 0, otherGroup: 0, titleMatches: 1 }],
      readErrors: [{ code: -25204, count: 1 }], elapsedMs: 612,
    };
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: false, error: {
      code: "failed", reason: "cursor_tab_group_missing",
      message: "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor.", tabStripEvidence,
    } }));
    await expect(diagnostics.run(sessionId, "standard", () => helper!.focusCursorClaudeTab({
      pid: 7, workerPID: 42, processStartToken: "fixture", cwd: "/fixture/Codes", workspace: "/fixture/Codes",
      group: 1, index: 0, count: 14, title: "aif-on-call", sessionId,
    }))).rejects.toThrow();
    await diagnostics.flush();
    const log = await readFile(path.join(dataRoot, "diagnostics/pill-navigation.jsonl"), "utf8");
    const records = log.trim().split("\n").map(line => JSON.parse(line));
    expect(records.find(record => record.stage === "helper_response")).toMatchObject({
      outcome: "failed", reason: "cursor_tab_group_missing", tabStripEvidence,
    });
    expect(log).not.toContain("aif-on-call");
    expect(log).not.toContain(sessionId);
  });

  it("logs which transient Cursor failures the helper retried past, on success and on failure", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const diagnostics = new NavigationDiagnostics(dataRoot);
    const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const target = {
      pid: 7, workerPID: 42, processStartToken: "fixture", cwd: "/fixture/Codes", workspace: "/fixture/Codes",
      group: 1, index: 0, count: 14, title: "aif-on-call", sessionId,
    };
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: true,
      result: { type: "accepted", retriedAfter: ["cursor_selection_unconfirmed"] } }));
    await diagnostics.run(sessionId, "standard", () => helper!.focusCursorClaudeTab(target));
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: false, error: {
      code: "failed", reason: "cursor_selection_unconfirmed",
      message: "Agent Visor couldn’t verify selection of this Claude Code tab in Cursor.",
      retriedAfter: ["cursor_tab_hit_unavailable", "activation_failed"],
    } }));
    await expect(diagnostics.run(sessionId, "standard", () => helper!.focusCursorClaudeTab(target))).rejects.toThrow();
    await diagnostics.flush();
    const log = await readFile(path.join(dataRoot, "diagnostics/pill-navigation.jsonl"), "utf8");
    const responses = log.trim().split("\n").map(line => JSON.parse(line))
      .filter(record => record.stage === "helper_response");
    expect(responses).toMatchObject([
      { outcome: "accepted", retriedAfter: ["cursor_selection_unconfirmed"] },
      { outcome: "failed", reason: "cursor_selection_unconfirmed",
        retriedAfter: ["cursor_tab_hit_unavailable", "activation_failed"] },
    ]);
    expect(log).not.toContain("aif-on-call");
  });

  it("allows an Antigravity sidebar scan, delayed retry and verified reply beyond three seconds", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const received = Promise.withResolvers<Request>();
    respond = request => received.resolve(request);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = helper.focusAntigravityConversation({
        pid: 7, bundleIdentifier: "com.google.antigravity", conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }).then(() => "verified", error => error.message);
      const request = await received.promise;
      await vi.advanceTimersByTimeAsync(3_500);
      peer.write(frame(accepted(request)));
      expect(await pending).toBe("verified");
      expect(requests).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("waits for a Cursor tab focus that needed several attempts", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const received = Promise.withResolvers<Request>();
    respond = request => received.resolve(request);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = helper.focusCursorClaudeTab({
        pid: 7, workerPID: 42, processStartToken: "fixture", cwd: "/fixture", workspace: "/fixture",
        group: 1, index: 0, count: 1, title: "Retried tab", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }).then(() => "focused", error => error.message);
      const request = await received.promise;
      await vi.advanceTimersByTimeAsync(9_000);
      peer.write(frame({ ...accepted(request), result: { type: "accepted", retriedAfter: ["activation_failed"] } }));
      expect(await pending).toBe("focused");
    } finally { vi.useRealTimers(); }
  });

  it("delivers a Cursor input-focus reply after the ordinary helper deadline", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    const received = Promise.withResolvers<Request>();
    respond = request => received.resolve(request);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = helper.focusCursorClaudeTab({
        pid: 7, restored: true, processStartToken: "cursor", cwd: "/fixture", workspace: "/fixture",
        group: 1, index: 0, count: 1, title: "Restored tab", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      }).then(() => "focused", error => error.message);
      const request = await received.promise;
      await vi.advanceTimersByTimeAsync(3_500);
      peer.write(frame(accepted(request)));
      expect(await pending).toBe("focused");
      expect(requests).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("inspects footer evidence only for catalog names currently present in Ghostty", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => {});
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: true,
      result: { type: "ghostty_terminal_views", views: [
        { applicationPID: 7, processStartToken: "instance", terminalId: "claude",
          title: "ccx-thinking-block-sneha", cwd: "/repo",
          ...(request.params ? { viewMode: "conversation" } : {}) },
        { applicationPID: 7, processStartToken: "instance", terminalId: "shell", title: "private-shell", cwd: "/other" },
      ] } }));
    const views = await helper.ghosttyTerminalViews(["ccx-thinking-block-sneha", "not-open"]);
    expect(views[0]?.viewMode).toBe("conversation");
    expect(requests.map(r => r.params)).toEqual([undefined, { conversationTitles: ["ccx-thinking-block-sneha"] }]);
    requests = [];
    await helper.ghosttyTerminalViews(["not-open"]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.params).toBeUndefined();
  });

  it("opens a later native pill after a malformed reply, without an app-launch fallback", async () => {
    const effects: unknown[] = [];
    let activation: Promise<void> | undefined;
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", event => {
      if (event.event !== "activate_pill") return;
      activation = activateMenuPill(event, {
        current: () => greeting,
        focusSession: async () => {
          try { await helper!.focus(target); return undefined; }
          catch (error) { return (error as Error).message; }
        },
      }, effect => effects.push(effect));
    });
    respond = request => peer.write(frame(request.method === "accessibility_status"
      ? { version: 1, id: request.id, ok: true, result: { type: "accessibility_status", trusted: "invalid" } }
      : accepted(request)));
    await expect(helper.accessibilityStatus()).rejects.toThrow("invalid response");
    peer.write(frame({ version: 1, type: "event", event: "activate_pill", sessionId: "greeting" }));
    await vi.waitFor(() => expect(activation).toBeDefined());
    await activation;
    expect(effects).toEqual([]);
    expect(requests.filter(request => request.method === "focus")).toEqual([
      expect.objectContaining({ params: { target } }),
    ]);
    expect(helper.isAvailable()).toBe(true);
  });

  it("rejects only the matching invalid reply and keeps a coalesced concurrent reply", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => undefined);
    respond = () => {
      if (requests.length !== 2) return;
      peer.write(Buffer.concat([
        frame({ version: 1, id: requests[0].id, ok: true, result: { type: "unexpected" } }),
        frame(accepted(requests[1])),
      ]));
    };
    const outcomes = await Promise.allSettled([helper.requestAccessibility(), helper.focus(target)]);
    expect(outcomes.map(outcome => outcome.status)).toEqual(["rejected", "fulfilled"]);
  });

  it("discards an invalid event and parses the following fragmented event", async () => {
    const events: NativeHelperEvent[] = [];
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", event => events.push(event));
    const valid = frame({ version: 1, type: "event", event: "activate_pill", sessionId: "greeting" });
    peer.write(Buffer.concat([frame({ version: 1, type: "event", event: "activate_pill", sessionId: null }), valid.subarray(0, 6)]));
    peer.write(valid.subarray(6));
    await vi.waitFor(() => expect(events).toEqual([{ version: 1, type: "event", event: "activate_pill", sessionId: "greeting" }]));
    await expect(helper.focus(target)).resolves.toBeUndefined();
  });

  it("fails an uncorrelatable reply once and never replays the request", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => undefined);
    respond = request => peer.write(request.method === "focus_terminal" ? frame(Buffer.from("{invalid")) : frame(accepted(request)));
    await expect(helper.focusTerminal({ application: "Terminal", tty: "ttys001", cwd: "/repo" })).rejects.toThrow("invalid JSON");
    await expect(helper.focus(target)).resolves.toBeUndefined();
    expect(requests.filter(request => request.method === "focus_terminal")).toHaveLength(1);
  });

  it("saves the first bounded diagnostic without payload strings or identifiers", async () => {
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", () => undefined);
    const secret = "PRIVATE_SESSION_TEXT_AND_TOKEN";
    respond = request => peer.write(frame({ version: 1, id: request.id, ok: true,
      result: { type: "accessibility_status", trusted: secret }, [secret]: secret.repeat(1000) }));
    await expect(helper.accessibilityStatus()).rejects.toThrow("invalid response");
    const diagnosticPath = path.join(dataRoot, "diagnostics", "native-helper-protocol-error.json");
    let first = "";
    await vi.waitFor(async () => { first = await readFile(diagnosticPath, "utf8"); expect(JSON.parse(first).kind).toBe("invalid_response"); });
    expect(first).not.toContain(secret);
    expect(first).not.toContain(requests[0].id);
    expect(Buffer.byteLength(first)).toBeLessThan(16_384);
    expect(first).toContain("trusted");
    respond = request => peer.write(frame({ version: 99, id: request.id, ok: true, result: { type: "accepted" } }));
    await expect(helper.focus(target)).rejects.toThrow("invalid response");
    expect(await readFile(diagnosticPath, "utf8")).toBe(first);
  });

  it("keeps oversized framing fatal and stops forwarding later events", async () => {
    const events: NativeHelperEvent[] = [];
    helper = await NativeHelperProcess.start("/fixture/Helper.app/Contents/MacOS/helper", event => events.push(event));
    respond = () => { const header = Buffer.alloc(4); header.writeUInt32BE(NATIVE_HELPER_MAX_FRAME_BYTES + 1); peer.write(header); };
    await expect(helper.focus(target)).rejects.toThrow("oversized frame");
    expect(helper.isAvailable()).toBe(false);
    await expect(helper.focus(target)).rejects.toThrow("oversized frame");
    expect(requests).toHaveLength(1);
    expect(events).toEqual([]);
  });
});
