import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach } from "node:test";

import extension, { setDelegationDepsFactoryForTests } from "../extensions/keep-head-compaction.ts";

type CompactHandler = (
	event: unknown,
	ctx: unknown,
) => Promise<
		| { compaction?: { summary: string; firstKeptEntryId: string; details?: unknown; usage?: unknown } }
		| undefined
	>;

/** Capture the registered handler from a stubbed extension host. */
interface RegisteredCommand {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
}

type AnyHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

function captureExtension(settings?: unknown): {
	handler: CompactHandler;
	handlers: Record<string, AnyHandler>;
	commands: Record<string, RegisteredCommand>;
} {
	let handler: CompactHandler | undefined;
	const handlers: Record<string, AnyHandler> = {};
	const commands: Record<string, RegisteredCommand> = {};
	extension({
		on: (name: string, fn: AnyHandler) => {
			handlers[name] = fn;
			if (name === "session_before_compact") handler = fn as CompactHandler;
		},
		registerCommand: (name: string, options: RegisteredCommand) => {
			commands[name] = options;
		},
		getSettings: () =>
			settings === undefined
				? { compaction: { keepRecentTokens: 20000, reserveTokens: 2048 } }
				: settings,
	} as never);
	assert.ok(handler, "session_before_compact handler is registered");
	return { handler, handlers, commands };
}

function captureHandler(): CompactHandler {
	return captureExtension().handler;
}

/** Project config wins over the global one, so the host's real config cannot leak in. */
const realHome = process.env.HOME;
let emptyHome = "";

/**
 * Isolate config loading: without this the tests would read the operator's own
 * ~/.pi/agent/keep-head-compaction.json, whose values would leak into the
 * budgets the assertions below pin.
 */
function isolateHome(): string {
	if (!emptyHome) emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "khc-home-"));
	process.env.HOME = emptyHome;
	return emptyHome;
}

function projectWith(config: Record<string, unknown>): string {
	isolateHome();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keep-head-hook-"));
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".pi", "keep-head-compaction.json"), JSON.stringify(config));
	return dir;
}

function textMessage(text: string) {
	return { role: "user", content: [{ type: "text", text }], timestamp: 0 };
}

function event(messages: unknown[] = [textMessage("x".repeat(400))]) {
	return {
		preparation: {
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			firstKeptEntryId: "kept-1",
			isSplitTurn: false,
			tokensBefore: 1234,
			fileOps: {},
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries: [],
		signal: new AbortController().signal,
		reason: "manual",
		willRetry: false,
	};
}

/**
 * The extension now delegates middle summarization to the host's own compact(),
 * so the stub lives in the delegation deps: passing a summary text stands in for
 * the host summarizer, and passing none means the summarizer must never be called.
 */
function context(
	cwd: string,
	summary?: string,
	status: {
		branchEntries?: unknown[];
		entryCount?: number;
		findModel?: (provider: string, id: string) => unknown;
		mode?: string;
	} = {},
) {
	const branchEntriesForStatus = status.branchEntries ?? [];
	const entryCount = status.entryCount ?? 0;
	const notified: string[] = [];
	const statuses: Array<[string, string | undefined]> = [];
	const calls: any[] = [];
	setDelegationDepsFactoryForTests(() => ({
		compact: async (preparation: { firstKeptEntryId: string; tokensBefore: number }) => {
			calls.push(preparation);
			if (summary === undefined) throw new Error("summarizer must not be called");
			return {
				summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: { input: 1, output: 1 },
			};
		},
		resolveAuth: async () => ({ apiKey: "test-key", headers: {} }),
		getRetrySettings: () => undefined,
	}));
	return {
		notified,
		statuses,
		calls,
		ctx: {
			cwd,
			mode: status.mode ?? "rpc",
			hasUI: true,
			model: { provider: "test", id: "test-model", contextWindow: 200000 },
			modelRegistry: {
				find: (provider: string, id: string) => status.findModel?.(provider, id) ?? undefined,
			},
			ui: {
				notify: (message: string) => notified.push(message),
				setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
			},
			sessionManager: {
				getBranch: () => branchEntriesForStatus,
				getEntries: () => new Array(entryCount).fill({ type: "message" }),
			},
		},
	};
}

test("a zero head budget stands down to default compaction", async () => {
	const cwd = projectWith({ headTokens: 0, minMiddleTokens: 10 });
	const { ctx, notified } = context(cwd);
	assert.equal(await captureHandler()(event(), ctx), undefined);
	assert.deepEqual(notified, []);
});

test("a subagent with headTokens 0 stands down while the parent keeps its head", async () => {
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10, subagent: { headTokens: 0 } });
	const previous = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		const { ctx } = context(cwd);
		assert.equal(await captureHandler()(event(), ctx), undefined);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
	const { ctx } = context(cwd, "MIDDLE SUMMARY");
	const result = await captureHandler()(
		event([textMessage("h".repeat(400)), textMessage("m".repeat(200))]),
		ctx,
	);
	assert.ok(result?.compaction, "the parent still compacts");
	assert.match(result.compaction.summary, /<verbatim-conversation-start>/);
	assert.match(result.compaction.summary, /## Compacted middle history/);
});

