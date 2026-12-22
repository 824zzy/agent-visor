import {
  isRunningAgentsSubtitle,
  sessionLifecyclePresentation,
  sessionIsInactive,
  sessionPresencePresentation,
  sessionSavedSubtitle,
  type SessionSection,
  type SessionSummary,
} from "@agent-visor/protocol";

/**
 * Presentation placement of one row. "current_unknown" is a confirmed-open
 * conversation without turn evidence; "unavailable" is unknown presence.
 */
export type SessionPlacement = SessionSection | "current_unknown" | "unavailable";

export type LocalResumeAttemptState = "reopening" | "uncertain";

/**
 * Keep an already-admitted Resume row selectable while a later snapshot
 * reconciles its route. This is renderer-local progress, not new session
 * evidence or durable visibility state.
 */
export function withResumeAttemptStates(
  sessions: readonly SessionSummary[],
  states: Readonly<Record<string, LocalResumeAttemptState>>,
): SessionSummary[] {
  return sessions.map((session) => {
    const state = states[session.id];
    return state ? { ...session, resumeState: state } : session;
  });
}

const pillNotices: Partial<Record<NonNullable<SessionSummary["claudePresence"]>, string>> = {
  unrecognized_title: "Pill hidden: terminal title cannot identify the displayed conversation.",
  ambiguous_title: "Pill hidden: duplicate Claude names in this folder. Rename one session.",
  read_failed: "Pill hidden: terminal could not be checked. Agent Visor will retry.",
  reader_unavailable: "Pill hidden: terminal detection is unavailable.",
  inventory_unavailable: "Pill hidden: Claude sessions could not be checked. Agent Visor will retry.",
  process_changed: "Pill hidden: terminal changed. Agent Visor will check again.",
};

/** Row presentation never changes the provider state or action capabilities. */
export function sessionPresentation(session: SessionSummary, now = new Date()): {
  section: SessionPlacement;
  subtitle: string;
  inactive?: true;
  pillNotice?: string;
} {
  const inactive = sessionIsInactive(session, now);
  if (session.presence) {
    const resolved = sessionPresencePresentation(session);
    const section: SessionPlacement = resolved.group === "current"
      ? resolved.subgroup ?? "current_unknown"
      : resolved.group;
    const unavailableNotice = resolved.group === "unavailable"
      ? "Status unavailable: Agent Visor could not verify whether this conversation is open."
      : undefined;
    const lastKnownNotice = resolved.attention?.evidence === "last_known"
      ? resolved.attention.label : undefined;
    const unopenedNotice = resolved.group === "history" && session.completionUnseen === true
      ? "Unopened" : undefined;
    const pillNotice = [unavailableNotice, lastKnownNotice, unopenedNotice].filter(Boolean).join(" · ") || undefined;
    const subtitle = resolved.group === "history"
      ? sessionSavedSubtitle(session)
      : resolved.group === "unavailable" && isRunningAgentsSubtitle(session.subtitle)
        ? ""
        : session.subtitle;
    return {
      section,
      subtitle,
      ...(inactive ? { inactive: true } : {}),
      ...(pillNotice ? { pillNotice } : {}),
    };
  }

  const tier = session.attentionTier ?? session.section;
  let section: SessionSection = tier === "acknowledged_ready" ? "ready" : tier;
  const lifecycle = sessionLifecyclePresentation(session);
  // History is a placement group. Preserve a provider-confirmed open Ready
  // label when the seven-day boundary moves the row out of Ready to continue.
  const knownOpenReady = session.sessionState?.conversation === "open"
    && lifecycle.status === "ready";
  const turn = session.sessionState?.turn;
  const completed = session.section === "ready" && (turn === undefined || turn === "ready");
  if (section === "ready" && completed
    && Date.parse(session.updatedAt) < now.valueOf() - 7 * 24 * 60 * 60 * 1_000) {
    section = "history";
  }
  const unopened = section === "history" && session.completionUnseen === true;
  const subtitle = unopened
    ? sessionSavedSubtitle(session)
    : section === "history" && (completed || knownOpenReady)
    ? `${session.managedBy ? `Managed by ${session.managedBy} · ` : ""}${knownOpenReady ? "Ready" : "Completed"}`
    : session.subtitle;
  const legacyNotices = [
    session.claudePresence ? pillNotices[session.claudePresence] : undefined,
    lifecycle.attention?.evidence === "last_known" ? lifecycle.attention.label : undefined,
    unopened ? "Unopened" : undefined,
  ].filter(Boolean);
  const pillNotice = legacyNotices.length ? legacyNotices.join(" · ") : undefined;
  return { section, subtitle,
    ...(inactive ? { inactive: true } : {}),
    ...(pillNotice ? { pillNotice } : {}) };
}

export function relativeSessionAge(updatedAt: string, now = new Date()): string {
  const minutes = Math.max(0, Math.floor((now.valueOf() - Date.parse(updatedAt)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
