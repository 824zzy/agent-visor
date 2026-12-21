import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  nativeHelperRequestSchema,
  TRANSCRIPT_STALE_CEILING_MS,
  type SessionSnapshot,
} from "@agent-visor/protocol";
import { activateMenuPill, menuPresentation, nativeActionFor } from "./menu.js";
import { NavigationDiagnostics, navigationStep } from "./navigation-diagnostics.js";
import { SessionRepository } from "./sessions.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-22T22:00:00Z"));
});
afterEach(() => vi.useRealTimers());

const snapshot: SessionSnapshot = {
  type: "session_snapshot",
  revision: 4,
  sessions: [
    {
      id: "work",
      title: "Build menu",
      subtitle: "Agent is working",
      source: "Pi",
      project: "agent-visor",
      owner: "Ghostty",
      cwd: "/repo",
      section: "working",
      updatedAt: "2026-08-22T21:00:00.000Z",
      canOpenOwner: true,
    },
    {
      id: "history",
      title: "Old session",
      subtitle: "Session ended",
      source: "Codex",
      project: "agent-visor",
      owner: "Codex",
      cwd: "/repo",
      section: "history",
      updatedAt: "2026-08-22T20:00:00.000Z",
      canOpenOwner: true,
    },
    {
      id: "history-transcript-only",
      title: "Old Pi transcript",
      subtitle: "From Pi history",
      source: "Pi",
      project: "agent-visor",
      owner: "Pi",
      cwd: "/repo",
      section: "history",
      updatedAt: "2026-08-22T19:00:00.000Z",
      canOpenOwner: false,
    },
    {
      id: "approval",
      title: "Approve release",
      subtitle: "Approval required",
      source: "Claude Code",
      project: "agent-visor",
      owner: "Ghostty",
      cwd: "/repo",
      section: "needs_you",
      updatedAt: "2026-08-22T21:01:00.000Z",
      canOpenOwner: true,
    },
    {
      id: "ready",
      title: "Review result",
      subtitle: "Ready to continue",
      source: "Cursor",
      project: "agent-visor",
      owner: "Cursor",
      cwd: "/repo",
      section: "ready",
      updatedAt: "2026-08-22T21:42:00.000Z",
      canOpenOwner: true,
    },
  ],
};

