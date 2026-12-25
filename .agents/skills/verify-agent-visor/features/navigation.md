# Conversation navigation

## Sub-features

- Click a real, visible session pill and observe the active conversation in the provider.
- Open Quick Switcher with double Shift, move the selection by keyboard, verify the selected result ID and press Return.
- Report native overflow selections and Accessibility presses separately. Only a physical click on a hit-tested session control satisfies the direct pill check.
- Pair the exact request with an independent destination observation. Detect app-only activation, a new chat, another conversation or a rejected request.

## How to get to it (user POV)

Look for a recent session in the menu bar. Click it and check which conversation is now active. Try a different result in Quick Switcher. Use the +N menu for other sessions when space is limited.

This is an interactive check. Use it when the user requests navigation testing and can leave the keyboard and pointer idle. It moves focus and can change recency, start a provider worker or mark conversations reviewed. It never sends a prompt, changes an account, dismisses an approval or modifies display settings.

## Driving it with verify.mjs

Start with [desktop discovery](session-discovery.md). Leave Quick Switcher and popovers closed, with no saved search, and use the existing double Shift shortcut. Use one window per provider with an identifiable starting conversation and another uniquely named Recent session. Run from the owning checkout.

```sh
s=.agents/skills/verify-agent-visor/scripts
"$s/verify.mjs" doctor navigation
"$s/verify.mjs" navigation
```

Append `--provider codex`, `--provider claude` or `--provider antigravity` to either command for one provider. Doctor checks the binding, process, provider metadata and candidates. The live driver checks input access, window identity and actual control availability.

If the menu is crowded, try the optional foreground window with a short application menu. This compiles a temporary AppKit app with swiftc and removes it afterwards. Agent Visor still packs and renders the real sessions. This cannot expose a conversation that is outside the menu's recent window.

```sh
"$s/with-short-menu.mjs" --provider antigravity
```

The driver reads provider metadata and Agent Visor's private search results. It avoids duplicate titles as test targets. It matches the native control's ID or the switcher's selected session-row ID, and checks the corresponding request origin and session fingerprint in the current run's navigation trace. It polls for three stable observations within five seconds.

| Provider | Required destination proof |
| --- | --- |
| Codex | Frontmost Codex app and a changed, uniquely matching active web-area title. This does not establish a thread UUID. A parent sharing its title with an attached thread is usable only for restoring the tab. |
| Claude Code | Frontmost Claude and an active Code or epitaxy document URL matching the provider's local session ID. A regular chat or New Chat is a failure. |
| Antigravity | Frontmost Antigravity and the exact conversation ID in the active loopback web-area URL. A link in the sidebar alone proves nothing about selection. |

## Gotchas

- Check each route and the restoration flags in the JSON. Retain failures even if a later retry succeeds. Treat a changed app process as a new run. A successful switcher check or overflow action leaves an unavailable direct pill inconclusive.
- The driver requests Electron's accessibility tree. An unavailable tree, unsupported page, ambiguous selection or missing trace cannot establish success. Keep focus changes from other apps out of the sample.
- A stored Claude Code record can outlive account access. Inspect the Code tab separately if a new chat opens. Leave account and subscription changes to the user.
- Antigravity 2.43.1 can ignore an Accessibility press just after activation. Repeat both routes from a different conversation with another app in front. Check the exact active URL even when the helper reports success. Older builds accepted app activation alone. A verified response around 2.5 seconds can indicate the delayed retry. An unconfirmed selection should report `surface_unavailable`.
- The driver attempts to return to the original tab and foreground app. It may use the exact Antigravity sidebar link for cleanup after sampling. If interrupted, inspect the open switcher, current document and foreground app before retrying. Read state cannot be reliably undone.
