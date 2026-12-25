# Codex weekly usage

## Sub-features

- Read the percentage **remaining** for the seven-day window. The weekly value can appear alone or after the five-hour value.
- Confirm the accessible description agrees with the visible title and the value is current.

## How to get to it (user POV)

With Codex signed in, open a normal desktop and look on the right side of the Agent Visor menu bar beside the session pills. In Settings → Pills, both **Show session pills** and **Show Codex usage** must already be enabled. The indicator reads `7d NN%` or `5h NN% | 7d NN%`. No click is necessary.

## Driving it with verify.mjs

1. Use the normal account and check `command -v codex`. The CLI must belong to the account Agent Visor monitors. An alternate home or uncertain identity makes the comparison inconclusive.
2. Run `.agents/skills/verify-agent-visor/scripts/verify.mjs doctor weekly` and require READY.
3. Run `.agents/skills/verify-agent-visor/scripts/verify.mjs weekly`. Read both timestamped reports and confirm the same daemon and helper were observed.
4. The independent CLI probe initializes a temporary stdio app-server, calls `account/rateLimits/read`, and looks for a **10,080-minute** window in either position. Expected remaining percentage is 100 minus rounded used percentage.
5. The native probe searches the signed helper's Accessibility tree for identifier `codex`. Require exactly one control, matching title and spoken weekly percentage, no stale marker, and a nontransparent on-screen panel from the same PID at the same center. A small frame tolerance accommodates AppKit's extra button border.

## Gotchas

- The daemon refreshes every five minutes. A cold start or changed quota can briefly disagree with the CLI. Preserve the first report. Recheck after initialization or one refresh and report both outcomes. Investigate persistent disagreement.
- No CLI, unreadable quota, missing permissions, disabled settings or a hidden menu is inconclusive. Resolve the prerequisite before claiming success. A missing pill while other panels are visible and the weekly quota is available is a failure.
- The CLI check may contact the provider. It sends no chat and changes no quota settings. Do not redirect the app to the reference CLI. Discovery is part of the behavior being tested.
- The panel check establishes that macOS lists the control's window on screen. It does not inspect pixels for occlusion, clipping or contrast.
