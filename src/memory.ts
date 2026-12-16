import { clip, evidenceCost, onBranch, type Evidence } from "./history";
import { budget, userInstructions } from "./retention";
import { mergeSummaries } from "./native-bridge";
import type { ContextControllerConfig } from "./config";

const separator = "\n\n---\n\n";
const reminder = "Use `recall` to search for prior work, decisions, and context from before this summary. Do not redo work already completed.";

export function memoryLimit(ctx: any, preparation: any) {
	const window = budget(ctx.model?.contextWindow, 128000);
	const reserve = preparation.settings?.reserveTokens ?? Math.min(16384, window * .25);
	return Math.max(512, window - Math.max(0, reserve));
}

export function composeMemory(
	branch: any[], keptId: string, previous: string | undefined, fresh: string,
	config: ContextControllerConfig, max: number, picks: Evidence[] | undefined, indices: Map<string, number>,
	totalChars = Infinity,
) {
	const cut = keptId ? branch.findIndex(e => e.id === keptId) : branch.length;
	const prefix = branch.slice(0, cut);
	const prior = branch.findLast(e => e.type === "compaction");
	const details = prior?.details?.compactor === "context-controller" ? prior.details : undefined;
	// Only native sections go back through the native parser. Pinned text can
	// contain arbitrary section headers, separators and even the recall note.
	const prev = details?.nativeSummary ?? previous?.replace(/(\s*---)?\s*Use `recall` to search[\s\S]*$/, "").trim();
	const merged = prev ? mergeSummaries(prev, fresh, config) : fresh;
	const split = merged.indexOf(separator);
	const headers = split < 0 ? merged : merged.slice(0, split);
	const transcript = split < 0 ? "" : merged.slice(split + separator.length);

	// User text has its own budget. Never pass it through normalization,
	// wrapping, or truncation. Messages in the live suffix are already intact.
	const instructions = userInstructions(prefix)
		.map((body, i) => "[User message " + (i + 1) + "]\n" + body)
		.join("\n\n");

	// Shrink derived history first if the pinned conversation is unusually large.
	max = Math.max(0, Math.min(max, totalChars - instructions.length - separator.length));
	const selected = onBranch(branch, picks ?? details?.evidence ?? []);
	const compacted = new Set(prefix.map(e => e.id));
	const evidence: Evidence[] = [];
	const excerpts: string[] = [];
	let storage = 4 * budget(config.historyTokens, 8000);
	let remaining = Math.min(storage, Math.floor(max * .75));
	for (const item of selected) {
		const ref = indices.has(item.id) ? "#" + indices.get(item.id) : item.id;
		const line = ref + " " + item.text;
		const cost = evidenceCost(item);
		if (cost > storage) continue;
		storage -= cost;
		// Persist selections from the live tail but only render them after
		// they leave it, including when a session is resumed from disk.
		evidence.push(item);
		if (compacted.has(item.id) && line.length + 1 <= remaining) {
			excerpts.push(line);
			remaining -= line.length + 1;
		}
	}
	const history = excerpts.length ? "[Critical discoveries]\n" + excerpts.join("\n") : "";
	const room = Math.max(0, max - history.length - reminder.length - 3 * separator.length);
	const structured = clip(headers, room);
	const tailRoom = room - structured.length - separator.length;
	const tail = tailRoom > 0 ? transcript.slice(-tailRoom) : "";
	const nativeSummary = [structured, tail].filter(Boolean).join(separator);
	const bounded = [history, nativeSummary, reminder].filter(Boolean).join(separator).slice(0, max);
	const summary = [instructions, bounded].filter(Boolean).join(separator);
	return { summary, nativeSummary, evidence };
}
