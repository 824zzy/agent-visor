import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@agent-visor/protocol";
import { withResumeAttemptStates } from "./session-presentation.js";
import {
  changeContentScale,
  escapeStep,
  firstEnabledAction,
  moveMenuIndex,
  moveSessionCursor,
  reconcileSessionCursor,
  shouldLoadMoreSaved,
  switcherActionMenu,
  switcherCommand,
  switcherHints,
  switcherResults,
  switcherRow,
  switcherRowDotColors,
} from "./switcher-model.js";
import { palettes } from "./theme.js";

const now = new Date("2026-08-22T10:00:00.000Z");
const observedAt = "2026-08-22T10:00:00.000Z";

const session = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: id,
  subtitle: "",
  source: "Pi",
  project: "agent-visor",
  owner: "Ghostty",
  cwd: "/tmp/agent-visor",
  section: "working",
  updatedAt: "2026-08-22T09:00:00.000Z",
  canOpenOwner: true,
  ...overrides,
});
const open = (turn: "working" | "ready" | "needs_you" | "unknown") => ({
  presence: { state: "open" as const, evidence: "frontend" as const, observedAt },
  sessionState: { conversation: "open" as const, turn },
});
const saved = { presence: { state: "unknown" as const, evidence: "catalog" as const, observedAt }, section: "history" as const };
const unavailable = {
  presence: { state: "unknown" as const, evidence: "unavailable" as const, observedAt },
  sessionState: { conversation: "unknown" as const, turn: "ready" as const },
};
const ids = (sessions: SessionSummary[]) => sessions.map(({ id }) => id);

