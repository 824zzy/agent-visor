import { createHash } from "node:crypto";
import {
  sessionHasUsableSessionResult,
  type AppSettings,
  type ChatPendingAction,
  type ClientMessage,
  type NativeHelperPiRestorationUpdate,
  type NativeServicesState,
  type SessionSnapshot,
} from "@agent-visor/protocol";
import type { NativeServicesSource } from "./server.js";
import type { AgentConnectionsRepository } from "./agent-connections.js";
import type { NativeHelperAdapter } from "./native-helper.js";
import type { SettingsRepository } from "./settings.js";
import type { UpdateState } from "./updates.js";

export type DesktopNativeEffect =
  | { action: "set_login_item"; enabled: boolean }
  | { action: "open_update"; url: string }
  | { action: "request_notifications" };

export class NativeServicesRepository implements NativeServicesSource {
  private revision = 0;
  private state: NativeServicesState;
  private readonly listeners = new Set<(state: NativeServicesState) => void>();
  /**
   * Attention observation is canonical session state, not the filtered list
   * currently eligible for native delivery. Keeping it separate means a row
   * that disappears because its route is unavailable does not look like a
   * new attention event when discovery later restores its route.
   */
  private previousAttentionKeys: Set<string> | undefined;
  /** IDs most recently sent to the native helper's deliverable projection. */
  private previousPresentedNotificationIDs: Set<string> | undefined;

  constructor(private readonly options: {
    settings: SettingsRepository;
    helper: NativeHelperAdapter;
    connections: AgentConnectionsRepository;
    codexHomeStatuses?: () => Promise<NativeServicesState["codexHomes"]>;
    currentVersion: string;
    checkUpdates: () => Promise<UpdateState>;
    pendingAction?: (sessionId: string) => ChatPendingAction | undefined;
    piRestorationUpdate?: () => NativeHelperPiRestorationUpdate;
    emitDesktop: (effect: DesktopNativeEffect) => void;
  }) {
    this.state = {
      type: "native_services_state",
      revision: 0,
      settings: options.settings.current(),
      permissions: { accessibility: "needed", notifications: "not_determined" },
      agents: options.connections.current(),
      codexHomes: [],
      pillScreens: [],
      update: { status: "idle", currentVersion: options.currentVersion },
    };
  }

  async start(): Promise<void> {
    this.options.settings.subscribe((settings) => {
      const homesChanged = JSON.stringify(settings.codexHomes) !== JSON.stringify(this.state.settings.codexHomes);
      this.publish({ settings });
      if (homesChanged) void this.refresh().catch((error: unknown) => {
        console.warn(`Agent Visor Codex home status refresh failed: ${String(error)}`);
      });
    });
    await this.refresh();
    if (this.state.permissions.notifications === "not_determined") {
      await this.options.helper.requestNotifications().catch(() => undefined);
    }
  }

  current(): NativeServicesState {
    return structuredClone(this.state);
  }

