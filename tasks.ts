// The loop job: one durable task per loop in a conversation's worker.
//
// A fixed loop arms a sleep until its next fire; each fire admits the loop prompt into its conversation as a
// follow-up input (authored by this plugin), updates the loops document, and arms the next sleep. A `once` loop (a
// dynamic /loop wakeup) does the same once and ends. Stopping removes the loop from the document and wakes its sleep
// with StopLoop; a fire that finds no entry (or a stop signal) ends without delivering anything. The task is
// `background`: ordinary conversation aborts (a Stop) do not kill it, as a cron job outlives an Esc in Claude Code.

import { type Context, invalid } from "@earendil-works/pi-roam/v1";
import { inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { defineTask, type TaskRuntime, type TaskState } from "@earendil-works/pi-roam/v1/worker";
import {
	type LoopEntry,
	LoopFilesDoc,
	type LoopInput,
	type LoopState,
	LoopsDoc,
	StopLoop,
	stopKey,
} from "./contract.ts";
import { LOOP_FILE_MAX_CHARS, type LoopFileRead, readLoopFile, truncateLoopFile } from "./file.ts";
import { loopPlugin } from "./plugin.ts";

/** Who the model sees the delivered loop prompt comes from. */
export const LOOP_AUTHOR = { kind: "plugin", plugin: loopPlugin.name, name: "Loop" } as const;

/** How long a fixed loop runs before it expires by itself (seven days). */
export const FIXED_LOOP_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** A human interval label (`5m`, `1h`, `1d`). */
export function everyLabel(ms: number): string {
	if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
	if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
	if (ms % 60_000 === 0) return `${ms / 60_000}m`;
	return `${Math.round(ms / 1000)}s`;
}

/** The input the model reads when loop `entry` fires: the prompt, its loop file (if any), then how it carries on. */
function loopMessage(entry: LoopEntry, fileRead: LoopFileRead | undefined, showFull: boolean): string {
	const id = entry.id;
	let file = "";
	if (entry.file !== undefined) {
		if (fileRead === undefined || !fileRead.ok) {
			file =
				`\n\n[loop file ${entry.file} could not be read: ${fileRead?.why ?? "no working folder"}. ` +
				"Tell the user if the file is missing; do not reschedule a dynamic loop until it can be read.]";
		} else if (showFull) {
			const { text, truncated } = truncateLoopFile(fileRead.text);
			file =
				`\n\n[loop file ${entry.file}${truncated ? " — truncated" : ""}]\n${text}\n[/loop file]` +
				(truncated ? `\n> WARNING: ${entry.file} was truncated to ${LOOP_FILE_MAX_CHARS} characters.` : "");
		} else {
			file = `\n\n[loop file ${entry.file} is unchanged since its last tick; continue its earlier tasks.]`;
		}
	}
	const fileNext = entry.file === undefined ? "" : `, file: ${JSON.stringify(entry.file)}`;
	const footer =
		entry.mode === "once"
			? `[Loop wakeup ${id}: if this loop should continue, call loop__next({ prompt: ${JSON.stringify(entry.prompt)}${fileNext}, ` +
				'delay_seconds: <60-3600>, reason: "..." }); if it is finished, call loop__stop or don\'t reschedule.]'
			: `[Loop ${id} fires every ${everyLabel(entry.everyMs ?? 0)}${entry.file === undefined ? "" : `, reading ${entry.file} each tick`}; ` +
				`stop it with loop__stop({ id: "${id}" }).]`;
	return `${entry.prompt}${file}\n\n${footer}`;
}

/** The Durable task definition of a loop job. */
export const LoopJob = defineTask<LoopInput, LoopState, null>({
	name: loopPlugin.id("job"),
	version: 1,
	initial: (input) => ({ phase: "arm", fireAt: input.firstAt, cycle: 1 }),
	phases: {
		// Sleep until the first fire; StopLoop wakes it early (the fire phase then ends without delivering).
		arm: (task, runtime, context) =>
			runtime.commit(
				() => ({
					status: "sleeping",
					until: task.state.checkpoint.fireAt,
					signals: [StopLoop.key(stopKey(String(runtime.taskId), task.state.checkpoint.cycle))],
					checkpoint: { phase: "fire", fireAt: task.state.checkpoint.fireAt, cycle: task.state.checkpoint.cycle },
				}),
				context,
			),
		fire: async (task, runtime, context) => {
			const id = String(runtime.taskId);
			const { cycle } = task.state.checkpoint;
			// A value here means StopLoop woke this sleep; "expired" (or undefined) means its deadline came.
			const stopState = await runtime.readSignal(StopLoop, stopKey(id, cycle), context);
			const stopped = stopState?.kind === "value";
			const conversation = await runtime.conversation(runtime.conversationId, context);
			if (conversation === undefined) return end(runtime, context, { status: "completed", result: null });
			// A file-backed loop reads its tasks file before the commit, so a full text or short reminder can be placed
			// in the admitted input; the digest is stored with the delivery.
			const file = task.input.file;
			let fileRead: LoopFileRead | undefined;
			let showFull = false;
			if (file !== undefined) {
				fileRead = await readLoopFile(await runtime.env(context), file, context);
				if (fileRead.ok) {
					const seen = await runtime.snapshot(LoopFilesDoc, runtime.conversationId, context);
					showFull = seen?.digests[file] !== fileRead.digest;
				}
			}
			return runtime.commit(async (tx) => {
				const doc = await tx.doc(LoopsDoc, runtime.conversationId);
				const entry = doc.loops[id];
				if (stopped || entry === undefined) {
					if (entry !== undefined) delete doc.loops[id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				const now = runtime.now();
				if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
					delete doc.loops[id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				const filesDoc =
					entry.file !== undefined && fileRead?.ok === true
						? await tx.doc(LoopFilesDoc, runtime.conversationId)
						: undefined;
				// The input is admitted before this commit's own document writes (Durable's rule); the request id
				// includes the run number, so a replay of this fire admits one input.
				await conversation.admit(tx, {
					...inputDraft(LOOP_AUTHOR, loopMessage(entry, fileRead, showFull), []),
					whenBusy: "followUp",
					onAbort: "withdraw",
					requestId: `loop:${id}:${entry.runs + 1}`,
				});
				if (filesDoc !== undefined && entry.file !== undefined && fileRead?.ok === true)
					filesDoc.digests[entry.file] = fileRead.digest;
				if (entry.mode === "once") {
					delete doc.loops[id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				const everyMs = entry.everyMs;
				if (everyMs === undefined) {
					delete doc.loops[id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				// Keep the cadence across a slow run, but never schedule a fire already in the past.
				let nextAt = entry.fireAt + everyMs;
				if (nextAt <= now) nextAt = now + everyMs;
				if (entry.expiresAt !== undefined && nextAt >= entry.expiresAt) {
					delete doc.loops[id];
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}
				const nextCycle = cycle + 1;
				doc.loops[id] = {
					...entry,
					fireAt: nextAt,
					runs: entry.runs + 1,
					cycle: nextCycle,
				};
				return {
					status: "sleeping",
					until: nextAt,
					signals: [StopLoop.key(stopKey(id, nextCycle))],
					checkpoint: { phase: "fire", fireAt: nextAt, cycle: nextCycle },
				};
			}, context);
		},
	},
	abort: async (_task, runtime, context) =>
		runtime.commit(async (tx) => {
			const doc = await tx.doc(LoopsDoc, runtime.conversationId);
			delete doc.loops[String(runtime.taskId)];
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context),
});

/** End a loop job task with a terminal outcome (completed or aborted). */
async function end(
	runtime: TaskRuntime<LoopInput, LoopState, null, object>,
	context: Context,
	outcome: NonNullable<Extract<TaskState<LoopState, null>, { status: "terminal" }>["outcome"]>,
): Promise<void> {
	await runtime.commit(() => ({ status: "terminal", outcome }), context);
}

/** Parse a tool `every` value (`5m`, `2h`, `1d`, `90s`): integer + s/m/h/d, 1 minute to 28 days. */
export function parseEvery(text: string): { readonly ms: number; readonly label: string } {
	const match = /^(\d+)\s*([smhd])$/i.exec(text.trim());
	if (match === null) throw invalid("args", 'loop: every must be a number and s, m, h or d, e.g. "5m", "1h" or "1d"');
	const count = Number(match[1]);
	const unit = match[2]!.toLowerCase();
	const factor = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
	const ms = count * factor;
	if (!Number.isFinite(ms) || ms < 60_000) throw invalid("args", "loop: the interval must be at least 1 minute");
	if (ms > 28 * 86_400_000) throw invalid("args", "loop: the interval must be at most 28 days");
	return { ms, label: `${count}${unit}` };
}
