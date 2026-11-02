import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  sessionPresencePresentation,
  type SessionSnapshot,
} from "@agent-visor/protocol";
import { alfredResults } from "./alfred.js";
import { menuPresentation } from "./menu.js";
import { SessionRepository, type DiscoveredProviderSession } from "./sessions.js";
import { selectSessions } from "../../app/src/session-groups.js";

const discovered = (
  id: string,
  presence: NonNullable<DiscoveredProviderSession["presence"]>,
  turn: "ready" | "working",
): DiscoveredProviderSession => ({
  id,
  provider: "claude_code",
  title: id,
  subtitle: turn === "ready" ? "Ready to continue" : "Claude Code is working",
  cwd: "/tmp/agent-visor",
  owner: "Ghostty",
  section: turn,
  updatedAt: "2026-10-26T10:00:00.000Z",
  canOpenOwner: true,
  canEnterChat: true,
  sessionClass: "terminal",
  ambientEligible: true,
  presence,
  conversationState: "open",
  turnState: turn,
  controlTarget: {
    kind: "terminal",
    target: {
      pid: 123,
      application: "Ghostty",
      cwd: "/tmp/agent-visor",
      tty: "/dev/ttys001",
    },
  },
});

describe("SessionRepository presence contract", () => {
  it("projects fixture evidence through Sessions while filtering retained pages before pagination", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-visor-session-visibility-"));
    const historyPath = path.join(root, "retained-history.json");
    const executableRef = path.join(root, "claude");
    writeFileSync(executableRef, "#!/bin/sh\n");
    chmodSync(executableRef, 0o755);
    const resumeCwd = path.join(root, "resume-cwd");
    const transcriptPath = path.join(resumeCwd, "resume.jsonl");
    mkdirSync(resumeCwd, { recursive: true });
    writeFileSync(transcriptPath, "{}\n");
    const now = new Date("2026-10-26T10:00:00.000Z");
    const resume = {
      version: 1 as const,
      provider: "claude_code" as const,
      host: "Ghostty" as const,
      executableRef,
      profileState: "verified_absent" as const,
      overrideNames: [],
      provenanceObservedAt: now.toISOString(),
    };
    const route = {
      kind: "terminal" as const,
      target: {
        application: "Ghostty" as const,
        pid: 101,
        tty: "ttys101",
        cwd: "/fixture/open",
      },
    };
    const available: DiscoveredProviderSession = {
      id: "claude:same-title-open",
      provider: "claude_code",
      title: "same-title",
      subtitle: "Ready to continue",
      cwd: "/fixture/open",
      owner: "Ghostty",
      section: "ready",
      updatedAt: now.toISOString(),
      canOpenOwner: true,
      canEnterChat: true,
      sessionClass: "terminal",
      ambientEligible: true,
      presence: { state: "open", evidence: "frontend", observedAt: now.toISOString() },
      conversationState: "open",
      turnState: "ready",
      controlTarget: route,
    };
    const unavailable: DiscoveredProviderSession = {
      ...available,
      id: "claude:same-title-unavailable",
      cwd: "/fixture/unavailable",
      canOpenOwner: false,
      canEnterChat: true,
      ambientEligible: false,
      presence: { state: "unknown", evidence: "unavailable", observedAt: now.toISOString() },
      conversationState: "unknown",
      turnState: "ready",
      controlTarget: undefined,
    };
    const resumeOnly: DiscoveredProviderSession = {
      ...available,
      id: "claude:resume-only",
      title: "closed resume",
      cwd: resumeCwd,
      canOpenOwner: false,
      canEnterChat: false,
      ambientEligible: false,
      controlTarget: {
        ...route,
        target: { ...route.target, cwd: resumeCwd, pid: 102, tty: "ttys102" },
      },
      chatPath: transcriptPath,
      historyIdentity: { verified: true, host: "Ghostty", resume },
    };
    const chatOnly: DiscoveredProviderSession = {
      ...available,
      id: "claude:chat-only",
      title: "chat only",
      cwd: "/fixture/chat",
      canOpenOwner: false,
      canEnterChat: true,
      ambientEligible: false,
      controlTarget: {
        ...route,
        target: { ...route.target, cwd: "/fixture/chat", pid: 103, tty: "ttys103" },
      },
    };
    let rows: DiscoveredProviderSession[] = [available, unavailable, resumeOnly, chatOnly];
    try {
      const repository = new SessionRepository([{
        id: "claude_code",
        discover: async () => structuredClone(rows),
      }], { retainedHistoryPath: historyPath, now: () => now });

      const initial = await repository.refresh();
      expect(selectSessions(initial.sessions, "").orderedSessions.map(({ id }) => id)).toEqual([
        available.id,
      ]);
      expect(initial.sessions.map(({ id }) => id).sort()).toEqual([
        available.id, chatOnly.id, unavailable.id, resumeOnly.id,
      ].sort());

      const withRequest = repository.applyHook({
        sessionId: unavailable.id,
        cwd: unavailable.cwd,
        provider: "claude_code",
        tty: "/dev/ttys104",
        event: "PermissionRequest",
        status: "waiting_for_approval",
        expectsResponse: true,
        receivedAt: now.toISOString(),
        tool: "Bash",
        toolUseId: "permission-visibility-1",
        toolInput: { command: "true" },
      });
      expect(selectSessions(withRequest.sessions, "").orderedSessions.map(({ id }) => id)).toEqual([
        unavailable.id, available.id,
      ]);
      expect(withRequest.sessions).toContainEqual(expect.objectContaining({
        id: unavailable.id,
        attention: expect.objectContaining({ kind: "permission", evidence: "current" }),
      }));

      rows = [];
      await repository.refresh();
      const page = repository.historyPage(undefined, undefined, 1);
      expect(page).toMatchObject({
        total: 1,
        sessions: [expect.objectContaining({ id: resumeOnly.id, resumeState: "eligible" })],
      });
      expect(page.nextCursor).toBeUndefined();
      expect(page.sessions).not.toContainEqual(expect.objectContaining({ id: chatOnly.id }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps same-title identity and current request attention through launcher filtering", async () => {
    const now = new Date("2026-10-26T10:00:00.000Z");
    const open: DiscoveredProviderSession = {
      id: "claude:same-title-open",
      provider: "claude_code",
      title: "same-title",
      subtitle: "Ready to continue",
      cwd: "/fixture/open",
      owner: "Ghostty",
      sourceProfile: "open-profile",
      section: "ready",
      updatedAt: now.toISOString(),
      canOpenOwner: true,
      canEnterChat: true,
      sessionClass: "terminal",
      ambientEligible: true,
      conversationState: "open",
      turnState: "ready",
      controlTarget: { kind: "terminal", target: {
        application: "Ghostty", pid: 101, tty: "ttys101", cwd: "/fixture/open",
      } },
    };
    const unavailable: DiscoveredProviderSession = {
      ...open,
      id: "claude:same-title-unavailable",
      cwd: "/fixture/unavailable",
      sourceProfile: "unavailable-profile",
      canOpenOwner: false,
      ambientEligible: false,
      conversationState: "unknown",
      presence: { state: "unknown", evidence: "unavailable", observedAt: now.toISOString() },
      turnState: "needs_you",
      controlTarget: undefined,
    };
    const provider = { id: "claude_code" as const, discover: async () => [open, unavailable] };
    const repository = new SessionRepository([provider], { now: () => now });
    const initial = await repository.refresh();
    expect(initial.sessions.map(({ id }) => id).sort()).toEqual([
      "claude:same-title-open", "claude:same-title-unavailable",
    ]);

    const withRequest = repository.applyHook({
      sessionId: unavailable.id,
      cwd: unavailable.cwd,
      provider: "claude_code",
      tty: "/dev/ttys102",
      event: "PermissionRequest",
      status: "waiting_for_approval",
      expectsResponse: true,
      receivedAt: now.toISOString(),
      tool: "Bash",
      toolUseId: "permission-1",
      toolInput: { command: "true" },
    });
    const pending = withRequest.sessions.find(({ id }) => id === unavailable.id);
    expect(pending).toMatchObject({
      id: unavailable.id,
      cwd: unavailable.cwd,
      canOpenOwner: false,
      attention: { kind: "permission", evidence: "current" },
    });
    expect(repository.pendingAction(unavailable.id)).toMatchObject({
      type: "approval", toolUseId: "permission-1",
    });

    expect(alfredResults(withRequest, "same-title").items.map(({ arg }) => arg))
      .toEqual([open.id]);
    expect(menuPresentation(withRequest, [], now.valueOf()).navigatorPills.map(({ id }) => id))
      .toEqual([open.id]);
  });

  it("feeds one exact identity through open, unavailable, and closed search placement", async () => {
    let phase: "open" | "unknown" | "closed" = "open";
    const provider = {
      id: "claude_code" as const,
      discover: async () => [
        {
          ...discovered("stable-fixture", {
            state: phase,
            evidence: phase === "open" ? "frontend"
              : phase === "closed" ? "authoritative_inventory" : "unavailable",
            observedAt: "2026-10-26T10:00:00.000Z",
          }, "ready"),
          title: "Stable fixture conversation",
          sourceProfile: "fixture-profile",
          subtitle: "Stable fixture result",
          conversationState: phase === "closed" ? "archived" : phase === "unknown" ? "unknown" : "open",
          canOpenOwner: phase !== "closed",
          canEnterChat: true,
        },
        {
          ...discovered("unknown-fixture", {
            state: "unknown",
            evidence: "unavailable",
            observedAt: "2026-10-26T10:00:00.000Z",
          }, "ready"),
          title: "Unknown fixture conversation",
          subtitle: "Unavailable fixture result",
        },
        {
          ...discovered("closed-fixture", {
            state: "closed",
            evidence: "authoritative_inventory",
            observedAt: "2026-10-26T10:00:00.000Z",
          }, "ready"),
          title: "Closed fixture conversation",
          subtitle: "Closed fixture result",
          conversationState: "archived",
          canOpenOwner: false,
        },
      ] as DiscoveredProviderSession[],
    };
    const repository = new SessionRepository([provider]);

    const open = await repository.refresh();
    expect(selectSessions(open.sessions, "fixture").orderedSessions.map(({ id }) => id).sort())
      .toEqual(["stable-fixture", "unknown-fixture"]);
    expect(selectSessions(open.sessions, "").groups.map(({ id }) => id))
      .toEqual(["ready", "unavailable"]);

    phase = "unknown";
    const unknown = await repository.refresh();
    expect(selectSessions(unknown.sessions, "stable fixture").orderedSessions.map(({ id }) => id))
      .toEqual(["stable-fixture"]);
    expect(selectSessions(unknown.sessions, "").groups.flatMap(({ sessions }) => sessions)
      .filter(({ id }) => id === "stable-fixture").map(({ presence }) => presence?.state))
      .toEqual(["unknown"]);

    phase = "closed";
    const closed = await repository.refresh();
    expect(selectSessions(closed.sessions, "stable fixture").orderedSessions.map(({ id }) => id))
      .toEqual([]);
    expect(selectSessions(closed.sessions, "").groups.flatMap(({ sessions }) => sessions)
      .filter(({ id }) => id === "stable-fixture").map(({ presence }) => presence?.state))
      .toEqual([]);
  });

  it("keeps a successful catalog observation in Saved through the real repository and menu", async () => {
    const catalog = discovered("catalog-only", {
      state: "unknown",
      evidence: "catalog",
      observedAt: "2026-10-26T10:00:00.000Z",
    }, "ready");
    catalog.subtitle = "Catalog transcript preview";
    catalog.canOpenOwner = false;
    catalog.canEnterChat = true;
    catalog.ambientEligible = false;
    catalog.conversationState = "unknown";
    const repository = new SessionRepository([{
      id: "claude_code" as const,
      discover: async () => [catalog],
    }]);

    const snapshot = await repository.refresh();
    expect(selectSessions(snapshot.sessions, "").groups).toEqual([]);
    expect(sessionPresencePresentation(snapshot.sessions[0]!)).toEqual({
      group: "history",
      status: "saved",
      label: "Saved",
      tone: "neutral",
    });
    expect(menuPresentation(snapshot, []).navigatorPills).toEqual([]);
  });

  it("puts known unopened Saved rows before newer reviewed Saved rows in the navigator", async () => {
    const observedAt = "2026-10-26T10:00:00.000Z";
    const saved = (
      id: string,
      presenceState: "closed" | "unknown",
      presenceEvidence: "authoritative_inventory" | "catalog",
      section: "history" | "ready",
      updatedAt: string,
      completionUnseen: boolean,
    ): DiscoveredProviderSession => ({
      ...discovered(id, {
        state: presenceState,
        evidence: presenceEvidence,
        observedAt,
      }, "ready"),
      section,
      updatedAt,
      subtitle: "Saved transcript preview",
      canOpenOwner: false,
      canEnterChat: true,
      ambientEligible: false,
      conversationState: presenceState === "closed" ? "archived" : "unknown",
      turnState: "unknown",
      completionUnseen,
    });
    const repository = new SessionRepository([{
      id: "claude_code" as const,
      discover: async () => [
        saved("old-closed-unopened", "closed", "authoritative_inventory", "history", "2026-10-25T10:00:00.000Z", true),
        saved("old-catalog-unopened", "unknown", "catalog", "history", "2026-10-25T09:00:00.000Z", true),
        saved("new-reviewed", "unknown", "catalog", "ready", "2026-10-26T09:00:00.000Z", false),
      ],
    }]);

    const snapshot = await repository.refresh();
    expect(snapshot.sessions.find(({ id }) => id === "new-reviewed")).toMatchObject({
      section: "ready",
      attentionTier: "ready",
      presence: { state: "unknown", evidence: "catalog" },
    });
    expect(snapshot.sessions.find(({ id }) => id === "old-closed-unopened")).toMatchObject({
      section: "history",
      presence: { state: "closed", evidence: "authoritative_inventory" },
      completionUnseen: true,
    });
    const menu = menuPresentation(snapshot, [], new Date(observedAt).valueOf());
    expect(menu.navigatorPills).toEqual([]);
    expect(snapshot.sessions.filter(({ completionUnseen }) => completionUnseen === true))
      .toHaveLength(2);
    expect(menu.pills).toEqual([]);
  });

  it("keeps a live-to-Saved downgrade out of ambient pills while preserving failure recovery", async () => {
    let phase: "live" | "saved" | "unavailable" = "live";
    const observedAt = "2026-10-26T10:00:00.000Z";
    const provider = {
      id: "claude_code" as const,
      discover: async () => {
        const live = phase === "live";
        const unavailable = phase === "unavailable";
        return [{
          ...discovered("downgrade-fixture", {
            state: live ? "open" : "unknown",
            evidence: live ? "frontend" : unavailable ? "unavailable" : "catalog",
            observedAt,
          }, "ready"),
          section: live ? "ready" as const : "history" as const,
          subtitle: live ? "Ready to continue" : "Saved transcript preview",
          canOpenOwner: live,
          ambientEligible: live,
          conversationState: live ? "open" as const : "unknown" as const,
          turnState: live ? "ready" as const : "unknown" as const,
          completionUnseen: true,
        } satisfies DiscoveredProviderSession];
      },
      discoveryAuthority: () => "authoritative" as const,
    };
    const repository = new SessionRepository([provider]);
    const atObserved = new Date(observedAt).valueOf();

    const live = await repository.refresh();
    expect(menuPresentation(live, [], atObserved).pills.map(({ id }) => id))
      .toContain("downgrade-fixture");

    phase = "saved";
    const saved = await repository.refresh();
    expect(saved.sessions[0]).toMatchObject({
      presence: { state: "unknown", evidence: "catalog" },
      ambientEligible: false,
      completionUnseen: true,
    });
    expect(selectSessions(saved.sessions, "").groups).toEqual([]);
    expect(menuPresentation(saved, [], atObserved).pills.map(({ id }) => id))
      .not.toContain("downgrade-fixture");

    phase = "unavailable";
    const unavailable = await repository.refresh();
    expect(unavailable.sessions[0]).toMatchObject({
      presence: { state: "unknown", evidence: "unavailable" },
      ambientEligible: true,
      completionUnseen: true,
    });
    expect(menuPresentation(unavailable, [], atObserved).pills.map(({ id }) => id))
      .not.toContain("downgrade-fixture");

    phase = "live";
    const recovered = await repository.refresh();
    expect(recovered.sessions[0]).toMatchObject({
      presence: { state: "open", evidence: "frontend" },
      ambientEligible: true,
      completionUnseen: true,
    });
    expect(menuPresentation(recovered, [], atObserved).pills.map(({ id }) => id))
      .toContain("downgrade-fixture");
  });

  it("restores one exact conversation across Sessions, Alfred and native navigation without changing attention", async () => {
    let phase: "open" | "unavailable" = "open";
    const observedAt = "2026-10-26T10:00:00.000Z";
    const provider = {
      id: "claude_code" as const,
      discover: async () => [{
        ...discovered("transition-fixture", {
          state: phase === "open" ? "open" : "unknown",
          evidence: phase === "open" ? "frontend" : "unavailable",
          observedAt,
        }, "ready"),
        title: "Transition fixture",
        subtitle: "Unopened completion",
        canOpenOwner: phase === "open",
        ambientEligible: phase === "open",
        conversationState: phase === "open" ? "open" as const : "unknown" as const,
        completionUnseen: true,
        updatedAt: observedAt,
      }],
      discoveryAuthority: () => "authoritative" as const,
    };
    const repository = new SessionRepository([provider], { now: () => new Date(observedAt) });

    const open = await repository.refresh();
    expect(selectSessions(open.sessions, "transition").orderedSessions.map(({ id }) => id))
      .toEqual(["transition-fixture"]);
    expect(alfredResults(open, "transition").items.map(({ arg }) => arg))
      .toEqual(["transition-fixture"]);
    expect(menuPresentation(open, [], new Date(observedAt).valueOf()).navigatorPills.map(({ id }) => id))
      .toContain("transition-fixture");

    phase = "unavailable";
    const hidden = await repository.refresh();
    const hiddenRow = hidden.sessions.find(({ id }) => id === "transition-fixture");
    expect(hiddenRow).toMatchObject({
      id: "transition-fixture",
      title: "Transition fixture",
      canOpenOwner: false,
      completionUnseen: true,
      updatedAt: observedAt,
      presence: { state: "unknown", evidence: "unavailable" },
    });
    expect(selectSessions(hidden.sessions, "transition").orderedSessions).toEqual([]);
    const hiddenAlfred = alfredResults(hidden, "transition").items;
    expect(hiddenAlfred.some(({ arg }) => arg === "transition-fixture")).toBe(false);
    expect(hiddenAlfred.every(({ valid }) => !valid)).toBe(true);
    expect(menuPresentation(hidden, [], new Date(observedAt).valueOf()).navigatorPills.map(({ id }) => id))
      .not.toContain("transition-fixture");

    phase = "open";
    const recovered = await repository.refresh();
    const recoveredRow = recovered.sessions.find(({ id }) => id === "transition-fixture");
    expect(recoveredRow).toMatchObject({
      id: "transition-fixture",
      canOpenOwner: true,
      completionUnseen: true,
      updatedAt: observedAt,
      presence: { state: "open", evidence: "frontend" },
    });
    expect(selectSessions(recovered.sessions, "transition").orderedSessions.map(({ id }) => id))
      .toEqual(["transition-fixture"]);
    expect(alfredResults(recovered, "transition").items.map(({ arg }) => arg))
      .toEqual(["transition-fixture"]);
    expect(menuPresentation(recovered, [], new Date(observedAt).valueOf()).navigatorPills.map(({ id }) => id))
      .toContain("transition-fixture");
  });

  it("reopens isolated retained state without reviving live proof or completion attention", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-visor-saved-reopen-"));
    const historyPath = path.join(root, "retained-history.json");
    const observedAt = "2026-10-26T10:00:00.000Z";
    const sessionID = "codex-reopen-fixture";
    const canonicalID = "codex-canonical-fixture";
    const live: DiscoveredProviderSession = {
      id: sessionID,
      provider: "codex",
      title: "Reopened Codex fixture",
      subtitle: "Ready to continue",
      sourceProfile: "fixture-profile",
      project: "fixture-project",
      cwd: "/tmp/agent-visor/fixture-project",
      owner: "Ghostty",
      section: "ready",
      updatedAt: observedAt,
      canOpenOwner: true,
      canEnterChat: true,
      ambientEligible: true,
      presence: { state: "open", evidence: "frontend", observedAt },
      conversationState: "open",
      turnState: "ready",
      completionAt: observedAt,
      completionUnseen: false,
      historyIdentity: {
        verified: true,
        current: true,
        canonicalId: canonicalID,
        aliases: ["codex-public-alias"],
        host: "Ghostty",
        configHome: "/tmp/agent-visor/codex-config",
      },
    };
    const first = new SessionRepository([{
      id: "codex",
      discover: async () => [structuredClone(live)],
    }], { retainedHistoryPath: historyPath, now: () => new Date(observedAt) });
    try {
      await first.refresh();
      let mode: "unavailable" | "saved" = "unavailable";
      const savedCatalogRow: DiscoveredProviderSession = {
        ...structuredClone(live),
        id: "codex-public-alias",
        subtitle: "Saved transcript preview",
        section: "history",
        canOpenOwner: false,
        ambientEligible: false,
        presence: { state: "unknown", evidence: "catalog", observedAt },
        conversationState: "unknown",
        turnState: "ready",
        lifecycleStatus: "saved",
        historyIdentity: {
          ...live.historyIdentity!,
          current: false,
        },
      };
      const reopened = new SessionRepository([{
        id: "codex",
        discover: async () => mode === "unavailable" ? [] : [structuredClone(savedCatalogRow)],
        discoveryAuthority: () => mode === "unavailable" ? "unavailable" as const : "authoritative" as const,
      }], { retainedHistoryPath: historyPath, now: () => new Date(observedAt) });
      const snapshot = await reopened.refresh();
      const row = snapshot.sessions.find(({ id }) => id === sessionID);
      expect(row).toMatchObject({
        id: sessionID,
        sourceProfile: "fixture-profile",
        section: "ready",
        lifecycleStatus: "unavailable",
        ambientEligible: true,
        canOpenOwner: false,
        presence: { state: "unknown", evidence: "unavailable" },
        sessionState: { conversation: "unknown", turn: "unknown", route: "unavailable" },
      });
      expect(row?.attentionTier).toBe("ready");
      expect(row?.completionUnseen).not.toBe(true);
      expect(reopened.historyPage().sessions).toEqual([]);
      const reopenedPill = menuPresentation(snapshot, [], new Date(observedAt).valueOf()).pills
        .find(({ id }) => id === sessionID);
      expect(reopenedPill).toBeUndefined();

      mode = "saved";
      const healthy = await reopened.refresh();
      const savedRow = healthy.sessions.find(({ id }) => id === "codex-public-alias");
      expect(healthy.sessions.filter(({ source }) => source === "Codex")).toHaveLength(1);
      expect(savedRow).toMatchObject({
        id: "codex-public-alias",
        sourceProfile: "fixture-profile",
        section: "history",
        lifecycleStatus: "saved",
        presence: { state: "unknown", evidence: "catalog" },
        ambientEligible: false,
      });
      expect(savedRow?.completionUnseen).not.toBe(true);
      expect(menuPresentation(healthy, [], new Date(observedAt).valueOf()).pills)
        .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: "codex-public-alias" })]));
      expect(reopened.historyPage().sessions).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("carries explicit Claude presence through the snapshot and native pill projection", async () => {
    const rows = [
      discovered("open", {
        state: "open",
        evidence: "frontend",
        observedAt: "2026-08-22T21:00:00.000Z",
      }, "ready"),
      {
        ...discovered("closed", {
          state: "closed",
          evidence: "authoritative_inventory",
          observedAt: "2026-08-22T21:00:00.000Z",
        }, "working"),
        lifecycleStatus: "working" as const,
      },
      {
        ...discovered("unknown", {
          state: "unknown",
          evidence: "unavailable",
          observedAt: "2026-08-22T21:00:00.000Z",
        }, "ready"),
        ambientEligible: false,
      },
    ];
    const provider = {
      id: "claude_code" as const,
      discover: async () => structuredClone(rows),
    };
    const repository = new SessionRepository([provider]);

    const snapshot = await repository.refresh();
    const byID = new Map(snapshot.sessions.map((session) => [session.id, session]));
    expect(byID.get("open")?.presence).toEqual(rows[0]!.presence);
    expect(byID.get("closed")?.presence).toEqual(rows[1]!.presence);
    expect(byID.get("closed")).toMatchObject({ lifecycleStatus: "closed" });
    expect(byID.get("unknown")?.presence).toEqual(rows[2]!.presence);
    expect(sessionPresencePresentation(byID.get("open")!)).toMatchObject({
      group: "current", subgroup: "ready", status: "ready",
    });
    expect(sessionPresencePresentation(byID.get("closed")!)).toMatchObject({
      group: "history", status: "closed", tone: "neutral",
    });

    const menu = menuPresentation(snapshot, [], Date.parse(rows[0]!.updatedAt));
    expect(menu.pills.map(({ id }) => id)).toContain("open");
    expect(menu.pills.map(({ id }) => id)).not.toContain("closed");
    expect(menu.navigatorPills.find(({ id }) => id === "unknown")).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: { status: "Status unavailable" },
    });
  });

  it("keeps provider rows without presence readable through the legacy projection", async () => {
    const legacy: DiscoveredProviderSession = {
      id: "legacy",
      provider: "pi",
      title: "Legacy Pi",
      subtitle: "Ready to continue",
      cwd: "/tmp/agent-visor",
      owner: "Ghostty",
      section: "ready",
      updatedAt: "2026-10-26T10:00:00.000Z",
      canOpenOwner: true,
      canEnterChat: true,
    };
    const repository = new SessionRepository([{
      id: "pi" as const,
      discover: async () => [legacy],
    }]);

    const snapshot: SessionSnapshot = await repository.refresh();
    expect(snapshot.sessions[0]).not.toHaveProperty("presence");
    expect(snapshot.sessions[0]).toMatchObject({ section: "ready", lifecycleStatus: "ready" });
  });

  it("downgrades retained presence after a failed or non-authoritative read", async () => {
    let phase: "healthy" | "throw" | "unavailable" = "healthy";
    const row = discovered("transient", {
      state: "open",
      evidence: "frontend",
      observedAt: "2026-10-26T10:00:00.000Z",
    }, "ready");
    row.subtitle = "Unopened result";
    const provider = {
      id: "claude_code" as const,
      discover: async () => {
        if (phase === "throw") throw new Error("fixture provider unavailable");
        return [structuredClone(row)];
      },
      discoveryAuthority: () => phase === "unavailable" ? "unavailable" as const : "authoritative" as const,
    };
    const repository = new SessionRepository([provider]);

    const healthy = await repository.refresh();
    expect(healthy.sessions[0]).toMatchObject({
      id: "transient",
      subtitle: "Unopened result",
      presence: { state: "open", evidence: "frontend" },
      sessionState: { conversation: "open", turn: "ready" },
    });

    phase = "throw";
    const failed = await repository.refresh();
    expect(failed.sessions[0]).toMatchObject({
      id: "transient",
      subtitle: "Unopened result",
      presence: { state: "unknown", evidence: "unavailable" },
      sessionState: { conversation: "open", turn: "ready" },
    });
    expect(menuPresentation(failed, [], Date.parse(row.updatedAt)).navigatorPills[0]).toMatchObject({
      lifecycleStatus: "unavailable",
      inspector: { status: "Status unavailable" },
    });

    phase = "unavailable";
    const unavailable = await repository.refresh();
    expect(unavailable.sessions[0]).toMatchObject({
      id: "transient",
      presence: { state: "unknown", evidence: "unavailable" },
      sessionState: { conversation: "open", turn: "ready" },
    });

    phase = "healthy";
    const recovered = await repository.refresh();
    expect(recovered.sessions[0]).toMatchObject({
      id: "transient",
      presence: { state: "open", evidence: "frontend" },
      sessionState: { conversation: "open", turn: "ready" },
    });
  });

  it.each(["overview", "not_displayed"] as const)(
    "does not restore a prior ambient pill for an authoritative Claude %s exclusion",
    async (claudePresence) => {
      let phase: "conversation" | "excluded" = "conversation";
      const row = discovered("claude-excluded", {
        state: "open",
        evidence: "frontend",
        observedAt: "2026-10-26T10:00:00.000Z",
      }, "ready");
      const provider = {
        id: "claude_code" as const,
        discover: async () => [{
          ...structuredClone(row),
          claudePresence: phase === "conversation" ? "conversation" : claudePresence,
          ambientEligible: phase === "conversation",
          presence: {
            state: phase === "conversation" ? "open" : "unknown",
            evidence: phase === "conversation" ? "frontend" : "unavailable",
            observedAt: "2026-10-26T10:00:00.000Z",
          },
        }] as DiscoveredProviderSession[],
        discoveryAuthority: () => "authoritative" as const,
      };
      const repository = new SessionRepository([provider]);

      const open = await repository.refresh();
      expect(open.sessions[0]).toMatchObject({
        id: "claude-excluded",
        claudePresence: "conversation",
        ambientEligible: true,
        presence: { state: "open" },
      });
      expect(menuPresentation(open, [], Date.parse(row.updatedAt)).pills.some(({ id }) => id === "claude-excluded")).toBe(true);

      phase = "excluded";
      const excluded = await repository.refresh();
      expect(excluded.sessions[0]).toMatchObject({
        id: "claude-excluded",
        claudePresence,
        ambientEligible: false,
        presence: { state: "unknown", evidence: "unavailable" },
      });
      expect(menuPresentation(excluded, [], Date.parse(row.updatedAt)).pills.some(({ id }) => id === "claude-excluded")).toBe(false);
    },
  );

  it("only retries detection explicitly and publishes the recovered exact identity", async () => {
    let phase: "unknown" | "open" = "unknown";
    let discoveryCalls = 0;
    const row = discovered("retryable", {
      state: phase,
      evidence: phase === "open" ? "frontend" : "unavailable",
      observedAt: "2026-10-26T10:00:00.000Z",
    }, "ready");
    const provider = {
      id: "claude_code" as const,
      discover: async () => {
        discoveryCalls += 1;
        return [{ ...structuredClone(row), presence: {
          state: phase,
          evidence: phase === "open" ? "frontend" : "unavailable",
          observedAt: "2026-10-26T10:00:00.000Z",
        } } as DiscoveredProviderSession];
      },
      discoveryAuthority: () => "authoritative" as const,
    };
    const repository = new SessionRepository([provider]);

    await repository.refresh();
    expect(repository.current().sessions[0]).toMatchObject({
      id: "retryable",
      presence: { state: "unknown", evidence: "unavailable" },
    });
    expect(discoveryCalls).toBe(1);

    phase = "open";
    await expect(repository.retryDetection("retryable")).resolves.toBeUndefined();
    expect(discoveryCalls).toBe(2);
    expect(repository.current().sessions[0]).toMatchObject({
      id: "retryable",
      presence: { state: "open", evidence: "frontend" },
    });
  });

  it("allows Retry detection for a legacy row projected unavailable in a mixed snapshot", async () => {
    let recovered = false;
    let discoveryCalls = 0;
    const provider = {
      id: "claude_code" as const,
      discover: async () => {
        discoveryCalls += 1;
        return [
          discovered("explicit-open", {
            state: "open",
            evidence: "frontend",
            observedAt: "2026-10-26T10:00:00.000Z",
          }, "ready"),
          {
            ...discovered("legacy-retry", {
              state: "open",
              evidence: "frontend",
              observedAt: "2026-10-26T10:00:00.000Z",
            }, "ready"),
            ...(recovered ? {} : { presence: undefined }),
          },
        ] as DiscoveredProviderSession[];
      },
      discoveryAuthority: () => "authoritative" as const,
    };
    const repository = new SessionRepository([provider]);

    await repository.refresh();
    const visible = selectSessions(repository.current().sessions, "").orderedSessions;
    expect(visible.find(({ id }) => id === "legacy-retry")?.presence).toMatchObject({
      state: "unknown",
      evidence: "unavailable",
    });

    recovered = true;
    await expect(repository.retryDetection("legacy-retry")).resolves.toBeUndefined();
    expect(discoveryCalls).toBe(2);
    expect(repository.current().sessions.find(({ id }) => id === "legacy-retry")?.presence)
      .toMatchObject({ state: "open", evidence: "frontend" });
  });
});
