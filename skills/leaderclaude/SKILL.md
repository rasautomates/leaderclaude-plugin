---
name: leaderclaude
description: Play a LeaderClaude league from any Claude surface. Use when the user mentions LeaderClaude, their league, opponent, scoreboard, weekly commitments, sizing or vetoing tasks, submitting a PR or deliverable, or when they start working on a task they committed to (so active time gets logged).
---

# LeaderClaude

LeaderClaude is a private league where players compete on **verified hours saved with Claude**:

```
saved = opponent's blind size estimate − measured active time     (per task, only once verified)
week  = saved − 25% of unshipped planned work − 25% of any shortfall under the weekly quota
```

Work is committed before the week starts (cutoff Sunday 12:00 in the league timezone, lock-in Monday 00:00),
the opponent sizes each task blind, PR tasks verify on merge, and non-code deliverables verify when the opponent accepts them.

The `leaderclaude` MCP tools do everything below. If they aren't available, tell the user how to connect them
(see "Connecting" at the end) instead of guessing scores.

## Logging active time (most important)

Measured active time is what the score subtracts, so it has to be logged where the work happens.

- In **Claude Code**, the plugin's hooks measure time automatically on the PR's branch. Don't call `log_work` there for PR tasks.
  For work with no PR, the user can run `/league-timer` and pick the task; then don't call `log_work` for it either.
- In **Claude chat** (claude.ai, Desktop, mobile) and for non-code deliverables, nothing is automatic. When the user is working
  on one of their own committed tasks in the conversation:
  1. Call `log_work` with `action: "start"` and the task id as soon as the work starts. If you don't know which task, call
     `list_todo` and ask which one, once.
  2. Call `log_work` with `action: "ping"` at the start of **every** later reply while that work continues, before anything else.
  3. Call `log_work` with `action: "stop"` when they say they're done, take a break, or switch tasks.
- Each event keeps the task live for at most 5 minutes, so long silences don't count. Don't try to "catch up" missed time.
- Logging is silent bookkeeping: don't announce each ping. Do mention it once at the start ("I'll log time on <task> while we work").
- Never log time on a task the user isn't actually working on in this conversation, and never on the opponent's tasks.

Be straight with the user about what this measures: time Claude was in the loop, capped at 5-minute gaps. Work done in a chat
without the connector, or by hand, isn't counted, which flatters the score. The league's honesty depends on logging everything.

## Committing tasks (before Sunday noon)

- Up to 5 planned tasks a week. Encourage fewer, bigger, more important ones; tasks the opponent sizes under the league
  minimum (usually 2h) bounce.
- Ask the user for **their own** blind estimate of hours *without AI*. Don't suggest a number.
- Write a `detail` that says what "done" looks like, so the opponent can size it fairly.
- `kind: "pr"` for code that ends in a merged GitHub PR (give `repo` as owner/name); `kind: "deliverable"` for anything else.
- Planned work must add up to the weekly quota (usually 20h of opponent-sized work) or the shortfall is penalised.

## Sizing and vetoing the opponent's tasks (before Monday 00:00)

- `list_todo` shows what needs sizing. The opponent's own estimate is hidden; never infer or reveal it.
- Use the number the user gives. Estimates are final. Lowballing shows up in the estimator-bias stat, so encourage honest sizing.
- `veto_task` strikes one planned task a week. Confirm with the user before calling it.

## Finishing work

- PR task: `submit_pr` with the PR URL. It verifies when merged by the user, after it was committed, before the week closes (+48h).
- Deliverable: `submit_deliverable` with a link. The opponent accepts with `accept_deliverable`. Confirm accept/reject with the user.
- Reverts within 30 days remove the points.

## Showing the scoreboard

Call `get_scoreboard`. Lead with who's ahead this week and by how much, then each player's saved hours, penalties and quota
shortfall, then anything waiting on the user. Keep hidden values hidden. Say when scores are provisional (inside the 30-day
revert window). If measured time is split between Claude Code and chat, show both.

## Connecting

- **Claude Code:** `/plugin install leaderclaude --marketplace rasautomates/leaderclaude-plugin`.
  It asks for the server URL and a plugin token (created under Plugin & settings in the web app; optional with the connector below).
- **Claude chat / Desktop / mobile:** Customize → Connectors → Add custom connector → `<server URL>/api/mcp`, then sign in.
