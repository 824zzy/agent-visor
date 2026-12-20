import path from "node:path";
import { navigationStep } from "./navigation-diagnostics.js";
import { SessionFocusUnavailableError } from "./session-focus-error.js";
import type {
  NativeHelperGhosttyResumeDispatch,
  NativeHelperGhosttyResumeTarget,
  NativeHelperGhosttyTerminalView,
  NativeHelperTerminalTarget,
} from "@agent-visor/protocol";
import type { NativeHelperAdapter } from "./native-helper.js";
import type { DiscoveredProviderSession, SessionControls } from "./sessions.js";
import { openClaudeBackgroundSession, type ClaudeBackgroundTarget } from "./claude-background.js";
import { openCursorWorkspace } from "./cursor-workspace.js";
import { openVSCodeClaudeTab, type VSCodeClaudeTabTarget } from "./vscode-claude-tab.js";
import { focusCmuxSurface, type CmuxSurfaceTarget } from "./providers/cmux.js";
import { focusHerdrSurface, prepareHerdrSurface, type HerdrSurfaceTarget } from "./providers/herdr.js";
import { isVerifiableProcessInstanceToken } from "./providers/shared.js";

type ActionReservation = {
  epoch: number;
  active: boolean;
};

export type NativeSessionControlsOptions = {
  openURL?: (url: string) => Promise<void>;
  openClaudeBackground?: (target: ClaudeBackgroundTarget) => Promise<void>;
  openCursor?: (cwd: string) => Promise<void>;
  openCmux?: (target: CmuxSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  openHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  prepareHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  openVSCodeClaude?: (target: VSCodeClaudeTabTarget, sessionId: string) => Promise<void>;
  openApplication?: (application: string) => Promise<void>;
};

// ponytail: bound queued + running provider actions per session. Raise this
// only with a memory/latency review.
export const MAX_NATIVE_SESSION_ACTIONS_PER_SESSION = 32;

export class NativeSessionControls implements SessionControls {
  private readonly preparedTerminalBySession = new Map<string, string>();
  private readonly preparedHerdrBySession = new Map<string, string>();
  private readonly pendingHerdrPreparationBySession = new Map<string, Promise<void>>();
  private focusSerial = 0;
  // Provider actions (focus and target preparation) are serialized per
  // session. Different sessions remain independent.
  private readonly actionQueueBySession = new Map<string, Promise<void>>();
  // An epoch invalidates work which was queued before repository removal. Keep
  // a bounded tombstone window so a removed session cannot retain unbounded
  // bookkeeping while still preventing an old queued action from reviving it.
  private readonly actionEpochBySession = new Map<string, number>();
  // Keep operation-owned reservations separate from the bounded tombstone
  // map. A delayed completion must remain invalid even if 512 unrelated
  // sessions evict the old session's numeric epoch and its ID is reused.
  // ponytail: reservations live only until their promise settles; add a
  // durable operation journal before allowing them to outlive an operation.
  private readonly actionReservationsBySession = new Map<string, Set<ActionReservation>>();
  /** Repeated clicks on one Claude job share the same native focus action. */
  private readonly claudeFocusByJob = new Map<string, Promise<void | "superseded">>();
  /** The latest requested target; alternating clicks must still supersede an older promise. */
  private latestClaudeFocusKey: string | undefined;

  private readonly helper: NativeHelperAdapter;
  private readonly openURL: (url: string) => Promise<void>;
  private readonly openClaudeBackground: (target: ClaudeBackgroundTarget) => Promise<void>;
  private readonly openCursor: (cwd: string) => Promise<void>;
  private readonly openCmux: (target: CmuxSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  private readonly openHerdr: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  private readonly prepareHerdr: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>;
  private readonly openVSCodeClaude: (target: VSCodeClaudeTabTarget, sessionId: string) => Promise<void>;
  private readonly openApplication: (application: string) => Promise<void>;

  constructor(helper: NativeHelperAdapter, options?: NativeSessionControlsOptions);
  constructor(
    helper: NativeHelperAdapter,
    openURL?: (url: string) => Promise<void>,
    openClaudeBackground?: (target: ClaudeBackgroundTarget) => Promise<void>,
    openCursor?: (cwd: string) => Promise<void>,
    openCmux?: (target: CmuxSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    openHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    prepareHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    openVSCodeClaude?: (target: VSCodeClaudeTabTarget, sessionId: string) => Promise<void>,
    openApplication?: (application: string) => Promise<void>,
  );
  constructor(
    helper: NativeHelperAdapter,
    openURLOrOptions?: ((url: string) => Promise<void>) | NativeSessionControlsOptions,
    openClaudeBackground?: (target: ClaudeBackgroundTarget) => Promise<void>,
    openCursor?: (cwd: string) => Promise<void>,
    openCmux?: (target: CmuxSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    openHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    prepareHerdr?: (target: HerdrSurfaceTarget, isCurrent: () => boolean) => Promise<void>,
    openVSCodeClaude?: (target: VSCodeClaudeTabTarget, sessionId: string) => Promise<void>,
    openApplication?: (application: string) => Promise<void>,
  ) {
    this.helper = helper;
    const options: NativeSessionControlsOptions = typeof openURLOrOptions === "object" && openURLOrOptions !== null
      ? openURLOrOptions
      : {
          ...(openURLOrOptions ? { openURL: openURLOrOptions } : {}),
          ...(openClaudeBackground ? { openClaudeBackground } : {}),
          ...(openCursor ? { openCursor } : {}),
          ...(openCmux ? { openCmux } : {}),
          ...(openHerdr ? { openHerdr } : {}),
          ...(prepareHerdr ? { prepareHerdr } : {}),
          ...(openVSCodeClaude ? { openVSCodeClaude } : {}),
          ...(openApplication ? { openApplication } : {}),
        };
    this.openURL = options.openURL ?? (async () => {
      throw new Error("Exact application focus is unavailable.");
    });
    this.openClaudeBackground = options.openClaudeBackground ?? openClaudeBackgroundSession;
    this.openCursor = options.openCursor ?? openCursorWorkspace;
    this.openCmux = options.openCmux ?? focusCmuxSurface;
    this.openHerdr = options.openHerdr
      ?? ((target, isCurrent) => focusHerdrSurface(target, this.helper, isCurrent));
    this.prepareHerdr = options.prepareHerdr
      ?? ((target, isCurrent) => prepareHerdrSurface(target, this.helper, isCurrent));
    this.openVSCodeClaude = options.openVSCodeClaude ?? openVSCodeClaudeTab;
    this.openApplication = options.openApplication ?? (async () => {
      throw new Error("Application launch is unavailable.");
    });
  }

  isAvailable(): boolean {
    return this.helper.isAvailable?.() !== false;
  }

  revalidatesFocus(session: DiscoveredProviderSession): boolean {
    // Herdr validates the exact live pane, session and native process on focus.
    // This does not bypass Claude's view checks.
    return session.controlTarget?.kind === "herdr_surface"
      && (session.provider === "codex"
        || (session.provider === "claude_code" && session.controlTarget.target.claudeAttachment === true));
  }

  async openGhosttyResume(target: NativeHelperGhosttyResumeTarget): Promise<NativeHelperGhosttyResumeDispatch> {
    if (!this.helper.openGhosttyResume) throw new Error("Closed terminal resume is unavailable.");
    return this.helper.openGhosttyResume(target);
  }

  async focusGhosttyTerminal(target: NativeHelperGhosttyTerminalView): Promise<void> {
    if (!this.helper.focusGhosttyTerminal) throw new Error("Exact Ghostty surface focus is unavailable.");
    await this.helper.focusGhosttyTerminal(target);
  }

  focus(session: DiscoveredProviderSession): Promise<void | "superseded"> {
    if (session.provider === "codex" && session.controlTarget?.kind === "herdr_surface"
      && session.controlTarget.target.codexTuiBinding?.inventory
      && this.pendingHerdrPreparationBySession.has(session.id)) {
      return Promise.reject(new Error("Exact session focus is unavailable."));
    }
    const claudeTarget = session.provider === "claude_code"
      && session.controlTarget?.kind === "claude_background"
      ? session.controlTarget.target : undefined;
    const dedupeKey = claudeTarget
      ? `${claudeTarget.cwd}\u0000${claudeTarget.jobId}` : undefined;
    if (dedupeKey) {
      const existing = this.claudeFocusByJob.get(dedupeKey);
      if (existing && this.latestClaudeFocusKey === dedupeKey) return existing;
    }
    const serial = ++this.focusSerial;
    this.latestClaudeFocusKey = dedupeKey;
    navigationStep("route_queued");
    const operation = this.queueAction(session.id, async () => {
      navigationStep("route_dequeued");
      if (serial !== this.focusSerial) { navigationStep("superseded"); return "superseded" as const; }
      const control = session.controlTarget;
      if (!control) throw new Error("Exact session focus is unavailable.");
      navigationStep("target", {
        targetKind: control.kind,
        ...(control.kind === "codex_thread" ? { pid: control.target.pid, home: control.target.home } : {}),
        ...(control.kind === "antigravity_conversation" ? { pid: control.target.pid } : {}),
      });
      if (control.kind === "url") await this.openURL(control.url);
      else if (control.kind === "open_application") await this.openApplication(control.application);
      else if (control.kind === "cursor_workspace") await this.openCursor(control.cwd);
      else if (control.kind === "cursor_claude_tab") {
        if (!control.tab || !control.processStartToken || !session.cwd || !this.helper.focusCursorClaudeTab) {
          throw new Error("Agent Visor couldn’t verify this Claude Code tab in Cursor. Select it directly in Cursor.");
        }
        await this.helper.focusCursorClaudeTab({ ...control.tab, pid: control.pid,
          ...(control.restored ? { restored: true as const } : { workerPID: control.workerPID }), processStartToken: control.processStartToken,
          cwd: session.cwd, sessionId: session.id });
        if (serial !== this.focusSerial) return "superseded" as const;
      }
      else if (control.kind === "vscode_claude_tab") await this.openVSCodeClaude(control.target, session.id);
      else if (control.kind === "codex_thread") await this.helper.openCodexThread(control.target);
      else if (control.kind === "antigravity_conversation") {
        if (this.helper.focusAntigravityConversation) {
          await this.helper.focusAntigravityConversation(control.target);
        } else {
          await this.helper.focus({
            pid: control.target.pid,
            bundleIdentifier: control.target.bundleIdentifier,
          });
        }
      }
      else if (control.kind === "claude_background") {
        const { attached: _attached, displayed, ...target } = control.target;
        if (!/^[0-9a-f]{8}$/i.test(target.jobId)
          || !path.isAbsolute(target.cwd) || !path.isAbsolute(target.executable)) {
          throw new Error("Exact Claude background session focus is unavailable.");
        }
        if (displayed && this.helper.focusGhosttyTerminal) {
          try {
            await this.helper.focusGhosttyTerminal(displayed);
            return;
          } catch {
            // A close/switch between discovery and focus must never target an
            // unrelated surface. Fall back to selecting the canonical job.
          }
          if (serial !== this.focusSerial) return "superseded" as const;
        }
        // A matching `claude attach <jobId>` argv proves only how a terminal
        // was launched. Claude can move that terminal into Agent View or a
        // different conversation, so focusing it does not select this job.
        // Reattach the exact background identity on every explicit selection.
        await this.attachClaudeBackground(target);
      }
      else if (control.kind === "terminal") {
        try { await this.helper.focusTerminal(control.target,
          control.target.application === "Ghostty" ? session.provider === "claude_code" : undefined); }
        catch (error) {
          this.preparedTerminalBySession.delete(session.id);
          if (serial !== this.focusSerial) return "superseded" as const;
          throw new SessionFocusUnavailableError(error);
        }
      }
      else if (control.kind === "herdr_surface") {
        try { await this.openHerdr(control.target, () => serial === this.focusSerial); }
        catch (error) {
          this.preparedHerdrBySession.delete(session.id);
          if (serial !== this.focusSerial) return "superseded" as const;
          throw new SessionFocusUnavailableError(error);
        }
        if (serial !== this.focusSerial) return "superseded" as const;
      }
      else if (control.kind === "cmux_surface") {
        await this.openCmux(control.target, () => serial === this.focusSerial);
        if (serial !== this.focusSerial) return "superseded" as const;
        // cmux's focused IDs prove selection inside the app. The native helper
        // activates the verified owner so an explicit pill click also reveals it.
        await this.helper.focus({ pid: control.target.applicationPID, bundleIdentifier: "com.cmuxterm.app" });
      }
      else await this.helper.focus(control.target);
    });
    if (dedupeKey) {
      this.claudeFocusByJob.set(dedupeKey, operation);
      void operation.then(() => undefined, () => undefined).then(() => {
        if (this.claudeFocusByJob.get(dedupeKey) === operation) {
          this.claudeFocusByJob.delete(dedupeKey);
        }
      });
    }
    return operation;
  }

  // Ghostty gets a new window inside the running app through the helper.
  // `open -n` would start a second Ghostty that takes over its AppleScript,
  // so every later tab focus would search the wrong app. Terminal.app is the
  // fallback when the helper cannot open the window.
  private async attachClaudeBackground(target: ClaudeBackgroundTarget): Promise<void> {
    if (target.application === "Ghostty") {
      try {
        await this.helper.openClaudeAttach({
          cwd: target.cwd, executable: target.executable, jobId: target.jobId,
        });
        return;
      } catch {
        // Use the Terminal.app route below.
      }
    }
    await this.openClaudeBackground(target);
  }

  reconcile(session: DiscoveredProviderSession): void {
    const herdr = session.controlTarget?.kind === "herdr_surface" ? session.controlTarget.target : undefined;
    if (herdr && this.helper.prepareGhosttyBinding) {
      const fingerprint = JSON.stringify({ ...herdr, viewRevision: 0, projectionRevision: 0 });
      if (this.preparedHerdrBySession.get(session.id) !== fingerprint) {
        if (this.preparedHerdrBySession.size >= 512) this.preparedHerdrBySession.clear();
        this.preparedHerdrBySession.set(session.id, fingerprint);
        const preparation = this.queueAction(session.id, (epoch, reservation) => this.prepareHerdr(herdr,
          () => this.isActionCurrent(session.id, epoch, reservation)
            && this.preparedHerdrBySession.get(session.id) === fingerprint));
        this.pendingHerdrPreparationBySession.set(session.id, preparation);
        void preparation.catch(() => {
          if (this.pendingHerdrPreparationBySession.get(session.id) === preparation
            && this.preparedHerdrBySession.get(session.id) === fingerprint) this.preparedHerdrBySession.delete(session.id);
        }).finally(() => {
          if (this.pendingHerdrPreparationBySession.get(session.id) === preparation) {
            this.pendingHerdrPreparationBySession.delete(session.id);
          }
        });
      }
    } else this.preparedHerdrBySession.delete(session.id);
    const target = session.controlTarget?.kind === "terminal" ? session.controlTarget.target : undefined;
    if (target?.application === "Ghostty"
      && this.helper.prepareTerminal && hasStableTerminalIdentity(target)) {
      const conversationOnly = session.provider === "claude_code";
      const fingerprint = terminalTargetFingerprint(target) + "\u0000" + conversationOnly + "\u0000" + (session.title ?? "");
      if (this.preparedTerminalBySession.get(session.id) !== fingerprint) {
        if (this.preparedTerminalBySession.size >= 512) this.preparedTerminalBySession.clear();
        this.preparedTerminalBySession.set(session.id, fingerprint);
        void this.queueAction(session.id, () => this.helper.prepareTerminal!(target, conversationOnly)).catch(() => {
          if (this.preparedTerminalBySession.get(session.id) === fingerprint) this.preparedTerminalBySession.delete(session.id);
        });
      }
    } else this.preparedTerminalBySession.delete(session.id);
  }

  forget(sessionId: string): void {
    this.preparedTerminalBySession.delete(sessionId);
    this.preparedHerdrBySession.delete(sessionId);
    this.pendingHerdrPreparationBySession.delete(sessionId);
    const nextEpoch = (this.actionEpochBySession.get(sessionId) ?? 0) + 1;
    this.actionEpochBySession.set(sessionId, nextEpoch);
    // ponytail: retain at most 512 removed-session epochs. The epoch is only
    // a stale-work tombstone; all prepared provider targets and queues
    // are cleared immediately and must not become a second session cache.
    while (this.actionEpochBySession.size > 512) {
      this.actionEpochBySession.delete(this.actionEpochBySession.keys().next().value!);
    }
    // Do not remove the queue while an operation can still be running. A
    // replacement session with the same ID must wait for that operation's
    // settled promise, while the reservation checks below prevent any late
    // provider write or post-operation mutation.
    for (const reservation of this.actionReservationsBySession.get(sessionId) ?? []) {
      reservation.active = false;
    }
  }

  private isActionEpochCurrent(sessionId: string, epoch: number): boolean {
    return (this.actionEpochBySession.get(sessionId) ?? 0) === epoch;
  }

  private isActionCurrent(
    sessionId: string,
    epoch: number,
    reservation: ActionReservation,
  ): boolean {
    return reservation.active && this.isActionEpochCurrent(sessionId, epoch);
  }

  private queueAction<T>(
    sessionId: string,
    action: (epoch: number, reservation: ActionReservation) => Promise<T>,
  ): Promise<T> {
    const epoch = this.actionEpochBySession.get(sessionId) ?? 0;
    const previous = this.actionQueueBySession.get(sessionId) ?? Promise.resolve();
    const existingReservations = this.actionReservationsBySession.get(sessionId);
    if ((existingReservations?.size ?? 0) >= MAX_NATIVE_SESSION_ACTIONS_PER_SESSION) {
      return Promise.reject(new Error(
        "Too many provider actions are queued for this session.",
      ));
    }
    const reservation: ActionReservation = { epoch, active: true };
    let reservations = this.actionReservationsBySession.get(sessionId);
    if (!reservations) {
      reservations = new Set();
      this.actionReservationsBySession.set(sessionId, reservations);
    }
    reservations.add(reservation);
    const operation = previous.then(async () => {
      if (!this.isActionCurrent(sessionId, epoch, reservation)) {
        throw new Error("The session is no longer available.");
      }
      return action(epoch, reservation);
    });
    const settled = operation.then(() => undefined, () => undefined);
    this.actionQueueBySession.set(sessionId, settled);
    void settled.then(() => {
      reservation.active = false;
      reservations?.delete(reservation);
      if (reservations?.size === 0 && this.actionReservationsBySession.get(sessionId) === reservations) {
        this.actionReservationsBySession.delete(sessionId);
      }
      if (this.actionQueueBySession.get(sessionId) === settled) {
        this.actionQueueBySession.delete(sessionId);
      }
    });
    return operation;
  }
}

function terminalTargetFingerprint(target: NativeHelperTerminalTarget): string {
  return JSON.stringify(Object.entries(target).sort(([left], [right]) => left.localeCompare(right)));
}

function hasStableTerminalIdentity(target: NativeHelperTerminalTarget): boolean {
  // A tty and PID are both reusable. Require the versioned helper-derived
  // process-instance token before preparing a target. Validate the digest
  // here as well as in the helper so a hand-written/non-verifiable token
  // cannot claim a prepared route.
  return isVerifiableProcessInstanceToken(target.pid, target.processStartToken);
}
