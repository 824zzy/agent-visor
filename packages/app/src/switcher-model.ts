import {
  rankSessionResults,
  sessionHasUsableSessionResult,
  sessionLifecyclePresentation,
  sessionPresenceProjection,
  sessionPresencePresentation,
  type SessionLifecycleTone,
  type SessionSummary,
} from "@agent-visor/protocol";
import { relativeSessionAge, sessionPresentation } from "./session-presentation";
import type { Palette } from "./theme";

/** Rows visible at once before the result list scrolls. */
export const SWITCHER_VISIBLE_ROWS = 9;

/**
 * Every usable Sessions result (Open, explicit Resume or a current request),
 * including Saved history, in the shared ranking order.
 */
export function switcherResults(
  sessions: readonly SessionSummary[], query: string, now: Date = new Date(),
): SessionSummary[] {
  const { sessions: projected } = sessionPresenceProjection(sessions);
  return rankSessionResults(projected.filter(sessionHasUsableSessionResult), query, now.valueOf());
}

export type SwitcherRow = {
  id: string;
  title: string;
  statusLabel: string;
  tone: SessionLifecycleTone;
  primaryDotTone: SessionLifecycleTone;
  hasRunningSubagents: boolean;
  inactive: boolean;
  /** Enter opens the session in its owner. */
  canOpen: boolean;
  /** Status unavailable without an owner route: shown dimmed, Enter does nothing. */
  dimmed: boolean;
  meta: string;
  accessibilityLabel: string;
};

const unavailableExplanation = "Can’t open until Agent Visor can check it";

/** One result row's text. Presentation never changes provider state or capabilities. */
export function switcherRow(session: SessionSummary, now: Date): SwitcherRow {
  const presentation = sessionPresentation(session, now);
  const lifecycle = sessionLifecyclePresentation(session);
  const unavailable = sessionPresencePresentation(session).group === "unavailable";
  const dimmed = unavailable && !session.canOpenOwner;
  const inactive = presentation.inactive === true;
  const activeAgents = !inactive
    && (lifecycle.status === "working" || lifecycle.status === "needs_you")
    && session.runningAgents
    && session.runningAgents.count > 0
    ? session.runningAgents
    : undefined;
  const mainAgentReady = lifecycle.status === "working" && activeAgents?.mainReady === true;
  const hasRunningSubagents = activeAgents !== undefined;
  const primaryDotTone: SessionLifecycleTone = mainAgentReady ? "ready" : lifecycle.tone;
  const owner = session.sourceProfile ? `${session.owner} · ${session.sourceProfile}` : session.owner;
  const savedPlacement = presentation.section === "history"
    && !["Saved", "Closed", "Historical"].includes(lifecycle.label);
  // The unavailable notice is long; dimmed rows carry a short explanation and
  // other unavailable rows keep their status label alone.
  const notices = (presentation.pillNotice ?? "").split(" · ")
    .filter((notice) => notice && !notice.startsWith("Status unavailable:"));
  const meta = [
    lifecycle.label,
    ...(inactive ? ["Inactive"] : []),
    ...(mainAgentReady ? ["Main ready"] : []),
    ...(activeAgents ? [`${activeAgents.count} running`] : []),
    ...(dimmed ? [unavailableExplanation] : []),
    ...(savedPlacement ? ["Saved"] : []),
    owner,
    session.project,
    relativeSessionAge(session.updatedAt, now),
    ...(session.managedBy ? [`Managed by ${session.managedBy}`] : []),
    ...notices,
  ].filter(Boolean).join(" · ");
  const sourceLabel = session.source === "Codex" && session.owner.startsWith("Codex ·")
    ? session.owner
    : session.sourceProfile ? `${session.source} · ${session.sourceProfile}` : session.source;
  const accessibilityLabel = [
    session.title,
    lifecycle.label,
    ...(inactive ? ["Inactive"] : []),
    ...(mainAgentReady ? ["Main ready"] : []),
    ...(activeAgents ? [`${activeAgents.count} agent${activeAgents.count === 1 ? "" : "s"} running`] : []),
    sourceLabel,
    session.project,
    session.cwd,
    ...(session.managedBy ? [`Managed by ${session.managedBy}`] : []),
    ...(session.canOpenOwner ? [`Open in ${session.owner}`] : []),
    ...(dimmed ? [unavailableExplanation] : []),
    ...(presentation.pillNotice ? [presentation.pillNotice] : []),
  ].filter(Boolean).join(", ");
  return {
    id: session.id,
    title: session.title,
    statusLabel: lifecycle.label,
    tone: lifecycle.tone,
    primaryDotTone,
    hasRunningSubagents,
    inactive,
    canOpen: session.canOpenOwner,
    dimmed,
    meta,
    accessibilityLabel,
  };
}

