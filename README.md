# context-controller — Session Compaction for Pi

The extension preserves user instructions, recent exchanges and selected discoveries across long-running [Pi](https://github.com/badlogic/pi-mono) sessions.

## What it does

1. **Keeps recent exchanges verbatim** even when a worker receives only one instruction. The cut respects tool call and result pairs.
2. **Extracts working state** — current user direction, explicit decisions and reasons, successful verification commands, next step, session goal, files & changes, commits, unresolved context, user preferences
3. **Deduplicates goals** — character trigram Jaccard similarity merges near-duplicate goals into a single entry with a `(refined Nx)` suffix
4. **Clusters error patterns** — normalizes error messages (strips file paths, line numbers, hex addresses, quoted values, bare digits) and deduplicates by normalized form with an `(occurred Nx)` suffix
5. **Builds a brief transcript** — prose truncated to a word budget, tool calls collapsed to one-liners, errors kept, thinking dropped, repeats collapsed
6. **Merges across compactions** — sticky sections dedup+cap, volatile sections (unresolved context) replaced fresh, union sections (files/commits) accumulate deduped
7. **Provides a recall tool** — `recall` searches the raw, untouched session JSONL so nothing is ever truly lost

### Long-running workers

**User instructions.** Each compaction reads every earlier user message from the active branch and preserves its full text in order. This includes whitespace and line endings. Images are represented by placeholders. Messages still in the live tail remain there. User text is outside the history budget. Derived history shrinks if space is tight. If the user text and live tail alone exceed the usable context window, compaction is cancelled with a warning.

**Working memory.** Pi’s `compaction.keepRecentTokens` sets the target (20,000 by default), capped at 35% of the window after reserved tokens. The extension respects Pi’s prepared cut when safe and keeps tool exchanges together. A single exchange may use up to 50% of the usable window. A larger exchange goes through the native extractor with no verbatim tail. Token counts are estimates, roughly four characters per token for text.

**Historical memory.** The background model ranks short assistant passages by importance. It reviews earlier selections alongside new passages and retains only critical discoveries and information needed to continue. The extension accepts only numbered source passages, deduplicates them and enforces `historyTokens` in rank order. Selected excerpts can use up to 75% of the derived summary budget. Native sections and the brief transcript use the remaining space. The native extractor handles tool results as before and drops thinking. There is no additional tool for workers to call.

### Background selection

The selector always uses `rapture/rapture` for **additional billable requests**. If Rapture is unavailable, the extension skips the scan and continues compaction with saved selections and native extraction. Set `historyEnabled` to `false` to disable requests. An empty legacy `historyModel` setting migrates to disabled. Rapture receives the full user assignment and subsequent user messages on the active branch as context for ranking. Only assistant prose and non-redacted plaintext thinking passages are numbered and eligible for selection. All of these inputs may contain sensitive workspace information. Selected passages are stored verbatim in compaction details and can appear in the summary. Redacted blocks, signatures, tool arguments, tool results and image data are excluded. Eligible passages may quote those sources.

In interactive Pi sessions, the footer shows **Memory review ongoing** while Rapture reviews passages. It clears when queued reviews finish, fail or are cancelled.

Pi emits `turn_end` after each assistant response and tool batch, including multiple cycles under one user instruction. At that event the extension checks whether another **16,000 estimated conversation tokens** have accumulated. The count includes tool calls and results. Each interval ends at a message boundary and excess tokens count toward the next interval. Empty intervals skip inference. Only one request runs at a time per extension instance. New work queues behind it.

Rapture receives the mission, existing memory and new excerpts. It returns an extractive update such as `{"remove":[1],"add":[3]}`. The two arrays use separate zero-based indices for existing memory and new excerpts. Empty arrays preserve everything. Invalid updates leave the last successful selection and review position intact. Each review can admit up to 1,500 estimated tokens within the 8,000-token default total. The model cannot insert free-form text.

The 20,000-token default working window gives a nominal 4,000-token overlap. If the proposed cut would discard unreviewed passages, the extension requests a catch-up review and waits up to two seconds. If still behind, it extends the verbatim tail up to half the usable window while keeping tool exchanges intact. If a gap remains, it warns, records `reviewGap` in compaction details and falls back to native extraction for that region. Otherwise compaction does not wait.

Each compaction saves the reviewed position, interval remainder and selected passages. Passages still in the live tail are displayed only after leaving it. A late review can affect a later compaction. Requests time out after 30 seconds. After failure, normal checks pause for 30 seconds and a compaction with a gap can retry sooner. A restart can repeat reviews completed after the last saved compaction.

### Working-state sections

- **Current Direction** keeps the last substantive user instruction in the compacted portion. A fresh direction replaces the previous one when summaries merge. The live tail after the compaction cut remains verbatim and has priority.
- **Decisions** keeps assistant lines explicitly marked `Decision:` or `Decided:`. An immediately following `Reason:` or `Because:` line stays with the decision.
- **Verified Outcomes** records successful test, build, lint, and check commands reported by Pi's tool results. A later edit or failed bash result invalidates earlier verification in the same pass; a later compaction with file changes invalidates verification carried from an earlier pass.
- **Next Step** keeps an assistant line marked `Next:`, `Next step:`, or `Remaining:` until a later user instruction or tool action. When no explicit step remains and a blocker exists, it suggests investigating that blocker. A fresh next step replaces the earlier one.
- **User Preferences** replaces an earlier preference on a recognized topic only when the newer instruction explicitly says `instead`, `actually`, `from now on`, or `switch to`. Otherwise both remain. Arbitrary preference conflicts may still need review through `recall`.

## Improvements over pi-vcc

| Feature | pi-vcc | context-controller |
|---------|--------|-------|
| Configurable caps | Hardcoded | All limits in config file |
| Unresolved context | Flags anything matching "fail/broken" | Resolution-aware: suppresses blockers that were later fixed |
| Goal/pref false positives | Basic regex | Hardened corpus-tested patterns (rejects code, URLs, box-drawing, command templates) |
| Core logic | TypeScript | C++ via N-API (faster, deterministic) |
| Goal deduplication | None | Trigram Jaccard similarity with `(refined Nx)` suffix |
| Error clustering | None | Normalizes paths/hex/quotes/digits, deduplicates with `(occurred Nx)` suffix |

## Installation

context-controller is already in your extensions directory. It replaces the default Pi compactor by default — on each auto-compaction you'll see a dialog asking how to proceed.

The core logic is a native N-API addon that must be compiled before use. `npm install`
builds it automatically (via the `install` script); to rebuild manually run `npm run rebuild`.
If the addon is missing, compaction and `recall` will report `native addon not loaded`.

## Development

```sh
npm install        # installs deps and builds the native addon
npm run rebuild    # recompile native/ after editing the C++ sources
npm test           # run the deterministic test suite
```

## Terminal status

When context-controller asks how to compact a session, Pi reports the open
selection dialog as `blocked` with `kind=question` via OSC 7501 (Pi 1.1+).

## First-run dialog

When auto-compaction triggers, context-controller shows:

```
┌─ context-controller ────────────────────────────────────────┐
│ Compact with algorithmic summary?              │
│                                                │
│ →  Yes — use context-controller                             │
│     Don't compact yet                          │
│     Use LLM-based compaction                   │
│                                                │
│ ↑↓ navigate  •  enter confirm  •  esc cancel   │
└────────────────────────────────────────────────┘
```

- **Yes — use context-controller** → uses the extension’s memory and native extraction
- **Don't compact yet** → cancels compaction, context stays as-is
- **Use LLM-based compaction** → falls through to Pi's default LLM compactor

To skip this dialog after choosing once, set `skipConfirmation: true` in config.

To use context-controller on-demand without overriding auto-compaction, use `/context-controller` (no dialog).

## Configuration

Config file: `~/.pi/agent/context-controller-config.json` (auto-created with defaults on first run).

| Key | Default | Description |
|-----|---------|-------------|
| `summaryTokens` | `12000` | Estimated cap for derived history, limited to 25% of usable context |
| `historyTokens` | `8000` | Estimated token budget for selected discoveries |
| `historyEnabled` | `true` | Enable background selection with `rapture/rapture` |
| `overrideDefaultCompaction` | `true` | Handle all compactions (auto + `/compact`) |
| `skipConfirmation` | `false` | Skip the 3-choice dialog on auto-compaction |
| `truncateUserWords` | `256` | Max words for user prose in brief transcript |
| `truncateAssistantWords` | `200` | Max words for assistant prose in brief transcript |
| `briefMaxLines` | `120` | Max total lines in brief transcript before capping |
| `toolCallsPerTurn` | `8` | Max tool-call one-liners kept per assistant turn (tail kept) |
| `filesPerCategory` | `10` | Max files listed per category (Modified/Created/Read) |
| `maxGoals` | `8` | Max session goal lines |
| `maxPreferences` | `15` | Max user preference lines |
| `maxCommits` | `8` | Max commit lines |
| `maxOutstandingContext` | `5` | Max outstanding context items |
| `maxGoalChars` | `200` | Max chars per goal line |
| `maxPreferenceChars` | `200` | Max chars per preference line |
| `maxOutstandingChars` | `150` | Max chars per outstanding context item |
| `bashCommandCap` | `120` | Max chars for bash command in brief |
| `toolErrorLineCap` | `150` | Max chars for tool error first line |
| `correlationDepth` | `2` | How many blocks ahead to scan when pairing a tool call with its result |
| `dependencyWindow` | `10` | Sliding window of recent reads used to infer file dependencies before a write |
| `goalDedupThreshold` | `0.7` | Jaccard similarity threshold for goal deduplication (0.0–1.0; set < 0 to disable) |
| `recallMaxSessions` | `10` | Max persisted sessions loaded per recall; the current session is always included and local sessions take precedence in global mode |
| `recallMaxHits` | `100` | Max ranked hits kept before recall pagination |

## Session health metrics

Each compaction records metrics in its `details`, alongside `previousMetrics` from
the compaction before it, so the trend across compactions survives:

| Field | Meaning |
|-------|---------|
| `goalCoverage` | Share of user messages that contributed a goal line |
| `errorResolutionRate` | Blockers resolved / blockers found |
| `toolSuccessRate` | Successful tool results / all tool results |
| `compressionRatio` | Share of the raw input the brief transcript saved: `1 - briefChars / rawChars`, or `0.0` when it saved nothing |
| `rawChars` | Characters in the summarised input |
| `briefChars` | Characters in the brief transcript |

`compressionRatio` is clamped at `0.0` because a brief can legitimately be larger
than a very small input (a three-message tail with one failing command, for
example). The two absolute fields make a `0.0` unambiguous rather than suspicious.

## Recall Workflow

The `recall` tool is the safety net that makes aggressive compaction safe. Raw session history is always retrievable.

### As the LLM (via tool call)

```
recall(query: "authentication bug fix")
recall(query: "git commit", page: 2)
recall(query: "hook|inject")           # safe pattern alternative
recall(expand: [5, 12, 23])            # get full content of specific entries
recall(query: "build error", scope: "all")  # search off-lineage branches too
recall(query: "auth bug", historyScope: "global")
recall(expand: ["01a1f107:12"])       # expand an entry from another session
```

### As the user (via slash command)

```
/context-controller-recall authentication bug fix
/context-controller-recall git commit page:2
/context-controller-recall scope:all                   # show recent from all branches
/context-controller-recall history:global              # search all Pi sessions, local first
/context-controller-recall auth bug history:global page:2
```

### Key behaviors

- **No query** → shows the 25 most recent entries across the selected history pool
- **Multi-word query** → BM25-ranked, paginated (5 per page). Terms match at
  token boundaries and as prefixes: `lean` does not match `clean`, while
  `blueprint` matches `blueprints`.
- **Pattern query** supports case-insensitive literal alternatives (`hook|inject`)
  and one `.*` wildcard between nonempty literal spans (`fail.*build`) per
  alternative. Other regex syntax is searched literally. This bounded matcher
  avoids regex backtracking stalls and ranks matches on the same BM25 scale.
- **`expand: [indices]`** → returns full untruncated content for specified entry indices
  (indices match the `#N` shown in search results and the recent view). Numeric
  indices resolve in the current session. A string such as `"01a1f107:12"` expands
  entry 12 from the session whose short ID is `01a1f107`. Combines with `query`:
  the ranked search page is returned first, then the expanded entries.
  Unknown indices are named instead of dropped silently
- **`scope: "all"`** → includes off-lineage branches within each selected session
  (default is each session's active lineage only)
- **`historyScope: "local"`** (default) → searches persisted sessions whose header
  cwd matches the current cwd. The current session is always included. The newest
  `recallMaxSessions` sessions are loaded
- **`historyScope: "global"`** → searches all Pi session histories. Current-cwd
  sessions take precedence in the pool, then other sessions by modification time.
  The same session cap applies
- **Session provenance** → hits from the current session keep `#N`; hits from other
  sessions show `#<shortSessionId>:N`, and expanded entries keep the same reference
- **Pagination** clamps out-of-range pages to the last page and caps total hits at
  `recallMaxHits`

## Noise filtering

Tool calls and results from Pi bookkeeping tools are dropped before extraction:
`todo`, `recall`, and every MCP server tool (registered as `mcp__<server>__<tool>`).
Tools that carry durable signal (`read`, `edit`, `write`, `bash`, `grep`, `find`,
`ls`) are kept: Files And Changes, Commits, and the brief-transcript one-liners are
built from them.
