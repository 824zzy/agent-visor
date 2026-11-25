import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeNativeHelper } from "./native-helper.js";
import {
  MAX_NATIVE_SESSION_ACTIONS_PER_SESSION,
  NativeSessionControls,
} from "./session-controls.js";
import type { DiscoveredProviderSession } from "./sessions.js";
import { processInstanceToken } from "./providers/shared.js";

it("prepares direct Ghostty Codex routes and preserves the Claude conversation guard", async () => {
  const helper = new FakeNativeHelper();
  const controls = new NativeSessionControls(helper);
  const codex = session({ provider: "codex" });
  controls.reconcile(codex);
  await controls.focus(codex);
  expect(helper.terminalPreparationRequests).toEqual([target]);
  expect(helper.terminalPreparationPolicies).toEqual([false]);
  expect(helper.terminalFocusPolicies).toEqual([false]);
  const claude = session({ id: "claude", provider: "claude_code" });
  controls.reconcile(claude);
  await controls.focus(claude);
  expect(helper.terminalPreparationPolicies).toEqual([false, true]);
  expect(helper.terminalFocusPolicies).toEqual([false, true]);
});
const target = {
  application: "Ghostty" as const,
  pid: 42,
  processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
  tty: "ttys012",
  cwd: "/tmp/project",
};
function session(overrides: Partial<DiscoveredProviderSession> = {}): DiscoveredProviderSession {
  return {
    id: "session-1", provider: "pi", cwd: "/tmp/project", owner: "Ghostty",
    section: "ready", updatedAt: "2026-08-23T00:00:00.000Z",
    turnState: "ready",
    conversationState: "open",
    canOpenOwner: true,
    controlTarget: { kind: "terminal", target }, messageTransport: "terminal",
    ...overrides,
    ...(overrides.turnState === undefined && overrides.section !== undefined
      ? { turnState: overrides.section === "working" ? "working" as const
        : overrides.section === "needs_you" ? "needs_you" as const
          : overrides.section === "ready" ? "ready" as const : "unknown" as const }
      : {}),
  };
}

