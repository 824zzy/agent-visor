import type {
  SessionConversationState,
  SessionState,
  SessionTurnState,
} from "@agent-visor/protocol";
import type { DiscoveredProviderSession } from "./sessions.js";
import { isVerifiableProcessInstanceToken } from "./providers/shared.js";

/**
 * Resolve provider evidence into the conversation/turn projection shared by
 * controls and session presentation. `section` is intentionally absent: it is
 * an attention/list grouping, not provider lifecycle evidence.
 */
export function resolveSessionState(session: DiscoveredProviderSession): SessionState {
  return {
    conversation: conversationState(session),
    turn: sessionTurnState(session),
  };
}

export function sessionTurnState(session: DiscoveredProviderSession): SessionTurnState {
  if (session.turnState) return session.turnState;
  if (session.codexLifecycle?.phase === "working") return "working";
  if (session.codexLifecycle?.phase === "ready") return "ready";
  // A live process, list row, or section alone does not prove the turn phase.
  // Older records without an explicit lifecycle fact stay unknown.
  return "unknown";
}

export function conversationState(
  session: DiscoveredProviderSession,
): SessionConversationState {
  if (session.conversationState) return session.conversationState;
  // A stable native terminal route is provider evidence that the conversation
  // still exists. Other legacy history rows remain unknown and fail closed.
  if (session.messageTransport === "terminal" && session.controlTarget?.kind === "terminal") {
    return "open";
  }
  // Codex app-server records are provider-owned conversations. New adapter
  // records carry this field explicitly; retain the safe legacy default for
  // synthetic/older records that still have a concrete transcript.
  if (session.provider === "codex"
    && session.messageTransport === "codex_app_server"
    && session.transcriptPath) {
    return "open";
  }
  return "unknown";
}

export function verifiedTerminalRoute(session: DiscoveredProviderSession): boolean {
  return isTerminalRoute(session)
    && session.controlTarget?.kind === "terminal"
    && isVerifiableProcessInstanceToken(
      session.controlTarget.target.pid,
      session.controlTarget.target.processStartToken,
    );
}

export function isTerminalRoute(session: DiscoveredProviderSession): boolean {
  return session.messageTransport === "terminal"
    && session.controlTarget?.kind === "terminal"
    && (session.provider === "claude_code" || session.provider === "pi");
}
