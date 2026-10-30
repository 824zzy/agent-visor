# Product Surface Contract

Status: Accepted
Last reviewed: 2026-08-01

## Purpose

Agent Visor is a status and navigation layer for coding-agent sessions. It helps the user see what needs action and return to the correct owning app with minimal input.

The owning app remains the authoritative conversation surface. Agent Visor may present its own desktop Chat experience from mirrored session data, but it must not imply that this view is more complete or current than Codex, Claude Code, Cursor, Pi, or the terminal that owns the session.

This document is the product-level contract. Detailed browser behavior is specified in the [interaction design](session-browser.md) and [UI design](session-browser-ui.md). Pi-specific discovery, lifecycle, transcript, and installation behavior is specified in [Pi Integration](pi-integration.md).

Permission setup and recovery are specified in [Permission Health](permission-health.md).

## Principles

1. **Stable actions by surface.** Menu-bar pills and the `+N` popover return to the canonical owner. Sessions-browser rows appear only when they have a verified owner action, an existing supported Resume action, or a verified current request with safe existing controls. Chat remains an explicit secondary action; a readable transcript alone never becomes a normal result.
2. **Actionability before recency.** Needs-attention, ready, and working sessions appear before recent sessions when a surface has to prioritize.
3. **Honest capability.** UI copy and controls reflect the evidence and transport Agent Visor actually has. Inferred status and mirrored history are labeled as such.
4. **One session truth, different surface scopes.** Surfaces share session identity and phase semantics, but each surface may show a different subset for its job.
5. **No surprise movement.** Background discovery, status updates, and pointer hover must not take control of navigation or scrolling.
6. **Teach shortcuts in context.** Persistent product surfaces explain the keyboard path users can take from the action they are already performing. Shortcut education must reflect the configured keys rather than assume a default.
7. **Respect full-screen focus.** Pills do not cover a full-screen owning app at rest. The default full-screen behavior reveals them only in response to top-edge, shortcut, or explicit-popover intent.

## Surface Responsibilities

| Surface | Primary job | Content | Primary action | Must not become |
| --- | --- | --- | --- | --- |
| Menu-bar pills | Ambient status and fastest return path | Open-capable sessions, ordered by actionability then recency, packed to available width | Open original owner | A full history browser |
| `+N` popover | Quick access to sessions that do not fit as pills | The Open-capable `+N` overflow by default; all recent Open-capable sessions while searching | Open original owner | A full history or Chat browser |
| Sessions browser | Searchable navigation for actionable sessions | Current cross-source sessions, supported saved Resume rows, and verified current requests | Open the original owner or use the explicit supported action | A replacement for the owning source |
| Agent Visor Chat | In-window conversation and continuation | Mirrored conversation, composer when controllable, and compact status | Continue in Chat or open original | An implicitly authoritative replacement for the owner |
| Owning app | Canonical conversation and control | Native task, conversation, composer, tools, approvals, and source-specific UI | Continue work | Something Agent Visor attempts to duplicate wholesale |
| Usage glance | Peripheral account-capacity awareness when supported | Available Codex 5-hour and 7-day limits | Open compact usage detail | A placeholder for unavailable provider data |
| Permission health | Explain and repair blocked macOS capabilities | Verified Accessibility state and recovery action | Open the relevant setup path | A permanent warning or a proxy for transient layout evidence |

### Normal result visibility

Normal Sessions and Saved results require a verified original-app Open action or
an existing supported explicit Resume action. A verified current unanswered
question or permission remains visible in Sessions → Needs you so its safe
response, Chat, or detection-retry controls remain reachable, even when Open is
unavailable. Chat readability, retained metadata, lifecycle labels, busy/Ready
state, stale or last-known attention, and unopened completion state do not grant
normal visibility by themselves.

Hidden sessions remain retained and keep their canonical lifecycle, attention,
active Chat, draft, and exact action state. Visibility changes do not close,
acknowledge, launch, or remove a conversation. Filtering happens before visible
counts, search allocation, and retained-history pagination. Alfred and native
menu surfaces remain Open-only; they never expose the Sessions request exception
or start Resume implicitly.

## Menu-Bar Pill Identity

A pill title is a stable session identity, not a live activity ticker.

