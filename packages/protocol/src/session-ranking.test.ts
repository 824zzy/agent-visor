import { describe, expect, it } from "vitest";
import { rankSessionResults, type SessionSummary } from "./index.js";

const observedAt = "2026-11-25T10:00:00.000Z";

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id, title: id, subtitle: "Private transcript preview", source: "Codex", project: "agent-visor",
    owner: "Codex", cwd: "/Users/test/agent-visor", section: "working",
    updatedAt: "2026-11-25T09:00:00.000Z", canOpenOwner: true,
    ...overrides,
  };
}

const open = (turn: "working" | "ready" | "needs_you" | "unknown") => ({
  presence: { state: "open" as const, evidence: "frontend" as const, observedAt },
  sessionState: { conversation: "open" as const, turn },
});
const ids = (sessions: SessionSummary[]) => sessions.map(({ id }) => id);

describe("navigator order shared by pills, the switcher and Alfred", () => {
  const now = Date.parse("2026-11-25T10:00:00.000Z");
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  it("orders needs you, unopened completions, working, reviewed Ready, then history", () => {
    const rows = [
      session("saved", { section: "history", updatedAt: minutesAgo(1),
        presence: { state: "unknown", evidence: "catalog", observedAt }, sessionState: { conversation: "unknown", turn: "ready" } }),
      session("reviewed", { ...open("ready"), section: "ready", attentionTier: "acknowledged_ready", updatedAt: minutesAgo(2) }),
      session("working", { ...open("working"), updatedAt: minutesAgo(3) }),
      session("unseen", { ...open("ready"), section: "ready", attentionTier: "ready", completionUnseen: true, updatedAt: minutesAgo(4) }),
      session("request", { ...open("working"), updatedAt: minutesAgo(5),
        attention: { kind: "permission", evidence: "current", observedAt } }),
      session("needs", { ...open("needs_you"), section: "needs_you", attentionTier: "needs_you", updatedAt: minutesAgo(6) }),
    ];
    expect(ids(rankSessionResults(rows, "", now))).toEqual(["request", "needs", "unseen", "working", "reviewed", "saved"]);
  });

  it("puts a Ready session that went inactive below sessions still working", () => {
    const rows = [
      session("stale-ready", { ...open("ready"), section: "ready", attentionTier: "ready", updatedAt: minutesAgo(8 * 60) }),
      session("working", { ...open("working"), updatedAt: minutesAgo(30) }),
    ];
    expect(ids(rankSessionResults(rows, "", now))).toEqual(["working", "stale-ready"]);
  });

  it("keeps an unopened completion ahead of working at any age", () => {
    const rows = [
      session("working", { ...open("working"), updatedAt: minutesAgo(1) }),
      session("old-unopened", { ...open("ready"), section: "ready", attentionTier: "ready", completionUnseen: true,
        updatedAt: minutesAgo(3 * 24 * 60) }),
    ];
    expect(ids(rankSessionResults(rows, "", now))).toEqual(["old-unopened", "working"]);
  });
});

