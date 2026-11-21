import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { saveNativeHelperDiagnostic } from "./native-helper-diagnostics.js";
import { navigationRecorder } from "./navigation-diagnostics.js";
import {
  NATIVE_HELPER_MAX_FRAME_BYTES,
  NATIVE_HELPER_MAX_TEXT_BYTES,
  nativeHelperResponseSchema,
  type AppSettings,
  type NativeHelperFocusTarget,
  type NativeHelperCursorClaudeTabTarget,
  type NativeHelperCodexThreadTarget,
  type NativeHelperClaudeAttachTarget,
  type NativeHelperGhosttyResumeDispatch,
  type NativeHelperGhosttyResumeTarget,
  type NativeHelperProcessProvenanceResult,
  type NativeHelperProcessProvenanceTarget,
  type NativeHelperNotification,
  type NativeHelperNotificationPermission,
  type NativeHelperPiRestorationCandidate,
  type NativeHelperPiRestorationUpdate,
  type NativeHelperPill,
  type NativeHelperTerminalTarget,
  type NativeHelperGhosttyTerminalView,
  type NativeHelperGhosttyBinding,
  type NativeHelperProcessIdentity,
  type NativeHelperResponse,
  type NativeHelperScreen,
  type NativeHelperUsageGlance,
} from "@agent-visor/protocol";

export interface NativeHelperAdapter {
  /** Prepare exact Ghostty surface identity without focusing or sending input. */
  prepareTerminal?(target: NativeHelperTerminalTarget, conversationOnly?: boolean): Promise<void>;
  prepareGhosttyBinding?(target: NativeHelperGhosttyBinding, processes: NativeHelperProcessIdentity[]): Promise<void>;
  ghosttyTerminalViews?(conversationTitles?: readonly string[]): Promise<NativeHelperGhosttyTerminalView[]>;
  focusGhosttyTerminal?(target: NativeHelperGhosttyTerminalView): Promise<void>;
  ghosttyBindingStatus?(): Promise<boolean>;
  resolveGhosttyBinding?(nonce: string): Promise<NativeHelperGhosttyBinding>;
  focusGhosttyBinding?(target: NativeHelperGhosttyBinding): Promise<void>;
  /** False when the signed helper process is not available for a real action. */
  isAvailable?(): boolean;
  screenTopology(): Promise<NativeHelperScreen[]>;
  accessibilityStatus(): Promise<boolean>;
  notificationStatus(): Promise<NativeHelperNotificationPermission>;
  requestNotifications(): Promise<void>;
  reconcileNotifications(
    notifications: NativeHelperNotification[],
    presentNew: boolean,
  ): Promise<void>;
  reconcilePiRestoration(update: NativeHelperPiRestorationUpdate): Promise<void>;
  requestAccessibility(): Promise<void>;
  openAccessibilitySettings(): Promise<void>;
  presentPills(
    pills: NativeHelperPill[],
    usageGlances: NativeHelperUsageGlance[],
    shortcutModifierFamily?: AppSettings["sessionShortcutModifierFamily"],
    hotkeyTrigger?: AppSettings["hotkeyTrigger"],
    customHotkeyCombo?: AppSettings["customHotkeyCombo"],
    navigatorPills?: NativeHelperPill[],
    pillScreen?: AppSettings["pillScreen"],
    fullScreenPolicy?: AppSettings["fullScreenPolicy"],
    menuBarIconEnabled?: AppSettings["menuBarIconEnabled"],
  ): Promise<void>;
  focus(target: NativeHelperFocusTarget): Promise<void>;
  focusCursorClaudeTab?(target: NativeHelperCursorClaudeTabTarget): Promise<void>;
  openCodexThread(target: NativeHelperCodexThreadTarget): Promise<void>;
  /** Attach to a Claude background job in a new window of the running terminal. */
  openClaudeAttach(target: NativeHelperClaudeAttachTarget): Promise<void>;
  openGhosttyResume(target: NativeHelperGhosttyResumeTarget): Promise<NativeHelperGhosttyResumeDispatch>;
  readProcessProvenance(target: NativeHelperProcessProvenanceTarget): Promise<NativeHelperProcessProvenanceResult>;
  focusTerminal(target: NativeHelperTerminalTarget, conversationOnly?: boolean): Promise<void>;
  sendTerminal(target: NativeHelperTerminalTarget, text: string, submit: boolean): Promise<void>;
  cancelTerminal(target: NativeHelperTerminalTarget): Promise<void>;
  /** Send Claude Code's provider-native Shift+Tab to the exact terminal. */
  cyclePermissionMode(target: NativeHelperTerminalTarget): Promise<void>;
}