test("a zero head budget stands down even after an earlier head-keeping compaction", async () => {
	const priorEntry = {
		type: "compaction",
		id: "prior-compaction",
		details: {
			kind: "pi-keep-head-compaction",
			version: 1,
			headText: "OLD VERBATIM HEAD",
			priorMiddleSummary: "old middle",
		},
	};
	const cwd = projectWith({ headTokens: 0, minMiddleTokens: 10 });
	const { ctx, notified } = context(cwd);

	assert.equal(
		await captureHandler()(
			{ ...event([textMessage("m".repeat(200))]), branchEntries: [priorEntry] },
			ctx,
		),
		undefined,
	);
	assert.deepEqual(notified, [], "a stand-down never reaches the summarizer");

	const keptCwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const kept = context(keptCwd, "MIDDLE SUMMARY");
	const result = await captureHandler()(
		{ ...event([textMessage("m".repeat(200))]), branchEntries: [priorEntry] },
		kept.ctx,
	);
	assert.ok(result?.compaction);
	assert.match(result.compaction.summary, /OLD VERBATIM HEAD/);
});


test("the span handed to the host excludes the verbatim head and keeps the split-turn prefix", async () => {
	const cwd = projectWith({ headTokens: 1, minMiddleTokens: 10 });
	const { ctx, calls } = context(cwd, "MIDDLE SUMMARY");
	const prefix = { role: "assistant", content: [{ type: "text", text: "p".repeat(300) }], timestamp: 0 };
	const base = event([textMessage("h".repeat(400)), textMessage("m".repeat(300))]);
	const result = await captureHandler()(
		{
			...base,
			preparation: { ...base.preparation, isSplitTurn: true, turnPrefixMessages: [prefix] },
		},
		ctx,
	);
	assert.ok(result?.compaction, "a split-turn compaction is still produced");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].messagesToSummarize.length, 1, "only the middle span is summarized");
	assert.equal(calls[0].turnPrefixMessages.length, 1, "the prefix stays for the host's own path");
});

