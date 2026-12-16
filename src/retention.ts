/** Read the assignment and all subsequent steering from the active branch,
 * including messages that predate the most recent compaction. */
export function userInstructions(branch: any[]): string[] {
	return branch.filter(e => e.type === "message" && e.message.role === "user").map(entry => {
		const content = entry.message.content;
		return typeof content === "string" ? content : content.map((part: any) =>
			part.type === "text" ? part.text : "[image: " + part.mimeType + "]"
		).join("");
	});
}

type Entry = { id: string; message: any; type: string };
export function liveStart(branch: any[]) {
	const last = branch.findLastIndex(e => e.type === "compaction");
	if (last < 0) return 0;
	const kept = branch.findIndex(e => e.id === branch[last].firstKeptEntryId);
	return kept >= 0 && kept < last ? kept : last + 1;
}

export function budget(value: number, fallback: number) {
	return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function conversationEntry(e: any): Entry | undefined {
	if (e.type === "message" && e.message) return e;
	if (e.type === "custom_message") return { ...e, message: { role: "custom", content: e.content } };
	if (e.type === "branch_summary") return { ...e, message: { role: "branchSummary", summary: e.summary } };
}

export function messageTokens(m: any, estimate: (message: any) => number) {
	return 8 + (typeof m.content === "string" ? Math.ceil(m.content.length / 4) : estimate(m));
}

export function buildOwnCut(
	branch: any[],
	preparedId: string,
	target: number,
	hardLimit: number,
	estimate: (message: any) => number,
) {
	const entries = branch.slice(liveStart(branch)).map(conversationEntry).filter((e): e is Entry => !!e);
	if (!entries.length) return undefined;

	// Mark every boundary crossed by a call/result pair, including parallel
	// calls with intervening messages. A result can never start the tail.
	const calls = new Map<string, number>();
	const blocked = new Set<number>();
	for (const [i, { message: m }] of entries.entries()) {
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const part of m.content)
				if (part.type === "toolCall" && part.id) calls.set(part.id, i);
		}
		if (m.role === "toolResult") {
			const start = calls.get(m.toolCallId) ?? i - 1;
			for (let j = start + 1; j <= i; j++) blocked.add(j);
		}
	}

	let cut = entries.length;
	let keptTokensEst = 0;
	let total = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const m = entries[i].message;
		total += messageTokens(m, estimate);
		if (i === 0 || blocked.has(i) || total > hardLimit) continue;
		// Allow one indivisible exchange to exceed the soft target.
		if (total <= target || cut === entries.length) {
			cut = i;
			keptTokensEst = total;
			if (entries[i].id === preparedId) break;
		}
	}
	// A single small exchange has no safe prefix to compact.
	if (cut === entries.length && total <= hardLimit) return undefined;
	const prefix = entries.slice(0, cut);
	return {
		messages: prefix.map(e => e.message),
		messageEntryIds: prefix.map(e => e.id),
		firstKeptEntryId: entries[cut]?.id ?? "",
		kept: entries.length - cut,
		keptTokensEst,
	};
}
