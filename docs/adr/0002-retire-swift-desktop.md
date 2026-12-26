# Retire the standalone Swift desktop app

Electron is the only desktop application we maintain. It already owns the
window, daemon lifecycle and release archive. Maintaining a second app also
kept an Xcode project, a separate development identity and an experimental
launch agent in the release process.

## Ownership

- `packages/desktop` owns the Electron shell and the production icon.
- `packages/app` owns the Expo renderer. `packages/server` owns session discovery
  and provider behavior. Development and packaging both read the five hook
  payloads from `integrations/hooks`. The bundle path stays `AgentIntegrations`.
- `AgentVisorCore` remains a Swift package. Keep the signed native helper, its
  focus and menu implementation, and all core library sources in this step.
  Pruning or moving library logic requires a separate dependency review.
- `scripts/sparkle-tool.sh` obtains the pinned Sparkle tools independently.
  Keep the existing application identity, update key, appcast and rollback ZIP.

## Cutover and recovery

Before finalizing removal, build with the legacy directories absent. Verify
the bundle, extracted archive, helper signature and payloads. Run the
[real-app checks](../../.agents/skills/verify-agent-visor/features/README.md)
for discovery, both navigation routes, status changes and multi-display
layout. Record any unavailable provider or missing transition explicitly.
A fixture or successful build cannot establish that a live interaction worked.

Keep the `legacy-swift-desktop-final` tag at `3d0e6034a55cdd1699967dcd4ab40af4002a0a37`
for source archaeology. Use a detached checkout to inspect it. For an
installed rollback, follow the [rollback guide](../../README.md#upgrade-and-rollback).
`scripts/build-swift-legacy.sh` verifies and exports the exact public v2.6.1
build 53 under `build/swift-legacy/export`. The tag records later development
source and must never be used to regenerate that public artifact.

The old development build registered a launch agent only for the experimental
Connected Codex mode. If it was enabled, disable it in the previous build
before retiring that installation. Leave user data, profiles, permission
grants and unrelated launch agents in place.

## Deferred features

Keep these as separate product decisions. Retirement does not add them to
Electron.

- Hiding and restoring sessions
- Recording a custom shortcut
- Claude usage through Pi
- Experimental Connected Codex and its background service
- Exact conversation focus in Zed
