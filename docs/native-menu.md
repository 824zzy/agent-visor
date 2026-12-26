# Native menu bar

The signed Swift helper presents Agent Visor’s macOS menu items.

## Paseo-managed Claude conversations

Paseo discovery reads the authenticated local daemon published under `~/.paseo`.
It includes the built-in Claude provider and profiles whose `extends` value is
`claude`, including `claude-copilot`. The read path sends only `hello` and paged
`fetch_agents_request` messages. It does not create, resume, send to, or stop agents.
The handshake advertises Paseo's `all_providers` capability so custom profiles are
included, and explicit event subscriptions so directory reads do not follow timelines.
Ambient reads have a three-second cache and a two-second request deadline. Clicks
bypass the cache and verify that the agent still belongs to the same server.
An unavailable or invalid snapshot removes its ambient rows until a successful read.

Paseo supplies titles, running state, pending permission/question counts, and
explicit completion attention. Idle alone does not create unopened-completion
attention. Paseo clearing `requiresAttention` acknowledges its completion even
when activity timestamps do not change. The usual attention ordering and bounded
menu packing still apply; the shared thirty-minute inactive treatment does not
imply closure. Archived, internal, and child agents do not occupy pills.

Paseo IDs include both server and agent identity. A verified native Claude UUID
in the same working directory replaces the native ambient alias, including late
hooks; matching titles or directories alone never merges sessions. Other native
Ghostty conversations and overview suppression retain their existing rules.
The source action opens `paseo://h/<server-id>/agent/<agent-id>` through Paseo's
registered link handler. Paseo-managed Chat sending is not exposed in Agent Visor.
Remote Paseo hosts and other provider families are outside this adapter's scope.

## cmux-hosted Claude conversations

Live interactive Claude metadata identifies a cmux conversation by its canonical
session UUID. The cmux adapter verifies the parent application, process start
times, and the process's `CMUX_WORKSPACE_ID`, `CMUX_SURFACE_ID`, and
`CMUX_SOCKET_PATH`. A bounded local `system.identify` request must confirm that
exact terminal surface before an owner action is advertised. Titles and the
currently focused surface are not used to choose a target.

A click refreshes discovery, rechecks the conversation and process identities,
then sends `surface.focus` with explicit window, workspace, and surface UUIDs.
It confirms the focused UUIDs afterward. The adapter sends no terminal input,
attach, resume, restore, or surface-creation request. cmux routes expose readable
Chat history; Agent Visor does not acquire terminal input control.

Parked agent overviews contribute no pill. Ghostty view detection and overview
suppression keep their existing adapter. Unknown surfaces, unavailable sockets,
access denials, malformed responses, and changed identities cannot fall back to
Apple Terminal or a new attachment. Process metadata is read with fixed bounds;
credentials, argv, and terminal text are neither stored nor logged.

cmux's socket access policy remains unchanged. Its default process-ancestry
restriction can deny a separately launched Agent Visor. The adapter does not
change permissions, inject a proxy into a session, or start a source process.
An authorized access configuration is required for live discovery and focus.

## Ownership

The TypeScript daemon selects active and recent sessions, assigns priority, reads provider usage, and sends a typed presentation.

The helper renders that presentation with click-sized AppKit panels. It does not read provider files or credentials.

Each panel contains one native button. Transparent menu-bar space has no Agent Visor window and cannot capture clicks.

Button actions and the Accessibility fallback use the live panel frames. No separate click-geometry cache can outlive its rendered capsule.

The helper measures the application menu on the pill display, system tray, display, and physical notch. On macOS 27 and later it reads the system tray through Accessibility, because the window list no longer shows status items (see [menu-bar packing](menu-bar-packing.md)). It reads the local menu owner's PID from Accessibility hits in the Apple and application menu areas, even when focus is on another display or separate Spaces are disabled. Both hits must identify the same app menu; global focus and window order cannot establish local ownership. The owner is checked again after reading its menu geometry.

