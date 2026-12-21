import os from "node:os";
import {
  compareNavigatorSessions,
  navigatorSession,
  sessionHasUnopenedCompletion,
  sessionLifecyclePresentation,
  sessionPresenceProjection,
  sessionPresencePresentation,
  sessionSavedSubtitle,
  sessionHasUsableOriginalAppOpen,
  type NativeHelperUsageGlance,
  type NavigatorSession,
  type SessionSnapshot,
} from "@agent-visor/protocol";
import type { NativeHelperEvent } from "./native-helper.js";
import type { SessionSnapshotSource } from "./sessions.js";
import { navigationStep } from "./navigation-diagnostics.js";
import { runningAgentsSubtitle } from "./providers/shared.js";

const unavailablePresenceNotice = "Status unavailable: Agent Visor could not verify whether this conversation is open.";

type MenuSession = NavigatorSession;

/** Native clicks must report a rejected focus instead of silently dropping it. */
export async function activateMenuPill(
  event: Extract<NativeHelperEvent, { event: "activate_pill" }>,
  source: Pick<SessionSnapshotSource, "current" | "focusSession" | "acknowledgeFailure">,
  dispatch: (message: NonNullable<ReturnType<typeof nativeActionFor>> | {
    type: "native_effect"; action: "session_focus_failed"; message: string;
  }) => void,
): Promise<void> {
  if (event.intent === "dismiss") {
    const session = source.current().sessions.find((candidate) => candidate.id === event.sessionId);
    if (session?.failureAlert === true) source.acknowledgeFailure?.(session.id);
    navigationStep("dismissed");
    return;
  }
  const action = nativeActionFor(event, source.current());
  if (action) {
    navigationStep("completed");
    dispatch(action);
    return;
  }
  const error = source.focusSession
    ? await source.focusSession(event.sessionId)
    : "Opening this session is unavailable.";
  navigationStep(error ? "failed" : "completed");
  if (error) dispatch({
    type: "native_effect", action: "session_focus_failed", message: error.slice(0, 1_000),
  });
}

/**
 * Banner activation uses the same exact owner route as a normal pill click:
 * it always attempts to open the session in its owner and reports a failure.
 */
export async function activateSessionNotification(
  event: Extract<NativeHelperEvent, { event: "notification_action" }>,
  source: Parameters<typeof activateMenuPill>[1],
  dispatch: Parameters<typeof activateMenuPill>[2],
): Promise<void> {
  if (event.action !== "activate") return;
  await activateMenuPill({ version: 1, type: "event", event: "activate_pill", sessionId: event.sessionId },
    source, dispatch);
}

export function nativeActionFor(event: NativeHelperEvent, snapshot: SessionSnapshot) {
  if (event.event === "notification_permission" || event.event === "notification_action") return undefined;
  if (!("sessionId" in event)) {
    return { type: "native_action", action: event.event } as const;
  }
  const session = snapshot.sessions.find((candidate) => candidate.id === event.sessionId);
  if (!session) return undefined;
  if (event.intent === "dismiss") return undefined;
  // A genuinely unavailable row without an exact owner route opens the quick
  // switcher, which explains the unavailable status instead of guessing a route.
  if (session.presence?.state === "unknown"
    && sessionPresencePresentation(session).group === "unavailable"
    && !session.canOpenOwner) {
    return { type: "native_action", action: "open_sessions" } as const;
  }
  // Normal native launcher activation is Open-only.
  return undefined;
}

export function menuPresentation(
  snapshot: SessionSnapshot,
  usageGlances: NativeHelperUsageGlance[],
  now = Date.now(),
) {
  // Bound both native surfaces without truncating the full Sessions catalog.
  const cutoff = now - 7 * 24 * 60 * 60 * 1_000;
  const { sessions: presentedSessions } = sessionPresenceProjection(snapshot.sessions);
  const ordered = presentedSessions
    .map((session) => navigatorSession(session, now))
    .filter((session) => session.restoredCursorTab || Date.parse(session.updatedAt) >= cutoff
      || sessionHasUnopenedCompletion(session))
    .filter(sessionHasUsableOriginalAppOpen)
    .sort(compareNavigatorSessions);
  const navigatorPills = ordered.slice(0, 512).map(presentationPill);
  const pills = ordered
    // Automation and app-managed conversations stay in the navigator, while
    // direct conversations receive ambient menu-bar space and Ready attention.
    .filter(isAmbientSession)
    // Historical Claude failures with a verified owner stay searchable in the
    // navigator, but only a newly observed failure may occupy ambient attention.
    .filter((session) => session.failureAlert !== false)
    .slice(0, 64)
    .map(presentationPill);

  return { pills, navigatorPills, usageGlances };
}

