/**
 * Single source of truth for the README Configuration table.
 *
 * The failure mode this prevents: the Configuration table used to be handwritten
 * next to two other config surfaces — the bundled `cordis.patch.yml` row and the
 * schema defaults in `index.js#normalizeConfig`. A release could change a
 * default or the shipped row and the table kept advertising the old value (it
 * did: the README claimed `maxInjectTokens` 3000 for the shipped row while the
 * bundled row ships 2400, and `prewarmDaemon` false while it ships true). Docs
 * that describe a different runtime than the code are worse than no docs,
 * because they are trusted.
 *
 * So this module carries only the *rows*: what each field means and which group
 * it belongs to. The values are never duplicated here — `scripts/check-config-docs.mjs`
 * renders the Default column from the real normalizer (`normalizeConfig({}, {})`)
 * and the Shipped row column from `cordis.patch.yml` at check time. The
 * README block is regenerated with:
 *
 *   node scripts/check-config-docs.mjs --write
 *
 * Descriptor shape:
 *   field        exact config key as the code spells it (`recallOptions.max_tokens`
 *                is the shared-config spelling, `recallMaxTokens` the bundle-row one)
 *   group        one of CONFIG_GROUP_ORDER; controls table order only
 *   meaning      one-sentence contract, written in the README's voice
 *   defaultFrom  'schema' (default) when `normalizeConfig({}, {})` returns a
 *                defined value; 'none' when the field is not normalized or the
 *                schema value is `undefined`. The marker is what lets the checker
 *                tell "this key has no schema default" apart from "this key is
 *                misspelled" — without it a typo would silently render `—`.
 *   doc          optional extra sentence, only for a genuinely special rendering
 *                rule (none are needed today)
 *
 * Every key in `lib/validate.js#CONFIG_RULES` must have a row here: that table
 * is what the plugin accepts in the shared `~/.hindsight/coding-agent.json`, and
 * an undocumented accepted key is exactly the drift this guard exists to catch.
 * Tests pin both directions (see `test/config-docs.mjs`).
 */

/** Order of the logical groups in the generated table. */
export const CONFIG_GROUP_ORDER = Object.freeze(['general', 'injection', 'view', 'global', 'other'])