A complete, stable menu reading sets the left lane's boundary. A complete menu measured on another display transfers with 24 points of clearance. The helper rejects crowded source readings.

When the focused window is on another display, macOS can leave a dimmed menu on the pill display that Accessibility cannot read. The helper can reuse its last verified boundary for that display and frame while the original app remains alive and visible. It keeps measuring on each refresh. A new measurement takes precedence.

After confirming focus on another monitor, the helper tolerates missing focus readings for 1.25 seconds from the last confirmation. This covers two half-second refreshes plus timer tolerance. Additional failed reads do not extend that interval. If the first focus check fails before the helper confirms the switch, it keeps the measurement available for a retry but leaves the left lane closed.

When displays have separate Spaces, entering or leaving fullscreen on another monitor posts a global Space change. The helper keeps a boundary already confirmed inactive and immediately checks it again. The notification does not extend the focus grace period. Shared Spaces and menus without confirmed focus elsewhere still reset on a Space change.

An expired interval, conflicting owners, loss of Accessibility access, display changes, and unreadable menus with confirmed local focus invalidate the retained boundary. Without a verified boundary, the left lane closes.

The helper also retains the last status tray boundary on the same display when macOS stops reporting tray windows. While the app menu is retained, new icons can still shrink the available space. A partial tray reading cannot expand it.

The shared `PillBarPacker` selects the visible priority prefix and overflow.

Display and application changes trigger immediate layout. A bounded half-second refresh covers menu-title and system-tray changes without rebuilding visible pills. On macOS 27 a tray icon that an already-running app adds can take up to 15 seconds to be noticed.

## Display and full-screen behavior

Automatic placement prefers the built-in display, then the main display. A selected display follows its saved UUID across reconnection and reused display IDs. Older preferences match the ID and name together, then the name. If a selected monitor is unavailable, another external display is used temporarily without changing the saved preference.

`Show on demand` is the default full-screen choice. Pills hide at rest and reveal at the selected screen’s top edge, while session modifiers are held, or while a native popover is open.

Pointer exit waits 650 milliseconds. Modifier release waits 350 milliseconds. `Always hide` ignores passive reveal, while `Always show` remains visible.

Hidden panels keep their frames and shortcut snapshot current. They have zero opacity, ignore direct mouse input, and are excluded from global hit routing.

Full-screen detection uses native `AXFullScreen` evidence on the selected display. A full-screen window on another display does not hide the pills.

## Session items

### Launcher visibility

Alfred, menu-bar pills, and the native overflow/search catalog are Open-only:
they include a conversation only when its current snapshot advertises a verified
original-app action. Chat-only transcripts, explanation-only rows, unavailable
routes, and pending records without an Open action are retained by the daemon but
do not consume launcher result slots, shortcut numbers, physical pill space, or
overflow counts. An explicit cold Resume remains a separate Sessions action and
does not make a normal launcher result or physical pill.

This rule is evaluated per canonical session identity, so two conversations with
the same title can have different visibility. A failed route still uses the
existing exact-target validation and successful-only acknowledgment boundary;
visibility does not close, acknowledge, or otherwise mutate the underlying
conversation. An unopened completion with an existing safe Open action is a
physical candidate even when its presence remains Saved or unloaded. Its dot
stays green and its existing green background/outline pulse repeats until
review, with steady green under Reduce Motion. A failed route never clears it.

Sessions and Saved results use the same underlying availability evidence while
also preserving existing explicit Resume and verified current-request rules.
The native launcher remains Open-only: Chat-only, explanation-only, unavailable,
and request-only rows do not enter native overflow/search and cannot be reached
through a normal pill activation.

