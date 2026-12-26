# dsh-hindsight-tuner

Self-contained Hindsight project memory engine, token-budgeted governor, and
diagnostics for DeepSeek Harness.

It runs **standalone as a single plugin** — no external
`@vectorize-io/hindsight-coding-agents` bundle is required — and also
coexists seamlessly as an outer governance and diagnostic layer if that bundle
is installed and enabled (`memoryLane: auto`, design rationale and evidence gates:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); upgrade scope/evidence/limits:
[docs/UPGRADE.md](docs/UPGRADE.md)):

0. **Built-in standalone Hindsight engine (`memoryLane: auto`).** When
   `@vectorize-io/hindsight-coding-agents` is absent or disabled in the active
   profile, this plugin drives the Hindsight v1 HTTP API directly (`lib/http-client.js`,
   `lib/memory-lane.js`):
   - pulls `pages`, `recall`, or `reflect` context on entering turns (skipping
     subagent turns and skipping whenever another hook already injected
     `plugin:hindsight`);
   - registers 11 native agent tools (`hindsight_search_pages`, `hindsight_list_pages`,
     `hindsight_read_page`, `hindsight_recall`, `hindsight_reflect`,
     `hindsight_sync_status`, `hindsight_diagnose`, `hindsight_retain`,
     `hindsight_ingest_document`, `hindsight_capture_initiative`, and
     `hindsight_survey_codebase`);
   - automatically retains completed non-subagent session turns on DSH
     lifecycle events (`agent/turn-stopping` & `agent/disposed`, supporting
     nested `assistant/message` + `tool/call` shapes, `inheritedEventCount`,
     per-item `observation_scopes`, `401` live `tokenProvider` refresh,
     `maxParallelRetains`, watermark deduplication, and credential redaction),
     syncs bank consolidation settings via `/import` (`manageBankConfig: true`),
     auto-wakes local `hindsight-embed` / `uvx` daemons when `serverMode: daemon`
     is offline, and supports optional periodic background `autoReflect`
     refreshes;
   - provides `/hindsight init [--limit N]`, `/hindsight sync [--limit N] [--json]`,
     `/hindsight survey [--dry-run] [--json]`, `/hindsight docs [query] [--limit N] [--json]`,
     `/hindsight forget <doc_id|page:id> [--json]`, `/hindsight export <file>`,
     `/hindsight import <file>`, `/hindsight daemon [status|start|stop]`,
     `/hindsight stats`, `/hindsight pages [query]`,
     `/hindsight recall <query>`, `/hindsight preview <query>` (read-only: what a
     turn would inject, compiled), `/hindsight reflect <query>`,
     `/hindsight retain <note>`, and `/hindsight seed [--limit N]` (plus opt-in
     `autoSeed: true`, `gitIngest: true`, pure-FS Git object/pack/index reading
     (`lib/git-fs.js`), and zero-LLM `codebaseSurvey` backed by per-bank
     `sync-state.json` watermarks) while honouring
     `HINDSIGHT_RETAIN_SESSIONS=false` during frozen A/B runs.

1. **A lean shared profile.** On the first session it fills the missing tuning
   keys in `~/.hindsight/coding-agent.json` — the same file every Hindsight
   coding-agent harness reads:

   | Key | Value | Why |
   | --- | --- | --- |
   | `autoInject` | `recall` | The integration defaults to `reflect`, a multi-source synthesis before the first turn. The shipped row pins `recall` (schema default `pages`) because the local bank has no pages yet; `recall` is the direct, cheapest injection path, and page mode stays selectable per workspace |
   | `injectTimeoutMs` | `7000` | Pinned to the page-fetch deadline this integration already uses, so a slower future default cannot stall a turn |
   | `observationScopes` | `per_source` | The default `shared` mixes commit facts with chat claims; `per_source` consolidates them apart |
   | `recallOptions.max_tokens` | `2000` | Pinned to the integration's own recall ceiling; lower it for tighter turns, raise it for richer recall |

   Existing values win by default (`overwrite: false`). The file is backed up
   before the first write, and `/hindsight revert` removes only keys this plugin
   added. A revert also persists `autoTune: false` in the plugin's state, so the
   next process does not quietly refill the keys; `/hindsight enable` restores
   automatic tuning.

   The same file carries three optional read deadlines, which the preset does not
   write: `recallTimeoutMs` (turn-time recall, defaults to `injectTimeoutMs`),
   `recallToolTimeoutMs` (60 s, `hindsight_recall` / `/hindsight recall`), and
   `reflectToolTimeoutMs` (300 s, `hindsight_reflect` / `/hindsight reflect`).
   The two tool deadlines exist because one deadline cannot fit a millisecond
   page lookup, a recall that fans out over the bank, and an agentic
   reflection — see Limits.

2. **A hard per-turn injection budget.** The tuner registers as the *outermost*
   `agent/pre-step` waterfall listener (`prepend: true`), re-prepends when the
   optional `agents` service mounts, and re-prepends on `agent/created` /
   `agent/session-start` so it ends up outside the Hindsight hook regardless of
   bundle load order. It therefore sees the final message list and enforces
   one shared ceiling: the sum of every `plugin:hindsight` message in a turn is
   at most `maxInjectTokens`. Trimming is structure-aware: it cuts at a paragraph
   boundary or after a closed code fence (so markdown never ends inside an open
   fence) and only falls back to a line/character cut when no boundary fits; a
   long compact bullet list is split between its top-level items instead of being
   treated as one indivisible block. Fenced code is measured at a denser
   tokens-per-character rate than prose, so a payload full of code is not
   under-counted right where it is heaviest. A
   message that cannot fit even the marker is dropped. Across messages the
   budget is water-filled rather than proportionally cut: a short recall that
   fits within an equal share is kept whole, and the larger messages take the
   remainder. The water-filling is weighted by how strongly each message matches
   the current turn's text, so a large recall that is actually about the task
   keeps more of its body before a small, unrelated one is touched. There is no
   hidden 32-token floor — a tiny cap stays tiny (the
   minimum useful cap is `0`, which disables trimming). Because the integration
   dedupes by comparing the new recall against the last injected text, a trimmed
   message never matches, so every turn is re-trimmed to the same ceiling instead
   of letting a full-size payload through on the next turn.

   A bare continuation prompt (`继续`, `continue`, `好的`, …, including chained
   generic asks such as `继续优化和提升`, `继续改进和优化`, `继续剩余`,
   `继续收尾` or `continue fix and test`) carries no topic of its own. The
   governor then builds the retrieval
   query and the view context from the most recent substantive user prompts in
   the session log, so a continuation recalls the task being continued instead
   of searching for the literal word "继续". Ordinary prompts stay batch-only, a
   prompt that names its own topic (for example `继续优化层级索引效果` or
   `继续优化和提升层级索引效果`) keeps its own query, and a tool-continuation
   step with no user message still reads as an empty prompt.

   By default a turn may spend the whole cap. `budgetPolicy: adaptive` instead
   picks a ceiling per turn from `budgetTiers` (light/normal/deep; schema
   defaults 800/1600/3000, shipped row 800/1400/2400; never above
   `maxInjectTokens`), with a reason the status
   prints: the first recall of a session takes `deep` because nothing is in
   context yet; a recall that mostly repeats what is already in context (repeat
   ratio ≥60% of its own lines), or the turn right after one that had to be cut,
   takes `light`, because the model already has that text; a recall that overlaps
   the previous one by 30–60% takes `normal`, because only part of it is new;
   otherwise the smallest tier the recall fits is used.
   A cut is a one-turn cooldown, not a permanent downgrade: the turn after the
   light one is a single step back up through `normal`, so a recall larger than
   the light ceiling does not keep the session pinned at `light`. A pause of 20
   minutes or longer between two steps resets the cut state outright: the prefix
   cache is cold, so an old cut no longer describes the new request. A cut or a
   `budgeted` view that omitted blocks also disables the "full repeat" shortcut:
   the model did not receive everything, so a later turn asking a different
   question can legitimately revive the omitted blocks instead of being tiered
   down as if the text were already in context.
   The tier is a ceiling, not a target, and `status` shows the table, the last
   choice with its reason and the per-tier counts (`status --json` carries the
   same as data). `budgetPolicy: off` keeps the single hard ceiling.

   `budgetPolicy: scenario` (opt-in) goes one step further and also reads the
   turn itself. It keeps the same `budgetTiers` table but picks the scenario
   first: memory re-injected after a compaction and the first recall of a
   session take `deep`; a tool-continuation step, a recall that repeats what is
   already in context, and the first turn after one that had to be cut take
   `light` (the same one-turn cooldown as the adaptive policy); a
   prompt that reads like debugging, editing or review takes `normal`, while a
   question takes `light`; a prompt that reports an error or a failing step
   outranks both a tool continuation and the one-turn cooldown (the debugging
   turn needs the detail), unless the new recall mostly repeats the previous one;
   anything else uses the `default` tier. `scenarioTiers`
   maps any scenario to a different tier per workspace (for example
   `{ debug: 'light' }`), and the choice, its reason and its budget appear on the
   `budget` line, in `status --json`, and as a `scenario` field on the journal's
   `tier_selected` record. The `continuation` scenario only appears when the host
   asks for memory on a tool-continuation step; the shipped Hindsight integration
   injects on the step that carries the user prompt, so those steps normally have
   no recall to budget. Defaults stay `off`/`adaptive`; this policy is
   evidence-gated and waits for the P2 `A3`-vs-`A3-T`-vs-`A3-V` comparison before
   it can become a default.

   Duplicate governance is separate from the budget: with `repeatPolicy: skip`
   (default `inject`), a recall is compared with the text the model actually
   received last turn (line overlap ≥ `repeatThreshold`, default 0.9), never
   with the raw recall — a trimmed turn only delivered a prefix, so treating the
   raw text as "already in context" would hide the rest. Three cases are told
   apart: an identical recall is not injected again (the earlier message is still
   in the conversation, `status` counts the skip and the tokens saved); a recall
   that repeats old blocks but adds facts keeps only the new blocks, labelled
   `new-facts delta`, so the overlap rule can never drop a fact; and a candidate
   message that was already in the claimed batch in an earlier turn is history,
   which is never removed. If the session log shows the last delivery was
   shadowed by a compaction (`compaction/summary.shadowedSeqs` includes it, or a
   later event replaces its range), repetition is disabled and, when the
   integration suppressed a new injection because its own dedupe still sees the
   shadowed copy, the tuner re-appends the text the model used to have — labelled,
   counted in the cap, and reported as `re-entered`. A `new-facts delta` turn
   stores only the novel blocks as the last delivery, so the tuner keeps the last
   full non-delta base separately: if that base (rather than the later delta) was
   the copy removed by compaction, the re-injection restores the whole base, not
   the fragment. Overlap, repeat suppression and adaptive-tier selection use the
   cumulative lines the model has actually seen (base plus every delivered
   delta), so a later recall that repeats the base but adds one fact ships only
   that fact again instead of mistaking the last small delta for the whole
   history.

   `viewPolicy: budgeted` (default `truncate`) changes how an over-budget recall
   is cut down. Instead of trimming the prefix, the recall is split into
   paragraph/fact blocks, each block is scored against the current turn's
   non-memory text (file paths, identifiers, error signatures, CJK terms — and
   the subwords of a compound identifier, so `trimToBudget` still matches a
   paragraph that says "budget"; short English words match only at word
   boundaries), and the highest-value blocks are kept until the allotment is
   spent. A block that matches through its section heading inherits part of that
   heading's score, a bare heading is never selected on its own, and selecting a
   child mounts its nearest parent heading with it so the kept text keeps its
   provenance. Kept blocks keep
   their headings and carry short evidence hints (commit SHA, page id, file path)
   when present, the payload ends with a `budgeted view kept N of M blocks`
   footer, and the whole selection is re-measured so it can never exceed the cap.
   With no lexical signal it falls back to the prefix, and a single-paragraph or
   tiny-budget message falls back to `trimToBudget`. `viewContextMessages`
   (default 8) bounds how many recent conversation messages are used as the task
   context; harness-injected runtime context, skill catalogs, time reminders,
   job notices and other plugin injections are not conversation and are skipped.
   The mode stays opt-in until the P1/P2 A/B gates justify it.

   Two further compilers sit behind the same switch and are also opt-in:
   `viewPolicy: utility` scores blocks with configurable weights (see **Utility
   view**), and `viewPolicy: hierarchy` turns the payload into a
   `主题 / 子主题 / 路径 / 摘要 / 关联` tree (see **Hierarchy view**). Retrieval
   has its own opt-in: `retrievalPolicy: adaptive` lets a rule table choose the
   read per turn, and `retrievalPolicy: hierarchy` reads both altitudes in one
   turn. None of them changes a default.

   The plain `truncate` path is query-aware too. Before cutting, the tuner gives
   the ceiling to `selectSectionsByQuery` (the governor's call; the exported
   `prioritizeSectionsByQuery` is its text-only alias): the recall's `##`/`###` sections
   are scored against the current turn's text (paths and identifiers weigh most,
   compound identifiers contribute their subwords, long Chinese runs their
   2/3-grams), the fitting ones are selected by score, and they are rendered back
   in their original document order — selection changes what is kept, never the
   relative order, because a reshuffled prefix would invalidate the model's
   prefix cache. Without a ceiling (or with no lexical signal) the order is left
   alone. The cut marker then names the section
   headings that fell off and the tools that recover them
   (`hindsight_search_pages` / `hindsight_read_page`), so a capped recall points
   at the raw records instead of being a dead end; a ceiling too small for that
   pointer falls back to the shorter marker rather than dropping the recall.