export type SwitcherRowDotColors = {
  primary: string;
  satellite?: string;
};

/** Resolve the primary status dot and optional running-subagent satellite dot colors for a row. */
export function switcherRowDotColors(
  row: Pick<SwitcherRow, "primaryDotTone" | "hasRunningSubagents" | "inactive">,
  palette: Palette,
): SwitcherRowDotColors {
  const primary = row.inactive ? palette.history : lifecycleDotColor(row.primaryDotTone, palette);
  return row.hasRunningSubagents
    ? { primary, satellite: palette.dotWorking }
    : { primary };
}

function lifecycleDotColor(tone: SessionLifecycleTone, palette: Palette): string {
  return {
    attention: palette.dotAttention,
    ready: palette.dotReady,
    working: palette.dotWorking,
    neutral: palette.dotNeutral,
  }[tone];
}

export type SwitcherRowProgress = {
  removing?: boolean;
  repairing?: boolean;
};

export type SwitcherAction =
  | { id: "resume"; label: string; disabled: boolean }
  | { id: "remove"; label: string; disabled: boolean }
  | { id: "repair"; label: string; disabled: boolean };

export type SwitcherActionMenu = {
  actions: SwitcherAction[];
  /** Why automatic Resume is unavailable, when the provider explains it. */
  note?: string;
};

/** Resume is offered only for an explicit capability, never inferred from age or status. */
export function resumeAvailability(session: SessionSummary): "ready" | "reopening" | undefined {
  if (session.resumeState === "eligible" || session.resumeState === "uncertain") return "ready";
  return session.resumeState === "reopening" ? "reopening" : undefined;
}

/** The ⌘K menu for one row: only the actions that apply to it. */
export function switcherActionMenu(
  session: SessionSummary,
  progress: SwitcherRowProgress = {},
): SwitcherActionMenu {
  const actions: SwitcherAction[] = [];
  const resume = resumeAvailability(session);
  if (resume) {
    actions.push({
      id: "resume",
      label: resume === "reopening" ? "Reopening in Ghostty…"
        : session.resumeState === "uncertain" ? "Retry resume in Ghostty" : "Resume in Ghostty",
      disabled: resume === "reopening",
    });
  }
  if (session.canRemoveHistory === true) {
    actions.push({
      id: "remove",
      label: progress.removing ? "Removing from Agent Visor…" : "Remove from Agent Visor",
      disabled: progress.removing === true,
    });
  }
  if (session.repairKind === "provider" || session.repairKind === "working_directory") {
    actions.push({
      id: "repair",
      label: progress.repairing ? "Repairing…"
        : session.repairKind === "working_directory" ? "Locate folder…" : "Repair provider references…",
      disabled: progress.repairing === true,
    });
  }
  const note = !resume && session.resumeState === "unavailable" ? session.resumeReason : undefined;
  return { actions, ...(note ? { note } : {}) };
}

export type SwitcherHint = { keys: string; label: string };

/** Footer hints for the selected row. */
export function switcherHints(session: SessionSummary | undefined): SwitcherHint[] {
  if (!session) return [];
  const menu = switcherActionMenu(session);
  return [
    ...(session.canOpenOwner ? [{ keys: "↩", label: `Open in ${session.owner}` }] : []),
    ...(resumeAvailability(session) === "ready" ? [{ keys: "⇧↩", label: "Resume" }] : []),
    ...(menu.actions.length || menu.note ? [{ keys: "⌘K", label: "Actions" }] : []),
  ];
}

export type SwitcherKeyInput = {
  key: string;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
};

export type SwitcherCommand =
  | { type: "move"; offset: -1 | 1 }
  | { type: "open" }
  | { type: "resume" }
  | { type: "actions" }
  | { type: "escape" }
  | { type: "hotkey"; position: number }
  | { type: "focus_search" }
  | { type: "settings" }
  | { type: "scale"; delta: -0.1 | 0 | 0.1 };