test("a second compaction re-emits the head unchanged and grows the cumulative file lists", async () => {
	const priorEntry = {
		type: "compaction",
		id: "prior-compaction",
		details: {
			kind: "pi-keep-head-compaction",
			version: 2,
			headText: "OLD VERBATIM HEAD",
			priorMiddleSummary: "old middle",
			readFiles: ["earlier.ts"],
			modifiedFiles: ["old-change.ts"],
		},
	};
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { ctx, calls } = context(cwd, "NEW MIDDLE");
	const base = event([textMessage("m".repeat(300))]);
	const result = await captureHandler()(
		{
			...base,
			branchEntries: [priorEntry],
			preparation: {
				...base.preparation,
				fileOps: { read: new Set(["later.ts"]), written: new Set(["new-change.ts"]), edited: new Set() },
			},
		},
		ctx,
	);
	const details = result?.compaction?.details as Record<string, unknown>;
	assert.equal(details.headText, "OLD VERBATIM HEAD", "the head is re-emitted byte-identically");
	assert.equal(details.version, 2);
	assert.deepEqual(details.readFiles, ["earlier.ts", "later.ts"]);
	assert.deepEqual(details.modifiedFiles, ["new-change.ts", "old-change.ts"]);
	assert.deepEqual([...calls[0].fileOps.read].sort(), ["earlier.ts", "later.ts"]);
	assert.deepEqual([...calls[0].fileOps.edited].sort(), ["new-change.ts", "old-change.ts"]);
});

test("an intervening native compaction seeds the update from its summary, not the older stored middle", async () => {
	const priorEntry = {
		id: "prior-compaction",
		// type is checked by the scanner, so include it explicitly here
		type: "compaction",
		details: {
			kind: "pi-keep-head-compaction",
			version: 2,
			headText: "OLD VERBATIM HEAD",
			priorMiddleSummary: "old middle",
			readFiles: [],
			modifiedFiles: [],
		},
	};
	const nativeEntry = {
		type: "compaction",
		id: "native-compaction",
		details: { readFiles: [], modifiedFiles: [] },
	};
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { ctx, calls } = context(cwd, "NEW MIDDLE");
	const base = event([textMessage("m".repeat(300))]);
	const result = await captureHandler()(
		{
			...base,
			branchEntries: [priorEntry, nativeEntry],
			preparation: { ...base.preparation, previousSummary: "pi native summary: INTERVENING-DECISION-xyz" },
		},
		ctx,
	);
	assert.ok(result?.compaction);
	assert.equal(
		(result.compaction.details as Record<string, unknown>).headText,
		"OLD VERBATIM HEAD",
		"the head is still carried verbatim across the intervening native compaction",
	);
	assert.equal(calls.length, 1);
	const seed = String(calls[0].previousSummary);
	assert.ok(seed.includes("INTERVENING-DECISION-xyz"), "the native summary seeds the update, not just the older stored middle");
	assert.ok(seed.includes("old middle"), "the older middle summary is still carried forward");
});

test("a version 1 marker still carries the head, with file lists from the current span only", async () => {
	const priorEntry = {
		type: "compaction",
		id: "v1-compaction",
		details: { kind: "pi-keep-head-compaction", version: 1, headText: "V1 HEAD", priorMiddleSummary: "v1 middle" },
	};
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { ctx } = context(cwd, "NEW MIDDLE");
	const base = event([textMessage("m".repeat(300))]);
	const result = await captureHandler()(
		{
			...base,
			branchEntries: [priorEntry],
			preparation: {
				...base.preparation,
				fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) },
			},
		},
		ctx,
	);
	const details = result?.compaction?.details as Record<string, unknown>;
	assert.equal(details.headText, "V1 HEAD");
	assert.equal(details.version, 2, "the new entry is written at version 2");
	assert.deepEqual(details.readFiles, ["a.ts"]);
	assert.deepEqual(details.modifiedFiles, ["b.ts"]);
});

test("manual /compact instructions survive this extension", async () => {
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { ctx } = context(cwd);
	const seen: unknown[] = [];
	setDelegationDepsFactoryForTests(() => ({
		compact: async (preparation: unknown, _model: unknown, _key: unknown, _headers: unknown, instructions: unknown) => {
			seen.push(instructions);
			return { summary: "MIDDLE", firstKeptEntryId: "kept-1", tokensBefore: 1 };
		},
		resolveAuth: async () => ({ apiKey: "k", headers: {} }),
		getRetrySettings: () => undefined,
	}));
	const result = await captureHandler()(
		{ ...event([textMessage("h".repeat(400)), textMessage("m".repeat(300))]), customInstructions: "focus on migrations" },
		ctx,
	);
	assert.ok(result?.compaction);
	assert.deepEqual(seen, ["focus on migrations"]);
});