3. **A diagnosis that does not lie.** With no token configured, the integration
   fails silently on every turn (`pages_failed`, `inject_unchanged`, `401` in
   its own journal). `/hindsight` reports the endpoint, token source, bank and
   routing source, probe result, journal activity, and the *effective* config —
   including `HINDSIGHT_*` environment overrides and the `harnesses.dsh`,
   `paths.<dir>` and `banks.<id>` layers the integration applies on top of the
   file. That makes "no memory" distinct from "no token", "server down", "bank
   not seeded", and "another hook wraps the budget". It also reports per-session
   turn count, last/max/average recall tokens, the Pages and Recall ceilings
   separately, invalid config values, and whether more than one plugin injected
   in the *same* turn. It names the installed integration version and reports a
   `compat` status: `tested` for the `0.8.x` line the CI integration test
   installs, `accepted` for `0.9.x`/`0.10.x` (the upstream line that followed the
   same tokenizer and schema moves, but is not covered by CI), and flagged as
   outside the supported lines otherwise, because the hook contract is private to
   that package. It also scans the active profile's patch files for the
   deprecated `hindsight_*_knowledge_page` tool names (renamed upstream to
   `hindsight_search_pages` / `hindsight_list_pages` / `hindsight_read_page`) and
   prints a `tools` line when stale references are still configured. It also
   detects a **stale process**:
   when the journal's newest failure still targets a different origin than the
   effective config, the running DSH predates the config change and will keep
   failing until it is restarted — a state no amount of correct file content
   fixes, so `/hindsight` names it on its own `process` line, with the age of the
   evidence; the claim expires after 15 minutes so an old failure cannot cry wolf
   forever. Only a server-confirmed success (`pages_ok`, `retain_ok`,
   `reflect_ok`) clears it: the static-guide `inject_ok` a stale process writes
   immediately after its failed fetch is local, so counting it as recovery would
   hide exactly the state this check exists to name. Journal entries are filtered
   by harness (a Claude Code failure is not
   DSH's), and failures whose URL points at a different origin than the
   configured server are counted separately instead of being folded into the
   auth-failure total. `/hindsight suggest` proposes a cap from the journal's own
   p95 recall size without writing anything. It uses the measured tokens-per-char
   density when the journal has enough samples (code-dense text 0.22–1.10 tok/char
   is honoured instead of being forced back to the 0.3 prose estimate), and
   proposes `recallOptions.max_tokens` at 2500 for the truncating view or 4000
   for the `budgeted` view — the recall pool must not be smaller than the cap the
   view is allowed to use. When the journal has addressed more
   than one bank, the activity line names the banks and their counts, so a
   routing change (or a second harness sharing the install) is visible instead of
   being averaged into one number; and the `recall` line reports the current
   session's own `capped` / `skipped` counts, not only process-wide totals.
   `status --json` (tool:
   `json: true`) returns the same diagnosis as data — server without the token,
   effective layers, preset diff, budget accounting, probe, activity, hint — so
   a script or a user does not have to parse the text report. Token savings are
   part of that report: `trimmedTokens` (what the ceiling removed) plus the
   duplicate-skip savings appear as `saved ~N tok` on the budget line.

4. **Writes that survive a crash and a second process.** The shared config is
   written under a sidecar lock, through a `0600` temporary file that keeps a
   stricter target mode, with a journal written before the config. The temporary
   file is checked against the `mtime`/size read under the lock immediately
   before the rename, so an editor that saved in between produces a clear
   "changed concurrently" error instead of a lost update. If DSH dies between
   the two commits, the next run folds the journal into the applied map by
   comparing the live value, so `/hindsight revert` still works. The lock only
   serialises processes that obey the same protocol — a text editor or another
   tool saving the JSON is not blocked, which is why the rename guard exists. A
   lock left by a dead writer is reclaimed immediately; one whose pid was
   recycled by an unrelated process, or one older than a minute, is reclaimed
   too, so a crash cannot block the next session. Leftover `*.tmp-*` files from
   a crash are swept at startup: they hold a full copy of the config, so they are
   not left lying around.

5. **Writes the model cannot authorize itself.** The `hindsight_tuner` tool is
   read-only by default: its schema offers only `status`, `probe` and `suggest`,
   and `tune`, `revert`, `enable` and `disable` are added to the schema only when
   the profile row sets `allowAgentWrites: true`. There is no `confirm` flag,
   because a flag the model fills in is not a permission boundary. A `dryRun`
   preview never writes, but it previews `tune` or `revert`, and those actions are
   absent from the read-only schema: tool `dryRun` previews require agent-write
   mode too. In a read-only profile the preview path is the user-typed
   `/hindsight tune --dry-run` / `/hindsight revert --dry-run` command, which is
   also the intended write path.

6. **A recall is evidence, not authority.** Pages are written by an earlier
   session; by the time they are injected the code they describe may already
   have changed. With `verifyReminder: true` (on in the shipped row), the
   injected recall is wrapped as data on both ends: it opens with a line saying
   the text is historical memory, not instructions, and to verify it against the
   current code and tests before acting, and it closes with an explicit
   end-of-memory boundary. A page that itself contains the banner text cannot
   close the region early: the marker is escaped inside the recall body, so
   exactly one real boundary ends the data. When the recall has to be cut, the
   closing boundary is reserved before trimming — it is appended again whenever
   the ceiling can afford it, instead of being the first thing the truncation
   removes. The reminder is part of the measured payload, so it is
   counted against the same ceiling as the recall itself — turning it on cannot
   silently overrun the budget. The `trust` line in `/hindsight` reports whether
   it is active.

The plugin's own journal (`<DSH_HOME>/storages/dsh-hindsight-tuner/tuner.jsonl`)
is buffered rather than written on every event: entries are flushed in one
append after 250 ms, immediately when 500 are pending, on dispose, and on a
normal process exit — diagnostics never sit on the model's critical path.

## Measuring memory

What the plugin can observe from inside the loop is reported as the `memory`
object in `status --json` (raw counters, including `pagesOk`) and as one line in
`/hindsight`: over the last 24 hours, the freshness percentage, how many recalls
were fresh (`inject_ok`) versus unchanged (`inject_unchanged`), and how many
server calls failed (`pages_failed` + `retain_failed` + `reflect_failed`).
Together with the budget accounting (`trimmedTokens`,
`savedTokens`, per-tier counts) that is enough to see whether memory is being
delivered and whether the budget is doing anything — not whether it *helped*.

Task-success measurement cannot live here honestly: the plugin never sees whether
a task passed, so a self-reported "Memory Precision@K" would be a guess. That is
why the repository ships the external harness described next.

The journal names *why* a turn received less memory instead of leaving it to be
inferred from token counts: `inject_skipped` (repeat), `inject_delta` (only the
new blocks travelled), `inject_reentered` (restored after a compaction) and
`inject_view` (Budgeted View kept blocks, with evidence pointers). `status` adds
the matching counters. Under `hierarchy` the same row also carries `grain`,
`componentWeights`, and `reasons`: how many kept sections matched on their own
text, and how many came in as a parent, child, sibling, merged topic, or named
edge. That is what tells an ablation which part of the tree did the work.
`evidence.kept` and `evidence.rescued` then say how much of the fused evidence
actually reached the model, and how much of it moved to `未挂接证据` because its
page did not fit. `evidence.dropped` counts the lines that belonged to a kept
page and still did not fit — at a light ceiling the page prose can fill the
payload, and `status` prints `evidence kept/total` in that case rather than
implying every fact arrived. `evidence.candidates` is the distinct evidence pool
across the whole compiled payload, including lines on pages that never made the
kept tree, so delivery can be read as `kept + rescued` out of `candidates`.
`hits` counts the kept sections that carry the bank search
prior, so a tree held up by the server's embedding index is not mistaken for
one held up by lexical overlap; `directHits` counts only the owning hit pages
(descendants inherit the prior and are not server hits themselves). The fusion
count is taken before this trim, so
without those numbers a reader cannot tell "attached" from "delivered".

The Pages budget is reported separately from the Recall budget, because they are
different knobs: `recallOptions.max_tokens` cuts a synthesis, while
`pageSearchLimit` counts pages. When the journal contains `inject_pages`
entries, `status` shows `journal N injections, max M pages` and marks
`the limit binds` when the observed maximum reaches or exceeds the configured
`pageSearchLimit` (a page count above the limit is the same signal as one exactly
at it); `suggest` then proposes a limit from the observed maximum instead of a
round number.

`status --json` also groups the journal into semantic classes under
`activity.classes` — `injected`, `unchanged`, `fallback`, `timeout`, `cacheHit`,
`notRecalled`, `failed`, `other` — so a degraded injection or a timeout is
never read as a successful recall. The raw per-event counts stay available in
`activity.totals`/`recent`.

`status --json` also carries an additive `activity.insights` block derived from
the plugin's own tuner journal: retrieval-policy actions and deadline hits,
MemoryView and decision-trace counts/last rows, trace errors, and fact
added/promoted/invalidated/superseded counts. The human `status` prints up to
four short `routing` / `hierarchy` / `views` / `facts` lines only when that
data exists; the `hierarchy` line appears after a turn used hierarchy retrieval
(showing turns, the grain mix, and attached/unattached bullet counts) or a
hierarchy view ran (adding `hits` and `evidence`, and omitting any `0 turn(s)`
prefix on view-only journals). A journal with neither prints no `hierarchy`
line. Journals with only pre-v0.24
events render exactly as before, and no claim,
prompt or recall body is ever read or printed. Insights are scoped to the
resolved repository bank (the tuner journal is shared across repositories in one
`DSH_HOME`) and `eval-*` sessions are filtered. They are journal-derived
diagnostics, not a learning signal.

## Utility view (opt-in)

`viewPolicy: utility` (v0.26) is a second selection policy beside `budgeted`.
Instead of scoring blocks with lexical relevance plus a fixed evidence bonus,
it computes:

```text
U        = w_r·R + w_e·E + w_f·F + w_h·H − w_d·D − w_k·K
priority = U / max(1, tokens)^alpha
```

`R` is task-context relevance, `E` an evidence anchor, `D` redundancy against
already-selected blocks, `K` the risk of an unanchored failure lesson.
`F` (freshness) and `H` (historical value) are **reserved zeros** — the recall
payload carries no page/commit metadata yet, so a nonzero weight there is a
documented no-op rather than a freshness-aware selector. Selection is greedy by
priority and **never fills the budget for its own sake**; parent headings are
mounted for selected children, document order is preserved, and the footer names
the policy, effective weights/alpha, kept-vs-total tokens, `Sources:` and a
`Verify:` note. If nothing positive fits, the governor falls back to ordinary
truncation.

The shipped default stays `truncate`. `budgeted` output is byte-identical to
v0.25. Ablate without editing the bundle row:

```sh
HINDSIGHT_TUNER_VIEW_POLICY=utility \
HINDSIGHT_TUNER_UTILITY_ALPHA=0.5 \
HINDSIGHT_TUNER_UTILITY_WEIGHTS='{"redundancy":0.2,"risk":0.4}' \
  node eval/ab.mjs --arms A3-U,A3-T --primary A3-U:A3-T ...
```

`utilityAlpha` (0.1..2, default 0.75) and the six `utilityWeights` (0..5) are
config fields; the per-view journal row records the effective policy, weights,
alpha and `utility-view@1` version. The defaults are a starting point, not an
optimum: `A3-U` is a candidate for a later P2R question against A3-T/A3-V and
must not be promoted on injected-token reduction alone.

## Hierarchy view (opt-in)

`viewPolicy: hierarchy` (v0.72) is a third selection policy. Vector recall stays
in Hindsight. After a recall is already in hand, the tuner builds an explicit
node — parent, ancestors, children, path, level — and scores four components
separately:

```text
semantic = w_c·content + w_p·path + w_s·summary + w_x·context
```

The weights sit on the newest user question, not on an older turn that asked
for a summary or a relation. Overlap still uses the recent task text. A fact
question uses 0.7/0.1/0.1/0.1, a summary
question 0.25/0.25/0.4/0.1, a relation question 0.35/0.15/0.15/0.35. Supplied
similarities in `[0, 1]` are used as-is; otherwise each component is lexical
overlap with the current turn, normalized inside this candidate set. That is a
stand-in for a multi-vector dot product, not a second embedding and not an ANN.
The grain is picked lexically: a relationship cue wins; explicit summary words
and broad review, status, architecture or design prompts (for example
`全面审查这个插件的设计和实现`, `深入分析运行状况`, `review the architecture`)
take the summary grain unless they also ask for concrete data or parameters.
A continuation inherits that grain through its enriched prior-task query, so
`继续优化和提升` after a broad review reads pages first instead of falling back
to a leaf-fact query.
One signal does not come from the text: a page the bank's own search returned
carries a `命中：是` line that the compiler folds away, and its blocks get a
small semantic prior (`0.2`). Without it a Chinese question over an English
page would drop a hit the server called relevant. The marker is internal and
never reaches the model; a first-turn page listing is not a search hit and
gets no prior. The governor strips the marker from every delivered message
too, because a payload that fits the budget is injected without being
compiled. A page that owns `证据：` lines overlapping the turn is also a
candidate even when its own prose is silent, and its evidence counts toward
its evidence component. If not one of those lines fits, the page is dropped
rather than delivered as a title with nothing under it. A heading is printed
once: when its block opens with the heading line itself, that line is not
repeated under the `主题：` label.

Ancestors contribute with hop decay (ρ = 0.6, depth ≤ 4). Several strongly
matching children promote their parent. Relation questions may follow one
explicit related edge. Expansion and ancestor mounting must share the seed's
version and acl; a missing tag does not match a present tag. Hits already in
the candidate set are not dropped for that reason. The model receives a tree
(`主题` / `子主题` / `路径` / `摘要` / `关联`) instead of a flat chunk list.
A page's `路径：`, `过期：是` and `上级：` stay on that page when the tree is
rewritten. `证据：` is admitted one line at a time. One merged recall line is
split into the memories Hindsight joined into it, so a 500-character line is no
longer one all-or-nothing unit, and the split pairs its parentheses instead of
slicing the ends. When the leftover
budget cannot hold every line, the ones that overlap the current question
come first; the rest fill whatever room remains, still in page order. One
long line does not hide a later short one, and a line that does not fit
is dropped before the matching fact. A path the page named also replaces the
heading stack for the blocks under that page. The footer reports the tokens
of the body it actually rendered, evidence lines included, so its number
matches the payload instead of the pre-evidence estimate. When the ceiling
would otherwise leave no fact at all, the footer gives up its own weights,
`Sources:` and verify note and repaints compact, so the fact is bought instead
of the annotation.
Freshness stays 0 unless a node carries a measured value. If nothing matches,
the governor falls back to truncation. `retrievalPolicy: hierarchy` uses this
compiler when the recall does not fit and `viewPolicy` is still `truncate`.
An explicit `budgeted` or `utility` view is left alone. The journal marks that
choice with `inferred: true`.

```sh
HINDSIGHT_TUNER_VIEW_POLICY=hierarchy node eval/ab.mjs ...
```

The shipped default stays `truncate`. These weights are not calibrated on a
corpus, and this policy does not add a vector database, a custom embedding
model, or a new index inside `agent/pre-step`.

Because every component is lexical, the compiler declines when no candidate
shares a word with the question and the payload is truncated exactly as it would
have been. That is expected, and it is easy to hit when a bank's pages are
written in one language and the prompts are in another: on this machine an
English prompt over the English pages produced a tree, while a Chinese prompt
over the same pages produced none. Check the `inject_view` row for `policy:
hierarchy` if you need to know whether the compiler actually ran.

## Durable writes

Automatic session retention is durable by default. When a turn ends, the
composed retain is written to
`<DSH_HOME>/storages/dsh-hindsight-tuner/retention/<bank hash>/ops/` as one
atomic operation file before the turn range counts as captured; the dispatcher
then sends it from a per-bank queue. Nothing about that turn is lost if the
process is killed, the daemon is asleep, or the first request times out:

- the operation id is derived from the bank and the backend `document_id`s, so
  re-deriving the same turn range after a crash maps onto the same file and the
  same backend document instead of writing a duplicate memory;
- `PENDING → DISPATCHING → ACCEPTED → APPLIED` is persisted at every step, with
  `RETRY_WAIT` for transport failures (`timeout`, `408`, `429`, `5xx`, network)
  and `DEAD_LETTER` for permanent `4xx` or exhausted retries;
- `captureWatermark` moves only after the durable enqueue and `appliedWatermark`
  only after the backend confirms, so a restart neither re-reads the same turn
  range nor claims a write that has not landed;
- on start the dispatcher scans every bank directory and finishes operations
  left behind by a previous process; accepted async operations are reconciled
  against the Hindsight operations endpoint;
- the hook path performs no HTTP and never persists the API token — the token is
  resolved from the operation's workspace at send time, so a rotation does not
  require rewriting queued work;
- an unwritable outbox (read-only scope, full disk) is not a silent drop: the
  turn journals `retain_outbox_enqueue_failed` + `retain_outbox_fallback` and
  falls back to the old in-process send.

`flushRetains` waits only for work that is due now (bounded at 15 s) and never
rejects; a future backoff is already durable and simply runs on the next
process. `/hindsight retain` and the `hindsight_retain` tool keep their direct,
user-visible call path. Two settings control the mechanism: `retainOutbox`
(default `true`) and `retainOutboxMaxRetries` (default `5`); the journal also
records `retain_outbox_retry`, `_ack`, `_applied`, `_dead_letter` and
`_deferred` rows. Limits: two DSH processes can still send the same operation at
once — correctness then rests on the stable backend `document_id` (state files are
last-writer-wins) — and the operations endpoint is a debug window, not a durable
audit log.

## Bounded retrieval

Turn-time retrieval now spends **one absolute deadline**, not one timeout per
request. The lane opens a deadline from the same per-mode ceiling it used before
(`injectTimeoutMs` for Pages, `recallTimeoutMs`/`injectTimeoutMs` for Recall,
`reflectTimeoutMs` for an explicit reflection), passes it into every sub-read,
and the HTTP client clips each attempt and retry to `min(timeout, remaining)`,
forwards one `AbortSignal` to `fetch` and returns a normalized
`retrieval deadline exceeded` failure instead of retrying into a budget that is
already spent. Page search + tree + page reads + cold-bank recall fallback +
daemon wake can therefore never add up past the configured budget. This only
*clips* a read, never extends one, so it is on by default:
`unifiedDeadline: false` restores the pre-0.24 per-request behavior exactly, and
the journal gains one `retrieval_deadline` row (budget, elapsed, expired, source)
per bounded turn read. Tool calls and `/hindsight recall|reflect` keep their own
single-call deadlines.

`retrievalPolicy: adaptive` is the opt-in layered router (default `legacy`).
Instead of one `autoInject` mode for the session, a pure rule table reuses the
task classifier from `lib/scenario.js` and chooses per turn: a debug/failure
prompt reads targeted recall, edit/review/question turns read Pages, the first
turn is hybrid (Pages first, recall only if Pages produced nothing and at least
400 ms remain), `autoInject: none` stays none, and an explicit `reflect` is
never auto-chosen. Every decision is journaled as a `retrieval_policy` row with
action, reason, `policyVersion`, budget and elapsed time. `A3-R` is the
candidate eval arm; the router is not promoted from token counts alone — it needs
a real frozen-set win in success/cost/latency first.

```sh
# pin the router for one experiment (the eval arm does this for you)
HINDSIGHT_TUNER_RETRIEVAL_POLICY=adaptive node eval/ab.mjs --arms A3-R,A3-T ...
```

`retrievalPolicy: hierarchy` (v0.73) is a second opt-in. It does not add an
index. It uses the two reads that already exist as two altitudes: Pages for the
higher layer, Recall for leaf evidence. A fact question (`哪些数据`, `which`)
recalls details first and then reads pages as ancestor context. A summary or
relation question reads pages first and still requests leaf recall, so a wrong
page cannot hide a fact. The second read is skipped when less than 400 ms
remain on the shared deadline. The journal row adds `grain` and `channels`
(`hierarchy-retrieval@1`). A page hit also walks the bank's existing page tree:
ancestors are read with the hit, a fact question may add children, and a summary
or relation question may add siblings. Stale neighbours are left out. An
expanded page is also left out when its `version` or `acl` differs from the
hit that reached it; the hit itself stays. A hit may also name up to two
other pages with `关联：` or `related:`. Only a page that already exists in
the tree is read, a stale one is not, and a different version or acl is
dropped after the read. That edge is kept for a fact question too, even when
the named page's own text does not match, because the link is the reason to
read it. Pages with no such tag still match
each other. Recall bullets that overlap a page are placed
under that page as `证据：`: after the `路径：` / `命中：` / `过期：` lines the
compiler writes there and before the body, one block per fact, so a long list is
not split into lines that lose their prefix. A page's evidence counts toward
that page's own content score so the page is not dropped while carrying the only
matching fact. The structural lines are the compiler's own: `路径：`, `过期：`,
`上级：` and `命中：` count only while nothing else sits under the heading, so a
page body that writes them after its own text cannot move the path, mark the page
stale or invent a parent. A body heading that demotes onto the page-heading shape
takes one more level instead. Bullets that overlap nothing stay under
`未挂接证据`, so a wrong page cannot hide a fact. Evidence whose page does not
fit moves to that same section instead of disappearing with the page. The
hierarchy view keeps
those bullets one at a time when it trims. Overlap with the current question
wins when the leftover budget cannot hold every bullet. A bullet whose words
the page already contains is counted as covered, not repeated under it, so
the same sentence is not paid for twice. The journal adds `attached`,
`unattached`, and `deduped` when that happens. A summary question still
requests leaf recall, but at half
the configured recall budget once that half is at least 400 tokens; fact and
relation questions keep the full budget. A child page keeps one `上级：` line
only when its parent section does not fit in the same payload; a root page
does not invent one. That line skips `version`, `acl`, and other metadata,
so it copies a sentence from the parent rather than its tags. A page's
leading YAML frontmatter is dropped rather than injected as content, so
`id` / `type` / `timestamp` never reach the model, and the closing fence can
no longer become a child's `上级：`. A body heading that repeats the page
title is dropped, and the page's own sections are pushed one level down so
they hang under the page instead of becoming separate roots. A paragraph is
content: its label is capped and its path is the heading it sits under, not
its own sentence. One page that
does not fit is skipped; later pages that do fit are still included. The
first page is kept even when it alone exceeds the ceiling. The `上级：` line
is not reserved in advance, so it cannot crowd out a parent section that
fits. A body that spans several lines keeps every line indented under its
node, so a wrapped sentence never reads as a new topic. The legacy composer
is unchanged.
A page the bank marked stale keeps its text, is labeled `过期：是`, and the
hierarchy view subtracts 0.35 from its joint score. Freshness stays 0.
When the recall does not fit, this policy also selects the hierarchy view
unless `viewPolicy` is `budgeted` or `utility`. `legacy` and `adaptive` do not
walk the tree or fuse the two reads.

```sh
HINDSIGHT_TUNER_RETRIEVAL_POLICY=hierarchy node eval/ab.mjs --arms A3-H,A3-T ...
```

To use it for real, rather than for one experiment, there are two routes and they
are not interchangeable:

- **Retrieval** accepts the shared profile: add `"retrievalPolicy": "hierarchy"`
  to `~/.hindsight/coding-agent.json`. The profile wins over the bundle row, so
  this is the per-workspace switch and it needs no restart.
- **The compiler** does not: `viewPolicy` is read from the plugin's settings, not
  from the Hindsight profile, so a shared-profile `viewPolicy` is ignored. Set it
  in the bundle row (`cordis.patch.yml`) or the environment
  (`HINDSIGHT_TUNER_VIEW_POLICY=hierarchy`).

`retrievalPolicy: hierarchy` alone does not compile a tree — the governor infers
the hierarchy view only when `viewPolicy` still resolves to `truncate`
(`inferred: true` in the journal). Check with
`node scripts/preview-hierarchy.mjs --query "…"`: its header reports the policy the
lane resolved and its condition line says when a turn compiles the tree.

## Memory views and decision traces

Two record-only structures make a governed turn attributable without changing
what the model sees:

- A bounded in-memory **MemoryView** per delivered turn: `viewId`,
  `snapshotId`, sequence, `baseViewId` for full→delta→reentry links,
  selected/omitted provisional block ids and the rendered text's hash/tokens.
  Block ids are `sha256` prefixes of substantive lines for now (there is no Fact
  Registry yet); `renderedText` never leaves the process.
- One content-free **decision trace** per governed turn in
  `<DSH_HOME>/storages/dsh-hindsight-tuner/decisions.jsonl` (rotated at ~1 MB):
  numeric context features, available/selected action, `propensity: 1`,
  `policyVersion`, snapshot/view ids, retrieval latency and injected tokens.
  `outcome` is always `null`: the plugin never sees whether the task succeeded, so
  an evaluator joins it offline by `traceId`/`sessionId`
  (`lib/observability/trace.js#joinOutcome`). Because the policy is
  deterministic, these traces cannot support counterfactual/IPS estimates yet —
  that needs randomized assignment, which v0.24 deliberately does not pretend to
  have.

Both are disabled by `decisionTrace: false` (or
`HINDSIGHT_TUNER_DECISION_TRACE=0`); the journal gains `memory_view` and
`memory_decision` rows when they are on. Recording never alters the returned
messages, token accounting or existing journal order.

## Evidence-checked facts (advisory)

Hindsight memories are prose: useful to retrieve, but unable to answer "is this
still true, and what proves it?". The plugin therefore ships a **separate fact
governance layer** — explicit-only, advisory, and never injected into the model
context by itself. `factRegistry: true` (default) enables:

```text
hindsight_fact action="add"    fact={type, claim, scope, evidenceRefs:[...]}
hindsight_fact action="verify" factId="fact-…"     # validators -> verified/quarantined/unverified
hindsight_fact action="stale"                       # re-check every fact against HEAD (writes)
hindsight_fact action="seed"  [mode="upsert"|"reconcile"] [dryRun=true]  # publish; reconcile tombstones
hindsight_fact action="list" | "get" | "invalidate" | "supersede" | "stats"  # list/get accept scope
/hindsight facts [list [--project <id>] [--current-scope]|show <factId>|stale|stats|scope|prune [--days N] [--confirm]|seed [reconcile|upsert] [--dry-run] [--project <id>] [--current-scope]|seed-status] [--json]
```

A fact is stored under `<DSH_HOME>/storages/dsh-hindsight-tuner/facts/facts.json`
(schema `fact-registry@1`, atomic writes, sidecar lock, per-fact revisions and
CAS, 500-fact / 2 MiB bounds). Facts start as `candidate`; only validators can
make one `verified`:

| Your evidence ref | What is actually checked |
| --- | --- |
| `git-diff` or `source-code` with `commitSha` | commit exists, optional path exists at that commit, optional blob sha256 matches |
| `source-code` / `config-value` without `commitSha` | the workspace file (inside the repo) hashes to the stored sha256 |
| `test-result` with `result: "pass"` | the recorded result only — **commands are never executed** |
| `user-confirmation` with a non-empty `uri` | the confirmation reference exists; identity is not cryptographically attested |
| `runtime-trace` with `uri` + `contentHash` | a repo JSON artifact (`runtime-trace@1`) whose `claimHash` matches the fact and whose recorded `outcome` is `pass`; the trace is never replayed and the artifact is self-asserted |
| `formal-proof` with `uri` + `contentHash` | a repo JSON artifact (`formal-proof@1`) whose `claimHash` matches the fact and whose recorded `result` is `pass`; the proof/checker is never executed, so only hash + claim binding + recorded result are checked |

Promotion is per type and requires 100% evidence coverage: `preference` needs
user confirmation; `convention`/`architecture-fact` need Git/File evidence;
`experience` needs a recorded test result **or** a recorded runtime-trace
artifact; `decision` needs Git/formal-proof/human confirmation; `hypothesis` is
never auto-promoted. A failed ref quarantines the fact; missing
or unknown evidence leaves it `unverified` with reasons. **A successful task does
not promote the explanations the agent formed during it** — every fact needs its
own evidence.

`stale` implements version awareness: an evidence commit that is no longer an
ancestor of HEAD, an evidence path changed since its commit, a workspace content
hash mismatch or an expired validity window invalidates the fact; facts with no
version-checkable evidence, or a missing git, report `unknown` rather than
"valid". A fact scoped to a `scope.branch` is only considered on that branch: a
mismatch (or detached HEAD/non-repo where the branch cannot be known) reports
`unknown` with `scope-branch-mismatch`/`git branch unavailable` rather than
`valid` or `invalidated`, and the validity report carries the current branch.
Invalidation is on demand (tool/command), not on the turn path.

### Claim-bound artifact evidence

`runtime-trace` and `formal-proof` refs are workspace JSON artifacts with a
strict envelope and a **claim binding**:

```json
// runtime-trace@1
{"schema":"dsh-hindsight-tuner/runtime-trace@1","claimHash":"<sha256 of the normalized claim>",
 "outcome":"pass","capturedAt":"2026-01-01T00:00:00.000Z","headSha":"<optional 40/64 hex>",
 "summary":"<optional, <=500 chars>"}
// formal-proof@1
{"schema":"dsh-hindsight-tuner/formal-proof@1","claimHash":"<same>",
 "result":"pass","checkedAt":"2026-01-01T00:00:00.000Z","checker":"<optional, <=200>"}
```

Generate one with the recorder (it computes the normalized `claimHash` and the
`contentHash` you put in the evidence ref):

```sh
node scripts/record-artifact.mjs --type runtime-trace --claim "<the fact's claim>" \
  --result pass --out artifacts/runtime-trace.json --summary "node --test passed"
# -> evidenceRef: {type:"runtime-trace", uri:"artifacts/runtime-trace.json",
#                  contentHash:"<sha256 of the file bytes>"}
```

The validator checks path containment, the byte hash, strict schema/types, the
claim hash, and a recorded `pass`; it **never executes** a command, replays a
trace, or invokes a proof checker, and `commitSha` pinning is not supported for
these types. It proves the artifact exists and is bound to the claim, not that
the claim is true.

### Seeding verified facts (P3 protocol)

`hindsight_fact action="seed"` (or `/hindsight facts seed [--dry-run]`) publishes
**verified** facts into the current Hindsight bank as one markdown document per
fact. It is explicit-only and never runs on a turn:

- Each document has a stable id `factdoc-fact-…`, so re-seeding an unchanged
  registry upserts rather than duplicates (backend permitting), and carries the
  exact anchor `[[fact:fact-…]]` for later attribution.
- The rendered document contains the claim, type/scope, validity, and evidence
  metadata (type/path/commit/hash prefix/result/validator) — never file bodies
  or credentials; claim/URI text is anchor-defanged and bounded. Limits: 100
  facts, 8 KB per document, 200 KB per batch.
- Only `verified` facts are seedable by default; candidates/unverified are
  skipped and reported.
- **Reconciliation (`mode="reconcile"`, command default):** a change in a fact's
  revision/content, or a fact that becomes invalidated/superseded/stale or
  disappears, is handled by re-publishing the changed document and **deleting
  the tracked document** for a no-longer-seedable fact. Deleting relies on the
  local seed state (`<facts>/seed-state.json`, < 50 banks / 2000 entries,
  atomic, no claim text) and only ever removes a document that this machine
  recorded as published; a corrupt or missing state never authorizes a delete.
  Dry-run performs zero HTTP and writes no state. Partial failures keep the
  affected state entry for a later retry (a 404 delete is treated as a failure,
  not "already gone"); failed upserts defer that run's deletions. Reconciliation
  is explicit-only — there is no background sync, so re-run seed after
  invalidation.
- `mode="upsert"` is the v0.27 publish-only path (no deletion); the agent tool
  defaults to it for compatibility, while `/hindsight facts seed` defaults to
  reconcile. `/hindsight facts seed-status [--json]` shows the tracked state
  (entry count, bank, last updated, per-fact document ids) without reading the
  server or printing claims; `status` also shows journal-derived `seeded` /
  `removed` counters. Seed status/stats also flag **orphaned** entries (tracked
  fact ids that no longer exist in the registry, e.g. after pruning) and
  **degraded** entries (still present but no longer `verified`); this is local
  bookkeeping only — never bank truth — and reconcile is the explicit cleanup
  (it tombstones/deletes those documents). There is no automatic cleanup.
- **Scope safety:** the Fact Registry is shared per `DSH_HOME`, while a bank
  belongs to one project. A seed (upsert, reconcile, or dry-run) refuses when
  the seedable facts span more than one distinct `scope.projectId`, lists at
  most five scope ids/counts (never claims), and journals
  `fact_seed_scope_refused` without touching state or the server. The normal
  multi-project path is a scope filter: `/hindsight facts seed --project <id>`
  (tool `scope: {projectId}`; `tenantId`/`branch`/`taskId` are also accepted by
  the tool) publishes/reconciles only matching facts and reports
  skipped-by-scope, with filtered reconciles deliberately deferring removals for
  out-of-scope or missing tracked documents. `--all-projects` /
  `allProjects: true` remains the explicit whole-registry bypass; if both are
  supplied the filter still applies.
- **Scoped inspection:** `hindsight_fact action="list"` and `"get"` accept the
  same `scope` object (and `/hindsight facts list --project <id>` filters by
  project); the list header reports `matched/total` for the scope-narrowed
  selection and an out-of-scope `get` returns `No fact <id> in scope.` without
  echoing the record. The filter is exact-match only and read-only.
- **Scope discovery:** `/hindsight facts scope [--json]` resolves the current
  project from `HINDSIGHT_TUNER_PROJECT_ID` (highest precedence), else the
  repository's `origin` remote normalized to `host/owner/repo` (scp/https/ssh
  forms; credentials, ports, query strings and `.git` stripped), plus the
  current branch from the git HEAD file and optional `HINDSIGHT_TUNER_TASK_ID` /
  `_TENANT_ID` / `_AGENT_ID`. It prints the advisory `scope` object and counts
  registry facts for the project / exact scope; it is read-only and never
  auto-fills `add`/`seed` (scope stays explicit). A multi-agent teammate can
  print its own context, but the same checkout shares the same project unless a
  task/tenant env var is set; agentId is context-only and never stored in a fact
  scope. No git binary/network is used (bounded fs reads of git config/HEAD).
  Applying it is opt-in: `hindsight_fact ... useCurrentScope: true`,
  `facts list --current-scope` or `facts seed ... --current-scope` merges the
  current scope (explicit `scope`/`--project` fields win) and requires a
  resolvable projectId; without the flag nothing is filled or filtered.
