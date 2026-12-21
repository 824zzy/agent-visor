import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SessionRepository,
  type DiscoveredProviderSession,
  type HookSessionEvent,
  type ProviderAdapter,
} from "./sessions.js";
import {
  TRANSCRIPT_STALE_CEILING_MS,
  sessionPresenceProjection,
  sessionSnapshotSchema,
  type NativeHelperGhosttyResumeDispatch,
} from "@agent-visor/protocol";
import { processInstanceToken } from "./providers/shared.js";
import { FakeNativeHelper, NativeHelperRequestError } from "./native-helper.js";
import { NativeSessionControls } from "./session-controls.js";
import { menuPresentation } from "./menu.js";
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
      transcriptPath: transcriptPath,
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
      transcriptPath: transcriptPath,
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
      transcriptPath: transcriptPath,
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
      transcriptPath: transcriptPath,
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
        transcriptPath: transcriptPath,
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
      sessionClass: "terminal" as const,
      transcriptPath: "/Users/me/.codex/sessions/44444444-4444-4444-8444-444444444444.jsonl",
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

  it("keeps an ambient lifecycle update while another opened session is resolving", async () => {
    const observedAt = "2026-10-30T20:00:00.000Z";
    const ambient: DiscoveredProviderSession = {
      ...readyLive, id: "codex-ambient-during-exact", provider: "codex", owner: "Codex",
      codexLifecycle: { phase: "ready", observedAt, turnId: "ambient-1" },
    };
    const opened: DiscoveredProviderSession = {
      ...ambient, id: "codex-unrelated-opened",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 4_201, processStartToken: processInstanceToken(4_201, "2026-10-30T19:00:00.000Z"),
        tty: "ttys4201", cwd: ambient.cwd,
      } },
    };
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
    repository.setControls({ focus: async () => undefined });
    await repository.refresh();
    // An exact focus stores the session in the opened-record cache that each
    // refresh re-resolves independently of the ambient catalog.
    expect(await repository.focusSession(opened.id)).toBeUndefined();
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
      transcriptPath: transcriptPath,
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
    });
    try {
      await repository.refresh();

      current = makeSession(secondID);
      authority = "unavailable";
      const snapshot = await repository.refresh();

      expect(snapshot.sessions.map(({ id }) => id)).toEqual([secondID]);
      expect(repository.historyPage().sessions).toEqual([]);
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
      restarted.setControls(new NativeSessionControls(new FakeNativeHelper(), openURL));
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

  it("does not retain History for an empty transcript file", async () => {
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
      transcriptPath: transcriptPath,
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

  it("opens a Codex conversation through its exact owner URL", async () => {
    const id = "unowned-pill-focus";
    const record: DiscoveredProviderSession = {
      ...readyLive, id, provider: "codex", owner: "Codex",
      messageTransport: "codex_app_server",
      controlTarget: { kind: "url", url: `codex://threads/${id}` },
    };
    const openURL = vi.fn(async () => undefined);
    const controls = new NativeSessionControls(new FakeNativeHelper(), openURL);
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
        cwd: directory, transcriptPath: transcriptPath,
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

  it("preserves the last provider snapshot after a transient read failure", async () => {
    const provider = new FakeProvider();
    const repository = new SessionRepository([provider]);
    const first = await repository.refresh();
    provider.discover = async () => { throw new Error("mid-write read"); };

    expect(await repository.refresh()).toEqual(first);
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

  it("returns only accepted exact Ghostty Pi restoration candidates", async () => {
    const transcript = temporaryTranscript("2026-08-22T08:00:00.000Z");
    const cwd = path.dirname(transcript.path);
    try {
      const provider = new FakeProvider();
      provider.sessions = [{
        ...live,
        cwd,
        transcriptPath: transcript.path,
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
        transcriptPath: transcript.path,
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
      transcriptPath: transcript.path,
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
        transcriptPath: transcript.path,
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
        transcriptPath: transcript.path,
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
        ...readyLive, id: "claude-1", provider: "claude_code", owner: "Cursor", transcriptPath: transcript,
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

    expect(repository.pendingAction("claude-1")).toEqual({
      type: "question",
      toolUseId: "question-1",
      questions: [{
        id: "Which strategy?",
        question: "Which strategy?",
        choices: ["Minimal", "Complete"],
        multiple: false,
      }],
    });
    expect(await repository.respondToPendingAction({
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

  it("rejects a pending-action response while presence is unavailable", async () => {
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
      transcriptPath: "/tmp/unknown-presence.jsonl",
    }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    await expect(repository.respondToPendingAction({
      sessionId: "pi-1", toolUseId: "unknown-question", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBe("Responses are unavailable while this session's status is unavailable.");
  });

  it("rejects a notification response for an automation session that was never opened", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{ ...live, sessionClass: "automation", turnState: "needs_you" }];
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    await expect(repository.respondToPendingAction({
      sessionId: "pi-1", toolUseId: "automation-question", decision: "allow",
    })).resolves.toBe("Automation sessions are read only.");
  });

  it("applies the unavailable response guard to a legacy row projected by a mixed snapshot", async () => {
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
        transcriptPath: "/tmp/legacy-visible.jsonl",
        presence: undefined,
      },
    ];
    const repository = new SessionRepository([provider]);
    await repository.refresh();

    const projected = sessionPresenceProjection(repository.current().sessions).sessions;
    expect(projected.find(({ id }) => id === "legacy-visible")?.presence)
      .toMatchObject({ state: "unknown", evidence: "unavailable" });
    await expect(repository.respondToPendingAction({
      sessionId: "legacy-visible", toolUseId: "legacy-question", decision: "answer", answers: { continue: "Yes" },
    })).resolves.toBe("Responses are unavailable while this session's status is unavailable.");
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
    expect(await repository.respondToPendingAction({ sessionId: "a",
      toolUseId: "same", decision: "answer", answers: { Pick: "yes" } })).toBeUndefined();
    expect(answers).toEqual(["a"]);
    expect(repository.pendingAction("b")?.type).toBe("question");
    // A question whose responder disconnected stays visible without response authority.
    repository.applyHook(event("disconnected"));
    expect(repository.pendingAction("disconnected")).toMatchObject({ type: "question", responseAvailable: false });
    expect(await repository.respondToPendingAction({ sessionId: "disconnected",
      toolUseId: "same", decision: "answer", answers: { Pick: "yes" } })).toBe("This action is no longer waiting for a response.");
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
      transcriptPath: "/tmp/codex-fast-overlay.jsonl",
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

  it("does not let a late exact Codex refresh overwrite a newer opened-session lifecycle update", async () => {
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
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 4_202, processStartToken: processInstanceToken(4_202, "2026-10-30T19:00:00.000Z"),
        tty: "ttys4202", cwd: readyLive.cwd,
      } },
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
    repository.setControls({ focus: async () => undefined });
    await repository.refresh();
    // Exact focus records the session in the opened cache that refresh re-resolves.
    expect(await repository.focusSession(sessionId)).toBeUndefined();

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
      transcriptPath: transcript.path,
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
      wrongBoot.setControls({ focus: async () => undefined });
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
      ended.setControls({ focus: async () => undefined });
      await ended.refresh();
      expect(await ended.focusSession("pi-1")).toBe("Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.");
    } finally {
      transcript.remove();
    }
  });

  it("routes focus through provider-owned control metadata", async () => {
    const provider = new FakeProvider();
    provider.sessions = [{
      ...readyLive,
      transcriptPath: "/tmp/pi.jsonl",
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
    });
    await repository.refresh();

    expect(await repository.focusSession("pi-1")).toBeUndefined();
    expect(calls).toEqual(["focus:pi-1"]);
  });

  it("reconciles native controls from authoritative lifecycle and target snapshots", async () => {
    const provider = new FakeProvider();
    const transcript = temporaryTranscript("2026-08-23T00:00:00.000Z");
    provider.sessions = [{
      ...live,
      transcriptPath: transcript.path,
      messageTransport: "terminal",
      controlTarget: {
        kind: "terminal",
        target: { application: "Ghostty", tty: "ttys012", cwd: live.cwd },
      },
    }];
    const repository = new SessionRepository([provider]);
    const reconciled: DiscoveredProviderSession[] = [];
    const forgotten: string[] = [];
    repository.setControls({
      focus: async () => undefined,
      reconcile: (session) => { reconciled.push(structuredClone(session)); },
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

      provider.sessions = [];
      await repository.refresh();
      expect(forgotten).toContain("pi-1");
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
    repository.setControls({ focus: async () => undefined });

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
    repository.setControls({ focus: () => focused.promise });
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
      transcriptPath: "/tmp/pi.jsonl",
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
    expect(repository.transcriptRecord("pi-1")).toMatchObject({
      owner: "Zed",
      controlTarget: {
        kind: "application",
        target: { pid: 52, bundleIdentifier: "dev.zed.Zed" },
      },
    });
    expect(repository.transcriptRecord("pi-1")?.messageTransport).toBeUndefined();
  });

  it("omits project and cwd for workspace-less sessions while preserving single and multi-folder labels", async () => {
    const provider: ProviderAdapter = {
      id: "pi",
      async discover() {
        return [
          {
            id: "personal-1",
            provider: "pi",
            title: "Personal Q&A",
            subtitle: "Ready to continue",
            owner: "Pi",
            section: "ready",
            turnState: "ready",
            updatedAt: "2026-08-22T08:02:00.000Z",
            canOpenOwner: true,
          },
          {
            id: "single-folder-1",
            provider: "pi",
            title: "Single repo",
            subtitle: "Working",
            cwd: "/Users/me/Codes/agent-visor",
            owner: "Pi",
            section: "working",
            turnState: "working",
            updatedAt: "2026-08-22T08:01:00.000Z",
            canOpenOwner: true,
          },
          {
            id: "multi-folder-1",
            provider: "pi",
            title: "Multi repo",
            subtitle: "Working",
            project: "agent-visor +1",
            cwd: "/Users/me/Codes/agent-visor",
            owner: "Pi",
            section: "working",
            turnState: "working",
            updatedAt: "2026-08-22T08:00:00.000Z",
            canOpenOwner: true,
          },
        ];
      },
    };
    const repository = new SessionRepository([provider]);

    const snapshot = await repository.refresh();

    expect(sessionSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    const personal = snapshot.sessions.find((session) => session.id === "personal-1");
    expect(personal).toBeDefined();
    expect("project" in personal!).toBe(false);
    expect("cwd" in personal!).toBe(false);
    expect(snapshot.sessions.find((session) => session.id === "single-folder-1")).toMatchObject({
      project: "agent-visor",
      cwd: "/Users/me/Codes/agent-visor",
    });
    expect(snapshot.sessions.find((session) => session.id === "multi-folder-1")).toMatchObject({
      project: "agent-visor +1",
      cwd: "/Users/me/Codes/agent-visor",
    });
  });

  it("strips runningAgents and clears stale running-agents subtitles when a provider outage marks sessions unavailable", async () => {
    let failDiscovery = false;
    const provider: ProviderAdapter = {
      id: "claude_code",
      async discover() {
        if (failDiscovery) throw new Error("Temporary discovery failure");
        return [{
          ...live,
          id: "outage-main-ready",
          title: "Waiting on subagents",
          subtitle: "Main ready · 2 agents running · explorer",
          section: "working",
          turnState: "working",
          runningAgents: { count: 2, description: "explorer", mainReady: true },
          presence: { state: "open", evidence: "frontend", observedAt: "2026-08-22T08:00:00.000Z" },
        }];
      },
    };
    const repository = new SessionRepository([provider], {
      now: () => new Date("2026-08-22T08:00:10.000Z"),
    });
    const initial = await repository.refresh();
    expect(initial.sessions[0]).toMatchObject({
      lifecycleStatus: "working",
      subtitle: "Main ready · 2 agents running · explorer",
      runningAgents: { count: 2, description: "explorer", mainReady: true },
    });

    failDiscovery = true;
    const unavailable = await repository.refresh();
    expect(unavailable.sessions[0]).toMatchObject({
      id: "outage-main-ready",
      lifecycleStatus: "unavailable",
      presence: { state: "unknown", evidence: "unavailable" },
      subtitle: "",
    });
    expect(unavailable.sessions[0]?.runningAgents).toBeUndefined();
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
