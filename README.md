# Pi Roam Loop

Repeating prompts in a session: fixed-interval loops and self-paced wakeups, run as durable tasks.

Pi Roam Loop brings Claude Code's `/loop` workflow to Pi Roam — fixed-interval loops, self-paced wakeups and `.claude/loop.md` tasks — implemented natively on Pi Roam's Durable tasks and harness tools, not as a wrapper around Claude Code.

## Install

Requires Pi Roam `^1.10.0` (the plugin uses Pi Roam's Durable tasks, harness tools and execution environments).

Install from GitHub (not published on npm yet):

```sh
pi-roam plugin install git:github.com/taokeqin/pi-roam-loop@v0.1.0
```

Or add the same source on the Plugins page. The `/loop` prompt template is a separate file: copy `prompts/loop.md` to `~/.config/pi/prompts/loop.md` (user-wide, on the machine your sessions work on) or to `.pi/prompts/loop.md` in a project's working folder (project templates beat user ones of the same name; see [below](#loop-prompt-template)).

## What it adds

A Pi Roam plugin with four direct model tools, kept to the session's main conversation:

| Tool | What it does |
| --- | --- |
| `loop__start({ prompt?, file?, every })` | Starts a fixed-interval loop: `prompt` (and, with `file`, that tasks file's contents) is sent to the agent every `every` (`5m`, `2h`, `1d`; 1 minute to 28 days). Fixed loops expire after 7 days. |
| `loop__next({ prompt?, file?, delay_seconds, reason? })` | Schedules one dynamic wakeup 60–3600 seconds from now (`delay_seconds` is clamped). At most one pending wakeup per conversation: a new call replaces the previous one. |
| `loop__stop({ id? })` | Stops one loop by id, or every loop in this conversation. |
| `loop__list({})` | Lists the conversation's active loops, soonest fire first. |

Each loop is a background Durable task (`taokeqin.loop.job`) sleeping until its next fire. At a fire it admits the prompt into the conversation as a plugin-authored follow-up input (`sender kind="plugin"`, name `Loop`), then arms the next sleep (fixed) or ends (`once`). The conversation's `taokeqin.loop.loops` document is the tools' source of truth; stopping removes the entry and signals the sleeping task to end.

Because the loop is a Durable sleep, it survives a session worker restart and resumes in the same conversation. It only runs while the session's worker is alive (Durable keeps the worker up while a sleep is armed), so it is not a system cron and stops when the session is archived or its work ends.

## `.claude/loop.md` / `.agents/loop.md` tasks

Both tools accept an optional `file` path, read relative to the conversation's working folder (or absolute), usually `.claude/loop.md`. The `/loop` prompt template with no prompt checks `.claude/loop.md` first, then `.agents/loop.md`; any other path works when passed as `file` explicitly. When present, the loop task reads the file at every fire through the conversation's execution environment (`runtime.env()`):

- the first fire, and any fire after the file changed (by SHA-256 digest), includes the file's full contents (cut at 32,000 characters with a warning);
- later fires while the file is unchanged include only a short reminder to continue the tasks from its earlier contents;
- if the file cannot be read at a fire, the delivered message says so and tells the agent not to reschedule the dynamic loop until it can be read.

The tools validate at schedule time that the file is readable (through `api.env`). Without `prompt`, the loop uses `Run the tasks in <file>`.

## `/loop` prompt template

The plugin does not register slash commands itself; Pi Roam offers prompt templates from the working machine's `.md` files. Copy `prompts/loop.md` as either:

```sh
# user-wide (all sessions on this machine)
mkdir -p ~/.config/pi/prompts
cp prompts/loop.md ~/.config/pi/prompts/loop.md

# or per project (wins over the user template of the same name)
mkdir -p .pi/prompts
cp prompts/loop.md .pi/prompts/loop.md
```

Project templates (`.pi/prompts/`) take precedence over user templates (`~/.config/pi/prompts/`) when both define the same name and both template switches are on.

Then typing `/loop 5m check the deploy` runs the prompt now and schedules it every 5 minutes; `/loop check the deploy` runs it now and lets the agent self-pace the next iteration with `loop__next`. `/loop` with no prompt reads `.claude/loop.md` (or `.agents/loop.md` if the former is absent) from the working folder and runs its tasks (dynamic pacing), and `/loop 5m` runs them every 5 minutes.

## Develop

Needs Pi Roam's own Node (>= 26.15.1) and `npm install --ignore-scripts`.

```sh
npm run format
npm run check
npm test
```

The tests start a real test server and session harness: tools `loop__start`, `loop__list`, `loop__stop`, `loop__next` (clamping and replacement), durable delivery into the transcript, repeated fixed-interval fires, stop-while-sleeping, and `.claude/loop.md` delivery (full, changed, unchanged).
