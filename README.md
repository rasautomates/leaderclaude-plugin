# LeaderClaude plugin

Four parts:

- **Live timer** (`hooks/live.tsx`, Claude Code versions with mods): sends this session's time about once a minute and as
  each turn ends, and shows it in the status line. `/league-timer` opens a pane where you put the session on one of your tasks.
- **Hooks** (Claude Code, Cowork): measure how long Claude Code is active on each repo and branch, so your league can
  compare active time with your opponent's blind estimate of the work.
- **MCP server** (`.mcp.json`, Claude Code): league tools in your session: commit, size, veto, submit, scoreboard,
  `log_work`. Uses your plugin token against `<server_url>/api/mcp`.
- **Skill** (`skills/leaderclaude`, everywhere including claude.ai chat): tells Claude how the league works and when to log
  time. In chat, add `<server_url>/api/mcp` as a custom connector (Customize → Connectors) and sign in.

## What it sends

Per hook event (session start, prompt submitted, tool finished, stop, session end):

| Field | Example |
| --- | --- |
| event | `PostToolUse` |
| ts | `1766264400000` |
| session_id | Claude Code's session id |
| repo | `octocat/hello-world` (from `git remote get-url origin`) |
| branch | `feat/example` |

While Claude has a shell command running, in the foreground or the background, the live timer also sends an event about once a
minute, so a long build or test run counts. It stops 30 minutes after the last step, so a dev server left on doesn't count all
night. The command itself is never sent.

The live timer also sends the id of the task you picked, if any. Nothing else: no prompts, tool inputs or outputs, file
paths or code.

Outside a GitHub repo the hooks record nothing. The live timer sends the event, time and session id with no repo or branch.
That time is listed on your import page, for you only, and doesn't count until you put it on a task.

The timer and the hooks hear the same steps, and the server counts overlapping time once, so running both adds no hours.

Events buffer locally (`~/.claude/plugins/data/…/buffer.jsonl`) and upload at session start, stop and end, or every 5 minutes.

It records this everywhere you use Claude Code, not only in your league's repos. Your opponent sees the time that
matches one of your tasks, and your total for the week as one number. They aren't shown which other repos it was in, or
when. The server's privacy policy is at `<server_url>/privacy`.

## Install

You need a LeaderClaude account. At the prompt of a Claude Code terminal session:

```
/plugin install leaderclaude --marketplace rasautomates/leaderclaude-plugin
```

Or from a shell:

```
claude plugin install leaderclaude --marketplace rasautomates/leaderclaude-plugin
```

In the Claude desktop app: click + next to the prompt box, then Plugins, Add marketplace with
`rasautomates/leaderclaude-plugin`, then Add plugin.

When enabled, Claude Code asks for your server URL and plugin token (create one under **Plugin & settings** in the web app).
The token is optional if you've added LeaderClaude as a connector in Claude, named `LeaderClaude`: the live timer then sends
through that sign-in and the hooks stay idle. The site has to support live time (the `record_activity` tool). Until it does,
the timer keeps your time on disk for up to 14 days and says so.
Needs Node 18+.

Alternatively set `LEADERCLAUDE_URL` and `LEADERCLAUDE_TOKEN` in your environment, or write
`~/.leaderclaude/config.json` as `{"server_url": "...", "api_token": "lc_..."}` (Cowork runs hooks but doesn't prompt for
settings). Set `LEADERCLAUDE_DISABLE=1` to pause.

Check the timer after a change with `claude plugin validate .` and `claude plugin test .`.

Problems with the hooks are logged to `errors.log` in the plugin data folder; the hook never blocks or prints into your session.
