// The loop plugin's shared names and types: the loop jobs' Durable document, their stop signal and the job input.
// Data only: the worker facet, its tools and tests import them.

import { obj } from "@earendil-works/pi-roam/v1";
import { defineDoc, defineSignal } from "@earendil-works/pi-roam/v1/worker";
import { loopPlugin } from "./plugin.ts";

/** A loop's kind: `fixed` repeats every `everyMs`; `once` fires one wakeup (a dynamic /loop step). */
export type LoopMode = "fixed" | "once";

/** One live loop, as the conversation's loops document keeps it. */
export type LoopEntry = {
	/** The loop's id: the string of its Durable task id. */
	readonly id: string;
	readonly mode: LoopMode;
	/** The prompt sent to the agent at each fire. */
	readonly prompt: string;
	/** A tasks file in the conversation's working folder (for example `.claude/loop.md`), read at every fire. */
	readonly file?: string;
	/** The interval in milliseconds: fixed loops only. */
	readonly everyMs?: number;
	/** Epoch milliseconds the loop was started. */
	readonly createdAt: number;
	/** Epoch milliseconds of the next fire. */
	readonly fireAt: number;
	/** How many fires have been delivered. */
	readonly runs: number;
	/** The current sleep's cycle: the stop signal key is built from it. */
	readonly cycle: number;
	/** Epoch milliseconds after which a fixed loop ends by itself. */
	readonly expiresAt?: number;
	/** One short sentence on why a dynamic wakeup got its delay. */
	readonly reason?: string;
};

/** A conversation's live loops, by loop id. */
export type LoopsValue = { loops: { [id: string]: LoopEntry } };

/** The default loop-tasks file, relative to the conversation's working folder. */
export const DEFAULT_LOOP_FILE = ".claude/loop.md";

/** Each conversation's live loops (`taokeqin.loop.loops`, conversation-scoped, latest only). */
export const LoopsDoc = defineDoc<LoopsValue>({
	kind: loopPlugin.id("loops"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ loops: {} }),
	checkpointWhen: () => true,
});

/** Digests of the last delivered contents of loop tasks files, by file path. */
export type LoopFilesValue = { digests: { [path: string]: string } };

/** The last delivered digest of each loop tasks file in a conversation (`taokeqin.loop.loop-files`). */
export const LoopFilesDoc = defineDoc<LoopFilesValue>({
	kind: loopPlugin.id("loop-files"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ digests: {} }),
	checkpointWhen: () => true,
});

/** Wakes a sleeping loop job early so it ends without firing: the stop signal. */
export const StopLoop = defineSignal({
	name: loopPlugin.id("stop"),
	version: 1,
	schema: obj({}),
});

/** The signal key of loop `id`'s sleep at `cycle`: one fresh key per sleep. */
export function stopKey(id: string, cycle: number): string {
	return `${id}:${cycle}`;
}

/** What a loop job task is created with. */
export type LoopInput = {
	readonly mode: LoopMode;
	readonly prompt: string;
	readonly file?: string;
	readonly everyMs?: number;
	/** Epoch milliseconds of the first fire. */
	readonly firstAt: number;
	/** Epoch milliseconds after which a fixed loop ends by itself. */
	readonly expiresAt?: number;
	readonly reason?: string;
};

/** A loop job's phases: `arm` sleeps until the first fire; `fire` delivers and arms the next sleep or ends. */
export type LoopState =
	| { readonly phase: "arm"; readonly fireAt: number; readonly cycle: number }
	| { readonly phase: "fire"; readonly fireAt: number; readonly cycle: number };
