import { buildOwnCut, budget } from "../retention";
import { composeMemory, memoryLimit } from "../memory";
import { HistoryScanner } from "../history";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalize } from "../normalize";
import {
	buildSections,
	formatSummary,
	type SectionMetrics,
} from "../native-bridge";
import { loadConfig, type ContextControllerConfig } from "../config";
import { loadMessageIndices } from "../recall-shared";

export const CC_COMPACT_INSTRUCTION = "__context_controller__";

/** Section headers emitted by formatSummary — used to filter out brief-transcript
 * headers (e.g. [user], [assistant], [tool_error]) when reporting details. */
const SECTION_TITLES = new Set([
	"Current Direction",
	"Session Goal",
	"Decisions",
	"Verified Outcomes",
	"Next Step",
	"Files And Changes",
	"Commits",
	"Outstanding Context",
	"User Preferences",
]);

export interface CompactionStats {
	summarized: number;
	kept: number;
	keptTokensEst: number;
}

let lastStats: CompactionStats | null = null;
let lastCompactWasCc = false;
export const getLastCompactionStats = () => lastStats;

const formatTokens = (n: number): string => {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
};

/**
 * Metrics recorded by the most recent compaction entry, if any.
 *
 * mergeSummaries operates on summary text and metrics live in CompactionEntry.details,
 * so a fresh compaction cannot inherit them from the previous summary string. Read
 * them back off the session so the health trend across compactions survives.
 */
export function findPreviousMetrics(
	branchEntries: any[],
): SectionMetrics | undefined {
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i];
		if (entry?.type !== "compaction") continue;
		const metrics = entry.details?.metrics;
		return metrics && typeof metrics === "object"
			? (metrics as SectionMetrics)
			: undefined;
	}
	return undefined;
}

