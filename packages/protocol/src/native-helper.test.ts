import { describe, expect, it } from "vitest";
import {
  nativeHelperRequestSchema,
  nativeHelperResponseSchema,
  nativeHelperUsageGlanceSchema,
} from "./index.js";

it("preserves an independent launcher visibility choice without supplying it for legacy callers", () => {
  const legacy = { version: 1, id: "pills", method: "present_pills", params: { pills: [] } };
  expect(nativeHelperRequestSchema.parse(legacy)).toEqual(legacy);
  for (const menuBarIconEnabled of [false, true]) {
    const request = { ...legacy, params: { pills: [], menuBarIconEnabled, hotkeyTrigger: "shift" } };
    expect(nativeHelperRequestSchema.parse(request)).toEqual(request);
  }
  for (const menuBarIconEnabled of [null, 1, "false"]) {
    expect(nativeHelperRequestSchema.safeParse({ ...legacy, params: { pills: [], menuBarIconEnabled } }).success).toBe(false);
  }
});

it("binds a Cursor tab to one worker or one restored workspace", () => {
  const target = { pid: 7, processStartToken: "cursor-start", cwd: "/project", workspace: "/project",
    sessionId: "11111111-2222-4333-8444-555555555555", group: 1, index: 0, count: 1, title: "Restored" };
  function accepts(binding: Record<string, unknown>) {
    return nativeHelperRequestSchema.safeParse({ version: 1, id: "tab", method: "focus_cursor_claude_tab",
      params: { target: { ...target, ...binding } } }).success;
  }
  expect(accepts({ restored: true })).toBe(true);
  expect(accepts({ workerPID: 42 })).toBe(true);
  for (const invalid of [{}, { restored: false }, { restored: true, workerPID: 42 },
    { restored: true, cwd: "/other" }, { workerPID: 7 }]) {
    expect(accepts(invalid)).toBe(false);
  }
});

it("retains a bounded Claude conversation identity across terminal navigation requests", () => {
  for (const method of ["focus_terminal", "prepare_terminal"]) {
    const target = { application: "Ghostty", pid: 42, processStartToken: "start-a", tty: "ttys001",
      cwd: "/project", claudeSessionId: "11111111-2222-4333-8444-555555555555" };
    const request = { version: 1, id: "identity", method, params: { target, conversationOnly: true } };
    expect(nativeHelperRequestSchema.parse(request)).toEqual(request);
    for (const invalid of ["", "not-a-session", null, "../session.json"]) {
      expect(nativeHelperRequestSchema.safeParse({ ...request,
        params: { ...request.params, target: { ...target, claudeSessionId: invalid } } }).success).toBe(false);
    }
  }
});

it("rejects the retired terminal input requests", () => {
  const target = { application: "Ghostty", tty: "ttys001", cwd: "/project" };
  for (const method of ["send_terminal", "cancel_terminal", "cycle_permission_mode"]) {
    const params = { target, ...(method === "send_terminal" ? { text: "fixture", submit: true } : {}) };
    expect(nativeHelperRequestSchema.safeParse({ version: 1, id: "input", method, params }).success).toBe(false);
  }
});

it("accepts the bounded native pill activation timestamp", () => {
  const event = { version: 1, type: "event", event: "activate_pill", sessionId: "session", activatedAt: 1_792_518_000_123 };
  expect(nativeHelperResponseSchema.safeParse(event).success).toBe(true);
  expect(nativeHelperResponseSchema.safeParse({ ...event, activatedAt: -1 }).success).toBe(false);
});

it("requires an exact Ghostty process for background terminal preparation", () => {
  const target = { application: "Ghostty", pid: 42, processStartToken: "start-a", tty: "ttys001", cwd: "/project" };
  for (const changed of [ { ...target, application: "Terminal" }, { ...target, pid: undefined },
    { ...target, processStartToken: undefined }, { ...target, processStartToken: "bad\0token" } ]) {
    expect(nativeHelperRequestSchema.safeParse({ version: 1, id: "prepare", method: "prepare_terminal",
      params: { target: changed } }).success).toBe(false);
  }
});

it("accepts an explicit conversation policy only for exact Ghostty focus", () => {
  const target = { application: "Ghostty", pid: 42, processStartToken: "start-a", tty: "ttys001", cwd: "/project" };
  for (const method of ["focus_terminal", "prepare_terminal"]) {
    for (const conversationOnly of [true, false]) {
      const request = { version: 1, id: "policy", method, params: { target, conversationOnly } };
      expect(nativeHelperRequestSchema.safeParse(request).success).toBe(true);
      expect(nativeHelperRequestSchema.safeParse({ ...request,
        params: { ...request.params, target: { ...target, application: "Terminal" } } }).success).toBe(false);
    }
  }
});

