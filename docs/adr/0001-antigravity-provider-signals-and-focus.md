# Antigravity Desktop signal sources, subagent activity, and app focus

Agent Visor integrates Antigravity Desktop using a hybrid read-only database plus opt-in lifecycle hook model, computes parent **Working** state from active child subagent rows rather than Antigravity's `not_fully_idle` flag, and routes clicks to clean app activation (or launch when closed) instead of macOS Accessibility UI scripting. Each choice reflects a hard constraint in Antigravity Desktop `2.42.0` and keeps status honest without fragile coupling to private app internals.

## Decisions

1. **Hybrid local database + opt-in hooks with defensive `waiting_steps` protobuf decoding:** Read-only queries against `~/.gemini/antigravity/conversation_summaries.db` and `.pbtxt` annotations provide zero-config discovery, archive/read sync, and pending approval detection via the `waiting_steps` (`#8`) field in `raw_summary` because Antigravity currently exposes no native permission-request hook. Reading `#20` (`source`) alongside `#22` (`trajectory_type`) handles Antigravity `2.42.0`'s reserved `#22` automation slots while treating unrecognized future `#22` values as interactive instead of dropping rows, and `CompletionAttention` records `acknowledgedAt` so dismissals of `marked_as_unread` conversations older than seven days stay durable across polls and restarts. Opt-in hooks (`~/.gemini/config/hooks.json`, merged under an isolated `"agent-visor"` key) add immediate turn transitions and turn-error signals without modifying sibling user hooks. Decoding `waiting_steps` (including nested step bytes) fails closed on unknown or malformed binary bytes so future Antigravity protobuf changes degrade to hooks and transcript checks instead of breaking discovery or raising false approval alerts.
2. **Active child subagent rows over `not_fully_idle`:** Antigravity sets `not_fully_idle = 1` on finished conversations whenever a background shell process or timer remains alive, which would leave idle sessions stuck **Working** indefinitely. Agent Visor therefore ignores `not_fully_idle` when a parent conversation is idle and zero non-killed descendant subagents are active, and folds active child rows (`RUNNING`, `BUSY`, or `CANCELING`) into the parent's **Working** state and agent count.
3. **App activation without Accessibility sidebar scripting:** Antigravity does not publish a conversation deep-link URL scheme or stable accessible sidebar identifiers. Clicking an Antigravity session focuses the running app via its macOS bundle ID (`com.google.antigravity`) or launches it cleanly when closed, rather than driving brittle keystroke or Accessibility tree automation that breaks across layout updates.

## Considered Options

- **Hooks-only integration:** Rejected because existing conversations, archive state, external read timestamps, and pending tool approvals would be invisible before hooks fire or while hooks remain disconnected.
- **Trusting `not_fully_idle` directly:** Rejected because lingering background processes keep completed conversations permanently **Working**.
- **Accessibility / keyboard sidebar scripting for per-chat focus:** Rejected because Antigravity's Electron sidebar has no verified selection read-back or stable deep link, making scripted clicks prone to selecting the wrong conversation.

## Consequences

- If Antigravity adds a native permission hook or an official conversation deep-link URL scheme later, Agent Visor can adopt it behind the existing provider and desktop navigation seams without changing session states or user-facing contracts.
- Unmatched subagent hook events must never synthesize standalone top-level conversations; subagent activity always rolls up to its root parent.