describe("rankSessionResults", () => {
  it("orders an empty query by attention tier, then newest activity, then ID", () => {
    const rows = [
      session("saved-new", {
        section: "history", updatedAt: "2026-11-25T09:59:00.000Z",
        presence: { state: "unknown", evidence: "catalog", observedAt },
      }),
      session("working-old", { ...open("working"), updatedAt: "2026-11-25T08:00:00.000Z" }),
      session("working-new", { ...open("working"), updatedAt: "2026-11-25T09:30:00.000Z" }),
      session("needs", { ...open("needs_you"), section: "needs_you", updatedAt: "2026-11-20T00:00:00.000Z" }),
      session("unseen", { ...open("ready"), section: "ready", attentionTier: "ready", completionUnseen: true }),
      session("b-tie", open("working")),
      session("a-tie", open("working")),
    ];
    expect(ids(rankSessionResults(rows, "  ", Date.parse(observedAt)))).toEqual([
      "needs", "unseen", "working-new", "a-tie", "b-tie", "working-old", "saved-new",
    ]);
  });

  it("requires every word to match some searchable field", () => {
    const row = session("one", {
      title: "Fix the session browser", project: "visor-app", source: "Claude Code",
      owner: "Ghostty", cwd: "/Users/test/Codes/visor", sourceProfile: "work-profile",
    });
    for (const query of ["fix ghostty", "CLAUDE browser", "codes/visor", "work-prof", "visor-app session"]) {
      expect(ids(rankSessionResults([row], query))).toEqual(["one"]);
    }
    expect(rankSessionResults([row], "fix missing")).toEqual([]);
    // Transcript previews and status copy are not searchable.
    expect(rankSessionResults([row], "private transcript")).toEqual([]);
  });

  it("searches sessions without a project or working directory cleanly", () => {
    const personal: SessionSummary = {
      id: "ag-personal",
      title: "Weekend trip ideas",
      subtitle: "Ready to continue",
      source: "Antigravity",
      owner: "Antigravity",
      section: "ready",
      updatedAt: "2026-11-25T09:00:00.000Z",
      canOpenOwner: true,
    };
    const multiFolder = session("ag-multi", {
      title: "Workspace sync",
      source: "Antigravity",
      owner: "Antigravity",
      project: "agent-visor +1",
      cwd: "/Users/test/agent-visor",
    });

    expect(ids(rankSessionResults([personal, multiFolder], "antigravity weekend"))).toEqual(["ag-personal"]);
    expect(ids(rankSessionResults([personal, multiFolder], "agent-visor +1"))).toEqual(["ag-multi"]);
    expect(rankSessionResults([personal], "undefined")).toEqual([]);
  });

  it("ranks title word prefixes, then title substrings, then other fields", () => {
    const rows = [
      session("metadata", { title: "Something else", project: "daemon", updatedAt: "2026-11-25T09:59:00.000Z" }),
      session("substring", { title: "Restart subdaemons", updatedAt: "2026-11-25T09:58:00.000Z" }),
      session("prefix", { title: "Fix daemon-socket", updatedAt: "2026-11-25T08:00:00.000Z" }),
      session("hyphen-prefix", { title: "worker-daemon logs", updatedAt: "2026-11-25T07:00:00.000Z" }),
    ];
    expect(ids(rankSessionResults(rows, "daemon"))).toEqual([
      "prefix", "hyphen-prefix", "substring", "metadata",
    ]);
    // The weakest word decides a multi-word result's relevance.
    expect(ids(rankSessionResults(rows, "fix daemon"))).toEqual(["prefix"]);
    expect(ids(rankSessionResults([
      session("mixed", { title: "Fix logs", project: "daemon" }),
      session("title-only", { title: "Fix daemon", updatedAt: "2026-11-01T00:00:00.000Z" }),
    ], "fix daemon"))).toEqual(["title-only", "mixed"]);
  });

  it("breaks relevance ties by attention tier before recency", () => {
    const rows = [
      session("saved", {
        title: "Release notes", section: "history", updatedAt: "2026-11-25T09:59:00.000Z",
        presence: { state: "unknown", evidence: "catalog", observedAt },
      }),
      session("needs", {
        title: "Release build", ...open("needs_you"), section: "needs_you",
        updatedAt: "2026-11-24T00:00:00.000Z",
      }),
      session("working", { title: "Release check", ...open("working") }),
    ];
    expect(ids(rankSessionResults(rows, "release"))).toEqual(["needs", "working", "saved"]);
  });

  it("puts an exact ID first even when no field matches", () => {
    const rows = [
      session("title", { title: "codex:abc follow-up" }),
      session("codex:abc", { title: "Unrelated" }),
    ];
    expect(ids(rankSessionResults(rows, "CODEX:ABC"))).toEqual(["codex:abc", "title"]);
  });

  it("matches Unicode titles and keeps duplicate titles distinct by ID", () => {
    const rows = [session("second", { title: "修复 🪟" }), session("first", { title: "修复 🪟" })];
    expect(ids(rankSessionResults(rows, "修复"))).toEqual(["first", "second"]);
  });

  it("returns the caller's objects without changing them", () => {
    const legacy = session("legacy", { section: "ready" });
    const modern = session("modern", open("working"));
    const ranked = rankSessionResults([legacy, modern], "");
    expect(ranked).toHaveLength(2);
    expect(ranked).toContain(modern);
    expect(ranked).toContain(legacy);
    expect(legacy.presence).toBeUndefined();
  });
});
