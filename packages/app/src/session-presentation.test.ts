import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@agent-visor/protocol";
import { relativeSessionAge, sessionPresentation, withResumeAttemptStates } from "./session-presentation.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-22T10:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

const session = (
  id: string,
  section: SessionSummary["section"],
  updatedAt: string,
): SessionSummary => ({
  id,
  title: id,
  subtitle: "",
  source: "Pi",
  project: "agent-visor",
  owner: "Ghostty",
  cwd: "/tmp/agent-visor",
  section,
  updatedAt,
  canOpenOwner: true,
});
const observedAt = "2026-08-22T10:00:00.000Z";

describe("sessionPresentation", () => {
  it("shows a pill explanation separately from a Claude job's working status", () => {
    const working = {
      ...session("ccx-plg-manifest", "working", "2026-08-22T09:59:00.000Z"),
      source: "Claude Code", subtitle: "Claude Code is working", ambientEligible: false,
      claudePresence: "unrecognized_title" as const,
    };
    expect(sessionPresentation(working)).toEqual({
      section: "working", subtitle: "Claude Code is working",
      pillNotice: "Pill hidden: terminal title cannot identify the displayed conversation.",
    });
    for (const claudePresence of ["interactive", "conversation", "overview", "not_displayed"] as const) {
      expect(sessionPresentation({ ...working, claudePresence })).not.toHaveProperty("pillNotice");
    }
  });

  it("explains ambiguity and observation failures without changing a pending approval", () => {
    const approval = { ...session("approval", "needs_you", "2026-08-22T09:59:00.000Z"),
      source: "Claude Code", subtitle: "Claude Code needs your input", ambientEligible: false };
    const cases = [
      ["ambiguous_title", "Pill hidden: duplicate Claude names in this folder. Rename one session."],
      ["read_failed", "Pill hidden: terminal could not be checked. Agent Visor will retry."],
      ["reader_unavailable", "Pill hidden: terminal detection is unavailable."],
      ["inventory_unavailable", "Pill hidden: Claude sessions could not be checked. Agent Visor will retry."],
      ["process_changed", "Pill hidden: terminal changed. Agent Visor will check again."],
    ] as const;
    for (const [claudePresence, pillNotice] of cases) {
      expect(sessionPresentation({ ...approval, claudePresence })).toEqual({
        section: "needs_you", subtitle: "Claude Code needs your input", pillNotice,
      });
    }
  });

  it("shows last-known attention on legacy rows without hiding an existing notice", () => {
    const row = {
      ...session("legacy-last-known", "needs_you", "2026-08-22T09:59:00.000Z"),
      claudePresence: "read_failed" as const,
      attention: { kind: "question" as const, evidence: "last_known" as const, observedAt: "2026-08-22T09:59:00.000Z" },
    };
    expect(sessionPresentation(row)).toEqual({
      section: "needs_you",
      subtitle: "",
      pillNotice: "Pill hidden: terminal could not be checked. Agent Visor will retry. · Last known: Needs you",
    });
  });

  it("reclassifies a legacy reviewed completion as time passes without changing its acknowledgment", () => {
    const row = {
      ...session("seen", "ready", "2026-08-15T10:00:00.000Z"),
      attentionTier: "acknowledged_ready" as const,
    };
    expect(sessionPresentation(row, new Date("2026-08-22T09:59:59.999Z")).section).toBe("ready");
    expect(sessionPresentation(row, new Date("2026-08-22T10:00:00.000Z")).section).toBe("ready");
    expect(sessionPresentation(row, new Date("2026-08-22T10:00:00.001Z")).section).toBe("history");
    expect(row.attentionTier).toBe("acknowledged_ready");
  });

  it("keeps working turns and approvals in place regardless of age", () => {
    expect(sessionPresentation(session("working", "working", "2026-06-01T10:00:00.000Z")).section).toBe("working");
    expect(sessionPresentation(session("approval", "needs_you", "2026-06-01T10:00:00.000Z")).section).toBe("needs_you");
    for (const turn of ["working", "needs_you"] as const) {
      const row = { ...session("busy", "ready", "2026-06-01T10:00:00.000Z"), sessionState: { conversation: "open", turn } as const };
      expect(sessionPresentation(row).section).toBe("ready");
    }
  });

  it("does not expire future or unreadable activity timestamps", () => {
    for (const updatedAt of ["2026-08-23T10:00:00.000Z", "invalid"]) {
      expect(sessionPresentation(session("clock", "ready", updatedAt)).section).toBe("ready");
    }
  });

  it("uses the same completed status in aged rows while retaining managed origin", () => {
    const old = {
      ...session("managed", "ready", "2026-08-14T10:00:00.000Z"),
      managedBy: "Agent Room" as const,
      subtitle: "Managed by Agent Room · Ready to continue",
      attentionTier: "acknowledged_ready" as const,
    };
    expect(sessionPresentation(old)).toEqual({
      section: "history", subtitle: "Managed by Agent Room · Completed", inactive: true,
    });
    const preview = { ...session("old-build", "ready", "2026-08-14T10:00:00.000Z"), subtitle: "Build output is in the release folder" };
    expect(sessionPresentation(preview).subtitle).toBe("Completed");
  });

  it("does not label a History-tier automation completed when its explicit turn is busy or unknown", () => {
    for (const turn of ["working", "needs_you", "unknown"] as const) {
      const automation = {
        ...session("automation", "ready", "2026-08-14T10:00:00.000Z"),
        subtitle: "Provider status pending",
        attentionTier: "history" as const,
        sessionClass: "automation" as const,
        sessionState: { conversation: "open", turn } as const,
      };
      expect(sessionPresentation(automation).subtitle).toBe("Provider status pending");
    }
  });

  it("keeps a known open Ready conversation visibly Ready in History placement", () => {
    const old = {
      ...session("old-ready", "ready", "2026-08-14T10:00:00.000Z"),
      subtitle: "Ready to continue",
      attentionTier: "acknowledged_ready" as const,
      sessionState: { conversation: "open", turn: "ready" } as const,
    };
    expect(sessionPresentation(old)).toEqual({ section: "history", subtitle: "Ready", inactive: true });
  });

  it("uses explicit presence for placement instead of age or retained lifecycle labels", () => {
    const open = {
      ...session("open-old", "history", "2026-08-12T10:00:00.000Z"),
      lifecycleStatus: "closed" as const,
      presence: { state: "open" as const, evidence: "frontend" as const, observedAt },
      sessionState: { conversation: "archived" as const, turn: "ready" as const },
    };
    const closed = {
      ...session("closed-now", "working", "2026-08-22T09:59:00.000Z"),
      lifecycleStatus: "working" as const,
      presence: { state: "closed" as const, evidence: "authoritative_inventory" as const, observedAt },
      sessionState: { conversation: "open" as const, turn: "working" as const },
    };
    const unavailable = {
      ...session("unknown", "history", "2026-08-22T09:58:00.000Z"),
      presence: { state: "unknown" as const, evidence: "unavailable" as const, observedAt },
      sessionState: { conversation: "unknown" as const, turn: "ready" as const },
    };
    expect(sessionPresentation(open)).toEqual({ section: "ready", subtitle: "", inactive: true });
    expect(sessionPresentation(closed)).toEqual({ section: "history", subtitle: "/tmp/agent-visor" });
    expect(sessionPresentation(unavailable)).toEqual({
      section: "unavailable", subtitle: "",
      pillNotice: "Status unavailable: Agent Visor could not verify whether this conversation is open.",
    });
    expect(sessionPresentation({
      ...unavailable,
      subtitle: "Main ready · 2 agents running · explorer",
    })).toEqual({
      section: "unavailable", subtitle: "",
      pillNotice: "Status unavailable: Agent Visor could not verify whether this conversation is open.",
    });
  });

  it("keeps catalog rows quiet in Saved and their context useful when stored turn text is stale", () => {
    const catalog = {
      ...session("catalog-only", "ready", "2026-08-22T09:58:00.000Z"),
      subtitle: "Transcript preview",
      presence: { state: "unknown" as const, evidence: "catalog" as const, observedAt },
      sessionState: { conversation: "unknown" as const, turn: "ready" as const },
      canOpenOwner: false,
    };
    expect(sessionPresentation(catalog)).toEqual({ section: "history", subtitle: "Transcript preview" });
    expect(sessionPresentation({ ...catalog, subtitle: "Ready to continue", completionUnseen: true })).toEqual({
      section: "history", subtitle: "/tmp/agent-visor", pillNotice: "Unopened",
    });
    expect(sessionPresentation({
      ...catalog,
      subtitle: "Managed by Agent Room · Ready to continue in Paseo",
      completionUnseen: false,
    })).toMatchObject({ subtitle: "/tmp/agent-visor" });
  });

  it("keeps a confirmed-open row under Current when its turn is unknown", () => {
    const openUnknownTurn = {
      ...session("open-unknown-turn", "history", "2026-08-22T09:58:00.000Z"),
      presence: { state: "open" as const, evidence: "runtime" as const, observedAt },
      sessionState: { conversation: "open" as const, turn: "unknown" as const },
    };
    expect(sessionPresentation(openUnknownTurn)).toEqual({ section: "current_unknown", subtitle: "" });
  });
});

describe("row helpers", () => {
  it("formats compact relative ages", () => {
    const now = new Date("2026-08-22T10:00:00.000Z");
    expect(relativeSessionAge("2026-08-22T09:59:40.000Z", now)).toBe("now");
    expect(relativeSessionAge("2026-08-22T09:58:00.000Z", now)).toBe("2m");
    expect(relativeSessionAge("2026-08-22T07:00:00.000Z", now)).toBe("3h");
    expect(relativeSessionAge("2026-08-20T10:00:00.000Z", now)).toBe("2d");
    expect(relativeSessionAge("invalid", now)).toBe("");
  });

  it("applies a local Resume attempt without changing the snapshot row", () => {
    const hidden = { ...session("resume", "history", "2026-08-22T09:59:00.000Z"), resumeState: "unavailable" as const };
    const [attempted] = withResumeAttemptStates([hidden], { resume: "reopening" });
    expect(attempted).toMatchObject({ id: "resume", resumeState: "reopening" });
    expect(hidden.resumeState).toBe("unavailable");
    expect(withResumeAttemptStates([hidden], {})[0]).toBe(hidden);
  });
});