describe("switcher results", () => {
  it("lists every usable result, including Saved, in pill attention order", () => {
    const rows = [
      session("saved", { ...saved, updatedAt: "2026-08-22T09:59:00.000Z" }),
      session("working", open("working")),
      session("needs", { ...open("needs_you"), section: "needs_you", updatedAt: "2026-08-20T00:00:00.000Z" }),
      session("unseen", { ...open("ready"), section: "ready", attentionTier: "ready", completionUnseen: true,
        updatedAt: "2026-08-22T08:00:00.000Z" }),
      session("reviewed", { ...open("ready"), section: "ready", attentionTier: "acknowledged_ready",
        updatedAt: "2026-08-22T09:55:00.000Z" }),
      // An unavailable row keeps its section's place, exactly like its pill.
      session("unavailable", { ...unavailable, updatedAt: "2026-08-22T09:30:00.000Z" }),
    ];
    expect(ids(switcherResults(rows, "", now))).toEqual(["needs", "unseen", "unavailable", "working", "reviewed", "saved"]);
  });

  it("orders a reviewed Ready that went inactive with history, like its pill", () => {
    const rows = [
      session("stale-ready", { ...open("ready"), section: "ready", attentionTier: "ready", updatedAt: "2026-08-22T02:00:00.000Z" }),
      session("working", open("working")),
    ];
    expect(ids(switcherResults(rows, "", now))).toEqual(["working", "stale-ready"]);
  });

  it("shows only rows with Open, explicit Resume or a current request", () => {
    const available = session("same-title-open", { ...open("ready"), title: "same title" });
    const hiddenUnroutable = { ...available, id: "same-title-unroutable", canOpenOwner: false, ...saved };
    const resume = {
      ...hiddenUnroutable, id: "closed-resume", title: "closed resume", resumeState: "eligible" as const,
      presence: { state: "closed" as const, evidence: "authoritative_inventory" as const, observedAt },
    };
    const request = {
      ...hiddenUnroutable, id: "unroutable-question", title: "needs input", section: "needs_you" as const,
      attention: { kind: "question" as const, evidence: "current" as const, observedAt },
    };
    const rows = [available, hiddenUnroutable, resume, request];
    expect(ids(switcherResults(rows, "", now))).toEqual(["unroutable-question", "closed-resume", "same-title-open"]);
    expect(ids(switcherResults(rows, "same title", now))).toEqual(["same-title-open"]);
    expect(ids(switcherResults(rows, "needs input", now))).toEqual(["unroutable-question"]);
  });

  it("keeps an admitted Resume attempt visible while a snapshot reconciles its route", () => {
    const hidden = session("resume-reconcile", { ...saved, canOpenOwner: false, resumeState: "unavailable" });
    for (const state of ["reopening", "uncertain"] as const) {
      expect(ids(switcherResults(withResumeAttemptStates([hidden], { [hidden.id]: state }), ""))).toEqual([hidden.id]);
    }
    expect(switcherResults([hidden], "")).toEqual([]);
  });

  it("projects an unconverted row in a mixed snapshot as unavailable", () => {
    const legacy = session("legacy", { section: "ready" });
    const results = switcherResults([legacy, session("modern", open("working"))], "legacy");
    expect(results).toEqual([expect.objectContaining({
      id: "legacy", presence: { state: "unknown", evidence: "unavailable", observedAt: legacy.updatedAt },
    })]);
  });

  it("ranks title matches before metadata matches", () => {
    const rows = [
      session("metadata", { project: "daemon", updatedAt: "2026-08-22T09:59:00.000Z" }),
      session("title", { ...saved, title: "Fix daemon", updatedAt: "2026-08-20T10:00:00.000Z" }),
    ];
    expect(ids(switcherResults(rows, "daemon"))).toEqual(["title", "metadata"]);
  });

  it("keeps a working session with mainReady subagents ranked in the working group", () => {
    const rows = [
      session("saved", { ...saved, updatedAt: "2026-08-22T09:59:00.000Z" }),
      session("reviewed", { ...open("ready"), section: "ready", attentionTier: "acknowledged_ready",
        updatedAt: "2026-08-22T09:58:00.000Z" }),
      session("main-ready-working", {
        ...open("working"),
        updatedAt: "2026-08-22T09:57:00.000Z",
        runningAgents: { count: 2, mainReady: true },
      }),
      session("unseen", { ...open("ready"), section: "ready", attentionTier: "ready", completionUnseen: true,
        updatedAt: "2026-08-22T08:00:00.000Z" }),
      session("needs", { ...open("needs_you"), section: "needs_you", updatedAt: "2026-08-20T00:00:00.000Z" }),
    ];
    expect(ids(switcherResults(rows, "", now))).toEqual(["needs", "unseen", "main-ready-working", "reviewed", "saved"]);
  });
});

