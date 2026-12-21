import { describe, expect, it } from "vitest";
import {
  NATIVE_HELPER_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  daemonErrorSchema,
  clientMessageSchema,
  hookEventSchema,
  nativeServicesStateSchema,
  nativeHelperResponseSchema,
  nativeHelperRequestSchema,
  pendingActionSchema,
  serverMessageSchema,
  sessionHasUsableOriginalAppOpen,
  sessionHasUsableSessionResult,
  sessionHistoryPageSchema,
  sessionSnapshotSchema,
  validateQuestionAnswers,
} from "./index.js";

describe("session snapshot protocol", () => {
  it("keeps launcher eligibility Open-only and independent per session", () => {
    expect(sessionHasUsableOriginalAppOpen({ canOpenOwner: true })).toBe(true);
    expect(sessionHasUsableOriginalAppOpen({ canOpenOwner: false })).toBe(false);
  });

  it("keeps Sessions eligibility separate from transcript readability", () => {
    expect(sessionHasUsableSessionResult({ canOpenOwner: false })).toBe(false);
    expect(sessionHasUsableSessionResult({ canOpenOwner: false, resumeState: "eligible" })).toBe(true);
    expect(sessionHasUsableSessionResult({ canOpenOwner: false, resumeState: "uncertain" })).toBe(true);
    expect(sessionHasUsableSessionResult({
      canOpenOwner: false,
      attention: { kind: "question", evidence: "current", observedAt: "2026-10-26T10:00:00.000Z" },
    })).toBe(true);
    expect(sessionHasUsableSessionResult({
      canOpenOwner: false,
      attention: { kind: "question", evidence: "last_known", observedAt: "2026-10-26T10:00:00.000Z" },
    })).toBe(false);
  });

  it("accepts optional native inactivity without changing lifecycle or legacy pills", () => {
    const pill = { id: "gc", title: "gc", phase: "history", lifecycleStatus: "ready", priority: 0, accessibilityLabel: "gc, Ready" };
    const request = (value: object) => ({ version: 1, id: "menu", method: "present_pills", params: { pills: [value] } });
    for (const value of [pill, { ...pill, inactive: true }, { ...pill, inactive: false }]) {
      expect(nativeHelperRequestSchema.safeParse(request(value)).success).toBe(true);
    }
    expect(nativeHelperRequestSchema.safeParse(request({ ...pill, inactive: "yes" })).success).toBe(false);
  });

  it("accepts an explicit per-record provider repair action and cancellation", () => {
    const selection = {
      kind: "provider" as const,
      executableRef: "/Users/me/.local/bin/claude",
      configRootRef: "/Users/me/.claude",
      settingsFileRef: "/Users/me/.claude/settings.json",
      profileRef: "work",
      profileState: "present" as const,
    };
    expect(clientMessageSchema.parse({
      type: "repair_history_session",
      id: "repair-1",
      sessionId: "closed-claude",
      selection,
    })).toMatchObject({ type: "repair_history_session", selection });
    expect(clientMessageSchema.parse({
      type: "repair_history_session",
      id: "repair-cancel",
      sessionId: "closed-claude",
      selection: null,
    })).toMatchObject({ type: "repair_history_session", selection: null });
    expect(serverMessageSchema.parse({
      type: "history_action_result",
      id: "repair-1",
      action: "repair",
      sessionId: "closed-claude",
      state: "accepted",
      ok: true,
    })).toMatchObject({ action: "repair", state: "accepted", ok: true });
  });

  it("accepts bounded Ghostty footer scopes and rejects broader requests", () => {
    const base = { version: 1, id: "views", method: "ghostty_terminal_views" };
    expect(nativeHelperRequestSchema.safeParse(base).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({ ...base, params: { conversationTitles: ["ccx-thinking-block-sneha"] } }).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({ ...base, params: { conversationTitles: Array(65).fill("name") } }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({ ...base, params: { conversationTitles: ["name"], unexpected: true } }).success).toBe(false);
  });

  it.each(["conversation", "overview"])("preserves Ghostty %s evidence across the helper boundary", (viewMode) => {
    const response = nativeHelperResponseSchema.parse({ version: 1, id: "views", ok: true,
      result: { type: "ghostty_terminal_views", views: [{ applicationPID: 7, processStartToken: "instance",
        terminalId: "manual", title: "ccx-thinking-block-sneha", cwd: "/Users/me/Codes", viewMode }] } });
    expect(response).toMatchObject({ result: { views: [{ viewMode }] } });
  });

  it("keeps native helper limits aligned with the Swift wire contract", () => {
    expect(NATIVE_HELPER_MAX_FRAME_BYTES).toBe(1_048_576);
  });

  it("accepts one complete macOS session summary", () => {
    const snapshot = {
      type: "session_snapshot",
      revision: 7,
      sessions: [
        {
          id: "pi-123",
          title: "Fix provider timeout",
          subtitle: "Waiting for review",
          source: "Pi",
          project: "agent-visor",
          owner: "Ghostty",
          cwd: "/Users/me/Codes/agent-visor",
          section: "ready",
          updatedAt: "2026-08-22T08:00:00.000Z",
          canOpenOwner: true,
        },
      ],
    };

    expect(sessionSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it("accepts optional project and cwd while rejecting empty strings", () => {
    const workspaceLess = {
      type: "session_snapshot",
      revision: 8,
      sessions: [
        {
          id: "personal-1",
          title: "Weekend trip ideas",
          subtitle: "Ready to continue",
          source: "Antigravity",
          owner: "Antigravity",
          section: "ready",
          updatedAt: "2026-08-22T08:00:00.000Z",
          canOpenOwner: true,
        },
        {
          id: "multi-folder-1",
          title: "Cross-repo refactor",
          subtitle: "Working",
          source: "Antigravity",
          project: "agent-visor +1",
          owner: "Antigravity",
          cwd: "/Users/me/Codes/agent-visor",
          section: "working",
          updatedAt: "2026-08-22T08:05:00.000Z",
          canOpenOwner: true,
        },
      ],
    };

    expect(sessionSnapshotSchema.parse(workspaceLess)).toEqual(workspaceLess);
    expect(sessionSnapshotSchema.safeParse({
      ...workspaceLess,
      sessions: [{ ...workspaceLess.sessions[0], project: "" }],
    }).success).toBe(false);
    expect(sessionSnapshotSchema.safeParse({
      ...workspaceLess,
      sessions: [{ ...workspaceLess.sessions[0], cwd: "" }],
    }).success).toBe(false);

    const workspaceLessHook = {
      session_id: "personal-1",
      event: "Stop",
      status: "idle",
    };
    expect(hookEventSchema.parse(workspaceLessHook)).toEqual(workspaceLessHook);
    expect(hookEventSchema.safeParse({ ...workspaceLessHook, cwd: "" }).success).toBe(false);
    expect(hookEventSchema.safeParse({ ...workspaceLessHook, cwd: null }).success).toBe(false);
  });

  it("preserves the typed session class and ambient eligibility in snapshots", () => {
    const snapshot = {
      type: "session_snapshot",
      revision: 7,
      sessions: [{
        id: "codex-exec",
        title: "Headless automation",
        subtitle: "Ready to continue",
        source: "Codex",
        project: "agent-visor",
        owner: "Codex",
        cwd: "/Users/me/Codes/agent-visor",
        section: "ready",
        sessionClass: "automation",
        ambientEligible: false,
        updatedAt: "2026-08-22T08:00:00.000Z",
        canOpenOwner: true,
      }],
    };

    expect(sessionSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  it("validates retained History pages without making them snapshots", () => {
    const page = {
      type: "session_history_page" as const,
      sessions: [{
        id: "closed-claude",
        title: "Closed Claude conversation",
        subtitle: "Closed terminal conversation",
        source: "Claude Code",
        project: "agent-visor",
        owner: "Ghostty",
        cwd: "/Users/me/Codes/agent-visor",
        section: "history" as const,
        sessionClass: "terminal" as const,
        ambientEligible: false,
        updatedAt: "2026-10-21T18:00:00.000Z",
        canOpenOwner: false,
      }],
      total: 1,
    };
    expect(sessionHistoryPageSchema.parse(page)).toEqual(page);
    expect(serverMessageSchema.parse(page)).toEqual(page);
    expect(clientMessageSchema.safeParse({
      type: "get_session_history", id: "history-1", query: "Claude", cursor: "20", limit: 50,
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "get_session_history", id: "history-1", cursor: "not-a-cursor",
    }).success).toBe(false);
  });

  it("accepts the additive retained-history removal action", () => {
    expect(clientMessageSchema.parse({
      type: "remove_history_session",
      id: "remove-1",
      sessionId: "closed-1",
    })).toEqual({
      type: "remove_history_session",
      id: "remove-1",
      sessionId: "closed-1",
    });
    expect(serverMessageSchema.parse({
      type: "history_action_result",
      id: "remove-1",
      action: "remove",
      sessionId: "closed-1",
      ok: true,
    })).toMatchObject({
      type: "history_action_result",
      action: "remove",
      sessionId: "closed-1",
      ok: true,
    });
  });

  it("rejects unknown sections instead of inventing UI state", () => {
    expect(() =>
      sessionSnapshotSchema.parse({
        type: "session_snapshot",
        revision: 1,
        sessions: [{ section: "almost_done" }],
      }),
    ).toThrow();
  });

  it("validates the versioned hello message", () => {
    expect(
      serverMessageSchema.parse({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
      }),
    ).toEqual({ type: "hello", protocolVersion: 1 });
  });

  it("validates bounded daemon response errors with request context", () => {
    const error = {
      type: "daemon_error" as const,
      code: "response_too_large" as const,
      message: "Daemon response exceeded the protocol wire limit.",
      responseType: "session_history_page",
      requestType: "get_session_history",
      requestId: "request-1",
      sessionId: "session-1",
    };
    expect(daemonErrorSchema.parse(error)).toEqual(error);
    expect(serverMessageSchema.parse(error)).toEqual(error);
    expect(serverMessageSchema.safeParse({ ...error, unexpected: true }).success).toBe(false);
  });

  it("validates settings, permission, and update messages", () => {
    const state = {
      type: "native_services_state",
      revision: 3,
      settings: {
        appearance: "dark",
        contentScale: 1.2,
        pillsEnabled: true,
        menuBarIconEnabled: true,
        pillScreen: { mode: "automatic" },
        fullScreenPolicy: "onDemand",
        codexUsageGlanceEnabled: true,
        copilotUsageGlanceEnabled: true,
        codexHomes: [],
        ignoredCodexHomes: [],
        claudeUsageGlanceEnabled: false,
        notificationSound: "Pop",
        hotkeyTrigger: "shift",
        customHotkeyCombo: null,
        sessionShortcutModifierFamily: "optionCommand",
        editorPreference: "auto",
        observedWindowHours: 42,
        launchAtLogin: false,
      },
      permissions: { accessibility: "granted", notifications: "authorized" },
      agents: [
        { id: "claude", name: "Claude Code", available: true, installed: true, control: "toggle" },
        { id: "cursor", name: "Cursor", available: true, installed: false, control: "read_only" },
      ],
      codexHomes: [],
      pillScreens: [{
        displayId: 1, name: "Built-in Retina Display", isBuiltIn: true, isMain: true,
      }],
      update: { status: "up_to_date", currentVersion: "2.7.0" },
    };
    expect(nativeServicesStateSchema.parse(state)).toEqual(state);
    const sixAgents = {
      ...state,
      agents: Array.from({ length: 6 }, (_, index) => ({
        id: (["claude", "auggie", "codex", "cursor", "pi", "antigravity"] as const)[index]!,
        name: `Agent ${index + 1}`,
        available: true,
        installed: false,
        control: "read_only" as const,
      })),
    };
    expect(nativeServicesStateSchema.safeParse(sixAgents).success).toBe(true);
    expect(nativeServicesStateSchema.safeParse({
      ...state,
      agents: [...sixAgents.agents, sixAgents.agents[0]!],
    }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ type: "get_native_services" }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "focus_session", id: "focus-1", sessionId: "pi-123",
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "update_settings", id: "settings-1", patch: { appearance: "system" },
    }).success).toBe(true);
    // Retired renderer transcript preferences are no longer settings.
    expect(clientMessageSchema.safeParse({
      type: "update_settings", id: "settings-2", patch: { chatVisibility: { showThinking: false } },
    }).success).toBe(false);
    expect(clientMessageSchema.safeParse({
      type: "native_service_action", id: "native-1", action: "request_accessibility",
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "set_agent_connection", id: "agent-1", agent: "claude", enabled: true,
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "set_agent_connection", id: "agent-ag", agent: "antigravity", enabled: true,
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "set_agent_connection", id: "agent-2", agent: "cursor", enabled: true,
    }).success).toBe(false);
    expect(hookEventSchema.safeParse({
      session_id: "ag-1", event: "PreInvocation", status: "processing", agent: "antigravity",
    }).success).toBe(true);
    expect(clientMessageSchema.safeParse({
      type: "native_service_action", id: "native-2", action: "invented",
    }).success).toBe(false);
  });

  it("carries exact approval identity and responding state for pending actions", () => {
    const approval = {
      type: "approval" as const,
      toolUseId: "tool-a",
      approvalId: "codex-request-7",
      responding: true,
      toolName: "Command",
      input: { command: "echo a" },
      canPersist: false,
    };
    expect(pendingActionSchema.parse(approval)).toEqual(approval);
    expect(pendingActionSchema.safeParse({ ...approval, unexpected: true }).success).toBe(false);
    const question = {
      type: "question" as const,
      toolUseId: "tool-q",
      questions: [{ id: "q1", question: "Which?", choices: ["A", "B"], multiple: false }],
    };
    expect(pendingActionSchema.parse(question)).toEqual(question);
    expect(validateQuestionAnswers(question, { q1: "A" })).toEqual([]);
    expect(validateQuestionAnswers(question, { q1: "C" })).toHaveLength(1);
  });

  it("rejects retired transcript and composer messages", () => {
    for (const message of [
      { type: "open_chat", id: "open-1", sessionId: "session-1" },
      { type: "get_chat_commands", id: "commands-1", sessionId: "session-1" },
      { type: "send_chat", id: "send-1", sessionId: "session-1", generation: 1, deliveryId: "d", text: "x", images: [] },
      { type: "cancel_chat", id: "cancel-1", sessionId: "session-1", generation: 1 },
      { type: "respond_chat", id: "respond-1", sessionId: "session-1", toolUseId: "tool-1", decision: "allow" },
      { type: "cycle_permission_mode", id: "cycle-1", sessionId: "session-1", generation: 1, expectedMode: "default" },
    ]) {
      expect(clientMessageSchema.safeParse(message).success).toBe(false);
    }
    expect(serverMessageSchema.safeParse({ type: "chat_action_result", id: "x", ok: true }).success).toBe(false);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1, type: "event", event: "activate_pill", sessionId: "pi-123", intent: "chat",
    }).success).toBe(false);
  });

  it("accepts optional mainReady on session runningAgents and rejects malformed values", () => {
    const baseSession = {
      id: "ag-1",
      title: "Coordinate subagents",
      subtitle: "2 agents running",
      source: "Antigravity",
      owner: "Antigravity",
      section: "working" as const,
      updatedAt: "2026-12-19T08:00:00.000Z",
      canOpenOwner: true,
    };
    const snapshot = (runningAgents: unknown) => ({
      type: "session_snapshot",
      revision: 9,
      sessions: [{ ...baseSession, runningAgents }],
    });

    for (const valid of [
      { count: 2 },
      { count: 2, description: "explorer", mainReady: true },
      { count: 1, mainReady: false },
    ]) {
      expect(sessionSnapshotSchema.parse(snapshot(valid))).toEqual(snapshot(valid));
    }
    for (const invalid of [
      { count: 2, mainReady: "true" },
      { count: 2, mainReady: 1 },
      { count: 2, mainReady: null },
      { count: 2, mainReady: true, extra: true },
    ]) {
      expect(sessionSnapshotSchema.safeParse(snapshot(invalid)).success).toBe(false);
    }
  });
});