describe("menu presentation", () => {
  it.each([
    ["Stop", "idle", undefined],
    ["SessionStart", "working", true],
  ] as const)("hides a hook-only %s until an original-app route is verified", (event, status, isIdle) => {
    const repository = new SessionRepository([]);
    const snapshot = repository.applyHook({
      sessionId: `claude-hook-only-ready-${event}`,
      cwd: "/Users/me/Codes/agent-visor",
      provider: "claude_code",
      event,
      status,
      receivedAt: "2026-08-22T21:59:00.000Z",
      pid: 63462,
      tty: "/dev/ttys001",
      ...(isIdle === undefined ? {} : { isIdle }),
    });

    expect(snapshot.sessions[0]).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      sessionState: {
        conversation: "unknown",
        turn: "ready",
      },
    });
    const presentation = menuPresentation(snapshot, []);
    expect(presentation.navigatorPills).toEqual([]);
  });

  it.each([
    ["compaction", "ready", "working", "Compacting context", "Working"],
    ["async question", "working", "needs_you", "Answer required", "Needs you"],
    ["permission", "working", "needs_you", "Approval required", "Needs you"],
    ["new turn", "needs_you", "working", "Agent is working", "Working"],
    ["completed turn", "working", "ready", "Ready to continue", "Ready"],
  ] as const)(
    "uses the resolved lifecycle label for a %s transition even when placement is stale",
    (_name, section, turn, subtitle, expectedStatus) => {
      const session = {
        ...snapshot.sessions[4]!,
        id: `transition-${_name.replaceAll(" ", "-")}`,
        section,
        subtitle,
        sessionState: {
          conversation: "open",
          turn,
        },
      } satisfies SessionSnapshot["sessions"][number];
      const presentation = menuPresentation({ ...snapshot, sessions: [session] }, []);
      const pill = presentation.navigatorPills[0];

      expect(pill).toMatchObject({
        phase: section,
        inspector: { status: expectedStatus },
      });
      expect(pill?.accessibilityLabel).toContain(`, ${expectedStatus},`);
    },
  );

  it("hides retained rows without an original-app route from the native navigator", () => {
    const historyRows = [
      ["closed", "Closed", "Closed terminal conversation"],
      ["unavailable", "Status unavailable", "Terminal state unavailable"],
      ["historical", "Historical", "Retained provider record"],
    ] as const;
    const catalog: SessionSnapshot = {
      ...snapshot,
      sessions: [
        ...historyRows.map(([status, _label, subtitle]) => Object.assign({
          ...snapshot.sessions[0]!,
          id: `history-${status}`,
          title: `${status} record`,
          subtitle,
          section: "history" as const,
          canOpenOwner: false,
          ambientEligible: false,
          sessionState: {
            conversation: "open" as const,
            turn: "unknown" as const,
          },
        }, { lifecycleStatus: status })),
      ],
    };

    const presentation = menuPresentation(catalog, []);
    expect(presentation.navigatorPills).toEqual([]);
  });

  it("uses explicit presence for pill eligibility and unavailable details", () => {
    const rows = [
      {
        ...snapshot.sessions[4]!,
        id: "open-claude",
        source: "Claude Code",
        owner: "Ghostty",
        section: "history" as const,
        lifecycleStatus: "closed" as const,
        presence: {
          state: "open" as const,
          evidence: "frontend" as const,
          observedAt: "2026-08-22T10:00:00.000Z",
        },
        sessionState: {
          conversation: "archived" as const,
          turn: "ready" as const,
        },
        ambientEligible: true,
        updatedAt: "2026-08-22T21:00:00.000Z",
      },
      {
        ...snapshot.sessions[0]!,
        id: "closed-claude",
        source: "Claude Code",
        owner: "Ghostty",
        section: "working" as const,
        lifecycleStatus: "working" as const,
        presence: {
          state: "closed" as const,
          evidence: "authoritative_inventory" as const,
          observedAt: "2026-08-22T21:59:00.000Z",
        },
        sessionState: {
          conversation: "open" as const,
          turn: "working" as const,
        },
        ambientEligible: true,
      },
      {
        ...snapshot.sessions[0]!,
        id: "unknown-claude",
        source: "Claude Code",
        owner: "Ghostty",
        section: "history" as const,
        presence: {
          state: "unknown" as const,
          evidence: "unavailable" as const,
          observedAt: "2026-08-22T21:59:00.000Z",
        },
        sessionState: {
          conversation: "unknown" as const,
          turn: "ready" as const,
        },
        ambientEligible: false,
      },
    ] satisfies SessionSnapshot["sessions"];

    const presentation = menuPresentation({ ...snapshot, sessions: rows }, []);
    expect(presentation.pills.map(({ id }) => id)).toContain("open-claude");
    expect(presentation.pills.map(({ id }) => id)).not.toContain("closed-claude");
    expect(presentation.navigatorPills.find(({ id }) => id === "closed-claude")).toMatchObject({
      lifecycleStatus: "closed",
      inspector: { status: "Closed" },
    });
    expect(presentation.navigatorPills.find(({ id }) => id === "unknown-claude")).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: { status: "Status unavailable" },
      accessibilityLabel: expect.stringContaining(", Status unavailable,"),
    });
  });

  it("omits unavailable same-title and pending records before native pill allocation", () => {
    const available = {
      ...snapshot.sessions[4]!,
      id: "available-same-title",
      title: "ccx-thinking-block-sneha",
      source: "Claude Code",
      sourceProfile: "default",
      cwd: "/Users/test/Codes/available",
      canOpenOwner: true,
      presence: {
        state: "open" as const,
        evidence: "frontend" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      ambientEligible: true,
    };
    const unavailable = {
      ...available,
      id: "unavailable-same-title",
      sourceProfile: "work",
      cwd: "/Users/test/Codes/unavailable",
      canOpenOwner: false,
      section: "ready" as const,
      presence: {
        state: "unknown" as const,
        evidence: "unavailable" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      sessionState: {
        conversation: "unknown" as const,
        turn: "ready" as const,
      },
    };
    const pending = {
      ...unavailable,
      id: "unavailable-pending",
      section: "needs_you" as const,
      attention: {
        kind: "permission" as const,
        evidence: "current" as const,
        generation: 1,
      },
      sessionState: {
        conversation: "unknown" as const,
        turn: "needs_you" as const,
      },
    };

    const presentation = menuPresentation({
      ...snapshot,
      sessions: [available, unavailable, pending],
    }, []);
    for (const rows of [presentation.pills, presentation.navigatorPills]) {
      expect(rows.map(({ id }) => id)).toEqual(["available-same-title"]);
    }

    const bothAvailable = menuPresentation({
      ...snapshot,
      sessions: [available, {
        ...available,
        id: "available-other-title-copy",
        sourceProfile: "work",
        cwd: "/Users/test/Codes/other",
      }],
    }, []);
    expect(bothAvailable.navigatorPills.map(({ id }) => id)).toEqual([
      "available-other-title-copy", "available-same-title",
    ]);
  });

  it("packs a Saved catalog conversation with an Open route as a gray recent shortcut after active pills", () => {
    // Shape of an unloaded Codex Desktop thread: catalog evidence, explicit
    // non-ambient provider flag, and a usable original-app route.
    const saved = {
      ...snapshot.sessions[0]!,
      id: "codex-saved",
      title: "Plan document cleanup",
      source: "Codex",
      owner: "Codex",
      section: "history" as const,
      updatedAt: "2026-08-22T21:30:00.000Z",
      presence: { state: "unknown" as const, evidence: "catalog" as const, observedAt: "2026-08-22T21:59:00.000Z" },
      sessionState: { conversation: "open" as const, turn: "ready" as const },
      sessionClass: "interactive" as const,
      canOpenOwner: true,
      ambientEligible: false,
    } satisfies SessionSnapshot["sessions"][number];

    const presentation = menuPresentation({ ...snapshot, sessions: [saved] }, []);
    expect(presentation.pills.map(({ id }) => id)).toEqual(["codex-saved"]);
    expect(presentation.pills[0]).toMatchObject({ phase: "history", defaultOverflowEligible: true });
  });

  it("keeps retained inventory and archived Saved rows out of the menu bar", () => {
    const base = {
      ...snapshot.sessions[0]!,
      section: "history" as const,
      updatedAt: "2026-08-22T21:30:00.000Z",
      sessionClass: "interactive" as const,
      canOpenOwner: true,
      ambientEligible: false,
    };
    const retainedJob = {
      ...base, id: "claude-retained-job", source: "Claude Code", owner: "Ghostty",
      presence: { state: "unknown" as const, evidence: "authoritative_inventory" as const, observedAt: "2026-08-22T21:59:00.000Z" },
    } satisfies SessionSnapshot["sessions"][number];
    const archived = {
      ...base, id: "codex-archived", source: "Codex", owner: "Codex",
      presence: { state: "unknown" as const, evidence: "catalog" as const, observedAt: "2026-08-22T21:59:00.000Z" },
      sessionState: { conversation: "archived" as const, turn: "ready" as const },
    } satisfies SessionSnapshot["sessions"][number];

    const pills = menuPresentation({ ...snapshot, sessions: [retainedJob, archived] }, []).pills;
    expect(pills.map(({ id }) => id)).toEqual([]);
  });

  it("presents a successful catalog row as Saved when its original-app route is usable", () => {
    const catalog = {
      ...snapshot.sessions[0]!,
      id: "catalog-only",
      source: "Codex",
      section: "ready" as const,
      subtitle: "Transcript preview",
      presence: {
        state: "unknown" as const,
        evidence: "catalog" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      sessionState: {
        conversation: "unknown" as const,
        turn: "ready" as const,
      },
      canOpenOwner: true,
      ambientEligible: false,
    } satisfies SessionSnapshot["sessions"][number];

    const pill = menuPresentation({ ...snapshot, sessions: [catalog] }, []).navigatorPills[0];
    expect(pill).toMatchObject({
      id: "catalog-only",
      phase: "ready",
      lifecycleStatus: "saved",
      inspector: { status: "Saved", detailRows: [] },
    });
    expect(pill?.accessibilityLabel).toContain(", Saved,");
    expect(pill?.accessibilityLabel).not.toContain("Status unavailable");
  });

  it.each([
    ["Check Claude for current status", "unknown", "catalog", "/repo"],
    ["From Cursor history", undefined, undefined, "/repo"],
    ["From Pi history", "unknown", "catalog", "/repo"],
    ["Closed terminal conversation", "closed", "authoritative_inventory", "/repo"],
    ["Historical provider record", undefined, undefined, "/repo"],
    ["Saved transcript preview", "unknown", "catalog", "Saved transcript preview"],
  ] as const)("uses a useful Saved subtitle for %s", (subtitle, presenceState, presenceEvidence, expectedSubtitle) => {
    const session = {
      ...snapshot.sessions[2]!,
      id: `saved-subtitle-${subtitle.replaceAll(" ", "-").toLowerCase()}`,
      subtitle,
      section: "history" as const,
      presence: presenceState ? {
        state: presenceState,
        evidence: presenceEvidence,
        observedAt: "2026-08-22T21:59:00.000Z",
      } : undefined,
      sessionState: presenceState === "closed" ? {
        conversation: "archived" as const,
        turn: "unknown" as const,
      } : presenceState ? {
        conversation: "unknown" as const,
        turn: "unknown" as const,
      } : undefined,
      canOpenOwner: true,
      ambientEligible: false,
    } satisfies SessionSnapshot["sessions"][number];

    expect(menuPresentation({ ...snapshot, sessions: [session] }, []).navigatorPills[0]?.subtitle)
      .toBe(expectedSubtitle);
  });

  it("explains unavailable presence and opens Sessions instead of focusing without a route", async () => {
    const unknown = {
      ...snapshot.sessions[0]!,
      id: "unknown-no-route",
      source: "Claude Code",
      presence: {
        state: "unknown" as const,
        evidence: "unavailable" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      sessionState: {
        conversation: "unknown" as const,
        turn: "ready" as const,
      },
      canOpenOwner: false,
      ambientEligible: true,
    } satisfies SessionSnapshot["sessions"][number];
    const presented = menuPresentation({ ...snapshot, sessions: [unknown] }, []);
    expect(presented.navigatorPills).toEqual([]);

    const focused: string[] = [];
    const dispatched: unknown[] = [];
    await activateMenuPill({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: unknown.id,
    }, {
      current: () => ({ ...snapshot, sessions: [unknown] }),
      focusSession: async (id) => { focused.push(id); return undefined; },
    }, (message) => dispatched.push(message));
    expect(focused).toEqual([]);
    expect(dispatched).toEqual([{ type: "native_action", action: "open_sessions" }]);
  });

  it("keeps an unconverted row unavailable across menu presentation in a mixed snapshot", () => {
    const open = {
      ...snapshot.sessions[0]!,
      id: "explicit-open",
      presence: {
        state: "open" as const,
        evidence: "frontend" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      sessionState: {
        conversation: "open" as const,
        turn: "working" as const,
      },
    };
    const legacy = {
      ...snapshot.sessions[4]!,
      id: "legacy-ready",
      lifecycleStatus: "ready" as const,
      attentionTier: "acknowledged_ready" as const,
      presence: undefined,
    };

    const presentation = menuPresentation({ ...snapshot, sessions: [open, legacy] }, []);
    expect(presentation.navigatorPills.find(({ id }) => id === "legacy-ready")).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: { status: "Status unavailable" },
      accessibilityLabel: expect.stringContaining(", Status unavailable,"),
    });
    expect(presentation.pills.map(({ id }) => id)).not.toContain("legacy-ready");
  });

  it.each(["needs_you", "working", "ready", "history"] as const)(
    "keeps retained %s jobs searchable without pills or default overflow", (section) => {
      const catalog: SessionSnapshot = {
        ...snapshot,
        sessions: [...snapshot.sessions, {
          ...snapshot.sessions[0]!, id: "retained", source: "Claude Code",
          section, ambientEligible: false, updatedAt: "2026-08-22T22:00:00.000Z",
        }],
      };
      const before = structuredClone(catalog);
      const presentation = menuPresentation(catalog, []);
      expect(presentation.pills.map(({ id }) => id)).not.toContain("retained");
      expect(presentation.pills.map(({ id }) => id)).toEqual(
        menuPresentation(snapshot, []).pills.map(({ id }) => id),
      );
      expect(presentation.navigatorPills).toContainEqual(expect.objectContaining({
        id: "retained", phase: section, defaultOverflowEligible: false,
      }));
      expect(catalog).toEqual(before);
    },
  );

  it("reports rejected native pill focus instead of silently consuming the click", async () => {
    const dispatched: unknown[] = [];
    const focused: string[] = [];
    await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId: "history" }, {
      current: () => snapshot,
      focusSession: async (id) => {
        focused.push(id);
        return "This turn is still running in Agent Visor.";
      },
    }, (message) => dispatched.push(message));
    expect(focused).toEqual(["history"]);
    expect(dispatched).toEqual([{
      type: "native_effect", action: "session_focus_failed",
      message: "This turn is still running in Agent Visor.",
    }]);
  });

  it("persists a correlated failed click without session names or arbitrary errors", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "visor-click-"));
    try {
      const diagnostics = new NavigationDiagnostics(root);
      await diagnostics.run("private-session", "standard", async () => {
        navigationStep("focus_check", { focusReason: "metadata_missing", outcome: "failed" });
        navigationStep("focus_check", { focusReason: "secret-token-in-reason", outcome: "failed" });
        await activateMenuPill({
          version: 1, type: "event", event: "activate_pill", sessionId: "private-session",
        }, { current: () => snapshot, focusSession: async () => "secret-token-in-error" }, () => {});
      });
      await diagnostics.flush();
      const file = path.join(root, "diagnostics/pill-navigation.jsonl");
      const text = await readFile(file, "utf8");
      const records = text.trim().split("\n").map(line => JSON.parse(line));
      expect(records.map(record => record.stage)).toEqual(["received", "focus_check", "focus_check", "failed"]);
      expect(records[1].focusReason).toBe("metadata_missing");
      expect(records[2]).not.toHaveProperty("focusReason");
      expect(new Set(records.map(record => record.clickId)).size).toBe(1);
      expect(records[0].sessionHash).toMatch(/^[0-9a-f]{16}$/);
      expect(text).not.toContain("private-session");
      expect(text).not.toContain("secret-token");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("includes native activation transit time without calling daemon time the full visible latency", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "visor-click-"));
    try {
      const diagnostics = new NavigationDiagnostics(root);
      await diagnostics.run("session", "standard", async () => navigationStep("completed"), "pill", Date.now() - 100);
      await diagnostics.flush();
      const records = (await readFile(path.join(root, "diagnostics/pill-navigation.jsonl"), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      expect(records[0].nativeElapsedMs).toBeGreaterThanOrEqual(100);
      expect(records[1].nativeElapsedMs).toBeGreaterThanOrEqual(records[0].nativeElapsedMs);
      expect(records[0].nativeElapsedMs - records[0].elapsedMs).toBeGreaterThanOrEqual(100);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("caps click log retention and continues navigation when diagnostics cannot be written", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "visor-click-"));
    try {
      const directory = path.join(root, "diagnostics");
      const file = path.join(directory, "pill-navigation.jsonl");
      await mkdir(directory);
      await writeFile(file, " ".repeat(262_143), { mode: 0o600 });
      const diagnostics = new NavigationDiagnostics(root);
      const focusSession = vi.fn(async () => undefined);
      const click = () => activateMenuPill({
        version: 1, type: "event", event: "activate_pill", sessionId: "history",
      }, { current: () => snapshot, focusSession }, () => {});
      await diagnostics.run("history", "standard", click);
      await diagnostics.flush();
      expect((await stat(file)).size).toBeLessThanOrEqual(262_144);
      expect((await stat(file + ".previous")).size).toBe(262_143);
      // A path that is a file cannot become a diagnostics directory.
      await writeFile(path.join(root, "unwritable-root"), "fixture");
      const unavailable = new NavigationDiagnostics(path.join(root, "unwritable-root"));
      await unavailable.run("history", "standard", click);
      await unavailable.flush();
      expect(focusSession).toHaveBeenCalledTimes(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("acknowledges a dismissed failure pill without focusing its owner", async () => {
    const failed = { ...snapshot, sessions: [{ ...snapshot.sessions[0]!, failureAlert: true }] };
    const acknowledgeFailure = vi.fn();
    const focusSession = vi.fn(async () => undefined);
    const dispatched: unknown[] = [];
    await activateMenuPill({
      version: 1, type: "event", event: "activate_pill", sessionId: failed.sessions[0]!.id, intent: "dismiss",
    }, { current: () => failed, focusSession, acknowledgeFailure }, (message) => dispatched.push(message));
    expect(acknowledgeFailure).toHaveBeenCalledExactlyOnceWith(failed.sessions[0]!.id);
    expect(focusSession).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
  });

  it("orders active pills by attention", () => {
    const { navigatorPills: _, ...presentation } = menuPresentation(snapshot, []);
    expect({
      ...presentation,
      pills: presentation.pills.map(({ inspector: _, ...pill }) => pill),
    }).toEqual({
      pills: [
        {
          id: "approval",
          title: "Approve release",
          subtitle: "Approval required",
          source: "Claude Code",
          project: "agent-visor",
          owner: "Ghostty",
          phase: "needs_you",
          lifecycleStatus: "needs_you",
          priority: 0,
          defaultOverflowEligible: true,
          accessibilityLabel: "Approve release, Needs you, Claude Code, agent-visor",
        },
        {
          id: "ready",
          title: "Review result",
          subtitle: "Ready to continue",
          source: "Cursor",
          project: "agent-visor",
          owner: "Cursor",
          phase: "ready",
          lifecycleStatus: "ready",
          priority: 1,
          defaultOverflowEligible: true,
          accessibilityLabel: "Review result, Ready, Cursor, agent-visor",
        },
        {
          id: "work",
          title: "Build menu",
          subtitle: "Agent is working",
          source: "Pi",
          project: "agent-visor",
          owner: "Ghostty",
          phase: "working",
          lifecycleStatus: "working",
          priority: 2,
          defaultOverflowEligible: true,
          accessibilityLabel: "Build menu, Working, Pi, agent-visor",
        },
        {
          id: "history",
          title: "Old session",
          subtitle: "Session ended",
          source: "Codex",
          project: "agent-visor",
          owner: "Codex",
          phase: "history",
          lifecycleStatus: "historical",
          priority: 3,
          defaultOverflowEligible: true,
          accessibilityLabel: "Old session, Historical, Codex, agent-visor",
        },
      ],
      usageGlances: [],
    });
  });

  it("keeps acknowledged Ready behind Working in the shared attention order", () => {
    const presentation = menuPresentation({
      ...snapshot,
      sessions: [
        { ...snapshot.sessions[4]!, attentionTier: "acknowledged_ready" },
        { ...snapshot.sessions[0]!, attentionTier: "working" },
      ],
    }, []);

    expect(presentation.pills.map(({ id, attentionTier }) => ({ id, attentionTier }))).toEqual([
      { id: "work", attentionTier: "working" },
      { id: "ready", attentionTier: "acknowledged_ready" },
    ]);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "shared-attention",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);
  });

  it("marks an inactive Ready pill gray without changing its lifecycle or hiding it", () => {
    const sourceSnapshot: SessionSnapshot = {
      ...snapshot,
      sessions: [{
        ...snapshot.sessions[4]!,
        source: "Codex",
        section: "history",
        lifecycleStatus: "ready",
        attentionTier: "history",
        updatedAt: "2026-08-22T21:29:59.999Z",
      }],
    };
    const before = structuredClone(sourceSnapshot);
    const presentation = menuPresentation(sourceSnapshot, []);

    for (const pills of [presentation.pills, presentation.navigatorPills]) {
      expect(pills).toHaveLength(1);
      expect(pills[0]).toMatchObject({
        inactive: true,
        lifecycleStatus: "ready",
        attentionTier: "history",
        inspector: { status: "Ready" },
      });
    }
    expect(sourceSnapshot).toEqual(before);
  });

  it.each([
    ["2026-08-22T21:30:00.001Z", false],
    ["2026-08-22T21:30:00.000Z", true],
    ["2026-08-22T21:29:59.999Z", true],
  ] as const)("uses the 30-minute agent-activity boundary for %s", (updatedAt, inactive) => {
    for (const source of ["Codex", "Claude Code", "Pi", "Paseo", "Cursor"]) {
      const session = {
        ...snapshot.sessions[4]!, source, updatedAt, attentionTier: "acknowledged_ready" as const,
      };
      const presentation = menuPresentation({ ...snapshot, sessions: [session] }, []);
      expect(Boolean(presentation.pills[0]?.inactive)).toBe(inactive);
      expect(presentation.pills[0]?.lifecycleStatus).toBe("ready");
    }
  });

  it("preserves old unopened completions and active questions or work", () => {
    const presentation = menuPresentation({
      ...snapshot,
      sessions: [
        { ...snapshot.sessions[4]!, updatedAt: "2026-08-21T22:00:00.000Z", attentionTier: "ready", completionUnseen: true },
        { ...snapshot.sessions[0]!, updatedAt: "2026-08-21T22:00:00.000Z", lifecycleStatus: "working" },
        { ...snapshot.sessions[3]!, updatedAt: "2026-08-21T22:00:00.000Z", lifecycleStatus: "needs_you" },
      ],
    }, []);
    expect(presentation.pills.map(pill => [pill.id, pill.lifecycleStatus, Boolean(pill.inactive)])).toEqual([
      ["approval", "needs_you", false], ["ready", "ready", false], ["work", "working", false],
    ]);
    expect(presentation.pills[1]).toMatchObject({ completionUnseen: true, attentionTier: "ready" });
  });

  it("refreshes inactivity only after new agent activity or a genuine turn change", () => {
    const session = {
      ...snapshot.sessions[4]!, updatedAt: "2026-08-22T21:29:59.999Z", attentionTier: "acknowledged_ready" as const,
    };
    const project = (current: SessionSnapshot["sessions"][number]) => menuPresentation({ ...snapshot, sessions: [current] }, []).pills[0];
    expect(project(session)).toMatchObject({ inactive: true, lifecycleStatus: "ready" });
    expect(project({ ...session, section: "working", lifecycleStatus: "working" })?.inactive).toBeUndefined();
    const fresh = project({ ...session, updatedAt: "2026-08-22T22:00:00.000Z" });
    expect(fresh?.inactive).toBeUndefined();
    expect(fresh?.lifecycleStatus).toBe("ready");
    expect(session.updatedAt).toBe("2026-08-22T21:29:59.999Z");
  });

  it("moves stale Claude Ready rows behind fresh completed work without changing turn evidence", () => {
    const now = Date.parse("2026-08-22T22:00:00.000Z");
    const sourceSnapshot = {
      ...snapshot,
      sessions: [
        {
          ...snapshot.sessions[4]!,
          id: "fresh-claude",
          source: "Claude Code",
          updatedAt: new Date(now - TRANSCRIPT_STALE_CEILING_MS + 1).toISOString(),
        },
        {
          ...snapshot.sessions[4]!,
          id: "stale-claude",
          source: "Claude Code",
          updatedAt: new Date(now - TRANSCRIPT_STALE_CEILING_MS - 1).toISOString(),
        },
        {
          ...snapshot.sessions[0]!,
          id: "old-working-claude",
          source: "Claude Code",
          updatedAt: new Date(now - 8 * 60 * 60 * 1_000).toISOString(),
        },
      ],
    } satisfies SessionSnapshot;
    const before = structuredClone(sourceSnapshot);
    const presentation = menuPresentation(sourceSnapshot, [], now);

    expect(presentation.pills.map(({ id, phase, attentionTier }) => ({ id, phase, attentionTier }))).toEqual([
      { id: "fresh-claude", phase: "ready", attentionTier: undefined },
      { id: "old-working-claude", phase: "working", attentionTier: undefined },
      { id: "stale-claude", phase: "ready", attentionTier: "history" },
    ]);
    expect(sourceSnapshot).toEqual(before);
    expect(sourceSnapshot.sessions[1]).toMatchObject({
      section: "ready",
      subtitle: "Ready to continue",
    });
  });

  it("orders inactive Ready with gray History by recency without rewriting source state", () => {
    const now = Date.parse("2026-08-22T22:00:00.000Z");
    const staleClaude: SessionSnapshot["sessions"][number] = {
      ...snapshot.sessions[4]!,
      id: "stale-claude",
      source: "Claude Code",
      attentionTier: "acknowledged_ready",
      updatedAt: new Date(now - TRANSCRIPT_STALE_CEILING_MS - 1).toISOString(),
      sessionState: {
        conversation: "open",
        turn: "ready",
      },
    };
    const recentHistory: SessionSnapshot["sessions"][number] = {
      ...snapshot.sessions[1]!,
      id: "newer-history",
      source: "Codex",
      updatedAt: new Date(now - 5 * 60 * 1_000).toISOString(),
    };
    const sourceSnapshot = { ...snapshot, sessions: [staleClaude, recentHistory] };
    const before = structuredClone(sourceSnapshot);
    const presentation = menuPresentation(sourceSnapshot, [], now);

    expect(presentation.pills.map(({ id }) => id)).toEqual([
      "newer-history", "stale-claude",
    ]);
    expect(presentation.pills[1]).toMatchObject({
      id: "stale-claude",
      phase: "ready",
      lifecycleStatus: "ready",
      inactive: true,
      attentionTier: "history",
      subtitle: "Ready to continue",
      inspector: { status: "Ready" },
      accessibilityLabel: "Review result, Ready, Inactive, Claude Code, agent-visor",
    });
    expect(sourceSnapshot).toEqual(before);
    expect(sourceSnapshot.sessions[0]).toMatchObject({
      section: "ready",
      subtitle: "Ready to continue",
      sessionState: { turn: "ready" },
    });
  });

  it("groups every neutral History lifecycle after Ready and keeps recency ties stable", () => {
    const historyRows = [
      {
        ...snapshot.sessions[4]!,
        id: "ready-older",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "ready" as const,
        updatedAt: "2026-08-22T21:50:00.000Z",
      },
      {
        ...snapshot.sessions[4]!,
        id: "ready-newer",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "ready" as const,
        updatedAt: "2026-08-22T21:55:00.000Z",
      },
      {
        ...snapshot.sessions[1]!,
        id: "closed-newer",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "closed" as const,
        updatedAt: "2026-08-22T21:59:00.000Z",
      },
      {
        ...snapshot.sessions[1]!,
        id: "historical-older",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "historical" as const,
        updatedAt: "2026-08-22T19:00:00.000Z",
      },
      {
        ...snapshot.sessions[1]!,
        id: "unavailable-tie-b",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "unavailable" as const,
        updatedAt: "2026-08-22T20:30:00.000Z",
      },
      {
        ...snapshot.sessions[1]!,
        id: "unavailable-tie-a",
        section: "history" as const,
        attentionTier: "history" as const,
        lifecycleStatus: "unavailable" as const,
        updatedAt: "2026-08-22T20:30:00.000Z",
      },
    ] satisfies SessionSnapshot["sessions"];

    const presentation = menuPresentation({ ...snapshot, sessions: historyRows }, []);
    for (const rows of [presentation.pills, presentation.navigatorPills]) {
      expect(rows.map(({ id }) => id)).toEqual([
        "ready-newer",
        "ready-older",
        "closed-newer",
        "unavailable-tie-a",
        "unavailable-tie-b",
        "historical-older",
      ]);
    }
  });

  it("moves a History row ahead of neutral rows after a genuine Ready transition", () => {
    const neutral = {
      ...snapshot.sessions[1]!,
      id: "neutral",
      section: "history" as const,
      attentionTier: "history" as const,
      lifecycleStatus: "historical" as const,
      updatedAt: "2026-08-22T21:00:00.000Z",
    };
    const session = {
      ...snapshot.sessions[1]!,
      id: "transition",
      section: "history" as const,
      attentionTier: "history" as const,
      lifecycleStatus: "historical" as const,
      updatedAt: "2026-08-22T20:00:00.000Z",
    };

    expect(menuPresentation({ ...snapshot, sessions: [session, neutral] }, []).pills.map(({ id }) => id)).toEqual([
      "neutral", "transition",
    ]);
    const ready = {
      ...session,
      updatedAt: "2026-08-22T22:00:00.000Z",
      lifecycleStatus: "ready" as const,
      sessionState: {
        conversation: "open" as const,
        turn: "ready" as const,
      },
    };
    expect(menuPresentation({ ...snapshot, sessions: [ready, neutral] }, []).pills.map(({ id }) => id)).toEqual([
      "transition", "neutral",
    ]);
  });

  it("puts unopened completions before running work and opened completions", () => {
    const presentation = menuPresentation({
      ...snapshot,
      sessions: [
        { ...snapshot.sessions[4]!, id: "old-unseen", attentionTier: "ready", updatedAt: "2026-09-06T04:12:00.000Z" },
        { ...snapshot.sessions[4]!, id: "new-unseen", attentionTier: "ready", updatedAt: "2026-09-07T01:08:00.000Z" },
        { ...snapshot.sessions[4]!, id: "seen", attentionTier: "acknowledged_ready", updatedAt: "2026-09-07T02:08:00.000Z" },
        { ...snapshot.sessions[0]!, attentionTier: "working", updatedAt: "2026-09-07T02:04:00.000Z" },
        { ...snapshot.sessions[3]!, attentionTier: "needs_you" },
        snapshot.sessions[1]!,
      ],
    }, []);

    for (const pills of [presentation.pills, presentation.navigatorPills]) {
      expect(pills.map(({ id }) => id)).toEqual(["approval", "new-unseen", "old-unseen", "work", "seen", "history"]);
      expect(pills.map(({ priority }) => priority)).toEqual([0, 1, 2, 3, 4, 5]);
    }
  });

  it("bounds titles at the native helper boundary", () => {
    const presentation = menuPresentation({
      ...snapshot,
      sessions: [{ ...snapshot.sessions[0]!, title: "x".repeat(500) }],
    }, []);

    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "menu",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);
    expect(presentation.pills[0]?.title).toHaveLength(256);
  });

  it("keeps source-backed recent Codex history as a physical recent pill", () => {
    const presentation = menuPresentation(snapshot, []);

    expect(presentation.pills.map(({ id }) => id)).toContain("history");
    expect(presentation.navigatorPills.map(({ id }) => id)).toContain("history");
    expect(presentation.pills.find(({ id }) => id === "history")).toMatchObject({
      phase: "history",
      priority: 3,
      accessibilityLabel: "Old session, Historical, Codex, agent-visor",
      defaultOverflowEligible: true,
    });
  });

  it("keeps Codex automation searchable without a physical pill or raw prompt title", () => {
    const prompt = "Current message from an automation run: " + "secret prompt";
    const presentation = menuPresentation({
      ...snapshot,
      sessions: [{
        ...snapshot.sessions[1]!,
        id: "codex-exec",
        title: prompt,
        project: "agent-visor",
        sessionClass: "automation",
        section: "ready",
        updatedAt: "2026-08-22T22:00:00.000Z",
      }],
    }, []);

    expect(presentation.pills).toEqual([]);
    expect(presentation.navigatorPills).toMatchObject([{
      id: "codex-exec",
      title: "Codex automation · agent-visor",
      defaultOverflowEligible: false,
    }]);
    expect(presentation.navigatorPills[0]?.title).not.toContain(prompt);
  });

  it("uses the project to distinguish untitled Codex pills", () => {
    const codexSessions: SessionSnapshot = {
      type: "session_snapshot",
      revision: 1,
      sessions: [
        {
          ...snapshot.sessions[1]!,
          id: "codex-root",
          title: "Codex session",
          project: "/",
          cwd: "/",
          section: "ready",
          updatedAt: "2026-08-25T16:19:50.877Z",
        },
        {
          ...snapshot.sessions[1]!,
          id: "codex-codes",
          title: "Codex session",
          project: "Codes",
          cwd: "/Users/me/Codes",
          section: "ready",
          updatedAt: "2026-08-25T16:19:45.919Z",
        },
      ],
    };

    const pills = menuPresentation(codexSessions, []).pills;

    expect(pills.map(({ title }) => title)).toEqual(["Codex · /", "Codex · Codes"]);
    expect(pills.map(({ accessibilityLabel }) => accessibilityLabel)).toEqual([
      "Codex · /, Ready, Codex, /",
      "Codex · Codes, Ready, Codex, Codes",
    ]);
  });

  it("hides ownerless transcript history from the native navigator and menu bar", () => {
    const presentation = menuPresentation(snapshot, []);

    expect(presentation.pills.map(({ id }) => id)).not.toContain("history-transcript-only");
    expect(presentation.navigatorPills.map(({ id }) => id)).not.toContain("history-transcript-only");
  });

  it("builds the Swift inspector content from authoritative session fields", () => {
    const presentation = menuPresentation(snapshot, []);

    expect(presentation.pills.find((pill) => pill.id === "work")?.inspector).toEqual({
      status: "Working",
      runtimeItems: ["Pi · Ghostty"],
      detailRows: [],
      projectPath: "/repo",
      activityAt: "2026-08-22T21:00:00.000Z",
    });
  });

  it("omits project, inspector projectPath, and empty accessibility segments for workspace-less sessions while preserving multi-folder labels", () => {
    const presentation = menuPresentation({
      type: "session_snapshot",
      revision: 5,
      sessions: [
        {
          id: "ag-personal",
          title: "Weekend trip ideas",
          subtitle: "Ready to continue",
          source: "Antigravity",
          owner: "Antigravity",
          section: "ready",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:58:00.000Z" },
          sessionState: { conversation: "open", turn: "ready" },
          updatedAt: "2026-08-22T21:58:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "ag-saved",
          title: "Saved personal chat",
          subtitle: "Ready to continue",
          source: "Antigravity",
          owner: "Antigravity",
          section: "history",
          presence: { state: "unknown", evidence: "catalog", observedAt: "2026-08-22T21:50:00.000Z" },
          sessionState: { conversation: "unknown", turn: "ready" },
          updatedAt: "2026-08-22T21:50:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "ag-multi",
          title: "Cross-repo refactor",
          subtitle: "Working",
          source: "Antigravity",
          project: "agent-visor +1",
          owner: "Antigravity",
          cwd: path.join(os.homedir(), "Codes", "agent-visor"),
          section: "working",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:00.000Z" },
          sessionState: { conversation: "open", turn: "working" },
          updatedAt: "2026-08-22T21:59:00.000Z",
          canOpenOwner: true,
        },
      ],
    }, []);

    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "workspace-less-menu",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);

    const personal = presentation.pills.find((pill) => pill.id === "ag-personal")!;
    expect("project" in personal).toBe(false);
    expect("projectPath" in personal.inspector).toBe(false);
    expect(personal.inspector).toEqual({
      status: "Ready",
      runtimeItems: ["Antigravity"],
      detailRows: [],
      activityAt: "2026-08-22T21:58:00.000Z",
    });
    expect(personal.accessibilityLabel).toBe("Weekend trip ideas, Ready, Antigravity");

    const saved = presentation.pills.find((pill) => pill.id === "ag-saved")!;
    expect(saved.subtitle).toBe("");
    expect("project" in saved).toBe(false);
    expect("projectPath" in saved.inspector).toBe(false);

    const multi = presentation.pills.find((pill) => pill.id === "ag-multi")!;
    expect(multi.project).toBe("agent-visor +1");
    expect(multi.inspector.projectPath).toBe("~/Codes/agent-visor");
    expect(multi.accessibilityLabel).toBe("Cross-repo refactor, Working, Antigravity, agent-visor +1");
  });

  it("formats non-Codex and workspace-less automations without hardcoding Codex automation", () => {
    const presentation = menuPresentation({
      type: "session_snapshot",
      revision: 6,
      sessions: [
        {
          id: "ag-auto",
          title: "Nightly changelog",
          subtitle: "Ready",
          source: "Antigravity",
          owner: "Antigravity",
          section: "ready",
          sessionClass: "automation",
          updatedAt: "2026-08-22T21:59:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "codex-auto-no-project",
          title: "secret automation prompt",
          subtitle: "Ready",
          source: "Codex",
          owner: "Codex",
          section: "ready",
          sessionClass: "automation",
          updatedAt: "2026-08-22T21:58:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "codex-untitled-no-project",
          title: "Codex session",
          subtitle: "Ready",
          source: "Codex",
          owner: "Codex",
          section: "ready",
          updatedAt: "2026-08-22T21:57:00.000Z",
          canOpenOwner: true,
        },
      ],
    }, []);

    expect(presentation.pills.map(({ id }) => id)).toEqual(["codex-untitled-no-project"]);
    expect(presentation.pills[0]?.title).toBe("Codex session");
    expect(presentation.navigatorPills.find((pill) => pill.id === "ag-auto")?.title)
      .toBe("Nightly changelog");
    expect(presentation.navigatorPills.find((pill) => pill.id === "codex-auto-no-project")?.title)
      .toBe("Codex automation");
  });

  it("routes pill and banner activation to the owner instead of a native action", () => {
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "approval",
    }, snapshot)).toBeUndefined();
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "notification_action",
      action: "activate",
      sessionId: "approval",
    }, snapshot)).toBeUndefined();
    const ownerless = {
      ...snapshot,
      sessions: [{ ...snapshot.sessions[0], id: "ownerless", canOpenOwner: false }],
    };
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "ownerless",
    }, ownerless)).toBeUndefined();
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "open_sessions",
    }, snapshot)).toEqual({ type: "native_action", action: "open_sessions" });
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "toggle_sessions",
    }, snapshot)).toEqual({ type: "native_action", action: "toggle_sessions" });
    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "open_settings",
    }, snapshot)).toEqual({ type: "native_action", action: "open_settings" });
  });

  it("leaves ownerless Saved catalog rows without a native action", () => {
    const saved = {
      ...snapshot.sessions[0]!,
      id: "saved-catalog",
      section: "history" as const,
      presence: {
        state: "unknown" as const,
        evidence: "catalog" as const,
        observedAt: "2026-08-22T21:59:00.000Z",
      },
      canOpenOwner: false,
      ambientEligible: false,
    } satisfies SessionSnapshot["sessions"][number];

    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: saved.id,
    }, { ...snapshot, sessions: [saved] })).toBeUndefined();
  });

  it("fails closed when a stale normal click has no owner route", async () => {
    const ownerless = {
      ...snapshot,
      sessions: [{
        ...snapshot.sessions[2]!,
        id: "ownerless-normal-click",
        canOpenOwner: false,
      }],
    };

    expect(nativeActionFor({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "ownerless-normal-click",
    }, ownerless)).toBeUndefined();

    const dispatch = vi.fn();
    const error = "The original app for this session is no longer available. Search again.";
    const focusSession = vi.fn(async () => error);
    await activateMenuPill({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "ownerless-normal-click",
    }, {
      current: () => ownerless,
      focusSession,
    }, dispatch);
    expect(focusSession).toHaveBeenCalledExactlyOnceWith("ownerless-normal-click");
    expect(dispatch).toHaveBeenCalledWith({
      type: "native_effect",
      action: "session_focus_failed",
      message: error,
    });
  });
});