describe("switcher rows", () => {
  it("summarises lifecycle, owner, project and age on one meta line", () => {
    const row = switcherRow(session("row", { ...open("working"), title: "Build", sourceProfile: "work" }), now);
    expect(row).toMatchObject({
      title: "Build", statusLabel: "Working", tone: "working", canOpen: true, dimmed: false,
      meta: "Working · Ghostty · work · agent-visor · 1h",
    });
    expect(row.accessibilityLabel).toBe("Build, Working, Pi · work, agent-visor, /tmp/agent-visor, Open in Ghostty");
  });

  it("marks Saved, Unopened, managed and pill notices where they apply", () => {
    expect(switcherRow(session("saved", { ...saved, completionUnseen: true,
      sessionState: { conversation: "unknown", turn: "ready" } }), now).meta)
      .toBe("Saved · Ghostty · agent-visor · 1h · Unopened");
    expect(switcherRow(session("aged", { section: "ready", attentionTier: "acknowledged_ready",
      updatedAt: "2026-08-10T10:00:00.000Z", managedBy: "Agent Room" }), now).meta)
      .toBe("Ready · Inactive · Saved · Ghostty · agent-visor · 12d · Managed by Agent Room");
    expect(switcherRow(session("hidden-pill", { claudePresence: "read_failed" }), now).meta)
      .toBe("Working · Ghostty · agent-visor · 1h · Pill hidden: terminal could not be checked. Agent Visor will retry.");
  });

  it("dims an unavailable row that cannot open and explains why", () => {
    const row = switcherRow(session("stuck", { ...unavailable, canOpenOwner: false, resumeState: "eligible" }), now);
    expect(row).toMatchObject({ canOpen: false, dimmed: true });
    expect(row.meta).toBe("Status unavailable · Can’t open until Agent Visor can check it · Ghostty · agent-visor · 1h");
    const routed = switcherRow(session("routed", unavailable), now);
    expect(routed).toMatchObject({ canOpen: true, dimmed: false, meta: "Status unavailable · Ghostty · agent-visor · 1h" });
  });

  it("omits project and path metadata for workspace-less sessions while preserving multi-folder labels", () => {
    const personal: SessionSummary = {
      id: "ag-personal",
      title: "Weekend trip ideas",
      subtitle: "Ready to continue",
      source: "Antigravity",
      owner: "Antigravity",
      section: "ready",
      ...open("ready"),
      updatedAt: "2026-08-22T09:58:00.000Z",
      canOpenOwner: true,
    };
    const multiFolder = session("ag-multi", {
      ...open("working"),
      title: "Cross-repo refactor",
      source: "Antigravity",
      owner: "Antigravity",
      project: "agent-visor +1",
      cwd: "/tmp/agent-visor",
      updatedAt: "2026-08-22T09:58:00.000Z",
    });

    expect(ids(switcherResults([personal, multiFolder], "antigravity weekend", now))).toEqual(["ag-personal"]);
    expect(switcherRow(personal, now)).toMatchObject({
      meta: "Ready · Antigravity · 2m",
      accessibilityLabel: "Weekend trip ideas, Ready, Antigravity, Open in Antigravity",
    });
    expect(switcherRow(multiFolder, now)).toMatchObject({
      meta: "Working · Antigravity · agent-visor +1 · 2m",
      accessibilityLabel: "Cross-repo refactor, Working, Antigravity, agent-visor +1, /tmp/agent-visor, Open in Antigravity",
    });
  });

  it("resolves a green primary dot, orange satellite dot, and Main ready copy when working with an idle main agent and running subagents", () => {
    const plural = switcherRow(session("ag-main-ready", {
      ...open("working"),
      title: "Build",
      source: "Antigravity",
      owner: "Antigravity",
      updatedAt: "2026-08-22T09:58:00.000Z",
      runningAgents: { count: 2, description: "explorer", mainReady: true },
    }), now);
    expect(plural).toMatchObject({
      statusLabel: "Working",
      tone: "working",
      primaryDotTone: "ready",
      hasRunningSubagents: true,
      meta: "Working · Main ready · 2 running · Antigravity · agent-visor · 2m",
      accessibilityLabel: "Build, Working, Main ready, 2 agents running, Antigravity, agent-visor, /tmp/agent-visor, Open in Antigravity",
    });

    const singular = switcherRow(session("ag-main-ready-one", {
      ...open("working"),
      title: "Check",
      source: "Claude Code",
      owner: "Ghostty",
      updatedAt: "2026-08-22T09:59:00.000Z",
      runningAgents: { count: 1, mainReady: true },
    }), now);
    expect(singular).toMatchObject({
      statusLabel: "Working",
      tone: "working",
      primaryDotTone: "ready",
      hasRunningSubagents: true,
      meta: "Working · Main ready · 1 running · Ghostty · agent-visor · 1m",
      accessibilityLabel: "Check, Working, Main ready, 1 agent running, Claude Code, agent-visor, /tmp/agent-visor, Open in Ghostty",
    });
  });

  it("keeps an orange primary dot with an orange satellite dot and running count when working without mainReady", () => {
    const busy = switcherRow(session("ag-busy-subagents", {
      ...open("working"),
      title: "Refactor",
      source: "Antigravity",
      owner: "Antigravity",
      updatedAt: "2026-08-22T09:58:00.000Z",
      runningAgents: { count: 3 },
    }), now);
    expect(busy).toMatchObject({
      statusLabel: "Working",
      tone: "working",
      primaryDotTone: "working",
      hasRunningSubagents: true,
      meta: "Working · 3 running · Antigravity · agent-visor · 2m",
      accessibilityLabel: "Refactor, Working, 3 agents running, Antigravity, agent-visor, /tmp/agent-visor, Open in Antigravity",
    });

    const explicitFalse = switcherRow(session("claude-busy-subagents", {
      ...open("working"),
      title: "Index",
      source: "Claude Code",
      owner: "Ghostty",
      updatedAt: "2026-08-22T09:59:00.000Z",
      runningAgents: { count: 1, mainReady: false },
    }), now);
    expect(explicitFalse).toMatchObject({
      statusLabel: "Working",
      tone: "working",
      primaryDotTone: "working",
      hasRunningSubagents: true,
      meta: "Working · 1 running · Ghostty · agent-visor · 1m",
      accessibilityLabel: "Index, Working, 1 agent running, Claude Code, agent-visor, /tmp/agent-visor, Open in Ghostty",
    });
  });

  it("resolves an attention primary dot with an orange satellite dot and running count when needs_you has running subagents", () => {
    const blocked = switcherRow(session("ag-needs-you-subagents", {
      ...open("needs_you"),
      section: "needs_you",
      title: "Approve migration",
      source: "Antigravity",
      owner: "Antigravity",
      updatedAt: "2026-08-22T09:58:00.000Z",
      runningAgents: { count: 2 },
    }), now);
    expect(blocked).toMatchObject({
      statusLabel: "Needs you",
      tone: "attention",
      primaryDotTone: "attention",
      hasRunningSubagents: true,
      meta: "Needs you · 2 running · Antigravity · agent-visor · 2m",
      accessibilityLabel: "Approve migration, Needs you, 2 agents running, Antigravity, agent-visor, /tmp/agent-visor, Open in Antigravity",
    });

    const staleMainReady = switcherRow(session("claude-needs-you-stale-main-ready", {
      ...open("needs_you"),
      section: "needs_you",
      title: "Confirm deploy",
      source: "Claude Code",
      owner: "Ghostty",
      updatedAt: "2026-08-22T09:59:00.000Z",
      runningAgents: { count: 1, mainReady: true },
    }), now);
    expect(staleMainReady).toMatchObject({
      statusLabel: "Needs you",
      tone: "attention",
      primaryDotTone: "attention",
      hasRunningSubagents: true,
      meta: "Needs you · 1 running · Ghostty · agent-visor · 1m",
      accessibilityLabel: "Confirm deploy, Needs you, 1 agent running, Claude Code, agent-visor, /tmp/agent-visor, Open in Ghostty",
    });
  });

  it("renders a single status dot with no agent metadata for saved, closed, unavailable, ready, inactive, and zero-subagent rows", () => {
    const staleAgents = { count: 2, mainReady: true };
    const cases: Array<{ label: string; input: SessionSummary; expectedTone: "ready" | "working" | "attention" | "neutral"; expectedInactive?: boolean }> = [
      { label: "working without subagents", input: session("plain-working", open("working")), expectedTone: "working" },
      { label: "ready without subagents", input: session("plain-ready", { ...open("ready"), section: "ready", updatedAt: "2026-08-22T09:58:00.000Z" }), expectedTone: "ready" },
      { label: "needs_you without subagents", input: session("plain-needs", { ...open("needs_you"), section: "needs_you" }), expectedTone: "attention" },
      { label: "ready with stale runningAgents", input: session("ready-stale", { ...open("ready"), section: "ready", updatedAt: "2026-08-22T09:58:00.000Z", runningAgents: staleAgents }), expectedTone: "ready" },
      { label: "inactive with stale runningAgents", input: session("inactive-stale", {
        ...open("ready"), section: "ready", attentionTier: "acknowledged_ready",
        updatedAt: "2026-08-22T02:00:00.000Z", runningAgents: staleAgents,
      }), expectedTone: "ready", expectedInactive: true },
      { label: "saved with stale runningAgents", input: session("saved-stale", { ...saved, runningAgents: staleAgents }), expectedTone: "neutral" },
      { label: "closed with stale runningAgents", input: session("closed-stale", {
        presence: { state: "closed", evidence: "authoritative_inventory", observedAt },
        section: "history", runningAgents: staleAgents,
      }), expectedTone: "neutral" },
      { label: "unavailable with stale runningAgents", input: session("unavailable-stale", {
        ...unavailable, runningAgents: staleAgents,
      }), expectedTone: "neutral" },
      { label: "working with zero subagents", input: session("zero-subagents", {
        ...open("working"), runningAgents: { count: 0, mainReady: true },
      }), expectedTone: "working" },
    ];

    for (const testCase of cases) {
      const row = switcherRow(testCase.input, now);
      expect(row, testCase.label).toMatchObject({
        tone: testCase.expectedTone,
        primaryDotTone: testCase.expectedTone,
        hasRunningSubagents: false,
        inactive: testCase.expectedInactive ?? false,
      });
      expect(row.meta, testCase.label).not.toMatch(/Main ready|\d+ running/);
      expect(row.accessibilityLabel, testCase.label).not.toMatch(/Main ready|agent(s)? running/);
    }
  });

  it("maps primary and satellite dots to the light and dark theme status dot palette", () => {
    const mainReady = switcherRow(session("dot-main-ready", {
      ...open("working"), runningAgents: { count: 2, mainReady: true },
    }), now);
    const busy = switcherRow(session("dot-busy", {
      ...open("working"), runningAgents: { count: 2 },
    }), now);
    const blocked = switcherRow(session("dot-blocked", {
      ...open("needs_you"), section: "needs_you", runningAgents: { count: 1 },
    }), now);
    const inactiveReady = switcherRow(session("dot-inactive", {
      ...open("ready"), section: "ready", attentionTier: "acknowledged_ready",
      updatedAt: "2026-08-22T02:00:00.000Z",
    }), now);
    const savedRow = switcherRow(session("dot-saved", saved), now);

    expect(switcherRowDotColors(mainReady, palettes.dark)).toEqual({ primary: "#a6e3a1", satellite: "#d97857" });
    expect(switcherRowDotColors(busy, palettes.dark)).toEqual({ primary: "#d97857", satellite: "#d97857" });
    expect(switcherRowDotColors(blocked, palettes.dark)).toEqual({ primary: "#f4c114", satellite: "#d97857" });
    expect(switcherRowDotColors(inactiveReady, palettes.dark)).toEqual({ primary: "#9399b2" });
    expect(switcherRowDotColors(savedRow, palettes.dark)).toEqual({ primary: "#7f849c" });

    expect(switcherRowDotColors(mainReady, palettes.light)).toEqual({ primary: "#40a02b", satellite: "#fe640b" });
    expect(switcherRowDotColors(busy, palettes.light)).toEqual({ primary: "#fe640b", satellite: "#fe640b" });
    expect(switcherRowDotColors(blocked, palettes.light)).toEqual({ primary: "#df8e1d", satellite: "#fe640b" });
    expect(switcherRowDotColors(inactiveReady, palettes.light)).toEqual({ primary: "#7c7f93" });
    expect(switcherRowDotColors(savedRow, palettes.light)).toEqual({ primary: "#8c8fa1" });
  });
});

