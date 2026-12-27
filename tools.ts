// The loop tools, offered directly to the model (`direct: true`) and kept to the session's main conversation
// (`scope: "main"`):
//
// - loop__start: a fixed-interval repeating prompt, optionally reading a loop tasks file (`.claude/loop.md`).
// - loop__next: a dynamic /loop step: schedule one wakeup 60–3600 seconds from now; one pending wakeup per
//   conversation, a new one replaces the previous one.
// - loop__stop: stop one loop by id, or every loop in this conversation.
// - loop__list: list this conversation's active loops.
//
// A loop's source of truth for tools is the conversation's LoopsDoc; each loop is a durable LoopJob task that sleeps
// until its fire and admits the prompt into this conversation as a follow-up input.

import { type Context, described, int, invalid, obj, opt, str } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, TaskId, Tx } from "@earendil-works/pi-roam/v1/worker";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { type LoopEntry, type LoopInput, LoopsDoc, StopLoop, stopKey } from "./contract.ts";
import { readLoopFile } from "./file.ts";
import { everyLabel, FIXED_LOOP_LIFETIME_MS, LoopJob, parseEvery } from "./tasks.ts";

/** Delay bounds of a dynamic wakeup (Claude Code's ScheduleWakeup clamp). */
const MIN_DELAY_SECONDS = 60;
const MAX_DELAY_SECONDS = 3_600;

const Prompt = described(
	str({ min: 1, max: 20_000 }),
	"The prompt sent back to you when the loop fires: the user's request, verbatim if possible. Optional when `file` " +
		'is given (then it defaults to "Run the tasks in <file>")',
);

const File = described(
	str({ min: 1, max: 500 }),
	'Path of a loop tasks file in your working folder (relative or absolute), e.g. ".claude/loop.md". It is read at ' +
		"every fire: full contents the first time and whenever the file changed, a short reminder while it is unchanged",
);

const Every = described(
	str({ min: 2, max: 20, pattern: "^(\\d+)\\s*([smhdSMHD])$" }),
	'How often fixed loop fires: a whole number and s, m, h or d, e.g. "5m", "1h" or "1d" (1 minute to 28 days)',
);

/** `loop__start`: schedule a repeating prompt (optionally from a tasks file) in this conversation. */
export function startTool() {
	return defineTool({
		name: "loop__start",
		direct: true as const,
		scope: "main" as const,
		description:
			"FIXED-INTERVAL loop (fixed pace, not self-paced): starts a repeating loop in this session where `prompt` " +
			"(and, with `file`, that tasks file's contents) is sent to you every `every` interval. Use for requests like " +
			'"check the deploy every 5 minutes". For a loop whose next wake time the agent chooses dynamically, use ' +
			'loop__next instead. For a loop over tasks written in a file, pass `file: ".claude/loop.md"` (prompt may be ' +
			"left out). The first fire is after `every`; run the task yourself now in this turn if it should happen " +
			"immediately. Fixed loops expire after 7 days. Answers `{ id, prompt, file, every, everyMs, firstAt, expiresAt }`; " +
			"cancel with loop__stop.",
		parameters: obj({ prompt: opt(Prompt), every: Every, file: opt(File) }),
		execute: async ({ prompt, every: everyText, file }, api, context) => {
			const target = await loopTarget(prompt, file, api.env, context);
			const every = parseEvery(everyText);
			const now = api.now();
			const firstAt = now + every.ms;
			const expiresAt = now + FIXED_LOOP_LIFETIME_MS;
			const input: LoopInput = {
				mode: "fixed",
				prompt: target.prompt,
				...(target.file === undefined ? {} : { file: target.file }),
				everyMs: every.ms,
				firstAt,
				expiresAt,
			};
			const made = await api.commit(async (tx) => {
				const taskId = await tx.createTask(LoopJob, input, {
					ownership: { kind: "conversation" },
					conversationId: api.conversationId,
					background: true,
				});
				const id = String(taskId);
				const doc = await tx.doc(LoopsDoc, api.conversationId);
				const entry: LoopEntry = {
					id,
					mode: "fixed",
					prompt: target.prompt,
					...(target.file === undefined ? {} : { file: target.file }),
					everyMs: every.ms,
					createdAt: now,
					fireAt: firstAt,
					runs: 0,
					cycle: 1,
					expiresAt,
				};
				doc.loops[id] = entry;
				return {
					id,
					prompt: target.prompt,
					...(target.file === undefined ? {} : { file: target.file }),
					every: every.label,
					everyMs: every.ms,
					firstAt,
					expiresAt,
				};
			}, context);
			return output(made);
		},
	});
}