- Prefer the source-provided session name when one exists; otherwise use the current project name.
- Running tools, commands, and latest-message excerpts must not replace the title. Current phase remains visible through the status dot, while richer activity context belongs in hover detail, the Sessions browser, or Chat.
- A tool start, tool completion, approval request, or message update must not relabel or resize a pill. This keeps neighboring pills and overflow membership stable while the user is targeting them.

## Machine-Owned Automation Visibility

Codex headless `exec` records are automation, not user-facing session
identities. Provider discovery carries this class through the session snapshot
as `automation`; Codex Desktop and live Codex CLI records remain
`interactive` and `terminal` respectively.

- Automation records appear in normal results only when they retain an existing
  usable Open or supported Resume action. Read-only history remains retained for
  exact Chat access without consuming normal result slots.
- Automation records do not create physical menu-bar pills, Ready attention,
  notifications or normal pill overflow entries.
- Ambient labels for automation use a stable `Codex automation · <project>`
  label. Raw `exec` prompts must never become menu-bar pill titles.
- An available canonical transcript still supports exact read-only Chat access
  when another surface already has the session identity. Transcript
  readability alone does not make an automation row a normal result; missing
  transcripts, archive exclusions, and provider windows keep their existing
  exclusions.

## Menu-Bar Space Efficiency

The pill strip maximizes the visible highest-priority session prefix inside measured safe widths. It does not reduce the 28-point application-menu margin, the 16-point system-status margin, or the 8-point notch-edge padding to gain capacity.

- Meaningless utility placeholders do not displace sessions. Codex shows a 114-point two-window capsule or a 64-point one-window capsule; it does not display an unavailable `--%` window beside a meaningful value.
- Normal session geometry remains the default. A restrained pressure profile may reduce horizontal chrome only when doing so exposes at least one additional ordered session.
- Pressure never shrinks text, status dots, or pill height and never substitutes activity for identity.
- A shorter lower-priority pill cannot bypass a hidden higher-priority pill merely because it fits an isolated fragment.
- Residual whitespace is valid when the next ordered session cannot fit under an approved profile.
- Rendering, overflow counts, shortcut numbering, and click hit-testing consume one immutable packing plan.
- Both measured safe-width boundaries hold their last reliable per-screen edge. A transient ownership loss or a momentarily narrower measurement — common during app activation or across multiple displays — must not collapse the pill bar: more room applies immediately, while less room applies only after the narrower boundary persists. Pills must not flap in and out as the boundary is re-measured.

The detailed algorithm, transition rules, and test contract are defined in [Menu-Bar Space Packing](menu-bar-packing.md).

## Shortcut Education

The Agent Sessions browser is the durable teaching surface for global session shortcuts. It must explain the configured shortcut family without adding a first-run modal, notification, or automatically presented menu-bar popover.

- The browser footer keeps shortcut education visible without placing a second explanatory row above the primary search control.
- When shortcuts are enabled, the footer shows the configured modifier family with `1-9 Switch sessions` and `0 Session menu`. Numbered shortcuts activate sessions in menu-bar pill reading order; zero toggles the menu-bar session overflow. The labels describe user intent rather than exposing “pill” or “more sessions” implementation language.
- Browser row semantics must not overwrite a modifier family that the user explicitly selected in Settings.
- The guidance must not imply that `1-9` indexes rows in the full browser. Return uses the provider-neutral label `Open source app`, while Shift-Return uses `Open Chat` when supported; exact owner names belong to rows.
- When shortcuts are off, the same location says that global session shortcuts are off and directs the user to Settings.
- Shortcut glyphs come from the effective persisted setting. Copy must not hard-code Control-Command, Option-Command, or any other family.
- The footer separates browser-local actions on the left from global shortcuts on the right. Up/Down navigates, Return opens the selected row's verified owner action, and Shift-Return opens Chat when supported. Explicit Resume remains a separate button and is never started by ordinary row activation.
- Generic copy such as `Find a session, then return to the app that owns it.` and `Codex history included` is omitted. The browser structure, source chips, and history rows already communicate those facts.
- Pill hover hints remain as contextual reinforcement for users who rarely open the browser.

## Display Notch Adaptation

The menu-bar strip adapts to whether its display has a physical notch. The synthetic notch was originally drawn on every display as the pills' visual home and as the click target that opens the session browser. On a display without a physical notch that produced an *invisible* click target in empty top-center menu-bar space: clicking near the center of an external display opened the session browser with no visible affordance explaining why.