describe("switcher actions", () => {
  it("offers only the actions that apply to a row", () => {
    expect(switcherActionMenu(session("open"))).toEqual({ actions: [] });
    expect(switcherActionMenu(session("all", {
      resumeState: "eligible", canRemoveHistory: true, repairKind: "working_directory",
    })).actions).toEqual([
      { id: "resume", label: "Resume in Ghostty", disabled: false },
      { id: "remove", label: "Remove from Agent Visor", disabled: false },
      { id: "repair", label: "Locate folder…", disabled: false },
    ]);
    expect(switcherActionMenu(session("provider", { repairKind: "provider" }), { repairing: true }).actions)
      .toEqual([{ id: "repair", label: "Repairing…", disabled: true }]);
    expect(switcherActionMenu(session("removing", { canRemoveHistory: true }), { removing: true }).actions)
      .toEqual([{ id: "remove", label: "Removing from Agent Visor…", disabled: true }]);
  });

  it("offers Resume for eligible and uncertain rows, disables it while reopening and explains unavailability", () => {
    expect(switcherActionMenu(session("uncertain", { resumeState: "uncertain" })).actions)
      .toEqual([{ id: "resume", label: "Retry resume in Ghostty", disabled: false }]);
    expect(switcherActionMenu(session("reopening", { resumeState: "reopening" })).actions)
      .toEqual([{ id: "resume", label: "Reopening in Ghostty…", disabled: true }]);
    expect(switcherActionMenu(session("manual", { resumeState: "unavailable", resumeReason: "Resume it in Herdr." })))
      .toEqual({ actions: [], note: "Resume it in Herdr." });
  });

  it("shows footer hints for Open, Resume and Actions only when they apply", () => {
    expect(switcherHints(undefined)).toEqual([]);
    expect(switcherHints(session("open"))).toEqual([{ keys: "↩", label: "Open in Ghostty" }]);
    expect(switcherHints(session("closed", { canOpenOwner: false, resumeState: "eligible", canRemoveHistory: true }))).toEqual([
      { keys: "⇧↩", label: "Resume" },
      { keys: "⌘K", label: "Actions" },
    ]);
    expect(switcherHints(session("reopening", { canOpenOwner: false, resumeState: "reopening" })))
      .toEqual([{ keys: "⌘K", label: "Actions" }]);
  });
});

