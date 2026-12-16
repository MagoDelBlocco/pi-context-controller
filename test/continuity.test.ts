import { test } from "node:test";
import assert from "node:assert/strict";
import { HistoryScanner, applyDelta } from "../src/history";
import { composeMemory } from "../src/memory";
import { DEFAULT_CONFIG } from "../src/config";
import { registerBeforeCompactHook } from "../src/hooks/before-compact";

process.env.CONTEXT_CONTROLLER_CONFIG_PATH = "/dev/null";
const hooks: any = {};
const unchanged = { add: [], remove: [] };
registerBeforeCompactHook({ on: (name: string, handler: any) => hooks[name] = handler } as any,
	new HistoryScanner(async () => unchanged));
const ctx: any = {
	model: { contextWindow: 16000 },
	sessionManager: { getSessionFile: () => undefined, getSessionId: () => "worker" },
};
let serial = 0;
const msg = (role: string, content: any, extra = {}) => ({
	type: "message", id: String(++serial), message: { role, content, ...extra },
});
const text = (text: string) => [{ type: "text", text }];
function exchange(key: string, size = 800) {
	const ids = [key + "a", key + "b"];
	return [
		msg("assistant", [...text("Finding: observed " + key), ...ids.map(id => ({
			type: "toolCall", name: "read", arguments: { path: key }, id,
		}))]),
		...ids.map(id => msg("toolResult", text(id + " " + "x".repeat(size)), { toolName: "read", toolCallId: id })),
	];
}
async function compact(branch: any[], firstKeptEntryId?: string) {
	const previousSummary = branch.findLast(e => e.type === "compaction")?.summary;
	const result = await hooks.session_before_compact({
		branchEntries: branch,
		preparation: {
			firstKeptEntryId, previousSummary, tokensBefore: 15000,
			settings: { keepRecentTokens: 1100, reserveTokens: 4000 },
		},
	}, ctx);
	return { ...result.compaction, type: "compaction", id: String(++serial) };
}

test("ten uninterrupted compactions rebuild Pi context with intact parallel exchanges", async () => {
	const { buildSessionContext } = await import("@earendil-works/pi-coding-agent");
	const mission = "Preserve the public API\n" + "constraint ".repeat(120) + "do not push";
	const branch: any[] = [msg("user", mission)];
	let lastStart = 0;
	for (let cycle = 0; cycle < 10; cycle++) {
		for (let i = 0; i < 30; i++) branch.push(...exchange(cycle + "-" + i));
		const result = await compact(branch, branch.at(-2).id);
		assert.equal(result.summary, (await compact(branch, branch.at(-2).id)).summary);
		assert.ok(result.summary.includes(mission));
		assert.ok(result.summary.length <= 12000 + mission.length + 32);
		const start = branch.findIndex(e => e.id === result.firstKeptEntryId);
		assert.ok(start > lastStart);
		assert.equal(branch[start].message.role, "assistant");
		assert.equal(branch.length - start, 6);
		lastStart = start;
		const expected = branch.slice(start).map(e => e.message);
		branch.push(result);
		branch.forEach((entry, i) => entry.parentId = branch[i - 1]?.id ?? null);
		const messages = buildSessionContext(branch).messages;
		assert.deepEqual(messages.slice(1), expected);
	}
});

test("all user text survives repeated cuts including legacy empty cuts", async () => {
	const original = "first\r\n" + "constraint ".repeat(1200) + "END";
	const middle = "  preserve\twhite space\r\n---\n[Next Step]  ";
	const branch = [msg("user", original),
		{ type: "compaction", id: "legacy", firstKeptEntryId: "", summary: "previous work" },
		msg("user", text(middle)), msg("user", "final correction"),
		...exchange("1"), ...exchange("2"), ...exchange("3")];
	const result = await compact(branch);
	const next = await compact([...branch, result, ...exchange("4"), ...exchange("5")]);
	for (const { summary } of [result, next]) {
		assert.ok(summary.startsWith("[User message 1]\n" + original + "\n\n[User message 2]\n" + middle +
			"\n\n[User message 3]\nfinal correction"));
	}
});