describe("native menu activity window", () => {
  it("caps both surfaces at seven days across phases and leaves the full catalog intact", () => {
    const now = Date.parse("2026-09-08T12:00:00Z");
    const cutoff = now - 7 * 24 * 60 * 60 * 1_000;
    const sessions = (["needs_you", "working", "ready", "history"] as const).flatMap((section) =>
      [cutoff - 1, cutoff, cutoff + 1].map((time, index) => ({
        ...snapshot.sessions[0]!, id: `${section}-${index}`, section,
        updatedAt: new Date(time).toISOString(),
      })));
    sessions.push({ ...sessions[0]!, id: "invalid", updatedAt: "invalid" });
    const catalog = { ...snapshot, sessions };
    const before = structuredClone(catalog);
    const menu = menuPresentation(catalog, [], now);
    for (const rows of [menu.pills, menu.navigatorPills]) {
      expect(rows).toHaveLength(8);
      expect(rows.every(({ id }) => id.endsWith("-1") || id.endsWith("-2"))).toBe(true);
    }
    expect(catalog).toEqual(before);
    // Time alone expires the boundary rows; fresh activity returns an older row.
    expect(menuPresentation(catalog, [], now + 1).navigatorPills).toHaveLength(4);
    sessions[0]!.updatedAt = new Date(now).toISOString();
    expect(menuPresentation(catalog, [], now).pills.some(({ id }) => id === "needs_you-0")).toBe(true);
  });
});