Codex async questions remain yellow Needs you while unanswered in their owning
in-progress turn, including after delivery acknowledgment and sibling work.
The owning turn's completion or abortion ends pending status. A replacement turn
starts with no inherited question requests; duplicate starts and late boundaries
for other turns do not clear the current question. Provider turn metadata prevents
late question records from resurrecting requests belonging to earlier turns.
A structured user reply resolves only its exact call ID and question index in that
conversation. Both array and single-object reply envelopes are supported. Explicit
delivery rejection removes the request; unknown output and malformed replies do not.
Blocking questions retain their existing matching-result and turn-boundary rules.
Native-owned questions are answered in Codex; Agent Visor does not acquire a writer.
Checkpoints retain only bounded request IDs, indices, and timestamps. Normal rows
use 8 KiB prefixes; oversized user replies use a 64 KiB prefix of the new transcript
delta. Content beyond that bound cannot claim acknowledgment. The usual menu age
cap and managed-session visibility rules still apply.

Needs you items come first, then unopened Ready completions, In progress, opened Ready completions, and source-backed recent Saved shortcuts. Each group sorts by authoritative activity (`updatedAt`) newest first, then stable session ID. Opening a completion moves it behind running work. The acknowledgment belongs to the latest provider turn, with authoritative activity as the fallback for providers without turn IDs. A later completion becomes unopened even if polling did not observe its Working phase. The daemon assigns priority and the helper adopts it without a second ordering policy.

Codex completion freshness uses the recorded completion time. Running freshness uses start and actual turn-progress records, including bounded headers of large answer/tool rows. File modification times, settings, client metadata, and context records do not refresh either claim. Opening an old conversation cannot turn Saved into unopened Ready or revive a dormant start marker. Transcript revisions still track file changes so Chat refreshes normally.

Claude Code rows that remain Ready without semantic agent activity become inactive at the shared 30-minute boundary. They keep their Ready wire phase and true turn/route state, but receive the muted gray inactive treatment after newer green Ready work. This is presentation only: a verified open conversation remains Current and its lifecycle is unchanged. Busy turns and verified unanswered questions or permissions retain their orange or yellow treatment.

### Pill-surface selection contract

Codex direct conversations remain in the full Sessions browser while they retain a
verified Open or existing supported Resume action, until archived. Discovery
pages through the unarchived catalog and requires an existing rollout; age never
reclassifies a retained conversation as closed. Cursor, Zed, and Codex
automation still use the configured observed-agent window, which defaults to 42
hours. Native pill and More Sessions packing retain seven-day visibility for
reviewed shortcuts. Verified unopened completions with a safe Open action are
exempt from this age cutoff and survive restarts. Their metadata store retains
one latest completion per conversation; reviewed entries retain age-based
compaction. Native rendering remains bounded to 64 physical candidates and 512
navigator rows, prioritizing unopened results over reviewed shortcuts. A minute
timer rechecks reviewed visibility without acknowledging unopened results.

Needs you, Ready, and Working rows with ambient presence and a verified Open
route are active pill candidates. A Saved row with an available Open action is a
recent-shortcut candidate unless it carries a verified unopened completion; that
completion retains green flashing attention without becoming Current. Rows with
only Chat, explanations, or unavailable routes stay hidden from normal navigator
results and native pills. Ghostty overview exclusions remain authoritative.

A Claude Code tab restored in a running Cursor workspace gets a grey, non-flashing shortcut after active pills when Agent Visor can bind its exact session ID to one tab. The shortcut stays eligible while that tab is present, even if its transcript is older than seven days. Clicking it rechecks the existing tab. Once its worker starts, the same pill reflects the worker’s status.

Previously verified Claude Desktop conversations keep their exact, profile-qualified
Open action when a worker exits. The existing Desktop catalog and the current app
instance/profile must still match; retained identity alone is not navigation
authority. These entries remain Saved and use gray recent-shortcut treatment,
unless a verified unopened completion retains its green attention. Worker absence
does not establish that a turn completed or that a conversation is Current.
On upgrade from versions that did not retain Desktop identity, recovery is limited
to IDs already observed by Agent Visor with an unambiguous current Desktop catalog
match and no recorded terminal origin. The entire saved catalog is not imported.
Live CLI ownership, removed/archived entries, profile changes and ambiguous app or
conversation identities block Desktop recovery. A click rechecks the exact catalog
destination and prepared app instance; failure does not acknowledge a completion.