- The notch shape is **decoration only**. It is drawn on a display with a physical notch, behind the hardware cutout, and it does not hit-test. Clicking it does nothing. There is no panel behind it: the strip renders pills and nothing else.
- On a display **without** a physical notch, Agent Visor renders no synthetic notch. The pills consolidate at center with no center gap.
- **No global pointer monitor turns a menu-bar click into a window summon.** Clicks in empty menu-bar space never open a window, on any display.
- The session browser is reached through the menu-bar status item, the Dock icon, and the global window hotkey. The status item is enabled by default, independent of VoiceOver. Settings → General → **Show menu-bar icon** persists an explicit hide choice without disabling pills or the configured hotkey. The Dock icon and hotkey remain entry points while it is hidden; macOS retains control of menu-bar visibility and display copies.
- Pill clicks are the one global click route that remains. They resolve against geometry captured for the pill display, so they are ignored whenever that display has moved, been resized, or been detached since capture. A rebuilt strip with fresh geometry takes over.

The reason for the last two rules: a click target derived from captured screen geometry keeps claiming the *coordinates* it was built for, even after the display moves. Geometry captured while the built-in display was the main display kept a 244x38 band alive at global coordinates that later belonged to empty space in the middle of an external monitor, and clicks there summoned the session window with nothing on screen to explain it.

## Transient Menu-Bar Popovers

The `+N` sessions popover and Usage glance are nonactivating menu-bar surfaces. Opening either surface must not activate Agent Visor or show or raise the Agent Sessions browser.

- The first `+N` click opens the sessions popover in place; a second click closes it.
- When session shortcuts are enabled, the configured modifier family plus `0` toggles the same `+N` popover. For example, selecting Option-Command uses `Option-Command-0`; `1` through `9` keep opening their numbered visible pills directly.
- Holding the configured modifiers replaces visible session status dots with `1` through `9` keycaps and replaces the `+N` label with a centered `0` keycap. Releasing the modifiers restores the original labels without changing any pill width or position.
- The overflow shortcut uses the current rendered `+N` snapshot and does nothing when no overflow pill exists. Holding `0` must not repeatedly open and close the popover.
- Clicking outside a transient popover dismisses it without consuming the click or activating Agent Visor. The click must still reach the app or menu-bar control the user chose.
- Opening `More Sessions` selects its first overflow session. With an empty query, Up and Down move through the flattened overflow rows across section boundaries and stop at the list ends; section headers and footer actions are not cursor stops.
- Return opens the selected session in its verified original owner. Option-Return opens Agent Visor Chat only for an eligible visible row with that capability. The native popover never starts Resume or exposes a hidden row. Either action closes the popover.
- A compact search field sits below the header. Clicking it, pressing Command-F, or typing printable text starts search without opening or activating the full Agent Sessions browser.
- An empty query keeps the exact frozen `+N` overflow list. A non-empty query searches the complete recent navigable session snapshot, including sessions already visible as pills, because users should not need to know which side of the packing boundary contains the target.
- Popover search matches title, project, source, owner, and path. It does not search Chat content or preview text.
- Search results rank title matches before metadata matches, then use recency and stable session ID. They are presented as one result list rather than state sections.
- Editing the query selects its first eligible result. Up and Down navigate results, Return opens the selected result's owner, and Option-Return opens Chat in Agent Visor when supported.
- Escape clears a non-empty query and keeps the popover open. A second Escape with an empty query dismisses the popover.
- The query resets whenever the popover closes.
- Keyboard commands handled by `More Sessions` must not leak to the previously active owning app. Pointer hover may add hover feedback but must not discard the keyboard cursor.
- Clicking a different pill closes the popover before performing that pill's action. Selecting a popover row closes it before navigation.
- A popover row accepts the first click even while Agent Visor is inactive. That click closes the popover and performs the row action; users must never click once to focus the popover and again to navigate.
- First-click delivery must not activate Agent Visor or raise the Agent Sessions browser. The transient surface remains nonactivating while its controls accept click-through.
- Clicking inside the popover without choosing an action keeps it open.
- With an empty query, the `+N` count and popover row count describe the same overflow set, and sessions already rendered as pills do not appear again. Search mode reports its own match count and may include visible pills.
- The overflow set and complete recent-session search catalog are captured when the popover opens and remain stable until it closes. Query edits may replace the overflow rows with ranked results, but background status or width changes must not make either list jump while the user is choosing.
- The footer provides separate actions for opening the full Agent Sessions browser and overall Agent Visor Settings. Settings closes the popover, activates Agent Visor, and preserves the last-selected settings category; it must not open the Agent Sessions browser as a side effect.
- The full Agent Sessions browser opens only through an explicit action such as `Open Agent Sessions`, the overflow context menu, the Dock, or the global window hotkey.
- Opening a transient popover must not change normal Dock or Cmd-Tab reopen behavior.
- The Usage glance follows the same nonactivating rule and must not summon the Agent Sessions browser as a side effect.

