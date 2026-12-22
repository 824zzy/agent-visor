import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PendingAction, NativeHelperPiRestorationUpdate } from "@agent-visor/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AgentConnectionsRepository } from "./agent-connections.js";
import { FakeNativeHelper } from "./native-helper.js";
import { NativeServicesRepository, type DesktopNativeEffect } from "./native-services.js";
import { SettingsRepository } from "./settings.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) =>
  rm(root, { recursive: true, force: true }))));

const session = {
  id: "session-1", title: "Review migration", subtitle: "Agent is working",
  source: "Claude Code", project: "agent-visor", owner: "Ghostty", cwd: "/repo",
  section: "working" as const, updatedAt: "2026-08-22T10:00:00.000Z",
  canOpenOwner: true
};

async function notificationFixture(
  pendingAction?: () => PendingAction | undefined,
  piRestorationUpdate?: () => NativeHelperPiRestorationUpdate,
): Promise<{
  services: NativeServicesRepository;
  effects: DesktopNativeEffect[];
  helper: FakeNativeHelper;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-services-"));
  roots.push(root);
  const settings = await SettingsRepository.open({ root, readLegacy: async () => ({}) });
  const effects: DesktopNativeEffect[] = [];
  const helper = new FakeNativeHelper({ trusted: true });
  const services = new NativeServicesRepository({
    settings,
    helper,
    connections: new AgentConnectionsRepository({
      home: path.join(root, "home"), resources: path.join(root, "resources"),
    }),
    currentVersion: "2.7.0",
    checkUpdates: async () => ({ status: "up_to_date", currentVersion: "2.7.0" }),
    pendingAction,
    piRestorationUpdate,
    emitDesktop: (effect) => effects.push(effect),
  });
  await services.start();
  return { services, effects, helper };
}

