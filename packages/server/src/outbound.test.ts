import { describe, expect, it } from "vitest";
import { DAEMON_MAX_WIRE_BYTES, serverMessageSchema, type ServerMessage } from "@agent-visor/protocol";
import { daemonWireLimit, sendDaemonMessage, serializeDaemonMessage } from "./outbound.js";

const page: ServerMessage = {
  type: "session_history_page",
  sessions: [{
    id: "closed-1",
    title: "Closed conversation",
    subtitle: "Closed terminal conversation",
    source: "Claude Code",
    project: "agent-visor",
    owner: "Ghostty",
    cwd: "/Users/me/Codes/agent-visor",
    section: "history",
    updatedAt: "2026-10-21T18:00:00.000Z",
    canOpenOwner: false,
  }],
  total: 1,
};

const snapshot: ServerMessage = {
  type: "session_snapshot",
  revision: 3,
  sessions: [],
};

describe("daemon outbound protocol seam", () => {
  it("never permits a test limit above the production protocol ceiling", () => {
    expect(daemonWireLimit(Number.MAX_SAFE_INTEGER)).toBe(DAEMON_MAX_WIRE_BYTES);
    expect(daemonWireLimit(Infinity)).toBe(DAEMON_MAX_WIRE_BYTES);
    expect(daemonWireLimit(0)).toBe(DAEMON_MAX_WIRE_BYTES);
    expect(daemonWireLimit(-1)).toBe(DAEMON_MAX_WIRE_BYTES);
    expect(daemonWireLimit(1.5)).toBe(DAEMON_MAX_WIRE_BYTES);
    expect(daemonWireLimit(DAEMON_MAX_WIRE_BYTES - 1)).toBe(DAEMON_MAX_WIRE_BYTES - 1);
  });

  it("accepts a message exactly at the configured UTF-8 byte boundary", () => {
    const data = JSON.stringify(page);
    const result = serializeDaemonMessage(page, {}, Buffer.byteLength(data, "utf8"));

    expect(result.usedFallback).toBe(false);
    expect(result.data).toBe(data);
    expect(serverMessageSchema.parse(JSON.parse(result.data))).toEqual(page);
  });

  it("returns a contextual protocol error for an oversized History page", () => {
    const result = serializeDaemonMessage(
      page,
      { requestType: "get_session_history", requestId: "history-1" },
      Buffer.byteLength(JSON.stringify(page), "utf8") - 1,
    );

    expect(result.usedFallback).toBe(true);
    expect(result.message).toEqual({
      type: "daemon_error",
      code: "response_too_large",
      message: "Daemon response exceeded the protocol wire limit.",
      responseType: "session_history_page",
      requestType: "get_session_history",
      requestId: "history-1",
    });
  });

  it("returns a contextual protocol error for an oversized session snapshot", () => {
    const result = serializeDaemonMessage(
      snapshot,
      { requestType: "subscribe_sessions" },
      Buffer.byteLength(JSON.stringify(snapshot), "utf8") - 1,
    );

    expect(result.usedFallback).toBe(true);
    expect(result.message).toMatchObject({
      type: "daemon_error",
      code: "response_too_large",
      responseType: "session_snapshot",
      requestType: "subscribe_sessions",
    });
  });

  it("reports invalid responses instead of silently dropping them", () => {
    const sent: string[] = [];
    const didSend = sendDaemonMessage({ send: (data) => sent.push(data) }, { type: "invented" }, { requestType: "health" });

    expect(didSend).toBe(true);
    expect(serverMessageSchema.parse(JSON.parse(sent[0]!))).toMatchObject({
      type: "daemon_error",
      code: "invalid_response",
      responseType: "invented",
      requestType: "health",
    });
  });

  it("retains request context when an invalid response has no type", () => {
    const pageResult = serializeDaemonMessage({}, {
      requestType: "remove_history_session",
      sessionId: "session-1",
    });
    const focusResult = serializeDaemonMessage({}, {
      requestType: "focus_session",
      requestId: "focus-1",
      sessionId: "session-1",
    });

    expect(pageResult.message).toEqual({
      type: "daemon_error",
      code: "invalid_response",
      message: "Daemon produced an invalid protocol response.",
      requestType: "remove_history_session",
      sessionId: "session-1",
    });
    expect(focusResult.message).toEqual({
      type: "daemon_error",
      code: "invalid_response",
      message: "Daemon produced an invalid protocol response.",
      requestType: "focus_session",
      requestId: "focus-1",
      sessionId: "session-1",
    });
  });

  it("returns false when the socket rejects the bounded payload", () => {
    const didSend = sendDaemonMessage({
      send: () => { throw new Error("closed"); },
    }, page);

    expect(didSend).toBe(false);
  });
});