## Pill Hover Detail

The pill hover card is a compact session inspector. Its job is to confirm identity, current state, and the latest known execution configuration before the user navigates. It is not an action surface.

- Always show the full session title, shared session state, owning source, project path, and last-activity age.
- Show the latest known model and context-window usage when the owning source provides them.
- Show reasoning effort and execution policy when they are explicit in the latest turn. For Codex this includes reasoning effort, sandbox access, and approval policy.
- Treat model, effort, access, and approval values as latest-turn metadata because they may change between turns.
- Omit unavailable fields instead of displaying placeholders or inferring per-session values from unrelated global settings.
- Keep the card compact and non-interactive. Chat previews, tool lists, cumulative token totals, and navigation controls belong to the Sessions browser or Agent Visor Chat.
- The card owns an opaque, palette-matched content surface. It must not depend on native popover vibrancy or on colors sampled from the owning app, because terminal and editor content behind a translucent popover can destroy text contrast.
- Resolve the card surface and all text tiers from the same Agent Visor appearance. Latte uses a light opaque surface with dark text; Mocha uses a dark opaque surface with light text. Native positioning, arrow geometry, dismissal, and shadow may remain system-owned.
- Readability must remain stable over both black and white owning-app backgrounds, whether Agent Visor is active or inactive. Background translucency is not part of the hover-card aesthetic contract.
- Use a wider layout than the pill itself so labels remain explicit: `Reasoning`, `Access`, and `Context` must not rely on unexplained raw values.
- When a visible pill has an enabled 1-9 shortcut, show a quiet footer such as `⌥⌘3  Open directly`. Use the configured modifier family and the pill's position in the rendered left-to-right snapshot.
- Omit the shortcut footer when shortcuts are off or the pill has no numbered slot. The hint is instructional copy, not an interactive control.
- The hover card and a pill's context menu are mutually exclusive. Right-click dismisses the card and cancels any pending hover presentation before the context menu appears.
- Keep hover presentation suppressed while the context menu is tracking. Closing the menu must not reopen the card under a stationary pointer; the pointer must leave the pill and complete a fresh hover dwell before the card can return.
- A normal pill click dismisses the hover card before navigation.

## Model Identity And Presentation

Codex Desktop sessions belong to a specific Codex home. The default `~/.codex`
home keeps its existing session IDs; additional homes use an instance-scoped ID
so equal thread UUIDs remain distinct. Pills and browser rows show the saved
home label. Opening a session addresses its verified running Codex process;
when that process is closed, the additional home's Chat remains readable but
the owner action is unavailable. Additional homes cannot send through the
default home's route. Settings lists each home's index and process status.

A model identifier is provider data, not a human-facing label. Agent Visor preserves the raw identifier for matching, context-window resolution, and diagnostics while presenting the owning provider's canonical display name wherever that metadata is available.

- Pi resolves the latest active-branch provider and model identifier through Pi's read-only `models-store.json` catalog. Codex resolves rollout model identifiers through Codex's read-only `models_cache.json` catalog. Agent Visor never creates, refreshes, or writes either catalog.
- Provider catalog spelling, capitalization, and punctuation are authoritative for that provider. For example, Pi's `openai-codex` entry presents `gpt-5.6-sol` as `GPT-5.6 Sol`; a directly owned Codex session may retain Codex's `GPT-5.6-Sol` label.
- When catalog metadata is absent, known model families use one conservative shared fallback: Claude family identifiers retain the established compact form, GPT retains the uppercase brand and readable variant words, and unknown identifiers remain unchanged. Synthetic identifiers stay hidden.
- Chat status, model chips, pill hover detail, and Chat `Details` consume the same resolved session label. Views must not independently split, title-case, or punctuate raw identifiers.
- Technical `Details` may additionally expose the raw model identifier when it differs from the display label. Compact ambient surfaces show only the display label.
- A model change invalidates both the raw identifier and any display label attached to the previous identifier. A later catalog resolution may enrich the same raw identifier without altering session identity, phase, ordering, or usage accounting.