export const registerBeforeCompactHook = (pi: ExtensionAPI, scanner = new HistoryScanner()) => {
	function options(config: ContextControllerConfig) {
		return { debug: config.debug, chars: budget(config.historyTokens, 8000) * 4 };
	}
	pi.on("turn_end", (_event, ctx) => {
		const config = loadConfig();
		if (!config.historyEnabled) return scanner.reset();
		void scanner.scan(ctx, options(config));
	});
	pi.on("session_shutdown", () => scanner.reset());

	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, branchEntries, customInstructions } = event;
		const config = loadConfig();

		const isCc = customInstructions === CC_COMPACT_INSTRUCTION;
		if (!isCc && !config.overrideDefaultCompaction) return;

		// Explicit /context-controller: no dialog, just compact
		if (isCc) {
			return runCompaction(preparation, branchEntries, ctx, config, true);
		}

		// Auto-compaction: ask user (unless skipConfirmation)
		if (!config.skipConfirmation && ctx.hasUI) {
			const choice = await ctx.ui.select(
				"context-controller: Compact with algorithmic summary?",
				[
					"Yes — use context-controller",
					"Don't compact yet",
					"Use LLM-based compaction",
				],
			);
			if (choice === "Don't compact yet") {
				return { cancel: true };
			}
			if (choice === "Use LLM-based compaction" || choice === undefined) {
				// Fall through to Pi's default LLM compactor
				return;
			}
			// "Yes — use context-controller" or any other selection → proceed
		}

		return runCompaction(preparation, branchEntries, ctx, config, false);
	});

	/** Shared compaction logic */
	async function runCompaction(
		preparation: any,
		branchEntries: any[],
		ctx: ExtensionContext,
		config: ContextControllerConfig,
		isExplicit: boolean,
	) {
		const { estimateTokens } = await import("@earendil-works/pi-coding-agent");
		const available = memoryLimit(ctx, preparation);
		const target = Math.min(budget(preparation.settings?.keepRecentTokens, 20000), available * .35);
		let ownCut = buildOwnCut(branchEntries, preparation.firstKeptEntryId, target, available * .5, estimateTokens);
		if (!ownCut) return { cancel: true };
		const session = ctx.sessionManager.getSessionId();
		if (!config.historyEnabled) scanner.reset();
		let gap = config.historyEnabled && scanner.gap(session, branchEntries, ownCut.firstKeptEntryId);
		if (gap) {
			// Only wait if the proposed cut would discard eligible unreviewed work.
			const review = scanner.scan(ctx, { ...options(config), branch: branchEntries, through: ownCut.messageEntryIds.at(-1) });
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([review, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
			} finally {
				clearTimeout(timer);
			}
			gap = scanner.gap(session, branchEntries, ownCut.firstKeptEntryId);
			if (gap) {
				const extended = buildOwnCut(branchEntries, gap, available * .5, available * .5, estimateTokens);
				if (extended && extended.kept > ownCut.kept) ownCut = extended;
				gap = scanner.gap(session, branchEntries, ownCut.firstKeptEntryId);
			}
		}
		const reviewCursor = config.historyEnabled ? scanner.position(session, branchEntries) : undefined;
		const { messages: agentMessages, firstKeptEntryId, kept, keptTokensEst } = ownCut;
		lastStats = { summarized: agentMessages.length, kept, keptTokensEst };

		const sessionFile = ctx.sessionManager.getSessionFile();
		let messageIndices = new Map<string, number>();
		if (sessionFile) {
			try {
				messageIndices = loadMessageIndices(sessionFile);
			} catch {
				// Compaction still works without recall references when the session
				// file has not yet been persisted or cannot be read.
			}
		}
		// Normalize session messages directly so bash executions keep their command
		// and exit status. Unknown custom roles are ignored rather than mislabelled.
		const blocks = normalize(
			agentMessages,
			ownCut.messageEntryIds.map((id) => messageIndices.get(id) ?? -1),
		);
		const sections = buildSections(blocks, config);
		const sectionsJson = JSON.stringify(sections);
		const fresh = formatSummary(sectionsJson);

		const maxChars = Math.floor(4 * Math.min(budget(config.summaryTokens, 12000), available * .25));
		const { summary, nativeSummary, evidence } = composeMemory(
			branchEntries, firstKeptEntryId, preparation.previousSummary, fresh,
			config, maxChars, config.historyEnabled ? scanner.snapshot(ctx.sessionManager.getSessionId()) : undefined,
			messageIndices, Math.floor((available - keptTokensEst) * 4) - 8,
		);

		if (Math.ceil(summary.length / 4) + keptTokensEst >= available) {
			ctx.ui?.notify?.("context-controller: verbatim user history and recent messages exceed the usable context window. Compaction cancelled.", "error");
			return { cancel: true };
		}
		if (gap) ctx.ui?.notify?.("context-controller: some pending work exceeded the verbatim limit. Using native extraction while review remains pending.", "warning");
		lastCompactWasCc = isExplicit;

		return {
			compaction: {
				summary,
				firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {
					compactor: "context-controller",
					version: 4,
					reviewCursor,
					reviewGap: Boolean(gap),
					nativeSummary,
					evidence,
					sections: [...nativeSummary.matchAll(/^\[(.+?)\]/gm)]
							.map((m) => m[1])
							.filter((name) => SECTION_TITLES.has(name)),
					sourceMessageCount: agentMessages.length,
					previousSummaryUsed: Boolean(preparation.previousSummary),
					metrics: sections.metrics,
					previousMetrics: findPreviousMetrics(branchEntries),
				},
			},
		};
	}

	pi.on("session_compact", (event, ctx) => {
		if (!event.fromExtension) return;
		if (lastCompactWasCc) return;
		const stats = lastStats;
		if (!stats) return;
		setTimeout(() => {
			try {
				ctx?.ui?.notify?.(
					`context-controller: ${stats.summarized} source entries processed; tail kept ${stats.kept} (~${formatTokens(stats.keptTokensEst)} tok).`,
					"info",
				);
			} catch {}
		}, 500);
	});
};
