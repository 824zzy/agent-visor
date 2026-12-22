# Native services

In the 2.7.0 stable Electron cutover, Electron, the TypeScript daemon, and the
signed Swift helper divide macOS work by trust boundary. The Swift v2.6.1
application remains the exact rollback target.

## Settings

The daemon stores settings in Electron’s private application data directory as `settings.json`.

The directory uses mode `0700`. The file uses mode `0600` and is replaced through an atomic rename.

On first start, the daemon may export the released Swift application’s
`UserDefaults` domain.

Known Agent Visor preferences migrate into typed settings. The complete source
property list is also retained as base64, including unknown and future values.
If the production Electron profile at
`~/Library/Application Support/Agent Visor` does not exist, Electron copies
the staging profile at `~/Library/Application Support/Agent Visor Next` once.
If staging is live,
import waits and the source remains untouched. The copy excludes transient
Electron lock markers. Provider transcripts, SQLite databases, hooks, and live
session records are outside this profile operation and are always read in
place.

A malformed existing settings file stops startup. Agent Visor does not overwrite it with defaults.

The migrated settings include:

- Appearance and content size.
- Session-pill and Codex-usage visibility.
- Pill-screen selection by display ID and reconnect-safe name.
- Full-screen visibility choice, including legacy safe-default migration.
- Window hotkey and migrated custom chord.
- Session shortcut modifiers.
- Notification sound.
- File-link editor preference.
- Observed session window.
- Launch at login.

Observed-session changes take effect without restarting the daemon. Session shortcuts re-register native hotkeys, while the application shortcut reconfigures the existing monitors.

Settings receives bounded screen names and roles from the signed helper. Display and full-screen changes update the existing native panels without restarting the helper.

Launch-at-login changes use Electron’s packaged application API. Development builds preserve the value without registering the Electron development binary.

## Agent connections

Settings reports Claude Code, Auggie, Codex, Cursor, Pi, and Antigravity connections.

Claude Code, Auggie, Codex, and Antigravity use explicit Connect and Disconnect actions. The daemon changes only Agent Visor hook entries and preserves other JSON settings.

Pi installs its bundled extension automatically when Pi is detected. Identical refreshes do not rewrite the extension.

Cursor remains automatic and read-only because it has no hook interface.

The daemon detects standard application, Homebrew, local-bin, and nvm installations. A new Claude profile can connect before its configuration directory exists.

Agent configuration and integration files use temporary files and atomic renames. Malformed configuration stops the requested change without replacing user data.

The release package stores the five integration files under `Contents/Resources/AgentIntegrations`. Provider code remains outside the Swift helper.

## Permissions

The helper checks Accessibility with its stable signed identity.

Settings can request Accessibility or open the macOS Accessibility settings page. The daemon refreshes the state every 15 seconds.

Development helper builds use the existing `AgentVisor Dev` identity when it is
available. Other development builds use ad-hoc signing and may need a new
Accessibility grant after rebuilding. Release builds continue to use
`AgentVisor Release`.

## Notifications

The daemon detects transitions into Needs you and Ready to continue.

It identifies approvals by the exact session and tool request. Questions and Ready notices do not receive approval actions.

The signed Swift helper requests modern macOS notification permission at startup and reports the result to Settings.

The helper receives bounded display content and exact action identifiers. It does not parse provider data.

The release package gives the helper a stable application identity and enables native alert actions.

Clicking a notice opens the exact Agent Visor Chat. Approve and Deny use the existing provider response path for that exact request.

Repeated snapshots do not create duplicate notices. Replaced or resolved attention removes its old notice.

Agent Visor does not show a Dock badge. On launch it clears any badge left by
an older build before waiting for session discovery. This does not acknowledge
completions or change pills, notifications, or notification preferences. A
focused Sessions window suppresses the notice without delaying it.

The Notifications settings action requests access and opens macOS Notification settings for repair.

## Updates

The daemon checks the public appcast at startup and every six hours.

It accepts only a newer three-part version with an HTTPS ZIP URL on the public
Agent Visor GitHub release path and an Ed25519 signature field with the expected
metadata shape. The Electron updater does not cryptographically verify ZIP bytes
before opening GitHub. Sparkle Ed25519 signing still protects published archive
metadata for compatible consumers.

A version must be newer than the running version. Equal or older entries are never offered, which prevents rollback.

The Electron release does not perform an automatic in-place install. It opens
the matching public release tag so the user can review and install the update
manually.

Existing release scripts remain responsible for archive signing, notarization, public identity continuity, hashes, and rollback-safe publication.

`scripts/package-electron.sh` prepares the release-signed 2.7.0 Electron
archive. `scripts/create-release.sh` is Electron-aware and owns the controlled
signing, appcast, cask, and publication sequence. The staging workflow leaves
the public appcast and cask version/hash unchanged; publication must update
those surfaces together with the reviewed archive.

## Rollback

The exact rollback target is the public Swift Agent Visor v2.6.1 build 53. Quit
the Electron application, install the verified
[v2.6.1 ZIP](https://github.com/824zzy/agent-visor/releases/download/v2.6.1/AgentVisor-v2.6.1.zip), and launch it from `/Applications`. Keep the production
Electron profile at `~/Library/Application Support/Agent Visor` for diagnosis;
the staging source at `~/Library/Application Support/Agent Visor Next` remains
untouched. Do not run `brew uninstall --zap` while retaining diagnostic profiles,
because zap removes the application data paths. The rollback does not move or
rewrite provider-owned live sources.

## Physical reboot acceptance

Same-boot and exact-runtime checks pass. Restoration after an actual macOS
reboot has not completed real-machine acceptance and is deferred from the
verified 2.7.0 release scope.

## Lifecycle

Closing the Sessions window hides it while the daemon and helper continue running. The Dock and application hotkey raise the retained window.

A real Quit closes the window and stops owned processes.

The daemon opens the Pi hook socket before starting the helper. Native session reconciliation sends accepted Pi restoration evidence to the helper. Clean helper closure invalidates active authority, while the helper's native power-off observer freezes it.

Electron owns only the daemon it starts. The daemon owns only its helper, hook socket, timers, and temporary Codex usage process.

Shutdown does not scan for or terminate provider processes. Independently started Pi, Claude Code, Codex, Cursor, Ghostty, Zed, Auggie, and Antigravity processes remain running.

## Checks

Run the native-service checks with:

```sh
npm run test:native-services
npm run test:native-helper
```