## Agent Visor Chat Entry And Naming

User-facing UI calls the desktop conversation surface **Chat**, not **Transcript** or **Inspect**. Transcript remains an implementation term for parsers, files, and diagnostic internals; it is not the name of the user task.

The rules in this section define the target behavior. The Electron migration
currently provides a bounded subset; its parity status and implementation
order are tracked in [Chat feature parity](chat-feature-parity.md).

- On an independently eligible visible Sessions-browser row, click and Return open the canonical owner. If that destination disappears after rendering, activation may safely fall back to Chat when renderable; this fallback never grants visibility to a hidden row or starts a cold Resume.
- Shift-Return opens Agent Visor Chat when renderable for an independently eligible visible row or the verified current-request exception. If Chat is unavailable, it falls back to the owner only for that already-visible eligible row.
- The row names its primary owner destination as `Open in <owner>` with an external-open symbol. It does not repeat the owner as a metadata chip.
- `Open Chat` remains an always-visible, visually secondary trailing action when both destinations are supported. Its hit target, hover, and selection surface stay separate from the primary row target.
- Chat replaces the browser content inside the same main window; it is not a modal sheet, popover, or permanent split pane.
- `Back to Sessions` restores the already-mounted browser with its query, keyboard cursor, and viewport intact.
- The Chat surface reuses Agent Visor's established Claude Code conversation, composer, approval, pagination, and status presentation. Pi reaches that same source-agnostic surface through its provider parser and text sender.
- Shared Chat presentation does not imply shared provider controls. A provider-specific control is visible, stateful, and actionable only when the owning provider defines that capability. In particular, Claude Code permission modes and their Shift-Tab cycle are Claude-only; non-Claude sessions must ignore stale mode metadata and cannot activate that route.
- The Chat header is a compact, single-line navigation toolbar: labeled Back navigation; a compact status glyph and stable session title; a quiet, always-visible `Open in <owner>` action; and an ellipsis overflow for optional technical Details. It does not repeat the provider logo, source/project subtitle, decorative separators, or a filled accent CTA.
- The canonical owner remains one click away while Chat retains visual priority. Technical metadata is optional in the overflow; status cards, latest-result summaries, and session-context cards must not precede the conversation.
- Historical or ended conversation content is labeled `Chat history` and visibly marked `Read only` when it cannot accept input. A metadata-only row falls back to its original owner rather than fabricating Chat.
- Context-menu actions duplicate the row and owner routes; they are never the only way to discover either destination.
- Conversation parsing remains lazy. Opening the Sessions browser alone must not parse a large conversation.

## Shared Session Semantics

Every surface uses the same phase meanings:

1. `Needs attention`: a structured human decision is blocking progress, such as an approval or user question.
2. `Ready`: the turn is complete or the agent is waiting for normal user input.
3. `Working`: the agent is processing or compacting.
4. `Recent`: no turn is currently active, but the session remains useful for navigation.

### Phase Evidence And Claude Desktop Recovery

- Direct lifecycle evidence remains preferred. Hook events and authoritative
  source metadata update `Needs attention`, `Ready`, and `Working`
  immediately when they are available.
- Claude Desktop is a hybrid source. Its long-lived worker process is not
  evidence that a turn is still running, its session metadata may omit a
  busy/idle status, and a completion hook may occasionally be absent.
- For a Claude Desktop session with unknown metadata status, Agent Visor uses
  the transcript as a completion fallback. A newer user/tool entry remains
  `Working`; a newer assistant entry that has stopped changing becomes
  `Ready`; and the native menu gives a completed transcript quiet past the
  existing 30-minute stale ceiling a `Recent` attention tier while preserving
  its Ready phase in the source-backed Sessions state.
- Codex desktop threads use the same rule. Their `task_started`,
  `task_complete`, and `turn_aborted` transcript markers are claims, not
  liveness: a marker only counts as `Working` or `Ready` while the transcript
  file itself changed within the 30-minute stale ceiling. A turn whose process
  died right after `task_started` therefore becomes `Recent`, not a permanent
  `Working` row. The shared constant lives in `@agent-visor/protocol`
  (`TRANSCRIPT_STALE_CEILING_MS`) and mirrors Swift's
  `TranscriptPhaseInferrer.defaultStaleCeiling`. Catalog membership is a
  separate policy: dormant unarchived threads remain retained, and stay listed
  only while an existing Open or supported Resume action makes them eligible.