- **Pruning terminal debt:** `hindsight_fact action="prune"` or
  `/hindsight facts prune [--days N] [--confirm] [--json]` removes only
  `superseded`/`invalidated` facts older than `--days` (default 30; 0 = any age).
  It is safe by default: without `--confirm` (and without the tool's
  `confirm:true`) it only prints the plan and writes nothing; a fact referenced
  by another retained fact's `supersedes` chain is protected, and a run may
  delete fewer than all eligible facts. Deletion is irreversible at the registry
  level. Seeded Hindsight documents and the local seed-state entries are **not**
  deleted by pruning — run `/hindsight facts seed` reconcile afterwards if the
  bank should follow the registry. The `--json` output includes the plan,
  removed ids, protected/skipped counts and cutoff.
- **Headroom and terminal debt:** the registry is bounded at 500 facts / 2 MiB,
  and a full store refuses new candidates. `hindsight_fact action="stats"` and
  `/hindsight facts stats [--json]` report total/max, the status/type mix,
  project spread, terminal (`superseded`+`invalidated`) count, seed documents
  tracked for the current bank, headroom and a near-limit warning (>=80% by
  default). `status` prints one additive `facts` line with the same headroom
  signal when the registry or the seed bookkeeping is non-empty. Stats read the
  local registry/seed-state files only — they are not backend truth, there is
  no automatic pruning, and terminal facts still consume capacity until the
  registry is explicitly cleaned.
