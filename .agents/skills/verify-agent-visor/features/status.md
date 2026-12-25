# Session status transitions

## What to check

Watch a single desktop turn move from **Working** to **Ready**. A pending question can interrupt work with **Needs you**. Acknowledging a completion clears its unopened state and can leave a steady Ready pill. New work should produce a new completion.

## Live check

Run [Doctor and discovery](../SKILL.md#drive) first. Check that the app can actually start a conversation. A local catalogue can outlive account access. A status Doctor verifies the observation path only.

```sh
s=.agents/skills/verify-agent-visor/scripts
"$s/verify.mjs" doctor status
"$s/verify.mjs" status --seconds 120
```

Use `--provider codex`, `--provider claude` or `--provider antigravity` before `--seconds` to limit observation. The default window is 60 seconds. The supported range is 10–600 seconds. Start before the turn. The recorder reads existing data and never sends prompts or changes focus.

1. Observe normal activity, or use a dedicated conversation with explicit approval to send short prompts and consume provider quota. Avoid ongoing user conversations. Keep the menu bar visible and avoid popovers.
2. For a controlled run, request a short numbered list of observations about clouds, text only, without files or tools. Switch back to the original conversation while the reply is generating. Watch for Working and let Ready settle for at least ten seconds. A fast answer can finish before a visible pill appears.
3. Open the exact test pill, verify the destination using [navigation](navigation.md), then wait at least ten seconds. The same completion should stay reviewed across refreshes. When a second prompt is authorized, repeat in the same test chat with a different topic. Verify renewed attention and review it again. Restore the original conversation and foreground app. Leave real approvals, account settings and other conversations untouched.
4. If a genuine structured question occurs, watch for Needs you and the return to Working after the user responds. A sentence ending in a question mark is insufficient. Record unobserved paths separately.

## Evidence and limits

The probe compares provider events with the running daemon's search section and the on-screen native control's accessible lifecycle label. It requires matching session IDs and one provider turn. A watch can cover multiple sessions. Each timeline is anonymous. Times are milliseconds from watch start.

| Provider | Independent evidence |
| --- | --- |
| Codex | Desktop backend holds the rollout open for writing. Match task start and completion by turn ID. Async questions remain pending until addressed. Ignore interim messages and aborted turns. |
| Claude Code | Claude Desktop Code session metadata links to one local transcript. Follow the user event through a main-thread end_turn. Sidechains and API errors cannot prove success. Ordinary Claude chat and terminal sessions are outside this check. |
| Antigravity | Compare the root run state with its last input time and live descendants. A running child keeps work active. A stale not_fully_idle flag alone does not. Use ordinary turns without approvals for this probe. |

- PASS requires an observed Working pill and matching search result followed by matching Ready samples spanning at least seven seconds. This covers two normal three-second refresh intervals. A persistent disagreement for nine seconds or the same reviewed completion reopening fails the check. Near a transition the sources may change between reads.
- Read `completed`, `questionsResumed`, `reviewedStable`, `renewedAttention` and `oldReviewsStable` separately. A zero count provides no proof for that path. A prior review still in Recent checks retention only. The review signal comes from Agent Visor's persisted completion record matched to the session and time. The probe does not inspect pixels, pulse animation, or exact dot colors.
- INCONCLUSIVE includes missing activity, missing or hidden pills, unavailable provider evidence, unsupported records, a process change or a short observation window. A stable old snapshot cannot establish a fresh transition. Preserve earlier reports and record access blockers separately.
- Only status observation reads recent local Codex and Claude JSONL tails (up to 32 MiB per file). Records can contain private text. Keep them local and in memory. Reports contain phase changes, counts and build metadata only. Do not attach transcripts or session IDs.
