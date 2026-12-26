---
name: verify-agent-visor
description: Verify the real Agent Visor macOS menu bar after provider upgrades, discovery fixes or UI changes. Use for live Codex, Claude Code and Antigravity session discovery, missing or unnamed sessions, Working, Needs you, Ready and review transitions, pill clicks, Quick Switcher navigation, display switching, menu and tray overlap, full-screen visibility, overflow, and the Codex weekly 7d usage pill.
---

# Verify Agent Visor

Read [the feature map](features/README.md) and follow the relevant recipe. Run commands from the root of the checkout being verified. This skill covers the Electron development build with its signed native helper. It does not certify a packaged release.

## Launch

Prefer **attach**. Agent Visor shares a single-instance lock, login profile and hook socket across worktrees. Look for an existing instance before launching anything.

```sh
ps -axo pid,ppid,comm | grep -E 'AgentVisorNativeHelper$|/Electron.app/Contents/MacOS/Electron$|/Agent Visor.app/Contents/MacOS/Agent Visor$'
```

If already running, use Doctor from the owning checkout. Leave the app open. A different checkout, ambiguous ownership or an installed release is a reason to report the limitation. Never start a competitor or silently restart the user's app.

If no instance is running and a normal launch is in scope, use Node 22, npm 11.6.2 and a macOS Swift toolchain. On a clean checkout install dependencies with `npx npm@11.6.2 ci`. With the signed helper already built for this revision, start the local compiled app as follows.

```sh
npm run build
helper="$PWD/build/native-helper/Agent Visor Native Helper.app/Contents/MacOS/AgentVisorNativeHelper"
if codesign --verify --strict "$helper"; then
  AGENT_VISOR_NATIVE_HELPER="$helper" ./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron packages/desktop/dist/main.js &
  launcher=$!
fi
```

Alternatively run the repository's `AV_NATIVE_HELPER_SIGNING_MODE=local-dev npm run dev:desktop` in a dedicated foreground terminal to build the helper and serve Expo on port 8081. This requires a working SwiftPM installation. Never rebuild a running helper. An empty Agent Visor profile initializes on first launch. Use existing sessions for discovery. Only the weekly check requires an authenticated Codex CLI with a weekly limit. The app uses the normal macOS profile and may refresh integrations during startup. Do not clear profiles, change permissions or log in for the user.

Wait for `Agent Visor daemon listening at ws://127.0.0.1:` and a successful Doctor. Allow a cold launch to populate provider catalogues and quota data.

## Doctor

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor
```

Require READY for the shared prerequisites. This checks the checkout's Electron parent and daemon, listener ownership, build timestamps, signed helper, enabled session pills and readable native panels. A feature Doctor checks additional prerequisites. READY by itself proves no feature works. Check build identity before attributing results to a change. Rebuild and relaunch explicitly when testing new app source.

## Drive

For [desktop session discovery](features/session-discovery.md), use the following pair. Add `--provider codex`, `--provider claude` or `--provider antigravity` to both commands for one provider.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor passive
.agents/skills/verify-agent-visor/scripts/verify.mjs passive
```

For [Codex weekly usage](features/codex-weekly-usage.md), run these separately. Discovery works without the usage CLI or its settings.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor weekly
.agents/skills/verify-agent-visor/scripts/verify.mjs weekly
```

Both journeys observe existing state. Never send synthetic pills, edit provider files, override the daemon's executable, switch focus or consume model tokens to force a transition.

For [session status transitions](features/status.md), observe provider events, search results and visible pills together. The recorder itself is read-only. Use a dedicated test conversation only with permission. Check completion, question handling and review counts separately.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor status
.agents/skills/verify-agent-visor/scripts/verify.mjs status --seconds 120
```

For [conversation navigation](features/navigation.md), run only when interactive verification is in scope and the user can leave the keyboard and pointer idle. This moves focus, opens existing conversations, and may mark items viewed. Use the passive check first. Scope both commands with `--provider` if desired.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor navigation
.agents/skills/verify-agent-visor/scripts/verify.mjs navigation
```

If the session only fits in overflow, the recipe explains how to retry with a shorter foreground menu. Record each route separately. Preserve intermittent failures even when a retry passes.

For [menu layout and displays](features/layout.md), use a specific pill display with a second independent monitor. Leave the pointer and keyboard idle. The interactive run switches between temporary foreground windows, opens and closes overflow and enters native full screen on each display.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor layout
.agents/skills/verify-agent-visor/scripts/verify.mjs layout
```

## Evidence

Read each fresh JSON path under `build/verify-agent-visor/`. Include the build, timestamps, provider-level results and limitations. Report catalogue matches separately from visible controls and provider window observations. For weekly report the independent percentage, accessible description, stale flag and panel match. For layout, report the confirmed switches, transient failures, measured tray clearance, fullscreen sequence, overflow counts and cleanup flags. Keep raw provider records, session IDs, titles, paths, credentials and desktop screenshots out of evidence.

Exit 0 means READY for Doctor or PASS for a feature. Exit 1 means a behavior mismatch. Exit 2 means INCONCLUSIVE or invalid invocation. A FAIL takes precedence over INCONCLUSIVE across providers. Keep both reports on a retry. A missing report never establishes success.

## Cleanup

The verifier closes its own short-lived CLI and native probes automatically. Navigation attempts to restore the original tab and foreground app. Check both restoration flags, especially after interrupted runs. Viewing a conversation may change its read state and recency. Keep the reports and any pre-existing app running. If you launched the app, verify the PID against Doctor and the checkout before sending `kill -TERM "$launcher"` to your own Electron process. For a foreground dev server use Ctrl-C in its terminal. Confirm the owned daemon and helper exited, then check that the report files are still readable. Never kill by process name.

## Helpers

- `scripts/verify.mjs` runs the checks and writes redacted reports. Only weekly invokes the caller's Codex CLI.
- `scripts/providers.mjs` reads provider-owned metadata. `scripts/discovery.mjs` queries the daemon's existing local search interface.
- `scripts/pill.swift` reads native controls and samples accessible provider windows. The runner supplies its PID and any private comparison data through a pipe.
- `scripts/status-reference.mjs` reads provider lifecycle events. `scripts/status.mjs` watches matching search and pill transitions over time.
- `scripts/navigation.swift` drives live controls and observes the destination. `scripts/navigation.mjs` correlates it with the exact request in the local navigation trace.
- `scripts/layout-window.swift` supplies temporary foreground apps. `scripts/layout.swift` observes the real helper and `scripts/layout.mjs` scores each check.
- Run `node --test .agents/skills/verify-agent-visor/scripts/check-*.mjs` for offline regression cases. Always run the relevant real journey too.