/** `loop__next`: schedule one dynamic wakeup (self-paced loops). */
export function nextTool() {
	return defineTool({
		name: "loop__next",
		direct: true as const,
		scope: "main" as const,
		description:
			"DYNAMIC / SELF-PACED wakeup: schedule the next wakeup of a loop where the agent chooses when it runs next " +
			"(a /loop without a fixed interval). When it fires, `prompt` and, with `file`, that tasks file's contents " +
			"(full on the first fire or after an edit, otherwise a short reminder) are sent to you. Do the tick's work, " +
			"then call loop__next again with the delay you choose if the loop should continue. " +
			`\`delay_seconds\` is clamped to ${MIN_DELAY_SECONDS}–${MAX_DELAY_SECONDS} seconds. Leaves at most one pending ` +
			"wakeup per conversation: a new loop__next replaces the previous one. Answers `{ id, prompt, file, delaySeconds, " +
			"firesAt, clamped, replaced }`.",
		parameters: obj({
			prompt: opt(Prompt),
			file: opt(File),
			delay_seconds: described(
				int({ min: 1, max: 86_400 }),
				"Seconds from now to wake up; clamped to 60–3600 by the runtime",
			),
			reason: opt(described(str({ min: 1, max: 200 }), "One short sentence explaining the chosen delay")),
		}),
		execute: async ({ prompt, file, delay_seconds, reason }, api, context) => {
			const target = await loopTarget(prompt, file, api.env, context);
			const requested = Math.round(delay_seconds);
			const delaySeconds = Math.min(MAX_DELAY_SECONDS, Math.max(MIN_DELAY_SECONDS, requested));
			const clamped = delaySeconds !== requested;
			const now = api.now();
			const fireAt = now + delaySeconds * 1000;
			const input: LoopInput = {
				mode: "once",
				prompt: target.prompt,
				...(target.file === undefined ? {} : { file: target.file }),
				firstAt: fireAt,
				...(reason === undefined ? {} : { reason }),
			};
			const made = await api.commit(async (tx) => {
				// Read the document and signal the previous dynamic wakeup before this commit's table writes.
				const doc = await tx.doc(LoopsDoc, api.conversationId);
				const previous = Object.keys(doc.loops).filter((key) => doc.loops[key]?.mode === "once");
				for (const key of previous) await stopLoop(tx, key, doc.loops[key]!);
				const taskId = await tx.createTask(LoopJob, input, {
					ownership: { kind: "conversation" },
					conversationId: api.conversationId,
					background: true,
				});
				for (const key of previous) delete doc.loops[key];
				const id = String(taskId);
				doc.loops[id] = {
					id,
					mode: "once",
					prompt: target.prompt,
					...(target.file === undefined ? {} : { file: target.file }),
					createdAt: now,
					fireAt,
					runs: 0,
					cycle: 1,
					...(reason === undefined ? {} : { reason }),
				};
				return {
					id,
					prompt: target.prompt,
					...(target.file === undefined ? {} : { file: target.file }),
					delaySeconds,
					firesAt: fireAt,
					clamped,
					replaced: previous,
				};
			}, context);
			return output(made);
		},
	});
}

/** `loop__stop`: stop one loop or all loops in this conversation. */
export function stopTool() {
	return defineTool({
		name: "loop__stop",
		direct: true as const,
		scope: "main" as const,
		description:
			"Stop an active loop in this session so it fires no more. Give `id` from loop__list or loop__start; leave it " +
			"out to stop every loop in this conversation. Answers `{ stopped: [ids] }`.",
		parameters: obj({
			id: opt(described(str({ min: 1, max: 40 }), "The loop's id; left out: every loop in this conversation")),
		}),
		execute: async ({ id }, api, context) => {
			const made = await api.commit(async (tx) => {
				const doc = await tx.doc(LoopsDoc, api.conversationId);
				const ids = id !== undefined ? (doc.loops[id] === undefined ? [] : [id]) : Object.keys(doc.loops);
				// Signals read the task: deliver them before deleting document entries (table writes).
				for (const key of ids) await stopLoop(tx, key, doc.loops[key]!);
				for (const key of ids) delete doc.loops[key];
				return { stopped: ids };
			}, context);
			return output(made);
		},
	});
}

/** `loop__list`: read this conversation's active loops. */
export function listTool() {
	return defineTool({
		name: "loop__list",
		direct: true as const,
		scope: "main" as const,
		replay: "safe" as const,
		description:
			"List this session's active loops: fixed-interval loops and a pending dynamic wakeup. Answers `{ loops: [{ id, " +
			"mode, prompt, file, every, everyMs, fireAt, createdAt, runs, expiresAt, reason }] }`, soonest fire first.",
		parameters: obj({}),
		execute: async (_args, api, context) => {
			const doc = await api.snapshot(LoopsDoc, api.conversationId, context);
			const entries = Object.values(doc?.loops ?? {}).sort((a, b) => a.fireAt - b.fireAt);
			return output({
				loops: entries.map((entry) => ({
					id: entry.id,
					mode: entry.mode,
					prompt: entry.prompt,
					...(entry.file === undefined ? {} : { file: entry.file }),
					...(entry.everyMs === undefined ? {} : { every: everyLabel(entry.everyMs), everyMs: entry.everyMs }),
					fireAt: entry.fireAt,
					createdAt: entry.createdAt,
					runs: entry.runs,
					...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
					...(entry.reason === undefined ? {} : { reason: entry.reason }),
				})),
			});
		},
	});
}

/** Resolve a loop's prompt and optional tasks file; a file is read now to refuse a missing or unreadable one early. */
async function loopTarget(
	prompt: string | undefined,
	file: string | undefined,
	env: ExecutionEnv | undefined,
	context: Context,
): Promise<{ readonly prompt: string; readonly file?: string }> {
	if (prompt === undefined && file === undefined) throw invalid("args", "loop: give a prompt, a file, or both");
	if (file !== undefined) {
		const read = await readLoopFile(env, file, context);
		if (!read.ok) throw invalid("args", `loop: cannot read ${file}: ${read.why}`);
	}
	return {
		prompt: prompt ?? `Run the tasks in ${file}`,
		...(file === undefined ? {} : { file }),
	};
}

/** Deliver StopLoop to loop `id`'s current sleep (see `stopKey`). Before table writes: `tx.signal` reads the task. */
async function stopLoop(tx: Tx, id: string, entry: LoopEntry): Promise<void> {
	const taskId = Number(id);
	if (!Number.isSafeInteger(taskId)) return;
	await tx.signal(taskId as TaskId, StopLoop, stopKey(id, entry.cycle), {});
}

/** A direct tool's text answer: compact JSON for the model. */
function output(value: unknown): { output: { type: "text"; text: string }[] } {
	return { output: [{ type: "text", text: JSON.stringify(value) }] };
}