Retained CLI provenance is not current ownership. Background reconciliation can
restore an unloaded Desktop Open route after recorded terminal closure only
with an authoritative relevant CLI inventory, the same verified Desktop process
and configuration home, and exact provider thread availability. A live CLI or
unresolved relevant runtime blocks takeover. Failed/partial inventory, title or
directory matches, unread state, and old Desktop metadata alone do not authorize
it. Activation retains exact-target checks; no terminal is implicitly resumed.

The daemon sends active candidates first and recent shortcuts second. The helper renders recent Saved shortcuts with the muted gray treatment and packs the complete ordered physical list into the available menu-bar space.

Claude Code's retained background inventory is a resumable catalog, not evidence of an open conversation. Background jobs receive physical pills and default overflow membership when current live interactive metadata identifies a displayed conversation, or a current Ghostty conversation title uniquely matches the canonical job name and directory. A terminal in the agent overview contributes no pill: its `parkedJobId` marks the host conversation as parked, not the background job as displayed. The parked marker can remain while the host displays an attached job. A fresh Ghostty title read distinguishes that job from the overview; failed reads, unknown titles, and ambiguous matches do not restore background pills. Ambient title reads do not prompt for Automation permission or write terminal input. Other retained jobs stay in Sessions and navigator search only while they retain a usable Open or supported Resume action; otherwise their lifecycle and retained actions remain canonical but hidden. A worker PID, attach command launch arguments, fresh transcript activity, or a lifecycle hook alone does not establish ambient presence. Entering a conversation establishes presence; returning to the overview, closing, or switching the interactive UI removes that terminal's contribution at the next refresh without deleting history or attach actions. A conversation independently displayed in another terminal remains eligible.

Ghostty conversation detection uses current title and view evidence. A plain title can be confirmed from Claude's current conversation footer, including when the already running frontend has title updates disabled. A metadata-only read first selects visible titles matching the Claude catalog; only those names are sent in the bounded footer scope. The passive Accessibility reader requires a unique matching window and one terminal content area; duplicate titles, split panes, unavailable permission, unsupported footers and changed process identities remain unconfirmed. It does not prompt for permission, focus a window or send input. Only the final 4 KiB is classified, with bounded traversal and messaging deadlines. Terminal text is transient: only an optional conversation/overview classification crosses the helper protocol, and no text is saved. The local `diagnostics/claude-presence.jsonl` records changes in read status and counts of conversation, overview, unrecognized, and matched titles. It stores no titles, paths, session IDs, or error text; unchanged polls add no records, and the file rotates at 64 KiB with one previous file.

Conversation footers accept both `← for agents` and Claude's bounded `← N agent(s)` / `← N done` forms, including the `99+` cap. They still require the exact current session caption and reject a different caption, quoted history, and overview content. `diagnostics/ghostty-view-read.json` holds one latest native read outcome: a fixed reason code and bounded counts of windows, matching windows, inspected elements, and text areas. It distinguishes Accessibility access, missing/ambiguous surfaces, deadlines, unavailable values, unsupported footers, and confirmed modes. The atomic file is at most 1 KiB, uses owner-only permissions, contains no text, titles, IDs, or paths, and is not rewritten for identical observations.

An expanded child-agent panel below that footer remains part of the parent conversation. The reader accepts its main row followed by up to 32 marked child rows with elapsed runtime, then applies the same current-caption and footer checks. It does not search arbitrary earlier transcript text for a footer; incomplete, quoted, oversized, and unrecognized panel layouts stay unconfirmed. Opening or closing this panel does not add child pills or replace the parent's exact Ghostty surface. Clicks recheck the current mode before and after focus, so entering the real agent overview still rejects an old conversation target.