test("oversized last result uses native extraction and permits recovery", async () => {
	const branch = [msg("user", "investigate"), ...exchange("oversized", 60000)];
	const result = await compact(branch);
	assert.ok(result.summary.length <= 12000);
	assert.doesNotMatch(result.summary, /oversizedb x{40}/);
	assert.equal(result.firstKeptEntryId, "");
	const next = await compact([...branch, result, ...exchange("4"), ...exchange("5"), ...exchange("6")]);
	assert.ok(next.firstKeptEntryId);
	assert.match(next.summary, /investigate/);
});

const scanContext = (branch: any[], session = "worker") => ({
	sessionManager: { getSessionId: () => session, getBranch: () => branch },
}) as any;
const output = (tokens: number) => msg("toolResult", text("x".repeat((tokens - 8) * 4)), { toolName: "read" });

test("16k boundaries count tool output, carry overshoot, and skip empty intervals", async () => {
	const branch = [msg("assistant", text("fact")), output(15990)];
	const inputs: string[][] = [];
	const scanner = new HistoryScanner(async (_ctx, input) => {
		inputs.push(input.excerpts.map(e => e.text));
		return { add: [0], remove: [] };
	});
	const worker = scanContext(branch);
	await scanner.scan(worker);
	assert.equal(inputs.length, 0);
	branch.push(output(11));
	await scanner.scan(worker);
	assert.deepEqual(inputs, [["fact"]]);
	branch.push(output(31990));
	await scanner.scan(worker);
	assert.equal(inputs.length, 1);
	branch.push(msg("assistant", text("more")), output(15991));
	await scanner.scan(worker);
	assert.deepEqual(inputs, [["fact"], ["more"]]);
	assert.equal(scanner.snapshot("other"), undefined);
});

test("reviews serialize across new arrivals and ignore stale results after reset", async () => {
	const branch = [msg("assistant", text("one")), output(16000)];
	const worker = scanContext(branch);
	let finish!: () => void;
	const gate = new Promise<void>(resolve => finish = resolve);
	let calls = 0;
	const scanner = new HistoryScanner(async () => {
		calls++;
		await gate;
		return { add: [0], remove: [] };
	});
	const first = scanner.scan(worker);
	await new Promise(resolve => setImmediate(resolve));
	branch.push(msg("assistant", text("two")), output(16000));
	const second = scanner.scan(worker);
	assert.equal(calls, 1);
	finish();
	await Promise.all([first, second]);
	assert.equal(calls, 2);
	assert.deepEqual(scanner.snapshot("worker")?.map(e => e.text), ["one", "two"]);
	const pending = scanner.scan(worker);
	scanner.reset();
	await pending;
	assert.equal(scanner.snapshot("worker"), undefined);
});

