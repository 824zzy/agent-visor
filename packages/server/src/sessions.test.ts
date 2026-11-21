import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_CHAT_ACTIONS_PER_SESSION,
  EXTERNAL_APPROVAL_RESPONSE_TIMEOUT_MS,
  EXTERNAL_APPROVAL_TTL_MS,
  MAX_EXTERNAL_APPROVAL_RECORDS,
  SessionRepository,
  type DiscoveredProviderSession,
  type HookSessionEvent,
  type ProviderAdapter,
  type SessionRouteProbeResult,
} from "./sessions.js";
import {
  TRANSCRIPT_STALE_CEILING_MS,
  sessionPresenceProjection,
  type ChatPage,
  type NativeHelperGhosttyResumeDispatch,
} from "@agent-visor/protocol";
import { processInstanceToken } from "./providers/shared.js";
import { FakeNativeHelper, NativeHelperRequestError } from "./native-helper.js";
import { NativeSessionControls } from "./session-controls.js";
import { menuPresentation } from "./menu.js";
import type { CodexRouteEvent } from "./codex-turn.js";
import type { RetainedHistoryResumeCapability } from "./retained-history.js";

const live: DiscoveredProviderSession = {
  id: "pi-1",
  provider: "pi",
  title: "Migration",
  subtitle: "Active Pi session",
  cwd: "/Users/me/Codes/agent-visor",
  owner: "Ghostty",
  section: "working",
  turnState: "working",
  updatedAt: "2026-08-22T08:00:00.000Z",
  canOpenOwner: true,
  canEnterChat: true,
  authority: 1,
};

const readyLive: DiscoveredProviderSession = {
  ...live,
  section: "ready",
  turnState: "ready",
  conversationState: "open",
};

class FakeProvider implements ProviderAdapter {
  readonly id = "pi";
  sessions = [live];
  hook?: HookSessionEvent;
  requiresHook = false;

  noteHook(event: HookSessionEvent): void {
    this.hook = structuredClone(event);
  }

  async discover(): Promise<DiscoveredProviderSession[]> {
    return structuredClone(this.sessions.map((session) => this.requiresHook && !this.hook
      ? {
          ...session,
          owner: "Pi",
          canOpenOwner: false,
          controlTarget: undefined,
          messageTransport: undefined,
        }
      : session));
  }
}