A permission dialog that replaces the current caption and footer remains unconfirmed. Its pending state alone cannot establish which conversation the terminal displays, and neither an earlier caption nor the frontend's parked job can substitute for current view evidence.

Claude's background job lifecycle and its current conversation turn are separate. A fresh authoritative `working` or `blocked` job with `status: idle`, no pending wait, and an explicit completed main turn is Ready even when that completion is older than 30 seconds. A current `status: busy` without a waiting reason is Working even if the aggregate job state still says `blocked`. Explicit input/approval waits and registered blocking questions/permissions remain Needs you. A blocked job with missing, incomplete, or invalid completion evidence remains Needs you unless its current worker is explicitly busy; unfamiliar worker statuses do not invent Ready. Failed/stopped job policy is unchanged. Expired inventory cannot use an old completion to preserve Ready. This classification does not establish presence or change click targets: a completed conversation in the agent overview still contributes no ambient pill.

CLI 2.1.296 can emit a plain job name after returning from agent view. An alternative confirmation path is a Ghostty surface created by the native helper with an explicit title-enabled client configuration. The helper runs `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=0` and a session-scoped `--settings` env override. Its bounded, private `ghostty-terminal-evidence.json` stores the surface ID, Ghostty PID/start token and directory, preserving that capability across Agent Visor/helper restarts. Current view reads revoke it when the surface closes, the directory changes or the Ghostty process instance changes. Invalid reads do not erase valid evidence. The direct attach command closes its surface on exit, so a later shell cannot inherit its title trust. The worker is neither restarted nor stopped. Frontend discovery does not require a parked-host metadata record: standalone attach clients may publish none.

An existing terminal with unknown title settings needs a status-prefixed title or fresh conversation-footer evidence. A title-suppressed client can leave a plain name unchanged in overview, so name/directory matching alone remains insufficient. Fresh overview evidence overrides both title formats and retained title capability. Source focus rechecks recovered view mode before and after activation, alongside the scripting API's exact surface ID, directory and normalized name checks. A claimed title capability without the helper's matching persisted identity is rejected. Returning to overview removes that surface's contribution; another independently displayed copy remains eligible. Existing Sessions attachment actions remain available without restarting a worker.

The session snapshot includes `claudePresence` for canonical background rows. Its reason distinguishes current interactive metadata, a uniquely identified conversation, overview, no displayed match, an unrecognized or ambiguous title, expired inventory authority, unavailable or failed observation, and a changed application process. This comes from the same current observation that supplies the exact terminal route. A reused Ghostty PID cannot supply presence without a matching process-instance token. One job shown in several terminals still produces one canonical pill. Verified conversation evidence wins over unrelated unknown or overview terminals in the same directory.

The Sessions window shows a separate, searchable explanation for uncertain presence. It preserves the worker's Working or Needs you status and its available source action. Normal background inventory and verified overview rows have no warning. An unrecognized title does not prove that title suppression is enabled; it can also be an unsupported attach-title format. The explanation states that the displayed conversation could not be identified without recommending a worker restart. Ghostty attachment settings apply only to the new client; Agent Visor does not rewrite user settings or create background workers. Terminal.app fallback clears the inherited title-suppression variable but supplies no Ghostty surface capability. In Claude Code 2.1.285, the worker's mounted title store captures its launch configuration; a later environment update or new attach client does not recreate that store. That fact alone does not describe all titles emitted by the attach client.

`+N` counts every bounded, default-overflow-eligible Open-capable navigator
row that is not visible. This includes physical candidates that do not fit;
Chat-only, explanation-only, searchable-only automation, app-managed sessions,
and retained jobs without usable navigation are excluded. The helper reserves
space for that total before it places physical pills, so the eligible navigator
remains reachable even when all physical candidates fit.

