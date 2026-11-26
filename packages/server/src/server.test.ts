import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { serverMessageSchema } from "@agent-visor/protocol";
import { fixtureSnapshot } from "./fixture.js";
import { startServer, type RunningServer } from "./server.js";
import { SessionRepository, type ProviderAdapter } from "./sessions.js";
import { NavigationDiagnostics } from "./navigation-diagnostics.js";

const token = "test-token-with-at-least-thirty-two-characters";
let running: RunningServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

describe("Agent Visor daemon", () => {
  it("traces a Sessions-window focus request without logging its error text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "visor-focus-"));
    const navigationDiagnostics = new NavigationDiagnostics(root);
    const source = { current: () => fixtureSnapshot, subscribe: () => () => {}, focusSession: async () => "private error" };
    running = await startServer({ port: 0, source, token, navigationDiagnostics });
    const socket = new WebSocket(running.url);
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      const response = new Promise(resolve => socket.once("message", resolve));
      socket.send(JSON.stringify({ type: "focus_session", id: "focus", sessionId: "private-id" }));
      await response;
      await navigationDiagnostics.flush();
      const text = await readFile(path.join(root, "diagnostics/pill-navigation.jsonl"), "utf8");
      const records = text.trim().split("\n").map(line => JSON.parse(line));
      expect(records.map(record => [record.origin, record.stage])).toEqual([["sessions", "received"], ["sessions", "failed"]]);
      expect(text).not.toContain("private");
    } finally { socket.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("ignores the retired detection retry request without focusing or refreshing", async () => {
    const source = {
      current: () => fixtureSnapshot,
      subscribe: () => () => undefined,
      focusSession: async () => { throw new Error("Unexpected owner focus"); },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({
      type: "retry_detection", id: "retry-detection-1", sessionId: "unavailable-session",
    }));
    socket.send(JSON.stringify({ type: "health" }));
    await expect.poll(() => messages).toContainEqual({ type: "health", status: "ok" });
    expect(messages).toEqual([{ type: "hello", protocolVersion: 1 }, { type: "health", status: "ok" }]);
    socket.close();
  });

  it("delivers health and one validated session snapshot", async () => {
    running = await startServer({ port: 0, snapshot: fixtureSnapshot, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];

    socket.on("message", (data) => {
      messages.push(serverMessageSchema.parse(JSON.parse(data.toString())));
    });

    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({ type: "health" }));
    socket.send(JSON.stringify({ type: "subscribe_sessions" }));

    await expect.poll(() => messages.length).toBe(3);
    expect(messages).toEqual([
      { type: "hello", protocolVersion: 1 },
      { type: "health", status: "ok" },
      fixtureSnapshot,
    ]);

    socket.close();
  });

  it("serves retained History separately from the ambient snapshot", async () => {
    const calls: Array<{ query?: string; cursor?: string; limit?: number }> = [];
    const historyPage = {
      type: "session_history_page" as const,
      sessions: [{
        ...fixtureSnapshot.sessions[4]!,
        id: "closed-claude",
        source: "Claude Code",
        title: "Closed Claude conversation",
        section: "history" as const,
        ambientEligible: false,
        canOpenOwner: false,
      }],
      total: 1,
    };
    const source = {
      current: () => ({ ...fixtureSnapshot, sessions: [] }),
      subscribe: () => () => undefined,
      historyPage: (query?: string, cursor?: string, limit?: number) => {
        calls.push({ query, cursor, limit });
        return historyPage;
      },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({
      type: "get_session_history",
      id: "history-1",
      query: "closed",
      cursor: "20",
      limit: 10,
    }));
    await expect.poll(() => messages.length).toBe(2);
    expect(messages[1]).toEqual({ ...historyPage, id: "history-1" });
    expect(calls).toEqual([{ query: "closed", cursor: "20", limit: 10 }]);
    socket.close();
  });

  it("routes retained-history removal through the source and returns an action result", async () => {
    const removed: string[] = [];
    const source = {
      current: () => ({ ...fixtureSnapshot, sessions: [] }),
      subscribe: () => () => undefined,
      removeHistorySession: async (sessionId: string) => {
        removed.push(sessionId);
        return undefined;
      },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({
      type: "remove_history_session",
      id: "remove-1",
      sessionId: "closed-claude",
    }));
    await expect.poll(() => messages.length).toBe(2);
    expect(removed).toEqual(["closed-claude"]);
    expect(messages[1]).toEqual({
      type: "history_action_result",
      id: "remove-1",
      action: "remove",
      sessionId: "closed-claude",
      ok: true,
    });
    socket.close();
  });

  it("routes an explicit retained-history repair and returns its typed state", async () => {
    const repairs: Array<{ sessionId: string; selection: unknown }> = [];
    const source = {
      current: () => ({ ...fixtureSnapshot, sessions: [] }),
      subscribe: () => () => undefined,
      repairHistorySession: async (sessionId: string, selection: unknown) => {
        repairs.push({ sessionId, selection });
        return { state: "accepted" as const };
      },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({
      type: "repair_history_session",
      id: "repair-1",
      sessionId: "closed-claude",
      selection: { kind: "provider", executableRef: "/tmp/claude" },
    }));
    await expect.poll(() => messages.length).toBe(2);
    expect(repairs).toEqual([{
      sessionId: "closed-claude",
      selection: { kind: "provider", executableRef: "/tmp/claude" },
    }]);
    expect(messages[1]).toEqual({
      type: "history_action_result",
      id: "repair-1",
      action: "repair",
      sessionId: "closed-claude",
      state: "accepted",
      ok: true,
    });
    socket.close();
  });

  it("rejects clients without the ephemeral desktop token", async () => {
    running = await startServer({ port: 0, snapshot: fixtureSnapshot, token });
    const socket = new WebSocket(running.url.replace(/\?.*$/, ""));

    const statusCode = await new Promise<number>((resolve, reject) => {
      socket.once("unexpected-response", (_, response) => {
        const status = response.statusCode ?? 0;
        response.destroy();
        resolve(status);
      });
      socket.once("error", reject);
    });

    expect(statusCode).toBe(401);
  });

  it("keeps revisions across reconnects and pushes later snapshots", async () => {
    let title = "First";
    const provider: ProviderAdapter = {
      id: "pi",
      async discover() {
        return [{
          id: "pi-1",
          provider: "pi",
          title,
          cwd: "/Users/me/Codes/agent-visor",
          owner: "Ghostty",
          section: "working",
          updatedAt: "2026-08-22T08:00:00.000Z",
          canOpenOwner: true,
        }];
      },
    };
    const source = new SessionRepository([provider]);
    await source.refresh();
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const snapshots: unknown[] = [];
    socket.on("message", (data) => {
      const parsed = serverMessageSchema.parse(JSON.parse(data.toString()));
      if (parsed.type === "session_snapshot") snapshots.push(parsed);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ type: "subscribe_sessions" }));
    await expect.poll(() => snapshots.length).toBe(1);

    title = "Changed";
    await source.refresh();
    await expect.poll(() => snapshots.length).toBe(2);
    expect(snapshots).toMatchObject([
      { revision: 1, sessions: [{ title: "First" }] },
      { revision: 2, sessions: [{ title: "Changed" }] },
    ]);
    socket.close();
    await new Promise((resolve) => socket.once("close", resolve));

    const reconnect = new WebSocket(running.url);
    let reconnectRevision: number | undefined;
    reconnect.on("message", (data) => {
      const parsed = serverMessageSchema.parse(JSON.parse(data.toString()));
      if (parsed.type === "session_snapshot") reconnectRevision = parsed.revision;
    });
    await new Promise<void>((resolve, reject) => {
      reconnect.once("open", resolve);
      reconnect.once("error", reject);
    });
    reconnect.send(JSON.stringify({ type: "subscribe_sessions" }));
    await expect.poll(() => reconnectRevision).toBe(2);
    reconnect.close();
  });

  it("returns contextual daemon errors for malformed source responses", async () => {
    const acknowledgeReady = vi.fn();
    const source = {
      current: () => fixtureSnapshot,
      subscribe: () => () => undefined,
      acknowledgeReady,
      historyPage: () => ({}) as never,
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({ type: "get_session_history", id: "history-bad" }));
    await expect.poll(() => messages.length).toBe(2);

    expect(messages).toContainEqual({
      type: "daemon_error",
      code: "invalid_response",
      message: "Daemon produced an invalid protocol response.",
      requestType: "get_session_history",
      requestId: "history-bad",
    });
    expect(acknowledgeReady).not.toHaveBeenCalled();
    socket.close();
  });

  it("answers a history request whose read fails with a warning page", async () => {
    const source = {
      current: () => fixtureSnapshot,
      subscribe: () => () => undefined,
      historyPage: () => { throw new Error("retained store locked"); },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({ type: "get_session_history", id: "history-locked" }));
    await expect.poll(() => messages.length).toBe(2);

    expect(messages[1]).toEqual({ type: "session_history_page", id: "history-locked", sessions: [], total: 0,
      historyWarning: "Saved sessions couldn't be read. Agent Visor will try again." });
    socket.close();
  });

  it("stays available when a client request fails", async () => {
    const failed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const source = {
      current: () => fixtureSnapshot,
      subscribe: () => () => undefined,
      repairHistorySession: async () => { throw new Error("retained record changed"); },
    };
    running = await startServer({ port: 0, source, token });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send(JSON.stringify({
      type: "repair_history_session", id: "repair-failed", sessionId: "pi-ready", selection: null,
    }));
    await expect.poll(() => failed.mock.calls.length).toBe(1);
    await expect.poll(() => messages).toContainEqual({
      type: "history_action_result",
      id: "repair-failed",
      action: "repair",
      sessionId: "pi-ready",
      state: "rejected",
      ok: false,
      error: "retained record changed",
    });
    socket.send(JSON.stringify({ type: "health" }));
    await expect.poll(() => messages.some((message) => (
      typeof message === "object" && message !== null && "type" in message
      && message.type === "health"
    ))).toBe(true);

    expect(failed).toHaveBeenCalledWith("Agent Visor request failed: Error: retained record changed");
    failed.mockRestore();
    socket.close();
  });

  it("delivers native settings and action results", async () => {
    const state = {
      type: "native_services_state" as const,
      revision: 1,
      settings: {
        appearance: "dark" as const, contentScale: 1, pillsEnabled: true, menuBarIconEnabled: true,
        pillScreen: { mode: "automatic" as const }, fullScreenPolicy: "onDemand" as const,
        codexUsageGlanceEnabled: true, claudeUsageGlanceEnabled: false,
        copilotUsageGlanceEnabled: true,
        codexHomes: [], ignoredCodexHomes: [],
        notificationSound: "Pop" as const, hotkeyTrigger: "shift" as const,
        customHotkeyCombo: null, sessionShortcutModifierFamily: "optionCommand" as const,
        editorPreference: "auto" as const, observedWindowHours: 42, launchAtLogin: false,
      },
      permissions: { accessibility: "granted" as const, notifications: "authorized" as const },
      agents: [{
        id: "claude" as const, name: "Claude Code", available: true,
        installed: false, control: "toggle" as const,
      }],
      codexHomes: [],
      pillScreens: [{
        displayId: 1, name: "Built-in Retina Display", isBuiltIn: true, isMain: true,
      }],
      update: { status: "idle" as const, currentVersion: "2.7.0" },
    };
    const actions: unknown[] = [];
    const nativeServices = {
      current: () => state,
      subscribe: () => () => undefined,
      action: async (message: unknown) => { actions.push(message); return undefined; },
    };
    running = await startServer({ port: 0, snapshot: fixtureSnapshot, token, nativeServices });
    const socket = new WebSocket(running.url);
    const messages: unknown[] = [];
    socket.on("message", (data) => messages.push(serverMessageSchema.parse(JSON.parse(data.toString()))));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ type: "get_native_services" }));
    socket.send(JSON.stringify({
      type: "update_settings", id: "settings-1", patch: { appearance: "light" },
    }));
    socket.send(JSON.stringify({
      type: "set_agent_connection", id: "agent-1", agent: "claude", enabled: true,
    }));

    await expect.poll(() => messages.length).toBe(4);
    expect(messages[1]).toEqual(state);
    expect(messages[2]).toEqual({ type: "native_action_result", id: "settings-1", ok: true });
    expect(messages[3]).toEqual({ type: "native_action_result", id: "agent-1", ok: true });
    expect(actions).toHaveLength(2);
    socket.close();
  });

  it("ignores malformed client messages", async () => {
    running = await startServer({ port: 0, snapshot: fixtureSnapshot, token });
    const socket = new WebSocket(running.url);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    socket.send("not-json");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it("closes an oversized frame without taking down the daemon", async () => {
    running = await startServer({
      port: 0,
      snapshot: fixtureSnapshot,
      token,
      maxPayload: 256,
    });
    const oversized = new WebSocket(running.url);
    oversized.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      oversized.once("open", resolve);
      oversized.once("error", reject);
    });
    const closed = new Promise<number>((resolve) => {
      oversized.once("close", (code) => resolve(code));
    });
    oversized.send(Buffer.alloc(2_048, 0x78));

    await expect(closed).resolves.toBe(1009);

    const healthy = new WebSocket(running.url);
    const messages: unknown[] = [];
    healthy.on("message", (data) => messages.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      healthy.once("open", resolve);
      healthy.once("error", reject);
    });
    healthy.send(JSON.stringify({ type: "health" }));
    await expect.poll(() => messages).toContainEqual({ type: "health", status: "ok" });
    healthy.close();
  });
});