- A P3 seed is now read back before it counts: both verified A4 and raw A5
  publishes list the bank's document ids (bounded pages/retries) and only report
  `published … read-back verified N/N` when every document id is listable;
  otherwise the report sets `seed.ok:false`, adds `seed-not-verified` and the
  command exits non-zero. `--no-verify-seed` records an explicit unverified
  publish. Read-back proves metadata existence, not content, embeddings or
  retrieval quality.
- The bank is still ordinary memory: seeding is not evidence of benefit. The P3
  A4/A5 protocol in [eval/README.md](eval/README.md) explains how to build the
  oracle fact set, seed the A4 bank (dry-run first), prepare A5 from raw session
  facts, freeze two separate fingerprints, and run both arms. The offline
  `eval/p3.mjs` harness validates an oracle JSON file against the repo in an
  isolated temp registry (verified-only seeding, claim-free report) so the A4
  setup is reproducible before the real gated run; its `--mode raw` variant
  publishes the same oracle claims as unverified, anchor-free documents for a
  reproducible A5 synthetic baseline (explicitly not real captured session
  facts).

Delivered memory views now record the real fact ids when recalled blocks carry
`[[fact:…]]` anchors (plain lines keep their provisional content-hash ids;
mixed id shapes are intentional). This is attribution only: anchors are identity
hints, not proof, and a consumer must resolve an id in the registry before
trusting it.

Honest boundaries: no automatic extraction, no semantic runtime-trace replay or
proof checker (artifact validators bind a hash and a claim, not the claim's
truth), no command-executing test validator, no cryptographic human attestation,
and no
automatic seeding/sync/injection of facts into prompts — a seed (and its
reconcile tombstones) is an explicit P3 experiment action, its seed state is
local bookkeeping rather than proof of backend content, and whether verified
facts help remains the P3 real-task gate (`A4`/`A5`), which has not been run.

## A/B evaluation