/** Hold the first terminal focus open until the caller releases it. */
function blockFirstTerminalFocus(helper: FakeNativeHelper): {
  started: Promise<void>;
  release: () => void;
} {
  let release: (() => void) | undefined;
  let calls = 0;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  helper.focusTerminal = async (value) => {
    helper.terminalFocusRequests.push(structuredClone(value));
    calls += 1;
    if (calls !== 1) return;
    signalStarted();
    await new Promise<void>((resume) => { release = resume; });
  };
  return { started, release: () => release?.() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native session controls", () => {
  it("focuses the exact terminal target", async () => {
    const helper = new FakeNativeHelper();
    const controls = new NativeSessionControls(helper);

    await controls.focus(session());

    expect(helper.terminalFocusRequests).toEqual([target]);
  });

  it("serializes focus and skips stale queued requests", async () => {
    const helper = new FakeNativeHelper();
    let release: (() => void) | undefined;
    let calls = 0;
    const firstStarted = new Promise<void>((resolve) => {
      helper.focusTerminal = async (value) => {
        helper.terminalFocusRequests.push(structuredClone(value));
        calls += 1;
        if (calls !== 1) return;
        resolve();
        await new Promise<void>((resume) => { release = resume; });
      };
    });
    const controls = new NativeSessionControls(helper);
    const first = controls.focus(session());
    await firstStarted;
    const second = controls.focus(session({
      controlTarget: { kind: "terminal", target: { ...target, tty: "ttys013" } },
    }));
    const third = controls.focus(session({
      controlTarget: { kind: "terminal", target: { ...target, tty: "ttys014" } },
    }));
    release?.();
    await Promise.all([first, second, third]);

    expect(helper.terminalFocusRequests.map(({ tty }) => tty)).toEqual(["ttys012", "ttys014"]);
  });

  it("deduplicates concurrent focus requests for one Claude background job", async () => {
    const helper = new FakeNativeHelper();
    const controls = new NativeSessionControls(helper);
    const claude = session({
      id: "claude-session",
      provider: "claude_code",
      controlTarget: {
        kind: "claude_background",
        target: {
          jobId: "8e45ed2c", cwd: "/tmp/project", executable: "/usr/local/bin/claude",
          application: "Ghostty",
        },
      },
    });

    const first = controls.focus(claude);
    const second = controls.focus(claude);
    expect(second).toBe(first);
    await first;
    expect(helper.claudeAttachRequests).toHaveLength(1);
    expect(helper.claudeAttachRequests[0]).toMatchObject({ jobId: "8e45ed2c" });
  });

  it("does not reuse an older Claude focus after an intervening job click", async () => {
    const helper = new FakeNativeHelper();
    let releaseFirst: (() => void) | undefined;
    let opened = 0;
    let signalStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    const open = async () => {
      opened += 1;
      if (opened === 1) {
        signalStarted?.();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
    };
    const controls = new NativeSessionControls(helper, undefined, open);
    const claude = (id: string, jobId: string) => session({
      id, provider: "claude_code", controlTarget: {
        kind: "claude_background", target: {
          jobId, cwd: "/tmp/project", executable: "/usr/local/bin/claude", application: "Terminal",
        },
      },
    });

    const first = controls.focus(claude("a", "aaaaaaaa"));
    await firstStarted;
    const other = controls.focus(claude("b", "bbbbbbbb"));
    const repeated = controls.focus(claude("a", "aaaaaaaa"));
    releaseFirst?.();
    await Promise.all([first, other, repeated]);

    expect(opened).toBe(2);
  });

  it("opens only provider-owned exact session URLs", async () => {
    const helper = new FakeNativeHelper();
    const urls: string[] = [];
    const controls = new NativeSessionControls(helper, async (url) => { urls.push(url); });

    await controls.focus(session({
      provider: "codex",
      controlTarget: { kind: "url", url: "codex://threads/019f3931-ec11-7f31-8400-1c8624aa9e4d" },
    }));

    expect(urls).toEqual(["codex://threads/019f3931-ec11-7f31-8400-1c8624aa9e4d"]);
  });

  it("rejects a focus over the per-session action cap before it reaches the helper", async () => {
    const helper = new FakeNativeHelper();
    const blocked = blockFirstTerminalFocus(helper);
    const controls = new NativeSessionControls(helper);
    const first = controls.focus(session());
    await blocked.started;
    const queued = Array.from({ length: MAX_NATIVE_SESSION_ACTIONS_PER_SESSION - 1 }, () =>
      controls.focus(session()));
    await expect(controls.focus(session())).rejects.toThrow(/too many provider actions/i);
    expect(helper.terminalFocusRequests).toHaveLength(1);
    blocked.release();
    await Promise.all([first, ...queued]);
  });

  it("forgets one session's queued focus without affecting another", async () => {
    const helper = new FakeNativeHelper();
    const blocked = blockFirstTerminalFocus(helper);
    const controls = new NativeSessionControls(helper);
    const first = controls.focus(session());
    await blocked.started;
    const queued = controls.focus(session({
      controlTarget: { kind: "terminal", target: { ...target, tty: "ttys013" } },
    }));

    controls.forget("session-1");
    blocked.release();
    await first;
    await expect(queued).rejects.toThrow("no longer available");

    const other = { ...target, tty: "ttys020" };
    await controls.focus(session({ id: "session-2", controlTarget: { kind: "terminal", target: other } }));
    // Reusing the session ID starts with a fresh epoch.
    await controls.focus(session());
    expect(helper.terminalFocusRequests.map(({ tty }) => tty)).toEqual(["ttys012", "ttys020", "ttys012"]);
  });

  it("keeps a queued focus invalid after tombstone churn and session-ID reuse", async () => {
    const helper = new FakeNativeHelper();
    const blocked = blockFirstTerminalFocus(helper);
    const controls = new NativeSessionControls(helper);
    const first = controls.focus(session());
    await blocked.started;
    const queued = controls.focus(session({
      controlTarget: { kind: "terminal", target: { ...target, tty: "ttys013" } },
    }));
    controls.forget("session-1");
    // Evict session-1's numeric epoch so only the operation reservation can
    // keep the queued focus invalid.
    for (let index = 0; index < 513; index += 1) controls.forget(`unrelated-${index}`);
    blocked.release();
    await first;
    await expect(queued).rejects.toThrow("no longer available");

    await controls.focus(session({
      controlTarget: { kind: "terminal", target: { ...target, tty: "ttys014" } },
    }));
    expect(helper.terminalFocusRequests.map(({ tty }) => tty)).toEqual(["ttys012", "ttys014"]);
  });
});