Ponytail: a change to the observed window, Saved eligibility, or overflow count must update the provider, menu-presentation, packer, and overflow-snapshot tests together. Do not restore a source-specific Saved exclusion at the presentation seam.

A normal click immediately requests the selected task. Successful focus marks that Ready completion seen; a failed focus or a focus that finishes after a newer completion does not. Opening Chat marks it seen after a valid page is sent for the current chat reference. The helper waits for the daemon's acknowledgment before stopping the pulse. Layout changes from acknowledgment, activity, phase, or membership updates are deferred while the pointer remains over either pill strip, a press begun there remains held, session shortcut modifiers are held, or a native popover is open. Gaps between pills count as part of the strip; the notch does not.

Cursor IDE history pills open their owning workspace through Cursor's document handler; they do not select an exact Agent conversation. Their subtitle says “Opens workspace.” Discovery advertises this action only for an existing workspace, and clicking rechecks that directory. A missing workspace keeps its readable transcript in the navigator. Cursor CLI sessions with a terminal target still focus that exact terminal.

Claude Code background jobs have a private daemon PTY with no visible terminal tab. Source navigation runs `claude attach <job-id>` for that exact background identity when the canonical inventory and CLI executable establish an attach route. When current live interactive metadata identifies the same conversation, its exact terminal route is retained alongside the canonical job name and state. Both interactive and background source actions revalidate the current conversation before focus. A matching existing `claude attach` terminal is not reused solely because its launch arguments match: it may have moved into Agent View or another conversation. A displayed Ghostty job reuses its stable surface ID after checking the application process instance, conversation title, and directory; Claude's animated title indicator does not change the conversation identity. A changed or unavailable surface falls back to attaching the canonical job, which can open a new terminal window. A hook alone does not establish that attach route.

After 120 milliseconds outside the interaction, pills slide to their new positions over 240 milliseconds with smooth acceleration and deceleration. The clicked pill stays in front where paths cross; overlapping capsules use solid backgrounds so labels remain readable. Native window stacking and click routing share that same order. Pointer re-entry pauses at the last rendered positions, and leaving resumes toward the latest layout. Reduce Motion retains the interaction hold and applies the deferred layout without animation.

Motion is clipped to each safe menu-bar lane without compressing the button content. A pill changing sides exits its source lane before entering the destination lane; it never travels through the notch. Pills entering or leaving overflow pass through their lane edge. Updates during a slide coalesce into the next move.

The rendered layout determines click targets, visible shortcut numbers, and overflow membership. Seen state, colors, and provider updates continue during the hold. Removed sessions disappear immediately. If screen or menu/tray geometry makes the held frames unsafe, safe placement takes precedence over the hold. Screen changes and hiding cancel pending motion.

Unopened completions stay ahead of In progress once the layout settles. Opening a completion lets running work move ahead of it after the interaction hold. Activity-only refreshes adopt the new recency order after the interaction hold, even when every session keeps the same phase.

An authoritative unopened completion keeps a gentle green status-dot pulse until that exact completion is opened. Its three-second cycle varies opacity from 0.65 to 1. Reduce Motion keeps its green marker static, and hidden strips stop the animation timer. Completion attention is stored separately from lifecycle age and restored after app/helper restarts. Old catalog entries, empty idle conversations, and settings writes do not invent unopened completions. Bounded menu packing and ambient eligibility still apply without changing lifecycle meaning.

Unopened completions stay green. Opening marks that completion seen and stops its pulse without changing its Ready status or semantic color. A later completion receives a new identity and starts attention again. Hover, overflow browsing, elapsed time, metadata writes, and failed opens never mark it seen.

Completion acknowledgment requires a successful explicit source activation through Agent Visor or a valid Chat open. Opening a window or conversation directly in another app leaves its completion unopened in Agent Visor. Automatic detection of direct opens is deferred until a reliable identity integration is available; catalog refresh never infers that a result was seen from foreground windows, titles, or document URLs.