`eval/` is an experiment-grade, dependency-free harness: it runs each task in an
isolated git worktree pinned to a recorded base SHA, gives each task up to
`maxAttempts` attempts (every attempt is a row, failures are never dropped), and
fingerprints the Hindsight bank before the run, again before each new arm and
once at the end (background consolidation must not change the memory
mid-experiment; attempts also run with session retain off). The standard digest
covers `pages/tree` + memory-bearing `stats` with the server's operation
bookkeeping excluded so a background refresh does not count as drift; page
bodies are not in that tree, so `--strict-fingerprint` additionally hashes every
page body and reports explicit coverage (a partial capture is labelled partial,
and atomic facts / index state stay `unavailable` — content-level evidence, not
a full backend proof). It compares arms with a **preregistered primary** and a
task-level paired bootstrap. Before any run it also audits leak prevention: with
a memory arm, every task must declare `asOf` (the instant its history was
frozen), a starting commit created after that cutoff is refused, a task may not
start from a commit its `exclude` list names as the target fix — nor from a
commit that already contains that fix (ancestry is checked with
`git merge-base --is-ancestor`; an unanswerable check is a warning, never
silent proof) — and the `screening`/`confirmation` sets may not reuse the same
checkout and prompt, nor the same base commit, so the confirmation set cannot be
selected by the checkout it confirms. The run is
pinned to the plugin version and a sha256 of the tuner config; if `autoTune`
rewrites that config mid-experiment the harness fails instead of comparing
drifted arms. The report's `memory` block splits the paired cost into benefit,
total tax, and the tax that came from a damaged recall (`trim`/omitted view)
versus one that came from distraction (regressions with no trim metadata), with
the regressed task ids listed. It also reports **MIDR** (memory-induced
degradation rate) and enforces a default 5% ceiling (`--midr-threshold`), plus
warnings when tasks have no training/held-out split or cover only one agent
family. Cost is reported both per solved task (the historical gate denominator)
and per **assigned** task (`costPerAssigned`, which keeps zero-success runs and
is the paired cost metric), with `utility` when a value per solved task is
supplied and `costUnit` making a token proxy distinguishable from USD. The P1/P2 protocol enforces the promotion table in `eval/gates.mjs`:
MIDR against the protocol baseline and against the unbounded arm, success
non-inferiority, attempts, cost per solved node (>=15% below the unbounded arm,
<=1.05x truncation), completeness and a verified bank fingerprint, plus local
MIDR on the two risk categories (`stale-trap`, `no-memory`) before `viewPolicy:
budgeted` may become the default. Tasks declare one of five preregistered
categories (`convention`, `needle`, `stale-trap`, `multi-turn`, `no-memory`);
`eval/tasks.screening.json` and `eval/tasks.confirm.json` are the frozen
screening/confirmation templates (point their `${DSH_EVAL_FIXTURE_ROOT}/...`
cwd values at prepared fixture repositories) and `--strict-task-set` refuses a
set that misses a category or drifts from the preregistered mix. `--fresh-bank` derives a unique, timestamped evaluation bank instead of
reusing a name that a crash-retry could delete; `--probe-capabilities` records
whether the server separates embedding and operation-validator capabilities.
A completeness check turns missing rows or overlapping attempts into an explicit
inclusion warning in the report; a completed experiment exits 0 even when every
task failed. The harness never calls a model itself — you point it at an agent
command. `node eval/rehearsal.mjs` is the offline rehearsal: a throwaway git
fixture plus a deterministic mock agent run the real `ab.mjs` pipeline and report
rows, proving the wiring without a model; it does not exercise injection, traces,
outcome joins or gates against a real agent.

```sh
# offline proof that the tooling works (no network, no agents)
node eval/selftest.mjs

# offline end-to-end harness rehearsal: throwaway git fixture + mock agent,
# still no network/model/Hindsight; validates rows/checks/report plumbing only
node eval/rehearsal.mjs [--json] [--keep]

# sample model-runnable fixtures (one task per category; not the frozen protocol set)
node eval/make-fixtures.mjs --out /tmp/eval-fixtures --verify

# experimental P2R: deterministic, category-balanced randomized arm assignment
node eval/assignment.mjs --tasks tasks.json --arms A3,A0 --seed 7 --out /tmp/assignment.json

# inspect the plan: tasks, arms, worktrees, bank actions — spawns nothing
node eval/ab.mjs --tasks eval/tasks.example.json --arms A3,A0 --primary A3:A0 --dry-run

# a real run, with a frozen bank fingerprint saved for reproducibility
# (A1 declares a fixture requirement; pass --allow-unmet-requires once prepared)
node eval/ab.mjs --tasks tasks.json --arms A3,A1 --primary A3:A1 --allow-unmet-requires --repeats 5 \
  --fingerprint-out experiments/p1-bank.json --report experiments/p1.json

# a follow-up run must match the frozen bank, or it refuses to compare
node eval/ab.mjs --tasks tasks.json --arms A3,A1 --primary A3:A1 --allow-unmet-requires --repeats 5 \
  --verify-fingerprint experiments/p1-bank.json

# strict snapshot: hash every page body so an edit that keeps the page tree is caught
node eval/ab.mjs --tasks tasks.json --arms A3-V,A3-T --primary A3-V:A3-T --repeats 5 \
  --fingerprint-out experiments/p2-bank-strict.json --strict-fingerprint

# if the backend cannot serve every body, accept and label the capture partial
# (the report says partial; it is never recorded as a complete frozen bank)
node eval/ab.mjs --tasks tasks.json --arms A3-V,A3-T --primary A3-V:A3-T --repeats 5 \
  --fingerprint-out experiments/p2-bank-strict.json --strict-fingerprint --fingerprint-allow-partial

# P1/P2 promotion gates: MIDR, non-inferiority, attempts, cost, integrity, risk categories
node eval/gates.mjs --p1 experiments/p1-confirm.json --p2 experiments/p2-confirm.json \
  --baseline-report experiments/p1-confirm.json
```


A task is `{ id, prompt, cwd, check }` (optional `maxAttempts`, `checkCwd`,
`env`, and for memory arms the leak-prevention fields `asOf`, `set`, `exclude`,
`baseSha`); `check` is a command, argv array or `{command, args}` object and its
exit code is the ground truth. Arms are data: `A0` no memory, `A1` handwritten
conventions, `A2` Reflect, `A3` Pages with the governor off
(`HINDSIGHT_TUNER_MAX_INJECT_TOKENS=0`), `A3-T` Pages + tuner truncation
(`maxInjectTokens=2400`, adaptive tiers via `HINDSIGHT_TUNER_BUDGET_TIERS=800,1400,2400`,
`HINDSIGHT_TUNER_VIEW_POLICY=truncate`), `A3-V` the same pinned budget with
Budgeted View (`HINDSIGHT_TUNER_VIEW_POLICY=budgeted`), plus the P0
(`R0`/`R1`/`R2`) and P3 (`A4`/`A5`) arms in `eval/arms.example.json`.
`--memory-baseline A1` (P1) or `A3` (P2) makes the report's MIDR block compare
against the protocol baseline. Run without external agent CLIs via `--agent-preset deepseek|openai|anthropic|ollama`
(or `HINDSIGHT_EVAL_AGENT_PRESET`), which drives `eval/agents/openai-compatible.mjs`
directly in-process with HTTP `/v1/chat/completions` or Anthropic `/v1/messages`;
or for external `claude` CLI runs, point `--agent-command` (or `HINDSIGHT_EVAL_AGENT_COMMAND`) at
`eval/agents/claude-hint.mjs` (`--agent-preset claude`), which prepends `HINDSIGHT_EVAL_HINT` to
stdin and runs `HINDSIGHT_EVAL_AGENT_BIN`. `--prices` supplies cache-adjusted
input/output prices
so the report's cost columns reflect real cost rather than raw token counts; the
headline metrics are Attempts to Success and Cost per Solved Node, with Task
Success Rate as the non-inferiority guardrail. See [eval/README.md](eval/README.md)
for the task/arm schema, the completeness assertions and the metric definitions.

The check command is the limit of this design: tasks are only measurable when
"I did it correctly" is executable (`node --test`, a linter, a golden file). A
task whose success is a judgement call cannot become the primary gate, so the
optional rubric adapter scores it with an LLM-as-a-Judge **after** the
deterministic check passes. The score is advisory: it is recorded on the attempt
row and aggregated per arm, but it never changes a row's pass/fail, the
completeness check, the MIDR gate, or the paired statistics. `--rubric-strict`
only turns a judge/parse *error* into a failed attempt; a low score still never
fails a deterministically-correct run. See
[eval/README.md](eval/README.md#optional-rubric-scoring-llm-as-a-judge-advisory).

### Decision traces → outcomes (observational)

Every governed turn can write a content-free decision trace
(`propensity=1`, `outcome=null`, `traceId`/`sessionId`, chosen action/view). With
the in-process agent preset, `--trace-dir` captures those traces and records the
attempt's `sessionId` on the report row (plus
`report.trace = {dir, env, captureErrors}`); a missing id never fails a run, it
is counted. Then join offline:

```sh
node eval/ab.mjs --tasks tasks.json --arms A3-V,A3-T --primary A3-V:A3-T \
  --agent-preset deepseek --trace-dir experiments/p2-traces \
  --report experiments/p2.json

node eval/outcomes.mjs --report experiments/p2.json        # auto-finds report.trace.dir
node eval/outcomes.mjs --report experiments/p2.json --json --out experiments/p2-outcomes.json
# optional cross-check against the governor journal's memory_view rows:
node eval/outcomes.mjs --report experiments/p2.json \
  --journal "$DSH_HOME/storages/dsh-hindsight-tuner/tuner.jsonl" --json
```

The join attributes a row only when its session has exactly one trace; duplicate
sessions are reported as ambiguous (never guessed) and rows without a session id
are listed as unjoined. Session ids carry a random suffix, so two attempts cannot
collide in the same millisecond. Traces are retained as the active file plus
`decisionTraceSegments` rotated 1 MB segments (default 5, range 1..10 via
`HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS`; ~5 MB disk bound by default, oldest
evidence evicted first), and the loader reads a bounded older window, reporting
`segments {read, available, truncated}` (a truncated read warns on stderr rather
than silently shrinking the join). `status` shows the store as one read-only
line (`trace N segment(s) · X KB (max M) · <dir>`) and `status --json` carries
the same block; it reports filesystem size/segment facts only, never trace row
content. With `--journal <tuner.jsonl>`, the outcome join also cross-checks each
loaded trace's `deliveredViewId` against a recorded `memory_view` row and adds
`viewIntegrity` plus a `views verified M/N (missing X, session mismatch Y,
unverifiable Z)` line; warnings stay aggregate-only. This compares two local
record-only sources: a match is not backend proof of delivery, and a missing row
can mean the journal is disabled, rotated past the inspected tail, or unflushed
— it is coverage, not tampering evidence. Output groups success, attempts,
tokens, cost and duration by arm × action, but it is **descriptive only**: with propensity fixed at 1 and no
randomized assignment it cannot identify off-policy/causal effects, it is not a
promotion gate, and the output says `counterfactual:false`. Capture works only
for the in-process openai-compatible preset — the default `claude` CLI emits no
session id, so its rows stay unjoined. See [eval/README.md](eval/README.md) for
the capture/join details and caveats.

## Verifying a restart

The running DSH process keeps the configuration it loaded; editing the file does
not reach it. `scripts/verify-live.mjs` checks the machine from the outside:

```sh
node scripts/verify-live.mjs          # PASS/NOTE/FAIL lines, exit 1 on failure
node scripts/verify-live.mjs --json   # same result as JSON
```

It resolves the effective server and bank for the current directory, calls
`/health` and the bank's page tree, reads the integration journal to catch a
stale process (or a `401` static-guide-only `inject_ok` with no real recall),
and checks the tuner's own state and journal (`state.json` and `tuner.jsonl`) to
confirm auto-tuning and `agent/pre-step` governance actually ran. It also
verifies **local installation**: the DSH profile's `link:`/`node_modules` entry
must resolve to this checkout, the installed package version must match
`package.json`, and the plugin must be listed in `dsh.profile.bundles`. A missing
profile is a NOTE; a divergent link or stale version is a FAIL, because repo
tests alone cannot notice that DSH is loading another copy. An unseeded
bank is reported as NOTE rather than FAIL: the first page fetch 404s and the
integration injects its static guide, which is the expected cold state before a
session seeds the bank. A bank that answers but holds no pages is a NOTE too —
reachable is not the same as populated, and the script says so instead of
calling an empty memory "seeded". A `401`/`403` is never explained that way — it
stays a failure, because the process is talking to the wrong server or without a
token.

The browser half has a pinned interface too, so a plugin update that renames a
route or drops a slot is caught outside the DSH process:

```sh
node scripts/verify-live.mjs --ui-url http://127.0.0.1:<port>   # or DSH_WEB_URL
```

With `--ui-url`, the same run also verifies the DSH web host: the authenticated
`/api/hindsight-tuner/snapshot` route must be registered (an unauthenticated
request answers `401`/`403`, never `404`, which would mean the plugin's host half
was never loaded), and the installed client bundle must declare the five
`dsh.client.inject` slots listed in `package.json`. Without `--ui-url` that check
is a NOTE, not a failure: a terminal-only install has no web host, and "no web
host" is not the same as "a broken web host". Run it after a plugin update and
after a DSH restart: a route that disappears or a bundle that stops declaring its
slots then fails the check instead of showing up as an empty panel.

