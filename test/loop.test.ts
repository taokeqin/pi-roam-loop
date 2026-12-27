// The loop plugin's worker facet: tools schedule fixed and one-shot loops in the conversation's loops document, the
// durable LoopJob delivers each fire into the conversation, and stopping signals the sleeping task to end.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall, type TaskId } from "@earendil-works/pi-roam/v1/worker";
import { LoopsDoc, StopLoop, stopKey } from "../contract.ts";
import { LoopJob, parseEvery } from "../tasks.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let server: TestServer;
let h: TestHarness;
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pi-loop-test-"));
	server = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, ctx);
	// This device's id: the session works in the test's temp folder, so its tools and loops have an environment.
	const machine = await server.host.root(async (rootCtx) => {
		const one = await rootCtx.get(OneThing, { kind: ThisDevice.name });
		return await until(one.thing, (thing) => thing !== "", rootCtx);
	}, ctx);
	// `OneThing` answers a ThingId; ThisDevice's thing implements the machine interface, so it is a MachineId.
	h = await testHarness(
		server,
		{
			plugins: [ROOT, builtInPlugin("environments")],
			location: { machine: machine as MachineId, folder: ids.folder(dir) },
		},
		ctx,
	);
});

afterEach(async () => {
	try {
		await h?.close(ctx);
	} finally {
		try {
			await server?.close(ctx);
		} finally {
			if (dir !== undefined) await rm(dir, { recursive: true, force: true });
		}
	}
});

it("parses every values and refuses less than a minute or more than 28 days", () => {
	assert.deepEqual(parseEvery("5m"), { ms: 300_000, label: "5m" });
	assert.deepEqual(parseEvery("2 H"), { ms: 7_200_000, label: "2h" });
	assert.throws(() => parseEvery("30s"), /at least 1 minute/);
	assert.throws(() => parseEvery("29d"), /at most 28 days/);
	assert.throws(() => parseEvery("soon"), /every must be/);
});