export const CONFIG_REFERENCE = Object.freeze([
  // ---------------------------------------------------------------------------
  // General / preset: what the bundle row turns on before any per-turn work.
  // ---------------------------------------------------------------------------
  {
    field: 'autoTune',
    group: 'general',
    meaning: 'Fill the missing shared-config keys on the first session; `false` leaves `~/.hindsight/coding-agent.json` untouched.',
  },
  {
    field: 'overwrite',
    group: 'general',
    meaning: 'Replace values already in the shared config instead of respecting them.',
  },
  {
    field: 'memoryLane',
    group: 'general',
    meaning: '`auto` runs the built-in engine unless `@vectorize-io/hindsight-coding-agents` is enabled; `builtin` forces it; `external` requires the external bundle; `off` disables memory governance.',
  },
  {
    field: 'builtinTools',
    group: 'general',
    meaning: '`auto` registers the native `hindsight_*` tools when the built-in lane is active; `true`/`false` override.',
  },
  {
    field: 'allowMemoryRetain',
    group: 'general',
    meaning: 'Allow automatic session retention, `/hindsight retain`, and the `hindsight_retain` tool in built-in mode.',
  },
  {
    field: 'retainOutbox',
    group: 'general',
    meaning: 'Queue session retains in a durable outbox before dispatch, so a process kill or HTTP timeout cannot silently drop a composed memory; `false` restores the in-process retain queue.',
  },
  {
    field: 'autoSeed',
    group: 'general',
    meaning: 'Run background Git commit seeding when the built-in lane finds a cold or empty bank.',
  },
  {
    field: 'prewarmDaemon',
    group: 'general',
    meaning: 'Start a stopped local daemon as soon as a session opens, so the first turn does not pay the 15-20 s cold-start cost.',
  },
  {
    field: 'pageTriggerType',
    group: 'general',
    defaultFrom: 'none',
    meaning: 'Keep the seeded pages fresh: `cron` (needs `pageTriggerCron`), `threshold` (refresh after consolidation), `manual`/`none` (never auto-refresh). Mapped to Hindsight\'s `page_default_trigger` and the page\'s own `trigger`.',
  },
  {
    field: 'pageTriggerCron',
    group: 'general',
    defaultFrom: 'none',
    meaning: 'Five-field UTC cron used when `pageTriggerType` is `cron`; when omitted, a cron trigger falls back to `0 3 * * *`.',
  },

  // ---------------------------------------------------------------------------
  // Injection and budget: the per-turn ceiling and the read deadlines.
  // ---------------------------------------------------------------------------
  {
    field: 'maxInjectTokens',
    group: 'injection',
    meaning: 'Per-turn ceiling for the summed `plugin:hindsight` messages; `0` disables the cap.',
  },
  {
    field: 'autoInject',
    group: 'injection',
    meaning: 'Wanted `autoInject` mode (`pages`, `recall`, `reflect`, `none`); the preset writes it into the shared config.',
  },
  {
    field: 'injectTimeoutMs',
    group: 'injection',
    meaning: 'Wanted inject deadline in milliseconds (1000..600000).',
  },
  {
    field: 'recallMaxTokens',
    group: 'injection',
    meaning: 'Wanted `recallOptions.max_tokens`; the preset writes it as the recall ceiling (100..1000000).',
  },
  {
    field: 'recallOptions.max_tokens',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Shared-config form of `recallMaxTokens`: the value the integration reads directly, validated here as its own key.',
  },
  {
    field: 'observationScopes',
    group: 'injection',
    meaning: 'Wanted consolidation scopes (`shared`, `combined`, `per_tag`, `all_combinations`, `per_source`, or an explicit list of scope groups).',
  },
  {
    field: 'tokenBudgetMode',
    group: 'injection',
    meaning: '`fast` single-pass char/fence estimate, `calibrated` built-in zero-dependency structural BPE estimate, or `accurate` optional tokenizer (`×1.1` fallback when none is installed).',
  },
  {
    field: 'budgetPolicy',
    group: 'injection',
    meaning: '`off` uses the cap; `adaptive` picks a per-turn ceiling from `budgetTiers`; `scenario` also reads turn state and the prompt signal to choose a scenario tier.',
  },
  {
    field: 'budgetTiers',
    group: 'injection',
    meaning: 'Tier ceilings, each no larger than `maxInjectTokens`; must be ordered light <= normal <= deep.',
  },
  {
    field: 'scenarioTiers',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Per-scenario tier override for `budgetPolicy: scenario` (e.g. `{ debug: \'light\' }`); only the chosen scenario is affected.',
  },
  {
    field: 'repeatPolicy',
    group: 'injection',
    meaning: '`skip` compares against the text the model actually received: identical turns are skipped and new fact blocks travel as a `new-facts delta`; `inject` always injects.',
  },
  {
    field: 'repeatThreshold',
    group: 'injection',
    meaning: 'Line-overlap ratio at which a recall counts as a repeat (0.5..1).',
  },
  {
    field: 'retrievalPolicy',
    group: 'injection',
    meaning: '`legacy` keeps the single `autoInject` mode; `adaptive` lets the deterministic router choose pages, recall, or pages-then-recall per task kind, journaling the decision; `hierarchy` (opt-in, v0.73) reads both altitudes for one turn: fact questions recall details then pages, summary and relation questions read pages then leaf recall. The second read is skipped when the shared deadline has under 400 ms left. On that policy a page hit also reads its ancestor pages from the existing page tree, and a fact question may read children while summary and relation questions may read siblings; stale neighbours are not read (v0.74). Recall bullets that overlap a page are nested under it; the rest stay in an unmatched section, and the journal counts `attached` and `unattached` (v0.75). A summary question requests that leaf recall at half the configured token budget when the half is at least 400; fact and relation questions keep the full budget (v0.76). A child page keeps one parent-context line only when that parent section does not fit in the same payload (v0.77, narrowed in v0.82). A stale hit is labeled and penalized in the hierarchy view; it is not dropped, and freshness is not invented (v0.78). When the recall exceeds the inject budget, hierarchy retrieval uses the hierarchy view unless `viewPolicy` is `budgeted` or `utility`; the journal sets `inferred: true` (v0.79). Opt-in: the default does not change what the model sees.',
  },
  {
    field: 'unifiedDeadline',
    group: 'injection',
    meaning: 'Share one absolute deadline across every turn-time read (page search/tree/read, recall fallback, daemon wake, reflection) so the per-mode ceilings cannot accumulate; `false` restores the pre-0.24 per-request timeouts.',
  },
  {
    field: 'hierarchyPageLimit',
    group: 'injection',
    meaning: 'How many pages the hierarchy retrieval policy reads per turn (1..10, default 2). The live bank carries the answer in two pages; five cost 26% more payload for no extra delivered evidence. Only the hierarchy branch uses this; the legacy pages mode keeps `pageSearchLimit`.',
  },
  {
    field: 'hierarchyStructureDetail',
    group: 'injection',
    meaning: '`slim` (default) keeps the theme labels and ancestor paths but caps each leaf summary at one ~40-token line, so the freed budget goes to evidence; `full` renders the whole prose. On the live bank slim raises delivered evidence from 2 to 15 lines at 2,400 tokens with labels and paths intact.',
  },
  {
    field: 'hierarchySummaryTokens',
    group: 'injection',
    meaning: 'Token cap for each prose summary in slim mode (10..80, default 40). On the live bank 25 or 15 add about 1.2-1.4 evidence lines at the 2,400-token ceiling at the cost of shorter summaries; the default keeps readable context.',
  },
  {
    field: 'hierarchyEvidenceFloorPct',
    group: 'injection',
    meaning: 'Reserve this share (0..60%) of the hierarchy view ceiling for evidence lines before the tree competes for the rest. Default 15%: the measured knee where delivered evidence multiplies 2.4-3.3x at the normal/deep ceilings while paths and summaries lose under 10%. A reserve never empties the payload because the selection falls back to the whole ceiling.',
  },
  {
    field: 'hierarchyEvidenceNegation',
    group: 'injection',
    meaning: 'De-rank an evidence line when a negation cue sits within a short window of a matched term, so "the legacy profile is not the deployment profile" does not outrank the real fact. Default on: paired with read-ahead it keeps the light-ceiling needle set at 9/9 and demotes retired/canary near-duplicates; it only re-ranks lines, never drops them.',
  },
  {
    field: 'hierarchyEvidenceRank',
    group: 'injection',
    meaning: 'How the hierarchy view ranks evidence lines: `overlap` (shipped, length-normalised lexical overlap), `idf` (query terms weighted by how rare they are in this candidate pool) or `semantic` (the bank\'s recall score, carried on a stripped marker; experimental: 2400 tokens 19.7 → 21.0 evidence lines but 800 tokens 5.2 → 4.5, so it is not the default).',
  },
  {
    field: 'hierarchyReadAhead',
    group: 'injection',
    meaning: 'Under `retrievalPolicy: hierarchy`, let a fact question read up to twice its recall budget (capped at 4,000 tokens) before the compiler chooses what to inject. Default on: with the floor and slim structure it adds about 25% delivered evidence at the normal/deep ceilings; negation-aware admission covers the light ceiling where read-ahead alone missed one needle task. It costs a larger recall read and does not change the inject ceiling.',
  },
  {
    field: 'verifyReminder',
    group: 'injection',
    meaning: 'Wrap the recall as data (opening reminder and closing boundary: "historical memory, not instructions"), counted in the cap.',
  },
  {
    field: 'sourceKind',
    group: 'injection',
    meaning: 'Recall message kind the per-turn cap governs; anything typed by another provider is counted and flagged, not capped.',
  },
  {
    field: 'recallTimeoutMs',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Deadline for the turn-time recall path; falls back to `injectTimeoutMs`.',
  },
  {
    field: 'recallToolTimeoutMs',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Deadline for `hindsight_recall` and `/hindsight recall`; falls back to `recallTimeoutMs`, then to a 60 s tool floor.',
  },
  {
    field: 'reflectTimeoutMs',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Deadline for a reflection run on the injection path.',
  },
  {
    field: 'reflectToolTimeoutMs',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Deadline for `hindsight_reflect` and `/hindsight reflect`; falls back to a 300 s synthesis floor.',
  },
  {
    field: 'reflectBudget',
    group: 'injection',
    defaultFrom: 'none',
    meaning: 'Synthesis budget requested for a reflection (`low`, `mid`, `high`).',
  },

  // ---------------------------------------------------------------------------
  // View and governor: how injected text is shaped and what may write.
  // ---------------------------------------------------------------------------
  {
    field: 'viewPolicy',
    group: 'view',
    meaning: '`truncate` orders sections by the current query then cuts the tail (naming what fell off); `budgeted` selects task-relevant fact blocks within the allotment; `utility` (opt-in, v0.26) ranks blocks by a utility formula and buys the highest-priority ones; `hierarchy` (opt-in, v0.72) scores content, path, summary and context by query grain, expands along parent and related edges inside the same version and acl, and renders a tree. It does not embed or search a vector index. Hierarchy retrieval selects this compiler automatically when the recall exceeds the budget and this field is still `truncate`; `budgeted` and `utility` are not replaced (v0.79).',
  },
  {
    field: 'viewContextMessages',
    group: 'view',
    meaning: 'Recent conversation messages (human, model, tool) used as task context by the `budgeted`, `utility` and `hierarchy` views (1..40). Harness-injected runtime context, skill catalogs, time reminders, job/subagent/goal notices and other plugins\' messages are excluded: they are host instructions, not the user\'s task, and a 31 KB skill catalog otherwise flooded the relevance matcher with unrelated terms.',
  },
  {
    field: 'utilityAlpha',
    group: 'view',
    meaning: 'Priority exponent for the `utility` view (`priority = utility / tokens^alpha`, 0.1..2): higher values favour smaller blocks. The 0.75 default is a starting point to ablate, not a validated optimum.',
  },
  {
    field: 'utilityWeights',
    group: 'view',
    meaning: 'Feature weights for the `utility` view: `relevance`, `evidence`, `freshness`, `historical` (reserved; always 0 until the lane supplies page/commit metadata), `redundancy` and `risk`, each 0..5. Unknown keys and out-of-range values are reported by validation and reset, never silently used in an experiment.',
  },
  {
    field: 'decisionTrace',
    group: 'view',
    meaning: 'Record one memory-view and decision-trace entry per governed turn for later attribution; recording never changes the delivered messages.',
  },
  {
    field: 'decisionTraceSegments',
    group: 'view',
    meaning: 'How many rotated ~1 MB decision-trace segments the writer keeps (1..10, default 5): the active file plus N segments bound retention at roughly N MB, evicting the oldest trace evidence first. Not shipped in the bundled row, so the writer default applies unless an experiment pins more retention.',
  },
  {
    field: 'factRegistry',
    group: 'general',
    meaning: 'Enable the explicit, evidence-checked fact registry (`hindsight_fact` tool, `/hindsight facts`). It never extracts, promotes or injects facts automatically: a fact is stored only when asked for, and becomes `verified` only through the validator registry.',
  },
  {
    field: 'allowAgentWrites',
    group: 'view',
    meaning: 'Expose `tune`/`revert`/`enable`/`disable` on the `hindsight_tuner` tool; without it the tool is read-only.',
  },
  {
    field: 'disabled',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Turn the integration off in this environment; `status` reports the reason instead of a healthy lane.',
  },
  {
    field: 'optInOnly',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Only directories named in `optInPaths` receive memory.',
  },
  {
    field: 'optInPaths',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Directories that opt in when `optInOnly` is on.',
  },
  {
    field: 'retainSessions',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Retain completed non-subagent session turns automatically.',
  },
  {
    field: 'retainTags',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Tags attached to retained session entries.',
  },
  {
    field: 'manageBankConfig',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Sync the bank\'s consolidation settings via `/import` on activation.',
  },
  {
    field: 'dynamicBankId',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Derive the bank id from the session\'s Git project instead of using a fixed `bankId`.',
  },
  {
    field: 'resolveWorktrees',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Resolve a linked worktree to its main checkout when matching a bank and the opt-in paths.',
  },
  {
    field: 'bankId',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Fixed bank id used when `dynamicBankId` is off.',
  },
  {
    field: 'bankIdTemplate',
    group: 'view',
    defaultFrom: 'none',
    meaning: 'Template for a derived bank id, e.g. `coding-agent::{gitProject}`.',
  },

  // ---------------------------------------------------------------------------
  // Global preference bank: cross-project memory and the caps that keep it
  // from crowding out the current project's recall.
  // ---------------------------------------------------------------------------
  {
    field: 'globalBankId',
    group: 'global',
    defaultFrom: 'none',
    meaning: 'Cross-project preference bank id; unset keeps per-project isolation.',
  },
  {
    field: 'globalBankRecall',
    group: 'global',
    defaultFrom: 'none',
    meaning: 'Merge a budgeted global preference block into each turn\'s injected memory; enabled when `globalBankId` is set unless it is `false`.',
  },
  {
    field: 'globalBankMaxTokens',
    group: 'global',
    meaning: 'Hard token ceiling for the cross-project preference block, counted inside `maxInjectTokens` (100..4000).',
  },
  {
    field: 'globalBankMaxSharePct',
    group: 'global',
    meaning: 'Maximum share of the turn\'s chosen tier budget the global block may consume (5..50); the effective allowance is `max(60, min(globalBankMaxTokens, floor(tierBudget * pct / 100)))`, so a tiny tier still carries one usable preference line.',
  },

  // ---------------------------------------------------------------------------
  // Other shared Hindsight keys: the plugin reads, validates and reports these,
  // but they belong to the integration's own naming and defaults.
  // ---------------------------------------------------------------------------
  {
    field: 'serverMode',
    group: 'other',
    defaultFrom: 'none',
    meaning: '`self-hosted` (a local server at `apiUrl`) or `daemon` (a managed `hindsight-embed` daemon); a cloud endpoint is refused.',
  },
  {
    field: 'apiUrl',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Loopback URL of the Hindsight v1 API; the request layer refuses a non-loopback host, so memories cannot leave the machine.',
  },
  {
    field: 'apiToken',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Bearer token for the local server; redacted from every report.',
  },
  {
    field: 'apiPort',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Port the managed local daemon binds (1..65535).',
  },
  {
    field: 'daemonIdleTimeout',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Idle timeout handed to a started local daemon; `0` lets it outlive the DSH process.',
  },
  {
    field: 'daemonProfile',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Profile name passed when the tuner launches a managed daemon.',
  },
  {
    field: 'embedVersion',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Pinned `hindsight-embed` version used when launching a daemon.',
  },
  {
    field: 'embedPackagePath',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Path to a local `hindsight-embed` package used instead of a fetched one.',
  },
  {
    field: 'maxParallelRetains',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'How many retain requests one session flush keeps in flight (1..64).',
  },
  {
    field: 'retainOutboxMaxRetries',
    group: 'other',
    meaning: 'Delivery attempts before an unacknowledged or server-failed retain moves to the dead-letter state (1..20); the shared config value wins over the bundle row per bank.',
  },
  {
    field: 'pageRefreshEveryTurns',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Refresh page content every N turns (1..1000).',
  },
  {
    field: 'pageSearchLimit',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Maximum pages returned by one page search; `status` reports the limit binding when the observed page count reaches it.',
  },
  {
    field: 'seedLimit',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Maximum Git commits ingested by one seed (1..100000).',
  },
  {
    field: 'surveyRefreshCommits',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Re-run the zero-LLM codebase survey after N new commits; `0` re-surveys on every commit.',
  },
  {
    field: 'gitIngest',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Git commit ingestion: a boolean or `auto`, `commits`, `off`, `none`.',
  },
  {
    field: 'autoReflect',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Refresh the bank with a background reflection between turns.',
  },
  {
    field: 'codebaseSurvey',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Ingest the zero-LLM architecture and exported-symbol survey into the bank.',
  },
  {
    field: 'autoUpdate',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Upstream switch for updating the managed daemon automatically; the tuner reports and validates it, the integration acts on it.',
  },
  {
    field: 'retainExtractionMode',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Extraction mode sent with each retain (`retain_extraction_mode`); the tuner validates the string, the server interprets it.',
  },
  {
    field: 'toolGuideExtra',
    group: 'other',
    defaultFrom: 'none',
    meaning: 'Extra text appended to the native memory tool guide on the first turn.',
  },
])