it("accepts compact CP usage details and rejects an unsafe usage link", () => {
  const glance = { id: "copilot", heading: "GitHub Copilot", width: 64,
    label: "CP 92%", detail: "GitHub Copilot credits", summary: "128,807 of 140,000 AI credits remaining",
    usageURL: "https://github.com/settings/copilot", tone: "normal", priority: 110,
    accessibilityLabel: "GitHub Copilot credits" };
  expect(nativeHelperUsageGlanceSchema.parse(glance)).toEqual(glance);
  expect(nativeHelperUsageGlanceSchema.safeParse({ ...glance, usageURL: "file:///etc/passwd" }).success)
    .toBe(false);
});

const requests = [
  { version: 1, id: "prepare-binding", method: "prepare_ghostty_binding", params: {
    target: { applicationPID: 7, processStartToken: "ghostty-one", windowId: "window", tabId: "tab",
      terminalId: "surface", nonce: "a".repeat(32) },
    processes: [{ pid: 42, processStartToken: "client-one" }],
  } },
  { version: 1, id: "prepare", method: "prepare_terminal", params: {
    target: { application: "Ghostty", pid: 42, processStartToken: "start-a", tty: "ttys001", cwd: "/project" },
  } },
  { version: 1, id: "screens", method: "screen_topology" },
  { version: 1, id: "access", method: "accessibility_status" },
  { version: 1, id: "notifications", method: "notification_status" },
  { version: 1, id: "request-notifications", method: "request_notifications" },
  { version: 1, id: "request-access", method: "request_accessibility" },
  { version: 1, id: "open-access", method: "open_accessibility_settings" },
  {
    version: 1,
    id: "notifications",
    method: "reconcile_notifications",
    params: {
      presentNew: true,
      notifications: [{
        id: "attention-1",
        sessionId: "session-1",
        title: "Bash needs approval",
        subtitle: "Review migration",
        body: "{\"command\":\"npm test\"}",
        toolUseId: "tool-7",
        sound: "Pop",
      }],
    },
  },
  {
    version: 1,
    id: "pi-restoration",
    method: "reconcile_pi_restoration",
    params: {
      candidates: [{
        sessionId: "pi-1",
        sessionFile: "/Users/me/.pi/agent/sessions/pi-1.jsonl",
        cwd: "/Users/me/Codes/agent-visor",
        sessionName: "Restore Pi sessions",
        pid: 43,
        tty: "ttys001",
      }],
      liveSessionIds: ["pi-1"],
      removeCandidateSessionIds: [],
      cleanTermination: false,
    },
  },
  {
    version: 1,
    id: "pills",
    method: "present_pills",
    params: {
      pills: [
        {
          id: "session-1",
          title: "Review migration",
          subtitle: "Ready to continue",
          source: "Pi",
          project: "agent-visor",
          owner: "Ghostty",
          inspector: {
            status: "Ready",
            runtimeItems: ["Pi · Ghostty", "Claude Sonnet 4"],
            detailRows: [{ label: "Reasoning", value: "High" }],
            projectPath: "~/Codes/agent-visor",
            activityAt: "2026-08-22T21:02:18.000Z",
            context: { usedLabel: "84k", windowLabel: "200k", percentage: 42 },
          },
          phase: "ready",
          priority: 1,
          accessibilityLabel: "Review migration, ready",
        },
        {
          id: "session-2",
          title: "Recent migration",
          phase: "history",
          priority: 2,
          accessibilityLabel: "Recent migration, recent session",
        },
      ],
      navigatorPills: [{
        id: "transcript-history",
        title: "Transcript history",
        phase: "history",
        priority: 3,
        accessibilityLabel: "Transcript history, recent session",
      }],
      shortcutModifierFamily: "controlCommand",
      pillScreen: { mode: "specific", displayId: 5, name: "XZ322QU V3" },
      fullScreenPolicy: "alwaysHide",
      hotkeyTrigger: "custom",
      customHotkeyCombo: "49:8",
      usageGlances: [
        {
          id: "codex",
          heading: "Codex Usage",
          width: 114,
          label: "5h 82% | 7d 61%",
          detail: "Codex usage, 5 hour 82 percent remaining, weekly 61 percent remaining",
          tone: "normal",
          priority: 100,
          accessibilityLabel: "Codex usage, 5 hour 82 percent remaining, weekly 61 percent remaining",
          observedAt: "2026-08-24T12:00:00.000Z",
          windows: [
            {
              title: "5 hour limit",
              remainingPercent: 82,
              tone: "normal",
              resetsAt: "2026-08-24T13:00:00.000Z",
            },
            {
              title: "Weekly limit",
              remainingPercent: 61,
              tone: "normal",
            },
          ],
          resetCreditsAvailable: 3,
          stale: true,
        },
      ],
    },
  },
  {
    version: 1,
    id: "legacy-pills",
    method: "present_pills",
    params: {
      pills: [{
        id: "legacy-session",
        title: "Legacy session",
        phase: "working",
        priority: 2,
        accessibilityLabel: "Legacy session, in progress",
      }],
    },
  },
  {
    version: 1,
    id: "focus",
    method: "focus",
    params: {
      target: {
        pid: 42,
        bundleIdentifier: "com.mitchellh.ghostty",
        windowId: 7,
      },
    },
  },
  {
    version: 1,
    id: "focus-terminal",
    method: "focus_terminal",
    params: { target: { application: "Ghostty", tty: "ttys012", cwd: "/tmp/project" } },
  },
  { version: 1, id: "ghostty-binding-status", method: "ghostty_binding_status" },
  {
    version: 1,
    id: "resolve-ghostty-binding",
    method: "resolve_ghostty_binding",
    params: { nonce: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  },
  {
    version: 1,
    id: "focus-ghostty-binding",
    method: "focus_ghostty_binding",
    params: { target: {
      applicationPID: 701,
      processStartToken: "ghostty-start-1",
      windowId: "window-1",
      tabId: "tab-1",
      terminalId: "terminal-1",
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    } },
  },
  {
    version: 1,
    id: "open-codex-thread",
    method: "open_codex_thread",
    params: { target: {
      pid: 70220, home: "/Users/me/.codex-copilot",
      threadId: "019f3931-ec11-7f31-8400-1c8624aa9e4d",
    } },
  },
  {
    version: 1,
    id: "focus-antigravity-conversation",
    method: "focus_antigravity_conversation",
    params: { target: {
      pid: 36326,
      bundleIdentifier: "com.google.antigravity",
      conversationId: "432b0318-5040-4a02-aec5-fcefb5ca21c2",
      projectName: "agent-visor",
    } },
  },
  {
    version: 1,
    id: "focus-antigravity-personal-conversation",
    method: "focus_antigravity_conversation",
    params: { target: {
      pid: 36326,
      bundleIdentifier: "com.google.antigravity",
      conversationId: "e9b69f28-987d-48ab-acd3-ac62bea28fd8",
    } },
  },
  {
    version: 1,
    id: "open-claude-attach",
    method: "open_claude_attach",
    params: { target: { cwd: "/tmp/project", executable: "/Users/me/.local/bin/claude", jobId: "62c740e7" } },
  },
] as const;

describe("native helper protocol", () => {
  it("carries current Ghostty surface identity without accepting extra focus fields", () => {
    const target = {
      applicationPID: 7, processStartToken: "instance", terminalId: "surface-a",
      title: "✳ ccx-cleanup", cwd: "/Users/me/Codes",
    };
    expect(nativeHelperRequestSchema.safeParse({ version: 1, id: "views", method: "ghostty_terminal_views" }).success).toBe(true);
    const request = { version: 1, id: "focus", method: "focus_ghostty_terminal", params: { target } };
    expect(nativeHelperRequestSchema.safeParse(request).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({ ...request, params: { target: { ...target, text: "send input" } } }).success).toBe(false);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1, id: "views", ok: true, result: { type: "ghostty_terminal_views", views: [target] },
    }).success).toBe(true);
  });

  it("carries nonce-bound Ghostty identity and rejects unsafe markers", () => {
    const binding = {
      applicationPID: 701,
      processStartToken: "ghostty-start-1",
      windowId: "window-1",
      tabId: "tab-1",
      terminalId: "terminal-1",
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    expect(nativeHelperRequestSchema.safeParse({
      version: 1, id: "status", method: "ghostty_binding_status",
    }).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1, id: "resolve", method: "resolve_ghostty_binding",
      params: { nonce: binding.nonce },
    }).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1, id: "focus", method: "focus_ghostty_binding",
      params: { target: binding },
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1, id: "status", ok: true,
      result: { type: "ghostty_binding_status", available: true },
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1, id: "resolve", ok: true,
      result: { type: "ghostty_binding", binding },
    }).success).toBe(true);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1, id: "unsafe", method: "resolve_ghostty_binding",
      params: { nonce: binding.nonce.toUpperCase() },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1, id: "unsafe", method: "focus_ghostty_binding",
      params: { target: { ...binding, extra: true } },
    }).success).toBe(false);
  });
  it("validates every supported request", () => {
    for (const request of requests) {
      expect(nativeHelperRequestSchema.parse(request)).toEqual(request);
    }
  });

  it("accepts optional inspector projectPath while rejecting empty or null paths", () => {
    const inspector = {
      status: "Ready",
      runtimeItems: ["Antigravity"],
      detailRows: [],
      activityAt: "2026-08-22T21:02:18.000Z",
    };
    const request = (pillInspector: Record<string, unknown>, project?: unknown) => ({
      version: 1,
      id: "workspace-less-pill",
      method: "present_pills",
      params: {
        pills: [{
          id: "personal-1",
          title: "Personal Q&A",
          source: "Antigravity",
          ...(project !== undefined ? { project } : {}),
          owner: "Antigravity",
          inspector: pillInspector,
          phase: "ready",
          priority: 0,
          accessibilityLabel: "Personal Q&A, Ready, Antigravity",
        }],
      },
    });

    expect(nativeHelperRequestSchema.parse(request(inspector))).toEqual(request(inspector));
    expect(nativeHelperRequestSchema.parse(request({
      ...inspector,
      projectPath: "~/Codes/agent-visor",
    }, "agent-visor +1"))).toEqual(request({
      ...inspector,
      projectPath: "~/Codes/agent-visor",
    }, "agent-visor +1"));
    expect(nativeHelperRequestSchema.safeParse(request({ ...inspector, projectPath: "" })).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse(request({ ...inspector, projectPath: null })).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse(request(inspector, "")).success).toBe(false);
  });

  it("rejects unknown methods and inexact focus targets", () => {
    expect(
      nativeHelperRequestSchema.safeParse({
        version: 1,
        id: "bad",
        method: "parse_provider",
      }).success,
    ).toBe(false);

    expect(
      nativeHelperRequestSchema.safeParse({
        version: 1,
        id: "bad-focus",
        method: "focus",
        params: { target: { pid: 0, bundleIdentifier: "" } },
      }).success,
    ).toBe(false);
    expect(
      nativeHelperRequestSchema.safeParse({
        version: 1,
        id: "unsafe-terminal",
        method: "focus_terminal",
        params: { target: { application: "Ghostty", tty: "/dev/null", cwd: "/" } },
      }).success,
    ).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "unsafe-focus-terminal",
      method: "focus_terminal",
      params: { target: { application: "Ghostty", tty: "ttys012", cwd: "/", extra: true } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "unsafe-hotkey",
      method: "present_pills",
      params: { pills: [], hotkeyTrigger: "custom", customHotkeyCombo: "99999:99" },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "bad-antigravity-bundle",
      method: "focus_antigravity_conversation",
      params: { target: { pid: 36326, bundleIdentifier: "com.example.other", conversationId: "abc-123" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "bad-antigravity-traversal",
      method: "focus_antigravity_conversation",
      params: { target: { pid: 36326, bundleIdentifier: "com.google.antigravity", conversationId: "abc..123" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "bad-antigravity-slash",
      method: "focus_antigravity_conversation",
      params: { target: { pid: 36326, bundleIdentifier: "com.google.antigravity", conversationId: "a/b" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "bad-antigravity-project",
      method: "focus_antigravity_conversation",
      params: { target: { pid: 36326, bundleIdentifier: "com.google.antigravity", conversationId: "abc-123", projectName: "" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "bad-antigravity-extra",
      method: "focus_antigravity_conversation",
      params: { target: { pid: 36326, bundleIdentifier: "com.google.antigravity", conversationId: "abc-123", title: "Do not match by title" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "unsafe-usage",
      method: "present_pills",
      params: {
        pills: [],
        usageGlances: [{
          id: "codex",
          label: "5h 0%",
          detail: "Codex usage",
          tone: "critical",
          priority: 100,
          accessibilityLabel: "Codex usage",
          windows: [{ title: "5 hour limit", remainingPercent: 101 }],
        }],
      },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "unsafe-screen",
      method: "present_pills",
      params: { pills: [], pillScreen: { mode: "automatic", name: "Injected" } },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "unsafe-restoration",
      method: "reconcile_pi_restoration",
      params: {
        candidates: [{
          sessionId: "pi-1",
          sessionFile: "relative.jsonl",
          cwd: "/project",
          pid: 43,
          tty: "ttys001",
          provider: "Pi",
        }],
        liveSessionIds: ["pi-1"],
        removeCandidateSessionIds: [],
        cleanTermination: false,
      },
    }).success).toBe(false);
    expect(nativeHelperRequestSchema.safeParse({
      version: 1,
      id: "untitled-usage",
      method: "present_pills",
      params: {
        pills: [],
        usageGlances: [{
          id: "codex",
          label: "5h 82%",
          detail: "Codex usage",
          tone: "normal",
          priority: 100,
          accessibilityLabel: "Codex usage",
          windows: [{ remainingPercent: 82 }],
        }],
      },
    }).success).toBe(false);
  });

  it("validates helper activation events", () => {
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "session-1",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "session-1",
      intent: "dismiss",
    }).success).toBe(true);
    // The retired in-app transcript intent is rejected, not reinterpreted.
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "session-1",
      intent: "chat",
    }).success).toBe(false);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "activate_pill",
      sessionId: "session-1",
      intent: "unsafe",
    }).success).toBe(false);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "open_sessions",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "toggle_sessions",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "open_settings",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "refresh_usage",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "notification_permission",
      status: "authorized",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "notification_action",
      action: "activate",
      sessionId: "session-1",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "notification_action",
      action: "approve",
      sessionId: "session-1",
      toolUseId: "tool-7",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "notification_action",
      action: "deny",
      sessionId: "session-1",
      toolUseId: "tool-7",
    }).success).toBe(true);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      type: "event",
      event: "notification_action",
      action: "approve",
      sessionId: "session-1",
    }).success).toBe(false);
  });

  it("validates typed results and structured errors", () => {
    expect(
      nativeHelperResponseSchema.safeParse({
        version: 1,
        id: "screens",
        ok: true,
        result: {
          type: "screen_topology",
          screens: [
            {
              displayId: 1,
              name: "Built-in Retina Display",
              isBuiltIn: true,
              frame: { x: 0, y: 0, width: 1512, height: 982 },
              visibleFrame: { x: 0, y: 37, width: 1512, height: 945 },
              scale: 2,
              isMain: true,
            },
          ],
        },
      }).success,
    ).toBe(true);

    expect(nativeHelperResponseSchema.safeParse({
      version: 1,
      id: "notifications",
      ok: true,
      result: { type: "notification_status", status: "authorized" },
    }).success).toBe(true);

    expect(
      nativeHelperResponseSchema.safeParse({
        version: 1,
        id: "focus",
        ok: false,
        error: { code: "invalid_request", message: "pid must be positive" },
      }).success,
    ).toBe(true);
  });

  it("carries a stable display UUID for a specific pill screen", () => {
    const officeUuid = "1A108786-48D9-48F8-9611-48282BDABE1F";
    const present = (pillScreen: unknown) => nativeHelperRequestSchema.safeParse({
      version: 1, id: "pills", method: "present_pills", params: { pills: [], pillScreen },
    }).success;

    expect(present({
      mode: "specific", displayId: 5, name: "DELL P3424WEB", displayUuid: officeUuid,
    })).toBe(true);
    expect(present({ mode: "specific", displayId: 5, name: "DELL", displayUuid: "not-a-uuid" })).toBe(false);
    expect(present({ mode: "automatic", displayUuid: officeUuid })).toBe(false);
    expect(nativeHelperResponseSchema.safeParse({
      version: 1, id: "screens", ok: true,
      result: { type: "screen_topology", screens: [{
        displayId: 5, displayUuid: officeUuid, name: "DELL P3424WEB", isBuiltIn: false,
        frame: { x: 0, y: 0, width: 3440, height: 1440 },
        visibleFrame: { x: 0, y: 0, width: 3440, height: 1415 },
        scale: 1, isMain: true,
      }] },
    }).success).toBe(true);
  });
});