describe("native services", () => {
  it("requests notification permission when its status is undecided", async () => {
    const { helper } = await notificationFixture();

    expect(helper.requestedNotifications).toBe(true);
  });

  it("reconciles exact Pi restoration candidates with the signed helper", async () => {
    const candidate = {
      sessionId: "pi-1",
      sessionFile: "/Users/me/.pi/agent/sessions/pi-1.jsonl",
      cwd: "/Users/me/Codes/agent-visor",
      sessionName: "Restore Pi sessions",
      pid: 43,
      tty: "ttys001",
    };
    const { services, helper } = await notificationFixture(undefined, () => ({
      candidates: [candidate],
      liveSessionIds: ["pi-1"],
      removeCandidateSessionIds: [],
      cleanTermination: false,
    }));

    services.reconcileSessions({ type: "session_snapshot", revision: 1, sessions: [] });

    expect(helper.piRestorationCandidates).toEqual([candidate]);
    expect(helper.piRestorationLiveSessionIds).toEqual(["pi-1"]);
    expect(helper.piRestorationRemovedSessionIds).toEqual([]);
    expect(helper.invalidatedPiRestoration).toBe(false);
  });

  it("publishes and changes agent connections", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-services-"));
    roots.push(root);
    const home = path.join(root, "home");
    const resources = path.join(root, "resources");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await mkdir(path.join(home, ".gemini/antigravity"), { recursive: true });
    await mkdir(resources, { recursive: true });
    await writeFile(path.join(resources, "agent-visor-state.py"), "# hook\n");
    await writeFile(path.join(resources, "agent-visor-antigravity-state.py"), "# ag hook\n");
    const settings = await SettingsRepository.open({ root, readLegacy: async () => ({}) });
    const services = new NativeServicesRepository({
      settings,
      helper: new FakeNativeHelper({ trusted: true }),
      connections: new AgentConnectionsRepository({
        home, resources, antigravityAppPath: path.join(root, "Applications/Antigravity.app"),
      }),
      currentVersion: "2.7.0",
      checkUpdates: async () => ({ status: "up_to_date", currentVersion: "2.7.0" }),
      emitDesktop: () => undefined,
    });
    await services.start();

    expect(services.current().agents.find(({ id }) => id === "claude"))
      .toMatchObject({ installed: false, control: "toggle" });
    expect(await services.action({
      type: "set_agent_connection", id: "agent-1", agent: "claude", enabled: true,
    })).toBeUndefined();
    expect(services.current().agents.find(({ id }) => id === "claude"))
      .toMatchObject({ installed: true, control: "toggle" });

    expect(services.current().agents.find(({ id }) => id === "antigravity"))
      .toMatchObject({ name: "Antigravity", available: true, installed: false, control: "toggle" });
    expect(await services.action({
      type: "set_agent_connection", id: "agent-ag-on", agent: "antigravity", enabled: true,
    })).toBeUndefined();
    expect(services.current().agents.find(({ id }) => id === "antigravity"))
      .toMatchObject({ installed: true, control: "toggle" });
    expect(await services.action({
      type: "set_agent_connection", id: "agent-ag-off", agent: "antigravity", enabled: false,
    })).toBeUndefined();
    expect(services.current().agents.find(({ id }) => id === "antigravity"))
      .toMatchObject({ installed: false, control: "toggle" });
  });

  it("publishes available pill screens from the signed helper", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-services-"));
    roots.push(root);
    const settings = await SettingsRepository.open({ root, readLegacy: async () => ({}) });
    const helper = new FakeNativeHelper({ trusted: true, screens: [{
      displayId: 5,
      name: "XZ322QU V3",
      isBuiltIn: false,
      frame: { x: 0, y: 0, width: 2_052, height: 1_080 },
      visibleFrame: { x: 0, y: 0, width: 2_052, height: 1_055 },
      scale: 2,
      isMain: true,
    }] });
    const services = new NativeServicesRepository({
      settings,
      helper,
      connections: new AgentConnectionsRepository({
        home: path.join(root, "home"), resources: path.join(root, "resources"),
      }),
      currentVersion: "2.7.0",
      checkUpdates: async () => ({ status: "up_to_date", currentVersion: "2.7.0" }),
      emitDesktop: () => undefined,
    });

    await services.start();

    expect(services.current().pillScreens).toEqual([{
      displayId: 5,
      name: "XZ322QU V3",
      isBuiltIn: false,
      isMain: true,
    }]);
  });

  it("pins a legacy screen only when its ID and name match the live monitor", async () => {
    const officeUuid = "1A108786-48D9-48F8-9611-48282BDABE1F";
    const office = {
      displayId: 5, displayUuid: officeUuid, name: "DELL P3424WEB", isBuiltIn: false,
      frame: { x: 0, y: 0, width: 3440, height: 1440 },
      visibleFrame: { x: 0, y: 0, width: 3440, height: 1415 },
      scale: 1, isMain: true,
    };
    const start = async (name: string) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-services-"));
      roots.push(root);
      const settings = await SettingsRepository.open({ root, readLegacy: async () => ({}) });
      await settings.update({ pillScreen: { mode: "specific", displayId: 5, name } });
      const services = new NativeServicesRepository({
        settings,
        helper: new FakeNativeHelper({ trusted: true, screens: [office] }),
        connections: new AgentConnectionsRepository({
          home: path.join(root, "home"), resources: path.join(root, "resources"),
        }),
        currentVersion: "2.7.0",
        checkUpdates: async () => ({ status: "up_to_date", currentVersion: "2.7.0" }),
        emitDesktop: () => undefined,
      });
      await services.start();
      return { preference: settings.current().pillScreen, screens: services.current().pillScreens };
    };

    const matched = await start("DELL P3424WEB");
    expect(matched.preference).toEqual({
      mode: "specific", displayId: 5, name: "DELL P3424WEB", displayUuid: officeUuid,
    });
    expect(matched.screens[0]?.displayUuid).toBe(officeUuid);
    expect((await start("XZ322QU V3")).preference).toEqual({
      mode: "specific", displayId: 5, name: "XZ322QU V3",
    });
  });

  it("repairs permissions, persists settings, and emits desktop effects", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-services-"));
    roots.push(root);
    const settings = await SettingsRepository.open({ root, readLegacy: async () => ({}) });
    const helper = new FakeNativeHelper({ trusted: false, notifications: "authorized" });
    const effects: unknown[] = [];
    const services = new NativeServicesRepository({
      settings,
      helper,
      connections: new AgentConnectionsRepository({
        home: path.join(root, "home"), resources: path.join(root, "resources"),
      }),
      currentVersion: "2.7.0",
      checkUpdates: async () => ({
        status: "available",
        currentVersion: "2.7.0",
        availableVersion: "2.7.1",
        releaseUrl: "https://github.com/824zzy/agent-visor/releases/tag/v2.7.1",
      }),
      emitDesktop: (effect) => effects.push(effect),
    });
    await services.start();

    expect(services.current().permissions).toEqual({
      accessibility: "needed",
      notifications: "authorized",
    });
    expect(await services.action({
      type: "update_settings",
      id: "settings-1",
      patch: { appearance: "system", launchAtLogin: true },
    })).toBeUndefined();
    expect(settings.current()).toMatchObject({ appearance: "system", launchAtLogin: true });
    expect(effects).toContainEqual({ action: "set_login_item", enabled: true });

    await services.action({
      type: "native_service_action",
      id: "permission-1",
      action: "request_accessibility",
    });
    expect(helper.requestedAccessibility).toBe(true);

    await services.action({
      type: "native_service_action",
      id: "notifications-1",
      action: "request_notifications",
    });
    expect(helper.requestedNotifications).toBe(true);
    expect(effects).toContainEqual({ action: "request_notifications" });

    await services.action({
      type: "native_service_action",
      id: "update-1",
      action: "check_updates",
    });
    await services.action({
      type: "native_service_action",
      id: "update-2",
      action: "open_update",
    });
    expect(effects).toContainEqual({
      action: "open_update",
      url: "https://github.com/824zzy/agent-visor/releases/tag/v2.7.1",
    });
  });

  it("includes the exact pending approval in a Needs you notice", async () => {
    const { services, helper } = await notificationFixture(() => ({
      type: "approval", toolUseId: "tool-7", toolName: "Bash",
      input: { command: "npm test" }, canPersist: false,
    }));

    services.reconcileSessions({ type: "session_snapshot", revision: 1, sessions: [session] });
    services.reconcileSessions({
      type: "session_snapshot",
      revision: 2,
      sessions: [{ ...session, section: "needs_you", subtitle: "Approval required" }],
    });

    expect(helper.presentedNotifications).toEqual([{
      id: expect.stringMatching(/^attention-[0-9a-f]{64}$/),
      sessionId: "session-1",
      title: "Bash needs approval",
      subtitle: "Review migration",
      body: "{\"command\":\"npm test\"}",
      toolUseId: "tool-7",
      sound: "Pop",
    }]);
    expect(helper.presentedNewNotifications).toBe(true);
  });

  it("suppresses routine notifications for hidden rows but preserves a current request", async () => {
    const { services, helper } = await notificationFixture();
    const hidden = {
      ...session,
      id: "hidden-ready",
      canOpenOwner: false,
      section: "ready" as const,
    };
    const request = {
      ...hidden,
      id: "hidden-request",
      section: "needs_you" as const,
      subtitle: "Answer required",
      attention: {
        kind: "question" as const,
        evidence: "current" as const,
        observedAt: "2026-08-22T10:00:00.000Z",
      },
    };

    services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [hidden, request],
    });

    expect(helper.presentedNotifications.map(({ sessionId }) => sessionId)).toEqual([request.id]);
  });

  it("does not replay an old notification when a hidden session recovers", async () => {
    const { services, helper } = await notificationFixture();
    const visible = { ...session, id: "recovered-ready", section: "ready" as const };
    const hidden = { ...visible, canOpenOwner: false };

    services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [visible],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2, sessions: [hidden],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 3, sessions: [visible],
    });

    expect(helper.notificationPresentations.map(({ notifications, presentNew }) => ({
      ids: notifications.map(({ sessionId }) => sessionId), presentNew,
    }))).toEqual([
      { ids: [visible.id], presentNew: false },
      { ids: [], presentNew: false },
      { ids: [], presentNew: false },
    ]);
  });

  it("notifies a new attention in the same batch without replaying a recovered row", async () => {
    const { services, helper } = await notificationFixture();
    const recovered = { ...session, id: "recovered-ready", section: "ready" as const };
    const hidden = { ...recovered, canOpenOwner: false };
    const newAttention = {
      ...session, id: "new-ready", section: "ready" as const,
    };

    services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [recovered],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2, sessions: [hidden],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 3, sessions: [recovered, newAttention],
    });
    await Promise.resolve();

    const recoveredID = helper.notificationPresentations[0]?.notifications[0]?.id;
    const finalPresentation = helper.notificationPresentations.at(-1);
    const newID = finalPresentation?.notifications
      .find(({ sessionId }) => sessionId === newAttention.id)?.id;
    expect(recoveredID).toBeDefined();
    expect(newID).toBeDefined();
    expect(helper.newlyPresentedNotificationIDs.at(-1)).toEqual([newID]);
  });

  it("seeds persisted hidden attention on restart before quietly restoring its route", async () => {
    const first = await notificationFixture();
    const hidden = {
      ...session,
      id: "persisted-hidden-ready",
      section: "ready" as const,
      canOpenOwner: false,
      completionUnseen: true,
    };
    first.services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [hidden],
    });

    const restarted = await notificationFixture();
    const recovered = { ...hidden, canOpenOwner: true };
    const laterCompletion = {
      ...session,
      id: "later-real-completion",
      section: "ready" as const,
    };
    // bin.ts reconciles the repository's revision-0 empty snapshot before
    // the first provider refresh. That empty observation must not make the
    // persisted hidden completion look new when discovery restores its route.
    restarted.services.reconcileSessions({
      type: "session_snapshot", revision: 0, sessions: [],
    });
    restarted.services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [hidden],
    });
    restarted.services.reconcileSessions({
      type: "session_snapshot", revision: 2, sessions: [recovered],
    });
    restarted.services.reconcileSessions({
      type: "session_snapshot", revision: 3, sessions: [recovered, laterCompletion],
    });

    const laterID = restarted.helper.presentedNotifications
      .find(({ sessionId }) => sessionId === laterCompletion.id)?.id;
    expect(laterID).toBeDefined();
    expect(restarted.helper.newlyPresentedNotificationIDs).toEqual([[], [], [], [laterID]]);
    expect(restarted.helper.presentedNotifications.map(({ sessionId }) => sessionId))
      .toEqual([laterCompletion.id]);
  });

  it("notifies a genuinely new completion after a recovered row leaves attention", async () => {
    const { services, helper } = await notificationFixture();
    const ready = { ...session, id: "future-completion", section: "ready" as const };
    const working = { ...ready, section: "working" as const };

    services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [ready],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2, sessions: [{ ...ready, canOpenOwner: false }],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 3, sessions: [ready],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 4, sessions: [working],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 5, sessions: [{ ...ready, updatedAt: "2026-08-22T11:00:00.000Z" }],
    });

    const finalID = helper.notificationPresentations.at(-1)?.notifications[0]?.id;
    expect(finalID).toBeDefined();
    expect(helper.newlyPresentedNotificationIDs.at(-1)).toEqual([finalID]);
  });

  it("does not promote last-known request attention into a notification", async () => {
    const { services, helper } = await notificationFixture();
    services.reconcileSessions({
      type: "session_snapshot", revision: 1,
      sessions: [{
        ...session,
        id: "stale-request",
        section: "needs_you",
        canOpenOwner: false,
        attention: {
          kind: "question",
          evidence: "last_known",
          observedAt: "2026-08-22T10:00:00.000Z",
        },
      }],
    });

    expect(helper.presentedNotifications).toEqual([]);
    expect(helper.newlyPresentedNotificationIDs).toEqual([[]]);
  });

  it("does not replay a recovered row when another attention resolves in the same update", async () => {
    const { services, helper } = await notificationFixture();
    const recovered = { ...session, id: "recovered-ready", section: "ready" as const };
    const departing = { ...session, id: "departing-ready", section: "ready" as const };

    services.reconcileSessions({
      type: "session_snapshot", revision: 1, sessions: [recovered, departing],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2,
      sessions: [{ ...recovered, canOpenOwner: false }, { ...departing, section: "working" }],
    });
    services.reconcileSessions({
      type: "session_snapshot", revision: 3,
      sessions: [recovered, { ...departing, section: "working" }],
    });

    expect(helper.notificationPresentations.at(-1)?.notifications.map(({ sessionId }) => sessionId))
      .toEqual([]);
    expect(helper.notificationPresentations.at(-1)?.presentNew).toBe(false);
    expect(helper.newlyPresentedNotificationIDs.at(-1)).toEqual([]);
  });

  it("replaces stale approvals and removes resolved notices without Dock badges", async () => {
    let toolUseId = "tool-1";
    const { services, effects, helper } = await notificationFixture(() => ({
      type: "approval", toolUseId, toolName: "Bash", input: {}, canPersist: false,
    }));

    services.reconcileSessions({ type: "session_snapshot", revision: 1, sessions: [session] });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2,
      sessions: [{ ...session, section: "needs_you", subtitle: "Approval required" }],
    });
    const firstId = helper.presentedNotifications[0]?.id;
    toolUseId = "tool-2";
    services.reconcileSessions({
      type: "session_snapshot", revision: 3,
      sessions: [{ ...session, section: "needs_you", subtitle: "Another approval" }],
    });
    services.reconcileSessions({ type: "session_snapshot", revision: 4, sessions: [session] });

    expect(helper.notificationPresentations.map(({ notifications, presentNew }) => ({
      ids: notifications.map(({ id }) => id), presentNew,
    }))).toEqual([
      { ids: [], presentNew: false },
      { ids: [firstId], presentNew: true },
      { ids: [expect.not.stringMatching(firstId ?? "")], presentNew: true },
      { ids: [], presentNew: false },
    ]);
    expect(effects).toEqual([]);
  });

  it("does not add approval actions to a question", async () => {
    const { services, helper } = await notificationFixture(() => ({
      type: "question", toolUseId: "question-1",
      questions: [{ id: "q1", question: "Continue?", choices: ["Yes"], multiple: false }],
    }));

    services.reconcileSessions({ type: "session_snapshot", revision: 1, sessions: [session] });
    services.reconcileSessions({
      type: "session_snapshot", revision: 2,
      sessions: [{ ...session, section: "needs_you", subtitle: "Question" }],
    });

    expect(helper.presentedNotifications[0]?.toolUseId).toBeUndefined();
  });

  it.each([
    { label: "unopened completions", section: "ready", completionUnseen: true, notices: 19 },
    { label: "acknowledged completions", section: "ready", completionUnseen: false, notices: 19 },
    { label: "questions", section: "needs_you", completionUnseen: false, notices: 19 },
    { label: "working sessions", section: "working", completionUnseen: false, notices: 0 },
    { label: "history", section: "history", completionUnseen: false, notices: 0 },
  ] as const)("keeps notification behavior for $label without a Dock badge or replayed banner", async ({ section, completionUnseen, notices }) => {
    const { services, effects, helper } = await notificationFixture();

    services.reconcileSessions({
      type: "session_snapshot", revision: 1,
      sessions: Array.from({ length: 19 }, (_, index) => ({
        ...session, id: `session-${index}`, source: "Pi", section, completionUnseen,
      })),
    });

    expect(helper.presentedNotifications).toHaveLength(notices);
    expect(helper.presentedNewNotifications).toBe(false);
    expect(effects).toEqual([]);
  });

  it("does not notify or badge for a Ready Codex automation record", async () => {
    const { services, effects, helper } = await notificationFixture();

    services.reconcileSessions({
      type: "session_snapshot", revision: 1,
      sessions: [{
        ...session,
        id: "codex-exec",
        title: "Current message from a private prompt",
        source: "Codex",
        owner: "Codex",
        sessionClass: "automation",
        section: "ready",
        subtitle: "Ready to continue",
      }],
    });

    expect(helper.presentedNotifications).toEqual([]);
    expect(effects).toEqual([]);
  });

  it("notifies only when a session enters an attention state", async () => {
    const { services, helper } = await notificationFixture();
    const piSession = { ...session, source: "Pi" };
    services.reconcileSessions({ type: "session_snapshot", revision: 1, sessions: [piSession] });
    services.reconcileSessions({
      type: "session_snapshot",
      revision: 2,
      sessions: [{ ...piSession, section: "needs_you", subtitle: "Approval required" }],
    });
    services.reconcileSessions({
      type: "session_snapshot",
      revision: 3,
      sessions: [{ ...piSession, section: "needs_you", subtitle: "Approval required" }],
    });

    const attention = helper.notificationPresentations.flatMap(({ notifications }) =>
      notifications).filter(({ body }) => body === "Pi needs you");
    expect(new Set(attention.map(({ id }) => id)).size).toBe(1);
  });
});