it("starts, lists and stops a fixed loop through the agent's tools", async () => {
	h.respond([
		fauxAssistantMessage([fauxToolCall("loop__start", { prompt: "check the deploy", every: "5m" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("Scheduled.")]),
		fauxAssistantMessage([fauxToolCall("loop__list", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Listed.")]),
	]);
	assert.equal((await h.ask("check the deploy every 5 minutes", ctx)).status, "done");
	const startResult = h.results()[0]!;
	assert.equal(startResult.tool, "loop__start");
	assert.equal(startResult.isError, false);
	const started = JSON.parse(startResult.text) as { id: string; every: string; everyMs: number; firstAt: number };
	assert.equal(started.every, "5m");
	assert.equal(started.everyMs, 300_000);

	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	const doc = await durable.snapshot(LoopsDoc, root.id, ctx);
	const entries = Object.values(doc!.loops);
	assert.equal(entries.length, 1);
	assert.deepEqual(
		[entries[0]!.id, entries[0]!.mode, entries[0]!.prompt, entries[0]!.everyMs, entries[0]!.runs],
		[started.id, "fixed", "check the deploy", 300_000, 0],
	);

	assert.equal((await h.ask("which loops are running?", ctx)).status, "done");
	const listResult = h.results().at(-1)!;
	assert.equal(listResult.tool, "loop__list");
	const listed = JSON.parse(listResult.text) as { loops: { id: string; prompt: string; every: string }[] };
	assert.deepEqual(
		listed.loops.map((loop) => [loop.id, loop.prompt, loop.every]),
		[[started.id, "check the deploy", "5m"]],
	);

	h.respond([
		fauxAssistantMessage([fauxToolCall("loop__stop", { id: started.id })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Stopped.")]),
	]);
	assert.equal((await h.ask("stop it", ctx)).status, "done");
	const stopResult = h.results().at(-1)!;
	assert.equal(stopResult.tool, "loop__stop");
	assert.deepEqual(JSON.parse(stopResult.text), { stopped: [started.id] });
	await durable.waitForTask(Number(started.id) as TaskId, ctx);
	assert.equal(Object.keys((await durable.snapshot(LoopsDoc, root.id, ctx))?.loops ?? {}).length, 0);
});

it("loop__next clamps its delay and replaces the previous dynamic wakeup", async () => {
	h.respond([
		fauxAssistantMessage(
			[fauxToolCall("loop__next", { prompt: "check the deploy", delay_seconds: 10, reason: "poll soon" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Next one set.")]),
	]);
	assert.equal((await h.ask("check again in 10s", ctx)).status, "done");
	const first = JSON.parse(h.results().at(-1)!.text) as { id: string; delaySeconds: number; clamped: boolean };
	assert.equal(first.delaySeconds, 60);
	assert.equal(first.clamped, true);

	h.respond([
		fauxAssistantMessage(
			[fauxToolCall("loop__next", { prompt: "check the deploy", delay_seconds: 120, reason: "wait longer" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Moved the wakeup.")]),
	]);
	assert.equal((await h.ask("check again in two minutes", ctx)).status, "done");
	const second = JSON.parse(h.results().at(-1)!.text) as {
		id: string;
		delaySeconds: number;
		clamped: boolean;
		replaced: string[];
	};
	assert.equal(second.delaySeconds, 120);
	assert.equal(second.clamped, false);
	assert.deepEqual(second.replaced, [first.id]);

	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	await durable.waitForTask(Number(first.id) as TaskId, ctx);
	const entries = Object.values((await durable.snapshot(LoopsDoc, root.id, ctx))!.loops);
	assert.deepEqual(
		entries.map((entry) => [entry.id, entry.mode, entry.reason]),
		[[second.id, "once", "wait longer"]],
	);
});

it("a once loop delivers its prompt as a task-attributed input and ends", async () => {
	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	const now = Date.now();
	const input = { mode: "once" as const, prompt: "say hi to loop", firstAt: now + 150 };
	const taskId = await durable.commit(async (tx) => {
		const id = await tx.createTask(LoopJob, input, {
			ownership: { kind: "conversation" },
			conversationId: root.id,
			background: true,
		});
		const doc = await tx.doc(LoopsDoc, root.id);
		doc.loops[String(id)] = {
			id: String(id),
			mode: "once",
			prompt: input.prompt,
			createdAt: now,
			fireAt: input.firstAt,
			runs: 0,
			cycle: 1,
		};
		return id;
	}, ctx);
	h.respond([fauxAssistantMessage([fauxText("Hi done.")])]);
	await durable.waitForTask(taskId, ctx);
	await root.waitForIdle(ctx);
	const page = await root.entries({}, 50, undefined, ctx);
	const delivered = page.items.find((entry) => entry.byTaskId === taskId);
	assert.ok(delivered, "the loop input is attributed to its task");
	const message = JSON.stringify(delivered.model ?? []);
	assert.match(message, /say hi to loop/);
	assert.match(message, /Loop wakeup/);
	assert.equal(Object.keys((await durable.snapshot(LoopsDoc, root.id, ctx))?.loops ?? {}).length, 0);
});

it("a fixed loop repeats and can be stopped while it sleeps", async () => {
	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	const now = Date.now();
	const everyMs = 500;
	const input = { mode: "fixed" as const, prompt: "tick", everyMs, firstAt: now + 100, expiresAt: now + 60_000 };
	const taskId = await durable.commit(async (tx) => {
		const id = await tx.createTask(LoopJob, input, {
			ownership: { kind: "conversation" },
			conversationId: root.id,
			background: true,
		});
		const doc = await tx.doc(LoopsDoc, root.id);
		doc.loops[String(id)] = {
			id: String(id),
			mode: "fixed",
			prompt: input.prompt,
			everyMs,
			createdAt: now,
			fireAt: input.firstAt,
			runs: 0,
			cycle: 1,
			expiresAt: input.expiresAt,
		};
		return id;
	}, ctx);
	h.respond([
		fauxAssistantMessage([fauxText("First tick done.")]),
		fauxAssistantMessage([fauxText("Second tick done.")]),
	]);
	const fired = await waitFor(
		async () => {
			const entry = (await durable.snapshot(LoopsDoc, root.id, ctx))?.loops[String(taskId)];
			return entry;
		},
		(entry) => entry !== undefined && entry.runs >= 1,
	);
	// One fire delivered, and the next sleep is armed in the future at the cadence.
	assert.ok(fired);
	assert.ok((fired as { fireAt: number }).fireAt >= now + everyMs);
	const entry = fired as { id: string; cycle: number };
	await durable.commit(async (tx) => {
		await tx.signal(taskId, StopLoop, stopKey(entry.id, entry.cycle), {});
		const doc = await tx.doc(LoopsDoc, root.id);
		delete doc.loops[entry.id];
	}, ctx);
	await durable.waitForTask(taskId, ctx);
	assert.equal(Object.keys((await durable.snapshot(LoopsDoc, root.id, ctx))!.loops).length, 0);
	await root.waitForIdle(ctx);
});

it("loop__start accepts a loop file in the working folder", async () => {
	await mkdir(join(dir, ".claude"), { recursive: true });
	await writeFile(join(dir, ".claude", "loop.md"), "# Tasks\n- check the build\n");
	h.respond([
		fauxAssistantMessage([fauxToolCall("loop__start", { file: ".claude/loop.md", every: "5m" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("Scheduled from loop.md.")]),
	]);
	assert.equal((await h.ask("/loop 5m", ctx)).status, "done");
	const result = h.results().at(-1)!;
	assert.equal(result.isError, false);
	const started = JSON.parse(result.text) as { id: string; prompt: string; file: string; every: string };
	assert.equal(started.file, ".claude/loop.md");
	assert.equal(started.prompt, "Run the tasks in .claude/loop.md");
	assert.equal(started.every, "5m");
	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	const entry = (await durable.snapshot(LoopsDoc, root.id, ctx))!.loops[started.id];
	assert.equal(entry?.file, ".claude/loop.md");
});

it("refuses a missing loop file from the tool", async () => {
	h.respond([
		fauxAssistantMessage([fauxToolCall("loop__start", { file: ".claude/missing.md", every: "1m" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("The file is missing.")]),
	]);
	assert.equal((await h.ask("/loop", ctx)).status, "done");
	const result = h.results().at(-1)!;
	assert.equal(result.isError, true);
	assert.match(result.text, /cannot read \.claude\/missing\.md/);
});

it("a file loop delivers the full file, full changed file, then an unchanged reminder", async () => {
	await mkdir(join(dir, ".claude"), { recursive: true });
	const file = join(dir, ".claude", "loop.md");
	await writeFile(file, "# Tasks\n- check build\n");
	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	const now = Date.now();
	const everyMs = 600;
	const input = {
		mode: "fixed" as const,
		prompt: "Run the tasks in .claude/loop.md",
		file: ".claude/loop.md",
		everyMs,
		firstAt: now + 100,
		expiresAt: now + 60_000,
	};
	const taskId = await durable.commit(async (tx) => {
		const id = await tx.createTask(LoopJob, input, {
			ownership: { kind: "conversation" },
			conversationId: root.id,
			background: true,
		});
		const doc = await tx.doc(LoopsDoc, root.id);
		doc.loops[String(id)] = {
			id: String(id),
			mode: "fixed",
			prompt: input.prompt,
			file: input.file,
			everyMs,
			createdAt: now,
			fireAt: input.firstAt,
			runs: 0,
			cycle: 1,
			expiresAt: input.expiresAt,
		};
		return id;
	}, ctx);
	h.respond([
		fauxAssistantMessage([fauxText("Tick 1.")]),
		fauxAssistantMessage([fauxText("Tick 2.")]),
		fauxAssistantMessage([fauxText("Tick 3.")]),
	]);
	const delivered = async () =>
		(await root.entries({ order: "ascending" }, 100, undefined, ctx)).items.filter(
			(entry) => entry.byTaskId === taskId && entry.kind === "pi.harness.input",
		);
	await waitFor(
		async () => (await durable.snapshot(LoopsDoc, root.id, ctx))?.loops[String(taskId)]?.runs ?? 0,
		(runs) => runs >= 1,
	);
	const first = JSON.stringify((await delivered())[0]!.model ?? []);
	assert.match(first, /\[loop file \.claude\/loop\.md\]/);
	assert.match(first, /- check build/);
	await writeFile(file, "# Tasks\n- check tests\n");
	await waitFor(
		async () => (await durable.snapshot(LoopsDoc, root.id, ctx))?.loops[String(taskId)]?.runs ?? 0,
		(runs) => runs >= 2,
	);
	const second = JSON.stringify((await delivered())[1]!.model ?? []);
	assert.match(second, /\[loop file \.claude\/loop\.md\]/);
	assert.match(second, /- check tests/);
	assert.doesNotMatch(second, /- check build/);
	await waitFor(
		async () => (await durable.snapshot(LoopsDoc, root.id, ctx))?.loops[String(taskId)]?.runs ?? 0,
		(runs) => runs >= 3,
	);
	const third = JSON.stringify((await delivered())[2]!.model ?? []);
	assert.match(third, /unchanged since its last tick/);
	assert.doesNotMatch(third, /- check tests/);
	const entry = (await durable.snapshot(LoopsDoc, root.id, ctx))!.loops[String(taskId)]!;
	await durable.commit(async (tx) => {
		await tx.signal(taskId, StopLoop, stopKey(entry.id, entry.cycle), {});
		const doc = await tx.doc(LoopsDoc, root.id);
		delete doc.loops[entry.id];
	}, ctx);
	await durable.waitForTask(taskId, ctx);
	await root.waitForIdle(ctx);
});

it("refuses a fixed interval under one minute from the tool", async () => {
	h.respond([
		fauxAssistantMessage([fauxToolCall("loop__start", { prompt: "too fast", every: "30s" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("Could not schedule.")]),
	]);
	assert.equal((await h.ask("loop every 30s", ctx)).status, "done");
	const result = h.results().at(-1)!;
	assert.equal(result.tool, "loop__start");
	assert.equal(result.isError, true);
	assert.match(result.text, /at least 1 minute/);
	const durable = (await h.harness(ctx)).durable;
	const root = await durable.root(ctx);
	assert.equal(Object.keys((await durable.snapshot(LoopsDoc, root.id, ctx))?.loops ?? {}).length, 0);
});

/** Poll `probe` until `done` holds: task state changes are not watchables. */
async function waitFor<T>(probe: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
	for (;;) {
		const value = await probe();
		if (done(value)) return value;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
}