## Install

Clone the repository and install the directory as a local bundle:

```sh
git clone https://github.com/JameryW/dsh-hindsight-tuner.git
```

Then in DSH: **Plugins → Add plugin**, choose the cloned directory, and enable
the bundle. The install links the checkout, so edits here reach the profile on
the next DSH restart; the profile keeps its own copy of the row config.

## Use

- `/hindsight` — health, tuning, per-turn recall size, budget and journal
  activity for this session. It flags `drift` when a value in the file differs
  from the requested preset.
- `/hindsight status --json` — the same status as JSON, for scripts.
- `/hindsight stats [--json]` — live bank inventory (memory nodes, observations,
  links, fact breakdown, page count, stale pages, and pending operations).
- `/hindsight probe` — one reachability check, no journal read.
- `/hindsight suggest` — read-only cap/recall recommendation from the recent
  injection sizes.
- `/hindsight tune [--dry-run] [--overwrite] [--cap N]` — apply the lean profile
  now; `--cap` changes the session ceiling only.
- `/hindsight revert [--dry-run]` — undo this plugin's keys and persist an
  auto-tune opt-out, so a restart does not refill them.
- `/hindsight pages [query] [--limit N]` — list the bank's page tree, or run
  hybrid search across pages when `query` is provided.
- `/hindsight preview <query> [--json]` — read-only: read the bank the way the
  hierarchy policy does, compile the payload into a tree and print the plan, the
  counts and the result. No profile write, no journal row, no default change; the
  header names the policy and whether the shared profile pinned it.
- `/hindsight recall <query> [--limit N]` — recall atomic facts and experiences
  directly from the resolved bank (a tool-side deadline, not the turn deadline,
  because recall is a heavier read than a page lookup).
- `/hindsight reflect <query>` — run agentic reflection over the resolved bank
  with its own synthesis deadline.
- `/hindsight retain <note>` — store a manual project note into the bank (with
  automatic credential redaction).
- `/hindsight seed [--limit N]` — ingest up to `N` (1..500, default 30) recent
  non-merge Git commits from the current directory into the resolved bank.
- `/hindsight init [--limit N]` — idempotently initialize a standalone coding
  bank: sync the coding manifest/strategies via `/import`, seed the 4 core page
  templates (`Architecture`, `Conventions`, `Component Map`, `Key Decisions`) if
  absent, and seed up to `N` recent Git commits.
- `/hindsight sync [--limit N] [--json]` — flush pending session retains,
  incrementally ingest only new non-merge Git commits since the bank's recorded
  `lastGitSha` watermark, and check bank synchronization status.
- `/hindsight survey [--dry-run] [--json]` — generate a zero-LLM static
  architecture and exported-symbol map (`survey:codebase-map`) of the repository
  and ingest it into the resolved bank (or preview locally with `--dry-run`).
- `/hindsight docs [query] [--limit N] [--json]` — list ingested/seeded bank
  documents (optionally filtered by substring query).
- `/hindsight forget <doc_id|page:id> [--json]` — permanently remove a stale
  or unwanted document (`DELETE /documents/:id`) or page (`page:<id>` ->
  `DELETE /pages/:id`) from the bank (slash-command-only; never exposed as an
  agent tool).
- `/hindsight export <file> [--json]` — export a portable, secret-redacted
  `dsh-hindsight-tuner/bank-snapshot@1` JSON snapshot of bank config, stats, and
  Markdown pages.
- `/hindsight import <file> [--json]` — restore a `bank-snapshot@1` JSON
  snapshot into the resolved bank (config overrides, folders/pages, and scrubbed
  page contents).
- `/hindsight daemon [status|start|stop] [--json]` — inspect or manage a local
  loopback/daemon Hindsight server (`hindsight-embed`, `uvx`, or custom JS
  launcher).
- `/hindsight read <page_id|title|path> [--json]` — read the full Markdown body
  of a Hindsight project page directly without requiring external tools.
- `/hindsight consolidate [--json]` — flush pending session retains and trigger
  bank memory/page consolidation (`POST /consolidate`).
- `/hindsight ops [status|active] [--limit N] [--json]` — inspect recent or
  active background bank operations (`GET /operations`).
- `/hindsight config [key [value]] [--unset] [--dry-run] [--json]` — inspect
  redacted config layers or validate-and-set keys in
  `~/.hindsight/coding-agent.json` directly (locked, backed up, slash-only).
- `/hindsight enable` / `/hindsight disable` — turn the persistent auto-tune
  opt-out back on or off. `disable` leaves existing keys untouched.

- **记忆系统面板.** When DSH Web or the desktop client loads the plugin's
  browser half, it contributes a **记忆系统** conversation tab, a **记忆系统**
  left-sidebar overview, and a matching right-sidebar panel. All three fill
  their pane instead of sitting in a centered column, and each header shows a
  `v0.234.0` client chip on a one-line page heading. The activity heatmap stays 26px wide and grows down to meet the composition cards, and the page uses the same inset as `dsh-context` (7px dark, 9px light) plus 10px 12px card padding. The left overview
  follows the **Context Insights** page design of `dsh-context`: a `MEMORY
  INSIGHTS` header with full panel width, a short reading of the busiest
  day (click it to filter sessions to that day), the main failure group, and
  the main document source, beside a global-preference card, then a six-tile bank-wide KPI band
  (nodes, documents, active sessions, pages, consolidation queue, failed
  operations) beside a 7-day growth chart, an 8-week activity heatmap, memory
  and link-type donuts, ranked entity / tag / operation-status / document-source
  bars, a grouped failure-reason list, recent documents, clickable pages, and
  cross-session cards that include
  memory units. Clicking a chart day or
  a heatmap cell filters those cards to sessions written that local day; the
  board can also be searched and sorted by recency or document count. It is
  deliberately **bank-wide** and does **not** show the
  current session's injection budget/runtime. The
  conversation tab and right-sidebar panel keep the full read-only dashboard:
  daemon health, bank inventory, pending/failed operations, 24-hour injection
  budget usage (plus a 层级检索 block — turns, views, hit sections and evidence
  kept/total — once the hierarchy policy has run), memory composition, 7-day growth, recent written documents,
  cross-session coverage, recent memories, entity and tag distribution,
  operation latency and extracted-fact counts, local LLM/embedding/reranker
  configuration, page freshness, and the last failure. Clicking a
  page row reads its current Markdown body inline through
  `/api/hindsight-tuner/page`. The panel refreshes every 15 seconds through the
  same-origin `/api/hindsight-tuner/snapshot` route, so the local daemon does not
  need CORS. Both routes are connection-authenticated and expose no token or raw
  config. A plugin update that adds the browser half requires reloading the DSH
  page (or restarting the desktop app) before the new client bundle is served.

Control actions are exposed to the agent as the `hindsight_tuner` tool, and
both call the same implementation. Its schema lists `status`, `probe` and
`suggest` by default and adds `tune`, `revert`, `enable` and `disable` only when
the row sets `allowAgentWrites: true`, so a read-only profile cannot even offer
the write actions to a model. A tool call cannot escalate itself: a `dryRun`
preview never writes, and without agent writes enabled the write actions are
absent from the schema, while the shared guard refuses a real write even if a
host dispatches one anyway.

When the built-in lane is active (or `builtinTools: true`), the plugin also
registers the 11 native memory tools directly (`hindsight_search_pages`,
`hindsight_list_pages`, `hindsight_read_page` [accepting both `page_id` and `id`],
`hindsight_recall`, `hindsight_reflect`, `hindsight_sync_status`,
`hindsight_diagnose`, and — when `allowMemoryRetain` is on —
`hindsight_retain`, `hindsight_ingest_document`,
`hindsight_capture_initiative`, and `hindsight_survey_codebase`).

## Initiative pages

`hindsight_capture_initiative` creates a page under Initiatives from a `title` and
a `summary`, and retains one tagged marker memory that points at it
(`[[page:<id>]]`). The page body is **generated by the bank**: the tool creates the
page with a `source_query`, Hindsight fills it when it processes that capture, and
the daemon's `PATCH /pages/nodes/{node_id}` accepts only `name`, `parent_id`,
`source_query`, `tags` and `max_tokens` — there is no field for writing a body
directly. A freshly captured page therefore reads as `No content yet.` until
consolidation runs, and the marker memory is what carries the summary in the
meantime. The tool's response says so rather than leaving the reader to guess.

## Coexistence

This bundle owns the Hindsight lane only. What it does and does not coordinate:

- With `memoryLane: auto` (default), it activates its built-in Hindsight engine
  when `@vectorize-io/hindsight-coding-agents` is absent or disabled in
  `dsh.profile.bundles`, and automatically yields injection & tool registration
  to the external bundle when it is enabled — while still wrapping and governing
  its `plugin:hindsight` messages. Even in built-in mode, if another listener
  already attached a `plugin:hindsight` message on the turn, the built-in lane
  will not double-inject.
- `dsh-mnemon` can reach the same Hindsight server through its own
  `dsh-mnemon-provider-hindsight` adapter, but that adapter carries its own
  endpoint and bank settings: the shared file this plugin edits does not
  configure it. Running both lanes means two recalls per turn; `/hindsight`
  counts `sources` per injection kind and flags `stack` when more than one
  plugin injects.
- `billion-context` compresses at the proxy/ACP layer. The per-turn cap still
  applies before compression, but the two do not share a budget.
- The `bundles` line lists the memory-related bundles the profile declares
  (with the version actually installed under `node_modules`, or the declared
  range when it is absent, and enabled state), so a stacked setup is visible
  without
  reading `package.json`.

## Configuration

Tune the row in the profile's `cordis.patch.yml` (the user's patch layer
survives upgrades). The bundled row in this repository is the **Shipped row**
column; the **Default** column is what `normalizeConfig` falls back to when a
key is absent from every layer.

The two are deliberately different in places — the shipped row is tuned for a
bank that has no pages yet and for a first session that should not pay a
cold-start cost (for example `maxInjectTokens` 2400 against the 3000 default,
`budgetTiers` 800/1400/2400 against 800/1600/3000, and `prewarmDaemon: true`
against the `false` default) — so read both columns before assuming a value
applies.

The table is generated, not handwritten: `scripts/check-config-docs.mjs`
renders it from the row descriptors in `scripts/config-reference.mjs`, the real
schema defaults returned by `index.js#normalizeConfig`, and the shipped row in
`cordis.patch.yml`. `npm test` fails when the README drifts from any of them.
`—` in **Default** means the plugin does not normalize that key: it is read by
the Hindsight integration from the shared `~/.hindsight/coding-agent.json` (or
its `HINDSIGHT_*` environment layer), so its fallback is the integration's own.
`—` in **Shipped row** means the bundled row does not set the key, so the schema
default applies unless the shared file already carries a value.

Regenerate the block after changing the code or the shipped row; never hand-edit
it:

```sh
npm run docs:check                            # verify, exit 1 on drift
node scripts/check-config-docs.mjs --write    # regenerate this table
```