describe("switcher keyboard", () => {
  it("maps navigation, open, resume and the action menu", () => {
    expect(switcherCommand({ key: "ArrowDown" })).toEqual({ type: "move", offset: 1 });
    expect(switcherCommand({ key: "ArrowUp" })).toEqual({ type: "move", offset: -1 });
    expect(switcherCommand({ key: "n", ctrlKey: true })).toEqual({ type: "move", offset: 1 });
    expect(switcherCommand({ key: "p", ctrlKey: true })).toEqual({ type: "move", offset: -1 });
    expect(switcherCommand({ key: "Enter" })).toEqual({ type: "open" });
    expect(switcherCommand({ key: "Enter", shiftKey: true })).toEqual({ type: "resume" });
    expect(switcherCommand({ key: "k", metaKey: true })).toEqual({ type: "actions" });
    expect(switcherCommand({ key: "K", metaKey: true })).toEqual({ type: "actions" });
    expect(switcherCommand({ key: "Escape" })).toEqual({ type: "escape" });
    expect(switcherCommand({ key: "7", metaKey: true })).toEqual({ type: "hotkey", position: 6 });
    expect(switcherCommand({ key: ",", metaKey: true })).toEqual({ type: "settings" });
    expect(switcherCommand({ key: "f", metaKey: true })).toEqual({ type: "focus_search" });
  });

  it("leaves typing and other modified keys to the search field", () => {
    for (const input of [
      { key: "a" }, { key: "n" }, { key: "Backspace" }, { key: "ArrowLeft" },
      { key: "Enter", metaKey: true }, { key: "Enter", altKey: true }, { key: "k", metaKey: true, shiftKey: true },
      { key: "n", ctrlKey: true, shiftKey: true }, { key: "ArrowDown", shiftKey: true }, { key: "1", metaKey: true, altKey: true },
    ]) expect(switcherCommand(input)).toBeUndefined();
  });

  it("keeps content scaling on ⌘+, ⌘− and ⌘0 within bounds", () => {
    expect(switcherCommand({ key: "+", metaKey: true })).toEqual({ type: "scale", delta: 0.1 });
    expect(switcherCommand({ key: "=", metaKey: true })).toEqual({ type: "scale", delta: 0.1 });
    expect(switcherCommand({ key: "-", metaKey: true })).toEqual({ type: "scale", delta: -0.1 });
    expect(switcherCommand({ key: "0", metaKey: true })).toEqual({ type: "scale", delta: 0 });
    expect(switcherCommand({ key: "+", metaKey: true, ctrlKey: true })).toBeUndefined();
    expect(changeContentScale(2.5, 0.1)).toBe(2.5);
    expect(changeContentScale(0.8, -0.1)).toBe(0.8);
    expect(changeContentScale(1.4, 0)).toBe(1);
    expect(changeContentScale(1, 0.1)).toBe(1.1);
  });

  it("closes the action menu, then clears the query, then hides on Escape", () => {
    expect(escapeStep({ menuOpen: true, query: "fix" })).toBe("close_menu");
    expect(escapeStep({ menuOpen: false, query: "fix" })).toBe("clear_query");
    expect(escapeStep({ menuOpen: false, query: "" })).toBe("hide");
  });

  it("moves through the action menu without landing on disabled actions", () => {
    const actions = [{ disabled: true }, { disabled: false }, { disabled: true }, { disabled: false }];
    expect(firstEnabledAction(actions)).toBe(1);
    expect(moveMenuIndex(1, actions, 1)).toBe(3);
    expect(moveMenuIndex(3, actions, 1)).toBe(3);
    expect(moveMenuIndex(3, actions, -1)).toBe(1);
    expect(moveMenuIndex(1, actions, -1)).toBe(1);
    expect(firstEnabledAction([{ disabled: true }])).toBe(0);
  });
});