describe("mainAgentReady pill projection", () => {
  it("emits mainAgentReady only on working subagent pills with mainReady true and keeps them ranked behind ready", () => {
    const now = Date.parse("2026-08-22T22:00:00Z");
    const subagentSnapshot: SessionSnapshot = {
      type: "session_snapshot",
      revision: 12,
      sessions: [
        {
          id: "unopened-ready",
          title: "Finished task",
          subtitle: "Ready to continue",
          source: "Antigravity",
          owner: "Antigravity",
          section: "ready",
          lifecycleStatus: "ready",
          attentionTier: "ready",
          completionUnseen: true,
          updatedAt: "2026-08-22T21:58:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "working-main-ready",
          title: "Waiting on subagents",
          subtitle: "2 agents running · explorer",
          source: "Antigravity",
          owner: "Antigravity",
          section: "working",
          lifecycleStatus: "working",
          runningAgents: { count: 2, description: "explorer", mainReady: true },
          updatedAt: "2026-08-22T21:59:30.000Z",
          canOpenOwner: true,
        },
        {
          id: "working-main-busy",
          title: "Both busy",
          subtitle: "1 agent running · coder",
          source: "Antigravity",
          owner: "Antigravity",
          section: "working",
          lifecycleStatus: "working",
          runningAgents: { count: 1, description: "coder" },
          updatedAt: "2026-08-22T21:59:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "stale-ready-with-agents",
          title: "Already finished",
          subtitle: "Ready to continue",
          source: "Antigravity",
          owner: "Antigravity",
          section: "ready",
          lifecycleStatus: "ready",
          runningAgents: { count: 1, mainReady: true },
          updatedAt: "2026-08-22T21:57:00.000Z",
          canOpenOwner: true,
        },
      ],
    };

    const presentation = menuPresentation(subagentSnapshot, [], now);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "menu-main-ready",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);

    // Unopened Ready stays ahead of Working even when mainReady is true.
    expect(presentation.pills.map((pill) => pill.id)).toEqual([
      "unopened-ready",
      "stale-ready-with-agents",
      "working-main-ready",
      "working-main-busy",
    ]);

    const mainReadyPill = presentation.pills.find((pill) => pill.id === "working-main-ready")!;
    expect(mainReadyPill).toMatchObject({
      phase: "working",
      lifecycleStatus: "working",
      backgroundAgentCount: 2,
      mainAgentReady: true,
    });
    expect(mainReadyPill.completionUnseen).toBeUndefined();

    const mainBusyPill = presentation.pills.find((pill) => pill.id === "working-main-busy")!;
    expect(mainBusyPill.backgroundAgentCount).toBe(1);
    expect(mainBusyPill.mainAgentReady).toBeUndefined();

    const readyPill = presentation.pills.find((pill) => pill.id === "stale-ready-with-agents")!;
    expect(readyPill.backgroundAgentCount).toBeUndefined();
    expect(readyPill.mainAgentReady).toBeUndefined();
  });

  it("emits backgroundAgentCount on needs_you without mainAgentReady and drops agents on inactive lifecycles", () => {
    const now = Date.parse("2026-08-22T22:00:00Z");
    const snapshot: SessionSnapshot = {
      type: "session_snapshot",
      revision: 13,
      sessions: [
        {
          id: "needs-you-with-agents",
          title: "Waiting for answer",
          subtitle: "Answer required",
          source: "Antigravity",
          owner: "Antigravity",
          section: "needs_you",
          lifecycleStatus: "needs_you",
          attentionTier: "needs_you",
          attention: { kind: "question", evidence: "current", observedAt: "2026-08-22T21:59:45.000Z" },
          sessionState: { conversation: "open", turn: "needs_you", route: "verified" },
          runningAgents: { count: 2, description: "explorer", mainReady: true },
          updatedAt: "2026-08-22T21:59:45.000Z",
          canOpenOwner: true,
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:45.000Z" },
        },
        {
          id: "saved-with-stale-agents",
          title: "Saved chat",
          subtitle: "Saved in Antigravity",
          source: "Antigravity",
          owner: "Antigravity",
          section: "history",
          lifecycleStatus: "saved",
          runningAgents: { count: 1, description: "coder", mainReady: true },
          updatedAt: "2026-08-22T21:59:00.000Z",
          canOpenOwner: true,
          presence: { state: "unknown", evidence: "catalog", observedAt: "2026-08-22T21:59:00.000Z" },
        },
        {
          id: "closed-with-stale-agents",
          title: "Closed chat",
          subtitle: "Closed",
          source: "Claude",
          owner: "Ghostty",
          section: "history",
          lifecycleStatus: "closed",
          runningAgents: { count: 1, mainReady: true },
          updatedAt: "2026-08-22T21:58:00.000Z",
          canOpenOwner: true,
          presence: { state: "closed", evidence: "authoritative_inventory", observedAt: "2026-08-22T21:58:00.000Z" },
        },
        {
          id: "unavailable-with-stale-agents",
          title: "Unavailable chat",
          subtitle: "Status unavailable",
          source: "Antigravity",
          owner: "Antigravity",
          section: "history",
          lifecycleStatus: "unavailable",
          runningAgents: { count: 1, mainReady: true },
          updatedAt: "2026-08-22T21:57:00.000Z",
          canOpenOwner: true,
          presence: { state: "unknown", evidence: "unavailable", observedAt: "2026-08-22T21:57:00.000Z" },
        },
      ],
    };

    const presentation = menuPresentation(snapshot, [], now);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "menu-needs-you-agents",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);

    const needsYouPill = presentation.pills.find((pill) => pill.id === "needs-you-with-agents")!;
    expect(needsYouPill).toMatchObject({
      phase: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Answer required",
      backgroundAgentCount: 2,
    });
    expect(needsYouPill.mainAgentReady).toBeUndefined();
    expect(needsYouPill.inspector?.detailRows).toContainEqual({
      label: "Agents",
      value: "2 running · explorer",
    });
    expect(needsYouPill.accessibilityLabel).toContain("2 agents running");

    for (const [id, expectedStatus] of [
      ["saved-with-stale-agents", "saved"],
      ["closed-with-stale-agents", "closed"],
      ["unavailable-with-stale-agents", "unavailable"],
    ] as const) {
      const pill = presentation.navigatorPills.find((candidate) => candidate.id === id)!;
      expect(pill).toMatchObject({ lifecycleStatus: expectedStatus });
      expect(pill.backgroundAgentCount).toBeUndefined();
      expect(pill.mainAgentReady).toBeUndefined();
    }

    const legacyHistoricalPresentation = menuPresentation({
      type: "session_snapshot",
      revision: 14,
      sessions: [{
        id: "historical-with-stale-agents",
        title: "Historical chat",
        subtitle: "Historical",
        source: "Claude",
        owner: "Cursor",
        section: "history",
        lifecycleStatus: "historical",
        runningAgents: { count: 1, mainReady: true },
        updatedAt: "2026-08-22T21:56:00.000Z",
        canOpenOwner: true,
      }],
    }, [], now);
    const historicalPill = legacyHistoricalPresentation.navigatorPills.find(
      (candidate) => candidate.id === "historical-with-stale-agents",
    )!;
    expect(historicalPill).toMatchObject({ lifecycleStatus: "historical" });
    expect(historicalPill.backgroundAgentCount).toBeUndefined();
    expect(historicalPill.mainAgentReady).toBeUndefined();
  });

  it("formats Main ready hover rows, subtitles, and accessibility copy only for working main-ready subagent sessions", () => {
    const now = Date.parse("2026-08-22T22:00:00Z");
    const copySnapshot: SessionSnapshot = {
      type: "session_snapshot",
      revision: 13,
      sessions: [
        {
          id: "ag-main-ready-named",
          title: "Waiting on subagents",
          subtitle: "2 agents running · explorer",
          source: "Antigravity",
          owner: "Antigravity",
          section: "working",
          lifecycleStatus: "working",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:30.000Z" },
          sessionState: { conversation: "open", turn: "working" },
          runningAgents: { count: 2, description: "explorer", mainReady: true },
          updatedAt: "2026-08-22T21:59:30.000Z",
          canOpenOwner: true,
        },
        {
          id: "claude-main-ready-single",
          title: "Single background worker",
          subtitle: "1 agent running",
          source: "Claude Code",
          owner: "Ghostty",
          section: "working",
          lifecycleStatus: "working",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:20.000Z" },
          sessionState: { conversation: "open", turn: "working" },
          runningAgents: { count: 1, mainReady: true },
          updatedAt: "2026-08-22T21:59:20.000Z",
          canOpenOwner: true,
        },
        {
          id: "ag-main-busy",
          title: "Both busy",
          subtitle: "1 agent running · coder",
          source: "Antigravity",
          owner: "Antigravity",
          section: "working",
          lifecycleStatus: "working",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:10.000Z" },
          sessionState: { conversation: "open", turn: "working" },
          runningAgents: { count: 1, description: "coder", mainReady: false },
          updatedAt: "2026-08-22T21:59:10.000Z",
          canOpenOwner: true,
        },
        {
          id: "needs-you-question",
          title: "Clarify API shape",
          subtitle: "Answer required",
          source: "Antigravity",
          owner: "Antigravity",
          section: "needs_you",
          lifecycleStatus: "needs_you",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:40.000Z" },
          sessionState: { conversation: "open", turn: "needs_you" },
          runningAgents: { count: 2, description: "explorer" },
          updatedAt: "2026-08-22T21:59:40.000Z",
          canOpenOwner: true,
        },
        {
          id: "needs-you-approval-stale-main-ready",
          title: "Approve migration",
          subtitle: "Approval required",
          source: "Claude Code",
          owner: "Ghostty",
          section: "needs_you",
          lifecycleStatus: "needs_you",
          presence: { state: "open", evidence: "runtime", observedAt: "2026-08-22T21:59:35.000Z" },
          sessionState: { conversation: "open", turn: "needs_you" },
          runningAgents: { count: 1, mainReady: true },
          updatedAt: "2026-08-22T21:59:35.000Z",
          canOpenOwner: true,
        },
        {
          id: "saved-stale-agents",
          title: "Saved thread",
          subtitle: "Saved transcript",
          source: "Antigravity",
          owner: "Antigravity",
          section: "history",
          lifecycleStatus: "saved",
          presence: { state: "unknown", evidence: "catalog", observedAt: "2026-08-22T21:55:00.000Z" },
          sessionState: { conversation: "unknown", turn: "ready" },
          runningAgents: { count: 2, description: "stale", mainReady: true },
          updatedAt: "2026-08-22T21:55:00.000Z",
          canOpenOwner: true,
        },
      ],
    };

    const presentation = menuPresentation(copySnapshot, [], now);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "menu-main-ready-copy",
      method: "present_pills",
      params: presentation,
    }).success).toBe(true);

    const byID = new Map(presentation.pills.map((pill) => [pill.id, pill]));

    expect(byID.get("ag-main-ready-named")).toMatchObject({
      subtitle: "Main ready · 2 agents running · explorer",
      backgroundAgentCount: 2,
      mainAgentReady: true,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "Main ready · 2 running · explorer" }],
      },
      accessibilityLabel: "Waiting on subagents, Working, Main ready, 2 agents running, Antigravity",
    });

    expect(byID.get("claude-main-ready-single")).toMatchObject({
      subtitle: "Main ready · 1 agent running",
      backgroundAgentCount: 1,
      mainAgentReady: true,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "Main ready · 1 running" }],
      },
      accessibilityLabel: "Single background worker, Working, Main ready, 1 agent running, Claude Code",
    });

    const busyPill = byID.get("ag-main-busy")!;
    expect(busyPill).toMatchObject({
      subtitle: "1 agent running · coder",
      backgroundAgentCount: 1,
      inspector: {
        status: "Working",
        detailRows: [{ label: "Agents", value: "1 running · coder" }],
      },
      accessibilityLabel: "Both busy, Working, 1 agent running, Antigravity",
    });
    expect(busyPill.mainAgentReady).toBeUndefined();
    expect(busyPill.accessibilityLabel).not.toContain("Main ready");

    const questionPill = byID.get("needs-you-question")!;
    expect(questionPill).toMatchObject({
      subtitle: "Answer required",
      backgroundAgentCount: 2,
      inspector: {
        status: "Needs you",
        detailRows: [{ label: "Agents", value: "2 running · explorer" }],
      },
      accessibilityLabel: "Clarify API shape, Needs you, 2 agents running, Antigravity",
    });
    expect(questionPill.mainAgentReady).toBeUndefined();
    expect(questionPill.accessibilityLabel).not.toContain("Main ready");

    const approvalPill = byID.get("needs-you-approval-stale-main-ready")!;
    expect(approvalPill).toMatchObject({
      subtitle: "Approval required",
      backgroundAgentCount: 1,
      inspector: {
        status: "Needs you",
        detailRows: [{ label: "Agents", value: "1 running" }],
      },
      accessibilityLabel: "Approve migration, Needs you, 1 agent running, Claude Code",
    });
    expect(approvalPill.mainAgentReady).toBeUndefined();
    expect(approvalPill.accessibilityLabel).not.toContain("Main ready");

    const savedPill = byID.get("saved-stale-agents")!;
    expect(savedPill.backgroundAgentCount).toBeUndefined();
    expect(savedPill.mainAgentReady).toBeUndefined();
    expect(savedPill.inspector.detailRows).toEqual([]);
    expect(savedPill.accessibilityLabel).not.toContain("Main ready");
    expect(savedPill.accessibilityLabel).not.toContain("running");
  });

  it("never leaks stale Main ready or agents running subtitles on Status unavailable or Saved pills", () => {
    const now = Date.parse("2026-08-22T22:00:00Z");
    const presentation = menuPresentation({
      type: "session_snapshot",
      revision: 16,
      sessions: [
        {
          id: "unavailable-stale-subtitle",
          title: "Unavailable chat",
          subtitle: "Main ready · 2 agents running · explorer",
          source: "Antigravity",
          owner: "Antigravity",
          cwd: "/Users/me/Codes/agent-visor",
          section: "working",
          lifecycleStatus: "unavailable",
          runningAgents: { count: 2, description: "explorer", mainReady: true },
          updatedAt: "2026-08-22T21:59:50.000Z",
          canOpenOwner: true,
          presence: { state: "unknown", evidence: "unavailable", observedAt: "2026-08-22T21:59:50.000Z" },
        },
        {
          id: "saved-stale-subtitle",
          title: "Saved chat",
          subtitle: "Main ready · 1 agent running · coder",
          source: "Antigravity",
          owner: "Antigravity",
          cwd: "/Users/me/Codes/agent-visor",
          section: "history",
          lifecycleStatus: "saved",
          runningAgents: { count: 1, description: "coder", mainReady: true },
          updatedAt: "2026-08-22T21:59:40.000Z",
          canOpenOwner: true,
          presence: { state: "unknown", evidence: "catalog", observedAt: "2026-08-22T21:59:40.000Z" },
        },
      ],
    }, [], now);

    const unavailablePill = presentation.navigatorPills.find((p) => p.id === "unavailable-stale-subtitle")!;
    expect(unavailablePill).toMatchObject({ lifecycleStatus: "unavailable", subtitle: "" });
    expect(unavailablePill.backgroundAgentCount).toBeUndefined();
    expect(unavailablePill.mainAgentReady).toBeUndefined();
    expect(unavailablePill.accessibilityLabel).not.toContain("Main ready");
    expect(unavailablePill.accessibilityLabel).not.toContain("running");

    const savedPill = presentation.navigatorPills.find((p) => p.id === "saved-stale-subtitle")!;
    expect(savedPill).toMatchObject({ lifecycleStatus: "saved", subtitle: "/Users/me/Codes/agent-visor" });
    expect(savedPill.backgroundAgentCount).toBeUndefined();
    expect(savedPill.mainAgentReady).toBeUndefined();
    expect(savedPill.accessibilityLabel).not.toContain("Main ready");
    expect(savedPill.accessibilityLabel).not.toContain("running");
  });
});