Each item matches the released 24-point dark capsule, six-point status dot, seven-point outer padding, and three-point dot-to-title spacing.

Hovering for 0.35 seconds opens a compact session inspector. Leaving the item
dismisses it, while clicking keeps the normal source action. Agent Visor Chat is
an explicit Sessions-browser action, not a native launcher fallback.

The inspector matches Swift’s content order: title, phase badge, source, conditional detail rows, project path, conditional context, activity, and direct-open shortcut.

Source identifies both the agent and its host when they differ, such as `Claude Code · cmux` or `Claude Code · Paseo`. A confirmed named profile appears immediately below it in a `Profile` row, including Paseo's `claude-copilot` and named Codex Desktop instances. Built-in or unknown profiles omit that row. Titles, working directories, and terminal names never establish a profile. These details stay in the existing hover panel; pill labels, status dots, widths, and packing do not change.

Reasoning, mode, access, model, and context appear only when the daemon has authoritative values. Missing provider data never creates placeholder claims.

The inspector retains Swift’s layout, typography, native arrow, and shadow. Semantic macOS colors provide a white light-mode card and a dark dark-mode card.

Hidden Chat-only transcript history remains retained for exact Chat/action seams
and does not crowd Sessions results, Alfred, menu-bar pills, or native
overflow/search. An already-open Chat remains mounted when its list row hides.

Unarchived source-backed Codex history with activity in the last seven days remains a dimmed pill candidate and opens its exact `codex://threads/<id>` source. Archiving removes the conversation from the normal Sessions catalog and pills on the next successful refresh; an already-open Chat keeps its separate read-only archival state. Active headless Codex jobs require a thread-catalog record and rollout before source activation. Hook-only internal tasks stay hidden.

Codex `exec` rows are classified as machine-owned automation. They appear in
normal navigator results only when an existing usable Open or Resume action
supports them; otherwise they remain retained without consuming result slots.
They never enter physical pill packing, Ready attention, notifications, or
the normal `+N` overflow set. Their ambient catalog label is
`Codex automation · <project>`; the raw automation prompt is not a pill title.

Agent Room backing sessions remain in Sessions and navigator search when an
existing usable action makes them eligible, labelled `Managed by Agent Room`,
but do not enter physical pills or the default `+N` count/list. Their actual
lifecycle and existing source/Chat actions remain intact.
The daemon uses the latest matching Codex `session_meta.originator` record, not
the title or working directory. A later client record identifying Codex Desktop
restores normal pill eligibility. Unknown/missing client identity stays visible;
Visor does not infer an ownership transfer from merely viewing a transcript.

Visible items retain their normal labels, up to 20 characters plus an ellipsis. Untitled Codex rows use `Codex · <project>` so distinct sessions do not share one fallback label. The helper uses `+N` instead of compact or tight labels.

Clicking `+N` opens a nonactivating More Sessions popover. Its count and initial rows are the exact default-overflow-eligible navigator sessions omitted by the current pill layout.

The popover freezes that layout while open. The placeholder reads “Search N recent sessions”. Search covers the bounded seven-day Open-capable navigator catalog, including visible items omitted by packing; searchable-only automation remains excluded from native overflow/search.

Rows open the exact source session when one is available. Explicit Resume and
verified request controls remain Sessions actions; hidden Chat-only rows do not
become native overflow/search rows. Footer actions open Sessions or Settings,
and a second `+N` activation closes the popover.

Activity, phase, and membership changes adopt the daemon's new priority order. Existing panels move or update in place without replacing their native buttons.

The status colors match the released sRGB roles:

- `#f4c114` means Needs you.
- `#a6e3a1` means recently active Ready. Reviewed Ready conversations become the muted gray inactive role at exactly thirty minutes of semantic inactivity while remaining Current and Ready; unopened completion attention remains green.
- `#d97857` means In progress.
- Saved uses the muted `#7f849c` role and lighter capsule treatment.

