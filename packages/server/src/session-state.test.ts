import { describe, expect, it } from "vitest";
import { resolveSessionState } from "./session-state.js";
import type { DiscoveredProviderSession } from "./sessions.js";
import { processInstanceToken } from "./providers/shared.js";

const terminalTarget = {
  application: "Ghostty" as const,
  pid: 42,
  processStartToken: processInstanceToken(42, "2026-09-05T00:00:00.000Z"),
  tty: "ttys001",
  cwd: "/tmp/project",
};

function codex(overrides: Partial<DiscoveredProviderSession> = {}): DiscoveredProviderSession {
  return {
    id: "thread-1",
    provider: "codex",
    owner: "Codex",
    cwd: "/tmp/project",
    transcriptPath: "/tmp/thread-1.jsonl",
    controlTarget: { kind: "url", url: "codex://threads/thread-1" },
    messageTransport: "codex_app_server",
    conversationState: "open",
    turnState: "ready",
    section: "ready",
    updatedAt: "2026-09-04T00:00:00.000Z",
    canOpenOwner: true,
    ...overrides,
  };
}

describe("session state policy", () => {
  it("keeps an old open Codex conversation open regardless of list section", () => {
    expect(resolveSessionState(codex({ section: "history" }))).toEqual({
      conversation: "open", turn: "ready",
    });
  });

  it("reports an externally busy Codex turn as working", () => {
    expect(resolveSessionState(codex({ section: "working", turnState: "working" }))).toEqual({
      conversation: "open", turn: "working",
    });
  });

  it("falls back to Codex lifecycle evidence when no explicit turn state exists", () => {
    expect(resolveSessionState(codex({
      turnState: undefined,
      codexLifecycle: { phase: "working", observedAt: "2026-09-04T00:00:00.000Z" },
    }))).toEqual({ conversation: "open", turn: "working" });
    expect(resolveSessionState(codex({ turnState: undefined }))).toEqual({
      conversation: "open", turn: "unknown",
    });
  });

  it("treats provider archival as different from an old conversation", () => {
    expect(resolveSessionState(codex({
      conversationState: "archived",
      section: "history",
    }))).toEqual({ conversation: "archived", turn: "ready" });
  });

  it("keeps a legacy Codex transcript open only for the app-server transport", () => {
    expect(resolveSessionState(codex({ conversationState: undefined }))).toMatchObject({
      conversation: "open",
    });
    expect(resolveSessionState(codex({
      conversationState: undefined, messageTransport: undefined,
    }))).toMatchObject({ conversation: "unknown" });
  });

  it("does not infer a turn phase from a live terminal process alone", () => {
    const session: DiscoveredProviderSession = {
      id: "terminal-1",
      provider: "pi",
      owner: "Ghostty",
      cwd: "/tmp/project",
      controlTarget: { kind: "terminal", target: terminalTarget },
      messageTransport: "terminal",
      section: "working",
      updatedAt: "2026-09-05T00:00:00.000Z",
      canOpenOwner: true,
    };
    expect(resolveSessionState(session)).toEqual({
      conversation: "open",
      turn: "unknown",
    });
  });
});
