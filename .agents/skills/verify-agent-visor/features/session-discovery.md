# Desktop session discovery

## Sub-features

- Check the default local profiles of Codex in ChatGPT or Codex.app, Claude Code in Claude.app and Antigravity Desktop.
- Match each eligible provider ID once, including its title, source, Open owner, project and folder when present. Treat identical titles as distinct conversations.
- Flag missing entries, duplicates, unexpected desktop results, excluded sessions and generic replacements for real titles.
- Check labels, accessible descriptions and on-screen panel geometry for matching native session pills. A session can legitimately be in overflow or Recent.

## How to get to it (user POV)

With the provider apps and Agent Visor running, look at the menu bar. Session search also offers earlier conversations that fit no visible pill. The passive check reads entries advertised as openable through Alfred. Only [navigation](navigation.md) tests whether they actually open. Leave windows, searches, focus and completion indicators untouched.

## Driving it with verify.mjs

Run from the checkout owning the running development app, using Node 22 on macOS with Accessibility already granted.

```sh
verify=.agents/skills/verify-agent-visor/scripts/verify.mjs
"$verify" doctor passive
"$verify" passive
```

For a single app append `--provider codex`, `--provider claude` or `--provider antigravity` to each command. Compare the reports' build hashes and process IDs. Require READY then PASS for each requested provider. If an app is unavailable, report that provider as inconclusive and still run the others. A capped search can still prove a leak.

1. Confirm a running app under /Applications and tie it or its bundled backend to the profile via open files. Read the independent references below before and after the observation.
2. Send only an empty search to the private Alfred socket owned by this daemon. For display titles, use the first nonempty line and collapse whitespace within it. Compare by ID and verify the Open action ID, source and displayed owner. Use no focus or history actions.
3. Match each sampled helper control by Accessibility identifier and window geometry. Record the number of exact distinct title matches in the provider's accessible windows as supplemental evidence.
4. Read `expected`, `matched`, `excluded`, `issues`, `pillsChecked` and `window.distinctTitleMatches` in the report. A zero in either UI field means no such corroboration. Never infer that every session is rendered or that clicking it works.

| Reference | Included | Kept out of search |
| --- | --- | --- |
| Codex default state database | Named desktop-compatible vscode records with a local rollout, including other clients writing to the same store. Use the stored title if no name is set. | Archived records and missing rollout files, counted separately |
| Claude Desktop Code metadata | Local session files with a unique CLI session ID and a title | Archived records |
| Antigravity summary database and annotations | Named desktop roots, including conversations without a workspace. Prefer the annotation title and archive flag. | Child rows, CLI roots and archived conversations |

## Gotchas

- This covers openable desktop search results. Terminal sessions, alternate homes, Claude third-party profiles, intentionally untitled sessions, internal automation and full provider history are outside the supported baseline. Investigate unknown IDs before treating them as product defects.
- No provider window, ambiguous metadata, changed references, no eligible rows or more than 100 results can prevent a complete comparison. Resolve the prerequisite or repeat after activity settles. Never discard an observed failure.
- A visible menu contains only a subset. Background apps may expose little through Accessibility. The provider window sample does not verify sidebar selection. Document missing evidence even on a catalogue pass.
- If a snapshot catches layout motion or a provider update before the daemon refreshes, keep the first report and repeat after the UI settles. Diagnose persistent differences against the provider before changing expectations.