  subscribe(listener: (state: NativeServicesState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async action(message: Extract<ClientMessage, {
    type: "update_settings" | "native_service_action" | "set_agent_connection";
  }>): Promise<string | undefined> {
    try {
      if (message.type === "update_settings") {
        const previous = this.options.settings.current();
        const next = await this.options.settings.update(message.patch);
        if (next.launchAtLogin !== previous.launchAtLogin) {
          this.options.emitDesktop({ action: "set_login_item", enabled: next.launchAtLogin });
        }
        return undefined;
      }

      if (message.type === "set_agent_connection") {
        await this.options.connections.setEnabled(message.agent, message.enabled);
        this.publish({ agents: this.options.connections.current() });
        return undefined;
      }

      switch (message.action) {
      case "request_accessibility":
        await this.options.helper.requestAccessibility();
        break;
      case "open_accessibility_settings":
        await this.options.helper.openAccessibilitySettings();
        break;
      case "request_notifications":
        await this.options.helper.requestNotifications();
        this.options.emitDesktop({ action: "request_notifications" });
        return undefined;
      case "check_updates":
        await this.checkForUpdates();
        return undefined;
      case "open_update": {
        const url = this.state.update.releaseUrl;
        if (!url) return "No verified update is available.";
        this.options.emitDesktop({ action: "open_update", url });
        return undefined;
      }
      }
      await this.refresh();
      return undefined;
    } catch (error) {
      return String(error).slice(0, 1_024);
    }
  }

  setNotificationPermission(
    notifications: NativeServicesState["permissions"]["notifications"],
  ): void {
    this.publish({ permissions: { ...this.state.permissions, notifications } });
  }

  async checkForUpdates(): Promise<void> {
    this.publish({ update: { status: "checking", currentVersion: this.options.currentVersion } });
    this.publish({ update: await this.options.checkUpdates() });
  }

  reconcilePiRestoration(): void {
    void this.options.helper.reconcilePiRestoration(
      this.options.piRestorationUpdate?.() ?? {
        candidates: [], liveSessionIds: [], removeCandidateSessionIds: [], cleanTermination: false,
      },
    ).catch((error: unknown) => {
      console.warn(`Agent Visor Pi restoration update failed: ${String(error)}`);
    });
  }

  reconcileSessions(snapshot: SessionSnapshot): void {
    this.reconcilePiRestoration();
    const attentionKeys = new Set<string>();
    const notifications = snapshot.sessions.flatMap((session) => {
      // Headless Codex exec records are machine-owned. Keep them in the
      // session snapshot for search, but never turn their lifecycle into a
      // user-facing notification.
      if (session.sessionClass === "automation"
        || (session.section !== "needs_you" && session.section !== "ready")) return [];
      const pending = this.options.pendingAction?.(session.id);
      const approval = session.section === "needs_you" && pending?.type === "approval"
        ? pending
        : undefined;
      const key = approval
        ? `${session.id}|approval|${approval.toolUseId}`
        : `${session.id}|turn`;
      const currentRequest = session.section === "needs_you"
        && (session.attention === undefined || session.attention.evidence === "current");
      if (session.section === "ready" || currentRequest) {
        attentionKeys.add(key);
      }
      if (!sessionHasUsableSessionResult(session)) return [];
      return [{
        id: notificationId(key),
        sessionId: session.id,
        title: approval ? `${approval.toolName} needs approval` : session.title,
        ...(approval ? {
          subtitle: session.title,
          body: boundedJSON(approval.input),
          toolUseId: approval.toolUseId,
        } : {
          body: session.section === "needs_you"
            ? `${session.source} needs you`
            : `${session.source} is ready to continue`,
        }),
        sound: this.state.settings.notificationSound,
      }];
    });
    const previousKeys = this.previousAttentionKeys;
    // An empty startup snapshot contains no evidence with which to classify a
    // later persisted completion. Keep the canonical observation unseeded
    // until the first non-empty snapshot, while still recording an empty
    // deliverable set below.
    if (!(previousKeys === undefined && snapshot.sessions.length === 0)) {
      this.previousAttentionKeys = attentionKeys;
    }
    const previousPresentedIDs = this.previousPresentedNotificationIDs;
    const newlyObservedNotificationIDs = previousKeys === undefined
      ? new Set<string>()
      : new Set([...attentionKeys]
        .filter((key) => !previousKeys.has(key))
        .map(notificationId));
    const deliverableNotifications = previousPresentedIDs === undefined
      ? notifications
      : notifications.filter(({ id }) => previousPresentedIDs.has(id)
        || newlyObservedNotificationIDs.has(id));
    const newlyDeliverableNotificationIDs = new Set(
      deliverableNotifications
        .filter(({ id }) => newlyObservedNotificationIDs.has(id))
        .map(({ id }) => id),
    );
    this.previousPresentedNotificationIDs = new Set(deliverableNotifications.map(({ id }) => id));
    void this.options.helper.reconcileNotifications(
      deliverableNotifications,
      newlyDeliverableNotificationIDs.size > 0,
    ).catch((error: unknown) => {
      console.warn(`Agent Visor notification update failed: ${String(error)}`);
    });
  }

  async refresh(): Promise<void> {
    const accessibility = await this.options.helper.accessibilityStatus();
    const notifications = await this.options.helper.notificationStatus();
    const screens = await this.options.helper.screenTopology();
    const codexHomes = await this.options.codexHomeStatuses?.().catch(() => []) ?? [];
    await this.options.connections.refresh();
    this.publish({
      permissions: {
        accessibility: accessibility ? "granted" : "needed",
        notifications,
      },
      agents: this.options.connections.current(),
      codexHomes,
      pillScreens: screens.map(({ displayId, displayUuid, name, isBuiltIn, isMain }) => ({
        displayId, ...(displayUuid ? { displayUuid } : {}), name, isBuiltIn, isMain,
      })),
    });
    await this.addDisplayUuidToLegacyPillScreen();
  }

  // Upgrade an older ID-and-name preference only when both match a live screen.
  private async addDisplayUuidToLegacyPillScreen(): Promise<void> {
    const preference = this.options.settings.current().pillScreen;
    if (preference.mode !== "specific" || preference.displayUuid) return;
    const screen = this.state.pillScreens.find(({ displayId, name }) =>
      displayId === preference.displayId && name === preference.name);
    if (!screen?.displayUuid) return;
    await this.options.settings.update({
      pillScreen: { ...preference, displayUuid: screen.displayUuid },
    });
  }

  private publish(patch: Partial<Omit<NativeServicesState, "type" | "revision">>): void {
    const next = { ...this.state, ...patch };
    if (JSON.stringify({ ...next, revision: 0 }) === JSON.stringify({ ...this.state, revision: 0 })) {
      return;
    }
    this.revision += 1;
    this.state = { ...next, revision: this.revision };
    for (const listener of this.listeners) listener(this.current());
  }
}

function notificationId(key: string): string {
  return `attention-${createHash("sha256").update(key).digest("hex")}`;
}

function boundedJSON(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  return text.length > 240 ? text.slice(0, 240) : text;
}
