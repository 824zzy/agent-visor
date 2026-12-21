import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./index.js";
import {
  isRunningAgentsSubtitle,
  sessionIsInactive,
  sessionLifecyclePresentation,
  sessionPresencePresentation,
  sessionRunningAgentsPresentation,
  sessionSavedSubtitle,
} from "./index.js";

const session = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id: "ready-session",
  title: "Review result",
  subtitle: "Ready to continue",
  source: "Claude Code",
  project: "agent-visor",
  owner: "Ghostty",
  cwd: "/Users/me/Codes/agent-visor",
  section: "ready",
  updatedAt: "2026-08-15T10:00:00.000Z",
  canOpenOwner: true,
  ...overrides,
});

describe("session lifecycle presentation", () => {
  it("marks reviewed Ready exactly at the thirty-minute inactivity boundary", () => {
    const updatedAt = Date.parse("2026-08-22T09:30:00.000Z");
    const ready = session({
      updatedAt: new Date(updatedAt).toISOString(),
      sessionState: { conversation: "open", turn: "ready" },
    });
    expect(sessionIsInactive(ready, updatedAt + 30 * 60 * 1_000 - 1)).toBe(false);
    expect(sessionIsInactive(ready, updatedAt + 30 * 60 * 1_000)).toBe(true);
  });

  it("uses explicit runtime presence and independent turn evidence for grouping", () => {
    expect(sessionPresencePresentation(session({
      section: "history",
      lifecycleStatus: "closed",
      presence: {
        state: "open",
        evidence: "frontend",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: { conversation: "archived", turn: "ready" },
    }))).toEqual({
      group: "current",
      subgroup: "ready",
      status: "ready",
      label: "Ready",
      tone: "ready",
    });
  });

  it("keeps confirmed open location separate from unknown turn status", () => {
    expect(sessionPresencePresentation(session({
      presence: {
        state: "open",
        evidence: "runtime",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: { conversation: "open", turn: "unknown" },
    }))).toEqual({
      group: "current",
      status: "unavailable",
      label: "Status unavailable",
      tone: "neutral",
    });
  });

  it("keeps successful catalog evidence in Saved without presenting it as a failed check", () => {
    const catalog = session({
      section: "ready",
      presence: {
        state: "unknown",
        evidence: "catalog",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: { conversation: "unknown", turn: "ready" },
    });

    expect(sessionLifecyclePresentation(catalog)).toEqual({
      status: "saved", label: "Saved", tone: "neutral",
    });
    expect(sessionPresencePresentation(catalog)).toEqual({
      group: "history", status: "saved", label: "Saved", tone: "neutral",
    });
  });

  it("keeps current catalog attention yellow without presenting a detection failure", () => {
    const catalogQuestion = session({
      section: "working",
      presence: {
        state: "unknown",
        evidence: "catalog",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      attention: {
        kind: "question",
        evidence: "current",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: { conversation: "unknown", turn: "needs_you" },
    });

    expect(sessionPresencePresentation(catalogQuestion)).toMatchObject({
      group: "current", subgroup: "needs_you", status: "needs_you", label: "Needs you", tone: "attention",
      attention: { kind: "question", evidence: "current", tone: "attention" },
    });
  });

  it.each([
    ["working during compaction", "ready", "working", "Working", "working"],
    ["unanswered async question", "working", "needs_you", "Needs you", "attention"],
    ["pending permission", "working", "needs_you", "Needs you", "attention"],
    ["new busy turn after an answer", "needs_you", "working", "Working", "working"],
    ["normal idle prompt", "needs_you", "ready", "Ready", "ready"],
  ] as const)(
    "keeps %s status independent from the prior placement",
    (_name, section, turn, label, tone) => {
      expect(sessionLifecyclePresentation(session({
        section,
        sessionState: { conversation: "open", turn },
      }))).toEqual({
        status: turn === "needs_you" ? "needs_you" : turn,
        label,
        tone,
      });
    },
  );

  it("keeps an acknowledged Ready conversation green when recency moves it to History", () => {
    expect(sessionLifecyclePresentation(session({
      attentionTier: "history",
      sessionState: { conversation: "open", turn: "ready" },
    }))).toEqual({ status: "ready", label: "Ready", tone: "ready" });
  });

  it("keeps known Ready status when browser placement crosses its History boundary", () => {
    expect(sessionLifecyclePresentation(session({
      section: "history",
      sessionState: { conversation: "open", turn: "ready" },
    }))).toEqual({ status: "ready", label: "Ready", tone: "ready" });
  });

  it("keeps a section-only Ready snapshot compatible with the shared contract", () => {
    expect(sessionLifecyclePresentation(session())).toEqual({
      status: "ready", label: "Ready", tone: "ready",
    });
  });

  it.each([
    ["closed", "Closed", "neutral"],
    ["unavailable", "Status unavailable", "neutral"],
    ["saved", "Saved", "neutral"],
    ["historical", "Historical", "neutral"],
  ] as const)("uses explicit %s lifecycle evidence over retained placement facts", (status, label, tone) => {
    const retained = Object.assign(session({
      section: "history",
      sessionState: {
        conversation: "open",
        turn: "unknown",
      },
    }), { lifecycleStatus: status });

    expect(sessionLifecyclePresentation(retained)).toEqual({ status, label, tone });
  });

  it("keeps a known Ready lifecycle green when its placement is History", () => {
    const retained = Object.assign(session({
      section: "history",
      sessionState: { conversation: "open", turn: "ready" },
    }), { lifecycleStatus: "ready" as const });

    expect(sessionLifecyclePresentation(retained)).toEqual({
      status: "ready", label: "Ready", tone: "ready",
    });
  });

  it("keeps verified attention yellow through unavailable location but labels last-known attention", () => {
    const current = Object.assign(session({
      presence: {
        state: "unknown" as const,
        evidence: "unavailable" as const,
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: {
        conversation: "open" as const,
        turn: "working" as const,
      },
    }), {
      attention: {
        kind: "question" as const,
        evidence: "current" as const,
        observedAt: "2026-08-22T09:59:00.000Z",
      },
    });
    expect(sessionLifecyclePresentation(current)).toMatchObject({
      status: "needs_you", label: "Needs you", tone: "attention",
      attention: { kind: "question", evidence: "current", label: "Needs you", tone: "attention" },
    });
    expect(sessionPresencePresentation(current)).toMatchObject({
      group: "current", subgroup: "needs_you", status: "needs_you", tone: "attention",
      attention: { kind: "question", evidence: "current", label: "Needs you", tone: "attention" },
    });

    const lastKnown = Object.assign(current, {
      attention: {
        kind: "question" as const,
        evidence: "last_known" as const,
        observedAt: "2026-08-22T09:59:00.000Z",
      },
    });
    expect(sessionLifecyclePresentation(lastKnown)).toMatchObject({
      status: "unavailable", label: "Status unavailable", tone: "neutral",
    });
    expect(sessionPresencePresentation(lastKnown)).toMatchObject({
      group: "unavailable", subgroup: "working", status: "unavailable", tone: "neutral",
      attention: {
        kind: "question", evidence: "last_known", label: "Last known: Needs you", tone: "neutral",
      },
    });
  });

  it("does not promote stale needs-you turn evidence after an open question becomes last-known", () => {
    const lastKnown = session({
      section: "needs_you",
      presence: {
        state: "open",
        evidence: "frontend",
        observedAt: "2026-08-22T10:00:00.000Z",
      },
      sessionState: {
        conversation: "open",
        turn: "needs_you",
      },
      attention: {
        kind: "question",
        evidence: "last_known",
        observedAt: "2026-08-22T09:59:00.000Z",
      },
    });

    expect(sessionLifecyclePresentation(lastKnown)).toMatchObject({
      status: "unavailable", label: "Status unavailable", tone: "neutral",
      attention: { evidence: "last_known", label: "Last known: Needs you", tone: "neutral" },
    });
    expect(sessionPresencePresentation(lastKnown)).toMatchObject({
      group: "current", status: "unavailable", tone: "neutral",
      attention: { evidence: "last_known", label: "Last known: Needs you", tone: "neutral" },
    });
    expect(sessionPresencePresentation(lastKnown)).not.toHaveProperty("subgroup");
  });

  it("returns an empty saved subtitle instead of undefined when a session has no cwd", () => {
    expect(sessionSavedSubtitle({ subtitle: "Ready to continue" })).toBe("");
    expect(sessionSavedSubtitle({ subtitle: "Ready to continue", cwd: "/Users/me/Codes/agent-visor" }))
      .toBe("/Users/me/Codes/agent-visor");
    expect(sessionSavedSubtitle({ subtitle: "Main ready · 2 agents running · explorer" })).toBe("");
    expect(sessionSavedSubtitle({ subtitle: "Main ready · 2 agents running · explorer", cwd: "/Users/me/Codes/agent-visor" }))
      .toBe("/Users/me/Codes/agent-visor");
    expect(sessionSavedSubtitle({ subtitle: "1 agent running", cwd: "/Users/me/Codes/agent-visor" }))
      .toBe("/Users/me/Codes/agent-visor");
    expect(sessionSavedSubtitle({ subtitle: "Finished comparing flights" }))
      .toBe("Finished comparing flights");
    expect(isRunningAgentsSubtitle("Main ready · 2 agents running · explorer")).toBe(true);
    expect(isRunningAgentsSubtitle("Managed by Agent Room · 1 agent running")).toBe(true);
    expect(isRunningAgentsSubtitle("Status unavailable")).toBe(false);
    expect(isRunningAgentsSubtitle("Answer required")).toBe(false);
  });

  it("projects active running subagents, primary dot tone, and shared copy across lifecycles", () => {
    expect(sessionRunningAgentsPresentation(
      { runningAgents: { count: 2, description: "explorer", mainReady: true } },
      { status: "working", tone: "working" },
    )).toEqual({
      agents: { count: 2, description: "explorer", mainReady: true },
      mainReady: true,
      primaryDotTone: "ready",
      label: "Main ready · 2 running",
      accessibilityLabel: "Main ready, 2 agents running",
    });

    expect(sessionRunningAgentsPresentation(
      { runningAgents: { count: 1, description: "coder" } },
      { status: "working", tone: "working" },
    )).toEqual({
      agents: { count: 1, description: "coder" },
      mainReady: false,
      primaryDotTone: "working",
      label: "1 running",
      accessibilityLabel: "1 agent running",
    });

    expect(sessionRunningAgentsPresentation(
      { runningAgents: { count: 2, mainReady: true } },
      { status: "needs_you", tone: "attention" },
    )).toEqual({
      agents: { count: 2, mainReady: true },
      mainReady: false,
      primaryDotTone: "attention",
      label: "2 running",
      accessibilityLabel: "2 agents running",
    });

    for (const lifecycle of [
      { status: "ready", tone: "ready" },
      { status: "saved", tone: "neutral" },
      { status: "closed", tone: "neutral" },
      { status: "unavailable", tone: "neutral" },
      { status: "historical", tone: "neutral" },
    ] as const) {
      expect(sessionRunningAgentsPresentation(
        { runningAgents: { count: 2, mainReady: true } },
        lifecycle,
      )).toEqual({
        mainReady: false,
        primaryDotTone: lifecycle.tone,
      });
    }
  });
});