- Transcript fallback cannot override newer hook evidence or authoritative
  busy/terminal metadata. Pending approval, compaction, and ended states keep
  their stronger lifecycle semantics.
- Terminal Claude Code keeps its hook and metadata-first behavior. Merely
  keeping Claude Desktop or one of its worker processes alive never keeps an
  orange pill alive indefinitely.
- Agent Visor does not scrape Claude Desktop UI to recover phase.

Claude background inventory records remain retained and resumable when their
existing provider references support it. They enter physical pills and the
default overflow only when current interactive metadata identifies a displayed
conversation or a fresh Ghostty title uniquely matches a canonical job name and
directory. An agent overview contributes no session pill or default overflow
entry; its parked host does not establish presence for a background job. Ghostty
may retain that same parked host while showing a conversation. Title matching
requires a fresh authoritative inventory; inventory state alone never
establishes presence, and an unavailable inventory never restores a parked host
pill. Entering a conversation restores its presence; returning to the overview,
closing, or switching the source UI removes that terminal's contribution
without removing history. Another terminal displaying the conversation keeps its
pill. Worker processes and completed or blocked inventory entries alone do not
establish presence. Source actions revalidate the exact conversation before
focusing a terminal or attaching a background job. A transcript or metadata
record without a usable action remains hidden from normal results.

The menu-bar strip prioritizes:

1. `Needs attention`
2. `Working`
3. Fresh completed `Ready` sessions
4. Source-backed `History` shortcuts

Within each group, authoritative activity (`updatedAt`) sorts newest first and session ID is the stable tie-breaker. In the shared `History` attention tier, fresh or unopened green `Ready` sessions precede gray sessions (inactive Ready, `Status unavailable`, `Closed`, or `Historical`), with recency and then the stable ID tie-breaker applied within each display group. The daemon owns this order; the helper adopts updated priorities even when only activity changes. Acknowledgment does not create newer agent activity. Source, owner, terminal host, and project do not change priority. The Sessions browser retains its Needs you, Ready to continue, In progress, and History section order, with the same recency rule within each section.

Ready sessions from every supported source become inactive after more than 30 minutes without authoritative agent activity, unless the current completion is unopened. Inactive pills remain available under the existing visibility and packing rules, use a gray dot and a `History` attention tier, and follow green Ready pills. Their lifecycle stays Ready: hover and the full Sessions browser retain that truthful status, while native hover and overflow use the same gray presentation as the pill. Working turns and unanswered questions or permissions never become gray merely because time passes. Unopened completions retain green attention regardless of activity age within the existing menu scope. Navigation does not reset the activity clock; later genuine agent activity refreshes the presentation. Selecting a retained Claude background shortcut reattaches the exact job identity unless a fresh Ghostty presentation identifies the displayed job, in which case navigation revalidates and focuses its stable surface. Current interactive metadata identifying the same conversation preserves its exact terminal route and canonical job name; launch arguments alone never prove which conversation that terminal now displays.

## Ready Completion Attention

- A pulsing `Ready` indicator means the current completed turn is recent and has not yet been acknowledged.
- Native pills with shared attention metadata animate only an explicit unopened completion. Regrouping an inactive Ready pill from History to Ready cannot invent a completed turn or restart its pulse. Legacy pills without shared attention metadata retain their observed active-turn completion animation.
- Idle Claude sessions use timestamped conversation activity independently of their current live status. Bookkeeping records and file modification times can invalidate the transcript cache but do not refresh known conversation activity; session/process start provenance is the fallback when no conversation timestamp is available.
- Opening the session through an Agent Visor navigation surface acknowledges that specific completion and stops its pulse. The session remains Ready; its native indicator is green while fresh and gray when inactive under the 30-minute rule. Acknowledgement does not reset authoritative activity age.
- Attention or inactivity changes may reorder pills through the existing interaction hold and movement safeguards; acknowledgement does not promote the session as new activity.
- The interaction hold defers geometry, never new status evidence or session phase.
- The Sessions browser keeps recent completions in one recency-sorted Ready section and preserves its keyboard cursor and viewport. Completed rows older than seven days move to History under the browser freshness policy.
- Acknowledgment is scoped to the current Ready transition. A later completion has a newer phase-entry date and pulses again.
- A later Ready transition sorts among completed work by its activity date, below Working.
- Navigation acknowledgment must not replace the authoritative activity timestamp used for ordering and color age.
- The attention pulse expires after seven minutes even when it is not acknowledged.
- The Ready pulse must not saturate the compositor. Color-age updates run every 30 seconds, never inside the per-frame animation closure. Only opacity uses the throttled pulse schedule. This keeps per-frame cost near zero even when several indicators pulse simultaneously on a high-refresh display.
- The brief capsule press response remains separate click feedback and is not an attention signal.