## Shortcuts

The helper registers the selected modifier family with 1 through 9 for the first nine visible items.

Holding those modifiers freezes the target snapshot and replaces status dots with numbered keycaps. The selected modifiers with 0 toggle More Sessions. Off unregisters all session shortcuts.

The independent application shortcut defaults to double Shift. Modifier taps use the released timing and chord-cancellation policy. A migrated custom chord remains usable.

The application shortcut hides an active Sessions window. Otherwise it raises Sessions above the current application.

A helper action travels back through the authenticated local helper connection. The daemon resolves current capabilities before acting.

A normal click opens the exact source session when an owner route is available. Native rows without an owner route are omitted; a stale normal activation fails through the existing exact-focus error path rather than silently opening Chat. Option-click remains the explicit Chat action for owner-backed rows. Electron serializes owner activations and rejects owners outside its application allowlist.

Pill actions use the provider-owned exact target when one exists.

Terminal sessions use exact TTY focus. Codex application sessions use their validated thread URL. Other rows use the strict source-application fallback.

## Accessibility

One stable square status item is shown by default, even when no sessions exist. It is named `Agent Visor sessions` and opens the Sessions browser. Settings → General → **Show menu-bar icon** hides or restores it independently of session pills, usage glances, notifications and unread attention. The saved choice applies after restart. The Dock icon and configured app shortcut still open Sessions while the launcher is hidden. macOS Menu Bar settings can also suppress the icon.

Presentation-only session items remain hidden from accessibility. Usage capsules expose their detail action, while the stable item and Sessions browser retain session access.

The open More Sessions popover gives its search field, session rows, Sessions action, and Settings action explicit accessibility labels.

The Usage popover labels each provider, limit window, remaining percentage, reset time, and available reset-credit count.

## Usage

The daemon reads Codex rate limits through Codex’s documented local app-server protocol at startup, when details open, and every five minutes.

The helper receives only bounded display values, limit windows, reset times, reset-credit counts, and sync time. It never receives account tokens or raw provider responses.

Clicking any usage capsule toggles one shared, nonactivating detail popover. Hover keeps the standard delayed text tooltip.

A previous valid usage value remains visible after a temporary refresh failure, and the open detail popover marks it stale.

Claude usage remains disabled until the paused credential work has a documented supported route.

## Protocol

`present_pills` accepts detailed menu pills, an optional bounded navigator catalog, optional usage glances, pill-screen selection, and full-screen policy. Older version-one pill requests remain valid.

The helper emits `activate_pill`, `open_sessions`, `open_settings`, and `refresh_usage` events over the same framed Unix connection. `activate_pill` has an additive optional `chat` intent; standard version-one events remain unchanged.

Run the native checks with:

```sh
npm run test:native-helper
npm run test:native-helper-usage
```

## Placement diagnostics

Set `AGENT_VISOR_MENU_DIAGNOSTICS=1` when launching the desktop app to log changed monitor UUIDs, menu-owner PIDs, measured edges, and lane widths under the `com.824zzy.AgentVisor.NativeHelper` subsystem. Diagnostics are off by default and contain no session titles or credentials.

## Navigation diagnostics

Pill and Sessions-window focus requests write correlated stages to `diagnostics/pill-navigation.jsonl` in the app data directory. Each request records its origin, hashed session/profile identity, target kind, PID, helper request/response, and fixed failure reason when available. Titles, prompts, paths, process environments, and arbitrary error text are excluded. The current log and one rotated log are limited to 256 KiB each; writes use owner-only file permissions and a bounded queue. Logging failures do not block or replay navigation.

Codex focus failures distinguish target validation, process identity, profile verification, and rejected thread links. An OSStatus code is included for link failures when provided by macOS. The process/profile checks remain required before sending a thread link.