describe("SessionRepository", () => {
  it("resumes an eligible closed Claude row through one exact Ghostty dispatch", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-claude-resume-red-"));
    const historyPath = path.join(directory, "retained-history.json");
    const transcriptPath = path.join(directory, "claude-resume-red.jsonl");
    const sessionID = "11111111-1111-4111-8111-111111111111";
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      uuid: "resume-red-user",
      timestamp: "2026-10-21T18:00:00.000Z",
      message: { role: "user", content: "Resume this exact conversation" },
    })}\n`);
    let open = true;
    const observed: DiscoveredProviderSession = {
      id: sessionID,
      provider: "claude_code",
      title: "Resume this exact conversation",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: true,
      chatPath: transcriptPath,
      historyIdentity: { verified: true, host: "Ghostty", canonicalId: sessionID },
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 4001,
          processStartToken: "live-resume-red",
          tty: "ttys401",
          cwd: directory,
        },
      },
    };
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => open ? [structuredClone(observed)] : [],
      resumeLiveness: async () => ({ state: "stopped" }),
      resumeTarget: (_record: unknown, attemptId: string, nonce: string) => ({
        // The production adapter binds both correlation values into the
        // typed target before native dispatch; the tracer keeps that seam
        // explicit while the later provider test supplies real provenance.
        state: "eligible",
        target: {
          attemptId,
          provider: "claude_code",
          sessionId: sessionID,
          cwd: directory,
          executable: "/Users/me/.local/bin/claude",
          profileState: "verified_absent",
          nonce,
        },
      }),
      reconcileResume: async () => ({
        state: "matched",
        sessionId: sessionID,
        terminal: {
          applicationPID: 40_001,
          processStartToken: "fixture-ghostty-resume-process",
          terminalId: "fixture-terminal",
          title: "Resume this exact conversation",
          cwd: directory,
          viewMode: "conversation",
        },
      }),
    } as ProviderAdapter & Record<string, unknown>;
    const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });
    const helper = new FakeNativeHelper();
    repository.setControls(new NativeSessionControls(helper));
    try {
      await repository.refresh();
      open = false;
      await repository.refresh();
      const result = await (repository as unknown as {
        resumeSession(id: string): Promise<{ state: string; sessionId?: string }>;
      }).resumeSession(sessionID);
      expect(result).toMatchObject({ state: "matched", sessionId: sessionID });
      expect((helper as FakeNativeHelper & { ghosttyResumeRequests: unknown[] }).ghosttyResumeRequests)
        .toHaveLength(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not reopen an Agent Visor removal from an unavailable stale provider inventory", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-outage-"));
    const historyPath = path.join(directory, "retained-history.json");
    const sessionID = "outage-stale-claude";
    let phase: "open" | "closed" | "outage" = "open";
    const observed: DiscoveredProviderSession = {
      id: sessionID,
      provider: "claude_code",
      title: "Stale outage conversation",
      subtitle: "Ready to continue",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      conversationState: "open",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: true,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 8_001,
        processStartToken: "outage-stale-process",
        tty: "ttys801",
        cwd: directory,
      } },
      historyIdentity: { verified: true, current: true, host: "Ghostty", canonicalId: sessionID },
    };
    const provider: ProviderAdapter & { discoveryAuthority(): "authoritative" | "unavailable" } = {
      id: "claude_code",
      discover: async () => phase === "closed" ? [] : [structuredClone(observed)],
      discoveryAuthority: () => phase === "outage" ? "unavailable" : "authoritative",
    };
    const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

    try {
      await repository.refresh();
      phase = "closed";
      await repository.refresh();
      await expect(repository.removeHistorySession(sessionID)).resolves.toBeUndefined();

      phase = "outage";
      await repository.refresh();

      expect(repository.historyPage()).toMatchObject({ total: 0, sessions: [] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the captured completion attention after an uncertain resume", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-claude-resume-attention-"));
    const historyPath = path.join(directory, "retained-history.json");
    const attentionPath = path.join(directory, "completion-attention.json");
    const transcriptPath = path.join(directory, "claude-resume-attention.jsonl");
    const executablePath = path.join(directory, "claude");
    const sessionID = "22222222-2222-4222-8222-222222222222";
    const completionAt = "2026-10-21T18:00:00.000Z";
    const resume: RetainedHistoryResumeCapability = {
      version: 1,
      provider: "claude_code",
      host: "Ghostty",
      executableRef: executablePath,
      profileState: "verified_absent",
      overrideNames: [],
      provenanceObservedAt: completionAt,
    };
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      uuid: "resume-attention-user",
      timestamp: completionAt,
      message: { role: "user", content: "Keep this completion visible" },
    })}\n`);
    writeFileSync(executablePath, "#!/bin/sh\n");
    chmodSync(executablePath, 0o755);
    let live = true;
    const observed: DiscoveredProviderSession = {
      id: sessionID,
      provider: "claude_code",
      title: "Keep this completion visible",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      completionAt,
      updatedAt: completionAt,
      canOpenOwner: true,
      canEnterChat: true,
      chatPath: transcriptPath,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 2_222,
        processStartToken: "resume-attention-process",
        tty: "ttys222",
        cwd: directory,
      } },
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: sessionID,
        host: "Ghostty",
        resume,
      },
    };
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => live ? [structuredClone(observed)] : [],
      resumeLiveness: async () => ({ state: "stopped" }),
      resumeTarget: (_record, attemptId, nonce) => ({
        state: "eligible",
        target: {
          attemptId,
          provider: "claude_code",
          sessionId: sessionID,
          cwd: directory,
          executable: resume.executableRef,
          profileState: resume.profileState,
          nonce,
        },
      }),
      reconcileResume: async () => ({ state: "unknown", reason: "The fixture surface is unverified." }),
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-21T18:03:00.000Z"),
      retainedHistoryPath: historyPath,
      completionAttentionPath: attentionPath,
    });
    const helper = new FakeNativeHelper();
    repository.setControls(new NativeSessionControls(helper));
    try {
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: sessionID,
        attentionTier: "ready",
        completionUnseen: true,
      });
      live = false;
      await repository.refresh();

      await expect(repository.resumeSession(sessionID)).resolves.toMatchObject({
        state: "uncertain",
        sessionId: sessionID,
      });
      expect(helper.ghosttyResumeRequests).toHaveLength(1);
      expect(repository.historyPage()).toMatchObject({
        total: 1,
        sessions: [expect.objectContaining({ id: sessionID, resumeState: "uncertain" })],
      });

      const restarted = new SessionRepository([provider], {
        now: () => new Date("2026-10-21T18:03:00.000Z"),
        retainedHistoryPath: historyPath,
        completionAttentionPath: attentionPath,
      });
      restarted.setControls(new NativeSessionControls(helper));
      await restarted.refresh();
      expect(restarted.historyPage()).toMatchObject({
        total: 1,
        sessions: [expect.objectContaining({ id: sessionID, resumeState: "uncertain" })],
      });
      await expect(restarted.resumeSession(sessionID)).resolves.toMatchObject({
        state: "uncertain",
        sessionId: sessionID,
      });
      expect(helper.ghosttyResumeRequests).toHaveLength(1);

      live = true;
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        id: sessionID,
        attentionTier: "ready",
        completionUnseen: true,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recovers an exact lost receipt after repository restart without replaying an uncertain launch", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-resume-restart-recovery-"));
    const historyPath = path.join(directory, "retained-history.json");
    const attentionPath = path.join(directory, "completion-attention.json");
    const transcriptPath = path.join(directory, "claude-resume-restart.jsonl");
    const sessionID = "33333333-3333-4333-8333-333333333333";
    const completionAt = "2026-10-21T18:00:00.000Z";
    const newerCompletionAt = "2026-10-21T18:11:00.000Z";
    const now = () => new Date("2026-10-21T18:12:00.000Z");
    const resume: RetainedHistoryResumeCapability = {
      version: 1,
      provider: "claude_code",
      host: "Ghostty",
      executableRef: "/Users/me/.local/bin/claude",
      profileState: "verified_absent",
      overrideNames: [],
      provenanceObservedAt: completionAt,
    };
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      sessionId: sessionID,
      cwd: directory,
      uuid: "resume-restart-user",
      timestamp: completionAt,
      message: { role: "user", content: "Recover this exact receipt" },
    })}\n`);
    let phase: "live" | "closed" = "live";
    let recoverable = false;
    let releaseInitialReconciliation!: () => void;
    let initialReconciliationStarted!: () => void;
    const initialReconciliationGate = new Promise<void>((resolve) => { releaseInitialReconciliation = resolve; });
    const initialReconciliationStartedSignal = new Promise<void>((resolve) => { initialReconciliationStarted = resolve; });
    const reconciledDispatches: NativeHelperGhosttyResumeDispatch[] = [];
    const observed: DiscoveredProviderSession = {
      id: sessionID,
      provider: "claude_code",
      title: "Recover this exact receipt",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      turnId: "turn-resume-restart",
      completionAt,
      updatedAt: completionAt,
      canOpenOwner: true,
      canEnterChat: true,
      chatPath: transcriptPath,
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: sessionID,
        host: "Ghostty",
        resume,
      },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 3_333,
        processStartToken: "resume-restart-process",
        tty: "ttys333",
        cwd: directory,
      } },
    };
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => phase === "live" ? [structuredClone(observed)] : [],
      resumeLiveness: async () => ({ state: "stopped" as const }),
      resumeTarget: (_record: unknown, attemptId: string, nonce: string) => ({
        state: "eligible" as const,
        target: {
          attemptId,
          provider: "claude_code" as const,
          sessionId: sessionID,
          cwd: directory,
          executable: resume.executableRef,
          profileState: resume.profileState,
          nonce,
        },
      }),
      reconcileResume: async (_record: unknown, dispatch: NativeHelperGhosttyResumeDispatch) => {
        reconciledDispatches.push(structuredClone(dispatch));
        if (!recoverable) {
          initialReconciliationStarted();
          await initialReconciliationGate;
          return { state: "unknown" as const, reason: "The first receipt was lost before identity publication." };
        }
        return {
          state: "matched" as const,
          sessionId: sessionID,
          terminal: {
            applicationPID: 33_334,
            processStartToken: "resume-restart-ghostty",
            terminalId: "resume-restart-terminal",
            title: observed.title,
            cwd: directory,
            viewMode: "conversation" as const,
          },
        };
      },
    } as ProviderAdapter & Record<string, unknown>;
    const helper = new FakeNativeHelper();
    const options = {
      now,
      retainedHistoryPath: historyPath,
      completionAttentionPath: attentionPath,
    };
    const first = new SessionRepository([provider], options);
    first.setControls(new NativeSessionControls(helper));
    try {
      expect((await first.refresh()).sessions[0]).toMatchObject({
        id: sessionID,
        completionUnseen: true,
        attentionTier: "ready",
      });
      phase = "closed";
      await first.refresh();

      const firstResume = first.resumeSession(sessionID);
      await initialReconciliationStartedSignal;
      const secondResume = first.resumeSession(sessionID);
      releaseInitialReconciliation();
      const [firstResult, secondResult] = await Promise.all([firstResume, secondResume]);
      expect(firstResult).toMatchObject({
        state: "uncertain",
        sessionId: sessionID,
      });
      expect(secondResult).toEqual(firstResult);
      expect(helper.ghosttyResumeRequests).toHaveLength(1);
      const attemptPath = `${historyPath}.resume-attempts.json`;
      const firstJournal = JSON.parse(readFileSync(attemptPath, "utf8")) as {
        attempts: Array<{
          state: string;
          nonce?: string;
          completionIdentity?: string;
          dispatch?: NativeHelperGhosttyResumeDispatch;
        }>;
      };
      expect(firstJournal.attempts[0]).toMatchObject({
        state: "unknown",
        nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
        completionIdentity: "turn:turn-resume-restart",
        dispatch: { sessionId: sessionID },
      });
      const firstAttention = JSON.parse(readFileSync(attentionPath, "utf8")) as {
        entries: Array<[string, { identity: string; seen: boolean }]>;
      };
      expect(firstAttention.entries.find(([key, entry]) =>
        key === `claude_code:${sessionID}` && entry.identity === "turn:turn-resume-restart")?.[1].seen).toBe(false);

      // A newer completion is observed before the daemon is reconstructed.
      // The old durable receipt must retain its original captured identity.
      observed.turnId = "turn-resume-restart-new";
      observed.completionAt = newerCompletionAt;
      observed.updatedAt = newerCompletionAt;
      phase = "live";
      await first.refresh();
      phase = "closed";
      await first.refresh();

      recoverable = true;
      const restarted = new SessionRepository([provider], options);
      restarted.setControls(new NativeSessionControls(helper));
      await restarted.refresh();
      await expect(restarted.resumeSession(sessionID)).resolves.toMatchObject({
        state: "matched",
        sessionId: sessionID,
      });

      expect(helper.ghosttyResumeRequests).toHaveLength(1);
      expect(helper.ghosttyResumeDispatches).toHaveLength(1);
      expect(helper.ghosttyTerminalFocusRequests).toHaveLength(1);
      expect(reconciledDispatches).toHaveLength(2);
      expect(reconciledDispatches[1]).toEqual(reconciledDispatches[0]);
      const recoveredAttention = JSON.parse(readFileSync(attentionPath, "utf8")) as {
        entries: Array<[string, { identity: string; seen: boolean }]>;
      };
      expect(recoveredAttention.entries.find(([key, entry]) =>
        key === `claude_code:${sessionID}` && entry.identity === "turn:turn-resume-restart-new")?.[1].seen).toBe(false);

      phase = "live";
      await restarted.refresh();
      expect(restarted.current().sessions[0]).toMatchObject({
        id: sessionID,
        section: "ready",
      });
      expect(restarted.current().sessions[0]?.completionUnseen).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reopens a matched cycle after fresh stopped liveness before another ambient refresh", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-resume-reopen-cycle-"));
    const historyPath = path.join(directory, "retained-history.json");
    const sessionID = "44444444-4444-4444-8444-444444444444";
    const now = () => new Date("2026-10-21T18:20:00.000Z");
    const resume: RetainedHistoryResumeCapability = {
      version: 1,
      provider: "claude_code",
      host: "Ghostty",
      executableRef: "/Users/me/.local/bin/claude",
      profileState: "verified_absent",
      overrideNames: [],
      provenanceObservedAt: "2026-10-21T18:00:00.000Z",
    };
    let phase: "live" | "closed" = "live";
    const observed: DiscoveredProviderSession = {
      id: sessionID,
      provider: "claude_code",
      title: "Reopen this cycle",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: sessionID,
        host: "Ghostty",
        resume,
      },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 4_444,
        processStartToken: "resume-reopen-process",
        tty: "ttys444",
        cwd: directory,
      } },
    };
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => phase === "live" ? [structuredClone(observed)] : [],
      resumeLiveness: async () => phase === "live"
        ? { state: "live" as const, session: structuredClone(observed) }
        : { state: "stopped" as const },
      resumeTarget: (_record: unknown, attemptId: string, nonce: string) => ({
        state: "eligible" as const,
        target: {
          attemptId,
          provider: "claude_code" as const,
          sessionId: sessionID,
          cwd: directory,
          executable: resume.executableRef,
          profileState: resume.profileState,
          nonce,
        },
      }),
      reconcileResume: async () => ({
        state: "matched" as const,
        sessionId: sessionID,
        terminal: {
          applicationPID: 44_445,
          processStartToken: "resume-reopen-ghostty",
          terminalId: "resume-reopen-terminal",
          title: observed.title,
          cwd: directory,
          viewMode: "conversation" as const,
        },
      }),
    } as ProviderAdapter & Record<string, unknown>;
    const helper = new FakeNativeHelper();
    const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath, now });
    repository.setControls(new NativeSessionControls(helper));
    try {
      await repository.refresh();
      phase = "closed";
      await repository.refresh();
      const first = await repository.resumeSession(sessionID);
      expect(first).toMatchObject({ state: "matched", sessionId: sessionID });

      // The terminal closes before the next ambient discovery. A fresh
      // stopped liveness result is the explicit proof that permits reuse of
      // the matched cycle.
      phase = "closed";
      const second = await repository.resumeSession(sessionID);
      expect(second).toMatchObject({ state: "matched", sessionId: sessionID });
      expect(helper.ghosttyResumeRequests).toHaveLength(2);
      expect(helper.ghosttyTerminalFocusRequests).toHaveLength(2);
      expect(helper.ghosttyResumeRequests[0]?.attemptId).not.toBe(helper.ghosttyResumeRequests[1]?.attemptId);
      expect(helper.ghosttyResumeRequests[0]?.nonce).not.toBe(helper.ghosttyResumeRequests[1]?.nonce);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets another live navigation supersede cold final focus and preserve the cold row attention", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-resume-live-supersedes-"));
    const historyPath = path.join(directory, "retained-history.json");
    const attentionPath = path.join(directory, "completion-attention.json");
    const transcriptPath = path.join(directory, "claude-resume-live-supersedes.jsonl");
    const sessionID = "55555555-5555-4555-8555-555555555555";
    const otherSessionID = "55666666-6666-4666-8666-666666666666";
    const oldCompletion = "2026-10-21T18:00:00.000Z";
    const newCompletion = "2026-10-21T18:21:00.000Z";
    const now = () => new Date("2026-10-21T18:22:00.000Z");
    const resume: RetainedHistoryResumeCapability = {
      version: 1,
      provider: "claude_code",
      host: "Ghostty",
      executableRef: "/Users/me/.local/bin/claude",
      profileState: "verified_absent",
      overrideNames: [],
      provenanceObservedAt: oldCompletion,
    };
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      sessionId: sessionID,
      cwd: directory,
      uuid: "live-supersedes-user",
      timestamp: oldCompletion,
      message: { role: "user", content: "Keep the live route authoritative" },
    })}\n`);
    let phase: "live" | "closed" = "live";
    let completionAt = oldCompletion;
    let releaseReconciliation!: () => void;
    let reconciliationStarted!: () => void;
    const reconciliationGate = new Promise<void>((resolve) => { releaseReconciliation = resolve; });
    const reconciliationStartedSignal = new Promise<void>((resolve) => { reconciliationStarted = resolve; });
    const observed = (): DiscoveredProviderSession => ({
      id: sessionID,
      provider: "claude_code",
      title: "Keep the live route authoritative",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      turnId: `turn-live-supersedes-${completionAt}`,
      completionAt,
      updatedAt: completionAt,
      canOpenOwner: true,
      canEnterChat: true,
      chatPath: transcriptPath,
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: sessionID,
        host: "Ghostty",
        resume,
      },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 5_555,
        processStartToken: "resume-live-supersedes-process",
        tty: "ttys555",
        cwd: directory,
      } },
    });
    const otherObserved = (): DiscoveredProviderSession => ({
      ...observed(),
      id: otherSessionID,
      title: "Another live route",
      turnId: "turn-live-other",
      completionAt: oldCompletion,
      updatedAt: oldCompletion,
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: otherSessionID,
        host: "Ghostty",
        resume,
      },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 5_556,
        processStartToken: "resume-live-other-process",
        tty: "ttys556",
        cwd: directory,
      } },
    });
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => phase === "live" ? [observed(), otherObserved()] : [],
      resumeLiveness: async () => ({ state: "stopped" as const }),
      resumeTarget: (_record: unknown, attemptId: string, nonce: string) => ({
        state: "eligible" as const,
        target: {
          attemptId,
          provider: "claude_code" as const,
          sessionId: sessionID,
          cwd: directory,
          executable: resume.executableRef,
          profileState: resume.profileState,
          nonce,
        },
      }),
      reconcileResume: async () => {
        reconciliationStarted();
        await reconciliationGate;
        return {
          state: "matched" as const,
          sessionId: sessionID,
          terminal: {
            applicationPID: 55_556,
            processStartToken: "resume-live-supersedes-ghostty",
            terminalId: "resume-live-supersedes-terminal",
            title: "Cold terminal that must lose focus",
            cwd: directory,
            viewMode: "conversation" as const,
          },
        };
      },
    } as ProviderAdapter & Record<string, unknown>;
    const helper = new FakeNativeHelper();
    const repository = new SessionRepository([provider], {
      now,
      retainedHistoryPath: historyPath,
      completionAttentionPath: attentionPath,
    });
    repository.setControls(new NativeSessionControls(helper));
    try {
      await repository.refresh();
      phase = "closed";
      await repository.refresh();
      const coldResume = repository.resumeSession(sessionID);
      await reconciliationStartedSignal;

      phase = "live";
      completionAt = newCompletion;
      await repository.refresh();
      await expect(repository.focusSession(otherSessionID)).resolves.toBeUndefined();
      releaseReconciliation();
      await expect(coldResume).resolves.toMatchObject({
        state: "uncertain",
        sessionId: sessionID,
        reason: "A newer live navigation superseded cold resume focus.",
      });

      expect(helper.terminalFocusRequests).toHaveLength(1);
      expect(helper.ghosttyTerminalFocusRequests).toHaveLength(0);
      const attention = JSON.parse(readFileSync(attentionPath, "utf8")) as {
        entries: Array<[string, { identity: string; seen: boolean }]>;
      };
      expect(attention.entries.find(([key, entry]) =>
        key === `claude_code:${sessionID}` && entry.identity === `turn:turn-live-supersedes-${newCompletion}`)?.[1].seen).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retains an observed Claude terminal conversation after close and reconstruction", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-"));
    const historyPath = path.join(directory, "retained-history.json");
    const transcriptPath = path.join(directory, "claude-closed-1.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      uuid: "user-closed-1",
      timestamp: "2026-10-21T18:00:00.000Z",
      message: { role: "user", content: "Review the release" },
    })}\n`);
    try {
      const id = "claude-closed-1";
      const record: DiscoveredProviderSession = {
        id,
        provider: "claude_code",
        title: "Review the release",
        subtitle: "Ready to continue",
        project: "agent-visor",
        cwd: "/Users/me/Codes/agent-visor",
        owner: "Ghostty",
        section: "ready",
        sessionClass: "terminal",
        conversationState: "open",
        turnState: "ready",
        updatedAt: "2026-10-21T18:00:00.000Z",
        canOpenOwner: true,
        canEnterChat: true,
        chatPath: transcriptPath,
        controlTarget: {
          kind: "terminal",
          target: {
            application: "Ghostty",
            pid: 1234,
            processStartToken: "start-1234",
            tty: "ttys123",
            cwd: "/Users/me/Codes/agent-visor",
          },
        },
      };
      let available = true;
      const provider: ProviderAdapter = {
        id: "claude_code",
        discover: async () => available ? [structuredClone(record)] : [],
      };
      const first = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      expect((await first.refresh()).sessions[0]).toMatchObject({
        id,
        section: "ready",
        canOpenOwner: true,
      });
      expect(first.historyPage("release").total).toBe(0);

      // A restart before fresh provider evidence keeps the open observation
      // durable, but does not expose it as closed history yet.
      const restartedBeforeClose = new SessionRepository([provider], { retainedHistoryPath: historyPath });
      expect(restartedBeforeClose.historyPage("release").total).toBe(0);

      available = false;
      const closed = await restartedBeforeClose.refresh();
      expect(closed.sessions).not.toContainEqual(expect.objectContaining({ id }));
      expect(restartedBeforeClose.historyPage("release")).toMatchObject({
        total: 0,
        sessions: [],
      });

      const restarted = new SessionRepository([provider], { retainedHistoryPath: historyPath });
      await restarted.refresh();
      expect(restarted.historyPage("release").sessions).toEqual([]);
      await expect(restarted.chatOpened(id, "history-reader")).resolves.toBeUndefined();
      const retainedChat = await restarted.chatPage(id);
      expect(retainedChat.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user" })]));
      expect(retainedChat.capabilities.canSendText).toBe(false);
      restarted.chatClosed(id, "history-reader");
      rmSync(transcriptPath);
      expect(restarted.historyPage("release").sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes a retained row durably without mutating the provider", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-remove-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude-remove-1";
    const record: DiscoveredProviderSession = {
      id,
      provider: "claude_code",
      title: "Remove this retained row",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 1234,
        processStartToken: "start-remove-1",
        tty: "ttys123",
        cwd: "/Users/me/Codes/agent-visor",
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    let sessions: DiscoveredProviderSession[] = [record];
    let providerArchiveCalls = 0;
    let providerStopCalls = 0;
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => structuredClone(sessions),
      acknowledgeFailure: () => { providerArchiveCalls += 1; },
    };
    try {
      const first = new SessionRepository([provider], { retainedHistoryPath: historyPath });
      await first.refresh();
      sessions = [];
      await first.refresh();

      expect(first.historyPage().sessions).toEqual([]);
      await expect(first.removeHistorySession(id)).resolves.toBeUndefined();
      expect(first.historyPage().sessions).not.toContainEqual(expect.objectContaining({ id }));
      expect(providerArchiveCalls).toBe(0);
      expect(providerStopCalls).toBe(0);

      const restarted = new SessionRepository([provider], { retainedHistoryPath: historyPath });
      await restarted.refresh();
      expect(restarted.historyPage().sessions).not.toContainEqual(expect.objectContaining({ id }));
      expect(providerArchiveCalls).toBe(0);
      expect(providerStopCalls).toBe(0);

      sessions = [record];
      expect((await restarted.refresh()).sessions).toContainEqual(expect.objectContaining({
        id,
        section: "ready",
      }));
      expect(restarted.historyPage().sessions).not.toContainEqual(expect.objectContaining({ id }));

      sessions = [];
      await restarted.refresh();
      expect(restarted.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("eventually reconciles a retained row beyond the first history page", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-lifetime-page-"));
    const historyPath = path.join(directory, "retained-history.json");
    const cwd = "/Users/me/Codes/agent-visor";
    const records: DiscoveredProviderSession[] = Array.from({ length: 101 }, (_, index) => ({
      id: `claude-history-${String(index).padStart(3, "0")}`,
      provider: "claude_code",
      title: `History ${index}`,
      subtitle: "Ready to continue",
      cwd,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 2000 + index,
        processStartToken: `history-${index}`,
        tty: `ttys-history-${index}`,
        cwd,
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    }));
    const archivedID = records[100].id;
    let discovered = records;
    try {
      const provider: ProviderAdapter = {
        id: "claude_code",
        discover: async () => structuredClone(discovered),
        historyLifetime: async (sessionID) => sessionID === archivedID ? "archived" : "unknown",
      };
      const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      await repository.refresh();
      discovered = [];
      for (let refresh = 0; refresh < 8; refresh += 1) await repository.refresh();

      expect(repository.historyPage().sessions).not.toContainEqual(expect.objectContaining({ id: archivedID }));
      expect(repository.historyPage().total).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves History and publishes live data when a lifetime probe rejects", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-lifetime-outage-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude-history-probe-outage";
    const cwd = "/Users/me/Codes/agent-visor";
    const record: DiscoveredProviderSession = {
      id,
      provider: "claude_code",
      title: "Probe outage",
      subtitle: "Ready to continue",
      cwd,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 2301,
        processStartToken: "history-probe-outage",
        tty: "ttys-history-probe-outage",
        cwd,
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    let discovered: DiscoveredProviderSession[] = [record];
    try {
      const provider: ProviderAdapter = {
        id: "claude_code",
        discover: async () => structuredClone(discovered),
        historyLifetime: async () => { throw new Error("provider history unavailable"); },
      };
      const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      await repository.refresh();
      discovered = [];
      const snapshot = await repository.refresh();

      expect(snapshot.sessions).toEqual([]);
      expect(repository.historyPage()).toMatchObject({ total: 0, sessions: [] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes a retained row only when the provider reports deleted", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-deleted-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude-history-provider-deleted";
    const cwd = "/Users/me/Codes/agent-visor";
    const record: DiscoveredProviderSession = {
      id,
      provider: "claude_code",
      title: "Provider deleted",
      subtitle: "Ready to continue",
      cwd,
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 2302,
        processStartToken: "history-provider-deleted",
        tty: "ttys-history-provider-deleted",
        cwd,
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    let discovered: DiscoveredProviderSession[] = [record];
    try {
      const provider: ProviderAdapter = {
        id: "claude_code",
        discover: async () => structuredClone(discovered),
        historyLifetime: async () => "deleted",
      };
      const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      await repository.refresh();
      discovered = [];
      await repository.refresh();

      expect(repository.historyPage().sessions).not.toContainEqual(expect.objectContaining({ id }));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects focus for a removed retained identity even if a provider resolver still returns it", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-focus-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude-removed-focus-1";
    const record: DiscoveredProviderSession = {
      ...readyLive,
      id,
      provider: "claude_code",
      owner: "Ghostty",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 1234,
        processStartToken: "removed-focus-1",
        tty: "ttys123",
        cwd: "/Users/me/Codes/agent-visor",
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    let present = true;
    const focus = vi.fn(async () => undefined);
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => present ? [structuredClone(record)] : [],
      resolve: async () => structuredClone(record),
    };
    const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });
    repository.setControls({ focus } as never);
    try {
      await repository.refresh();
      present = false;
      await repository.refresh();
      await expect(repository.removeHistorySession(id)).resolves.toBeUndefined();

      expect(await repository.focusSession(id)).toBe("This session was removed from Agent Visor History.");
      expect(focus).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an observed conversation searchable when the first restart inventory is unavailable", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-session-history-outage-"));
    const historyPath = path.join(directory, "retained-history.json");
    const record: DiscoveredProviderSession = {
      id: "claude-outage-1",
      provider: "claude_code",
      subtitle: "Ready to continue",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      turnId: "legacy-turn",
      completionAt: "2026-10-21T18:00:00.000Z",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 1235,
          processStartToken: "start-1235",
          tty: "ttys124",
          cwd: "/Users/me/Codes/agent-visor",
        },
      },
    };
    try {
      const active = new SessionRepository([{
        id: "claude_code",
        discover: async () => [structuredClone(record)],
      }], { retainedHistoryPath: historyPath });
      await active.refresh();

      const unavailable = new SessionRepository([{
        id: "claude_code",
        discover: async () => { throw new Error("Claude inventory unavailable"); },
      }], { retainedHistoryPath: historyPath });
      await unavailable.refresh();

      expect(unavailable.historyPage("outage")).toMatchObject({ total: 0, sessions: [] });
      expect(unavailable.current().sessions).not.toContainEqual(expect.objectContaining({ id: record.id }));
      // A retained-only row is projected as unavailable in the mixed
      // Sessions view. Retry must accept that exact retained identity even
      // though it is not present in the live snapshot.
      await expect(unavailable.retryDetection(record.id)).resolves.toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retains an observed Codex CLI identity with its config home after the terminal closes", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-codex-history-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "codex:fixture-home:44444444-4444-4444-8444-444444444444";
    const observed = Object.assign({
      id,
      provider: "codex" as const,
      title: undefined,
      subtitle: "Codex CLI session",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "history" as const,
      conversationState: "open" as const,
      turnState: "ready" as const,
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: true,
      sessionClass: "terminal" as const,
      chatPath: "/Users/me/.codex/sessions/44444444-4444-4444-8444-444444444444.jsonl",
    }, {
      historyIdentity: {
        verified: true,
        canonicalId: id,
        configHome: "/Users/me/.codex",
      },
    }) as DiscoveredProviderSession;
    let sessions: DiscoveredProviderSession[] = [observed];
    try {
      const provider: ProviderAdapter = {
        id: "codex",
        discover: async () => structuredClone(sessions),
      };
      const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      await repository.refresh();
      sessions = [];
      await repository.refresh();

      expect(repository.current().sessions).toEqual([]);
      expect(repository.historyPage("4444")).toMatchObject({ total: 0, sessions: [] });
      const persisted = JSON.parse(readFileSync(historyPath, "utf8")) as {
        records: Array<{ provider: string; configHome?: string; owner: string }>;
      };
      expect(persisted.records).toEqual([
        expect.objectContaining({ provider: "codex", configHome: "/Users/me/.codex", owner: "Codex CLI" }),
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an ambient lifecycle update while another opened chat is resolving", async () => {
    const observedAt = "2026-10-30T20:00:00.000Z";
    const ambient: DiscoveredProviderSession = {
      ...readyLive, id: "codex-ambient-during-exact", provider: "codex", owner: "Codex",
      codexLifecycle: { phase: "ready", observedAt, turnId: "ambient-1" },
    };
    const opened: DiscoveredProviderSession = { ...ambient, id: "codex-unrelated-opened" };
    let resolves = 0;
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let emit!: (session: DiscoveredProviderSession) => void;
    const repository = new SessionRepository([{
      id: "codex",
      discover: async () => [structuredClone(ambient), structuredClone(opened)],
      resolve: async id => {
        if (id !== opened.id) return undefined;
        if (++resolves === 2) { enter(); await gate; }
        return structuredClone(opened);
      },
      subscribeLifecycle: listener => { emit = listener; return () => undefined; },
    }], { now: () => new Date("2026-10-30T20:00:02.000Z") });
    await repository.refresh();
    await repository.chatOpened(opened.id, "unrelated-exact-lease");
    const refresh = repository.refresh();
    await entered;
    const phases: string[] = [];
    const unsubscribe = repository.subscribe(snapshot => {
      phases.push(snapshot.sessions.find(session => session.id === ambient.id)?.section ?? "missing");
    });
    emit({ ...ambient, section: "working", turnState: "working",
      updatedAt: "2026-10-30T20:00:01.000Z",
      codexLifecycle: { phase: "working", observedAt: "2026-10-30T20:00:01.000Z", turnId: "ambient-2" },
    });
    release();
    await refresh;
    unsubscribe();
    await repository.close();
    expect(phases[0]).toBe("working");
    expect(phases.every(phase => phase === "working")).toBe(true);
  });

  it.each([
    ["cmux", "cmux", "Automatic resume for cmux isn’t supported yet. Resume this session manually in cmux."],
    ["Herdr", "Herdr", "Automatic resume for Herdr isn’t supported yet. Resume this session manually in Herdr."],
    ["iTerm2", "iTerm2", "Automatic resume for iTerm2 isn’t supported yet. Resume this session manually in iTerm2."],
    ["Terminal.app", "Terminal", "Automatic resume for Terminal isn’t supported yet. Resume this session manually in Terminal."],
  ] as const)("retains a Claude conversation observed in %s even when its class is not terminal", async (_label, host, reason) => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-host-history-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = `claude-host-${host}`;
    const target = host === "cmux"
      ? { kind: "cmux_surface" as const, target: {} }
      : host === "Herdr"
        ? { kind: "herdr_surface" as const, target: {} }
        : { kind: "terminal" as const, target: {
          application: host,
          pid: 1234,
          processStartToken: "start-1234",
          tty: "ttys123",
          cwd: "/Users/me/Codes/agent-visor",
        } };
    const observed = Object.assign({
      id,
      provider: "claude_code" as const,
      cwd: "/Users/me/Codes/agent-visor",
      owner: host,
      section: "ready" as const,
      sessionClass: "interactive" as const,
      conversationState: "open" as const,
      turnState: "ready" as const,
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: target,
    }, {
      historyIdentity: { verified: true, host },
    }) as DiscoveredProviderSession;
    let sessions: DiscoveredProviderSession[] = [observed];
    try {
      const provider: ProviderAdapter = {
        id: "claude_code",
        discover: async () => structuredClone(sessions),
      };
      const repository = new SessionRepository([provider], { retainedHistoryPath: historyPath });

      await repository.refresh();
      expect(repository.current().sessions).toHaveLength(1);
      sessions = [];
      await repository.refresh();

      expect(repository.current().sessions).toEqual([]);
      expect(repository.historyPage(host).sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("deduplicates retained and current rows only when a provider supplies the same canonical identity", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-alias-"));
    const historyPath = path.join(directory, "retained-history.json");
    const canonicalId = "codex:fixture-home:55555555-5555-4555-8555-555555555555";
    const makeSession = (id: string, title: string): DiscoveredProviderSession => Object.assign({
      id,
      provider: "codex" as const,
      title,
      subtitle: "Codex CLI session",
      project: "agent-visor",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "ready" as const,
      sessionClass: "terminal" as const,
      conversationState: "open" as const,
      turnState: "ready" as const,
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: false,
    }, {
      historyIdentity: {
        verified: true,
        canonicalId,
        aliases: [id],
        configHome: "/Users/me/.codex",
      },
    }) as DiscoveredProviderSession;
    let sessions = [
      makeSession(canonicalId, "Same name"),
      makeSession("codex-cli-alias-555", "Renamed copy"),
      Object.assign(makeSession("codex-other-555", "Same name"), {
        historyIdentity: {
          verified: true,
          canonicalId: "codex:fixture-home:66666666-6666-4666-8666-666666666666",
          configHome: "/Users/me/.codex",
        },
      }),
    ];
    try {
      const repository = new SessionRepository([{
        id: "codex",
        discover: async () => structuredClone(sessions),
      }], { retainedHistoryPath: historyPath });
      expect((await repository.refresh()).sessions.map(({ id }) => id)).toEqual([
        "codex-other-555",
        canonicalId,
      ]);

      sessions = [];
      await repository.refresh();
      expect(repository.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("deduplicates verified cross-source aliases even when canonical IDs differ", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-cross-alias-"));
    const historyPath = path.join(directory, "retained-history.json");
    const firstID = "codex:fixture-home:source-a";
    const secondID = "codex:fixture-home:source-b";
    const makeSession = (id: string, canonicalId: string, aliases: string[] = []): DiscoveredProviderSession => Object.assign({
      id,
      provider: "codex" as const,
      title: "Shared conversation",
      subtitle: "Codex CLI session",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "ready" as const,
      sessionClass: "terminal" as const,
      conversationState: "open" as const,
      turnState: "ready" as const,
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: false,
    }, {
      historyIdentity: { verified: true, canonicalId, aliases, configHome: "/Users/me/.codex" },
    }) as DiscoveredProviderSession;
    try {
      const repository = new SessionRepository([{
        id: "codex",
        discover: async () => [
          makeSession(firstID, firstID),
          makeSession(secondID, secondID, [firstID]),
          makeSession("codex:fixture-home:other", "codex:fixture-home:other"),
        ],
      }], { retainedHistoryPath: historyPath });
      expect((await repository.refresh()).sessions.map(({ id }) => id)).toEqual([
        "codex:fixture-home:other",
        firstID,
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps one current/history row when a verified public ID changes during an unavailable inventory", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-public-id-"));
    const historyPath = path.join(directory, "retained-history.json");
    const transcriptPath = path.join(directory, "conversation.jsonl");
    writeFileSync(transcriptPath, `${JSON.stringify({
      type: "user",
      uuid: "history-alias-user",
      timestamp: "2026-10-21T18:00:00.000Z",
      message: { role: "user", content: "Read this retained conversation" },
    })}\n`);
    const firstID = "codex:fixture-home:public-a";
    const secondID = "codex:fixture-home:public-b";
    const canonicalId = "codex:fixture-home:canonical";
    const makeSession = (id: string): DiscoveredProviderSession => ({
      id,
      provider: "codex",
      title: "Alias conversation",
      subtitle: "Codex CLI session",
      project: "agent-visor",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: true,
      chatPath: transcriptPath,
      historyIdentity: {
        verified: true,
        canonicalId,
        aliases: [id],
        configHome: "/Users/me/.codex",
      },
    });
    let current = makeSession(firstID);
    let authority: "authoritative" | "unavailable" = "authoritative";
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(current)],
      discoveryAuthority: () => authority,
    };
    const repository = new SessionRepository([provider], {
      retainedHistoryPath: historyPath,
      chatPageReader: async () => ({
        type: "chat_page" as const,
        sessionId: firstID,
        items: [{ id: "history-alias-user", kind: "user" as const, text: "Read this retained conversation", images: [] }],
        hasMoreBefore: false,
        capabilities: {
          canSendText: false, canSendImages: false, canCancel: false,
          canApprove: false, canAnswer: false,
        },
        pendingAction: null,
      }),
    });
    try {
      await repository.refresh();
      await repository.chatOpened(firstID, "history-alias-reader");

      current = makeSession(secondID);
      authority = "unavailable";
      const snapshot = await repository.refresh();

      expect(snapshot.sessions.map(({ id }) => id)).toEqual([secondID]);
      expect(repository.historyPage().sessions).toEqual([]);
      expect((await repository.chatPage(firstID)).items).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "user", text: "Read this retained conversation" })]),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an open retained record visibly historical when no provider confirms it", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-subtitle-red-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude:historical-subtitle";
    writeFileSync(historyPath, JSON.stringify({
      schemaVersion: 1,
      records: [{
        schemaVersion: 1,
        provider: "claude_code",
        id,
        canonicalId: id,
        title: "Historical provider record",
        subtitle: "Provider subtitle",
        project: "agent-visor",
        owner: "Claude",
        cwd: "/Users/me/Codes/agent-visor",
        updatedAt: "2026-10-21T18:00:00.000Z",
        observedAt: "2026-10-21T18:00:00.000Z",
      }],
    }));
    let observed: DiscoveredProviderSession | undefined;
    const repository = new SessionRepository([], {
      retainedHistoryPath: historyPath,
      chatPageReader: async (session) => {
        observed = structuredClone(session);
        return {
          type: "chat_page",
          sessionId: session.id,
          items: [],
          hasMoreBefore: false,
          capabilities: {
            canSendText: false,
            canSendImages: false,
            canCancel: false,
            canApprove: false,
            canAnswer: false,
          },
          pendingAction: null,
        };
      },
    });
    try {
      await repository.chatPage(id);
      expect(observed).toMatchObject({
        id,
        section: "history",
        lifecycleStatus: "historical",
        subtitle: "Historical provider record",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("restores a previously verified eligible row as unavailable after restart without reviving liveness", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-restart-provenance-"));
    const historyPath = path.join(directory, "retained-history.json");
    const attentionPath = path.join(directory, "completion-attention.json");
    const id = "claude:restart-provenance";
    const completedAt = "2026-10-01T18:00:00.000Z";
    let outage = false;
    const observed: DiscoveredProviderSession = {
      id,
      provider: "claude_code",
      title: "Restart provenance",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      sourceProfile: "claude-copilot",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      turnId: "restart-turn",
      completionAt: completedAt,
      completionUnseen: true,
      updatedAt: completedAt,
      canOpenOwner: true,
      canEnterChat: true,
      presence: { state: "open", evidence: "frontend", observedAt: completedAt },
      historyIdentity: { verified: true, current: true, canonicalId: id, host: "Ghostty" },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 9401, processStartToken: "restart-provenance",
        tty: "ttys9401", cwd: directory,
      } },
    };
    const provider: ProviderAdapter & { discoveryAuthority(): "authoritative" | "unavailable" } = {
      id: "claude_code",
      discoveryAuthority: () => outage ? "unavailable" : "authoritative",
      discover: async () => {
        if (outage) return [{
          ...structuredClone(observed),
          ambientEligible: false,
          completionUnseen: false,
          presence: { state: "unknown" as const, evidence: "unavailable" as const, observedAt: completedAt },
        }];
        return [structuredClone(observed)];
      },
    };
    const options = { retainedHistoryPath: historyPath, completionAttentionPath: attentionPath,
      now: () => new Date("2026-10-21T18:03:00.000Z") };
    const first = new SessionRepository([provider], options);
    try {
      const initial = await first.refresh();
      expect(initial.sessions[0]).toMatchObject({ id, completionUnseen: true });

      outage = true;
      const restarted = new SessionRepository([provider], options);
      const recovered = await restarted.refresh();
      expect(recovered.sessions).toContainEqual(expect.objectContaining({
        id,
        sourceProfile: "claude-copilot",
        ambientEligible: true,
        completionUnseen: true,
        presence: expect.objectContaining({ state: "unknown", evidence: "unavailable" }),
        lifecycleStatus: "unavailable",
        canOpenOwner: false,
      }));
      const row = recovered.sessions.find((session) => session.id === id)!;
      expect(row.sessionState?.conversation).toBe("unknown");
      expect(row.sessionState?.turn).toBe("unknown");
      expect(row.owner).toBe("Ghostty");
      expect(row.sourceProfile).toBe("claude-copilot");
      expect(row.controlTarget).toBeUndefined();
      expect(restarted.historyPage("Restart provenance")).toMatchObject({ total: 0, sessions: [] });
      await expect(restarted.retryDetection(id)).resolves.toBeUndefined();

      outage = false;
      const recoveredLive = await restarted.refresh();
      expect(recoveredLive.sessions.find((session) => session.id === id)).toMatchObject({
        id,
        presence: { state: "open" },
        sourceProfile: "claude-copilot",
        completionUnseen: true,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retains exact Paseo identity, profile, and native alias through an outage after restart", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-paseo-restart-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "paseo:server-7:agent-42";
    const nativeAlias = "11111111-1111-4111-8111-111111111111";
    const duplicate: DiscoveredProviderSession = {
      id: nativeAlias,
      provider: "claude_code",
      title: "Paseo restart profile",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      sourceProfile: "claude-copilot",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: true,
      messageTransport: "terminal",
      ambientEligible: true,
      presence: { state: "open", evidence: "frontend", observedAt: "2026-10-21T18:00:00.000Z" },
      historyIdentity: { verified: true, current: true, canonicalId: nativeAlias, host: "Ghostty" },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 9402,
        processStartToken: processInstanceToken(9402, "2026-10-21T18:00:00.000Z"),
        tty: "ttys9402", cwd: directory,
      } },
    };
    let outage = false;
    const observed: DiscoveredProviderSession = {
      id,
      provider: "paseo",
      title: "Paseo restart profile",
      project: "agent-visor",
      cwd: directory,
      owner: "Paseo",
      sourceProfile: "claude-copilot",
      section: "ready",
      sessionClass: "interactive",
      conversationState: "open",
      turnState: "ready",
      completionAt: "2026-10-21T18:00:00.000Z",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      ambientEligible: true,
      presence: { state: "open", evidence: "runtime", observedAt: "2026-10-21T18:00:00.000Z" },
      nativeSessionAlias: { provider: "claude_code", id: nativeAlias },
      controlTarget: { kind: "url", url: "paseo://h/server-7/agent/agent-42" },
    };
    const provider: ProviderAdapter & { discoveryAuthority(): "authoritative" | "unavailable" } = {
      id: "paseo",
      discoveryAuthority: () => outage ? "unavailable" : "authoritative",
      discover: async () => {
        if (outage) throw new Error("fixture Paseo outage");
        return [structuredClone(observed)];
      },
      resolveForFocus: async () => outage ? undefined : structuredClone(observed),
    };
    const duplicateProvider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => [structuredClone(duplicate)],
    };
    const options = { retainedHistoryPath: historyPath,
      now: () => new Date("2026-10-21T18:03:00.000Z") };
    const first = new SessionRepository([provider, duplicateProvider], options);
    try {
      await first.refresh();
      outage = true;
      // Same-process outages retain Paseo's last route, but its presence is
      // explicitly unknown. A fresh exact Claude route still wins ownership;
      // stale Paseo route capability must not make it authoritative.
      const sameProcess = await first.refresh();
      expect(sameProcess.sessions).toContainEqual(expect.objectContaining({
        id: nativeAlias,
        owner: "Ghostty",
        presence: expect.objectContaining({ state: "open", evidence: "frontend" }),
        canOpenOwner: true,
      }));
      expect(sameProcess.sessions).not.toContainEqual(expect.objectContaining({ id }));

      const openURL = vi.fn(async () => undefined);
      const restarted = new SessionRepository([provider, duplicateProvider], options);
      restarted.setControls(new NativeSessionControls(new FakeNativeHelper(), undefined, undefined, openURL));
      const recovered = await restarted.refresh();
      // The restored Paseo row is unavailable and cannot retain ownership of
      // a separately verified live Claude terminal with the same alias.
      expect(recovered.sessions).toContainEqual(expect.objectContaining({
        id: nativeAlias,
        sourceProfile: "claude-copilot",
        owner: "Ghostty",
        presence: expect.objectContaining({ state: "open", evidence: "frontend" }),
        canOpenOwner: true,
      }));
      expect(recovered.sessions).not.toContainEqual(expect.objectContaining({ id }));

      outage = false;
      const live = await restarted.refresh();
      expect(live.sessions.map((session) => session.id)).toEqual([id]);
      expect(live.sessions[0]).toMatchObject({
        id,
        sourceProfile: "claude-copilot",
        owner: "Paseo",
        presence: { state: "open", evidence: "runtime" },
      });
      await expect(restarted.focusSession(id)).resolves.toBeUndefined();
      expect(openURL).toHaveBeenCalledExactlyOnceWith("paseo://h/server-7/agent/agent-42");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves an explicit reviewed completion across fresh and retained rows after cache expiry", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-completion-reviewed-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "claude:reviewed-completion";
    const completedAt = "2026-10-01T18:00:00.000Z";
    let outage = false;
    let includeCompletionState = true;
    const observed: DiscoveredProviderSession = {
      id,
      provider: "claude_code",
      title: "Reviewed completion",
      subtitle: "Ready to continue",
      project: "agent-visor",
      cwd: directory,
      owner: "Ghostty",
      sourceProfile: "claude-copilot",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      turnId: "reviewed-turn",
      completionAt: completedAt,
      completionUnseen: false,
      updatedAt: completedAt,
      canOpenOwner: true,
      canEnterChat: false,
      presence: { state: "open", evidence: "frontend", observedAt: completedAt },
      historyIdentity: { verified: true, current: true, canonicalId: id, host: "Ghostty" },
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 9403, processStartToken: "reviewed-completion",
        tty: "ttys9403", cwd: directory,
      } },
    };
    const provider: ProviderAdapter & { discoveryAuthority(): "authoritative" | "unavailable" } = {
      id: "claude_code",
      discoveryAuthority: () => outage ? "unavailable" : "authoritative",
      discover: async () => {
        if (outage) throw new Error("fixture Claude outage");
        const next = structuredClone(observed);
        if (!includeCompletionState) delete next.completionUnseen;
        return [next];
      },
    };
    const options = { retainedHistoryPath: historyPath,
      now: () => new Date("2026-10-21T18:03:00.000Z") };
    const first = new SessionRepository([provider], options);
    try {
      await first.refresh();
      includeCompletionState = false;
      const restarted = new SessionRepository([provider], options);
      const fresh = await restarted.refresh();
      expect(fresh.sessions).toContainEqual(expect.objectContaining({ id }));
      const freshRow = fresh.sessions.find((session) => session.id === id);
      expect(freshRow).toBeDefined();
      expect(freshRow).not.toHaveProperty("completionUnseen");

      outage = true;
      await restarted.refresh();
      const unavailableRow = restarted.current().sessions.find((session) => session.id === id);
      expect(unavailableRow).toBeDefined();
      expect(unavailableRow).not.toHaveProperty("completionUnseen");
      expect(restarted.historyPage("Reviewed completion")).toMatchObject({ total: 0, sessions: [] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("closes an observed Codex CLI record when only an unverified Desktop catalog copy remains", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-catalog-copy-"));
    const historyPath = path.join(directory, "retained-history.json");
    const id = "codex:native:catalog-copy";
    const observed: DiscoveredProviderSession = {
      id,
      provider: "codex",
      title: "CLI conversation",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: false,
      historyIdentity: { verified: true, canonicalId: id, configHome: "/Users/me/.codex" },
    };
    const catalog: DiscoveredProviderSession = {
      ...observed,
      owner: "Codex",
      section: "history",
      sessionClass: "interactive",
      canOpenOwner: true,
      historyIdentity: undefined,
      controlTarget: { kind: "url", url: `codex://threads/${id}` },
    };
    let sessions: DiscoveredProviderSession[] = [observed];
    try {
      const repository = new SessionRepository([{
        id: "codex",
        discover: async () => structuredClone(sessions),
      }], { retainedHistoryPath: historyPath });
      await repository.refresh();
      sessions = [catalog];
      await repository.refresh();

      expect(repository.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not advertise History Chat for an empty transcript file", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-empty-transcript-"));
    const historyPath = path.join(directory, "retained-history.json");
    const transcriptPath = path.join(directory, "empty.jsonl");
    writeFileSync(transcriptPath, "");
    const record = Object.assign({
      id: "claude-empty-transcript",
      provider: "claude_code" as const,
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Ghostty",
      section: "ready" as const,
      sessionClass: "terminal" as const,
      conversationState: "open" as const,
      turnState: "ready" as const,
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: true,
      chatPath: transcriptPath,
      controlTarget: {
        kind: "terminal" as const,
        target: { application: "Ghostty" as const, pid: 1234, tty: "ttys123", cwd: "/Users/me/Codes/agent-visor" },
      },
    }, { historyIdentity: { verified: true, host: "Ghostty" as const } }) as DiscoveredProviderSession;
    let sessions: DiscoveredProviderSession[] = [record];
    try {
      const repository = new SessionRepository([{
        id: "claude_code",
        discover: async () => structuredClone(sessions),
      }], { retainedHistoryPath: historyPath });
      await repository.refresh();
      sessions = [];
      await repository.refresh();

      expect(repository.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports retained-history persistence failure through History while live snapshots continue", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-persist-warning-"));
    const historyPath = path.join(directory, "history-directory");
    mkdirSync(historyPath);
    const observed: DiscoveredProviderSession = {
      id: "claude-persist-warning",
      provider: "claude_code",
      title: "Persistence warning",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 1234,
        tty: "ttys123",
        cwd: "/Users/me/Codes/agent-visor",
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    let sessions: DiscoveredProviderSession[] = [observed];
    try {
      const repository = new SessionRepository([{
        id: "claude_code",
        discover: async () => structuredClone(sessions),
      }], { retainedHistoryPath: historyPath });

      expect((await repository.refresh()).sessions).toContainEqual(expect.objectContaining({
        id: observed.id,
        section: "ready",
      }));
      sessions = [];
      expect((await repository.refresh()).sessions).not.toContainEqual(expect.objectContaining({ id: observed.id }));
      expect(repository.historyPage()).toMatchObject({
        total: 0,
        historyWarning: expect.stringContaining("unavailable"),
        sessions: [],
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reconciles provider absence independently without erasing another provider's retained row", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-history-provider-scope-"));
    const historyPath = path.join(directory, "retained-history.json");
    const claude: DiscoveredProviderSession = {
      id: "claude-provider-scope",
      provider: "claude_code",
      title: "Claude provider row",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Ghostty",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: false,
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 1234,
        tty: "ttys123",
        cwd: "/Users/me/Codes/agent-visor",
      } },
      historyIdentity: { verified: true, host: "Ghostty" },
    };
    const codex: DiscoveredProviderSession = {
      id: "codex:fixture-home:provider-scope",
      provider: "codex",
      title: "Codex provider row",
      cwd: "/Users/me/Codes/agent-visor",
      owner: "Codex CLI",
      section: "ready",
      sessionClass: "terminal",
      conversationState: "open",
      turnState: "ready",
      updatedAt: "2026-10-21T18:00:00.000Z",
      canOpenOwner: false,
      canEnterChat: false,
      historyIdentity: {
        verified: true,
        canonicalId: "codex:fixture-home:provider-scope",
        configHome: "/Users/me/.codex",
      },
    };
    let claudeSessions: DiscoveredProviderSession[] = [claude];
    let codexSessions: DiscoveredProviderSession[] = [codex];
    let codexOutage = false;
    try {
      const repository = new SessionRepository([
        { id: "claude_code", discover: async () => structuredClone(claudeSessions) },
        { id: "codex", discover: async () => {
          if (codexOutage) throw new Error("Codex inventory unavailable");
          return structuredClone(codexSessions);
        } },
      ], { retainedHistoryPath: historyPath });

      await repository.refresh();
      claudeSessions = [];
      await repository.refresh();
      expect(repository.historyPage().sessions).toEqual([]);

      codexOutage = true;
      await repository.refresh();
      expect(repository.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(["\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"])(
    "uses one display-title line without changing the provider title (%j)", async (separator) => {
      const provider = new FakeProvider();
      const title = ` \t${separator} hi\t there ${separator}${separator}Instruction author: local:profile-test`;
      provider.sessions = [{ ...live, title }];
      const repository = new SessionRepository([provider]);

      expect((await repository.refresh()).sessions[0]?.title).toBe("hi there");
      expect(provider.sessions[0]?.title).toBe(title);
    },
  );

  it("opens a Codex conversation without first acquiring a Visor writer", async () => {
    const id = "unowned-pill-focus";
    const record: DiscoveredProviderSession = {
      ...readyLive, id, provider: "codex", owner: "Codex",
      routeState: "available", routeOwnership: "unverified",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${id}` },
    };
    const openURL = vi.fn(async () => undefined);
    const controls = new NativeSessionControls(new FakeNativeHelper(), undefined, undefined, openURL);
    const repository = new SessionRepository([{ id: "codex", discover: async () => [record] }]);
    repository.setControls(controls);
    await repository.refresh();

    expect(await repository.focusSession(id)).toBeUndefined();
    expect(openURL).toHaveBeenCalledExactlyOnceWith(`codex://threads/${id}`);
  });

  it("revalidates a Claude background target before each focus", async () => {
    const id = "claude-session";
    const record: DiscoveredProviderSession = {
      ...readyLive,
      id,
      provider: "claude_code",
      owner: "Ghostty",
      controlTarget: {
        kind: "claude_background",
        target: {
          jobId: "8e45ed2c", cwd: "/tmp/project", executable: "/usr/local/bin/claude",
          application: "Ghostty",
        },
      },
    };
    let present = true;
    let resolutions = 0;
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => present ? [structuredClone(record)] : [],
      resolveForFocus: async (sessionId) => {
        resolutions += 1;
        return present && sessionId === id ? structuredClone(record) : undefined;
      },
    };
    const helper = new FakeNativeHelper();
    const controls = new NativeSessionControls(helper);
    const repository = new SessionRepository([provider]);
    repository.setControls(controls);
    await repository.refresh();

    expect(await repository.focusSession(id)).toBeUndefined();
    expect(helper.claudeAttachRequests).toHaveLength(1);
    present = false;
    expect(await repository.focusSession(id)).toBe("Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.");
    expect(resolutions).toBe(2);
    expect(helper.claudeAttachRequests).toHaveLength(1);
  });

  it.each((["ready", "working", "question", "permission"] as const).flatMap(phase =>
    (["claude_code", "pi"] as const).map(adapterId => ({ phase, adapterId }))))(
    "invalidates failed Ghostty navigation without changing $phase lifecycle or attention ($adapterId observer)", async ({ phase, adapterId }) => {
    const timestamp = new Date("2026-08-22T08:00:00.000Z");
    const record: DiscoveredProviderSession = {
      ...readyLive, id: "focus-transition", provider: "claude_code", owner: "Ghostty",
      presence: { state: "open", evidence: "frontend", observedAt: timestamp.toISOString() },
      section: phase === "question" || phase === "permission" ? "needs_you" : phase,
      turnState: phase === "question" || phase === "permission" ? "needs_you" : phase,
      ...(phase === "ready" ? { completionAt: timestamp.toISOString() } : {}),
      ...(phase === "question" || phase === "permission" ? { attention: {
        kind: phase, evidence: "current", observedAt: timestamp.toISOString(),
      } as const } : {}),
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 42, cwd: readyLive.cwd, tty: "ttys023",
        processStartToken: processInstanceToken(42, timestamp)!,
      } },
    };
    const provider: ProviderAdapter = { id: adapterId, discover: async () => [structuredClone(record)],
      resolve: async () => structuredClone(record),
      resolveForFocus: async () => structuredClone(record) };
    const helper = new FakeNativeHelper();
    let available = false;
    helper.focusTerminal = async () => {
      if (!available) throw new NativeHelperRequestError("The terminal surface is no longer available.", "surface_unavailable");
    };
    const source = new SessionRepository([provider], { now: () => timestamp });
    source.setControls(new NativeSessionControls(helper));
    const original = (await source.refresh()).sessions[0]!;
    const observed: boolean[] = [];
    source.subscribe(snapshot => observed.push(snapshot.sessions[0]?.canOpenOwner ?? false));
    expect(await source.focusSession(record.id)).toContain("terminal surface");
    const failed = source.current().sessions[0]!;
    expect(failed).toMatchObject({ canOpenOwner: false, presence: original.presence,
      section: original.section, sessionState: { conversation: "open", turn: original.sessionState!.turn } });
    expect(failed.attention).toEqual(original.attention);
    expect(failed.completionUnseen).toBe(original.completionUnseen);
    expect(observed).toContain(false);
    expect(menuPresentation(source.current(), [], timestamp.valueOf()).pills).toEqual([]);

    available = true;
    await source.refresh();
    expect(source.current().sessions[0]).toMatchObject({ canOpenOwner: true, section: original.section });
    expect(source.current().sessions[0]?.completionUnseen).toBe(original.completionUnseen);
    expect(menuPresentation(source.current(), [], timestamp.valueOf()).pills[0]?.phase)
      .toBe(phase === "question" || phase === "permission" ? "needs_you" : phase);
    expect(await source.focusSession(record.id)).toBeUndefined();
    if (phase === "ready") expect(source.current().sessions[0]?.completionUnseen).not.toBe(true);
  });

  it.each(["missing", "unroutable"] as const)("keeps failed exact focus withdrawn through an older refresh (%s)", async failure => {
    const record: DiscoveredProviderSession = { ...readyLive, id: "refresh-race", provider: "claude_code",
      presence: { state: "open", evidence: "frontend", observedAt: readyLive.updatedAt },
      controlTarget: { kind: "claude_background", target: {
        jobId: "5118cfe0", cwd: readyLive.cwd, executable: "/fixture/claude", application: "Ghostty",
      } } };
    let release: (() => void) | undefined;
    let block = false;
    const provider: ProviderAdapter = { id: "claude_code", discover: async () => {
      const captured = structuredClone(record);
      if (block) await new Promise<void>(resolve => { release = resolve; });
      return [captured];
    }, resolveForFocus: async () => failure === "missing" ? undefined : {
      ...record, canOpenOwner: false, controlTarget: undefined,
    } };
    const source = new SessionRepository([provider], { now: () => new Date(readyLive.updatedAt) });
    source.setControls(new NativeSessionControls(new FakeNativeHelper()));
    await source.refresh();
    block = true;
    const staleRefresh = source.refresh();
    expect(release).toBeTypeOf("function");
    expect(await source.focusSession(record.id)).toBeDefined();
    expect(source.current().sessions[0]?.canOpenOwner).toBe(false);
    release!();
    await staleRefresh;
    expect(source.current().sessions[0]?.canOpenOwner).toBe(false);
    expect(menuPresentation(source.current(), [], Date.parse(readyLive.updatedAt)).pills).toEqual([]);
    block = false;
    await source.refresh();
    expect(source.current().sessions[0]?.canOpenOwner).toBe(true);
  });

  it("retains failed navigation as open until authoritative discovery confirms closure", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "visor-focus-history-"));
    try {
      const id = "11111111-1111-4111-8111-111111111111";
      const transcriptPath = path.join(directory, `${id}.jsonl`);
      writeFileSync(transcriptPath, "{}\n");
      const record: DiscoveredProviderSession = { ...readyLive, id, provider: "claude_code",
        cwd: directory, chatPath: transcriptPath,
        presence: { state: "open", evidence: "frontend", observedAt: readyLive.updatedAt },
        historyIdentity: { verified: true, host: "Ghostty", canonicalId: id },
        controlTarget: { kind: "terminal", target: { application: "Ghostty", pid: 42,
          cwd: directory, tty: "ttys023", processStartToken: processInstanceToken(42, new Date(readyLive.updatedAt))! } },
      };
      let open = true;
      const provider: ProviderAdapter = { id: "claude_code", discover: async () => open ? [record] : [],
        resolveForFocus: async () => undefined };
      const source = new SessionRepository([provider], {
        now: () => new Date(readyLive.updatedAt), retainedHistoryPath: path.join(directory, "history.json"),
      });
      source.setControls(new NativeSessionControls(new FakeNativeHelper()));
      await source.refresh();
      expect(await source.focusSession(id)).toBeDefined();
      expect(source.current().sessions[0]?.presence?.state).toBe("open");
      expect(source.historyPage().sessions).toEqual([]);
      open = false;
      await source.refresh();
      expect(source.current().sessions).toEqual([]);
      expect(source.historyPage().sessions).toEqual([]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each(["changed", "reordered"])("guards a newer verified terminal route when an older focus fails late (%s)", async change => {
    let record: DiscoveredProviderSession = { ...readyLive, id: "late-focus", provider: "claude_code",
      presence: { state: "open", evidence: "frontend", observedAt: readyLive.updatedAt },
      controlTarget: { kind: "terminal", target: { application: "Ghostty", pid: 42,
        cwd: readyLive.cwd, tty: "ttys023", processStartToken: processInstanceToken(42, new Date(readyLive.updatedAt))! } },
    };
    const provider: ProviderAdapter = { id: "claude_code", discover: async () => [structuredClone(record)],
      resolveForFocus: async () => structuredClone(record) };
    let fail: ((error: Error) => void) | undefined;
    const helper = new FakeNativeHelper();
    helper.focusTerminal = () => new Promise<void>((_resolve, reject) => { fail = reject; });
    const source = new SessionRepository([provider]);
    source.setControls(new NativeSessionControls(helper));
    await source.refresh();
    const focus = source.focusSession(record.id);
    await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
    record = { ...record, controlTarget: { kind: "terminal", target: change === "changed"
      ? { application: "Ghostty", pid: 43, cwd: readyLive.cwd, tty: "ttys024",
        processStartToken: processInstanceToken(43, new Date(readyLive.updatedAt))! }
      : { tty: "ttys023", cwd: readyLive.cwd, processStartToken: processInstanceToken(42, new Date(readyLive.updatedAt))!,
        pid: 42, application: "Ghostty" } } };
    await source.refresh();
    fail!(new NativeHelperRequestError("Old terminal ended.", "process_terminated"));
    expect(await focus).toBeDefined();
    expect(source.current().sessions[0]?.canOpenOwner).toBe(change === "changed");
  });

  it("withdraws a freshly resolved replacement route if that native focus fails", async () => {
    const record: DiscoveredProviderSession = { ...readyLive, id: "fresh-replacement", provider: "claude_code",
      presence: { state: "open", evidence: "frontend", observedAt: readyLive.updatedAt },
      controlTarget: { kind: "terminal", target: { application: "Ghostty", pid: 42,
        cwd: readyLive.cwd, tty: "ttys023", processStartToken: processInstanceToken(42, new Date(readyLive.updatedAt))! } },
    };
    const provider: ProviderAdapter = { id: "claude_code", discover: async () => [record],
      resolveForFocus: async () => ({ ...record, controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 43, cwd: readyLive.cwd, tty: "ttys024",
        processStartToken: processInstanceToken(43, new Date(readyLive.updatedAt))!,
      } } }) };
    const helper = new FakeNativeHelper();
    helper.focusTerminal = async () => { throw new NativeHelperRequestError("Replacement surface ended.", "surface_unavailable"); };
    const source = new SessionRepository([provider]);
    source.setControls(new NativeSessionControls(helper));
    await source.refresh();
    expect(await source.focusSession(record.id)).toContain("Replacement surface ended");
    expect(source.current().sessions[0]?.canOpenOwner).toBe(false);
  });

  it("keeps a stable revision while provider data is unchanged", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);

    const first = await repository.refresh();
    const second = await repository.refresh();

    expect(first.revision).toBe(1);
    expect(second).toEqual(first);
  });

  it("increments once when normalized session content changes", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-08-23T00:00:00.000Z"),
    });
    await repository.refresh();
    provider.sessions[0] = { ...live, section: "ready", subtitle: "Ready" };

    const changed = await repository.refresh();

    expect(changed.revision).toBe(2);
    expect(changed.sessions[0]?.section).toBe("ready");
  });

  it("keeps automation searchable but outside Ready attention", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      provider: "codex",
      owner: "Codex",
      title: "Current message from an automation prompt",
      section: "ready",
      sessionClass: "automation",
    }];
    const repository = new SessionRepository([provider]);

    const snapshot = await repository.refresh();

    expect(snapshot.sessions[0]).toMatchObject({
      id: "pi-1",
      title: "Current message from an automation prompt",
      sessionClass: "automation",
      section: "ready",
      attentionTier: "history",
    });
  });

  it("keeps automation Chat capabilities read only when actions are pending", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      provider: "codex",
      owner: "Codex",
      sessionClass: "automation",
      chatPath: "/tmp/automation.jsonl",
    }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    repository.registerExternalAction("pi-1", {
      type: "approval", toolUseId: "automation-approval", toolName: "Command",
      input: { command: "echo private" }, canPersist: false,
    }, async () => undefined);
    repository.registerExternalAction("pi-1", {
      type: "question", toolUseId: "automation-question",
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => undefined);

    const page = await repository.chatPage("pi-1");

    expect(page.pendingActions).toHaveLength(2);
    expect(page.capabilities).toMatchObject({
      canSendText: false,
      canSendImages: false,
      canCancel: false,
      canApprove: false,
      canAnswer: false,
      readOnlyReason: "Automation sessions are read only.",
    });
  });

  it("preserves the last provider snapshot after a transient read failure", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);
    const first = await repository.refresh();
    provider.discover = async () => { throw new Error("mid-write read"); };

    expect(await repository.refresh()).toEqual(first);
  });

  it("keeps an exact opened Codex chat addressable after ambient discovery ages it out", async () => {
    const sessionId = "opened-old-codex";
    const session: DiscoveredProviderSession = {
      ...live,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: "history",
      conversationState: "open",
      turnState: "ready",
      routeState: "available",
      chatPath: "/tmp/opened-old-codex.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    let exactResolutions = 0;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [],
      resolve: async (id) => {
        exactResolutions += 1;
        return id === sessionId ? structuredClone(session) : undefined;
      },
    };
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => ({ ...testChatPage("old-entry"), sessionId }),
    });
    const focused: string[] = [];
    repository.setControls({
      focus: async (record) => { focused.push(record.id); },
      send: async () => undefined,
    });

    expect((await repository.refresh()).sessions).toEqual([]);
    expect((await repository.chatPage(sessionId)).capabilities).toMatchObject({
      canSendText: true,
    });
    expect((await repository.refresh()).sessions).toEqual([]);
    expect((await repository.chatPage(sessionId)).capabilities).toMatchObject({
      canSendText: true,
    });
    expect(await repository.focusSession(sessionId)).toBeUndefined();
    expect(focused).toEqual([sessionId]);
    expect(exactResolutions).toBeGreaterThanOrEqual(2);
  });

  it("keeps a cached transcript readable while exact Codex resolution is unavailable", async () => {
    const sessionId = "unresolved-codex";
    const session: DiscoveredProviderSession = {
      ...live,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: "ready",
      conversationState: "open",
      turnState: "ready",
      routeState: "available",
      chatPath: "/tmp/unresolved-codex.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
      resolve: async () => undefined,
    };
    let sends = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => ({ ...testChatPage("cached-entry"), sessionId }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
    });

    await repository.refresh();
    const page = await repository.chatPage(sessionId);
    expect(page.items).toMatchObject([{ id: "cached-entry", kind: "user" }]);
    expect(page.sessionState).toMatchObject({
      conversation: "open",
      route: "unavailable",
      unavailableReason: "provider_unavailable",
    });
    expect(page.capabilities).toMatchObject({
      canSendText: false,
      unavailableReason: "provider_unavailable",
    });
    await repository.refresh();
    expect((await repository.chatPage(sessionId)).capabilities.canSendText).toBe(false);
    expect(await repository.chatAction({
      type: "send_chat",
      id: "must-not-send",
      sessionId,
      generation: 1,
      deliveryId: "must-not-deliver",
      text: "must remain read only",
      images: [],
    })).toContain("unavailable");
    expect(sends).toBe(0);
  });

  it("preserves Codex Chat entry and control permissions when history becomes Ready", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codex-chat-entry-"));
    const transcript = path.join(directory, "rollout.jsonl");
    writeFileSync(transcript, `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message", id: "user-1", role: "user",
        content: [{ type: "input_text", text: "Existing conversation" }],
      },
    })}\n`);
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...live, provider: "codex", owner: "Codex", section: "history",
        canEnterChat: true, chatPath: transcript, messageTransport: "codex_app_server",
      }];
      const repository = new SessionRepository([provider]);
      expect((await repository.refresh()).sessions[0]).toMatchObject({
        section: "history", canEnterChat: true,
      });
      const previousCapabilities = (await repository.chatPage(live.id)).capabilities;
      const snapshot = repository.applyHook({
        sessionId: live.id, provider: "codex", cwd: live.cwd,
        event: "Stop", status: "waiting_for_input", receivedAt: live.updatedAt,
      });

      expect(snapshot.sessions[0]?.canEnterChat).toBe(true);
      const page = await repository.chatPage(live.id);
      expect(page.items).toMatchObject([{ kind: "user", text: "Existing conversation" }]);
      expect(page.capabilities).toEqual(previousCapabilities);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { provider: "codex" as const, owner: "Codex", chatPath: undefined },
    { provider: "codex" as const, owner: "Zed", chatPath: "/tmp/zed.jsonl" },
    { provider: "cursor" as const, owner: "Cursor", chatPath: "/tmp/cursor.jsonl" },
  ])("preserves provider Chat entry restrictions for $provider owned by $owner", async (record) => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...live, ...record, section: "ready", canEnterChat: false }];
    const repository = new SessionRepository([provider]);

    expect((await repository.refresh()).sessions[0]?.canEnterChat).toBe(false);
  });

  it("does not publish Codex hooks without an authoritative thread", async () => {
    const repository = new SessionRepository([]);
    const sessionId = "01a03c62-72e0-78b0-8768-7d7d13167e6c";

    const snapshot = repository.applyHook({
      sessionId,
      cwd: "/Users/me/Codes",
      provider: "codex",
      event: "Stop",
      status: "waiting_for_input",
      receivedAt: "2026-08-25T21:46:38.000Z",
      pid: 40758,
    });

    expect(snapshot.sessions).toEqual([]);
    expect(await repository.focusSession(sessionId)).toBe(
      "Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.",
    );
  });

  it("does not publish non-terminal Claude hooks without an authoritative session", () => {
    const repository = new SessionRepository([]);
    const hook = {
      sessionId: "claude-sdk",
      cwd: "/Users/me/Codes",
      provider: "claude_code" as const,
      event: "Stop",
      status: "waiting_for_input",
      receivedAt: "2026-08-26T16:35:09.008Z",
      pid: 63462,
    };

    expect(repository.applyHook(hook).sessions).toEqual([]);
    expect(repository.applyHook({
      ...hook,
      sessionId: "claude-cli",
      tty: "/dev/ttys001",
    }).sessions).toMatchObject([{
      id: "claude-cli",
      source: "Claude Code",
      owner: "Terminal",
    }]);
  });

  it("does not publish Pi hooks before provider validation", () => {
    const repository = new SessionRepository([]);

    const snapshot = repository.applyHook({
      sessionId: "pi-ephemeral",
      cwd: "/Users/me/Codes",
      provider: "pi",
      event: "Stop",
      status: "waiting_for_input",
      receivedAt: "2026-08-26T17:32:00.587Z",
      pid: 71333,
      tty: "ttys087",
    });

    expect(snapshot.sessions).toEqual([]);
  });

  it("applies hook phases without replacing provider-specific names", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    const changed = repository.applyHook({
      sessionId: "pi-1",
      cwd: live.cwd,
      provider: "pi",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      receivedAt: "2026-08-22T08:01:00.000Z",
      pid: 43,
      tty: "ttys001",
      sessionFile: "/Users/me/.pi/agent/sessions/pi-1.jsonl",
    });

    expect(provider.hook).toMatchObject({
      sessionId: "pi-1",
      pid: 43,
      tty: "ttys001",
    });
    repository.applyHook({
      sessionId: "pi-1",
      cwd: live.cwd,
      provider: "pi",
      event: "SessionEnd",
      status: "ended",
      receivedAt: "2026-08-22T08:00:30.000Z",
    });
    expect(provider.hook).toMatchObject({ pid: 43, tty: "ttys001" });
    expect(changed.sessions[0]).toMatchObject({
      title: "Migration",
      section: "needs_you",
      subtitle: "Approval required",
    });
  });

  it("updates an opened hook-only record through newer lifecycle hooks", async () => {
    const sessionId = "claude-opened-hook-only";
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => [],
    };
    const openedRecords: DiscoveredProviderSession[] = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => {
        openedRecords.push(structuredClone(session));
        return {
          type: "chat_page",
          sessionId: session.id,
          items: [],
          hasMoreBefore: false,
          capabilities: {
            canSendText: false,
            canSendImages: false,
            canCancel: false,
            canApprove: false,
            canAnswer: false,
          },
          pendingAction: null,
        };
      },
    });
    const baseHook: Pick<HookSessionEvent, "sessionId" | "cwd" | "provider" | "pid" | "tty"> = {
      sessionId,
      cwd: "/Users/me/Codes/agent-visor",
      provider: "claude_code",
      pid: 9_901,
      tty: "/dev/ttys901",
    };

    repository.applyHook({
      ...baseHook,
      event: "Stop",
      status: "idle",
      receivedAt: "2026-08-22T08:00:00.000Z",
    });
    // This stores the admitted hook-only projection in the exact opened-record
    // cache used by Chat before a provider inventory can resolve it.
    await repository.chatPage(sessionId);
    expect(openedRecords.at(-1)).toMatchObject({ lifecycleStatus: "ready", turnState: "ready" });

    repository.applyHook({
      ...baseHook,
      event: "PreToolUse",
      status: "processing",
      receivedAt: "2026-08-22T08:01:00.000Z",
    });
    await repository.chatPage(sessionId);
    expect(openedRecords.at(-1)).toMatchObject({ lifecycleStatus: "working", turnState: "working" });

    repository.applyHook({
      ...baseHook,
      event: "PermissionRequest",
      status: "waiting_for_approval",
      expectsResponse: true,
      tool: "Bash",
      toolInput: { command: "echo review" },
      toolUseId: "approval-1",
      receivedAt: "2026-08-22T08:02:00.000Z",
    });
    expect(repository.pendingAction(sessionId)).toMatchObject({
      type: "approval",
      toolUseId: "approval-1",
    });
    await repository.chatPage(sessionId);
    expect(openedRecords.at(-1)).toMatchObject({ lifecycleStatus: "needs_you", turnState: "needs_you" });

    repository.applyHook({
      ...baseHook,
      event: "SessionEnd",
      status: "ended",
      receivedAt: "2026-08-22T08:03:00.000Z",
    });
    await repository.chatPage(sessionId);
    expect(openedRecords.at(-1)).toMatchObject({
      lifecycleStatus: "closed",
      turnState: "unknown",
      canOpenOwner: false,
      canEnterChat: true,
    });
    expect(openedRecords.at(-1)?.conversationState).toBeUndefined();
    expect(openedRecords.at(-1)?.routeState).toBeUndefined();
  });

  it("returns only accepted exact Ghostty Pi restoration candidates", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const cwd = path.dirname(transcript.path);
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...live,
        cwd,
        chatPath: transcript.path,
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", tty: "ttys001", cwd },
        },
      }];
      const repository = new SessionRepository([provider]);
      await repository.refresh();

      repository.applyHook({
        sessionId: "pi-1",
        cwd,
        provider: "pi",
        event: "SessionHeartbeat",
        status: "alive",
        receivedAt: "2026-08-22T08:01:00.000Z",
        pid: 43,
        tty: "ttys001",
        sessionFile: transcript.path,
      });

      expect(repository.piRestorationUpdate()).toEqual({
        candidates: [{
          sessionId: "pi-1",
          sessionFile: transcript.path,
          cwd,
          sessionName: "Migration",
          pid: 43,
          tty: "ttys001",
        }],
        liveSessionIds: ["pi-1"],
        removeCandidateSessionIds: [],
        cleanTermination: false,
      });

      provider.sessions = [{
        ...live,
        cwd,
        owner: "iTerm2",
        chatPath: transcript.path,
        controlTarget: {
          kind: "terminal",
          target: { application: "iTerm2", tty: "ttys001", cwd },
        },
      }];
      await repository.refresh();
      expect(repository.piRestorationUpdate()).toEqual({
        candidates: [],
        liveSessionIds: ["pi-1"],
        removeCandidateSessionIds: ["pi-1"],
        cleanTermination: false,
      });

      repository.applyHook({
        sessionId: "pi-1",
        cwd,
        provider: "pi",
        event: "SessionEnd",
        status: "ended",
        receivedAt: "2026-08-22T08:02:00.000Z",
      });
      expect(repository.piRestorationUpdate()).toEqual({
        candidates: [],
        liveSessionIds: [],
        removeCandidateSessionIds: ["pi-1"],
        cleanTermination: false,
      });
    } finally {
      transcript.remove();
    }
  });

  it("removes restoration authority when the exact session file disappears", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const cwd = path.dirname(transcript.path);
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      cwd,
      chatPath: transcript.path,
      controlTarget: {
        kind: "terminal",
        target: { application: "Ghostty", tty: "ttys001", cwd },
      },
    }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    repository.applyHook(heartbeat({ cwd, sessionFile: transcript.path }));

    transcript.remove();

    expect(repository.piRestorationUpdate()).toMatchObject({
      candidates: [],
      liveSessionIds: ["pi-1"],
      removeCandidateSessionIds: ["pi-1"],
    });
  });

  it("publishes phase-neutral Pi restoration changes", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const cwd = path.dirname(transcript.path);
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...live,
        cwd,
        chatPath: transcript.path,
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", tty: "ttys001", cwd },
        },
      }];
      const repository = new SessionRepository([provider]);
      await repository.refresh();
      const updates: ReturnType<SessionRepository["piRestorationUpdate"]>[] = [];
      repository.subscribePiRestoration((update) => updates.push(update));

      repository.applyHook({
        ...heartbeat({ cwd, sessionFile: transcript.path }),
        receivedAt: "2026-08-22T08:02:00.000Z",
      });

      expect(repository.current().revision).toBe(1);
      expect(updates.at(-1)?.candidates).toMatchObject([{ sessionId: "pi-1" }]);
    } finally {
      transcript.remove();
    }
  });

  it("replaces an old Pi restoration identity on exact same-process SessionStart", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const cwd = path.dirname(transcript.path);
    const replacementFile = path.join(cwd, "replacement.jsonl");
    writeFileSync(replacementFile, "{}\n");
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...live,
        id: "pi-old",
        cwd,
        chatPath: transcript.path,
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", tty: "ttys001", cwd },
        },
      }];
      const repository = new SessionRepository([provider]);
      await repository.refresh();
      repository.applyHook({
        ...heartbeat({ sessionId: "pi-old", cwd, sessionFile: transcript.path }),
        event: "SessionStart",
      });

      repository.applyHook({
        ...heartbeat({ sessionId: "pi-new", cwd, sessionFile: replacementFile }),
        event: "SessionStart",
        receivedAt: "2026-08-22T08:02:00.000Z",
      });

      expect(repository.piRestorationUpdate()).toMatchObject({
        candidates: [],
        liveSessionIds: ["pi-new"],
        removeCandidateSessionIds: ["pi-old"],
      });
    } finally {
      transcript.remove();
    }
  });

  it("maps Pi's settled Stop event to Ready", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    const snapshot = repository.applyHook({
      ...heartbeat(),
      event: "Stop",
      status: "waiting_for_input",
    });

    expect(snapshot.sessions[0]).toMatchObject({
      section: "ready",
      subtitle: "Ready to continue",
    });
  });

  it("expires stale Pi Ready hook evidence through provider rediscovery", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      owner: "Pi",
      section: "history",
      subtitle: "From Pi history",
      canOpenOwner: false,
    }];
    let now = new Date("2026-08-22T08:01:00.000Z");
    const repository = new SessionRepository([provider], { now: () => now });
    await repository.refresh();
    const ready = repository.applyHook({
      ...heartbeat(),
      event: "Stop",
      status: "waiting_for_input",
      receivedAt: now.toISOString(),
    });
    expect(ready.sessions[0]).toMatchObject({
      section: "ready",
      subtitle: "Ready to continue",
    });

    now = new Date("2026-08-22T08:31:01.000Z");
    const expired = await repository.refresh();

    expect(expired.sessions[0]).toMatchObject({
      section: "history",
      subtitle: "From Pi history",
      canOpenOwner: false,
    });
  });

  it("expires stale Pi Ready while preserving live owner navigation", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      section: "history",
      subtitle: "Pi session",
    }];
    let now = new Date("2026-08-22T08:01:00.000Z");
    const repository = new SessionRepository([provider], { now: () => now });
    await repository.refresh();
    repository.applyHook({
      ...heartbeat(),
      event: "Stop",
      status: "waiting_for_input",
      receivedAt: now.toISOString(),
    });

    now = new Date("2026-08-22T08:31:01.000Z");
    const expired = await repository.refresh();

    expect(expired.sessions[0]).toMatchObject({
      section: "history",
      subtitle: "Pi session",
      owner: "Ghostty",
      canOpenOwner: true,
    });
  });

  it("keeps repeated idle heartbeats phase-neutral for an already Ready Pi session", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...live, section: "ready", updatedAt: "2026-08-22T08:00:00.000Z" }];
    const repository = new SessionRepository([provider]);
    const before = await repository.refresh();

    const after = repository.applyHook(heartbeat({
      receivedAt: "2026-08-22T09:00:00.000Z",
      isIdle: true,
    }));

    expect(provider.hook?.event).toBe("SessionHeartbeat");
    expect(after).toEqual(before);
  });

  it("keeps busy Pi heartbeats phase-neutral", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);
    const before = await repository.refresh();

    const after = repository.applyHook(heartbeat({
      receivedAt: "2026-08-22T09:00:00.000Z",
      isIdle: false,
    }));

    expect(after).toEqual(before);
  });

  it("keeps Claude idle-prompt notifications phase-neutral for a Ready session", () => {
    const repository = new SessionRepository([]);
    const hook = {
      sessionId: "claude-cli",
      cwd: "/Users/me/Codes",
      provider: "claude_code" as const,
      pid: 63462,
      tty: "/dev/ttys001",
    };
    const ready = repository.applyHook({
      ...hook, event: "Stop", status: "waiting_for_input", receivedAt: "2026-09-11T20:00:00.000Z",
    });
    expect(ready.sessions[0]).toMatchObject({
      section: "ready",
      subtitle: "Ready to continue",
      updatedAt: "2026-09-11T20:00:00.000Z",
    });

    // Claude Code repeats this notification about every minute while it
    // waits for the user. It must not read as an approval request.
    const after = repository.applyHook({
      ...hook, event: "Notification", status: "waiting_for_input", receivedAt: "2026-09-11T20:01:00.000Z",
    });
    expect(after).toEqual(ready);
  });

  it("keeps Claude notifications phase-neutral while the agent is working", () => {
    const repository = new SessionRepository([]);
    const hook = {
      sessionId: "claude-cli",
      cwd: "/Users/me/Codes",
      provider: "claude_code" as const,
      pid: 63462,
      tty: "/dev/ttys001",
    };
    const working = repository.applyHook({
      ...hook, event: "PreToolUse", status: "processing", receivedAt: "2026-09-11T20:00:00.000Z",
    });
    expect(working.sessions[0]).toMatchObject({ section: "working" });

    const after = repository.applyHook({
      ...hook, event: "Notification", status: "notification", receivedAt: "2026-09-11T20:00:30.000Z",
    });
    expect(after).toEqual(working);
  });

  it("ignores a Claude StopFailure from background work after the turn ended", () => {
    const repository = new SessionRepository([]);
    const hook = {
      sessionId: "claude-cli",
      cwd: "/Users/me/Codes",
      provider: "claude_code" as const,
      pid: 63462,
      tty: "/dev/ttys001",
    };
    const ready = repository.applyHook({
      ...hook, event: "Stop", status: "waiting_for_input", receivedAt: "2026-11-18T16:46:30.000Z",
    });
    expect(ready.sessions[0]).toMatchObject({ section: "ready" });

    // An idle compaction failed when the Mac woke from sleep.
    const after = repository.applyHook({
      ...hook, event: "StopFailure", status: "waiting_for_input", receivedAt: "2026-11-18T17:50:43.790Z",
    });
    expect(after).toEqual(ready);
  });

  it("shows a Claude turn that stopped on an API error without calling it an approval", () => {
    const repository = new SessionRepository([]);
    const hook = {
      sessionId: "claude-cli",
      cwd: "/Users/me/Codes",
      provider: "claude_code" as const,
      pid: 63462,
      tty: "/dev/ttys001",
    };
    repository.applyHook({
      ...hook, event: "UserPromptSubmit", status: "processing", receivedAt: "2026-11-18T17:50:00.000Z",
    });
    const failed = repository.applyHook({
      ...hook, event: "StopFailure", status: "waiting_for_input", receivedAt: "2026-11-18T17:50:43.790Z",
    });
    expect(failed.sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      subtitle: "Stopped with an error",
    });
  });

  it("uses the transcript to place a Claude StopFailure that arrives after a daemon restart", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-claude-stop-failure-"));
    const transcript = path.join(directory, "claude.jsonl");
    writeFileSync(transcript, "{}\n");
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...readyLive, id: "claude-1", provider: "claude_code", owner: "Cursor", chatPath: transcript,
      }];
      const repository = new SessionRepository([provider]);
      const now = Date.now();
      utimesSync(transcript, new Date(now - 64 * 60_000), new Date(now - 64 * 60_000));
      const ready = await repository.refresh();
      const failure = {
        sessionId: "claude-1", cwd: readyLive.cwd, provider: "claude_code" as const,
        event: "StopFailure", status: "waiting_for_input", receivedAt: new Date(now).toISOString(),
      };

      // The transcript is untouched since the turn ended: background work failed.
      expect(repository.applyHook(failure)).toEqual(ready);

      // A failed turn writes its API error into the transcript just before the hook.
      utimesSync(transcript, new Date(now - 300), new Date(now - 300));
      expect(repository.applyHook({ ...failure, receivedAt: new Date(now + 1).toISOString() })
        .sessions.find((session) => session.id === "claude-1")).toMatchObject({
        section: "needs_you",
        subtitle: "Stopped with an error",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("presents a lone Claude idle-prompt notification as Ready, not as an approval", () => {
    const repository = new SessionRepository([]);
    const snapshot = repository.applyHook({
      sessionId: "claude-cli",
      cwd: "/Users/me/Codes",
      provider: "claude_code",
      event: "Notification",
      status: "waiting_for_input",
      receivedAt: "2026-09-11T20:01:00.000Z",
      pid: 63462,
      tty: "/dev/ttys001",
    });
    // This branch drops Claude notifications before they can create a row;
    // main records a lone idle prompt as Ready. Either way it is never an
    // approval request.
    expect(snapshot.sessions.find((session) => session.section === "needs_you")).toBeUndefined();
    for (const session of snapshot.sessions) {
      expect(session).toMatchObject({ section: "ready", subtitle: "Ready to continue" });
    }
  });

  it("clears old stuck Pi work without announcing late attention", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    try {
      const provider = new FakeProvider();
      const repository = new SessionRepository([provider]);
      await repository.refresh();

      const changed = repository.applyHook(heartbeat({
        receivedAt: "2026-08-22T08:20:00.000Z",
        isIdle: true,
        sessionFile: transcript.path,
      }));

      expect(changed.sessions[0]).toMatchObject({
        section: "history",
        updatedAt: "2026-08-22T08:00:00.000Z",
      });
    } finally {
      transcript.remove();
    }
  });

  it("repairs a fresh dropped Pi completion once", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:50.000Z");
    try {
      const provider = new FakeProvider();
      const repository = new SessionRepository([provider]);
      await repository.refresh();
      const first = repository.applyHook(heartbeat({
        receivedAt: "2026-08-22T08:01:00.000Z",
        isIdle: true,
        sessionFile: transcript.path,
      }));
      const repeated = repository.applyHook(heartbeat({
        receivedAt: "2026-08-22T08:01:10.000Z",
        isIdle: true,
        sessionFile: transcript.path,
      }));

      expect(first.sessions[0]).toMatchObject({
        section: "ready",
        updatedAt: "2026-08-22T08:01:00.000Z",
      });
      expect(repeated).toEqual(first);
    } finally {
      transcript.remove();
    }
  });

  it("reattaches a heartbeat-only Pi session as History", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    try {
      const provider = new FakeProvider();
      provider.requiresHook = true;
      const repository = new SessionRepository([provider]);
      repository.applyHook(heartbeat({
        receivedAt: "2026-08-22T10:00:00.000Z",
        isIdle: true,
        sessionFile: transcript.path,
      }));
      const snapshot = await repository.refresh();

      expect(snapshot.sessions[0]).toMatchObject({
        section: "history",
        updatedAt: "2026-08-22T08:00:00.000Z",
      });
    } finally {
      transcript.remove();
    }
  });

  it("ignores a same-process heartbeat after Pi ended", () => {
    const provider = new FakeProvider();
    provider.sessions = [];
    const repository = new SessionRepository([provider]);
    const ended = repository.applyHook({
      ...heartbeat(),
      event: "SessionEnd",
      status: "ended",
    });

    const repeated = repository.applyHook(heartbeat({
      receivedAt: "2026-08-22T08:02:00.000Z",
      isIdle: true,
    }));

    expect(provider.hook?.event).toBe("SessionEnd");
    expect(repeated).toEqual(ended);
  });

  it("ignores a Pi heartbeat without a liveness PID", () => {
    const repository = new SessionRepository([]);

    const snapshot = repository.applyHook(heartbeat({ pid: undefined, tty: undefined }));

    expect(snapshot.sessions).toEqual([]);
  });

  it("creates an Auggie row from its hook-only integration", () => {
    const repository = new SessionRepository([]);

    const snapshot = repository.applyHook({
      sessionId: "auggie-1",
      cwd: live.cwd,
      provider: "auggie",
      event: "SessionStart",
      status: "working",
      receivedAt: "2026-08-22T08:01:00.000Z",
    });

    expect(snapshot.sessions[0]).toMatchObject({
      id: "auggie-1",
      source: "Auggie",
      section: "working",
      canEnterChat: false,
    });
  });

  it("advertises Claude owner navigation only after discovery supplies its target", async () => {
    let records: DiscoveredProviderSession[] = [];
    const repository = new SessionRepository([{ id: "claude_code", discover: async () => records }]);
    const focus = vi.fn(async () => {});
    repository.setControls({ focus });
    const hook: HookSessionEvent = {
      sessionId: "claude-starting", provider: "claude_code", cwd: live.cwd,
      event: "SessionStart", status: "idle", receivedAt: live.updatedAt,
      pid: 42, tty: "ttys001",
    };
    expect(repository.applyHook(hook).sessions[0]?.canOpenOwner).toBe(false);
    records = [{
      ...live, id: hook.sessionId, provider: "claude_code", owner: "Ghostty",
      controlTarget: { kind: "terminal", target: { application: "Ghostty", pid: 42, tty: "ttys001", cwd: live.cwd } },
    }];
    expect((await repository.refresh()).sessions[0]?.canOpenOwner).toBe(true);
    expect(await repository.focusSession(hook.sessionId)).toBeUndefined();
    expect(focus).toHaveBeenCalledOnce();
  });

  it("projects verified host targets as the public owner destination", async () => {
    const provider = new FakeProvider();
    provider.sessions = [
      {
        ...live,
        id: "terminal-target",
        owner: "Terminal",
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", pid: 42, tty: "ttys001", cwd: live.cwd },
        },
      },
      {
        ...live,
        id: "herdr-target",
        owner: "Terminal",
        controlTarget: { kind: "herdr_surface", target: {} as never },
      },
      {
        ...live,
        id: "cmux-target",
        owner: "Terminal",
        controlTarget: { kind: "cmux_surface", target: {} as never },
      },
      {
        ...live,
        id: "unknown-target",
        owner: "Terminal",
        canOpenOwner: false,
        controlTarget: undefined,
      },
      {
        ...live,
        id: "stale-target",
        owner: "Terminal",
        canOpenOwner: false,
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", pid: 43, tty: "ttys002", cwd: live.cwd },
        },
      },
      {
        ...live,
        id: "provider-target",
        owner: "Codex",
        controlTarget: { kind: "application", target: { pid: 42, bundleIdentifier: "com.openai.codex" } },
      },
      {
        ...live,
        id: "editor-target",
        owner: "Zed",
        controlTarget: { kind: "application", target: { pid: 43, bundleIdentifier: "dev.zed.Zed" } },
      },
    ];
    const repository = new SessionRepository([provider]);

    const rows = (await repository.refresh()).sessions;

    expect(rows.find(({ id }) => id === "terminal-target")?.owner).toBe("Ghostty");
    expect(rows.find(({ id }) => id === "herdr-target")?.owner).toBe("Herdr");
    expect(rows.find(({ id }) => id === "cmux-target")?.owner).toBe("cmux");
    expect(rows.find(({ id }) => id === "unknown-target")).toMatchObject({
      owner: "Terminal", canOpenOwner: false,
    });
    expect(rows.find(({ id }) => id === "stale-target")).toMatchObject({
      owner: "Terminal", canOpenOwner: false,
    });
    expect(rows.find(({ id }) => id === "provider-target")?.owner).toBe("Codex");
    expect(rows.find(({ id }) => id === "editor-target")?.owner).toBe("Zed");
  });

  it("presents and answers Claude questions through the pending hook", async () => {
    const repository = new SessionRepository([]);
    repository.applyHook({
      sessionId: "claude-1",
      cwd: live.cwd,
      provider: "claude_code",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      receivedAt: "2026-08-22T08:01:00.000Z",
      expectsResponse: true,
      tool: "AskUserQuestion",
      toolUseId: "question-1",
      toolInput: {
        questions: [{
          header: "Strategy",
          question: "Which strategy?",
          options: [{ label: "Minimal" }, { label: "Complete" }],
          multiSelect: false,
        }],
      },
    });
    let response: unknown;
    repository.registerHookResponder("claude-1", "question-1", (value) => { response = value; });

    expect((await repository.chatPage("claude-1")).pendingAction).toEqual({
      type: "question",
      toolUseId: "question-1",
      questions: [{
        id: "Which strategy?",
        question: "Which strategy?",
        choices: ["Minimal", "Complete"],
        multiple: false,
      }],
    });
    expect(await repository.chatAction({
      type: "respond_chat",
      id: "answer-1",
      sessionId: "claude-1",
      toolUseId: "question-1",
      decision: "answer",
      answers: { "Which strategy?": "Minimal" },
    })).toBeUndefined();
    expect(response).toMatchObject({
      decision: "allow",
      updated_input: { answers: { "Which strategy?": "Minimal" } },
    });
  });

  it("exposes and routes Claude permission cycling through exact mode and generation", async () => {
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    const claude: DiscoveredProviderSession = {
      ...readyLive,
      id: "claude-cycle",
      provider: "claude_code",
      chatPath: transcript.path,
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    };
    const provider: ProviderAdapter = {
      id: "claude_code",
      discover: async () => [structuredClone(claude)],
    };
    let mode = "default";
    let cycles = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => ({
        type: "chat_page",
        sessionId: session.id,
        items: [],
        hasMoreBefore: false,
        metadata: { permissionMode: mode },
        capabilities: {
          canSendText: true,
          canSendImages: true,
          canCancel: false,
          canApprove: false,
          canAnswer: false,
          canCyclePermissionMode: true,
        },
        pendingAction: null,
      }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      canCyclePermissionMode: () => true,
      cyclePermissionMode: async () => {
        cycles += 1;
        mode = "acceptEdits";
      },
    });
    try {
      await repository.refresh();
      expect((await repository.chatPage("claude-cycle")).capabilities.canCyclePermissionMode)
        .toBe(true);
      expect(await repository.chatAction({
        type: "cycle_permission_mode",
        id: "cycle-1",
        sessionId: "claude-cycle",
        generation: 1,
        expectedMode: "default",
      })).toBeUndefined();
      expect(cycles).toBe(1);
      expect(await repository.chatAction({
        type: "cycle_permission_mode",
        id: "cycle-stale",
        sessionId: "claude-cycle",
        generation: 1,
        expectedMode: "default",
      })).toContain("changed");
      expect(cycles).toBe(1);
    } finally {
      transcript.remove();
    }
  });

  it("removes an abandoned Claude approval when its responder disconnects", async () => {
    const repository = new SessionRepository([]);
    repository.applyHook({
      sessionId: "claude-abandoned",
      cwd: live.cwd,
      provider: "claude_code",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      receivedAt: "2026-08-22T08:01:00.000Z",
      expectsResponse: true,
      tool: "Bash",
      toolUseId: "tool-abandoned",
      toolInput: { command: "echo stale" },
    });
    const unregister = repository.registerHookResponder(
      "claude-abandoned",
      "tool-abandoned",
      () => undefined,
    );

    unregister();

    expect((await repository.refresh()).sessions).toEqual([]);
  });

  it("releases a pending Claude question when discovery hides its nonconversation session", async () => {
    const hidden = new Set<string>();
    const repository = new SessionRepository([{
      id: "claude_code", discover: async () => [], hiddenSessionIds: () => hidden,
    }]);
    repository.applyHook({
      sessionId: "claude-hidden", cwd: live.cwd, provider: "claude_code",
      event: "PreToolUse", status: "waiting_for_approval", expectsResponse: true,
      receivedAt: "2026-08-22T08:01:00.000Z", tool: "AskUserQuestion", toolUseId: "question-hidden",
      toolInput: { questions: [{ question: "Continue?", options: [{ label: "Yes" }] }] },
    });
    let decision = "";
    repository.registerHookResponder("claude-hidden", "question-hidden", (response) => { decision = response.decision; });
    expect(repository.pendingAction("claude-hidden")?.type).toBe("question");
    hidden.add("claude-hidden");
    await repository.refresh();
    expect(repository.current().sessions).toEqual([]);
    expect(repository.pendingAction("claude-hidden")).toBeUndefined();
    expect(decision).toBe("ask");
  });

  it("routes external Codex approvals through the shared Chat action", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...live, provider: "codex", chatPath: "/tmp/codex.jsonl" }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    let decision = "";
    repository.registerExternalAction("pi-1", {
      type: "approval", toolUseId: "codex-command-1", toolName: "Command",
      input: { command: "npm test" }, canPersist: true,
    }, async (message) => { decision = message.decision; });

    expect(repository.pendingAction("pi-1")).toMatchObject({
      type: "approval", toolUseId: "codex-command-1",
    });
    expect((await repository.chatPage("pi-1")).pendingAction).toMatchObject({
      type: "approval", toolUseId: "codex-command-1",
    });
    expect(repository.current().sessions[0]?.section).toBe("needs_you");
    expect(await repository.chatAction({
      type: "respond_chat", id: "response-1", sessionId: "pi-1",
      toolUseId: "codex-command-1", decision: "allow_always",
    })).toBeUndefined();
    expect(decision).toBe("allow_always");
  });

  it("keeps an unavailable Chat question read only until presence recovers", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      presence: {
        state: "unknown",
        evidence: "unavailable",
        observedAt: "2026-08-22T08:00:00.000Z",
      },
      conversationState: "open",
      turnState: "needs_you",
      chatPath: "/tmp/unknown-presence-chat.jsonl",
    }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    let answerCalls = 0;
    repository.registerExternalAction("pi-1", {
      type: "question", toolUseId: "unknown-question", blocking: false,
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => { answerCalls += 1; });

    expect(repository.pendingAction("pi-1")).toMatchObject({ type: "question", toolUseId: "unknown-question" });
    const page = await repository.chatPage("pi-1");
    expect(page.pendingAction).toMatchObject({ type: "question", toolUseId: "unknown-question" });
    expect(page.capabilities).toMatchObject({
      canSendText: false,
      canAnswer: false,
      readOnlyReason: "The conversation status is unavailable. Chat is read only until detection recovers.",
    });
    await expect(repository.chatAction({
      type: "respond_chat", id: "unknown-answer", sessionId: "pi-1",
      toolUseId: "unknown-question", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBe("Chat is read only while detection is unavailable.");
    expect(answerCalls).toBe(0);
  });

  it("applies unavailable Chat guards to a legacy row projected by a mixed snapshot", async () => {
    const provider = new FakeProvider();
    provider.sessions = [
      {
        ...live,
        id: "explicit-presence",
        presence: { state: "open", evidence: "frontend", observedAt: "2026-08-22T08:00:00.000Z" },
      },
      {
        ...live,
        id: "legacy-visible",
        chatPath: "/tmp/legacy-visible-chat.jsonl",
        presence: undefined,
      },
    ];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => ({
        type: "chat_page",
        sessionId: session.id,
        items: [],
        hasMoreBefore: false,
        capabilities: { canSendText: true, canSendImages: true, canCancel: false, canApprove: false, canAnswer: false },
        pendingAction: null,
      }),
    });
    await repository.refresh();
    repository.registerExternalAction("legacy-visible", {
      type: "question", toolUseId: "legacy-question", blocking: false,
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => undefined);

    const projected = sessionPresenceProjection(repository.current().sessions).sessions;
    expect(projected.find(({ id }) => id === "legacy-visible")?.presence)
      .toMatchObject({ state: "unknown", evidence: "unavailable" });
    const page = await repository.chatPage("legacy-visible");
    expect(page.capabilities).toMatchObject({
      canSendText: false,
      canSendImages: false,
      canAnswer: false,
      readOnlyReason: "The conversation status is unavailable. Chat is read only until detection recovers.",
    });
    await expect(repository.chatAction({
      type: "respond_chat", id: "legacy-answer", sessionId: "legacy-visible",
      toolUseId: "legacy-question", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBe("Chat is read only while detection is unavailable.");
  });

  it("keeps an unanswered nonblocking question in Needs you while work continues", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...live, conversationState: "open", section: "working", turnState: "working" }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    let answerCalls = 0;
    repository.registerExternalAction("pi-1", {
      type: "question", toolUseId: "question-while-working", blocking: false,
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => { answerCalls += 1; });

    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      sessionState: { turn: "working" },
      subtitle: "Answer required",
    });

    // A refresh while the nonblocking question is still unanswered must keep
    // the Needs you presentation while preserving provider Working evidence.
    provider.sessions = [{
      ...provider.sessions[0]!, updatedAt: "2026-08-22T08:01:00.000Z",
      section: "working", turnState: "working",
    }];
    await repository.refresh();

    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you",
      lifecycleStatus: "needs_you",
      sessionState: { turn: "working" },
      subtitle: "Answer required",
    });

    await expect(repository.chatAction({
      type: "respond_chat", id: "answer-while-working", sessionId: "pi-1",
      toolUseId: "question-while-working", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBeUndefined();
    expect(answerCalls).toBe(1);
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      sessionState: { turn: "working" },
    });

    provider.sessions = [{
      ...provider.sessions[0]!, updatedAt: "2026-08-22T08:01:30.000Z",
      section: "working", turnState: "working",
    }];
    await repository.refresh();
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      sessionState: { turn: "working" },
    });

    provider.sessions = [{
      ...provider.sessions[0]!, updatedAt: "2026-08-22T08:02:00.000Z",
      section: "ready", turnState: "ready", subtitle: "Ready to continue",
    }];
    await repository.refresh();

    expect(repository.current().sessions[0]).toMatchObject({
      section: "ready",
      lifecycleStatus: "ready",
      sessionState: { turn: "ready" },
      subtitle: "Ready to continue",
    });
  });

  it("does not re-ingest derived question attention after an exact cached conversation answers", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      chatPath: "/tmp/pi-question-cache.jsonl",
      conversationState: "open",
      section: "working",
      turnState: "working",
    }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    await expect(repository.chatOpened("pi-1", "question-cache-lease")).resolves.toBeUndefined();

    let answerCalls = 0;
    repository.registerExternalAction("pi-1", {
      type: "question", toolUseId: "question-cache", blocking: false,
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => { answerCalls += 1; });

    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you",
      attention: { kind: "question", evidence: "current" },
      attentionTier: "needs_you",
      sessionState: { turn: "working" },
    });

    await expect(repository.chatAction({
      type: "respond_chat", id: "answer-cache", sessionId: "pi-1",
      toolUseId: "question-cache", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBeUndefined();
    expect(answerCalls).toBe(1);
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      attentionTier: "working",
      sessionState: { turn: "working" },
    });
    expect(repository.current().sessions[0]).not.toHaveProperty("attention");

    await repository.refresh();
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working",
      lifecycleStatus: "working",
      attentionTier: "working",
      sessionState: { turn: "working" },
    });
    expect(repository.current().sessions[0]).not.toHaveProperty("attention");
    repository.chatClosed("pi-1", "question-cache-lease");
  });

  it("rejects automation cancellation and approval/question responses", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      provider: "codex",
      owner: "Codex",
      section: "working",
      sessionClass: "automation",
      chatPath: "/tmp/automation.jsonl",
    }];
    const repository = new SessionRepository([provider]);
    let cancelCalls = 0;
    let responseCalls = 0;
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      canCancel: () => true,
      cancel: async () => { cancelCalls += 1; },
    });
    await repository.refresh();
    repository.registerExternalAction("pi-1", {
      type: "approval", toolUseId: "automation-approval", toolName: "Command",
      input: { command: "echo private" }, canPersist: false,
    }, async () => { responseCalls += 1; });
    repository.registerExternalAction("pi-1", {
      type: "question", toolUseId: "automation-question",
      questions: [{ id: "continue", question: "Continue?", choices: ["Yes"], multiple: false }],
    }, async () => { responseCalls += 1; });

    await expect(repository.chatAction({
      type: "cancel_chat", id: "cancel-automation", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-automation",
    })).resolves.toBe("Automation sessions are read only.");
    await expect(repository.chatAction({
      type: "respond_chat", id: "respond-approval", sessionId: "pi-1",
      toolUseId: "automation-approval", decision: "allow",
    })).resolves.toBe("Automation sessions are read only.");
    await expect(repository.chatAction({
      type: "respond_chat", id: "respond-question", sessionId: "pi-1",
      toolUseId: "automation-question", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBe("Automation sessions are read only.");

    expect(cancelCalls).toBe(0);
    expect(responseCalls).toBe(0);
    expect(repository.pendingActions("pi-1")).toHaveLength(2);
  });

  it("keeps concurrent approvals separate and routes each exact approval out of order", async () => {
    const repository = new SessionRepository([]);
    const decisions: string[] = [];
    repository.registerExternalAction("approval-session", {
      type: "approval", toolUseId: "tool-a", approvalId: "approval-a",
      toolName: "Command", input: { command: "echo a" }, canPersist: false,
    }, async (message) => { decisions.push(`a:${message.decision}`); });
    repository.registerExternalAction("approval-session", {
      type: "approval", toolUseId: "tool-b", approvalId: "approval-b",
      toolName: "Command", input: { command: "echo b" }, canPersist: false,
    }, async (message) => { decisions.push(`b:${message.decision}`); });

    expect(repository.pendingActions("approval-session").map((action) => action.approvalId))
      .toEqual(["approval-a", "approval-b"]);
    await repository.chatAction({
      type: "respond_chat", id: "response-b", sessionId: "approval-session",
      toolUseId: "tool-b", approvalId: "approval-b", decision: "deny",
    });
    await repository.chatAction({
      type: "respond_chat", id: "response-a", sessionId: "approval-session",
      toolUseId: "tool-a", approvalId: "approval-a", decision: "allow",
    });

    expect(decisions).toEqual(["b:deny", "a:allow"]);
    expect(repository.pendingActions("approval-session")).toEqual([]);
  });

  it("coalesces an exact approval response and caches the result while rejecting conflicts", async () => {
    const repository = new SessionRepository([]);
    let calls = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    repository.registerExternalAction("approval-session", {
      type: "approval", toolUseId: "tool-a", approvalId: "approval-a",
      toolName: "Command", input: {}, canPersist: false,
    }, async () => { calls += 1; await blocked; });
    const message = {
      type: "respond_chat" as const, id: "response-a", sessionId: "approval-session",
      toolUseId: "tool-a", approvalId: "approval-a", decision: "allow" as const,
    };
    const first = repository.chatAction(message);
    const duplicate = repository.chatAction({ ...message, id: "response-a-replay" });
    await Promise.resolve();
    expect(repository.pendingActions("approval-session")[0]).toMatchObject({
      approvalId: "approval-a", responding: true,
    });
    const conflict = await repository.chatAction({ ...message, id: "response-conflict", decision: "deny" });
    expect(conflict).toMatch(/already responding|different response/i);
    expect(calls).toBe(1);
    release();
    await expect(first).resolves.toBeUndefined();
    await expect(duplicate).resolves.toBeUndefined();
    await expect(repository.chatAction({ ...message, id: "response-a-lost-reply" })).resolves.toBeUndefined();
    expect(calls).toBe(1);
  });

  it("turns a thrown approval response into a cached terminal error", async () => {
    const repository = new SessionRepository([]);
    let calls = 0;
    repository.registerExternalAction("approval-session", {
      type: "approval", toolUseId: "tool-a", approvalId: "approval-a",
      toolName: "Command", input: {}, canPersist: false,
    }, async () => { calls += 1; throw new Error("provider disconnected"); });
    const message = {
      type: "respond_chat" as const, id: "response-a", sessionId: "approval-session",
      toolUseId: "tool-a", approvalId: "approval-a", decision: "allow" as const,
    };

    await expect(repository.chatAction(message)).resolves.toBe("provider disconnected");
    await expect(repository.chatAction({ ...message, id: "response-a-replay" }))
      .resolves.toBe("provider disconnected");
    expect(calls).toBe(1);
    expect(repository.pendingActions("approval-session")).toEqual([]);
  });

  it("settles a timed-out approval once and retains the terminal result for replay", async () => {
    vi.useFakeTimers();
    try {
      const repository = new SessionRepository([]);
      let calls = 0;
      repository.registerExternalAction("approval-session", {
        type: "approval", toolUseId: "tool-timeout", approvalId: "approval-timeout",
        toolName: "Command", input: {}, canPersist: false,
      }, async () => {
        calls += 1;
        await new Promise<void>(() => undefined);
      });
      const message = {
        type: "respond_chat" as const, id: "response-timeout", sessionId: "approval-session",
        toolUseId: "tool-timeout", approvalId: "approval-timeout", decision: "allow" as const,
      };
      const result = repository.chatAction(message);
      await vi.advanceTimersByTimeAsync(EXTERNAL_APPROVAL_RESPONSE_TIMEOUT_MS);
      await expect(result).resolves.toBe("The provider approval response timed out.");
      await expect(repository.chatAction({ ...message, id: "response-timeout-replay" }))
        .resolves.toBe("The provider approval response timed out.");
      expect(calls).toBe(1);
      expect(repository.pendingActions("approval-session")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains at most the approval record cap without replacing actionable records", () => {
    const repository = new SessionRepository([]);
    for (let index = 0; index < MAX_EXTERNAL_APPROVAL_RECORDS + 1; index += 1) {
      repository.registerExternalAction("approval-session", {
        type: "approval", toolUseId: `tool-${index}`, approvalId: `approval-${index}`,
        toolName: "Command", input: { index }, canPersist: false,
      }, async () => undefined);
    }
    const actions = repository.pendingActions("approval-session");
    expect(actions).toHaveLength(MAX_EXTERNAL_APPROVAL_RECORDS);
    expect(actions.at(-1)).toMatchObject({ approvalId: `approval-${MAX_EXTERNAL_APPROVAL_RECORDS - 1}` });
    expect(actions[0]).toMatchObject({ approvalId: "approval-0" });
  });

  it("keeps a question answerable beyond five minutes and across a new chat view", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    vi.useFakeTimers();
    try {
      const provider = new FakeProvider();
      provider.sessions = [{ ...live, chatPath: transcript.path }];
      const repository = new SessionRepository([provider]);
      await repository.refresh();
      await repository.chatPage("pi-1", undefined, 100, 1);
      let calls = 0;
      const remove = repository.registerExternalAction("pi-1", {
        type: "question", toolUseId: "question", approvalId: "exact-question",
        questions: [{ id: "strategy", question: "Which strategy?", choices: ["Minimal"], multiple: false }],
      }, async () => { calls++; }, 1);
      await vi.advanceTimersByTimeAsync(EXTERNAL_APPROVAL_TTL_MS + 1);
      expect(repository.current().sessions[0]?.section).toBe("needs_you");
      expect((await repository.chatPage("pi-1", undefined, 100, 2)).capabilities.canAnswer).toBe(true);
      expect(await repository.chatAction({ type: "respond_chat", id: "stale", sessionId: "pi-1", generation: 1,
        toolUseId: "question", approvalId: "exact-question", decision: "answer", answers: { strategy: "Minimal" },
      })).toMatch(/generation|view/);
      expect(await repository.chatAction({ type: "respond_chat", id: "answer", sessionId: "pi-1", generation: 2,
        toolUseId: "question", approvalId: "exact-question", decision: "answer", answers: { strategy: "Minimal" },
      })).toBeUndefined();
      expect(calls).toBe(1);
      expect(repository.pendingActions("pi-1")).toEqual([]);
      remove();
    } finally { vi.useRealTimers(); transcript.remove(); }
  });

  it("rejects a response from a stale approval generation", async () => {
    const repository = new SessionRepository([]);
    let calls = 0;
    repository.registerExternalAction("approval-session", {
      type: "approval", toolUseId: "tool-a", approvalId: "approval-a",
      toolName: "Command", input: {}, canPersist: false,
    }, async () => { calls += 1; });

    await expect(repository.chatAction({
      type: "respond_chat", id: "response-stale", sessionId: "approval-session",
      toolUseId: "tool-a", approvalId: "approval-a", generation: 2, decision: "allow",
    })).resolves.toMatch(/stale|generation|no longer/i);
    expect(calls).toBe(0);
  });

  it("retains a disconnected question without response authority and isolates identical tool IDs across sessions", async () => {
    const repository = new SessionRepository([]);
    const answers: string[] = [];
    const event = (sessionId: string): HookSessionEvent => ({
      sessionId, cwd: "/tmp", provider: "claude_code", event: "PreToolUse", status: "waiting_for_approval",
      receivedAt: "2026-10-05T23:00:00Z", tty: "/dev/ttys999", expectsResponse: true,
      tool: "AskUserQuestion", toolUseId: "same", toolInput: { questions: [{ question: "Pick", options: [] }] },
    });
    for (const id of ["a", "b"]) {
      repository.applyHook(event(id));
      repository.registerHookResponder(id, "same", () => { answers.push(id); });
    }
    expect(await repository.chatAction({ type: "respond_chat", id: "answer-a", sessionId: "a",
      toolUseId: "same", decision: "answer", answers: { Pick: "yes" } })).toBeUndefined();
    expect(answers).toEqual(["a"]);
    expect(repository.pendingAction("b")?.type).toBe("question");
    const remove = repository.registerExternalAction("codex-question", {
      type: "question", toolUseId: "codex-same", turnId: "turn", questions: [{ id: "pick", question: "Pick", choices: [], multiple: false }],
    }, async () => undefined);
    remove();
    expect(repository.pendingAction("codex-question")).toMatchObject({ type: "question", responseAvailable: false });
  });

  it("clears a disconnected Codex question only on its matching native turn completion", async () => {
    const record = { ...live, id: "codex-question", provider: "codex" as const, turnId: "turn" };
    const repository = new SessionRepository([{ id: "codex", discover: async () => [record] }]);
    await repository.refresh();
    let emit!: (event: CodexRouteEvent) => void;
    repository.setControls({ focus: async () => undefined, send: async () => undefined,
      subscribeCodexRouteEvents: (listener) => { emit = listener; return () => undefined; } });
    const remove = repository.registerExternalAction(record.id, {
      type: "question", toolUseId: "question", turnId: "turn",
      questions: [{ id: "pick", question: "Pick", choices: [], multiple: false }],
    }, async () => undefined);
    remove();
    const completion = (turnId: string): CodexRouteEvent => ({ type: "turn_completed", threadId: record.id,
      turnId, deliveryId: "delivery", outcome: "completed" });
    emit(completion("other-turn"));
    expect(repository.pendingAction(record.id)?.type).toBe("question");
    emit(completion("turn"));
    expect(repository.pendingAction(record.id)).toBeUndefined();
  });

  it("publishes Codex route lifecycle immediately instead of waiting for the coalescing window", async () => {
    const record: DiscoveredProviderSession = {
      ...readyLive,
      id: "codex-route-fast",
      provider: "codex",
      owner: "Codex",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      routeState: "available",
      routeOwnership: "unverified",
      messageTransport: "codex_app_server",
      chatPath: "/tmp/codex-route-fast.jsonl",
      controlTarget: { kind: "url", url: "codex://threads/codex-route-fast" },
    };
    const repository = new SessionRepository([{
      id: "codex",
      discover: async () => [structuredClone(record)],
    }]);
    let emit!: (event: CodexRouteEvent) => void;
    const updates: string[] = [];
    repository.subscribe((snapshot) => {
      updates.push(snapshot.sessions.find(({ id }) => id === record.id)?.section ?? "missing");
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      subscribeCodexRouteEvents: (listener) => { emit = listener; return () => undefined; },
    });
    await repository.refresh();
    updates.length = 0;

    emit({ type: "turn_started", threadId: record.id, turnId: "turn-fast" });

    expect(repository.current().sessions.find(({ id }) => id === record.id)?.section).toBe("working");
    expect(updates).toContain("working");
  });

  it("does not let a stale Codex discovery overwrite a fast lifecycle update", async () => {
    const sessionId = "codex-fast-overlay";
    const ready: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      codexLifecycle: { phase: "ready", observedAt: "2026-10-30T20:00:00.000Z", turnId: "turn-1" },
      messageTransport: "codex_app_server",
      routeState: "available",
      routeOwnership: "unverified",
      chatPath: "/tmp/codex-fast-overlay.jsonl",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(ready)],
      subscribeLifecycle: (listener) => { emit = listener; return () => undefined; },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:02.000Z"),
    });
    await repository.refresh();
    emit({
      ...ready,
      section: "working",
      subtitle: "Agent is working",
      turnState: "working",
      updatedAt: "2026-10-30T20:00:01.000Z",
      codexLifecycle: { phase: "working", observedAt: "2026-10-30T20:00:01.000Z", turnId: "turn-2" },
      turnId: "turn-2",
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)?.section).toBe("working");

    await repository.refresh();

    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });
  });

  it("does not let a late exact Codex refresh overwrite a newer opened-chat lifecycle update", async () => {
    const sessionId = "codex-opened-late-lifecycle";
    const ready: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      codexLifecycle: { phase: "ready", observedAt: "2026-10-30T20:00:00.000Z", turnId: "turn-1" },
    };
    let resolveCount = 0;
    let entered!: () => void;
    let release!: () => void;
    const exactEntered = new Promise<void>((resolve) => { entered = resolve; });
    const exactGate = new Promise<void>((resolve) => { release = resolve; });
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(ready)],
      resolve: async (id) => {
        if (id !== sessionId) return undefined;
        resolveCount += 1;
        if (resolveCount === 2) {
          entered();
          await exactGate;
        }
        return structuredClone(ready);
      },
      subscribeLifecycle: (listener) => { emit = listener; return () => undefined; },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:02.000Z"),
    });
    await repository.refresh();
    await expect(repository.chatOpened(sessionId, "late-refresh-lease")).resolves.toBeUndefined();

    const refresh = repository.refresh();
    await exactEntered;
    emit({
      ...ready,
      section: "working",
      subtitle: "Agent is working",
      turnState: "working",
      updatedAt: "2026-10-30T20:00:01.000Z",
      codexLifecycle: { phase: "working", observedAt: "2026-10-30T20:00:01.000Z", turnId: "turn-2" },
      turnId: "turn-2",
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });

    release();
    await refresh;
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });
  });

  it.each([
    {
      name: "a stale Working event after the same-turn completion",
      currentSection: "ready" as const, currentPhase: "ready" as const, currentTurn: "turn-2",
      incomingSection: "working" as const, incomingPhase: "working" as const, incomingTurn: "turn-2",
      expectedSection: "ready" as const,
    },
    {
      name: "a completion from a different turn",
      currentSection: "working" as const, currentPhase: "working" as const, currentTurn: "turn-2",
      incomingSection: "ready" as const, incomingPhase: "ready" as const, incomingTurn: "turn-1",
      expectedSection: "working" as const,
    },
    {
      name: "a completion with an ambiguous turn identity",
      currentSection: "working" as const, currentPhase: "working" as const, currentTurn: "turn-2",
      incomingSection: "ready" as const, incomingPhase: "ready" as const, incomingTurn: undefined,
      expectedSection: "working" as const,
    },
    {
      name: "an idless completion with no newer activity",
      currentSection: "working" as const, currentPhase: "working" as const, currentTurn: undefined,
      incomingSection: "ready" as const, incomingPhase: "ready" as const, incomingTurn: undefined,
      expectedSection: "working" as const,
    },
  ])("handles equal-time Codex lifecycle evidence when $name", async ({
    currentSection, currentPhase, currentTurn, incomingSection, incomingPhase, incomingTurn, expectedSection,
  }) => {
    const sessionId = `codex-equal-time-${currentSection}-${incomingSection}`;
    const observedAt = "2026-10-30T20:00:00.000Z";
    const current: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: currentSection,
      turnState: currentSection,
      conversationState: "open",
      updatedAt: observedAt,
      codexLifecycle: { phase: currentPhase, observedAt, turnId: currentTurn },
    };
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(current)],
      subscribeLifecycle: (listener) => { emit = listener; return () => undefined; },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:01.000Z"),
    });
    await repository.refresh();
    emit({
      ...current,
      section: incomingSection,
      subtitle: incomingSection === "working" ? "Agent is working" : "Ready to continue",
      turnState: incomingSection,
      codexLifecycle: { phase: incomingPhase, observedAt, turnId: incomingTurn },
    });
    await repository.refresh();
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: expectedSection,
      sessionState: { turn: expectedSection },
    });
  });

  it("keeps an equal-time Working turn replacement for its later completion", async () => {
    const sessionId = "codex-equal-time-working-replacement";
    const observedAt = "2026-10-30T20:00:00.000Z";
    const current: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      section: "working",
      turnState: "working",
      conversationState: "open",
      updatedAt: observedAt,
      codexLifecycle: { phase: "working", observedAt, turnId: "turn-1" },
    };
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(current)],
      subscribeLifecycle: (listener) => { emit = listener; return () => undefined; },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:01.000Z"),
    });
    await repository.refresh();
    emit({
      ...current,
      codexLifecycle: { phase: "working", observedAt, turnId: "turn-2" },
    });
    expect(repository.current().sessions[0]?.section).toBe("working");
    emit({
      ...current,
      section: "ready",
      subtitle: "Ready to continue",
      turnState: "ready",
      codexLifecycle: { phase: "ready", observedAt, turnId: "turn-2" },
    });
    expect(repository.current().sessions[0]).toMatchObject({
      section: "ready", sessionState: { turn: "ready" },
    });
  });

  it("does not preserve a fast Working overlay after its lifecycle becomes stale", async () => {
    const sessionId = "codex-fast-overlay-expiry";
    let clock = Date.parse("2026-10-30T20:00:00.000Z");
    const ready: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      codexLifecycle: { phase: "ready", observedAt: new Date(clock).toISOString(), turnId: "turn-1" },
      updatedAt: new Date(clock).toISOString(),
    };
    const staleCatalog: DiscoveredProviderSession = {
      ...ready,
      section: "history",
      subtitle: "Codex app session",
      turnState: "unknown",
      codexLifecycle: undefined,
    };
    let discovery = 0;
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(discovery++ === 0 ? ready : staleCatalog)],
      subscribeLifecycle: (listener) => { emit = listener; return () => undefined; },
    };
    const repository = new SessionRepository([provider], { now: () => new Date(clock) });
    await repository.refresh();

    const workingAt = new Date(clock).toISOString();
    emit({
      ...ready,
      section: "working",
      subtitle: "Agent is working",
      turnState: "working",
      updatedAt: workingAt,
      codexLifecycle: { phase: "working", observedAt: workingAt, turnId: "turn-2" },
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });

    clock += TRANSCRIPT_STALE_CEILING_MS + 1;
    await repository.refresh();

    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      section: "history", sessionState: { turn: "unknown" },
    });
  });

  it("unsubscribes provider lifecycle listeners when the repository closes", async () => {
    const record: DiscoveredProviderSession = {
      ...readyLive,
      id: "codex-close-listener",
      provider: "codex",
      owner: "Codex",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      codexLifecycle: { phase: "ready", observedAt: "2026-10-30T20:00:00.000Z", turnId: "turn-1" },
    };
    let emit!: (session: DiscoveredProviderSession) => void;
    let unsubscribed = 0;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(record)],
      subscribeLifecycle: (listener) => {
        emit = listener;
        return () => { unsubscribed += 1; emit = () => undefined; };
      },
    };
    const repository = new SessionRepository([provider]);
    const updates: SessionSnapshot[] = [];
    repository.subscribe((snapshot) => updates.push(snapshot));
    await repository.refresh();
    await repository.close();

    const updateCount = updates.length;
    emit({ ...record, section: "working", subtitle: "Agent is working", turnState: "working",
      codexLifecycle: { phase: "working", observedAt: "2026-10-30T20:00:01.000Z", turnId: "turn-2" } });
    expect(unsubscribed).toBe(1);
    expect(updates).toHaveLength(updateCount);
  });

  it("preserves a newly observed Codex question across a delayed stale discovery", async () => {
    const sessionId = "codex-question-race";
    const observedAt = "2026-10-30T20:00:00.000Z";
    const working: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      section: "working",
      turnState: "working",
      conversationState: "open",
      codexLifecycle: { phase: "working", observedAt, turnId: "turn-1" },
    };
    const question: DiscoveredProviderSession = {
      ...working,
      section: "needs_you",
      subtitle: "Answer required in Codex",
      turnState: "needs_you",
      updatedAt: "2026-10-30T20:00:01.000Z",
    };
    let delayed = false;
    let release!: () => void;
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => {
        if (delayed) await new Promise<void>((resolve) => { release = resolve; });
        return [structuredClone(working)];
      },
      subscribeLifecycle: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:02.000Z"),
    });
    await repository.refresh();
    delayed = true;
    const refresh = repository.refresh();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    emit(question);
    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you", sessionState: { turn: "needs_you" },
    });
    release();
    await refresh;
    expect(repository.current().sessions[0]).toMatchObject({
      section: "needs_you", sessionState: { turn: "needs_you" },
    });
  });

  it("preserves newer Codex Working state when a delayed discovery returns a stale question", async () => {
    const sessionId = "codex-question-answer-race";
    const observedAt = "2026-10-30T20:00:00.000Z";
    const question: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      section: "needs_you",
      subtitle: "Answer required in Codex",
      turnState: "needs_you",
      conversationState: "open",
      codexLifecycle: { phase: "working", observedAt, turnId: "turn-1" },
    };
    const working: DiscoveredProviderSession = {
      ...question,
      section: "working",
      subtitle: "Agent is working",
      turnState: "working",
      updatedAt: "2026-10-30T20:00:02.000Z",
    };
    let delayed = false;
    let release!: () => void;
    let emit!: (session: DiscoveredProviderSession) => void;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => {
        if (delayed) await new Promise<void>((resolve) => { release = resolve; });
        return [structuredClone(question)];
      },
      subscribeLifecycle: (listener) => {
        emit = listener;
        return () => undefined;
      },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-10-30T20:00:02.000Z"),
    });
    await repository.refresh();
    emit(question);
    delayed = true;
    const refresh = repository.refresh();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    emit(working);
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });
    release();
    await refresh;
    expect(repository.current().sessions[0]).toMatchObject({
      section: "working", sessionState: { turn: "working" },
    });
  });

  it("reattaches exact Pi focus after a same-boot repository restart", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const statePath = path.join(path.dirname(transcript.path), "pi-runtime.json");
    const bootSessionUUID = "7715CBA2-964F-4562-9F25-67CCF1DD8C22";
    const session = {
      ...live,
      cwd: path.dirname(transcript.path),
      chatPath: transcript.path,
      controlTarget: {
        kind: "terminal" as const,
        target: {
          application: "Ghostty" as const,
          tty: "ttys012",
          cwd: path.dirname(transcript.path),
        },
      },
    };
    try {
      const firstProvider = new FakeProvider();
      firstProvider.requiresHook = true;
      firstProvider.sessions = [session];
      const first = new SessionRepository(
        [firstProvider],
        { piRuntimeStatePath: statePath, bootSessionUUID },
      );
      first.applyHook(heartbeat({
        cwd: session.cwd,
        tty: "ttys012",
        sessionFile: transcript.path,
      }));
      await first.refresh();

      const restartedProvider = new FakeProvider();
      restartedProvider.requiresHook = true;
      restartedProvider.sessions = [session];
      const restarted = new SessionRepository(
        [restartedProvider],
        { piRuntimeStatePath: statePath, bootSessionUUID },
      );
      const focused: string[] = [];
      restarted.setControls({
        focus: async (record) => { focused.push(record.id); },
        send: async () => undefined,
      });

      await restarted.refresh();

      expect(await restarted.focusSession("pi-1")).toBeUndefined();
      expect(focused).toEqual(["pi-1"]);

      const wrongBootProvider = new FakeProvider();
      wrongBootProvider.requiresHook = true;
      wrongBootProvider.sessions = [session];
      const wrongBoot = new SessionRepository(
        [wrongBootProvider],
        {
          piRuntimeStatePath: statePath,
          bootSessionUUID: "6333390E-5726-479B-B8D5-F9AB4D4FAE29",
        },
      );
      wrongBoot.setControls({ focus: async () => undefined, send: async () => undefined });
      await wrongBoot.refresh();
      expect(await wrongBoot.focusSession("pi-1")).toBe("Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.");

      restarted.applyHook({
        sessionId: "pi-1",
        cwd: session.cwd,
        provider: "pi",
        event: "SessionEnd",
        status: "ended",
        receivedAt: "2026-08-22T08:02:00.000Z",
      });
      const endedProvider = new FakeProvider();
      endedProvider.requiresHook = true;
      endedProvider.sessions = [session];
      const ended = new SessionRepository(
        [endedProvider],
        { piRuntimeStatePath: statePath, bootSessionUUID },
      );
      ended.setControls({ focus: async () => undefined, send: async () => undefined });
      await ended.refresh();
      expect(await ended.focusSession("pi-1")).toBe("Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.");
    } finally {
      transcript.remove();
    }
  });

  it("routes focus and Chat through provider-owned control metadata", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    const repository = new SessionRepository([provider]);
    const calls: string[] = [];
    repository.setControls({
      focus: async (session) => { calls.push(`focus:${session.id}`); },
      send: async (session, text) => { calls.push(`send:${session.id}:${text}`); },
    });
    await repository.refresh();

    expect(await repository.focusSession("pi-1")).toBeUndefined();
    expect(await repository.chatAction({
      type: "send_chat", id: "send-1", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-1", text: "Continue", images: [],
    })).toBeUndefined();
    expect(calls).toEqual(["focus:pi-1", "send:pi-1:Continue"]);
  });

  it("loads Codex settings only when opening Chat and forwards validated next-turn choices", async () => {
    const catalog = {
      models: [{
        id: "gpt-6-astra", displayName: "GPT-6 Astra", description: "Fast model",
        reasoningEfforts: [
          { value: "low", description: "Fast" },
          { value: "high", description: "Deep" },
        ],
        defaultReasoningEffort: "high", supportsImages: true, isDefault: true,
      }, {
        id: "gpt-5.3-codex-spark", displayName: "GPT-5.3 Codex Spark", description: "Text only",
        reasoningEfforts: [{ value: "high", description: "Deep" }],
        defaultReasoningEffort: "high", supportsImages: false, isDefault: false,
      }],
      permissionProfiles: [{ id: ":workspace", displayName: "Workspace", allowed: true }],
    };
    const codexSession: DiscoveredProviderSession = {
      ...readyLive,
      provider: "codex",
      owner: "Codex",
      chatPath: "/tmp/codex-settings.jsonl",
      messageTransport: "codex_app_server",
      routeState: "available",
    };
    let discoveries = 0;
    let settingsReads = 0;
    let selected: unknown;
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => { discoveries += 1; return [structuredClone(codexSession)]; },
      chatSettings: async () => { settingsReads += 1; return catalog; },
    };
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => ({
        type: "chat_page", sessionId: session.id, items: [], hasMoreBefore: false,
        metadata: { modelId: "gpt-5.3-codex-spark", reasoningEffort: "high", permissionProfile: ":workspace" },
        capabilities: {
          canSendText: true, canSendImages: true, canCancel: false,
          canApprove: false, canAnswer: false,
        },
        pendingAction: null,
      }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async (_session, _text, _images, _delivery, _evidence, _isCurrent, settings) => {
        selected = settings;
      },
    });

    await repository.refresh();
    expect(discoveries).toBe(1);
    expect(settingsReads).toBe(0);

    const page = await repository.chatPage(codexSession.id);
    expect(settingsReads).toBe(1);
    expect(page.chatSettings).toMatchObject({
      provider: "codex",
      current: { modelId: "gpt-5.3-codex-spark", reasoningEffort: "high", permissionProfile: ":workspace" },
      appliesTo: "next_turn",
    });

    await repository.refresh();
    await repository.chatPage(codexSession.id);
    expect(settingsReads).toBe(1);
    expect(await repository.chatAction({
      type: "send_chat", id: "codex-settings-send", sessionId: codexSession.id, generation: 1,
      deliveryId: "codex-settings-delivery", text: "Continue", images: [],
      settings: { modelId: "gpt-6-astra", reasoningEffort: "high", permissionProfile: ":workspace" },
    })).toBeUndefined();
    expect(selected).toEqual({
      modelId: "gpt-6-astra", reasoningEffort: "high", permissionProfile: ":workspace",
    });
    expect(await repository.chatAction({
      type: "send_chat", id: "codex-current-reasoning", sessionId: codexSession.id, generation: 1,
      deliveryId: "codex-current-reasoning-delivery", text: "Do not send", images: [],
      settings: { reasoningEffort: "low" },
    })).toContain("unavailable");
    expect(await repository.chatAction({
      type: "send_chat", id: "codex-current-image", sessionId: codexSession.id, generation: 1,
      deliveryId: "codex-current-image-delivery", text: "Image", images: [{
        name: "pixel.png", mimeType: "image/png", byteLength: 8, data: "iVBORw0KGgo=",
      }],
    })).toContain("does not support images");
    expect(await repository.chatAction({
      type: "send_chat", id: "codex-invalid-settings", sessionId: codexSession.id, generation: 1,
      deliveryId: "codex-invalid-delivery", text: "Do not send", images: [],
      settings: { permissionProfile: ":danger-full-access" },
    })).toContain("unavailable");
    expect(selected).toEqual({
      modelId: "gpt-6-astra", reasoningEffort: "high", permissionProfile: ":workspace",
    });
  });

  it("pushes a settings-only update when the lazy Codex catalog misses the first-open bound", async () => {
    const catalog = {
      models: [{
        id: "gpt-6-astra", displayName: "GPT-6 Astra", description: "Fast model",
        reasoningEfforts: [{ value: "high", description: "Deep" }],
        defaultReasoningEffort: "high", supportsImages: true, isDefault: true,
      }],
      permissionProfiles: [{ id: ":workspace", displayName: "Workspace", allowed: true }],
    };
    const codexSession: DiscoveredProviderSession = {
      ...live,
      provider: "codex",
      owner: "Codex",
      chatPath: "/tmp/codex-lazy-settings.jsonl",
      messageTransport: "codex_app_server",
    };
    let resolveCatalog!: (value: typeof catalog) => void;
    const catalogPromise = new Promise<typeof catalog>((resolve) => { resolveCatalog = resolve; });
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(codexSession)],
      chatSettings: async () => catalogPromise,
    };
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => ({
        type: "chat_page", sessionId: session.id, items: [], hasMoreBefore: false,
        metadata: { modelId: "gpt-6-astra", reasoningEffort: "high" },
        capabilities: {
          canSendText: true, canSendImages: true, canCancel: false,
          canApprove: false, canAnswer: false,
        },
        pendingAction: null,
      }),
    });
    const updates: unknown[] = [];
    repository.subscribeChatSettings?.((update) => updates.push(update));
    await repository.refresh();

    const firstPage = await repository.chatPage(codexSession.id);
    expect(firstPage.chatSettings).toBeUndefined();

    resolveCatalog(catalog);
    await expect.poll(() => updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      type: "chat_settings_update",
      sessionId: codexSession.id,
      generation: 1,
      settings: {
        current: { modelId: "gpt-6-astra", reasoningEffort: "high" },
        models: [{ id: "gpt-6-astra" }],
      },
    });
  });

  it("refreshes an expired settings catalog before delivering a staged send", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const catalog = {
        models: [{
          id: "gpt-6-astra", displayName: "GPT-6 Astra", description: "Fast model",
          reasoningEfforts: [{ value: "high", description: "Deep" }],
          defaultReasoningEffort: "high", supportsImages: true, isDefault: true,
        }],
        permissionProfiles: [{ id: ":workspace", displayName: "Workspace", allowed: true }],
      };
      const codexSession: DiscoveredProviderSession = {
        ...readyLive,
        provider: "codex",
        owner: "Codex",
        chatPath: "/tmp/codex-expired-settings.jsonl",
        messageTransport: "codex_app_server",
        routeState: "available",
      };
      let settingsReads = 0;
      const provider: ProviderAdapter = {
        id: "codex",
        discover: async () => [structuredClone(codexSession)],
        chatSettings: async () => { settingsReads += 1; return catalog; },
      };
      let sentSettings: unknown;
      const repository = new SessionRepository([provider], {
        chatPageReader: async (session) => ({
          type: "chat_page", sessionId: session.id, items: [], hasMoreBefore: false,
          metadata: { modelId: "gpt-6-astra", reasoningEffort: "high" },
          capabilities: {
            canSendText: true, canSendImages: true, canCancel: false,
            canApprove: false, canAnswer: false,
          },
          pendingAction: null,
        }),
      });
      repository.setControls({
        focus: async () => undefined,
        send: async (_session, _text, _images, _delivery, _evidence, _isCurrent, settings) => {
          sentSettings = settings;
        },
      });
      await repository.refresh();
      await repository.chatPage(codexSession.id);
      expect(settingsReads).toBe(1);
      now.mockReturnValue(61_001);
      expect(await repository.chatAction({
        type: "send_chat", id: "codex-expired-send", sessionId: codexSession.id, generation: 1,
        deliveryId: "codex-expired-delivery", text: "Continue", images: [],
        settings: { modelId: "gpt-6-astra", permissionProfile: ":workspace" },
      })).toBeUndefined();
      expect(settingsReads).toBe(2);
      expect(sentSettings).toEqual({ modelId: "gpt-6-astra", permissionProfile: ":workspace" });
    } finally {
      now.mockRestore();
    }
  });

  it("attaches a catalog that finishes during optional usage loading before returning the page", async () => {
    const catalog = {
      models: [{
        id: "gpt-6-astra", displayName: "GPT-6 Astra", description: "Fast model",
        reasoningEfforts: [{ value: "high", description: "Deep" }],
        defaultReasoningEffort: "high", supportsImages: true, isDefault: true,
      }],
      permissionProfiles: [],
    };
    const codexSession: DiscoveredProviderSession = {
      ...live,
      provider: "codex",
      owner: "Codex",
      chatPath: "/tmp/codex-usage-settings.jsonl",
      messageTransport: "codex_app_server",
    };
    let resolveCatalog!: (value: typeof catalog) => void;
    let resolveUsage!: (value: undefined) => void;
    let usageStarted = false;
    const catalogPromise = new Promise<typeof catalog>((resolve) => { resolveCatalog = resolve; });
    const usagePromise = new Promise<undefined>((resolve) => { resolveUsage = resolve; });
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(codexSession)],
      chatSettings: async () => catalogPromise,
    };
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => ({
        type: "chat_page", sessionId: session.id, items: [], hasMoreBefore: false,
        metadata: { modelId: "gpt-6-astra", reasoningEffort: "high" },
        capabilities: {
          canSendText: true, canSendImages: true, canCancel: false,
          canApprove: false, canAnswer: false,
        },
        pendingAction: null,
      }),
      chatUsageGlance: async () => {
        usageStarted = true;
        return usagePromise;
      },
    });
    await repository.refresh();
    const pagePromise = repository.chatPage(codexSession.id);
    await expect.poll(() => usageStarted).toBe(true);
    resolveCatalog(catalog);
    resolveUsage(undefined);
    const page = await pagePromise;
    expect(page.chatSettings).toMatchObject({
      current: { modelId: "gpt-6-astra", reasoningEffort: "high" },
      models: [{ id: "gpt-6-astra" }],
    });
  });

  it("revalidates the live generation after an async evidence read before writing", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let evidenceStarted!: () => void;
    let releaseEvidence!: (page: ChatPage) => void;
    const started = new Promise<void>((resolve) => { evidenceStarted = resolve; });
    const evidence = new Promise<ChatPage>((resolve) => { releaseEvidence = resolve; });
    let writes = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => {
        evidenceStarted();
        return evidence;
      },
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => { writes += 1; },
    });
    await repository.refresh();
    const request = repository.chatAction({
      type: "send_chat", id: "async-send", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-async", text: "must not write", images: [],
    });
    await started;
    provider.sessions[0] = {
      ...provider.sessions[0]!, section: "working", turnState: "working",
    };
    await repository.refresh();
    releaseEvidence({
      type: "chat_page", sessionId: "pi-1", items: [], hasMoreBefore: false,
      capabilities: { canSendText: true, canSendImages: true, canCancel: false, canApprove: false, canAnswer: false },
      pendingAction: null,
    });

    expect(await request).toContain("changed");
    expect(writes).toBe(0);
  });

  it("does not reconcile a stale latest page after a newer earlier page begins", async () => {
    const provider = new FakeProvider();
    const target = {
      kind: "terminal" as const,
      target: {
        application: "Ghostty" as const,
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      },
    };
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-order.jsonl",
      messageTransport: "terminal",
      controlTarget: target,
    }];
    const reads: Array<{ before?: number; resolve: (page: ChatPage) => void }> = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (_session, before) => new Promise<ChatPage>((resolve) => {
        reads.push({ before, resolve });
      }),
    });
    const reconciled: Array<{ latest: boolean; page: ChatPage }> = [];
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      reconcileChatPage: (_session, page, latest) => {
        reconciled.push({ latest, page });
      },
      activeCancelDeliveryId: () => "delivery-live",
      canCancel: () => true,
    });
    await repository.refresh();

    const latestRequest = repository.chatPage("pi-1");
    await expect.poll(() => reads).toHaveLength(1);
    const earlierRequest = repository.chatPage("pi-1", 100);
    await expect.poll(() => reads).toHaveLength(2);

    reads[1]!.resolve(testChatPage("earlier"));
    const earlier = await earlierRequest;
    expect(earlier.items[0]).toMatchObject({ id: "earlier" });
    reads[0]!.resolve(testChatPage("stale-latest"));
    const latest = await latestRequest;

    // Earlier pages are never authoritative native-delivery evidence, and
    // the older latest read must lose the monotonic reservation as soon as
    // the newer read begins.
    expect(reconciled).toEqual([]);
    expect(latest.capabilities.cancelDeliveryId).toBeUndefined();
  });

  it("does not let a forgotten session read mutate state after same-ID reuse", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-reuse.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let releaseOld!: (page: ChatPage) => void;
    let oldRead = true;
    const reconciled: string[] = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => {
        if (oldRead) return new Promise<ChatPage>((resolve) => { releaseOld = resolve; });
        return testChatPage("new-session");
      },
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      reconcileChatPage: (_session, page) => { reconciled.push(page.items[0]?.id ?? "empty"); },
    });
    await repository.refresh();

    const oldRequest = repository.chatPage("pi-1");
    await expect.poll(() => releaseOld !== undefined).toBe(true);
    provider.sessions = [];
    await repository.refresh();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-reuse.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 43,
          processStartToken: processInstanceToken(43, "2026-08-23T00:01:00.000Z"),
          tty: "ttys013",
          cwd: live.cwd,
        },
      },
    }];
    await repository.refresh();
    oldRead = false;
    releaseOld(testChatPage("stale-old-session"));
    await oldRequest;
    await repository.chatPage("pi-1");

    expect(reconciled).toEqual(["new-session"]);
  });

  it("lets a newer delivery baseline supersede an in-flight page read", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-baseline.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    const reads: Array<(page: ChatPage) => void> = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => new Promise<ChatPage>((resolve) => { reads.push(resolve); }),
    });
    const reconciled: string[] = [];
    let sends = 0;
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
      reconcileChatPage: (_session, page) => { reconciled.push(page.items[0]?.id ?? "empty"); },
    });
    await repository.refresh();

    const stalePage = repository.chatPage("pi-1");
    await expect.poll(() => reads).toHaveLength(1);
    const send = repository.chatAction({
      type: "send_chat", id: "baseline-request", sessionId: "pi-1", generation: 1,
      deliveryId: "baseline-delivery", text: "send after baseline", images: [],
    });
    await expect.poll(() => reads).toHaveLength(2);
    reads[0]!(testChatPage("stale-page"));
    await stalePage;
    reads[1]!(testChatPage("baseline", { authoritative: true }));

    expect(await send).toBeUndefined();
    expect(sends).toBe(1);
    expect(reconciled).toEqual([]);
  });

  it("stales a deferred send baseline when a newer latest page starts", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-baseline-r2.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    const reads: Array<{ before?: number; resolve: (page: ChatPage) => void }> = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (_session, before) => new Promise<ChatPage>((resolve) => {
        reads.push({ before, resolve });
      }),
    });
    const reconciled: string[] = [];
    let sends = 0;
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
      reconcileChatPage: (_session, page) => {
        reconciled.push(page.items[0]?.id ?? "empty");
      },
    });
    await repository.refresh();

    const send = repository.chatAction({
      type: "send_chat", id: "baseline-send-s", sessionId: "pi-1", generation: 1,
      deliveryId: "baseline-delivery-s", text: "must not send", images: [],
    });
    await expect.poll(() => reads).toHaveLength(1);

    const latest = repository.chatPage("pi-1");
    await expect.poll(() => reads).toHaveLength(2);

    // The old baseline resolves after R2 has claimed the page-read boundary.
    // It is no longer safe to register S's delivery from that page.
    reads[0]!.resolve(testChatPage("old-baseline", { authoritative: true }));
    await expect(send).resolves.toContain("changed");
    expect(sends).toBe(0);

    reads[1]!.resolve(testChatPage("latest-r2", { authoritative: true }));
    await expect(latest).resolves.toMatchObject({
      items: [{ id: "latest-r2" }],
    });
    expect(reconciled).toEqual(["latest-r2"]);
  });

  it("stops a queued send when a newer latest page invalidates its baseline", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...readyLive,
      chatPath: "/tmp/pi-queued-baseline.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    };
    provider.sessions = [terminalSession];
    const helper = new FakeNativeHelper();
    const controlsRoot = mkdtempSync(path.join(tmpdir(), "agent-visor-queued-controls-"));
    const controls = new NativeSessionControls(helper, controlsRoot);
    let releaseFocus!: () => void;
    let focusStarted!: () => void;
    const focusGate = new Promise<void>((resolve) => { releaseFocus = resolve; });
    const focusStartedPromise = new Promise<void>((resolve) => { focusStarted = resolve; });
    helper.focusTerminal = async (target) => {
      helper.terminalFocusRequests.push(structuredClone(target));
      focusStarted();
      await focusGate;
    };
    const reads: Array<{ before?: number; resolve: (page: ChatPage) => void }> = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (_session, before) => new Promise<ChatPage>((resolve) => {
        reads.push({ before, resolve });
      }),
    });
    let sendCalls = 0;
    repository.setControls({
      focus: (...args) => controls.focus(...args),
      send: (...args) => {
        sendCalls += 1;
        return controls.send(...args);
      },
    });
    try {
      await repository.refresh();
      const blocked = controls.focus(terminalSession);
      await focusStartedPromise;

      const send = repository.chatAction({
        type: "send_chat", id: "queued-baseline-s", sessionId: "pi-1", generation: 1,
        deliveryId: "queued-baseline-delivery", text: "must not send", images: [],
      });
      await expect.poll(() => reads).toHaveLength(1);
      reads[0]!.resolve(testChatPage("old-baseline", { authoritative: true, complete: true }));
      await expect.poll(() => sendCalls).toBe(1);

      const latest = repository.chatPage("pi-1");
      await expect.poll(() => reads).toHaveLength(2);
      releaseFocus();

      await expect(send).resolves.toMatch(/changed|current/i);
      expect(helper.terminalSendRequests).toEqual([]);
      controls.reconcileChatPage(
        terminalSession,
        testChatPage("queued-canonical", { authoritative: true, complete: true }),
      );
      expect(controls.activeCancelDeliveryId(terminalSession)).toBeUndefined();

      reads[1]!.resolve(testChatPage("latest-r2", { authoritative: true, complete: true }));
      await expect(latest).resolves.toMatchObject({ items: [{ id: "latest-r2" }] });
      await blocked;
    } finally {
      rmSync(controlsRoot, { recursive: true, force: true });
    }
  });

  it("allows a send whose baseline resolves before a newer latest page starts", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-page-baseline-inverse.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    const reads: Array<{ before?: number; resolve: (page: ChatPage) => void }> = [];
    const repository = new SessionRepository([provider], {
      chatPageReader: async (_session, before) => new Promise<ChatPage>((resolve) => {
        reads.push({ before, resolve });
      }),
    });
    const reconciled: string[] = [];
    let sends = 0;
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
      reconcileChatPage: (_session, page) => {
        reconciled.push(page.items[0]?.id ?? "empty");
      },
    });
    await repository.refresh();

    const send = repository.chatAction({
      type: "send_chat", id: "baseline-send-inverse", sessionId: "pi-1", generation: 1,
      deliveryId: "baseline-delivery-inverse", text: "send normally", images: [],
    });
    await expect.poll(() => reads).toHaveLength(1);
    reads[0]!.resolve(testChatPage("baseline", { authoritative: true }));
    await expect(send).resolves.toBeUndefined();
    expect(sends).toBe(1);

    const latest = repository.chatPage("pi-1");
    await expect.poll(() => reads).toHaveLength(2);
    reads[1]!.resolve(testChatPage("latest-r2", { authoritative: true }));
    await expect(latest).resolves.toMatchObject({
      items: [{ id: "latest-r2" }],
    });
    expect(reconciled).toEqual(["latest-r2"]);
  });

  it("keeps an authoritative earlier page fail-closed for native reconciliation", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi-earlier-authority.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => testChatPage("earlier-authoritative", { authoritative: true }),
    });
    const reconciled: boolean[] = [];
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      reconcileChatPage: (_session, _page, latest) => { reconciled.push(latest); },
    });
    await repository.refresh();

    await repository.chatPage("pi-1", 100);

    expect(reconciled).toEqual([]);
  });

  it("rejects overlapping terminal sends before they reach the provider queue", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...readyLive,
      chatPath: "/tmp/pi-queue-cap.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-22T08:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    };
    provider.sessions = [terminalSession];
    let releaseEvidence!: () => void;
    const evidenceGate = new Promise<void>((resolve) => { releaseEvidence = resolve; });
    let evidenceReads = 0;
    let writes = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => {
        evidenceReads += 1;
        await evidenceGate;
        return {
          type: "chat_page",
          sessionId: "pi-1",
          items: [],
          hasMoreBefore: false,
          capabilities: {
            canSendText: true, canSendImages: true, canCancel: false,
            canApprove: false, canAnswer: false,
          },
          pendingAction: null,
        };
      },
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => { writes += 1; },
    });
    await repository.refresh();

    const operations = Array.from({ length: MAX_CHAT_ACTIONS_PER_SESSION }, (_, index) =>
      repository.chatAction({
        type: "send_chat", id: `queue-request-${index}`, sessionId: "pi-1", generation: 1,
        deliveryId: `queue-delivery-${index}`, text: `queued-${index}`, images: [],
      }));
    // Terminal admission reserves one next-turn slot synchronously. Only the
    // first request may reach transcript evidence; later requests wait rather
    // than queueing a competing provider turn.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(evidenceReads).toBe(1);
    expect(await repository.chatAction({
      type: "send_chat", id: "queue-request-over", sessionId: "pi-1", generation: 1,
      deliveryId: "queue-delivery-over", text: "must reject", images: [],
    })).toContain("Wait for this turn to finish");
    expect(evidenceReads).toBe(1);
    expect(writes).toBe(0);

    releaseEvidence();
    const results = await Promise.all(operations);
    expect(results[0]).toBeUndefined();
    expect(results.slice(1).every((result) => result?.includes("Wait for this turn to finish"))).toBe(true);
    expect(writes).toBe(1);
  }, 10_000);

  it("bounds repository focus reservations per session and releases them on forget and throw", async () => {
    const provider = new FakeProvider();
    const focusTarget = {
      kind: "terminal" as const,
      target: {
        application: "Ghostty" as const,
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-22T08:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      },
    };
    const otherSession: DiscoveredProviderSession = {
      ...live,
      id: "pi-2",
      controlTarget: focusTarget,
    };
    const targetSession: DiscoveredProviderSession = {
      ...live,
      controlTarget: focusTarget,
    };
    provider.sessions = [targetSession, otherSession];
    let release!: () => void;
    let signalStarted!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    let failFocus = false;
    const focusCalls: string[] = [];
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async (session) => {
        focusCalls.push(session.id);
        if (failFocus) throw new Error("focus failed");
        if (session.id === "pi-1") {
          signalStarted();
          await gate;
        }
      },
      send: async () => undefined,
    });
    await repository.refresh();

    const head = repository.focusSession("pi-1");
    await started;
    const admitted = Array.from({ length: MAX_CHAT_ACTIONS_PER_SESSION - 1 }, () =>
      repository.focusSession("pi-1"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(focusCalls.filter((id) => id === "pi-1")).toHaveLength(MAX_CHAT_ACTIONS_PER_SESSION);
    await expect(repository.focusSession("pi-1")).resolves.toContain("Too many chat actions");

    // Admission is scoped by session: another session still reaches its
    // provider control while pi-1's head remains blocked.
    await expect(repository.focusSession("pi-2")).resolves.toBeUndefined();
    expect(focusCalls).toContain("pi-2");

    // Removing the session invalidates the admitted work. Releasing the head
    // must still release every operation-owned reservation before ID reuse.
    provider.sessions = [otherSession];
    await repository.refresh();
    release();
    await expect(Promise.all([head, ...admitted])).resolves.toEqual(
      [undefined, ...Array.from({ length: MAX_CHAT_ACTIONS_PER_SESSION - 1 }, () => undefined)],
    );
    provider.sessions = [targetSession, otherSession];
    await repository.refresh();
    await expect(repository.focusSession("pi-1")).resolves.toBeUndefined();

    // Provider errors also release their reservation rather than slowly
    // filling the bounded set with failed operations.
    failFocus = true;
    const failed: Array<string | undefined> = [];
    for (let index = 0; index < MAX_CHAT_ACTIONS_PER_SESSION + 1; index += 1) {
      failed.push(await repository.focusSession("pi-1"));
    }
    expect(failed.every((result) => result === "focus failed")).toBe(true);
  }, 10_000);

  it("bounds repository cancellation reservations, preserves other sessions, and reuses after forget", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...live,
      chatPath: "/tmp/pi-queue-cancel.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-22T08:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    };
    const otherSession: DiscoveredProviderSession = {
      ...terminalSession,
      id: "pi-2",
      controlTarget: {
        kind: "terminal",
        target: {
          ...terminalSession.controlTarget!.target,
          pid: 43,
          processStartToken: processInstanceToken(43, "2026-08-22T08:00:01.000Z"),
          tty: "ttys013",
        },
      },
    };
    provider.sessions = [terminalSession, otherSession];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let cancelCalls = 0;
    const canceledSessions: string[] = [];
    const page = (sessionId: string): ChatPage => ({
      type: "chat_page", sessionId, items: [], hasMoreBefore: false,
      capabilities: {
        canSendText: true, canSendImages: true, canCancel: true,
        canApprove: false, canAnswer: false,
      },
      pendingAction: null,
    });
    const repository = new SessionRepository([provider], {
      chatPageReader: async (session) => page(session.id),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      canCancel: () => true,
      reconcileChatPage: () => undefined,
      cancel: async (session) => {
        cancelCalls += 1;
        canceledSessions.push(session.id);
        await gate;
      },
      clear: () => undefined,
    });
    await repository.refresh();

    const makeCancel = (sessionId: string, index: number) => repository.chatAction({
      type: "cancel_chat", id: `cancel-queue-${sessionId}-${index}`,
      sessionId, generation: 1, deliveryId: `delivery-queue-${sessionId}-${index}`,
    });
    const admitted = Array.from({ length: MAX_CHAT_ACTIONS_PER_SESSION }, (_, index) =>
      makeCancel("pi-1", index));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancelCalls).toBe(MAX_CHAT_ACTIONS_PER_SESSION);
    await expect(makeCancel("pi-1", MAX_CHAT_ACTIONS_PER_SESSION))
      .resolves.toContain("Too many chat actions");
    expect(cancelCalls).toBe(MAX_CHAT_ACTIONS_PER_SESSION);

    // A separate session has an independent reservation set and can invoke
    // its provider control even while pi-1 is saturated.
    const other = makeCancel("pi-2", 0);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(canceledSessions).toContain("pi-2");

    provider.sessions = [otherSession];
    await repository.refresh();
    release();
    await Promise.all(admitted);
    await other;

    // The old session ID can be reused only after its in-flight reservations
    // settle; the fresh generation is not blocked by the prior cap.
    provider.sessions = [terminalSession, otherSession];
    await repository.refresh();
    const reused = makeCancel("pi-1", 99);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancelCalls).toBe(MAX_CHAT_ACTIONS_PER_SESSION + 2);
    release();
    await expect(reused).resolves.toBeUndefined();
  }, 10_000);

  it("keeps a deferred send stale through 513 forgets and same-ID reuse", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...readyLive,
      chatPath: "/tmp/pi-chat.jsonl",
      messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      } },
    };
    provider.sessions = [terminalSession];
    let releaseEvidence!: (page: ChatPage) => void;
    let evidenceStarted!: () => void;
    const started = new Promise<void>((resolve) => { evidenceStarted = resolve; });
    const evidence = new Promise<ChatPage>((resolve) => { releaseEvidence = resolve; });
    let writes = 0;
    const emptyPage = (): ChatPage => ({
      type: "chat_page", sessionId: "pi-1", items: [], hasMoreBefore: false,
      capabilities: { canSendText: true, canSendImages: true, canCancel: false, canApprove: false, canAnswer: false },
      pendingAction: null,
    });
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => {
        evidenceStarted();
        return evidence;
      },
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => { writes += 1; },
    });
    await repository.refresh();
    const message = {
      type: "send_chat" as const, id: "reused-request", sessionId: "pi-1", generation: 1,
      deliveryId: "reused-delivery", text: "send once", images: [],
    };
    const old = repository.chatAction(message);
    await started;

    provider.sessions = [];
    await repository.refresh();
    provider.sessions = Array.from({ length: 513 }, (_, index) => ({
      ...terminalSession, id: `unrelated-${index}`, chatPath: undefined,
    }));
    await repository.refresh();
    provider.sessions = [];
    await repository.refresh();
    provider.sessions = [terminalSession];
    await repository.refresh();

    expect(await repository.chatAction(message)).toContain("still settling");
    releaseEvidence(emptyPage());
    expect(await old).toContain("changed");
    expect(writes).toBe(0);

    // Once the stale operation releases, the same identity may be used by
    // the new authoritative session and performs exactly one fresh send.
    expect(await repository.chatAction(message)).toBeUndefined();
    expect(writes).toBe(1);
  }, 30_000);

  it("does not let a stale send failure clear a reused delivery", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...readyLive,
      chatPath: "/tmp/pi-chat-reused-delivery.jsonl",
      messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      } },
    };
    provider.sessions = [terminalSession];
    const emptyPage = (): ChatPage => ({
      type: "chat_page", sessionId: "pi-1", items: [], hasMoreBefore: false,
      capabilities: { canSendText: true, canSendImages: true, canCancel: false, canApprove: false, canAnswer: false },
      pendingAction: null,
    });
    let rejectOld!: (error: Error) => void;
    let oldStarted!: () => void;
    const oldStartedPromise = new Promise<void>((resolve) => { oldStarted = resolve; });
    const oldFailure = new Promise<void>((_resolve, reject) => { rejectOld = reject; });
    let sendCalls = 0;
    const retainedDeliveries = new Set<string>();
    let clearCalls = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => emptyPage(),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async (_session, _text, _images, deliveryId) => {
        sendCalls += 1;
        if (sendCalls === 1) {
          oldStarted();
          await oldFailure;
          return;
        }
        if (deliveryId) retainedDeliveries.add(deliveryId);
      },
      clear: (_sessionId, deliveryId) => {
        clearCalls += 1;
        if (deliveryId) retainedDeliveries.delete(deliveryId);
      },
    });
    await repository.refresh();

    const old = repository.chatAction({
      type: "send_chat", id: "old-reused-request", sessionId: "pi-1", generation: 1,
      deliveryId: "reused-delivery", text: "old", images: [],
    });
    await oldStartedPromise;

    provider.sessions = [];
    await repository.refresh();
    provider.sessions = [terminalSession];
    await repository.refresh();

    const replacement = repository.chatAction({
      type: "send_chat", id: "new-reused-request", sessionId: "pi-1", generation: 1,
      deliveryId: "reused-delivery", text: "new", images: [],
    });
    await expect(replacement).resolves.toBeUndefined();
    expect(retainedDeliveries).toContain("reused-delivery");

    rejectOld(new Error("old provider failure"));
    await expect(old).resolves.toContain("changed");
    expect(clearCalls).toBe(0);
    expect(retainedDeliveries).toContain("reused-delivery");
  });

  it("does not let a deferred cancel mutate a reused session after 513 forgets", async () => {
    const provider = new FakeProvider();
    const terminalSession: DiscoveredProviderSession = {
      ...live,
      chatPath: "/tmp/pi-chat.jsonl",
      messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty",
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      } },
    };
    provider.sessions = [terminalSession];
    let releaseCancel!: () => void;
    let cancelStarted!: () => void;
    const started = new Promise<void>((resolve) => { cancelStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseCancel = resolve; });
    let cancelCalls = 0;
    let clearCalls = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      canCancel: () => true,
      cancel: async () => {
        cancelCalls += 1;
        if (cancelCalls === 1) {
          cancelStarted();
          await gate;
        }
      },
      clear: () => { clearCalls += 1; },
    });
    await repository.refresh();
    const message = {
      type: "cancel_chat" as const, id: "cancel-reused", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-reused",
    };
    const old = repository.chatAction(message);
    await started;

    provider.sessions = [];
    await repository.refresh();
    provider.sessions = Array.from({ length: 513 }, (_, index) => ({
      ...terminalSession, id: `cancel-unrelated-${index}`, chatPath: undefined,
    }));
    await repository.refresh();
    provider.sessions = [];
    await repository.refresh();
    provider.sessions = [terminalSession];
    await repository.refresh();

    releaseCancel();
    expect(await old).toContain("changed");
    expect(clearCalls).toBe(0);
    expect(await repository.chatAction(message)).toBeUndefined();
    expect(cancelCalls).toBe(2);
    expect(clearCalls).toBe(1);
  });

  it("deduplicates a replay after the original action response is lost", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let release!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let writes = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => { writes += 1; startedResolve(); await gate; },
    });
    await repository.refresh();
    const message = {
      type: "send_chat" as const, id: "lost-response", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-lost", text: "send once", images: [],
    };
    const first = repository.chatAction(message);
    await started;
    const replay = repository.chatAction(message);
    release();
    expect(await first).toBeUndefined();
    expect(await replay).toBeUndefined();
    expect(await repository.chatAction(message)).toBeUndefined();
    expect(writes).toBe(1);
  });

  it("rejects conflicting request and delivery identity reuse symmetrically", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let writes = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => { writes += 1; },
    });
    await repository.refresh();
    const base = {
      type: "send_chat" as const, sessionId: "pi-1", generation: 1,
      text: "send once", images: [],
    };
    expect(await repository.chatAction({ ...base, id: "request-one", deliveryId: "delivery-one" }))
      .toBeUndefined();
    // Exact replay is safe even after the provider call has completed.
    expect(await repository.chatAction({ ...base, id: "request-one", deliveryId: "delivery-one" }))
      .toBeUndefined();
    expect(await repository.chatAction({ ...base, id: "request-one", deliveryId: "delivery-two" }))
      .toContain("request ID");
    expect(await repository.chatAction({ ...base, id: "request-two", deliveryId: "delivery-one" }))
      .toContain("delivery ID");
    expect(writes).toBe(1);
  });

  it("does not let a future open or send generation poison the live chat scope", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...readyLive, chatPath: "/tmp/pi.jsonl", messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012", cwd: live.cwd,
      } } }];
    let writes = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({ focus: async () => undefined, send: async () => { writes += 1; } });
    await repository.refresh();

    // The authoritative initial scope is generation 1. A crafted future open
    // is rejected and cannot move the send generation forward.
    expect((await repository.chatPage("pi-1", undefined, undefined, 99)).capabilities.canSendText)
      .toBe(false);
    expect(await repository.chatAction({
      type: "send_chat", id: "future", sessionId: "pi-1", generation: 99,
      deliveryId: "future-delivery", text: "must not send", images: [],
    })).toContain("generation");
    expect(await repository.chatAction({
      type: "send_chat", id: "valid", sessionId: "pi-1", generation: 1,
      deliveryId: "valid-delivery", text: "send", images: [],
    })).toBeUndefined();
    expect(writes).toBe(1);
  });

  it("advances generation only through a bounded authoritative open transition", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...readyLive, chatPath: "/tmp/pi.jsonl", messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012", cwd: live.cwd,
      } } }];
    let writes = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({ focus: async () => undefined, send: async () => { writes += 1; } });
    await repository.refresh();
    expect((await repository.chatPage("pi-1", undefined, undefined, 2)).capabilities.canSendText)
      .toBe(true);
    expect(await repository.chatAction({
      type: "send_chat", id: "next", sessionId: "pi-1", generation: 2,
      deliveryId: "next-delivery", text: "send next", images: [],
    })).toBeUndefined();
    expect(writes).toBe(1);
    expect(await repository.chatAction({
      type: "send_chat", id: "old", sessionId: "pi-1", generation: 1,
      deliveryId: "old-delivery", text: "must not send", images: [],
    })).toContain("older");
  });

  it("forgets send reservations and results when a live session is removed", async () => {
    const provider = new FakeProvider();
    const terminalSession = {
      ...readyLive,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal" as const,
      controlTarget: { kind: "terminal" as const, target: {
        application: "Ghostty" as const,
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      } },
    };
    provider.sessions = [terminalSession];
    let writes = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({ focus: async () => undefined, send: async () => { writes += 1; } });
    await repository.refresh();
    const message = {
      type: "send_chat" as const, id: "reused-request", sessionId: "pi-1", generation: 1,
      deliveryId: "reused-delivery", text: "send again", images: [],
    };
    expect(await repository.chatAction(message)).toBeUndefined();
    provider.sessions = [];
    await repository.refresh();
    provider.sessions = [terminalSession];
    await repository.refresh();
    expect(await repository.chatAction(message)).toBeUndefined();
    expect(writes).toBe(2);
  });

  it("publishes only the live active delivery identity for Chat cancellation", async () => {
    const provider = new FakeProvider();
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    provider.sessions = [{
      ...live,
      chatPath: transcript.path,
      messageTransport: "codex_app_server",
      provider: "codex",
    }];
    const repository = new SessionRepository([provider]);
    let activeDelivery: string | undefined = "delivery-codex";
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      activeCancelDeliveryId: () => activeDelivery,
      canCancel: (_session, deliveryId) => deliveryId === activeDelivery,
    });
    try {
      await repository.refresh();
      expect((await repository.chatPage("pi-1")).capabilities).toMatchObject({
        canCancel: true,
        cancelDeliveryId: "delivery-codex",
      });

      activeDelivery = undefined;
      expect((await repository.chatPage("pi-1")).capabilities).toMatchObject({ canCancel: false });
      expect((await repository.chatPage("pi-1")).capabilities.cancelDeliveryId).toBeUndefined();
    } finally {
      transcript.remove();
    }
  });

  it("captures a terminal baseline and rechecks the latest canonical turn before cancel", async () => {
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: transcript.path,
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let sentEvidence: unknown;
    let active = false;
    let cancelCalls = 0;
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-08-23T00:00:00.000Z"),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async (...args) => { sentEvidence = args[4]; },
      reconcileChatPage: (_session, page) => {
        const users = page.items.filter((item) => item.kind === "user");
        active = users.at(-1)?.id === "after";
      },
      activeCancelDeliveryId: () => active ? "delivery-1" : undefined,
      canCancel: (_session, deliveryId) => active && deliveryId === "delivery-1",
      cancel: async () => { cancelCalls += 1; },
    });
    try {
      writeFileSync(transcript.path, `${piUserLine("before", "Same prompt")}\n`);
      await repository.refresh();
      expect(await repository.chatAction({
        type: "send_chat", id: "request-1", sessionId: "pi-1", generation: 1,
        deliveryId: "delivery-1", text: "Same prompt", images: [],
      })).toBeUndefined();
      expect(sentEvidence).toEqual({
        baselineUserEntryIds: ["before"],
        baselineComplete: true,
        submittedText: "Same prompt",
        requestId: "request-1",
        generation: 1,
        authoritativeComplete: true,
        submittedAt: "2026-08-23T00:00:00.000Z",
        baselineSourceTimestamp: "2026-08-23T00:00:00.000Z",
      });
      expect((await repository.chatPage("pi-1")).capabilities).toMatchObject({
        canCancel: false,
      });

      writeFileSync(transcript.path, `${piUserLine("before", "Same prompt")}\n${piUserLine("after", "Same prompt")}\n`);
      expect((await repository.chatPage("pi-1")).capabilities).toMatchObject({
        canCancel: true, cancelDeliveryId: "delivery-1",
      });

      // A later same-target turn must invalidate the old delivery before Escape.
      writeFileSync(transcript.path, `${piUserLine("before", "Same prompt")}\n${piUserLine("after", "Same prompt")}\n${piUserLine("external", "Other turn")}\n`);
      expect(await repository.chatAction({
        type: "cancel_chat", id: "cancel-1", sessionId: "pi-1", generation: 1,
        deliveryId: "delivery-1",
      })).toContain("unavailable");
      expect(cancelCalls).toBe(0);
    } finally {
      transcript.remove();
    }
  });

  it("reconciles native controls from authoritative lifecycle and target snapshots", async () => {
    const provider = new FakeProvider();
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    provider.sessions = [{
      ...live,
      chatPath: transcript.path,
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: { application: "Ghostty", tty: "ttys012", cwd: live.cwd },
      },
    }];
    const repository = new SessionRepository([provider]);
    const reconciled: DiscoveredProviderSession[] = [];
    const cleared: Array<{ sessionId: string; deliveryId?: string }> = [];
    const forgotten: string[] = [];
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      reconcile: (session) => { reconciled.push(structuredClone(session)); },
      clear: (sessionId, deliveryId) => { cleared.push({ sessionId, deliveryId }); },
      forget: (sessionId) => { forgotten.push(sessionId); },
    });
    try {
      await repository.refresh();
      expect(reconciled.at(-1)).toMatchObject({
        id: "pi-1", section: "working",
        controlTarget: { kind: "terminal", target: { tty: "ttys012" } },
      });

      provider.sessions[0] = { ...provider.sessions[0]!, section: "ready" };
      await repository.refresh();
      expect(reconciled.at(-1)?.section).toBe("ready");

      provider.sessions[0] = {
        ...provider.sessions[0]!,
        section: "working",
        controlTarget: {
          kind: "terminal",
          target: { application: "Ghostty", tty: "ttys013", cwd: live.cwd },
        },
      };
      await repository.refresh();
      expect(reconciled.at(-1)).toMatchObject({
        section: "working",
        controlTarget: { kind: "terminal", target: { tty: "ttys013" } },
      });

      const reconciledBeforePage = reconciled.length;
      await repository.chatPage("pi-1");
      expect(reconciled.length).toBe(reconciledBeforePage + 1);

      provider.sessions = [];
      await repository.refresh();
      expect(forgotten).toContain("pi-1");
      expect(cleared).not.toContainEqual({ sessionId: "pi-1" });
    } finally {
      transcript.remove();
    }
  });

  it("re-checks live send capabilities and section before dispatching crafted messages", async () => {
    const provider = new FakeProvider();
    const target = {
      kind: "terminal" as const,
      target: {
        application: "Ghostty" as const,
        pid: 42,
        processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
        tty: "ttys012",
        cwd: live.cwd,
      },
    };
    provider.sessions = [{
      ...readyLive, chatPath: "/tmp/pi.jsonl", messageTransport: "terminal", controlTarget: target,
    }];
    const repository = new SessionRepository([provider]);
    const sends: unknown[][] = [];
    repository.setControls({
      focus: async () => undefined,
      send: async (...args) => { sends.push(args); },
    });
    await repository.refresh();

    const validImage = {
      name: "pixel.png",
      mimeType: "image/png" as const,
      byteLength: 8,
      data: "iVBORw0KGgo=",
    };
    expect(await repository.chatAction({
      type: "send_chat", id: "send-working", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-working", text: "Continue", images: [],
    })).toBeUndefined();
    expect(sends).toHaveLength(1);

    const settleTurn = async (updatedAt: string) => {
      provider.sessions[0] = {
        ...provider.sessions[0]!, section: "working", turnState: "working", updatedAt,
      };
      await repository.refresh();
      provider.sessions[0] = {
        ...provider.sessions[0]!, section: "ready", turnState: "ready",
        updatedAt: new Date(Date.parse(updatedAt) + 1_000).toISOString(),
      };
      await repository.refresh();
    };
    await settleTurn("2026-08-23T00:00:01.000Z");

    for (const section of ["ready", "history"] as const) {
      provider.sessions[0] = {
        ...provider.sessions[0]!, section, turnState: "ready", conversationState: "open",
      };
      await repository.refresh();
      expect(await repository.chatAction({
        type: "send_chat", id: `send-${section}`, sessionId: "pi-1", generation: 1,
        deliveryId: `delivery-${section}`, text: "Continue", images: [],
      })).toBeUndefined();
      await settleTurn(section === "ready"
        ? "2026-08-23T00:00:02.000Z"
        : "2026-08-23T00:00:04.000Z");
    }

    provider.sessions[0] = {
      ...provider.sessions[0]!, section: "working", turnState: "ready", provider: "cursor",
    };
    await repository.refresh();
    expect(await repository.chatAction({
      type: "send_chat", id: "send-unsupported", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-unsupported", text: "Do not send", images: [],
    })).toContain("unavailable");

    provider.sessions[0] = {
      ...provider.sessions[0]!, provider: "claude_code", section: "ready", turnState: "ready",
      conversationState: "open", messageTransport: "terminal",
      controlTarget: { kind: "terminal", target: { ...target.target, application: "Terminal" } },
    };
    await repository.refresh();
    expect(await repository.chatAction({
      type: "send_chat", id: "send-image", sessionId: "pi-1", generation: 1,
      deliveryId: "delivery-image", text: "Do not send", images: [validImage],
    })).toContain("Image sending is unavailable");
    expect(sends).toHaveLength(3);
  });

  it("reports terminal chat as read only when the native helper is unavailable", async () => {
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      chatPath: transcript.path,
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    }];
    let available = false;
    let sends = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      isAvailable: () => available,
      focus: async () => undefined,
      send: async () => { sends += 1; },
    });
    try {
      await repository.refresh();
      expect((await repository.chatPage("pi-1")).capabilities).toMatchObject({
        canSendText: false,
        canSendImages: false,
        canCancel: false,
        readOnlyReason: "The native helper is unavailable. Terminal chat is read only until it recovers.",
      });
      expect(await repository.chatAction({
        type: "send_chat", id: "helper-down", sessionId: "pi-1", generation: 1,
        deliveryId: "delivery-helper-down", text: "must not write", images: [],
      })).toContain("native helper");
      expect(sends).toBe(0);

      available = true;
      expect((await repository.chatPage("pi-1")).capabilities.canSendText).toBe(true);
      available = false;
      expect(await repository.chatAction({
        type: "send_chat", id: "helper-disappeared", sessionId: "pi-1", generation: 1,
        deliveryId: "delivery-helper-disappeared", text: "must still not write", images: [],
      })).toContain("native helper");
      expect(sends).toBe(0);
    } finally {
      transcript.remove();
    }
  });

  it("demotes an opened Ready completion until the next Ready episode", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...live,
      section: "ready",
      subtitle: "Ready to continue",
      controlTarget: {
        kind: "terminal",
        target: { application: "Ghostty", tty: "ttys012", cwd: live.cwd },
      },
    }];
    const repository = new SessionRepository([provider]);
    repository.setControls({ focus: async () => undefined, send: async () => undefined });

    expect((await repository.refresh()).sessions[0]?.attentionTier).toBe("ready");

    expect(await repository.focusSession("pi-1")).toBeUndefined();
    expect(repository.current().sessions[0]?.attentionTier).toBe("acknowledged_ready");

    provider.sessions[0] = { ...provider.sessions[0]!, section: "working" };
    expect((await repository.refresh()).sessions[0]?.attentionTier).toBe("working");
    provider.sessions[0] = { ...provider.sessions[0]!, section: "ready" };
    expect((await repository.refresh()).sessions[0]?.attentionTier).toBe("ready");
  });

  it("keeps a completion unopened when owner focus fails", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...readyLive, controlTarget: { kind: "application", target: { pid: 42 } } }];
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => { throw new Error("The session could not be focused."); },
      send: async () => undefined,
    });
    await repository.refresh();

    expect(await repository.focusSession("pi-1")).toBe("The session could not be focused.");
    expect(repository.current().sessions[0]?.attentionTier).toBe("ready");
  });

  it.each([true, false])("recognizes a later completion without observing Working (turn identity: %s)", async (hasTurnID) => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...readyLive, ...(hasTurnID ? { turnId: "first" } : {}) }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();
    repository.acknowledgeReady("pi-1");
    expect(repository.current().sessions[0]?.attentionTier).toBe("acknowledged_ready");

    // A title/route refresh is not another completion when its turn is known.
    provider.sessions[0] = { ...provider.sessions[0]!, title: "Renamed", canOpenOwner: false };
    expect((await repository.refresh()).sessions[0]?.attentionTier).toBe("acknowledged_ready");
    provider.sessions[0] = {
      ...provider.sessions[0]!,
      ...(hasTurnID ? { turnId: "second" } : {}),
      updatedAt: "2026-08-22T09:00:00.000Z",
    };
    expect((await repository.refresh()).sessions[0]?.attentionTier).toBe("ready");
  });

  it("does not acknowledge a newer completion when an older focus finishes", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive, turnId: "first", controlTarget: { kind: "application", target: { pid: 42 } },
    }];
    const repository = new SessionRepository([provider]);
    const focused = Promise.withResolvers<void>();
    repository.setControls({ focus: () => focused.promise, send: async () => undefined });
    await repository.refresh();
    const opening = repository.focusSession("pi-1");
    provider.sessions[0] = { ...provider.sessions[0]!, turnId: "second", updatedAt: "2026-08-22T09:00:00.000Z" };
    await repository.refresh();
    focused.resolve();

    expect(await opening).toBeUndefined();
    expect(repository.current().sessions[0]?.attentionTier).toBe("ready");
  });

  it("lets an authoritative host replace a duplicate provider row", async () => {
    const pi = new FakeProvider();
    pi.sessions = [{
      ...live,
      chatPath: "/tmp/pi.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: { application: "Ghostty", tty: "ttys012", cwd: live.cwd },
      },
    }];
    const zed: ProviderAdapter = {
      id: "zed",
      async discover() {
        return [{
          ...live,
          title: "Zed-owned title",
          owner: "Zed",
          authority: 2,
          controlTarget: {
            kind: "application",
            target: { pid: 52, bundleIdentifier: "dev.zed.Zed" },
          },
        }];
      },
    };
    const repository = new SessionRepository([pi, zed]);

    const snapshot = await repository.refresh();

    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]?.title).toBe("Zed-owned title");
    expect(snapshot.sessions[0]?.owner).toBe("Zed");
    expect(repository.chatRecord("pi-1")).toMatchObject({
      owner: "Zed",
      controlTarget: {
        kind: "application",
        target: { pid: 52, bundleIdentifier: "dev.zed.Zed" },
      },
    });
    expect(repository.chatRecord("pi-1")?.messageTransport).toBeUndefined();
  });

  it("reserves a terminal next turn before concurrent sends can queue", async () => {
    const terminalSession: DiscoveredProviderSession = {
      ...live,
      id: "terminal-send-race",
      section: "ready",
      turnState: "ready",
      conversationState: "open",
      updatedAt: "2026-08-23T00:00:00.000Z",
      chatPath: "/tmp/terminal-send-race.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 42,
          processStartToken: processInstanceToken(42, "2026-08-23T00:00:00.000Z"),
          tty: "ttys012",
          cwd: live.cwd,
        },
      },
    };
    const provider = new FakeProvider();
    provider.sessions = [terminalSession];
    let releaseSend!: () => void;
    let sendStarted!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    const sendStartedPromise = new Promise<void>((resolve) => { sendStarted = resolve; });
    let sends = 0;
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => ({
        ...testChatPage("terminal-baseline"),
        sessionId: terminalSession.id,
      }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => {
        sends += 1;
        sendStarted();
        await sendGate;
      },
    });

    await repository.refresh();
    const first = repository.chatAction({
      type: "send_chat", id: "terminal-race-first", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-race-delivery-first", text: "first", images: [],
    });
    await sendStartedPromise;

    expect(repository.current().sessions[0]).toMatchObject({
      id: terminalSession.id,
      section: "working",
      sessionState: { turn: "working", route: "waiting", unavailableReason: "turn_in_progress" },
    });
    expect((await repository.chatPage(terminalSession.id)).capabilities).toMatchObject({
      canSendText: false,
      unavailableReason: "turn_in_progress",
    });

    await expect(repository.chatAction({
      type: "send_chat", id: "terminal-race-second", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-race-delivery-second", text: "second", images: [],
    })).resolves.toContain("Wait for this turn to finish");
    expect(sends).toBe(1);

    releaseSend();
    await expect(first).resolves.toBeUndefined();

    provider.sessions = [{
      ...terminalSession,
      section: "ready",
      turnState: "ready",
      updatedAt: "2026-08-23T00:00:01.000Z",
    }];
    // A transcript timestamp can advance before the provider exposes the
    // post-send Working boundary. Raw Ready metadata must not reopen Send.
    expect((await repository.refresh()).sessions[0]).toMatchObject({
      section: "working",
      sessionState: { turn: "working", route: "waiting", unavailableReason: "turn_in_progress" },
    });
    await expect(repository.chatAction({
      type: "send_chat", id: "terminal-race-stale-ready", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-race-delivery-stale-ready", text: "stale", images: [],
    })).resolves.toContain("Wait for this turn to finish");
    expect(sends).toBe(1);

    provider.sessions = [{
      ...terminalSession,
      section: "working",
      turnState: "working",
      updatedAt: "2026-08-23T00:00:02.000Z",
    }];
    expect((await repository.refresh()).sessions[0]).toMatchObject({
      section: "working",
      sessionState: { turn: "working", route: "waiting", unavailableReason: "turn_in_progress" },
    });

    provider.sessions = [{
      ...terminalSession,
      section: "ready",
      turnState: "ready",
      updatedAt: "2026-08-23T00:00:03.000Z",
    }];
    expect((await repository.refresh()).sessions[0]).toMatchObject({
      section: "ready",
      sessionState: { turn: "ready", route: "available" },
    });
    await expect(repository.chatAction({
      type: "send_chat", id: "terminal-race-third", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-race-delivery-third", text: "third", images: [],
    })).resolves.toBeUndefined();
    expect(sends).toBe(2);
  });

  it("does not settle from a cached Working row after an older Ready hook", async () => {
    const terminalSession: DiscoveredProviderSession = {
      ...live,
      id: "terminal-cached-working",
      section: "working",
      turnState: "working",
      conversationState: "open",
      updatedAt: "2026-08-23T00:00:00.000Z",
      chatPath: "/tmp/terminal-cached-working.jsonl",
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: {
          application: "Ghostty",
          pid: 43,
          processStartToken: processInstanceToken(43, "2026-08-23T00:00:00.000Z"),
          tty: "ttys013",
          cwd: live.cwd,
        },
      },
    };
    let failProviderDiscovery = false;
    let providerSession = terminalSession;
    const provider: ProviderAdapter = {
      id: "pi",
      discover: async () => {
        if (failProviderDiscovery) throw new Error("simulated provider outage");
        return [structuredClone(providerSession)];
      },
    };
    const unrelatedProvider: ProviderAdapter = {
      id: "zed",
      discover: async () => [{
        ...readyLive,
        id: "unrelated-zed-session",
        provider: "zed",
        owner: "Zed",
      }],
    };
    let sends = 0;
    const repository = new SessionRepository([provider, unrelatedProvider], {
      chatPageReader: async () => ({
        ...testChatPage("terminal-cached-working-baseline"),
        sessionId: terminalSession.id,
      }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
    });

    await repository.refresh();
    // This Ready boundary predates the send. It makes the raw cached Working
    // row look continuable, but it cannot prove the next turn's lifecycle.
    repository.applyHook({
      sessionId: terminalSession.id,
      cwd: terminalSession.cwd,
      provider: "pi",
      event: "Stop",
      status: "idle",
      receivedAt: "2026-08-23T00:00:01.000Z",
      pid: 43,
      tty: "ttys013",
    });
    expect(repository.current().sessions[0]).toMatchObject({
      id: terminalSession.id,
      section: "ready",
      sessionState: { turn: "ready", route: "available" },
    });

    await expect(repository.chatAction({
      type: "send_chat", id: "terminal-cached-working-send", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-cached-working-delivery", text: "first", images: [],
    })).resolves.toBeUndefined();
    expect(sends).toBe(1);

    // A first fresh raw Ready refresh still has no post-admission Working
    // boundary. The stale cached Working row must not count as that boundary.
    providerSession = {
      ...terminalSession,
      section: "ready",
      turnState: "ready",
      updatedAt: "2026-08-23T00:00:02.000Z",
    };
    // A failed target-provider discovery must not consume the unrelated
    // provider's successful refresh as lifecycle evidence for this turn.
    failProviderDiscovery = true;
    expect((await repository.refresh()).sessions.find(({ id }) => id === terminalSession.id)).toMatchObject({
      section: "working",
      sessionState: { turn: "working", route: "waiting", unavailableReason: "turn_in_progress" },
    });
    failProviderDiscovery = false;
    expect((await repository.refresh()).sessions.find(({ id }) => id === terminalSession.id)).toMatchObject({
      section: "working",
      sessionState: { turn: "working", route: "waiting", unavailableReason: "turn_in_progress" },
    });
    await expect(repository.chatAction({
      type: "send_chat", id: "terminal-cached-working-second", sessionId: terminalSession.id,
      generation: 1, deliveryId: "terminal-cached-working-second-delivery", text: "second", images: [],
    })).resolves.toContain("Wait for this turn to finish");
    expect(sends).toBe(1);
  });

  it("opens Codex Chat read-only without acquiring or releasing a writer", async () => {
    const sessionId = "codex-chat-read-only-open";
    const session: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-chat-read-only-open.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
      resolve: async (id) => id === sessionId ? structuredClone(session) : undefined,
    };
    let statusReads = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      codexRouteStatus: () => {
        statusReads += 1;
        return { routeState: "unavailable", unavailableReason: "provider_unavailable" };
      },
    });
    await repository.refresh();

    await expect(repository.chatOpened(sessionId, "lease-A")).resolves.toBeUndefined();
    expect(statusReads).toBe(0);
    await expect(repository.chatRetry(sessionId)).resolves.toBeUndefined();
    // Retry performs a read-only live probe before the exact provider read so
    // a closing native child cannot be mistaken for a released route.
    expect(statusReads).toBe(1);
    repository.chatClosed(sessionId, "lease-A");
    expect(statusReads).toBe(1);
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      sessionState: { route: "available", routeOwnership: "unverified" },
    });
  });

  it("keeps a fast completed Codex send Ready after the send acknowledgement", async () => {
    const sessionId = "codex-fast-complete-projection";
    const session: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-fast-complete-projection.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
    };
    let sends = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
      codexRouteStatus: () => ({ routeState: "available", turnState: "ready" }),
    });
    await repository.refresh();

    await expect(repository.chatAction({
      type: "send_chat", id: "fast-complete-request", sessionId, generation: 1,
      deliveryId: "fast-complete-delivery", text: "already completed", images: [],
    })).resolves.toBeUndefined();
    expect(sends).toBe(1);
    expect(repository.chatRecord(sessionId)).toMatchObject({
      section: "ready", turnState: "ready", routeState: "available",
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      sessionState: { turn: "ready", route: "available" },
    });
  });

  it("preserves a closing terminal probe and restores tentative readiness after release", async () => {
    const sessionId = "codex-fast-complete-release-pending";
    const session: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-fast-complete-release-pending.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    let routeProbe: SessionRouteProbeResult = {
      routeState: "unavailable",
      unavailableReason: "provider_unavailable",
      routeOwnership: "unverified",
      releasePending: true,
      turnState: "ready",
      turnId: "turn-fast",
      confirmedTerminal: true,
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
      resolve: async (id) => id === sessionId ? structuredClone(session) : undefined,
    };
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      codexRouteStatus: () => routeProbe,
    });
    await repository.refresh();

    await expect(repository.chatAction({
      type: "send_chat", id: "fast-release-request", sessionId, generation: 1,
      deliveryId: "fast-release-delivery", text: "finish", images: [],
    })).resolves.toBeUndefined();
    expect(repository.chatRecord(sessionId)).toMatchObject({
      section: "ready", turnState: "ready", routeState: "unavailable",
      routeOwnership: "unverified", releasePending: true, turnId: "turn-fast",
      confirmedTerminal: true,
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      sessionState: { turn: "ready", route: "unavailable", unavailableReason: "provider_unavailable" },
    });

    await expect(repository.chatOpened(sessionId, "release-retry-lease")).resolves.toBeUndefined();
    await expect(repository.chatRetry(sessionId)).resolves.toBe(
      "The Codex route is still closing. Retry after it settles.",
    );
    expect(repository.chatRecord(sessionId)).toMatchObject({
      routeState: "unavailable", releasePending: true, confirmedTerminal: true,
      turnId: "turn-fast",
    });

    // The provider child has now exited. The exact read can restore a
    // tentative route, but it must remain unverified until the next Send.
    routeProbe = {
      routeState: "available", routeOwnership: "unverified",
      turnState: "ready", turnId: "turn-fast", confirmedTerminal: true,
    };
    await repository.refresh();
    expect(repository.chatRecord(sessionId)).toMatchObject({
      section: "ready", turnState: "ready", routeState: "available",
      routeOwnership: "unverified",
    });
    expect(repository.chatRecord(sessionId)).not.toHaveProperty("releasePending");
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      sessionState: { turn: "ready", route: "available", routeOwnership: "unverified" },
    });
    repository.chatClosed(sessionId, "release-retry-lease");
  });

  it("recovers an uncertain Codex route only from exact ready evidence", async () => {
    const sessionId = "codex-explicit-route-recovery";
    const base: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-explicit-route-recovery.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };

    const runCase = async (
      lifecycle: Pick<DiscoveredProviderSession, "turnState"> & { turnId?: string },
      expectedError?: string,
      expectedRecoveryCalls = 0,
    ): Promise<void> => {
      const routeProbe: SessionRouteProbeResult = {
        routeState: "unavailable", unavailableReason: "provider_unavailable",
        turnState: "working", turnId: "turn-lost",
      };
      let recoveryCalls = 0;
      let resolveCount = 0;
      const provider: ProviderAdapter = {
        id: "codex",
        discover: async () => [structuredClone(base)],
        resolve: async (id) => {
          if (id !== sessionId) return undefined;
          resolveCount += 1;
          // The opened page and initial Send both observe the pre-loss ready
          // state. Retry gets the fresh lifecycle result under test.
          const initialLifecycle = { turnState: "ready" as const, turnId: "turn-lost" };
          return {
            ...structuredClone(base),
            ...(resolveCount <= 2 ? initialLifecycle : lifecycle),
            routeState: "available",
            routeOwnership: "unverified",
          };
        },
      };
      const repository = new SessionRepository([provider]);
      repository.setControls({
        focus: async () => undefined,
        send: async () => undefined,
        codexRouteStatus: () => routeProbe,
        recoverCodexRoute: () => {
          recoveryCalls += 1;
          return {
            recovered: true,
            probe: {
              routeState: "available",
              routeOwnership: "unverified",
              turnState: "ready",
              turnId: "turn-lost",
              confirmedTerminal: true,
            },
          };
        },
      });
      await repository.refresh();
      await expect(repository.chatOpened(sessionId, `lease-${lifecycle.turnState}-${lifecycle.turnId ?? "missing"}`))
        .resolves.toBeUndefined();
      expect(repository.chatRecord(sessionId)).toMatchObject({
        routeState: "available", turnState: "ready", turnId: "turn-lost",
      });
      const sendResult = await repository.chatAction({
        type: "send_chat", id: `recovery-send-${lifecycle.turnState}-${lifecycle.turnId ?? "missing"}`,
        sessionId, generation: 1, deliveryId: `recovery-delivery-${lifecycle.turnState}-${lifecycle.turnId ?? "missing"}`,
        text: "may have started", images: [],
      });
      expect(sendResult).toBeUndefined();
      const retry = await repository.chatRetry(sessionId);
      if (expectedError) expect(retry).toContain(expectedError);
      else expect(retry).toBeUndefined();
      expect(recoveryCalls).toBe(expectedRecoveryCalls);
      if (expectedError) {
        expect(repository.chatRecord(sessionId)).toMatchObject({
          routeState: "unavailable", routeUnavailableReason: "provider_unavailable",
          turnState: "working", turnId: "turn-lost",
        });
      } else {
        expect(repository.chatRecord(sessionId)).toMatchObject({
          routeState: "available", routeOwnership: "unverified",
          turnState: "ready", turnId: "turn-lost",
        });
      }
      repository.chatClosed(sessionId, `lease-${lifecycle.turnState}-${lifecycle.turnId ?? "missing"}`);
    };

    await runCase({ turnState: "ready", turnId: "turn-lost" }, undefined, 1);
    await runCase({ turnState: "working", turnId: "turn-lost" }, "has not confirmed", 0);
    await runCase({ turnState: "ready", turnId: "turn-other" }, "different turn identity", 0);
    await runCase({ turnState: "ready" }, "exact identity", 0);
  });

  it("keeps a lost Codex send unavailable instead of allowing an automatic retry", async () => {
    const sessionId = "codex-uncertain-send";
    const session: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-uncertain-send.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
    };
    let routeProbe: SessionRouteProbeResult = {
      routeState: "unavailable", unavailableReason: "provider_unavailable",
      turnState: "working", turnId: "turn-uncertain",
    };
    let sends = 0;
    const repository = new SessionRepository([provider]);
    repository.setControls({
      focus: async () => undefined,
      send: async () => { sends += 1; },
      codexRouteStatus: () => routeProbe,
    });
    await repository.refresh();

    await expect(repository.chatAction({
      type: "send_chat", id: "uncertain-request", sessionId, generation: 1,
      deliveryId: "uncertain-delivery", text: "may have started", images: [],
    })).resolves.toBeUndefined();
    expect(repository.chatRecord(sessionId)).toMatchObject({
      section: "working", turnState: "working", routeState: "unavailable",
      routeUnavailableReason: "provider_unavailable", turnId: "turn-uncertain",
    });
    expect(repository.current().sessions.find(({ id }) => id === sessionId)).toMatchObject({
      sessionState: { route: "unavailable", unavailableReason: "provider_unavailable" },
    });

    routeProbe = { routeState: "available", turnState: "ready" };
    await expect(repository.chatAction({
      type: "send_chat", id: "uncertain-retry", sessionId, generation: 1,
      deliveryId: "uncertain-retry-delivery", text: "must wait", images: [],
    })).resolves.toContain("unavailable");
    expect(sends).toBe(1);
  });

  it("retains a native user identity after many tool items arrive", async () => {
    const sessionId = "codex-user-identity-retention";
    const session: DiscoveredProviderSession = {
      ...readyLive,
      id: sessionId,
      provider: "codex",
      owner: "Codex",
      routeState: "available",
      routeOwnership: "unverified",
      conversationState: "open",
      chatPath: "/tmp/codex-user-identity-retention.jsonl",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${sessionId}` },
    };
    const provider: ProviderAdapter = {
      id: "codex",
      discover: async () => [structuredClone(session)],
    };
    let emit!: (event: CodexRouteEvent) => void;
    const repository = new SessionRepository([provider], {
      chatPageReader: async () => ({
        type: "chat_page", sessionId, items: [{
          id: "native-user", kind: "user", text: "Continue", images: [],
        }], hasMoreBefore: false,
        transcriptEvidence: { authoritative: true, complete: true },
        capabilities: { canSendText: true, canSendImages: true, canCancel: false, canApprove: false, canAnswer: false },
        pendingAction: null,
      }),
    });
    repository.setControls({
      focus: async () => undefined,
      send: async () => undefined,
      subscribeCodexRouteEvents: (listener) => {
        emit = listener;
        return () => undefined;
      },
    });
    await repository.refresh();
    emit({
      type: "item_started", threadId: sessionId, turnId: "turn-identity",
      itemId: "native-user", itemType: "userMessage", deliveryId: "delivery-identity",
    });
    for (let index = 0; index < 128; index += 1) {
      emit({
        type: "item_started", threadId: sessionId, turnId: "turn-identity",
        itemId: `tool-${index}`, itemType: "commandExecution", deliveryId: `delivery-tool-${index}`,
      });
    }

    await expect(repository.chatPage(sessionId)).resolves.toMatchObject({
      items: [{
        id: "native-user", deliveryId: "delivery-identity", providerMessageId: "native-user",
      }],
    });
  });

});

function heartbeat(overrides: Partial<HookSessionEvent> = {}): HookSessionEvent {
  return {
    sessionId: "pi-1",
    cwd: live.cwd,
    provider: "pi",
    event: "SessionHeartbeat",
    status: "alive",
    receivedAt: "2026-08-22T08:01:00.000Z",
    pid: 43,
    tty: "ttys001",
    ...overrides,
  };
}

function testChatPage(
  id: string,
  evidence: Partial<NonNullable<ChatPage["transcriptEvidence"]>> = {},
): ChatPage {
  return {
    type: "chat_page",
    sessionId: "pi-1",
    items: [{
      id,
      kind: "user",
      text: id,
      images: [],
    }],
    hasMoreBefore: false,
    transcriptEvidence: {
      authoritative: false,
      complete: false,
      ...evidence,
    },
    capabilities: {
      canSendText: true,
      canSendImages: true,
      canCancel: true,
      canApprove: false,
      canAnswer: false,
    },
    pendingAction: null,
  };
}

function piUserLine(id: string, text: string): string {
  return JSON.stringify({
    type: "message",
    id,
    timestamp: "2026-08-23T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

function temporaryTranscript(modifiedAt: string): { path: string; remove(): void } {
  const directory = mkdtempSync(path.join(tmpdir(), "agent-visor-heartbeat-"));
  const transcriptPath = path.join(directory, "session.jsonl");
  writeFileSync(transcriptPath, "{}\n");
  const date = new Date(modifiedAt);
  utimesSync(transcriptPath, date, date);
  return {
    path: transcriptPath,
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}