// Native failures carry bounded machine reasons without exposing command/environment text.
it.each(["cursor_accessibility_unavailable", "cursor_tab_binding_unavailable", "cursor_target_changed",
  "cursor_worker_changed", "cursor_window_binding_changed", "cursor_window_focus_lost",
  "cursor_tab_handle_changed", "cursor_selected_session_changed",
  "cursor_tab_hit_unavailable", "cursor_selection_unconfirmed", "cursor_input_focus_unconfirmed", "cursor_window_missing",
  "cursor_window_unreadable", "cursor_workspace_title_mismatch", "cursor_workspace_document_mismatch", "cursor_window_ambiguous",
  "cursor_tab_scan_deadline", "cursor_tab_scan_budget", "cursor_tab_group_missing", "cursor_tab_group_ambiguous",
  "cursor_tab_children_invalid", "cursor_tab_title_missing", "cursor_tab_title_ambiguous",
  "cursor_tab_count_mismatch", "cursor_tab_index_mismatch"])("accepts the bounded Cursor failure reason %s", reason => {
  const response = { version: 1, id: "focus", ok: false,
    error: { code: "failed", message: "Cursor could not verify the exact tab.", reason } };
  expect(nativeHelperResponseSchema.safeParse(response).success).toBe(true);
});

it("accepts only bounded, title-free window evidence on a Cursor window binding failure", () => {
  const detail = { verificationStage: "initial_binding", windowReads: 14, waitedMs: 2410, slowestReadMs: 121,
    windows: [{ titleError: -25204, titleLength: 0, hasWorkspaceName: false, titleMatches: false },
      { titleLength: 13, hasWorkspaceName: false, titleMatches: false }] };
  const reply = (windowEvidence: object, reason = "cursor_window_unreadable") => ({
    version: 1, id: "focus", ok: false, error: { code: "failed", message: "Cursor did not respond.", reason, windowEvidence },
  });
  expect(nativeHelperResponseSchema.safeParse(reply(detail)).success).toBe(true);
  expect(nativeHelperResponseSchema.safeParse(reply({ ...detail, windowListError: -25204, windows: [] })).success).toBe(true);
  expect(nativeHelperResponseSchema.safeParse(reply(detail, "cursor_workspace_title_mismatch")).success).toBe(true);
  for (const invalid of [
    { windowReads: -1 }, { waitedMs: 60_001 }, { slowestReadMs: 1.5 }, { verificationStage: "post_selection" },
    { title: "private" }, { windows: Array.from({ length: 33 }, () => detail.windows[1]) },
    { windows: [{ ...detail.windows[1], title: "ibm-support — Codes" }] }, { windows: [{ ...detail.windows[1], titleLength: 4_097 }] },
  ]) {
    expect(nativeHelperResponseSchema.safeParse(reply({ ...detail, ...invalid })).success).toBe(false);
  }
  expect(nativeHelperResponseSchema.safeParse(reply(detail, "cursor_tab_title_missing")).success).toBe(false);
});