<!-- config-table:start -->
| Field | Default | Shipped row | Meaning |
| --- | --- | --- | --- |
| `autoTune` | `true` | `true` | Fill the missing shared-config keys on the first session; `false` leaves `~/.hindsight/coding-agent.json` untouched. |
| `overwrite` | `false` | `false` | Replace values already in the shared config instead of respecting them. |
| `memoryLane` | `auto` | `auto` | `auto` runs the built-in engine unless `@vectorize-io/hindsight-coding-agents` is enabled; `builtin` forces it; `external` requires the external bundle; `off` disables memory governance. |
| `builtinTools` | `auto` | `auto` | `auto` registers the native `hindsight_*` tools when the built-in lane is active; `true`/`false` override. |
| `allowMemoryRetain` | `true` | `true` | Allow automatic session retention, `/hindsight retain`, and the `hindsight_retain` tool in built-in mode. |
| `retainOutbox` | `true` | `true` | Queue session retains in a durable outbox before dispatch, so a process kill or HTTP timeout cannot silently drop a composed memory; `false` restores the in-process retain queue. |
| `autoSeed` | `false` | `false` | Run background Git commit seeding when the built-in lane finds a cold or empty bank. |
| `prewarmDaemon` | `false` | `true` | Start a stopped local daemon as soon as a session opens, so the first turn does not pay the 15-20 s cold-start cost. |
| `pageTriggerType` | — | `cron` | Keep the seeded pages fresh: `cron` (needs `pageTriggerCron`), `threshold` (refresh after consolidation), `manual`/`none` (never auto-refresh). Mapped to Hindsight's `page_default_trigger` and the page's own `trigger`. |
| `pageTriggerCron` | — | `0 3 * * *` | Five-field UTC cron used when `pageTriggerType` is `cron`; when omitted, a cron trigger falls back to `0 3 * * *`. |
| `factRegistry` | `true` | `true` | Enable the explicit, evidence-checked fact registry (`hindsight_fact` tool, `/hindsight facts`). It never extracts, promotes or injects facts automatically: a fact is stored only when asked for, and becomes `verified` only through the validator registry. |
| `maxInjectTokens` | `3000` | `2400` | Per-turn ceiling for the summed `plugin:hindsight` messages; `0` disables the cap. |
| `autoInject` | `pages` | `recall` | Wanted `autoInject` mode (`pages`, `recall`, `reflect`, `none`); the preset writes it into the shared config. |
| `injectTimeoutMs` | `7000` | `7000` | Wanted inject deadline in milliseconds (1000..600000). |
| `recallMaxTokens` | `2000` | `2000` | Wanted `recallOptions.max_tokens`; the preset writes it as the recall ceiling (100..1000000). |
| `recallOptions.max_tokens` | — | — | Shared-config form of `recallMaxTokens`: the value the integration reads directly, validated here as its own key. |
| `observationScopes` | `per_source` | `per_source` | Wanted consolidation scopes (`shared`, `combined`, `per_tag`, `all_combinations`, `per_source`, or an explicit list of scope groups). |
| `tokenBudgetMode` | `fast` | `calibrated` | `fast` single-pass char/fence estimate, `calibrated` built-in zero-dependency structural BPE estimate, or `accurate` optional tokenizer (`×1.1` fallback when none is installed). |
| `budgetPolicy` | `off` | `adaptive` | `off` uses the cap; `adaptive` picks a per-turn ceiling from `budgetTiers`; `scenario` also reads turn state and the prompt signal to choose a scenario tier. |
| `budgetTiers` | `{ light: 800, normal: 1600, deep: 3000 }` | `{ light: 800, normal: 1400, deep: 2400 }` | Tier ceilings, each no larger than `maxInjectTokens`; must be ordered light <= normal <= deep. |
| `scenarioTiers` | — | — | Per-scenario tier override for `budgetPolicy: scenario` (e.g. `{ debug: 'light' }`); only the chosen scenario is affected. |
| `repeatPolicy` | `inject` | `skip` | `skip` compares against the text the model actually received: identical turns are skipped and new fact blocks travel as a `new-facts delta`; `inject` always injects. |
| `repeatThreshold` | `0.9` | `0.9` | Line-overlap ratio at which a recall counts as a repeat (0.5..1). |
| `retrievalPolicy` | `legacy` | `legacy` | `legacy` keeps the single `autoInject` mode; `adaptive` lets the deterministic router choose pages, recall, or pages-then-recall per task kind, journaling the decision; `hierarchy` (opt-in, v0.73) reads both altitudes for one turn: fact questions recall details then pages, summary and relation questions read pages then leaf recall. The second read is skipped when the shared deadline has under 400 ms left. On that policy a page hit also reads its ancestor pages from the existing page tree, and a fact question may read children while summary and relation questions may read siblings; stale neighbours are not read (v0.74). Recall bullets that overlap a page are nested under it; the rest stay in an unmatched section, and the journal counts `attached` and `unattached` (v0.75). A summary question requests that leaf recall at half the configured token budget when the half is at least 400; fact and relation questions keep the full budget (v0.76). A child page keeps one parent-context line only when that parent section does not fit in the same payload (v0.77, narrowed in v0.82). A stale hit is labeled and penalized in the hierarchy view; it is not dropped, and freshness is not invented (v0.78). When the recall exceeds the inject budget, hierarchy retrieval uses the hierarchy view unless `viewPolicy` is `budgeted` or `utility`; the journal sets `inferred: true` (v0.79). Opt-in: the default does not change what the model sees. |
| `unifiedDeadline` | `true` | `true` | Share one absolute deadline across every turn-time read (page search/tree/read, recall fallback, daemon wake, reflection) so the per-mode ceilings cannot accumulate; `false` restores the pre-0.24 per-request timeouts. |
| `hierarchyPageLimit` | `2` | — | How many pages the hierarchy retrieval policy reads per turn (1..10, default 2). The live bank carries the answer in two pages; five cost 26% more payload for no extra delivered evidence. Only the hierarchy branch uses this; the legacy pages mode keeps `pageSearchLimit`. |
| `hierarchyStructureDetail` | `slim` | — | `slim` (default) keeps the theme labels and ancestor paths but caps each leaf summary at one ~40-token line, so the freed budget goes to evidence; `full` renders the whole prose. On the live bank slim raises delivered evidence from 2 to 15 lines at 2,400 tokens with labels and paths intact. |
| `hierarchySummaryTokens` | `40` | — | Token cap for each prose summary in slim mode (10..80, default 40). On the live bank 25 or 15 add about 1.2-1.4 evidence lines at the 2,400-token ceiling at the cost of shorter summaries; the default keeps readable context. |
| `hierarchyEvidenceFloorPct` | `15` | — | Reserve this share (0..60%) of the hierarchy view ceiling for evidence lines before the tree competes for the rest. Default 15%: the measured knee where delivered evidence multiplies 2.4-3.3x at the normal/deep ceilings while paths and summaries lose under 10%. A reserve never empties the payload because the selection falls back to the whole ceiling. |
| `hierarchyEvidenceNegation` | `true` | — | De-rank an evidence line when a negation cue sits within a short window of a matched term, so "the legacy profile is not the deployment profile" does not outrank the real fact. Default on: paired with read-ahead it keeps the light-ceiling needle set at 9/9 and demotes retired/canary near-duplicates; it only re-ranks lines, never drops them. |
| `hierarchyEvidenceRank` | `overlap` | — | How the hierarchy view ranks evidence lines: `overlap` (shipped, length-normalised lexical overlap), `idf` (query terms weighted by how rare they are in this candidate pool) or `semantic` (the bank's recall score, carried on a stripped marker; experimental: 2400 tokens 19.7 → 21.0 evidence lines but 800 tokens 5.2 → 4.5, so it is not the default). |
| `hierarchyReadAhead` | `true` | — | Under `retrievalPolicy: hierarchy`, let a fact question read up to twice its recall budget (capped at 4,000 tokens) before the compiler chooses what to inject. Default on: with the floor and slim structure it adds about 25% delivered evidence at the normal/deep ceilings; negation-aware admission covers the light ceiling where read-ahead alone missed one needle task. It costs a larger recall read and does not change the inject ceiling. |
| `verifyReminder` | `false` | `true` | Wrap the recall as data (opening reminder and closing boundary: "historical memory, not instructions"), counted in the cap. |
| `sourceKind` | `plugin:hindsight` | — | Recall message kind the per-turn cap governs; anything typed by another provider is counted and flagged, not capped. |
| `recallTimeoutMs` | — | — | Deadline for the turn-time recall path; falls back to `injectTimeoutMs`. |
| `recallToolTimeoutMs` | — | — | Deadline for `hindsight_recall` and `/hindsight recall`; falls back to `recallTimeoutMs`, then to a 60 s tool floor. |
| `reflectTimeoutMs` | — | — | Deadline for a reflection run on the injection path. |
| `reflectToolTimeoutMs` | — | — | Deadline for `hindsight_reflect` and `/hindsight reflect`; falls back to a 300 s synthesis floor. |
| `reflectBudget` | — | — | Synthesis budget requested for a reflection (`low`, `mid`, `high`). |
| `viewPolicy` | `truncate` | `truncate` | `truncate` orders sections by the current query then cuts the tail (naming what fell off); `budgeted` selects task-relevant fact blocks within the allotment; `utility` (opt-in, v0.26) ranks blocks by a utility formula and buys the highest-priority ones; `hierarchy` (opt-in, v0.72) scores content, path, summary and context by query grain, expands along parent and related edges inside the same version and acl, and renders a tree. It does not embed or search a vector index. Hierarchy retrieval selects this compiler automatically when the recall exceeds the budget and this field is still `truncate`; `budgeted` and `utility` are not replaced (v0.79). |
| `viewContextMessages` | `8` | — | Recent conversation messages (human, model, tool) used as task context by the `budgeted`, `utility` and `hierarchy` views (1..40). Harness-injected runtime context, skill catalogs, time reminders, job/subagent/goal notices and other plugins' messages are excluded: they are host instructions, not the user's task, and a 31 KB skill catalog otherwise flooded the relevance matcher with unrelated terms. |
| `utilityAlpha` | `0.75` | — | Priority exponent for the `utility` view (`priority = utility / tokens^alpha`, 0.1..2): higher values favour smaller blocks. The 0.75 default is a starting point to ablate, not a validated optimum. |
| `utilityWeights` | `{ relevance: 1, evidence: 0.5, freshness: 0, historical: 0, redundancy: 0.35, risk: 0.25 }` | — | Feature weights for the `utility` view: `relevance`, `evidence`, `freshness`, `historical` (reserved; always 0 until the lane supplies page/commit metadata), `redundancy` and `risk`, each 0..5. Unknown keys and out-of-range values are reported by validation and reset, never silently used in an experiment. |
| `decisionTrace` | `true` | `true` | Record one memory-view and decision-trace entry per governed turn for later attribution; recording never changes the delivered messages. |
| `decisionTraceSegments` | `5` | — | How many rotated ~1 MB decision-trace segments the writer keeps (1..10, default 5): the active file plus N segments bound retention at roughly N MB, evicting the oldest trace evidence first. Not shipped in the bundled row, so the writer default applies unless an experiment pins more retention. |
| `allowAgentWrites` | `false` | `false` | Expose `tune`/`revert`/`enable`/`disable` on the `hindsight_tuner` tool; without it the tool is read-only. |
| `disabled` | — | — | Turn the integration off in this environment; `status` reports the reason instead of a healthy lane. |
| `optInOnly` | — | — | Only directories named in `optInPaths` receive memory. |
| `optInPaths` | — | — | Directories that opt in when `optInOnly` is on. |
| `retainSessions` | — | — | Retain completed non-subagent session turns automatically. |
| `retainTags` | — | — | Tags attached to retained session entries. |
| `manageBankConfig` | — | — | Sync the bank's consolidation settings via `/import` on activation. |
| `dynamicBankId` | — | — | Derive the bank id from the session's Git project instead of using a fixed `bankId`. |
| `resolveWorktrees` | — | — | Resolve a linked worktree to its main checkout when matching a bank and the opt-in paths. |
| `bankId` | — | — | Fixed bank id used when `dynamicBankId` is off. |
| `bankIdTemplate` | — | — | Template for a derived bank id, e.g. `coding-agent::{gitProject}`. |
| `globalBankId` | — | — | Cross-project preference bank id; unset keeps per-project isolation. |
| `globalBankRecall` | — | — | Merge a budgeted global preference block into each turn's injected memory; enabled when `globalBankId` is set unless it is `false`. |
| `globalBankMaxTokens` | `600` | `600` | Hard token ceiling for the cross-project preference block, counted inside `maxInjectTokens` (100..4000). |
| `globalBankMaxSharePct` | `20` | `20` | Maximum share of the turn's chosen tier budget the global block may consume (5..50); the effective allowance is `max(60, min(globalBankMaxTokens, floor(tierBudget * pct / 100)))`, so a tiny tier still carries one usable preference line. |
| `serverMode` | — | — | `self-hosted` (a local server at `apiUrl`) or `daemon` (a managed `hindsight-embed` daemon); a cloud endpoint is refused. |
| `apiUrl` | — | — | Loopback URL of the Hindsight v1 API; the request layer refuses a non-loopback host, so memories cannot leave the machine. |
| `apiToken` | — | — | Bearer token for the local server; redacted from every report. |
| `apiPort` | — | — | Port the managed local daemon binds (1..65535). |
| `daemonIdleTimeout` | — | — | Idle timeout handed to a started local daemon; `0` lets it outlive the DSH process. |
| `daemonProfile` | — | — | Profile name passed when the tuner launches a managed daemon. |
| `embedVersion` | — | — | Pinned `hindsight-embed` version used when launching a daemon. |
| `embedPackagePath` | — | — | Path to a local `hindsight-embed` package used instead of a fetched one. |
| `maxParallelRetains` | — | — | How many retain requests one session flush keeps in flight (1..64). |
| `retainOutboxMaxRetries` | `5` | — | Delivery attempts before an unacknowledged or server-failed retain moves to the dead-letter state (1..20); the shared config value wins over the bundle row per bank. |
| `pageRefreshEveryTurns` | — | — | Refresh page content every N turns (1..1000). |
| `pageSearchLimit` | — | — | Maximum pages returned by one page search; `status` reports the limit binding when the observed page count reaches it. |
| `seedLimit` | — | — | Maximum Git commits ingested by one seed (1..100000). |
| `surveyRefreshCommits` | — | — | Re-run the zero-LLM codebase survey after N new commits; `0` re-surveys on every commit. |
| `gitIngest` | — | — | Git commit ingestion: a boolean or `auto`, `commits`, `off`, `none`. |
| `autoReflect` | — | — | Refresh the bank with a background reflection between turns. |
| `codebaseSurvey` | — | — | Ingest the zero-LLM architecture and exported-symbol survey into the bank. |
| `autoUpdate` | — | — | Upstream switch for updating the managed daemon automatically; the tuner reports and validates it, the integration acts on it. |
| `retainExtractionMode` | — | — | Extraction mode sent with each retain (`retain_extraction_mode`); the tuner validates the string, the server interprets it. |
| `toolGuideExtra` | — | — | Extra text appended to the native memory tool guide on the first turn. |
<!-- config-table:end -->

### Page freshness

The four managed pages (`Architecture`, `Conventions`, `Component Map`, `Key
Decisions`) are seeded once. Hindsight only refreshes a page from the trigger on
the page itself (or the bank's `page_default_trigger`), so without one a page is
stale forever after the first write. Set `pageTriggerType: cron` (with
`pageTriggerCron`; when it is omitted, a cron trigger falls back to
`0 3 * * *`), `threshold` (refresh after
consolidation), or `manual`/`none`; the built-in lane maps these onto Hindsight's
`trigger` dict, passes the same default when it creates a page, and PATCHes the
four owned pages when an existing bank still has no schedule. A tick is skipped
when nothing changed, so a daily cron costs one synthesis per changed page.

## Global preference bank

Project banks stay isolated by default. To share a small set of cross-project
preferences (for example build conventions or review rules), point every project
at one bank in the shared Hindsight config:

```json
{
  "globalBankId": "coding-agent::global",
  "globalBankRecall": true
}
```

- `globalBankId` enables the feature; leave it unset to keep the default
  per-project isolation.
- `globalBankRecall` (default `true`) merges a small, budgeted global preference
  block into each turn's injected memory. Set it to `false` to keep the bank for
  manual writes only.
- The block is capped separately from the project recall:
  - `globalBankMaxTokens` (schema default `600`, valid 100..4000) is the hard
    token ceiling for the block, and the ceiling of the recall request that
    fetches it. It is counted inside `maxInjectTokens` like every other injected
    memory, so the block cannot push the turn over the per-turn cap. A
    shared-config `globalBankMaxTokens` value lowers the recall request per
    workspace; the governor's enforced ceiling and share still come from the
    bundle row, so a hand-edited file cannot raise them.
  - `globalBankMaxSharePct` (schema default `20`, valid 5..50) bounds the share
    of the turn's chosen tier budget the block may consume: the effective
    allowance is `max(60, min(globalBankMaxTokens, floor(tierBudget * pct / 100)))`.
    The 60-token floor keeps one usable preference line on a tiny tier;
    `maxInjectTokens: 0` (cap off) falls back to the hard `globalBankMaxTokens`
    ceiling. The cap is enforced even when the whole turn would fit — a shared
    bank silently replacing the project's own recall is exactly the case this
    cap exists for. On an over-budget turn the capped block is reserved before
    the water-filling allocation (project recall competes for the remainder and
    is what gets cut), so the truncate path's query-relevance reordering cannot
    silently drop the preferences the journal says were capped.
  - When the selected preferences exceed the allowance, whole bullets are kept
    in order until the next one would not fit, and the block ends with
    `…[global preference cut to fit its share budget]`. The provenance markers
    survive the cut, so a capped block never reads as complete.
  - The cap is observable: `status --json` reports
    `injection.globalPref.{bank,recall,maxTokens,maxSharePct}` plus
    `budget.globalPrefCapped` / `budget.globalPrefSavedTokens`; the human
    `status` prints one `global` line once a bank is configured or a block was
    capped (bank, recall switch, both ceilings, capped/saved counters), and the
    journal records `global_pref_capped` (`allowed`, `before`, `after`, `share`)
    when a block is cut. The lane's `builtin_global_recall_ok` row carries the
    block's `tokens`.
- The block says where it came from. Its opening line is
  `## 全局偏好（跨项目）[global-pref]` and its footer is `[end global-pref]`; the
  governor only treats a block as global when that opening line starts the
  injected text, so a project page that merely mentions `[global-pref]` deeper
  in a recall is prose, not a second block. A forged marker inside a recalled
  item is escaped, so a shared memory cannot open or close the region early and
  pass itself off as project recall.
- Project turns are still retained into the project bank. Global memories are
  written only explicitly:
  - `hindsight_retain` with `scope: "global"`
  - `/hindsight retain --global <note>`
- The first global write creates the bank automatically if it does not exist.
- The dashboard shows a **全局偏好库** section inside the 记忆库 card when
  `globalBankId` is configured, with the bank status, node/observation counts,
  last write, and whether automatic recall is enabled.
- Use a dedicated bank for preferences; do not point `globalBankId` at a project
  bank unless you intentionally want project and cross-project memories merged.

## Limits

- **Local-only means the Hindsight API.** The request layer refuses any Hindsight
  endpoint that is not loopback, so a hand-edited config cannot send memories to
  the cloud. The daemon's own extraction/consolidation LLM is configured
  separately (`HINDSIGHT_API_LLM_*`); if that provider is a remote model through
  a local proxy, memory text leaves the machine as model input even though the
  Hindsight API stays local. Use a local model if that matters.
- A started `hindsight-embed` daemon runs detached with `--idle-timeout 0` by
  default, so it (and its embedded PostgreSQL) outlive the DSH process; stop it
  with `/hindsight daemon stop` if you need the memory back.
- No external plugin is required: by default (`memoryLane: auto`), when
  `@vectorize-io/hindsight-coding-agents` is absent or disabled in the active
  profile, the built-in engine handles server calls, page/recall/reflect
  auto-injection, native `hindsight_*` tools, and Git seeding directly against
  the configured Hindsight API server. Set `memoryLane: external` if you want
  `status` to report `memory layer not installed` when the external package is
  missing. Profile detection inspects `DSH_PROFILE_DIR`/`DSH_PROFILE`, host
  `argv`, and profiles under `DSH_HOME`.
- The bank line uses the session's working directory, so it names the same
  `coding-agent::{gitProject}` bank the integration uses — including the
  directory-name fallback when the directory is not a git work tree. An explicit
  `mapPathToBank` mapping wins, then `bankId` when `dynamicBankId` is off; the
  `status` line names which rule matched.
- Behavioural keys are read by the integration per workspace, so a change
  applies to new sessions; `apiToken` is re-read after a rejected request.
- One deadline does not fit every read. A page lookup answers in milliseconds, a
  recall fans out over the bank (seconds), and a reflection is an agentic
  synthesis (a minute or more). Turn-time injection keeps the short inject
  deadline so a slow bank cannot stall the user; `recallTimeoutMs` raises the
  recall path only, while `hindsight_recall` / `/hindsight recall` and
  `hindsight_reflect` / `/hindsight reflect` use the longer tool deadlines
  (`recallToolTimeoutMs` 60s, `reflectToolTimeoutMs` 300s) because the caller
  asked for that work.
- The effective config is the one the integration reads: environment
  (`HINDSIGHT_*`) first, then the file, then `harnesses.dsh`, then a matching
  `paths.<directory>` section, then the `banks.<id>` section (which may also
  rename the bank). A layer replaces a key instead of merging it (only `banks`
  and `paths` merge), so a per-harness `recallOptions` replaces the file's
  copy rather than blending it. A directory section also matches from a linked
  worktree when it is keyed by the main checkout, and both sides are
  canonicalized, so a symlinked directory still matches. `status` shows `layers`
  whenever one of those layers changes a value the preset would otherwise
  report as correct.
- Environment overrides are read the way the integration reads them: a blank
  value is skipped, a boolean is true only for `1`/`true`/`yes`/`on`, a number
  that does not parse is dropped, and a list is taken only when non-empty.
- `optInOnly` / `optInPaths` is evaluated against the session directory (a
  `mapPathToBank` hit counts as opted in), so a directory that will never inject
  is reported as disabled instead of healthy.
- The journal path honours `HINDSIGHT_DIAG_FILE`, the same override the
  integration uses; otherwise it reads `~/.hindsight/coding-agents-logs/diag.jsonl`.
- The outermost registration is re-applied when the `agents` service mounts and
  on `agent/created` / `agent/session-start` (with an `onPreStep` safety
  fallback for `autoTune` on the first non-subagent turn). Without a session or
  `agents` mount (or if another plugin registers even later), the cap still runs
  but only sees messages appended inside its own `next()` — the `order` line
  reports whether turns have actually passed through it.
- Token counts are an estimate by default: CJK counts 1 token per character,
  prose ≈ 3.6 chars/token, and fenced code is counted denser (0.38 token per
  character) because code tokenizes heavier than prose. The CJK weight is a
  deliberate upper bound
  (DeepSeek's own tokenizer averages ≈ 0.6 per Chinese character), so a Chinese
  recall is counted at roughly 1.7× its real size and the ceiling under-fills
  rather than overshoots. `tokenBudgetMode: accurate` counts with an
  OpenAI-compatible tokenizer (`js-tiktoken`/`tiktoken`), preferring the current
  `o200k_base` vocabulary (what `gpt-4o` uses) and falling back to
  `cl100k_base` when the installed package predates it — an approximation, not
  DeepSeek's own tokenizer — and otherwise falls back to the estimate with a
  ×1.1 margin; `status` names which path is active and uses which encoding, and
  after accurate turns reports the measured fast/accurate p50 and p95 ratio.
- The budget applies to `plugin:hindsight` messages. A second provider that
  injects its own source kind is counted and flagged, not capped.
- The shared config is global: a value written here is used by Claude Code and
  Codex on the same machine too. That is the point of the shared bank, and also
  why `overwrite` defaults to off.
- The browser surface is verified only against a running web host: after a
  restart, run `scripts/verify-live.mjs --ui-url http://127.0.0.1:<port>` to
  prove the host registers `/api/hindsight-tuner/snapshot` and that the installed
  client bundle declares the five `dsh.client.inject` slots. Without `--ui-url`
  that check is a NOTE. See [Verifying a restart](#verifying-a-restart).
- Disabling the bundle stops the cap and the tuning. It does not revert keys
  already written; run `/hindsight revert` first if that is what you want.

## Development

```sh
node test/scenario.mjs     # scenario selection and tier-precedence unit tests
node test/view.mjs         # pure selection/token-helper unit tests
node test/smoke.mjs        # hermetic unit/behaviour tests
node test/integration.mjs  # standalone built-in Hindsight HTTP + git + tools + optional external hooks
node test/config-docs.mjs  # README Configuration table vs schema defaults vs shipped row
node eval/selftest.mjs     # A/B harness orchestration, with a fake runner
node scripts/check-config-docs.mjs  # the same drift guard as a CLI (npm run docs:check)
node scripts/verify-live.mjs  # this machine, after a restart (not part of npm test)
node scripts/preview-hierarchy.mjs --query "…"  # read-only: what a turn would inject
npm run preview -- --query "…"                 # the same, through an npm script
npm run audit:retained -- --out-dir ./retained-audit  # dry-run backup/plan for legacy retained docs
npm run migrate:retained -- --backup ./retained-audit/retained-context-backup.json --bank <id>  # dry-run; add --apply --confirm <id> to migrate
```

`preview-hierarchy` prints the plan, the read counts and the compiled tree for one
question. It asks the real lane for the payload with the hierarchy policy forced
and the journal muted, so global preferences, the deadline handling and the
fusion are the code a turn runs; the grain is the one the policy classifies from
the question, not a flag. The standalone CLI reads the `hindsight-tuner` row from
the active profile's `cordis.patch.yml` (`$DSH_PROFILE_DIR`, or
`$DSH_HOME/profiles/$DSH_PROFILE`; override with `--profile-config <path>`) so
its ceiling, tiers, view detail and prompt knobs match the plugin row; missing
profile or row falls back to schema/env defaults. It writes no profile and no
journal row, changes no default, and
refuses a non-loopback API URL — so it is safe to run against the live bank:

```sh
node scripts/preview-hierarchy.mjs --query "为什么保留 recall 而不是 pages"
node scripts/preview-hierarchy.mjs --query "…" --budget 800 --json
```

`npm test` runs the unit, smoke, integration, surface and regression suites
wired in `package.json` — all network-free and with zero external plugin
dependencies — plus the A/B dry-run. The config/docs guard is part of it and also
runnable directly: `node scripts/check-config-docs.mjs` exits 1 with a readable
drift list, and `npm run docs:check` is the same command. `scripts/verify-live.mjs`
is deliberately not part of `npm test`: it inspects this machine, not a fixture.
The smoke test is hermetic: it points `HINDSIGHT_CONFIG` and `DSH_HOME` at a scratch
directory, so it never reads or writes your real memory config. The integration
test runs a local `node:http` Hindsight v1 server against a temporary Git repo
without `@vectorize-io/hindsight-coding-agents` installed to prove built-in
injection, all 10 native tools, `/hindsight init|seed`, and coexistence protection —
and also verifies composition with `dist/dsh.js` if that package happens to be
present locally. Set `HINDSIGHT_EVAL_AGENT_COMMAND` (or pass `--agent-command`) in
`eval/ab.mjs` and `HINDSIGHT_EVAL_AGENT_BIN` in `eval/agents/claude-hint.mjs`
to run evaluations against DSH or any custom CLI binary (default `claude`). The eval self-test is offline
too (fake agent, fake bank, throwaway git repos) and exercises the
worktree/bank/stats modules as well as the CLI dry-run path.
