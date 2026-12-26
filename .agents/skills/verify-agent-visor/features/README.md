# Agent Visor verification map

Run [Launch and Doctor](../SKILL.md#launch) from the same checkout as the running development app. Use the signed-in macOS desktop with a visible menu bar. Navigation and layout checks change focus. Leave accounts and settings unchanged.

| User-facing feature | Entry point | Observable proof |
| --- | --- | --- |
| [Desktop session discovery](session-discovery.md) | Session search and visible menu pills | Listed Codex, Claude Code and Antigravity entries match live provider records, including exclusions |
| [Conversation navigation](navigation.md) | Direct pill, overflow, Quick Switcher | Correct app and changed active document after a matching navigation request |
| [Session status transitions](status.md) | Provider turns, search and native session pills | Working to stable Ready on one turn, with separate question and review evidence |
| [Menu layout and displays](layout.md) | Application menu, tray, two monitors, full screen and +N | Real panel geometry through focus changes, visibility on each display, and exact overflow row count |
| [Codex weekly usage](codex-weekly-usage.md) | Menu bar on the configured pill display | A visible, current 7d value and its accessible description agree with the provider |

These checks do not exercise the usage popover. Keep future journeys separate so an unavailable prerequisite only blocks the affected check.