### Ready Completion Notifications

- Agent Visor posts at most one `your turn` notification during one continuous `Ready` episode. The episode begins when a session enters `Ready` from another phase and ends when it leaves `Ready`.
- Notification identity follows that Ready episode, not rendered transcript shape. Late history hydration, thinking/text block expansion, tool-result reconciliation, metadata refresh, and same-phase evidence updates must not replace or repost the notification while the session remains Ready.
- A later genuine completion may notify again only after an intervening non-Ready phase such as `Working`, `Needs attention`, `Recent`, or `Ended` establishes a new episode.
- Resolving an attention episode retracts its Agent Visor notification. Approval notifications remain independently keyed to their explicit tool request.
- Agent Visor owns only notifications posted under its own application identity. Provider, terminal, and user-installed extension notifications remain independent; Agent Visor neither mutates nor silently disables them.
- Regression coverage must replay the observed Pi ordering where `agent_settled` publishes Ready before the debounced transcript replay adds final thinking and text rows. `Ready(count: 3216) → Ready(count: 3218)` produces one Agent Visor notification, while `Ready → Working → Ready` produces two.

## Interaction Hold and Movement

- Pointer presence over either pill strip, a held press begun there, held session shortcut modifiers, or an open native popover freezes the rendered layout. Gaps count as part of the strip; the notch does not.
- After 120 milliseconds outside the interaction, pills slide to the latest layout over 240 milliseconds. Pointer re-entry pauses the motion. Reduce Motion keeps the hold and skips the slide.
- Rendered frames remain the source of click targets, shortcut numbers, and overflow membership during the hold and movement.
- Removed sessions disappear immediately. Unsafe screen or menu/tray geometry takes precedence over the hold.
- Acknowledgment alone does not manufacture a move. See [Native menu bar](native-menu.md) for clipping and overlapping hit-target behavior.

## Visibility By Surface

- Hidden, ended, archived, and titleless sessions are excluded wherever their corresponding policy says they are not navigable.
- Pills are width-constrained. Sessions that do not fit are represented by `+N`; the overflow count is not a status count.
- With an empty query, the `+N` popover contains only Open-capable navigator sessions omitted from the current rendered pill snapshot. It keeps state grouping and ordering within that overflow set; hidden Chat-only and searchable-only automation rows remain excluded.
- With a non-empty query, the popover searches the complete recent navigable snapshot and may return sessions already visible as pills. Search does not expand the observed window or invent historical rows.
- The popover header identifies the default rows as `More Sessions` and search results as `Search Sessions`. Its footer opens the complete workspace explicitly as `Open Agent Sessions`.
- The Sessions browser is the broadest normal surface. It includes current source-agnostic sessions plus supported saved history with Open or explicit Resume, and the verified current-request exception. Hidden Chat-only or explanation-only records remain retained for exact Chat/action seams without occupying results.
- An explicit summon of the Sessions browser — the global window hotkey, the Dock, or an owner/overflow action — brings it to the foreground as the key window, raised above other applications' windows, even when another app is frontmost. macOS made cross-app activation cooperative, so a background summon must activate Agent Visor, promote the window to key, and order it front regardless of deferred activation; it must not leave the browser visible-but-behind. This is distinct from the nonactivating menu-bar popover and Usage glance, which never activate the app.
- Historical rows from unsupported sources are not invented from process metadata alone.

## Navigation Contract