function isAmbientSession(session: SessionSnapshot["sessions"][number]): boolean {
  if (session.codexAttachedParentId) return false;
  if ((session.restoredCursorTab || session.retainedShortcut === true) && session.ambientEligible === true
    && session.sessionClass === "interactive" && !session.managedBy
    && session.sessionState?.conversation !== "archived") return true;
  // An existing safe Open route can carry completion attention without
  // claiming that a Saved/unloaded conversation has a live runtime.
  if (sessionHasUnopenedCompletion(session) && session.sessionClass !== "automation" && !session.managedBy
    // A parked terminal/background worker may offer an attach action, not
    // an existing displayed surface. Preserve that explicit ambient exclusion.
    && (session.sessionClass !== "terminal" || session.ambientEligible !== false)
    && session.sessionState?.conversation !== "archived"
    && (session.claudePresence === undefined
      || session.claudePresence === "interactive" || session.claudePresence === "conversation")) return true;
  // Saved is retained evidence, not ambient proof, so it never becomes an
  // active pill. A Saved catalog conversation with a usable Open route (the
  // only kind menuPresentation passes here) is still a gray recent shortcut
  // that fills spare space after active pills (docs/native-menu.md).
  // Retained inventory, such as Claude background jobs, is a resumable
  // catalog rather than a shortcut, and parked terminals offer only attach.
  if (session.presence?.state === "unknown"
    && sessionPresencePresentation(session).group === "history") {
    return session.presence.evidence === "catalog"
      && session.sessionClass !== "automation" && session.sessionClass !== "terminal"
      && !session.managedBy && !session.codexAttachedParentId
      && session.sessionState?.conversation !== "archived";
  }
  if (session.presence?.state === "unknown" && session.ambientEligible !== true) return false;
  return session.sessionClass !== "automation" && !session.managedBy
    && session.presence?.state !== "closed"
    && session.ambientEligible !== false;
}

function presentationPill(
  session: MenuSession,
  priority: number,
) {
  const title = (session.source === "Codex" && session.sessionClass === "automation"
    ? (session.project ? `Codex automation · ${session.project}` : "Codex automation")
    : session.source === "Codex" && session.title === "Codex session" && session.project
    ? `Codex · ${session.project}`
    : session.title).slice(0, 256);
  const sourceLabel = session.source === "Codex" && session.owner.startsWith("Codex ·")
    ? session.owner : session.source;
  const lifecycle = sessionLifecyclePresentation(session);
  const presence = sessionPresencePresentation(session);
  // Running subagents stay visible across Working and Needs you lifecycles,
  // never on Ready, Saved, Closed, Status unavailable, or Historical.
  const agents = lifecycle.status === "working" || lifecycle.status === "needs_you"
    ? session.runningAgents
    : undefined;
  const mainAgentReady = lifecycle.status === "working" && agents?.mainReady === true;
  const agentsCountLabel = agents
    ? `${agents.count} agent${agents.count === 1 ? "" : "s"} running`
    : undefined;
  const detailRows = [
    ...(agents
      ? [{
          label: "Agents",
          value: [
            ...(mainAgentReady ? ["Main ready"] : []),
            `${agents.count} running`,
            agents.description,
          ].filter(Boolean).join(" · "),
        }]
      : []),
    ...(session.sourceProfile ? [{ label: "Profile", value: session.sourceProfile }] : []),
    ...(presence.group === "history" && session.completionUnseen
      ? [{ label: "Review", value: "Unopened" }]
      : []),
    ...(presence.group === "unavailable"
      ? [{ label: "Presence", value: unavailablePresenceNotice }]
      : []),
    ...(presence.attention?.evidence === "last_known"
      ? [{ label: "Attention", value: presence.attention.label }]
      : []),
  ];
  const subtitle = presence.group === "history"
    ? sessionSavedSubtitle(session)
    : lifecycle.status === "working" && agents
      ? runningAgentsSubtitle(agents)
      : session.subtitle;
  return {
    id: session.id,
    title,
    subtitle,
    source: sourceLabel,
    ...(session.project ? { project: session.project } : {}),
    ...(session.canOpenOwner ? { owner: session.owner } : {}),
    ...(session.attentionTier ? { attentionTier: session.attentionTier } : {}),
    ...(session.completionUnseen ? { completionUnseen: true } : {}),
    ...(session.failureAlert !== undefined ? { failureAlert: session.failureAlert } : {}),
    ...(agents ? { backgroundAgentCount: agents.count } : {}),
    ...(mainAgentReady ? { mainAgentReady: true } : {}),
    lifecycleStatus: lifecycle.status,
    ...(session.inactive ? { inactive: true } : {}),
    inspector: {
      status: lifecycle.label,
      runtimeItems: [runtimeSource(session.source, session.owner)],
      detailRows,
      ...(session.cwd ? { projectPath: displayPath(session.cwd) } : {}),
      activityAt: session.updatedAt,
    },
    phase: session.section,
    priority,
    defaultOverflowEligible: isAmbientSession(session),
    accessibilityLabel: [
      title,
      lifecycle.label,
      ...(agentsCountLabel
        ? [mainAgentReady ? `Main ready, ${agentsCountLabel}` : agentsCountLabel]
        : []),
      ...(session.inactive ? ["Inactive"] : []),
      ...(presence.group === "unavailable" ? [unavailablePresenceNotice] : []),
      ...(presence.attention?.evidence === "last_known" ? [presence.attention.label] : []),
      ...(presence.group === "history" && session.completionUnseen ? ["Unopened"] : []),
      sourceLabel,
      ...(session.project ? [session.project] : []),
      ...(session.managedBy ? [`Managed by ${session.managedBy}`] : []),
    ].join(", "),
  };
}

function runtimeSource(source: string, owner: string): string {
  if (source === "Paseo") return "Claude Code · Paseo";
  if (source === "Codex" && (owner === "Codex" || owner.startsWith("Codex ·"))) return "Codex Desktop";
  return source.localeCompare(owner, undefined, { sensitivity: "accent" }) === 0
    ? source
    : `${source} · ${owner}`;
}

function displayPath(cwd: string): string {
  const home = os.homedir();
  if (cwd === home) return "~";
  return cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
}
