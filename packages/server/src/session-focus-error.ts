/** A native navigation attempt lost its exact route, independent of turn state. */
export class SessionFocusUnavailableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "The session window could not be verified.", { cause });
    this.name = "SessionFocusUnavailableError";
  }
}
export const focusUnavailableMessage = "Agent Visor could not verify this conversation’s original window. It will check again in the background. No new session was opened.";

