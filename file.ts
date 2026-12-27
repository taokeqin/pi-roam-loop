// Reading a loop-tasks file (by default `.claude/loop.md`) from the conversation's working folder, through the
// conversation's execution environment (`api.env` in a tool, `runtime.env()` in a looping task). The file is read at
// every fire; a SHA-256 digest tells whether its contents changed since the last delivery.

import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

/** The most characters of a loop file delivered in one message; longer files are cut with a warning. */
export const LOOP_FILE_MAX_CHARS = 32_000;

/** The result of reading a loop tasks file: its text and digest, or why it could not be read. */
export type LoopFileRead =
	| { readonly ok: true; readonly path: string; readonly text: string; readonly digest: string }
	| { readonly ok: false; readonly path?: string; readonly why: string };

/** A content digest used to decide whether a changed loop file must be delivered in full again. */
export function digestLoopFile(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Read `file` relative to `env.cwd` (or absolute), through the conversation's execution environment. */
export async function readLoopFile(
	env: ExecutionEnv | undefined,
	file: string,
	context: Context,
): Promise<LoopFileRead> {
	if (env === undefined) return { ok: false, why: "this conversation works nowhere on a machine" };
	let path = file;
	if (!isAbsolute(file)) {
		const joined = await env.joinPath([env.cwd, file], context);
		if (!joined.ok) return { ok: false, why: `cannot resolve ${file}: ${joined.error.message}` };
		path = joined.value;
	}
	const read = await env.readTextFile(path, context);
	if (!read.ok) {
		const why = read.error.code === "not_found" ? "file not found" : read.error.message;
		return { ok: false, path, why };
	}
	return { ok: true, path, text: read.value, digest: digestLoopFile(read.value) };
}

/** Cut a loop file to `LOOP_FILE_MAX_CHARS` and say whether it was cut. */
export function truncateLoopFile(text: string): { readonly text: string; readonly truncated: boolean } {
	if (text.length <= LOOP_FILE_MAX_CHARS) return { text, truncated: false };
	return { text: text.slice(0, LOOP_FILE_MAX_CHARS), truncated: true };
}

/** Whether a filesystem path is absolute on POSIX or Windows. */
function isAbsolute(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}