it("accepts structured focus reasons and rejects arbitrary diagnostic fields", () => {
  const response = {
    version: 1, id: "click", ok: false,
    error: { code: "failed", message: "Codex could not select the thread.",
      reason: "deep_link_rejected", systemCode: -1743 },
  };
  expect(nativeHelperResponseSchema.safeParse(response).success).toBe(true);
  expect(nativeHelperResponseSchema.safeParse({ ...response,
    error: { ...response.error, reason: "secret command" },
  }).success).toBe(false);
  expect(nativeHelperResponseSchema.safeParse({ ...response,
    error: { ...response.error, environment: "secret" },
  }).success).toBe(false);
});

it("accepts optional mainAgentReady on native pills only with backgroundAgentCount and rejects malformed values", () => {
  const basePill = {
    id: "ag-1",
    title: "Coordinate subagents",
    phase: "working",
    lifecycleStatus: "working",
    priority: 0,
    accessibilityLabel: "Coordinate subagents, Working, 2 agents running",
  };
  const request = (pill: Record<string, unknown>) => ({
    version: 1,
    id: "pills",
    method: "present_pills",
    params: { pills: [pill] },
  });

  for (const valid of [
    basePill,
    { ...basePill, backgroundAgentCount: 2 },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: true },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: false },
    { ...basePill, mainAgentReady: false },
  ]) {
    expect(nativeHelperRequestSchema.parse(request(valid))).toEqual(request(valid));
  }

  for (const invalid of [
    { ...basePill, mainAgentReady: true },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: null },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: 1 },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: "true" },
    { ...basePill, backgroundAgentCount: 2, mainAgentReady: true, unexpected: true },
  ]) {
    expect(nativeHelperRequestSchema.safeParse(request(invalid)).success).toBe(false);
  }
});