- In the Sessions browser, a normal row click or Return opens the canonical owner when routing is supported. Rows without Open require their existing explicit Resume action or verified request controls; a readable Chat transcript alone is hidden from normal results.
- Shift-Return opens Chat when renderable. `Open in <owner>` names the row's primary destination, while `Open Chat` remains a separate, quieter action.
- Pointer and keyboard activation agree. Menu-bar pills and the `+N` popover retain their original-owner-first behavior; Option-click or their explicit Agent Visor action enters Chat.
- Saved legacy browser-action and click-routing preferences are inert and must not override these surface-specific actions.
- A session pill's context menu contains only `Pill Settings...`. It does not repeat the normal open action or expose alternate click defaults.
- Capability selection happens before activation. If owner navigation is unavailable, only the row's existing explicit Resume or verified request controls remain; a generic Chat fallback never makes an ordinary row visible.
- A live owner action names the verified destination supplied by its current control target, such as Ghostty, Herdr, cmux, or Apple Terminal. If exact focus then fails, surface the bounded error and keep the action closed; do not silently activate a generic owner application, another window, or a replacement session. Failed navigation keeps unread attention, while successful navigation uses the existing acknowledgment behavior.
- Closed conversations use their separate supported resume action (currently `Resume in Ghostty`) rather than the live-session focus path. Resume provenance, folder, profile, duplicate prevention, and safe failure rules remain independent of live destination labels.
- An unavailable resume shows one `Can’t reopen automatically` heading and a plain-language explanation that wraps beneath the row without truncation. Name the recorded terminal when its automatic resume is unsupported; otherwise explain the evidence or missing resource and the available next step. Keep removal and repair controls separate from the explanation, and do not expose internal provenance terminology or repeat an unavailable prefix.
- Routing is best effort. When a source cannot select an exact task, the UI must not claim exact routing.
- A successful navigation action acknowledges the Ready completion. Failed navigation preserves unread attention. Menu and browser rank continue to follow authoritative activity; opening a session alone does not promote or demote it.

## Zed-Hosted Agent Ownership

A supported external agent thread hosted through Zed remains owned by Zed even though Claude, Codex, or Pi writes the canonical transcript. Zed's exact durable-session row owns the visible title, workspace, and navigation destination; provider-derived process names and standalone desktop fallbacks cannot replace that host identity.

Zed-hosted Chat is read-only. A normal pill or owner action activates the running Zed channel and target worktree. When the title query is unique and the user enables the behavior, Agent Visor may drive Zed's documented default sidebar-filter path and verify the persisted Agent Panel selection before reporting an exact reveal. Missing titles, duplicate titles, remapped keys, unsupported schemas, and failed verification degrade to activation plus an identifying toast rather than a false success or a prompt injection.

The detailed read-only database, liveness, identity, channel, keyboard-safety, and acceptance contract is defined in [Zed-Hosted Agent Integration](zed-integration.md).

## Automatic Pi Reboot Restoration

Automatic reboot restoration is a lifecycle capability, not a new navigation or Chat surface. When Agent Visor launches on a new macOS boot, it may recreate only the exact persisted interactive Pi sessions that it had accepted as live and Ghostty-owned before the prior boot ended.

Restoration is silent and does not summon the Sessions browser, post a confirmation dialog, replay a prompt, acknowledge a Ready episode, or change normal pill ordering. Successfully relaunched sessions re-enter every surface through the existing authoritative Pi `SessionStart` and heartbeat path. Failures remain diagnostics; no historical row is promoted to live and no substitute session is created.

Same-boot Agent Visor relaunches, sleep/wake, intentional Pi or Ghostty closure, and already-live exact owners never trigger a restoration launch. Ghostty layout is best effort, but the restored durable session-ID set is strict. The detailed lifecycle, identity, persistence, and fallback contract is defined in [Pi Integration](pi-integration.md#reboot-restoration).

## Non-Goals

- Reimplementing Codex, Claude Code, Cursor, Pi, or terminal chat experiences.
- Treating process existence as proof of a real session.
- Scraping agent UIs to manufacture unsupported status guarantees.
- Forcing identical row counts across pills, the popover, and the full browser.

## Change Control

Changes to surface purpose, state meaning, primary click behavior, or visibility scope require an explicit design decision and an update to this document before implementation.

Implementation policy belongs in `AgentVisorCore`; SwiftUI and AppKit views render policy results and route user intent. Each behavior change must add or update a Core test or a focused source-wiring audit. Visual-only changes still require manual verification on the menu-bar and main-window surfaces they affect.

Related contracts: [Menu-Bar Space Packing](menu-bar-packing.md), [Usage Glance](usage-glance.md), [Pi Integration](pi-integration.md), and [Zed-Hosted Agent Integration](zed-integration.md).

Full-screen visibility is specified in [Full-Screen Pill Behavior](full-screen-pills.md).
