---
description: Repeat a prompt on a fixed interval, or run the tasks in .claude/loop.md
argument-hint: "[interval] <prompt>"
---
Run this request as a loop: `$ARGUMENTS`

Parse the text above as `[interval] <prompt>`:
- If the first whitespace-delimited token is a duration like `5m`, `2h`, `1h`, `1d` (a number and s/m/h/d), it is the interval and the rest is the prompt.
- Otherwise, if the text ends with `every <N><unit>` or `every <N> <unit>` (for example `every 20m`, `every 5 minutes`, `every 2 hours`), that is the interval and the earlier text is the prompt. Do not treat `every PR` or other non-time phrases as an interval.
- Otherwise there is no interval and the whole text is the prompt.

If the prompt is empty (no prompt given, or only an interval), look for a loop-tasks file in your working folder, in this order: `.claude/loop.md`, then `.agents/loop.md`. Use the first that exists (check with the `read` tool). If neither exists, show the usage `/loop [interval] <prompt>` and stop. Call the path you found `<loop-file>` below.
- With an interval: call `loop__start({ file: "<loop-file>", every })` (omit `prompt`; it defaults to `Run the tasks in <loop-file>`). Then carry out the tasks in the file now in this turn. Tell the user the loop id and that the plugin reads `<loop-file>` at every fire (full contents first and after edits, a short reminder while unchanged), and that `loop__stop({ id })` cancels it. Fixed loops expire after 7 days; if the interval is 60 minutes or more, mention that the loop only runs while this session's worker stays alive.
- Without an interval: carry out the tasks in `<loop-file>` now in this turn. If another iteration is worth running, call `loop__next({ file: "<loop-file>", delay_seconds, reason })` with a delay of 60–3600 seconds chosen from what you observed (prefer a long fallback of 1200–1800 seconds for work the harness tracks itself; pick a delay matched to faster external changes). Tell the user the loop is self-paced, that `loop__stop` cancels it, and that the plugin re-reads `<loop-file>` at every fire. Do not reschedule if the loop is finished or cannot make progress.

Otherwise (a prompt was given):
- With an interval:
  1. Call `loop__start({ prompt, every })` with the prompt and the interval in compact form (`5m`, `2h`, `1d`). Fixed loops fire every interval and expire after 7 days.
  2. Carry out the prompt now in this turn.
  3. Tell the user the loop id and that `loop__stop({ id })` cancels it. If the interval is 60 minutes or more, or the request says daily/every morning/every day, mention that the loop only runs while this session's worker stays alive, and suggest a shorter interval for a session loop.
- Without an interval (self-paced):
  1. Carry out the prompt now in this turn.
  2. If another iteration is worth running, call `loop__next({ prompt, delay_seconds, reason })` with the full original prompt and a delay of 60–3600 seconds chosen from what you observed. Do not reschedule if the loop is finished or cannot make progress.
  3. Tell the user that the loop is self-paced and that `loop__stop` cancels it.

Whenever a message from the Loop plugin arrives (a loop tick or wakeup), do the tick's work; for a dynamic loop, call `loop__next` again with the same prompt and `file` (if any) only if the loop should continue, and otherwise leave it or call `loop__stop`. Stop loops when the user asks or when the work is done. `loop__list` shows this conversation's active loops.