export function switcherCommand(input: SwitcherKeyInput): SwitcherCommand | undefined {
  const key = input.key.length === 1 ? input.key.toLocaleLowerCase() : input.key;
  const command = input.metaKey && !input.altKey && !input.ctrlKey;
  const control = input.ctrlKey && !input.metaKey && !input.altKey && !input.shiftKey;
  const plain = !input.metaKey && !input.altKey && !input.ctrlKey;
  if (command) {
    if (key === "k" && !input.shiftKey) return { type: "actions" };
    if (key === "f") return { type: "focus_search" };
    if (key === ",") return { type: "settings" };
    if (/^[1-9]$/.test(key)) return { type: "hotkey", position: Number(key) - 1 };
    if (key === "+" || key === "=") return { type: "scale", delta: 0.1 };
    if (key === "-" || key === "_") return { type: "scale", delta: -0.1 };
    if (key === "0") return { type: "scale", delta: 0 };
    return undefined;
  }
  if (control && key === "n") return { type: "move", offset: 1 };
  if (control && key === "p") return { type: "move", offset: -1 };
  if (!plain) return undefined;
  if (key === "ArrowDown" && !input.shiftKey) return { type: "move", offset: 1 };
  if (key === "ArrowUp" && !input.shiftKey) return { type: "move", offset: -1 };
  if (key === "Enter") return input.shiftKey ? { type: "resume" } : { type: "open" };
  if (key === "Escape") return { type: "escape" };
  return undefined;
}

/** Esc closes the ⌘K menu, else clears a non-empty query, else hides the switcher. */
export function escapeStep(state: { menuOpen: boolean; query: string }): "close_menu" | "clear_query" | "hide" {
  if (state.menuOpen) return "close_menu";
  return state.query ? "clear_query" : "hide";
}

export type CursorDecision = { cursorId?: string; revealId?: string };

/**
 * Keep the cursor on the same session across background updates; a query
 * change or a fresh show resets it to the first result.
 */
export function reconcileSessionCursor(
  currentId: string | undefined,
  previousIds: readonly string[],
  visibleIds: readonly string[],
  reason: "background" | "reset",
): CursorDecision {
  if (reason === "reset") {
    const cursorId = visibleIds[0];
    return cursorId ? { cursorId, revealId: cursorId } : {};
  }
  if (currentId && visibleIds.includes(currentId)) return { cursorId: currentId };
  if (!visibleIds.length) return {};
  const priorIndex = currentId ? previousIds.indexOf(currentId) : -1;
  if (priorIndex >= 0) {
    for (let distance = 1; distance < previousIds.length; distance += 1) {
      const next = previousIds[priorIndex + distance];
      if (next && visibleIds.includes(next)) return { cursorId: next };
      const previous = previousIds[priorIndex - distance];
      if (previous && visibleIds.includes(previous)) return { cursorId: previous };
    }
  }
  return { cursorId: visibleIds[0] };
}

export function moveSessionCursor(
  currentId: string | undefined,
  visibleIds: readonly string[],
  offset: number,
): CursorDecision {
  if (!visibleIds.length) return {};
  const foundIndex = visibleIds.indexOf(currentId ?? "");
  const currentIndex = foundIndex >= 0 ? foundIndex : (offset > 0 ? -1 : 0);
  const index = Math.max(0, Math.min(visibleIds.length - 1, currentIndex + offset));
  const cursorId = visibleIds[index]!;
  return { cursorId, revealId: cursorId };
}

/** Move within the ⌘K menu, skipping disabled actions and staying in bounds. */
export function moveMenuIndex(
  index: number,
  actions: readonly Pick<SwitcherAction, "disabled">[],
  offset: -1 | 1,
): number {
  for (let next = index + offset; next >= 0 && next < actions.length; next += offset) {
    if (!actions[next]!.disabled) return next;
  }
  return index;
}

export function firstEnabledAction(actions: readonly Pick<SwitcherAction, "disabled">[]): number {
  const index = actions.findIndex(({ disabled }) => !disabled);
  return index >= 0 ? index : 0;
}

/** Load the next Saved page once the cursor nears the end of the list. */
export function shouldLoadMoreSaved(state: {
  cursorIndex: number;
  count: number;
  hasMore: boolean;
  loading: boolean;
}): boolean {
  return state.hasMore && !state.loading && state.count > 0 && state.cursorIndex >= state.count - 3;
}

export function changeContentScale(current: number, delta: -0.1 | 0 | 0.1): number {
  if (delta === 0) return 1;
  return Math.min(2.5, Math.max(0.8, Math.round((current + delta) * 10) / 10));
}