describe("switcher cursor", () => {
  it("keeps its session across background updates and resets on a new query or show", () => {
    expect(reconcileSessionCursor("second", ["first", "second"], ["second", "first"], "background"))
      .toEqual({ cursorId: "second" });
    expect(reconcileSessionCursor("second", ["first", "second", "third"], ["first", "third"], "background"))
      .toEqual({ cursorId: "third" });
    expect(reconcileSessionCursor("second", ["first", "second"], ["first"], "background"))
      .toEqual({ cursorId: "first" });
    expect(reconcileSessionCursor(undefined, [], ["first"], "background")).toEqual({ cursorId: "first" });
    expect(reconcileSessionCursor("second", ["first", "second"], [], "background")).toEqual({});
    expect(reconcileSessionCursor("second", ["first", "second"], ["third", "second"], "reset"))
      .toEqual({ cursorId: "third", revealId: "third" });
    expect(reconcileSessionCursor("second", ["second"], [], "reset")).toEqual({});
  });

  it("moves within bounds and reveals the new row", () => {
    expect(moveSessionCursor("first", ["first", "second"], 1)).toEqual({ cursorId: "second", revealId: "second" });
    expect(moveSessionCursor("second", ["first", "second"], 1)).toEqual({ cursorId: "second", revealId: "second" });
    expect(moveSessionCursor("first", ["first", "second"], -1)).toEqual({ cursorId: "first", revealId: "first" });
    expect(moveSessionCursor(undefined, ["first", "second"], 1)).toEqual({ cursorId: "first", revealId: "first" });
    expect(moveSessionCursor(undefined, [], 1)).toEqual({});
  });

  it("loads more Saved results as the cursor nears the end of the list", () => {
    const base = { count: 20, hasMore: true, loading: false };
    expect(shouldLoadMoreSaved({ ...base, cursorIndex: 16 })).toBe(false);
    expect(shouldLoadMoreSaved({ ...base, cursorIndex: 17 })).toBe(true);
    expect(shouldLoadMoreSaved({ ...base, cursorIndex: 19, loading: true })).toBe(false);
    expect(shouldLoadMoreSaved({ ...base, cursorIndex: 19, hasMore: false })).toBe(false);
    expect(shouldLoadMoreSaved({ ...base, cursorIndex: -1, count: 0 })).toBe(false);
  });
});