test("the host's split-turn separator survives into the emitted summary", async () => {
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { ctx } = context(cwd);
	setDelegationDepsFactoryForTests(() => ({
		compact: async (preparation: { firstKeptEntryId: string }) => ({
			summary:
				"## Goal\nmiddle\n\n---\n\n**Turn Context (split turn):**\n\nprefix summary",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 1,
		}),
		resolveAuth: async () => ({ apiKey: "k", headers: {} }),
		getRetrySettings: () => undefined,
	}));
	const base = event([textMessage("h".repeat(400)), textMessage("m".repeat(300))]);
	const prefix = { role: "assistant", content: [{ type: "text", text: "p".repeat(300) }], timestamp: 0 };
	const result = await captureHandler()(
		{ ...base, preparation: { ...base.preparation, isSplitTurn: true, turnPrefixMessages: [prefix] } },
		ctx,
	);
	assert.match(result!.compaction!.summary, /\*\*Turn Context \(split turn\):\*\*/);
	assert.match(result!.compaction!.summary, /<verbatim-conversation-start>/);
});


test("the status command reports budgets, head state and the last outcome", async () => {
	const marker = {
		type: "compaction",
		id: "prior",
		details: {
			kind: "pi-keep-head-compaction",
			version: 2,
			headText: "x".repeat(1234),
			priorMiddleSummary: "old middle",
			readFiles: ["a.ts", "b.ts"],
			modifiedFiles: ["c.ts"],
		},
	};
	const cwd = projectWith({ headTokens: 20000, tailTokens: 5000, maxTokens: 4096 });
	const { commands } = captureExtension();
	const { ctx, notified } = context(cwd, undefined, { branchEntries: [marker], entryCount: 7 });
	const command = commands["keep-head-status"];
	assert.ok(command, "the status command is registered");
	await command.handler("", ctx);
	const report = notified.join("\n");
	assert.match(report, /role: parent \(PI_SUBAGENT_CHILD unset\)/);
	assert.match(report, /config: .*\.pi\/keep-head-compaction\.json/);
	assert.match(report, /head budget: 20000 tokens/);
	assert.match(report, /tail budget: 5000 tokens .*pi keepRecentTokens 20000/);
	assert.match(report, /head: carried verbatim across compactions \(1234 chars/);
	assert.match(report, /session: 7 entries/);
	assert.match(report, /files: 2 read, 1 modified/);
	assert.match(report, /summary output budget: 4096 tokens \(cap\)/);
	assert.match(report, /last outcome: no compaction decision taken yet/);
});

test("the status command reports an uncapped output budget", async () => {
	const cwd = projectWith({ headTokens: 1000 });
	const { commands } = captureExtension();
	const { ctx, notified } = context(cwd);
	await commands["keep-head-status"]!.handler("", ctx);
	assert.match(notified.join("\n"), /summary output budget: model default \(no cap\)/);
	assert.match(notified.join("\n"), /head: 0 messages still verbatim|head: not active/);
});


test("the status command names the most recent stand-down reason", async () => {
	const cwd = projectWith({ headTokens: 2000, minMiddleTokens: 100000 });
	const { handler, commands } = captureExtension();
	const { ctx, notified } = context(cwd, "MIDDLE");
	const base = event([textMessage("h".repeat(400)), textMessage("m".repeat(400))]);
	assert.equal(await handler({ ...base, branchEntries: [] }, ctx), undefined, "the extension stands down");
	await commands["keep-head-status"]!.handler("", ctx);
	const report = notified.join("\n");
	assert.match(report, /last outcome: stood down: middle smaller than minMiddleTokens/);
	assert.match(report, /head budget: 2000 tokens/);
});

test("session_compact confirms a proposed compaction with its trigger and head, and the proposal itself stays silent", async () => {
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { handler, handlers } = captureExtension();
	const { ctx, notified, statuses } = context(cwd, "MIDDLE SUMMARY");
	const result = await handler(event([textMessage("h".repeat(400)), textMessage("m".repeat(300))]), ctx);
	assert.ok(result?.compaction, "the handler proposes a compaction");
	assert.deepEqual(notified, [], "no line is printed until the compaction is saved");
	await handlers.session_compact!(
		{
			type: "session_compact",
			compactionEntry: { details: { kind: "pi-keep-head-compaction", version: 2, headText: "HEAD" } },
			fromExtension: true,
			reason: "threshold",
			willRetry: false,
		},
		ctx,
	);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!, /threshold/);
	assert.match(notified[0]!, /head=1 messages/);
	assert.match(notified[0]!, /summarizing 1 middle messages/);
	assert.deepEqual(statuses, [], "setStatus is TUI-only");
});