test("Pi AI provider receives only eligible excerpts and malformed output is ignored", async () => {
	const { registerFauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const provider = registerFauxProvider();
	let sent = "";
	try {
		provider.setResponses([
			(input) => {
				sent = String(input.messages[0].content);
				return fauxAssistantMessage('{"add":[0,3],"remove":[]}');
			},
			fauxAssistantMessage("not JSON"),
		]);
		const branch = [
			msg("user", "original mission"),
			{ type: "compaction", id: "legacy", firstKeptEntryId: "" },
			msg("user", text("later correction")),
			msg("assistant", [
				{ type: "thinking", thinking: "verified finding", thinkingSignature: "private signature" },
				{ type: "thinking", thinking: "private redaction", redacted: true },
				{ type: "toolCall", name: "read", arguments: { path: "private argument" } },
			]),
			msg("toolResult", text("private output"), { toolName: "read" }),
			...Array.from({ length: 8 }, (_, i) => msg("assistant", text("observation " + i))),
		];
		const scanCtx = {
			sessionManager: { getSessionId: () => "worker", getBranch: () => branch },
			modelRegistry: { find: () => provider.getModel(), getApiKeyAndHeaders: async () => ({ ok: true }) },
		} as any;
		const scanner = new HistoryScanner();
		await scanner.scan(scanCtx, { through: branch.at(-1)!.id });
		const { mission, excerpts } = JSON.parse(sent);
		assert.deepEqual(mission, ["original mission", "later correction"]);
		assert.doesNotMatch(JSON.stringify(excerpts), /original mission|later correction/);
		assert.match(sent, /observation 2/);
		assert.doesNotMatch(sent, /private/);
		assert.match(sent, /verified finding/);
		const picks = scanner.snapshot("worker")!;
		assert.deepEqual(picks.map(e => e.text), ["verified finding", "observation 2"]);
		const memory = composeMemory(branch, "", undefined, "", DEFAULT_CONFIG, 8000, picks, new Map());
		assert.match(memory.summary, /verified finding/);
		branch.push(...Array.from({ length: 8 }, () => msg("assistant", text("later"))));
		await scanner.scan(scanCtx, { through: branch.at(-1)!.id });
		assert.equal(provider.state.callCount, 2);
		assert.equal(scanner.snapshot("worker")!.length, 2);
	} finally {
		provider.unregister();
	}
});

test("valid prepared cuts are respected and a small final exchange can exceed the target", async () => {
	const branch = [msg("user", "task"), ...exchange("old"), ...exchange("middle"), ...exchange("new")];
	const prepared = await compact(branch, branch.at(-3)!.id);
	assert.equal(prepared.firstKeptEntryId, branch.at(-3)!.id);
	const large = exchange("large", 5000);
	const result = await compact([...branch, ...large]);
	assert.equal(result.firstKeptEntryId, large[0].id);
	assert.doesNotMatch(result.summary, /Recent tool excerpts/);
});

test("bounded history drops oldest transcript text and preserves the full assignment outside the summary budget", () => {
	const branch = [msg("user", "START" + "a".repeat(30000) + "END"), msg("assistant", text("live"))];
	const { summary } = composeMemory(branch, branch[1].id, undefined,
		"[Session Goal]\n- original\n\n---\n\noldest" + "x".repeat(20000) + "newest",
		DEFAULT_CONFIG, 8000, [], new Map());
	assert.ok(summary.length <= 38050);
	assert.ok(summary.includes(branch[0].message.content));
	assert.doesNotMatch(summary, /oldest/);
	assert.match(summary, /newest/);
});

test("deltas preserve prior evidence, enforce admission and total budgets, and reject invalid changes", () => {
	const fact = (text: string) => ({ id: "1", text });
	const input = { mission: [], history: [fact("old")], excerpts: [fact("new"), fact("extra")], chars: 16 };
	assert.deepEqual(applyDelta(input, unchanged), input.history);
	assert.deepEqual(applyDelta(input, { remove: [], add: [0, 0, 1] }), [fact("old"), fact("new")]);
	assert.deepEqual(applyDelta(input, { remove: [0], add: [1] }), [fact("extra")]);
	assert.deepEqual(applyDelta(input, { remove: [0], add: [] }), []);
	assert.throws(() => applyDelta(input, { remove: [0], add: [0, 9] }));
	assert.throws(() => applyDelta(input, { remove: [1], add: [] }));
	assert.throws(() => applyDelta(input, [0]));
	const excerpts = Array.from({ length: 20 }, (_, i) => fact(String(i).padEnd(480)));
	const result = applyDelta({ ...input, chars: 32000, excerpts }, { remove: [], add: excerpts.map((_, i) => i) });
	assert.equal(result.length, 13);
});

test("Rapture can finish after compaction and populate the next summary", async () => {
	const { registerFauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const provider = registerFauxProvider();
	const local: any = {};
	registerBeforeCompactHook({ on: (name: string, handler: any) => local[name] = handler } as any);
	const branch: any[] = [msg("user", "investigate"), ...Array.from({ length: 8 }, (_, i) =>
		msg("assistant", text("discovery " + i + " " + "x".repeat(400))))];
	const worker = {
		model: { contextWindow: 16000, id: "worker-model" },
		sessionManager: { ...ctx.sessionManager, getBranch: () => branch },
		modelRegistry: {
			find: (providerId: string, id: string) =>
				providerId === "rapture" && id === "rapture" ? provider.getModel() : undefined,
			getApiKeyAndHeaders: async () => ({ ok: true }),
		},
	};
	const run = () => local.session_before_compact({
		branchEntries: branch,
		preparation: { settings: { keepRecentTokens: 200, reserveTokens: 1000 } },
	}, worker);
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	try {
		provider.setResponses([async () => { await gate; return fauxAssistantMessage('{"add":[1],"remove":[]}'); }]);
		local.turn_end({}, worker);
		const first = (await run()).compaction;
		assert.deepEqual(first.details.evidence, []);
		assert.match(first.summary, /investigate/);
		assert.doesNotMatch(first.summary, /Critical discoveries/);
		assert.ok(first.details.nativeSummary);
		assert.equal(first.firstKeptEntryId, branch[1].id);
		branch.push({ type: "compaction", id: "first", ...first }, ...exchange("later"));
		release();
		let second;
		for (let i = 0; i < 100; i++) {
			await new Promise(resolve => setTimeout(resolve, 10));
			second = (await run()).compaction;
			if (second.details.evidence.length) break;
		}
		assert.match(second.summary, /\[Critical discoveries\]\n\w+ discovery 1/);
		assert.equal(second.details.evidence.length, 1);
	} finally {
		release();
		local.session_shutdown();
		provider.unregister();
	}
});

test("missing Rapture never falls back to the worker model", async () => {
	const branch = [msg("assistant", text("important discovery"))];
	let authRequests = 0;
	const lookups: string[][] = [];
	const scanner = new HistoryScanner();
	await scanner.scan({
		model: { id: "worker-model" },
		sessionManager: { getSessionId: () => "worker", getBranch: () => branch },
		modelRegistry: {
			find: (...args: string[]) => { lookups.push(args); return undefined; },
			getApiKeyAndHeaders: async () => { authRequests++; return { ok: false }; },
		},
	} as any, { through: branch[0].id });
	assert.deepEqual(lookups, [["rapture", "rapture"]]);
	assert.equal(authRequests, 0);
	assert.equal(scanner.snapshot("worker"), undefined);
});

test("thinking is eligible for a review and selected findings survive a reload", async () => {
	const branch = [msg("assistant", [{ type: "thinking",
		thinking: Array.from({ length: 8 }, (_, i) => "finding " + i).join("\n"),
	}])];
	const scanner = new HistoryScanner(async () => ({ add: [5], remove: [] }));
	await scanner.scan(scanContext(branch), { through: branch[0].id });
	const first = composeMemory(branch, "", undefined, "", DEFAULT_CONFIG, 8000, scanner.snapshot("worker"), new Map());
	const saved = { type: "compaction", details: { compactor: "context-controller", evidence: first.evidence } };
	const next = composeMemory([...branch, saved], "", undefined, "", DEFAULT_CONFIG, 8000, undefined, new Map());
	assert.match(next.summary, /finding 5/);
	assert.doesNotMatch(next.summary, /finding 4/);
});

test("review cursor survives reload and failed deltas leave the gap pending", async () => {
	const branch: any[] = [msg("assistant", text("old")), output(16000)];
	const worker = scanContext(branch);
	const scanner = new HistoryScanner(async () => ({ remove: [], add: [0] }));
	await scanner.scan(worker);
	const details = { compactor: "context-controller", evidence: scanner.snapshot("worker"),
		reviewCursor: scanner.position("worker", branch) };
	branch.push({ type: "compaction", id: "compact", firstKeptEntryId: branch[0].id, details });
	const next = msg("assistant", text("new"));
	branch.push(next, output(16000));
	let valid = false;
	const batches: string[][] = [];
	const restored = new HistoryScanner(async (_ctx, input) => {
		batches.push(input.excerpts.map(e => e.text));
		return valid ? { remove: [], add: [0] } : { remove: [0], add: [99] };
	});
	await restored.scan(worker);
	assert.equal(restored.gap("worker", branch, ""), next.id);
	valid = true;
	await restored.scan(worker, { through: branch.at(-1).id });
	assert.deepEqual(batches, [["new"], ["new"]]);
	assert.deepEqual(restored.snapshot("worker")?.map(e => e.text), ["old", "new"]);
	assert.equal(restored.gap("worker", branch, ""), undefined);
});

test("compaction skips review when the live tail covers all eligible work", async () => {
	const local: any = {};
	let calls = 0;
	const scanner = new HistoryScanner(async () => { calls++; return unchanged; });
	registerBeforeCompactHook({ on: (name: string, handler: any) => local[name] = handler } as any, scanner);
	const branch = [msg("user", "mission"), ...exchange("recent")];
	const { compaction } = await local.session_before_compact({
		branchEntries: branch, preparation: { settings: { keepRecentTokens: 20000, reserveTokens: 4000 } },
	}, ctx);
	assert.equal(calls, 0);
	assert.equal(compaction.firstKeptEntryId, branch[1].id);
	assert.equal(compaction.details.reviewGap, false);
});

test("an oversized gap warns, keeps a safe tail and leaves the cursor retryable after restart", async () => {
	const local: any = {};
	const scanner = new HistoryScanner(async () => { throw Error("offline"); });
	registerBeforeCompactHook({ on: (name: string, handler: any) => local[name] = handler } as any, scanner);
	const branch = [msg("user", "mission"), ...exchange("large", 20000), ...exchange("recent")];
	const warnings: string[] = [];
	const { compaction } = await local.session_before_compact({
		branchEntries: branch, preparation: { settings: { keepRecentTokens: 1100, reserveTokens: 4000 } },
	}, { ...ctx, ui: { notify: (line: string) => warnings.push(line) } });
	assert.equal(compaction.firstKeptEntryId, branch.at(-3)!.id);
	assert.equal(warnings.length, 1);
	assert.equal(compaction.details.reviewGap, true);
	assert.ok(compaction.details.nativeSummary);
	const resumed = [...branch, { ...compaction, id: "c", type: "compaction" }];
	assert.equal(new HistoryScanner().gap("worker", resumed, compaction.firstKeptEntryId), branch[1].id);
});

test("a single instruction covers multiple review intervals without per-tool scheduling", async () => {
	const local: any = {};
	const batches: string[][] = [];
	const scanner = new HistoryScanner(async (_ctx, input) => {
		batches.push(input.excerpts.map(e => e.text));
		return unchanged;
	});
	registerBeforeCompactHook({ on: (name: string, handler: any) => local[name] = handler } as any, scanner);
	assert.equal(local.tool_execution_start, undefined);
	const branch = [msg("user", "mission"), ...exchange("first")];
	const worker = scanContext(branch);
	local.turn_end({}, worker);
	await scanner.scan(worker);
	assert.deepEqual(batches, []);
	branch.push(output(16000), msg("assistant", text("second")), output(16000));
	local.turn_end({}, worker);
	await scanner.scan(worker);
	assert.deepEqual(batches, [["Finding: observed first"], ["second"]]);
});

test("review status spans queued requests and clears on completion, failure and shutdown", async () => {
	const branch = [msg("assistant", text("first"))];
	const changes: [string, string | undefined][] = [];
	const worker = {
		...scanContext(branch), hasUI: true,
		ui: { setStatus: (key: string, value?: string) => changes.push([key, value]) },
	};
	const shown = ["context-controller-review", "Memory review ongoing"];
	const cleared = ["context-controller-review", undefined];
	const scanner = new HistoryScanner(async () => {
		assert.deepEqual(changes, [shown]);
		return unchanged;
	});
	await scanner.scan(worker);
	assert.deepEqual(changes, []);
	branch.push(output(16000), msg("assistant", text("second")), output(16000));
	await scanner.scan(worker);
	assert.deepEqual(changes, [shown, cleared]);

	changes.length = 0;
	await new HistoryScanner(async () => { throw Error("offline"); }).scan(worker);
	assert.deepEqual(changes, [shown, cleared]);

	changes.length = 0;
	let started!: () => void;
	const ready = new Promise<void>(resolve => started = resolve);
	const waiting = new HistoryScanner(async () => {
		started();
		return new Promise(() => {});
	});
	const pending = waiting.scan(worker);
	await ready;
	assert.deepEqual(changes, [shown]);
	waiting.reset();
	await pending;
	assert.deepEqual(changes, [shown, cleared]);
});