export type NativeHelperEvent = Extract<NativeHelperResponse, { type: "event" }>;

export class NativeHelperRequestTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeHelperRequestTooLargeError";
  }
}

type NativeHelperFailureReason = Extract<NativeHelperResponse, { ok: false }>['error']['reason'];

/** A typed helper failure preserves the native classification for retry policy. */
export class NativeHelperRequestError extends Error {
  readonly reason: NativeHelperFailureReason;
  readonly systemCode: number | undefined;

  constructor(message: string, reason?: NativeHelperFailureReason, systemCode?: number) {
    super(message);
    this.name = "NativeHelperRequestError";
    this.reason = reason;
    this.systemCode = systemCode;
  }
}

/**
 * Serialize one helper request completely before touching the socket. The
 * helper protocol uses a four-byte length prefix around a JSON payload; doing
 * both bounds checks here makes an oversized terminal send fail atomically
 * instead of writing a partial request. The caller owns the generated id so
 * it can use the same identity for pending/error handling.
 */
export function serializeNativeHelperRequest(
  method: string,
  params?: unknown,
  id = randomUUID(),
): { id: string; frame: Buffer } {
  if (method === "send_terminal" && isRecord(params) && typeof params.text === "string") {
    const textBytes = Buffer.byteLength(params.text, "utf8");
    if (textBytes > NATIVE_HELPER_MAX_TEXT_BYTES) {
      throw new NativeHelperRequestTooLargeError(
        `Terminal text exceeds the ${NATIVE_HELPER_MAX_TEXT_BYTES}-byte helper limit.`,
      );
    }
  }
  const body = Buffer.from(JSON.stringify({
    version: 1,
    id,
    method,
    ...(params === undefined ? {} : { params }),
  }));
  if (body.byteLength > NATIVE_HELPER_MAX_FRAME_BYTES) {
    throw new NativeHelperRequestTooLargeError(
      `The native helper request exceeds the ${NATIVE_HELPER_MAX_FRAME_BYTES}-byte frame limit.`,
    );
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.byteLength);
  return { id, frame: Buffer.concat([header, body]) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class FakeNativeHelper implements NativeHelperAdapter {
  readonly ghosttyBindingPreparationRequests: Array<{ target: NativeHelperGhosttyBinding; processes: NativeHelperProcessIdentity[] }> = [];
  async prepareGhosttyBinding(target: NativeHelperGhosttyBinding, processes: NativeHelperProcessIdentity[]): Promise<void> {
    this.ghosttyBindingPreparationRequests.push(structuredClone({ target, processes }));
  }
  readonly terminalPreparationRequests: NativeHelperTerminalTarget[] = [];
  readonly terminalPreparationPolicies: boolean[] = [];
  readonly terminalFocusPolicies: Array<boolean | undefined> = [];
  readonly ghosttyTerminalFocusRequests: NativeHelperGhosttyTerminalView[] = [];
  ghosttyViews: NativeHelperGhosttyTerminalView[] = [];
  async ghosttyTerminalViews() { return structuredClone(this.ghosttyViews); }
  async focusGhosttyTerminal(target: NativeHelperGhosttyTerminalView) {
    this.ghosttyTerminalFocusRequests.push(structuredClone(target));
  }
  ghosttyBindingAvailable = false;
  ghosttyBinding: NativeHelperGhosttyBinding | undefined;
  readonly ghosttyBindingResolveRequests: string[] = [];
  readonly ghosttyBindingFocusRequests: NativeHelperGhosttyBinding[] = [];
  async ghosttyBindingStatus(): Promise<boolean> { return this.ghosttyBindingAvailable; }
  async resolveGhosttyBinding(nonce: string): Promise<NativeHelperGhosttyBinding> {
    this.ghosttyBindingResolveRequests.push(nonce);
    if (!this.ghosttyBinding || this.ghosttyBinding.nonce !== nonce) {
      throw new Error("The requested Ghostty binding is unavailable.");
    }
    return structuredClone(this.ghosttyBinding);
  }
  async focusGhosttyBinding(target: NativeHelperGhosttyBinding): Promise<void> {
    this.ghosttyBindingFocusRequests.push(structuredClone(target));
  }
  readonly focusRequests: NativeHelperFocusTarget[] = [];
  readonly codexThreadRequests: NativeHelperCodexThreadTarget[] = [];
  readonly claudeAttachRequests: NativeHelperClaudeAttachTarget[] = [];
  readonly ghosttyResumeRequests: NativeHelperGhosttyResumeTarget[] = [];
  readonly ghosttyResumeDispatches: NativeHelperGhosttyResumeDispatch[] = [];
  ghosttyResumeDispatch?: NativeHelperGhosttyResumeDispatch;
  ghosttyResumeError?: Error;
  processProvenanceResult?: NativeHelperProcessProvenanceResult;
  readonly terminalFocusRequests: NativeHelperTerminalTarget[] = [];
  readonly terminalSendRequests: Array<{ target: NativeHelperTerminalTarget; text: string; submit: boolean }> = [];
  readonly terminalCancelRequests: NativeHelperTerminalTarget[] = [];
  readonly cyclePermissionModeRequests: NativeHelperTerminalTarget[] = [];
  presentedPills: NativeHelperPill[] = [];
  presentedNotifications: NativeHelperNotification[] = [];
  presentedNewNotifications = false;
  piRestorationCandidates: NativeHelperPiRestorationCandidate[] = [];
  piRestorationLiveSessionIds: string[] = [];
  piRestorationRemovedSessionIds: string[] = [];
  invalidatedPiRestoration = false;
  readonly notificationPresentations: Array<{
    notifications: NativeHelperNotification[];
    presentNew: boolean;
  }> = [];
  /** IDs that the native controller would schedule for each reconciliation. */
  readonly newlyPresentedNotificationIDs: string[][] = [];
  presentedNavigatorPills: NativeHelperPill[] = [];
  presentedUsageGlances: NativeHelperUsageGlance[] = [];
  shortcutModifierFamily: AppSettings["sessionShortcutModifierFamily"] = "optionCommand";
  hotkeyTrigger: AppSettings["hotkeyTrigger"] = "shift";
  customHotkeyCombo: AppSettings["customHotkeyCombo"] = null;
  pillScreen: AppSettings["pillScreen"] = { mode: "automatic" };
  fullScreenPolicy: AppSettings["fullScreenPolicy"] = "onDemand";
  menuBarIconEnabled = true;
  requestedAccessibility = false;
  requestedNotifications = false;
  openedAccessibilitySettings = false;

  private readonly screens: NativeHelperScreen[];
  private readonly trusted: boolean;
  private readonly notificationPermission: NativeHelperNotificationPermission;

  constructor(options: {
    screens?: NativeHelperScreen[];
    trusted?: boolean;
    notifications?: NativeHelperNotificationPermission;
  } = {}) {
    this.screens = structuredClone(options.screens ?? []);
    this.trusted = options.trusted ?? false;
    this.notificationPermission = options.notifications ?? "not_determined";
  }

  isAvailable(): boolean { return true; }

  async screenTopology(): Promise<NativeHelperScreen[]> {
    return structuredClone(this.screens);
  }

  async accessibilityStatus(): Promise<boolean> {
    return this.trusted;
  }

  async notificationStatus(): Promise<NativeHelperNotificationPermission> {
    return this.notificationPermission;
  }

  async requestNotifications(): Promise<void> {
    this.requestedNotifications = true;
  }

  async reconcileNotifications(
    notifications: NativeHelperNotification[],
    presentNew: boolean,
  ): Promise<void> {
    const currentIDs = new Set(notifications.map(({ id }) => id));
    this.newlyPresentedNotificationIDs.push(presentNew
      ? notifications
        .filter(({ id }) => !this.knownNotificationIDs.has(id))
        .map(({ id }) => id)
      : []);
    this.knownNotificationIDs = currentIDs;
    this.presentedNotifications = structuredClone(notifications);
    this.presentedNewNotifications = presentNew;
    this.notificationPresentations.push({
      notifications: structuredClone(notifications),
      presentNew,
    });
  }

  private knownNotificationIDs = new Set<string>();

  async reconcilePiRestoration(update: NativeHelperPiRestorationUpdate): Promise<void> {
    this.piRestorationCandidates = structuredClone(update.candidates);
    this.piRestorationLiveSessionIds = structuredClone(update.liveSessionIds);
    this.piRestorationRemovedSessionIds = structuredClone(update.removeCandidateSessionIds);
    this.invalidatedPiRestoration = update.cleanTermination;
  }

  async requestAccessibility(): Promise<void> {
    this.requestedAccessibility = true;
  }

  async openAccessibilitySettings(): Promise<void> {
    this.openedAccessibilitySettings = true;
  }

  async presentPills(
    pills: NativeHelperPill[],
    usageGlances: NativeHelperUsageGlance[],
    shortcutModifierFamily: AppSettings["sessionShortcutModifierFamily"] = "optionCommand",
    hotkeyTrigger: AppSettings["hotkeyTrigger"] = "shift",
    customHotkeyCombo: AppSettings["customHotkeyCombo"] = null,
    navigatorPills: NativeHelperPill[] = pills,
    pillScreen: AppSettings["pillScreen"] = { mode: "automatic" },
    fullScreenPolicy: AppSettings["fullScreenPolicy"] = "onDemand",
    menuBarIconEnabled?: AppSettings["menuBarIconEnabled"],
  ): Promise<void> {
    this.presentedPills = structuredClone(pills);
    this.presentedNavigatorPills = structuredClone(navigatorPills);
    this.presentedUsageGlances = structuredClone(usageGlances);
    this.shortcutModifierFamily = shortcutModifierFamily;
    this.hotkeyTrigger = hotkeyTrigger;
    this.customHotkeyCombo = customHotkeyCombo;
    this.pillScreen = structuredClone(pillScreen);
    this.fullScreenPolicy = fullScreenPolicy;
    if (menuBarIconEnabled !== undefined) this.menuBarIconEnabled = menuBarIconEnabled;
  }

  async focus(target: NativeHelperFocusTarget): Promise<void> {
    this.focusRequests.push(structuredClone(target));
  }

  async prepareTerminal(target: NativeHelperTerminalTarget, conversationOnly = true): Promise<void> {
    this.terminalPreparationRequests.push(structuredClone(target));
    this.terminalPreparationPolicies.push(conversationOnly);
  }

  async openCodexThread(target: NativeHelperCodexThreadTarget): Promise<void> {
    this.codexThreadRequests.push(structuredClone(target));
  }

  async openClaudeAttach(target: NativeHelperClaudeAttachTarget): Promise<void> {
    this.claudeAttachRequests.push(structuredClone(target));
  }

  async openGhosttyResume(target: NativeHelperGhosttyResumeTarget): Promise<NativeHelperGhosttyResumeDispatch> {
    if (this.ghosttyResumeError) throw this.ghosttyResumeError;
    this.ghosttyResumeRequests.push(structuredClone(target));
    const dispatch = structuredClone(this.ghosttyResumeDispatch ?? {
      attemptId: target.attemptId,
      provider: target.provider,
      sessionId: target.sessionId,
      applicationPID: 40_001,
      processStartToken: "fixture-ghostty-resume-process",
      windowId: "fixture-window",
      tabId: "fixture-tab",
      terminalId: "fixture-terminal",
      nonce: target.nonce,
      dispatchedAt: new Date().toISOString(),
    });
    this.ghosttyResumeDispatches.push(structuredClone(dispatch));
    return dispatch;
  }

  async readProcessProvenance(_target: NativeHelperProcessProvenanceTarget): Promise<NativeHelperProcessProvenanceResult> {
    if (this.processProvenanceResult) return structuredClone(this.processProvenanceResult);
    throw new Error("The fixture native helper has no process provenance.");
  }

  async focusTerminal(target: NativeHelperTerminalTarget, conversationOnly?: boolean): Promise<void> {
    this.terminalFocusRequests.push(structuredClone(target));
    this.terminalFocusPolicies.push(conversationOnly);
  }

  async sendTerminal(target: NativeHelperTerminalTarget, text: string, submit: boolean): Promise<void> {
    this.terminalSendRequests.push(structuredClone({ target, text, submit }));
  }

  async cancelTerminal(target: NativeHelperTerminalTarget): Promise<void> {
    this.terminalCancelRequests.push(structuredClone(target));
  }

  async cyclePermissionMode(target: NativeHelperTerminalTarget): Promise<void> {
    this.cyclePermissionModeRequests.push(structuredClone(target));
  }
}

export class UnavailableNativeHelper implements NativeHelperAdapter {
  isAvailable(): boolean { return false; }
  async screenTopology(): Promise<NativeHelperScreen[]> { return []; }
  async accessibilityStatus(): Promise<boolean> { return false; }
  async notificationStatus(): Promise<NativeHelperNotificationPermission> { return "not_determined"; }
  async requestNotifications(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async reconcileNotifications(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async reconcilePiRestoration(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async requestAccessibility(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async openAccessibilitySettings(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async presentPills(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async focus(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async openCodexThread(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async openClaudeAttach(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async openGhosttyResume(): Promise<NativeHelperGhosttyResumeDispatch> {
    throw new Error("The signed native helper is unavailable.");
  }
  async readProcessProvenance(): Promise<NativeHelperProcessProvenanceResult> {
    throw new Error("The signed native helper is unavailable.");
  }
  async focusTerminal(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async sendTerminal(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async cancelTerminal(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
  async cyclePermissionMode(): Promise<void> { throw new Error("The signed native helper is unavailable."); }
}

export async function retryNativeHelperStart<T>(start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return start();
  }
}

export class NativeHelperProcess implements NativeHelperAdapter {
  private buffer = Buffer.alloc(0);
  private closed = false;
  private failure: Error | undefined;
  private diagnosticWrite: Promise<void> | undefined;
  private readonly diagnosticRoot = process.env.AGENT_VISOR_DATA_DIR;
  private readonly pending = new Map<string, {
    method: string;
    resolve: (response: Exclude<NativeHelperResponse, { type: "event" }>) => void;
    reject: (error: Error) => void;
    deadline: NodeJS.Timeout;
  }>();

  private constructor(
    private readonly child: ChildProcess,
    private readonly socket: Socket,
    private readonly root: string,
    private readonly onEvent: (event: NativeHelperEvent) => void,
  ) {
    socket.on("data", (data) => this.ingest(Buffer.from(data)));
    socket.once("close", () => this.fail(new Error("The native helper connection closed.")));
    socket.once("error", (error) => this.fail(error));
    child.once("exit", () => this.fail(new Error("The native helper exited.")));
  }

  isAvailable(): boolean { return !this.closed && !this.failure; }

  static async start(
    executable: string,
    onEvent: (event: NativeHelperEvent) => void,
  ): Promise<NativeHelperProcess> {
    const root = await mkdtemp(path.join(os.tmpdir(), "agent-visor-native-"));
    const socketPath = path.join(root, "helper.sock");
    // LaunchServices does not inherit the caller's fixture environment.
    // Forward only the existing, explicitly enabled test controls so an
    // isolated acceptance helper cannot create global menu items/hotkeys.
    const fixtureArguments = process.env.AGENT_VISOR_TEST_HELPER_FIXTURE === "1"
      ? ["-g", ...["AGENT_VISOR_TEST_HELPER_FIXTURE", "AGENT_VISOR_DATA_DIR", "AGENT_VISOR_TEST_GHOSTTY_VIEWS_DELAY_MS", "AGENT_VISOR_TEST_HELPER_HOLD"]
        .flatMap(key => process.env[key] ? ["--env", `${key}=${process.env[key]}`] : [])] : [];
    const child = spawn("/usr/bin/open", [
      "-n",
      "-W",
      ...fixtureArguments,
      path.resolve(executable, "../../.."),
      "--args",
      "--socket",
      socketPath,
      ...(fixtureArguments.length ? ["--fixture"] : []),
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let spawnError: Error | undefined;
    child.once("error", (error) => { spawnError = error; });
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString("utf8")).slice(-16_384);
    });

    try {
      await waitForSocket(socketPath, child, () => stderr, () => spawnError);
      const socket = net.createConnection(socketPath);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      return new NativeHelperProcess(child, socket, root, onEvent);
    } catch (error) {
      child.kill("SIGTERM");
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  async screenTopology(): Promise<NativeHelperScreen[]> {
    const response = await this.request("screen_topology");
    if (response.result.type !== "screen_topology") throw new Error("Unexpected helper response.");
    return response.result.screens;
  }

  async accessibilityStatus(): Promise<boolean> {
    const response = await this.request("accessibility_status");
    if (response.result.type !== "accessibility_status") throw new Error("Unexpected helper response.");
    return response.result.trusted;
  }

  async requestAccessibility(): Promise<void> {
    await this.accepted("request_accessibility");
  }

  async notificationStatus(): Promise<NativeHelperNotificationPermission> {
    const response = await this.request("notification_status");
    if (response.result.type !== "notification_status") {
      throw new Error("Unexpected helper response.");
    }
    return response.result.status;
  }

  async requestNotifications(): Promise<void> {
    await this.accepted("request_notifications");
  }

  async reconcileNotifications(
    notifications: NativeHelperNotification[],
    presentNew: boolean,
  ): Promise<void> {
    await this.accepted("reconcile_notifications", { notifications, presentNew });
  }

  async reconcilePiRestoration(update: NativeHelperPiRestorationUpdate): Promise<void> {
    await this.accepted("reconcile_pi_restoration", update);
  }

  async openAccessibilitySettings(): Promise<void> {
    await this.accepted("open_accessibility_settings");
  }

  async presentPills(
    pills: NativeHelperPill[],
    usageGlances: NativeHelperUsageGlance[],
    shortcutModifierFamily?: AppSettings["sessionShortcutModifierFamily"],
    hotkeyTrigger?: AppSettings["hotkeyTrigger"],
    customHotkeyCombo?: AppSettings["customHotkeyCombo"],
    navigatorPills?: NativeHelperPill[],
    pillScreen?: AppSettings["pillScreen"],
    fullScreenPolicy?: AppSettings["fullScreenPolicy"],
    menuBarIconEnabled?: AppSettings["menuBarIconEnabled"],
  ): Promise<void> {
    await this.accepted("present_pills", {
      pills,
      ...(navigatorPills ? { navigatorPills } : {}),
      usageGlances,
      ...(shortcutModifierFamily ? { shortcutModifierFamily } : {}),
      ...(pillScreen ? { pillScreen } : {}),
      ...(fullScreenPolicy ? { fullScreenPolicy } : {}),
      ...(menuBarIconEnabled !== undefined ? { menuBarIconEnabled } : {}),
      ...(hotkeyTrigger ? { hotkeyTrigger, customHotkeyCombo } : {}),
    });
  }

  async focus(target: NativeHelperFocusTarget): Promise<void> {
    await this.accepted("focus", { target });
  }

  async focusCursorClaudeTab(target: NativeHelperCursorClaudeTabTarget): Promise<void> {
    await this.accepted("focus_cursor_claude_tab", { target });
  }

  async prepareTerminal(target: NativeHelperTerminalTarget, conversationOnly = true): Promise<void> {
    await this.accepted("prepare_terminal", { target, conversationOnly });
  }

  async openCodexThread(target: NativeHelperCodexThreadTarget): Promise<void> {
    await this.accepted("open_codex_thread", { target });
  }

  async openClaudeAttach(target: NativeHelperClaudeAttachTarget): Promise<void> {
    await this.accepted("open_claude_attach", { target });
  }

  async openGhosttyResume(target: NativeHelperGhosttyResumeTarget): Promise<NativeHelperGhosttyResumeDispatch> {
    const response = await this.request("open_ghostty_resume", { target });
    if (response.result.type !== "ghostty_resume_dispatched") {
      throw new Error("Unexpected helper response.");
    }
    return response.result.dispatch;
  }

  async readProcessProvenance(target: NativeHelperProcessProvenanceTarget): Promise<NativeHelperProcessProvenanceResult> {
    const response = await this.request("read_process_provenance", { target });
    if (response.result.type !== "process_provenance") {
      throw new Error("Unexpected helper response.");
    }
    return response.result.state === "available"
      ? { state: "available", value: response.result.value }
      : { state: "unavailable", reason: response.result.reason };
  }

  async ghosttyTerminalViews(conversationTitles?: readonly string[]): Promise<NativeHelperGhosttyTerminalView[]> {
    let response = await this.request("ghostty_terminal_views");
    if (response.result.type !== "ghostty_terminal_views") throw new Error("Unexpected helper response.");
    if (conversationTitles?.length) {
      const catalog = new Set(conversationTitles);
      const matches = [...new Set(response.result.views.flatMap(view => {
        const name = /^[✳◐◑] /.test(view.title) ? view.title.slice(2) : view.title;
        return catalog.has(name) ? [name] : [];
      }))];
      if (matches.length) {
        response = await this.request("ghostty_terminal_views", { conversationTitles: matches });
        if (response.result.type !== "ghostty_terminal_views") throw new Error("Unexpected helper response.");
      }
    }
    return response.result.views;
  }

  async focusGhosttyTerminal(target: NativeHelperGhosttyTerminalView): Promise<void> {
    await this.accepted("focus_ghostty_terminal", { target });
  }

  async ghosttyBindingStatus(): Promise<boolean> {
    const response = await this.request("ghostty_binding_status");
    if (response.result.type !== "ghostty_binding_status") {
      throw new Error("Unexpected helper response.");
    }
    return response.result.available;
  }

  async resolveGhosttyBinding(nonce: string): Promise<NativeHelperGhosttyBinding> {
    const response = await this.request("resolve_ghostty_binding", { nonce });
    if (response.result.type !== "ghostty_binding") {
      throw new Error("Unexpected helper response.");
    }
    return response.result.binding;
  }

  async focusGhosttyBinding(target: NativeHelperGhosttyBinding): Promise<void> {
    await this.accepted("focus_ghostty_binding", { target });
  }

  async prepareGhosttyBinding(target: NativeHelperGhosttyBinding, processes: NativeHelperProcessIdentity[]): Promise<void> {
    await this.accepted("prepare_ghostty_binding", { target, processes });
  }

  async focusTerminal(target: NativeHelperTerminalTarget, conversationOnly?: boolean): Promise<void> {
    await this.accepted("focus_terminal", { target, ...(conversationOnly !== undefined ? { conversationOnly } : {}) });
  }

  async sendTerminal(target: NativeHelperTerminalTarget, text: string, submit: boolean): Promise<void> {
    await this.accepted("send_terminal", { target, text, submit });
  }

  async cancelTerminal(target: NativeHelperTerminalTarget): Promise<void> {
    await this.accepted("cancel_terminal", { target });
  }

  async cyclePermissionMode(target: NativeHelperTerminalTarget): Promise<void> {
    await this.accepted("cycle_permission_mode", { target });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    let invalidationError: unknown;
    try {
      await this.reconcilePiRestoration({
        candidates: [],
        liveSessionIds: [],
        removeCandidateSessionIds: [],
        cleanTermination: true,
      });
    } catch (error) {
      invalidationError = error;
    }
    this.closed = true;
    this.socket.end();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
      ]);
      if (!graceful) {
        this.child.kill("SIGTERM");
        await exited;
      }
    }
    await this.diagnosticWrite;
    await rm(this.root, { recursive: true, force: true });
    if (invalidationError) throw invalidationError;
  }

  private async accepted(method: string, params?: unknown): Promise<void> {
    const response = await this.request(method, params);
    if (response.result.type !== "accepted") throw new Error("Unexpected helper response.");
  }

  private request(method: string, params?: unknown) {
    const trace = navigationRecorder(method);
    if (this.closed || this.failure) {
      trace("helper_response", { method, outcome: "connection_closed" });
      return Promise.reject(this.failure ?? new Error("The native helper is closed."));
    }
    let serialized: { id: string; frame: Buffer };
    try {
      serialized = serializeNativeHelperRequest(method, params);
    } catch (error) {
      return Promise.reject(error);
    }
    const { id, frame } = serialized;
    trace("helper_request", { method, requestId: id });

    return new Promise<Extract<NativeHelperResponse, { ok: true }>>((resolve, reject) => {
      // Allow the Cursor helper up to three verified attempts at the tab, then its wait for the message field.
      const timeoutMs = method === "focus_cursor_claude_tab" ? 12_000 : 3_000;
      const deadline = setTimeout(() => {
        this.pending.delete(id);
        trace("helper_response", { method, requestId: id, outcome: "timeout" });
        reject(new Error(`The native helper did not answer ${method}.`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (response) => {
          trace("helper_response", {
            method, requestId: id, outcome: response.ok ? "accepted" : "failed",
            retriedAfter: response.ok
              ? "retriedAfter" in response.result ? response.result.retriedAfter : undefined
              : response.error.retriedAfter,
            ...(!response.ok ? { reason: response.error.reason, systemCode: response.error.systemCode,
              windowEvidence: response.error.windowEvidence, tabHitEvidence: response.error.tabHitEvidence,
              tabStripEvidence: response.error.tabStripEvidence } : {}),
          });
          if (response.ok) resolve(response);
          else reject(new NativeHelperRequestError(
            response.error.message,
            response.error.reason,
            response.error.systemCode,
          ));
        },
        reject: (error) => {
          trace("helper_response", { method, requestId: id, outcome: "failed" });
          reject(error);
        },
        deadline,
      });
      this.socket.write(frame);
    });
  }

  private ingest(data: Buffer): void {
    if (this.closed || this.failure) return;
    this.buffer = Buffer.concat([this.buffer, data]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32BE(0);
      if (size > NATIVE_HELPER_MAX_FRAME_BYTES) {
        this.recordProtocolError("oversized_frame", size);
        this.fail(new Error("The native helper sent an oversized frame."));
        return;
      }
      if (this.buffer.length < size + 4) return;
      const raw = this.buffer.subarray(4, size + 4);
      this.buffer = this.buffer.subarray(size + 4);
      let value: unknown;
      try { value = JSON.parse(raw.toString("utf8")); } catch {
        this.recordProtocolError("invalid_json", size);
        this.rejectInvalidMessage(new Error("The native helper sent invalid JSON."));
        continue;
      }
      const parsed = nativeHelperResponseSchema.safeParse(value);
      if (!parsed.success) {
        this.recordProtocolError("invalid_response", size, value, parsed.error.issues);
        this.rejectInvalidMessage(new Error("The native helper sent an invalid response."), value);
        continue;
      }
      if ("type" in parsed.data) {
        this.onEvent(parsed.data);
        continue;
      }
      const pending = this.pending.get(parsed.data.id);
      if (!pending) continue;
      clearTimeout(pending.deadline);
      this.pending.delete(parsed.data.id);
      pending.resolve(parsed.data);
    }
  }

  /** A complete frame can be discarded without losing the next frame boundary. */
  private rejectInvalidMessage(error: Error, value?: unknown): void {
    const id = isRecord(value) && typeof value.id === "string" ? value.id : undefined;
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.deadline);
        this.pending.delete(id);
        pending.reject(error);
      }
      return;
    }
    if (isRecord(value) && value.type === "event") return;
    // Without a response identity, in-flight actions have an uncertain outcome.
    // Reject them once; never replay terminal input or approval actions.
    this.rejectPending(error);
  }

  private recordProtocolError(
    kind: Parameters<typeof saveNativeHelperDiagnostic>[1],
    size: number,
    value?: unknown,
    issues: Parameters<typeof saveNativeHelperDiagnostic>[4] = [],
  ): void {
    if (this.diagnosticWrite) return;
    this.diagnosticWrite = saveNativeHelperDiagnostic(
      this.diagnosticRoot ?? this.root, kind, size, value, issues,
      [...this.pending.values()].map(pending => pending.method),
    ).catch(() => { console.warn("Agent Visor could not save native helper protocol diagnostics."); });
  }

  private fail(error: Error): void {
    if (this.closed || this.failure) return;
    this.failure = error;
    this.buffer = Buffer.alloc(0);
    this.rejectPending(error);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.deadline);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

async function waitForSocket(
  socketPath: string,
  child: ChildProcess,
  stderr: () => string,
  spawnError: () => Error | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (spawnError()) throw spawnError()!;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The native helper exited during startup. ${stderr()}`.trim());
    }
    try {
      await stat(socketPath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("The native helper did not create its socket.");
}