test("session_compact reports a fallback when pi compacts after a stand-down", async () => {
	const cwd = projectWith({ headTokens: 2000, minMiddleTokens: 100000 });
	const { handler, handlers } = captureExtension();
	const { ctx, notified } = context(cwd, "MIDDLE");
	assert.equal(await handler(event(), ctx), undefined, "the extension stands down");
	await handlers.session_compact!(
		{ type: "session_compact", compactionEntry: { details: { readFiles: [] } }, fromExtension: false, reason: "manual", willRetry: false },
		ctx,
	);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!, /manual/);
	assert.match(notified[0]!, /pi default/);
	assert.match(notified[0]!, /middle smaller than minMiddleTokens/);
});

test("session_compact_failed records the failure as the last outcome", async () => {
	const cwd = projectWith({ headTokens: 100, minMiddleTokens: 10 });
	const { handler, handlers, commands } = captureExtension();
	const { ctx, notified } = context(cwd, "MIDDLE SUMMARY");
	assert.ok((await handler(event([textMessage("h".repeat(400)), textMessage("m".repeat(300))]), ctx))?.compaction);
	await handlers.session_compact_failed!(
		{ type: "session_compact_failed", reason: "manual", errorMessage: "Summarization failed: boom", aborted: false, fromExtension: true, willRetry: false },
		ctx,
	);
	assert.equal(notified.length, 1);
	assert.match(notified[0]!, /failed/);
	assert.match(notified[0]!, /Summarization failed: boom/);
	await commands["keep-head-status"]!.handler("", ctx);
	assert.match(notified.join("\n"), /last outcome: compaction failed \(manual\): Summarization failed: boom/);
});

test("the status command names the resolved summarizer model and pi defaults when settings are unavailable", async () => {
	const cwd = projectWith({ headTokens: 100, model: "provider/override-model" });
	const { commands } = captureExtension(undefined);
	const { ctx, notified } = context(cwd, undefined, {
		branchEntries: [textMessage("h".repeat(400)), textMessage("m".repeat(300))].map((message) => ({ type: "message", message })),
		findModel: (provider, id) => (provider === "provider" && id === "override-model" ? { provider, id } : undefined),
	});
	await commands["keep-head-status"]!.handler("", ctx);
	const report = notified.join("\n");
	assert.match(report, /summarizer model: provider\/override-model \(override\)/);
	assert.match(report, /head: 1 messages still verbatim \(no compaction yet\)/);
});

test("the status command falls back to pi's default keepRecentTokens when getSettings is unavailable", async () => {
	const cwd = projectWith({ headTokens: 1000 });
	const { commands } = captureExtension(null);
	const { ctx, notified } = context(cwd);
	await commands["keep-head-status"]!.handler("", ctx);
	assert.match(notified.join("\n"), /pi keepRecentTokens 20000/);
});

afterEach(() => {
	setDelegationDepsFactoryForTests();
	if (realHome === undefined) delete process.env.HOME;
	else process.env.HOME = realHome;
});
