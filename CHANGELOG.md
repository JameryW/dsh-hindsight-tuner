# Changelog

## 0.234.0

- **Remaining-work continuations are recognised as bare continuations**
  (`lib/governor.js`): `继续剩余`, `继续余下的`, `继续剩下的`, `继续收尾`,
  `继续扫尾` and `继续跟进` are generic asks to keep going and are now skipped
  when collecting the prior substantive user prompts instead of being carried
  as if they were the task. In a real session where `继续剩余` followed
  `确认全量迁移生产 bank`, the next bare `继续` now inherits the earlier review
  task and the migration confirmation, and the enriched query classifies as
  `summary` instead of `fact`. Regression: `test/continuation-query.mjs`.
  The client chip is `v0.234.0`.

## 0.233.0

- **Missing endpoint is no longer proof of stale-process recovery**
  (`scripts/verify-live.mjs`, `lib/format.js`): `verify-live` and `status`
  previously treated a newer success row without endpoint metadata as if it
  came from the configured origin. An old process could therefore keep
  injecting its static guide and still clear the stale-config warning. Both
  consumers now require the success to name an endpoint on the configured
  origin; endpoint-less legacy/external rows cannot prove recovery. All
  built-in `*_ok` tool records in `index.js` now record
  `endpoint: target.server.apiUrl` (as lane records already did), completing
  endpoint coverage. Regression: `test/origin-recovery.mjs` (now also asserts
  missing-endpoint success keeps the warning) and `test/smoke.mjs` fixture.
  The client chip is `v0.233.0`.

## 0.232.0

- **Fix: truncated goal wrappers and time-context tails are removed**
  (`lib/retained-context.js`): a legacy 2000-character User segment can cut
  inside `<goal_complete>`/other `<goal_*>` before its closing tag, and
  time-context continues after `Time sampled…` with `Browser time zone…` and
  `Elapsed since…`. The cleaner now removes an unclosed goal wrapper through
  the end of the User segment and all three time-context line shapes, and the
  residual-harness check recognises `goal_complete`/`goal_round` tags. On the
  live bank post-migration audit found 19 documents with leftover time lines
  and one with a truncated goal tail; both regression cases are pinned in
  `test/retained-context.mjs`.
- **Migration is idempotent** (`scripts/migrate-retained-context.mjs`): a
  document whose current text already equals its `cleanedText` is reported
  `already-clean` after a single GET instead of being refused or deleted
  again; `failed` excludes `already-clean`, and the CLI summary prints the
  count. Regression: `test/retained-migration.mjs`. The client chip is
  `v0.232.0`.

## 0.231.0

- **Migration dry-run names excluded manual-review documents**
  (`scripts/migrate-retained-context.mjs`): the dry-run preview now ships a
  `manualReview` list (id + reason: empty User segment after cleaning, or
  residual harness text) and prints those documents explicitly as excluded
  from migration; `--apply` results also carry the list. They were already
  excluded from `clean-candidate` migration, so no destructive behaviour
  changes. Regression: `test/retained-migration.mjs`. The client chip is
  `v0.231.0`.

## 0.230.0

- **Explicit retained-document migration CLI** (`scripts/migrate-retained-context.mjs`,
  `npm run migrate:retained`): consumes the audit backup's `clean-candidate`
  entries. Without `--apply` it is a dry-run listing; applying requires both
  `--bank` and a matching `--confirm <bank>`, refuses documents whose current
  text/hash differs from the backup, deletes then re-retains the cleaned text
  with the original context, metadata, tags, strategy, timestamp and observation
  scopes, and verifies the stored text afterward. If the clean retain fails it
  attempts to restore the original document and reports `restored`. Supports
  `--doc`/`--limit`/`--json`. Regression: `test/retained-migration.mjs` (local
  mock Hindsight; never touches the live bank). The client chip is `v0.230.0`.

## 0.229.0

- **Read-only retained-context audit and backup** (`lib/retained-context.js`,
  `scripts/audit-retained-context.mjs`, `npm run audit:retained`): legacy
  `dsh:session-*` documents retained before v0.226.0 still carry harness
  reminders/skill catalogs/job notices/goal blocks inside their `User:` segment.
  The new dry-run tool resolves the local bank, parses the User/Actions/Assistant
  layout, strips only known host-authored blocks from the User segment, and
  writes `retained-context-backup.json` + `retained-context-plan.json`; it never
  mutates Hindsight. Action-only turns are classified `no-user-turn`, a segment
  left empty by cleanup is flagged `manual-review` instead of producing a
  guessed document, and assistant prose is never rewritten. Regression:
  `test/retained-context.mjs`. The client chip is `v0.229.0`.

## 0.228.0

- **Standalone preview reads the active profile row**
  (`scripts/preview-hierarchy.mjs`): the CLI used schema/env defaults, so a live
  profile with `maxInjectTokens: 2400`, adaptive tiers and slim structure was
  previewed as budget 3000/full. It now locates `cordis.patch.yml` from
  `$DSH_PROFILE_DIR` or `$DSH_HOME/profiles/$DSH_PROFILE`, parses only the
  `hindsight-tuner` top-level row (unrelated rows cannot break it), accepts
  `--profile-config <path>`, and reports `settingsSource` in `--json`. Missing
  profile/row falls back to defaults; environment overrides still win and
  hierarchy remains forced.
- **Slim excerpts snap to English word boundaries**
  (`lib/retrieval/hierarchy.js`): the query-term excerpt started/ended at fixed
  character budgets with only a whitespace trim, producing mid-word fragments
  such as `…pback-only`. It now backtracks or advances to the nearest whole
  word (never past the matched term) on both edges. Regression:
  `test/hierarchy-view.mjs`.
- **Direct hit pages are distinguishable from inherited hits**
  (`lib/retrieval/hierarchy.js`, `lib/governor.js`): `inject_view` now records
  `directHits` beside `hits`; descendants that inherited the search prior no
  longer read as additional embedding-ranked pages. `evidence.candidates` is
  kept from 0.227.0. Regression: `test/hierarchy-view.mjs`. The client chip is
  `v0.228.0`.

## 0.227.0

- **Delta turns use the cumulative seen baseline** (`lib/governor.js`): after a
  `new-facts delta` delivery, `lastInjectedText` holds only that delta fragment,
  yet repeat ratio and adaptive-tier overlap compared against it alone. A third
  recall repeating the original base plus one new fact could re-inject the base
  and pick a deeper tier than needed. The governor now keeps cumulative
  substantive and trimmed line sets (base plus every delivered delta) for
  repeat/threshold/tier decisions while preserving the last fragment for
  re-entry replay. Regression: `test/delta-baseline.mjs` (A → A+B delta → A+C
  ships only C; 75% cumulative overlap chooses `light`).
- **Offline fact-delivery probe requires the full recovered triple**
  (`eval/fact-delivery.mjs`): the delivery check looked only for `timeoutMs`
  and `retries`, so a distractor with the right pair and wrong `endpoint` could
  count as delivered; candidate parsing also emitted the same profile twice.
  Delivery now requires timeout, retries and endpoint on one line with proper
  boundaries, candidates are deduped, and unrecoverable tasks stay in every
  arm's denominator. Regression: `test/fact-delivery.mjs`.
- **Evidence candidate pool is visible** (`lib/retrieval/hierarchy.js`):
  `evidence.candidates` publishes the distinct evidence-line count across all
  parsed nodes, including pages that were never kept; `dropped` keeps its
  existing meaning so old consumers stay compatible. Regression:
  `test/hierarchy-view.mjs`.
- **Built-in success rows carry their endpoint and stale recovery checks it**
  (`lib/memory-lane.js`, `lib/retention/dispatcher.js`, `lib/log.js`,
  `lib/diagnostics.js`, `lib/format.js`, `scripts/verify-live.mjs`): a newer
  success from the old server origin could suppress a stale-process warning
  after the config switched servers. Built-in `*_ok` rows now record the target
  API URL, the journal summary preserves it, and both `status` and
  `verify-live` only accept a success as recovery when its recorded endpoint
  matches the configured origin (legacy rows without an endpoint keep the old
  assumption). Regression: `test/origin-recovery.mjs`.
- **Relation cue no longer fires on bare 依赖 in instructions**
  (`lib/retrieval/hierarchy.js`): `不要依赖本地ollama` and `删除多余依赖的插件`
  were classified as `relation`; only relational senses (`依赖关系`, `依赖于`,
  `依赖哪些/什么`, `依赖…吗`, `depends on`, …) select `relation` now.
  Regression: `test/hierarchy-view.mjs`. The client chip is `v0.227.0`.

## 0.226.0

- **Broad review and design questions take the summary grain**
  (`lib/retrieval/hierarchy.js`): the lexical grain classifier only recognised
  explicit "summarize/overview" wording, so real review prompts such as
  `全面审查这个插件的设计和实现，继续提升检索质量` and
  `深入分析当前插件真实的运行状况` fell through to `fact`. They now take
  `summary` (pages first, summary/path-heavy weights, top-level expansion,
  half recall budget as the safety net); a concrete data/parameter cue such as
  `具体哪些参数` still keeps `fact`, relationship cues still win, and broad
  nouns alone do not imply an overview (`修复方案`, `status code`, bare
  `架构`/`设计`/`design` stay `fact`). On the review prompt this replaces a
  run-log-heavy fact view with the page's design/scope bullets at the same node
  count and slightly fewer tokens. Regression: `test/hierarchy-view.mjs`.
- **Harness context no longer steers the memory view** (`lib/view.js`):
  DSH delivers `runtime-context`, `skill-catalog`, `time-context`, `tool-jobs`
  and other plugin notices as `user/message` events. `taskContextText` treated
  every message except our own memory as task context, so the first turn of a
  new session scored the hierarchy view against a 32,367-character batch with
  2,177 terms (the skill catalog's Godot/game/build/skill words dominated).
  Task context now keeps only conversation sources (`user`, `model`, `tool`;
  source-less legacy messages stay compatible), and skips harness context and
  other plugin injections. On the same raw recall for `继续优化和提升`, clean
  context restores the view from 11 nodes with 3 evidence lines to 8 nodes with
  6 evidence lines, drops unrelated `eval/harness.mjs` / `eval/bank.mjs`
  sources, and compiles in 6 ms instead of 132 ms. Regression: `test/view.mjs`.
- **Retained memories keep only real user turns** (`lib/memory-lane.js`): the
  same harness messages were also classified as human `User:` turns when a
  session was retained. A retained document for one turn carried the runtime
  context and skill-catalog reminder under `User:`; goal/job notices and other
  plugin injections followed. Session retention now uses the conversation-source
  whitelist (`user`, `model`, `tool`, source-less legacy events), so extracted
  memories describe the human request rather than host instructions.
  Regression: `test/retain-context.mjs`.
- **A hit page's score reaches its paragraphs at the posted decay**
  (`lib/retrieval/hierarchy.js`): `propagateHit` copied `hit: true` to
  descendants, and the scorer treated every hit without a local `hitScore` as
  full strength (1.0 × 0.2), overriding the intended inherited
  0.75 × score × 0.2 prior. Weakly ranked pages therefore gave their paragraphs
  a 0.2 prior instead of e.g. 0.015 for a 0.1 hit. Inherited hits are marked and
  only an owning hit page supplies the score. Regression:
  `test/hierarchy-view.mjs`.
- **Multi-line recall facts are no longer split and lost**
  (`lib/memory-lane.js`): a recall fact containing a newline rendered as a
  bullet plus an unbulleted continuation, and `fuseHierarchyChannels` reads only
  `- ` lines, so with pages present the continuation (or a fact living only
  there) vanished. Recall bullets and preference lines flatten internal line
  breaks to a single space. Regression: `test/retrieval.mjs`.
- **Internal score markers never leak when the payload fits**
  (`lib/governor.js`): `stripInternalMarkers` removed `命中：是` on the
  no-compile path but left `打分：…` and `‹s=…›` in delivered text; it now strips
  all three. Regression: `test/hierarchy-view.mjs`.
- **An empty page tree recalls once, not twice** (`lib/memory-lane.js`): the
  hierarchy lane's pages channel returned a recall-fallback payload when the
  tree was empty and then the recall channel read again, concatenating the same
  text twice. The hierarchy branch passes `recallFallback: false` and lets the
  recall channel deliver once. Regression: `test/retrieval.mjs`.
- **Preview uses the same view knobs** (`lib/retrieval/preview.js`): the
  read-only preview omitted `structureDetail` and `slimSummaryTokens`, so a
  profile using slim structure previewed a full tree. Both are forwarded;
  `test/retrieval.mjs` pins the equal-tree contract with the configured knobs.
  The client chip is `v0.226.0`.

## 0.225.0

- **Compound generic continuations carry the prior task** (`lib/governor.js`):
  prompts that keep asking to improve without naming a topic — `继续优化和提升`,
  `继续优化提升`, `继续改进和优化`, `继续修复并测试`, `continue fix and test` —
  are now recognized as bare continuations and reuse the substantive prior
  prompts for the recall query, view context and grain. The anchored matcher
  still rejects a prompt that adds its own topic
  (`继续优化和提升层级索引效果`). Regression: `test/continuation-query.mjs`.
  The client chip is `v0.225.0`.

## 0.224.0

- **Fix: template page placeholders are not evidence sources** (`lib/view.js`):
  a generated page containing a placeholder such as `[[page:<id>]]` (or
  `[[page:{{id}}]]` / `page=...`) no longer yields a `page <id>` source hint or
  `Sources:` entry. Real wikilinks and explicit page ids still render as
  anchors; real ids beside a placeholder survive. Regression:
  `test/view.mjs`. The client chip is `v0.224.0`.

## 0.223.0

- **Continuation prompts recall the task they continue** (`lib/governor.js`): a
  bare `继续`, `continue`, `好的` or similar continuation/acknowledgement now
  carries the most recent substantive user prompts from the session log into
  the retrieval query and view context. Ordinary prompts stay batch-only, a
  topic-bearing prompt such as `继续优化层级索引效果` keeps its own query, and a
  tool-continuation step without a user message stays empty. This stops bare
  continuations from searching Hindsight for the literal word "继续" and
  injecting generic pages. Regression: `test/continuation-query.mjs`. The
  client chip is `v0.223.0`.
- **Fix: fixture relative paths use POSIX separators** (`eval/seed-fixtures.mjs`):
  Windows now reports `src/index.js` (not `src\index.js`) in fixture prompts,
  document ids and contexts, matching the cross-platform test and the seed
  metadata contract.

## 0.222.0

- **Fix: score markers only ride the hierarchy view** (`lib/memory-lane.js`): a
  profile with `retrievalPolicy: hierarchy` but an explicit `viewPolicy: budgeted`
  or `utility` still attached the `‹s=0.93›` marker to recall bullets, which
  those views do not strip. `withScores` is now gated on the resolved view being
  the hierarchy view; a test pins both sides. The client chip is `v0.222.0`.

## 0.221.0

- **Fix: score markers broke page-bullet dedupe** (`lib/retrieval/hierarchy.js`):
  the v0.215 `‹s=0.93›` suffix made `alreadyInPage` miss, so a recall bullet a
  page already carried was re-added as evidence (dedupe 1 → 0 on a fixture).
  Fusion now compares the bare bullet for the matcher and the covered check while
  keeping the marker in the emitted bullet for the compiler. Regression test
  pins the dedupe count. The client chip is `v0.221.0`.

## 0.220.0

- **Fix: semantic score markers could leak through the null-view fallback**
  (`lib/retrieval/hierarchy.js`, `lib/governor.js`): `hierarchyView` strips the
  `‹s=0.93›` markers from its nodes, but when the view returns null (e.g. a
  one-bullet recall) the governor falls back to truncation on the same text with
  the marker included. Added `stripEvidenceScoreMarkers` and used it for the
  fallback base text; a unit test covers the one-bullet null-view case.
  The client chip is `v0.220.0`.

## 0.219.0

- **A semantic tie-break also lowers the count**: using the recall semantic score
  only to break equal lexical scores cut six-question evidence (5.2→4.8,
  11.3→11.0, 19.7→19.2); reverted. With semantic rank, blend, zero-overlap
  fallback and tie-break all negative, the semantic score is not used in evidence
  ranking. The client chip is `v0.219.0`.

## 0.218.0

- **Optimization report** (`docs/OPTIMIZATION-REPORT.md`): the whole hierarchy
  optimization campaign in one place — final defaults for the hierarchy view
  (evidence floor 15, page limit 2, slim, read-ahead, negation, summary 40),
  headline measurements (live delivery 14.2% → 42.1%; six-question evidence
  2.2 → 19.7 lines; needle 8/9 → 9/9), all rejected ideas, and the boundary that
  remains Hindsight-side. The client chip is `v0.218.0`.

## 0.217.0

- **Zero-overlap semantic fallback does not pay**: semantic×0.5 for lexical-zero
  lines kept needle delivery at 9/9 but lowered six-question evidence counts
  (5.2→5.0, 11.3→10.8, 19.7→19.0); reverted, default stays `overlap`.
  The client chip is `v0.217.0`.

## 0.216.0

- **Semantic blend looked good on counts but not on delivery**: a 0.7/0.3
  overlap+semantic blend improved six-question evidence counts (5.2 / 11.8 / 21.0)
  but the ten-task needle set at the light ceiling fell 9/9 → 6/9 (semantically
  similar noise crowded out the fact). Reverted; `semantic` stays an experimental
  rank, not a default. `eval/fact-delivery.mjs` gains a `rank=` key.
  The client chip is `v0.216.0`.

## 0.215.0

- **Semantic evidence ranking (experimental)** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `lib/validate.js`): the hierarchy recall channel now puts
  the bank's `scores.semantic` on each recall bullet as a `‹s=0.93›` marker (the
  compiler strips it); `hierarchyEvidenceRank: semantic` ranks evidence by it.
  Six live questions: 800 5.2 → 4.5, 1,400 11.3 → 11.8, 2,400 19.7 → 21.0 evidence
  lines — a mixed result, so the default stays `overlap` and semantic is an
  experimental setting. Marker never reaches the rendered text. The client chip is
  `v0.215.0`.

## 0.214.0

- **Recall scores are kept, not dropped** (`lib/http-client.js`): `/memories/recall`
  returns per-item `scores.semantic` (~0.9), `scores.final` and `scores.keyword`;
  the normalizer used to discard them. They are now kept on each result as an
  additive field for a semantic evidence-ranking experiment. No ranking behaviour
  changes yet. The client chip is `v0.214.0`.

## 0.213.0

- **Retain outbox operation ids become UUIDs** (`lib/retention/outbox.js`,
  `lib/retention/dispatcher.js`): the Hindsight API validates `operation_id` as a
  UUID, but the outbox sent `op-<40 hex>` — every session retain was dead-lettered
  with a 422 (437 since Dec 11; 62 in the last 24h against 13 successful
  `builtin_retain_ok`). `operationIdFor` now returns a deterministic UUID;
  `wireOperationId` maps a stale `op-` id to a UUID at dispatch so pending replays
  can succeed. Reliability test pins the UUID shape.
- The client chip is `v0.213.0`.

## 0.212.0

- **A memory-only page question at agent level** (`eval/README.md`): a fifth QA
  question around the `/hindsight retain --global` pitfall. Offline the hierarchy
  view keeps the evidence line and query-aware truncation misses it, but a single
  run's view win did not reproduce: three repeats had both arms pass 3/3 (A3-T
  110,004, A3-VH 151,655 tokens per solved task). The agent recovers the answer
  without the injected line. The client chip is `v0.212.0`.

## 0.211.0

- **View vs truncation on identical payloads** (`eval/fact-delivery.mjs`,
  `eval/README.md`): the delivery probe accepts `view=truncate|hierarchy`. On the
  ten-task needle set and the two bulk-page tasks both views deliver everything
  (9/9 and 2/2 at 800 and 2,400 tokens) with identical tokens. A fourth QA
  question (page overview) has the view listing all four page names offline while
  query-aware truncation keeps one, but at agent level both arms pass 4/4 because
  the page names also appear in repo docs. The client chip is `v0.211.0`.

## 0.210.0

- **Two ranking ideas re-measured under the current defaults and dropped**
  (`eval/README.md`): IDF evidence ranking is now worse than overlap (3.8 / 8.8 /
  17.7 delivered evidence lines against 5.3 / 11.8 / 20.0 at 800 / 1,400 / 2,400),
  and score-per-length (density) ranking is identical to overlap; the density
  experiment was reverted. The client chip is `v0.210.0`.

## 0.209.0

- **A hit page's prior reaches its paragraphs** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the bank's page search ranked `Key Decisions` 1.0
  for a Chinese question, but the hit prior only lifted the page heading, so the
  English paragraph carrying `refresh_after_consolidation=false` scored 0.21 and
  was dropped. Descendants now inherit 75% of the page's prior
  (`HIT_DESCENDANT_FACTOR`). The identifier appears in the view; six live questions
  are essentially unchanged (evidence 5.0 / 11.7 / 19.7 at 800 / 1,400 / 2,400;
  labels, paths, summaries the same) and the ten-task needle set still delivers
  9/9 at 800 and 2,400. The client chip is `v0.209.0`.

## 0.208.0

- **Slim excerpts and lists follow the question's terms**
  (`lib/retrieval/hierarchy.js`, `test/hierarchy-view.mjs`): a long prose paragraph
  is cut around the sentence containing the earliest matched query term instead of
  always at its start, and a bullet list keeps the bullets that match the question
  before filling the rest of its 200-token budget. Six live questions are unchanged
  in evidence, labels, paths, summaries and tokens. On the auto-refresh question
  the identifier is still absent because its paragraph node is not selected
  (joint 0.30), while truncation keeps it as part of a contiguous section — a
  selection trade-off, not a truncation bug. The client chip is `v0.208.0`.

## 0.207.0

- **The summary token cap becomes a setting** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `index.js`, `lib/validate.js`, `scripts/config-reference.mjs`):
  `hierarchySummaryTokens` (10..80, default 40) caps each prose summary in slim
  mode. At the 2,400-token ceiling summaries are about half of the payload
  (1,103 of ~2,122 tokens); caps of 25 or 15 add 1.2–1.4 delivered evidence lines
  at 2,400 and 0.9 at 1,400 with labels and paths unchanged. The default stays 40
  because shorter summaries cost context on "why" questions. The client chip is
  `v0.207.0`.

## 0.206.0

- **QA with the shipped defaults and the agent-CLI limit** (`eval/README.md`): the
  memory-QA set at the 800-token ceiling scores 2/3; the failing question had no
  `answer.md` on any attempt while its governed block carried all five expected
  keywords — an agent output problem, not a delivery miss. The ten-task needle run
  at agent level stays unmeasured: no turn cap is too slow, and `--max-turns 12`
  ends tasks with `agent-exit-1` before the checker. Delivery remains measured
  offline (9/9 at 800 and 2,400). The client chip is `v0.206.0`.

## 0.205.0

- **Slim mode no longer truncates bullet lists** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a page section that lists facts as bullets kept only
  its first bullet because the summary cap treated the list as one leaf body.
  Prose still caps at one ~40-token line; lists now keep whole leading bullets up
  to a 200-token budget and mark a cut with `…`. The local-only section keeps all
  three layers and `probeServer`; delivered evidence is 10.3 lines at 1,400 and
  18.8 at 2,400 with read-ahead and negation on. The client chip is `v0.205.0`.

## 0.204.0

- **Memory-QA spot check and the `A3-HV` arm** (`eval/README.md`,
  `eval/arms.example.json`, `eval/selftest.mjs`): three memory-only questions
  (local venv/packages, extraction LLM gateway, user response-language
  preference) answered into `answer.md`. `A3-H` (hierarchy retrieval, truncation
  view) and `A3-HV` (the same payload in the hierarchy view) both passed 3/3 at
  20,161 and 20,230 tokens per solved task — no regression from the view, but the
  questions are too easy to separate the two. The client chip is `v0.204.0`.

## 0.203.0

- **Read-ahead and negation-aware admission ship on for the hierarchy view**
  (`index.js`, `scripts/config-reference.mjs`, `README.md`, `eval/README.md`,
  `eval/arms.example.json`): six live questions show delivered evidence rising
  4.7 → 5.5 lines at 800 tokens, 9.3 → 11.7 at 1,400 and 16.0 → 20.3 at 2,400 with
  labels and paths nearly unchanged. On the ten-task needle set read-ahead alone
  delivers 8/9 at 800 (the larger pool crowds one fact) and read-ahead plus
  negation-aware admission restores 9/9; at 1,400 and 2,400 all configurations
  deliver 9/9. The pressure task passes with the new defaults (A3-HL15RN, 25,047
  tokens per solved task). New arms `A3-HL15RN` (new defaults) and `A3-HL15` pinned
  to the v0.202 defaults. The client chip is `v0.203.0`.

## 0.202.0

- **The eval wrapper disables the agent's MCP servers**
  (`eval/agents/memory-lane.mjs`): default arguments now include
  `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`. The CLI's own codegraph
  and playwright servers were wedging headless runs (one sat 17 minutes); a
  trivial call now returns in 3.4 seconds. A ten-task end-to-end run with the fix
  was still blocked by the CLI's own latency on needle tasks, so the agent-level
  ten-task success rate remains unmeasured.
- **Live delivery updated** (`eval/README.md`): five hierarchy views after the
  reload deliver 53 of 126 evidence lines (42.1%, avg 1,504 tokens) against 14.2%
  (avg 1,577 tokens) before it. The client chip is `v0.202.0`.

## 0.201.0

- **Null results recorded** (`eval/README.md`): near-duplicate evidence
  suppression (Jaccard ≥ 0.7 on top of exact dedupe) produced identical output on
  the six live-bank questions and was reverted; a distilled recall query returned
  the same results as the task prompt on the ten needle tasks; a document-title
  fallback was rejected because real-bank document ids are UUIDs. The client chip
  is `v0.201.0`.

## 0.200.0

- **Live delivery after the new defaults** (`eval/README.md`): the journal around
  the 13:50 reload shows evidence delivery rising from 14.2% (16 views) to 40.8%
  (3 views) at the same token ceiling, with avg kept nodes 8.5 → 9.7.
- **Ten-task re-run after the banks settled**: at 800 tokens the new defaults
  deliver 9/9 against the old configuration's 8/9 (one task rescued); at 2,400
  both deliver 9/9. `s-needle-10-1` is recall variance — its document exists and
  recall returns the profile intermittently — so the probe now retries recovery
  with the prompt and two distilled queries before declaring a task unrecoverable.
  The client chip is `v0.200.0`.

## 0.199.0

- **Ten-task delivery sweep** (`eval/README.md`): a fresh ten-task set probed
  offline with `fact-delivery.mjs`. On the nine tasks with a recoverable profile,
  old and new defaults both deliver 9/9 at 800 and 2,400 tokens; the tenth task's
  profile is not returned by recall at all (0/5 repeats), a retrieval-side gap
  that bounds any compiler change. Delivery is saturated; the new defaults' gains
  are contradiction handling, the 26% smaller read and the slimmer structure. The
  seed-time check that reported 10/10 was too loose and is corrected in the probe
  (exact `timeoutMs`/`retries` pair on one line). The client chip is `v0.199.0`.

## 0.198.0

- **Offline fact-delivery probe** (`eval/fact-delivery.mjs`, `npm run delivery`):
  recovers the expected needle triple by matching the checker's SHA-256 against the
  deployment profiles the bank returns, renders the governed block per
  configuration (including a `cap=` light-ceiling case) and reports delivery and
  tokens without running a model.
- **The probe found a contradiction failure**: on the pressure task the old
  configuration delivered the fact, and the model still failed because the page
  summary said the values were "not retrievable". Slim mode now drops a summary
  that denies the fact when the section or an ancestor carries evidence, and keeps
  ordinary summaries. Six live questions: delivered evidence 15.8 → 16.3 lines at
  2,400 tokens, labels 2.3 → 2.8. The client chip is `v0.198.0`.

## 0.197.0

- **Slim structure ships on for the hierarchy view** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `index.js`, `lib/validate.js`): leaf summaries are capped at
  one ~40-token line with an ellipsis and child paths are dropped
  (`hierarchyStructureDetail`, default `slim`; `full` restores the old rendering).
  Labels and ancestor paths stay.
- **Evidence dedupe**: identity ignores source tags, leading timestamps and
  trailing `| When:`/`| Involving:` metadata, so one fact copied under different
  provenance is admitted once; all delivered lines are now distinct.
- Measured on six live-bank questions: delivered evidence 1.7 → 4.3 at 800 tokens,
  1.2 → 9.0 at 1,400, 2.2 → 15.3 at 2,400, with labels and paths essentially
  unchanged. The light-ceiling needle task still passes (26,532 tokens per solved
  task). The client chip is `v0.197.0`.

## 0.196.0

- **The hierarchy branch reads two pages and carries the bank's score**
  (`lib/memory-lane.js`, `lib/retrieval/hierarchy.js`, `index.js`,
  `lib/validate.js`): `hierarchyPageLimit` (1..10, default 2) replaces the
  five-page read on the hierarchy path only, and a scored hit now travels as a
  `打分：<score>` control line so the compiler weights a page by its real
  relevance instead of a flat prior. Six live questions at 2,400 tokens: payload
  17,902 → 13,239, delivered evidence 2.8 → 3.5, labels 2.2 → 2.2, paths 6.0 →
  5.8; one page would halve the labels. The marker is honoured only on a page
  heading and only before content. The client chip is `v0.196.0`.

## 0.195.0

- **The 15% evidence floor ships on for the hierarchy view** (`index.js`,
  `scripts/config-reference.mjs`, `README.md`, `eval/README.md`): measured on the
  live bank across six questions and three ceilings, it multiplies delivered
  evidence lines 2.4–3.3× while paths and summaries lose under 10% at the normal
  and deep ceilings. At an 800-token ceiling the floor alone moves the
  memory-required needle task from 0/3 to 3/3 (39,473 tokens per solved task
  against 136,935 tokens of failed attempts). The hierarchy view stays opt-in and
  the setting stays configurable (0..60); a reserve never empties the payload.
  New arm `A3-HL15`; `A3-HL` now pins the floor to 0 as the old baseline. The
  client chip is `v0.195.0`.

## 0.194.0

- **The optimization ledger** (`eval/README.md`): every knob added while looking
  for a retrieval gain — read-ahead, evidence floor, IDF ranking, negation-aware
  admission, the rescue fixes and the wrapper context fix — with its arm, what it
  measured and the verdict. Rescue fixes are kept (they stop facts being lost);
  the ranking knobs stay off (no broad gain on any available set); the lexical
  ceiling is named as the boundary that only semantic scoring can move. The client
  chip is `v0.194.0`.

## 0.193.0

- **The light-ceiling win did not reproduce on a fresh set** (`eval/README.md`):
  three fresh needle tasks with the needle confirmed retrievable — A3-HL 3/3 at
  27,086 tokens per solved task and A3-ENF 3/3 at 26,333, paired cost −753
  [−1,798, +532], p=0.29, success identical. The knobs fix a specific failure
  (the baseline losing the fact), not a broad gain; both stay off by default.
- **A regression test for the wrapper context bug** (`test/retrieval.mjs`): the
  real lane and governor run through the wrapper, and the task prompt must select
  the matching fact. The client chip is `v0.193.0`.

## 0.192.0

- **First positive light-ceiling result** (`eval/agents/memory-lane.mjs`,
  `lib/retrieval/hierarchy.js`, `eval/README.md`): the rescue now ranks rescued
  lines with the admission knobs, can evict weaker admitted lines, and includes
  unadmitted evidence from kept sections; the eval wrapper now passes the task
  prompt to the governor instead of only the memory message, which had left every
  arm compiled against an empty question. With `hierarchyEvidenceFloorPct=30` and
  `hierarchyEvidenceNegation=true`, `A3-ENF` solved the light-ceiling needle task
  3/3 at 29,045 tokens per solved task, where `A3-HL` failed 0/3. One task and one
  model family: a mechanism check, not a gate result; both knobs still ship off.
  The client chip is `v0.192.0`.

## 0.191.0

- **The orphan rescue no longer drops a page's facts**
  (`lib/retrieval/hierarchy.js`): an existing `未挂接证据` section used to silence
  the rescue entirely, so a too-large page's evidence vanished with it. Rescued
  lines now merge into that section (or a fresh one) and are ranked by the same
  admission knobs; a payload with no fitting section can be reduced to its facts.
  The result is built by one helper with the same fields as before, and the unit
  fixture pins the rescue.
- **One layer deeper** (`eval/README.md`): at 800 tokens the payload now carries
  one evidence line instead of ten, and still not the deployment profile — the
  next thing to fix is the budget arithmetic, not the rescue. The client chip is
  `v0.191.0`.

## 0.190.0

- **Negation-aware admission** (`lib/retrieval/hierarchy.js`, `lib/governor.js`,
  `lib/validate.js`, `index.js`, `eval/arms.example.json`): a line is de-ranked
  when a negation cue sits within 24 characters after (10 before) a matched term,
  so "the legacy profile is not the deployment profile" cannot outrank the real
  fact. Off by default; the constructed 120-token fixture flips as intended and
  the unit check pins it.
- **An end-to-end null, with the next gap located** (`eval/README.md`): at an
  800-token ceiling `A3-EN` still failed and its payload had no real profile line,
  though recall returns it. The page does not fit and the orphan rescue fills with
  unattached distractor bullets; the rescue is the next thing to fix. The client
  chip is `v0.190.0`.

## 0.189.0

- **Evidence-admission knobs** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `lib/validate.js`, `index.js`, `eval/arms.example.json`):
  `hierarchyEvidenceFloorPct` reserves up to 60% of the view ceiling for evidence
  (with a fallback so the reserve never empties the payload) and
  `hierarchyEvidenceRank: idf` weights rare query terms. Both ship off; `A3-EF`,
  `A3-EFI`, `A3-HL` and `A3-EFL` pin them for ablation.
- **A null result marks the lexical ceiling** (`eval/README.md`): at 2,400 tokens
  neither knob changed the payload; at an 800-token ceiling both arms failed with
  identical payloads and ten evidence lines, none of them the deployment profile.
  The compiler delivered evidence — the wrong near-identical profiles. Further
  gain needs semantic scoring, not more admission knobs. The client chip is
  `v0.189.0`.

## 0.188.0

- **A compiler-pressure benchmark variant** (`eval/make-needle-set.mjs`,
  `eval/README.md`): `--bulk-docs N` adds long operational documents so the page
  built from them exceeds one turn's budget while the deployment values stay
  recall-only. Measured: ~3.2k-token payload against a 2.4k budget, A3-H solved
  2/2 with the needle in the compiled tree; 25 near-duplicate notes still left it
  retrievable (1/1), 60 did not. The client chip is `v0.188.0`.

## 0.187.0

- **Read-ahead is an opt-in setting** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `lib/validate.js`, `index.js`, `eval/arms.example.json`):
  `hierarchyReadAhead` lets a fact question read up to twice its recall budget
  (capped at 4,000 tokens) before the compiler chooses what to inject. It ships
  off, `A3-HR` pins it as a candidate arm, and the planner value is tested.
- **A null result is recorded** (`eval/README.md`): on a 60-distractor set, A3-H
  and A3-HR both solved 1/3; read-ahead recovered nothing because the local
  retriever stops ranking the profile into the read. The bottleneck is retrieval
  ranking, not the compiler, and the hard set is documented as unsuitable for
  compiler claims. The client chip is `v0.187.0`.

## 0.186.0

- **The needle set is leak-proof and finally discriminates**
  (`eval/make-needle-set.mjs`, `eval/seed-fixtures.mjs`,
  `eval/agents/memory-lane.mjs`, `test/retrieval.mjs`): three leaks were closed —
  the profile document no longer lives in the checkout, it is deleted after
  seeding (an agent can read any path), and fixtures are committed git repos so
  each arm gets its own worktree instead of inheriting the previous arm's edit.
  The checker stores only a SHA-256 of the expected values.
- **Pilot**: A3-H passed 3/3 at 23,879 tokens per solved task; A3-T failed 3/3
  after 203,281 tokens per task. First outcome-changing comparison in the repo;
  it measures reading recall as well as pages, not the compiler alone. The client
  chip is `v0.186.0`.

## 0.185.0

- **A sensitive needle set** (`eval/make-needle-set.mjs`, `eval/seed-fixtures.mjs`,
  `eval/agents/memory-lane.mjs`, `eval/README.md`): tasks whose deployment
  profile exists only as a memory document (with staging/legacy/canary
  distractors) and whose checker is a hidden script outside the checkout, plus a
  `HINDSIGHT_EVAL_FACT_LOG` record of whether the governed block carried the
  needle value. A three-task pilot passes 3/3 in both arms; A3-H costs 3,577
  tokens per solved task against A3-T's 8,715. The set separates memory from no
  memory; a page must be seeded from repository files before it can separate
  hierarchy from truncation. The client chip is `v0.185.0`.

## 0.184.0

- **The eval isolation strips the operator's `retrievalPolicy`**
  (`eval/ab.mjs`, `eval/selftest.mjs`): the 0.183 matrix was contaminated —
  every arm inherited `retrievalPolicy: hierarchy` from the operator's profile,
  so the "truncation" control read hierarchy too. The key is now stripped
  unconditionally, with a selftest assertion that it never leaks into a run.
- **The first valid comparison finds no saving** (`eval/README.md`): 5 tasks ×
  2 arms × 3 repeats, all runs passing on the first attempt. A3-H costs 22,802
  tokens per solved task against A3-T's 21,617: +1,185, 95% CI [−158.6,
  +2,310.8], p=0.069, 4 of 5 task clusters signed toward the control. Exploratory,
  not gate evidence; the earlier −327 reading is withdrawn. The client chip is
  `v0.184.0`.

## 0.183.0

- **The memory arms are runnable, and the first real run is recorded**
  (`eval/seed-fixtures.mjs`, `eval/agents/memory-lane.mjs`, `eval/README.md`):
  the seeder writes each fixture's own files into its bank (never the expected
  answer), and the wrapper injects the governed memory before the real CLI.
- **First sample-pack run**: 5 tasks × 3 arms, one model family; every run passed
  on the first attempt. Cost per solved: A3-H 22,836, A3-VH 23,373, A3-T 23,700
  tokens; paired `A3-VH − A3-T` −326.8 tokens, 95% CI [−1,874.8, +1,243.0],
  p=0.62. Exploratory, not gate evidence; the honest reading is "no measured gain
  on this pack". The client chip is `v0.183.0`.

## 0.182.0

- **The eval docs say how to prepare the memory bank** (`eval/README.md`): one
  bank per fixture, built from that repository's own history cut at the task's
  `asOf` and never from the expected answer; reused across arms and recorded with
  `--fingerprint-out`; `--fresh-bank` only derives an id and seeds nothing. The
  generated pack ships empty banks, so its memory arms behave like `no-memory`
  until this is done. The client chip is `v0.182.0`.

## 0.181.0

- **The eval docs say to probe the agent before a run** (`eval/README.md`): an
  unauthenticated or misconfigured CLI fails per invocation and the harness
  records that as a model failure in every row, so a full matrix can look like a
  regression when nothing was measured. One `claude -p` probe line is shown. The
  client chip is `v0.181.0`.

## 0.180.0

- **Absolute-weight evidence ranking was tried and rejected** (`eval/README.md`):
  the earlier probe suggested admission drops a specific fact, so ranking by
  `overlap × √tokens` was tried on the same five questions — 0/5, 1/5, 0/5 at
  800/1,400/2,400 against the baseline's 0/5, 1/5, 1/5. No better, worse at the
  deepest tier, so it was reverted and the negative result recorded. The client
  chip is `v0.180.0`.

## 0.179.0

- **`npm run preview -- --query …`** (`package.json`, `README.md`): a short form
  for the read-only preview, and the published tarball was checked: 145 files,
  1.1 MB packed, the script and `lib/retrieval/preview.js` included, no
  `node_modules`. (`npm pack` needed a temporary cache because this machine's
  npm cache contains root-owned files.) The client chip is `v0.179.0`.

## 0.178.0

- **A preference-only payload is not a declined compile**
  (`lib/retrieval/preview.js`): once the preference block is split off, a payload
  can be nothing but that block. The preview now prints `read only the preference
  block: the lane returned no project memory` instead of `declined`, which would
  blame the compiler for text it never saw. The client chip is `v0.178.0`.

## 0.177.0

- **The preview splits the preference block like the governor**
  (`lib/retrieval/preview.js`): the governor reserves the cross-project block
  before any view sees the candidate, but the preview compiled the whole payload,
  so preferences competed with memory and could be reported as dropped when a
  turn would keep them. It now prints `prefs reserved N token(s)` and
  `view X of Y memory tokens`.
- **An unflattering probe is recorded** (`eval/README.md`): with the split applied
  to both sides, three exact target phrases were carried by the tree in 0/3 cases
  at 800 and 1/3 at 1,400 and 2,400, versus 1/3, 2/3 and 2/3 for query-aware
  truncation. One case kept the page but admitted the evidence line that
  overlapped the question's wording, dropping the specific `autoInject=recall`
  line. Exact-phrase presence is not task success, but it is a reason to measure
  success rather than promote on shape. The client chip is `v0.177.0`.

## 0.176.0

- **The preview command is exercised through the plugin surface**
  (`test/retrieval.mjs`): a fake DSH context captures the descriptor `apply()`
  registers, invokes `preview <question>` against the fake bank and gets the
  rendered report; a missing question returns the error kind. The command path
  had no coverage before this. The client chip is `v0.176.0`.

## 0.175.0

- **The panel docs name the hierarchy block** (`README.md`): the dashboard
  paragraph listed the injection-budget card but not the 层级检索 block added in
  0.151, so a reader could not tell the panel had been extended. The client chip
  is `v0.175.0`.

## 0.174.0

- **The README says how to turn the opt-in on** (`README.md`): it showed only the
  eval-time environment variable, and it did not warn that the two routes differ.
  Retrieval accepts a shared-profile `"retrievalPolicy"` (the profile wins and
  needs no restart); the compiler's `viewPolicy` is a plugin setting, so a
  shared-profile value is ignored. `retrievalPolicy: hierarchy` alone compiles
  nothing unless `viewPolicy` resolves to `truncate` or is set explicitly. The
  client chip is `v0.174.0`.

## 0.173.0

- **The README names the function the governor calls** (`README.md`): the
  query-aware truncate path was credited to `prioritizeSectionsByQuery`, which is
  the text-only alias the tests use; the governor calls
  `selectSectionsByQuery`.
- **The preview says `evidence candidate(s)`** (`lib/retrieval/preview.js`): the
  read line counts what the payload carries, while the view line reports how many
  were kept, so the two readings could be confused. The client chip is
  `v0.173.0`.

## 0.172.0

- **Preference lines are counted apart from recall bullets**
  (`lib/retrieval/preview.js`): the global-preference envelope is part of every
  payload, and its `- [world]` lines were reported as the project's recall
  bullets. Under the hierarchy policy the bullets are fused into `证据：` lines
  anyway, so the old line read `0 recall bullet(s) · 20 evidence line(s)` while
  the preferences were invisible. Preference lines are counted separately now and
  zero counters are omitted. The client chip is `v0.172.0`.

## 0.171.0

- **A pinned policy reports no plan** (`lib/retrieval/preview.js`): when the
  shared profile pins `legacy`/`adaptive`, the lane never runs the hierarchy
  plan, yet the plan line still listed hierarchy channels and a leaf-recall
  budget. It now prints `plan none: the lane read per "legacy", so the hierarchy
  plan did not run`, and the fake-bank check asserts the empty channel list and
  the zero recall budget. The client chip is `v0.171.0`.

## 0.170.0

- **The preview tree is asserted byte-identical to the turn's tree**
  (`test/retrieval.mjs`): a real lane turn runs with the same settings, its
  payload is compiled independently, and the tree must match `buildPreview` byte
  for byte and cost the same tokens. Writing the check found two ways the two
  could differ — the helper's default working directory and the plan inputs.
  The client chip is `v0.170.0`.

## 0.169.0

- **The preview labels where its ceiling comes from**
  (`lib/retrieval/preview.js`): `maxInjectTokens` lives in the plugin's settings,
  which a script or command cannot read, so the number it prints is the schema
  default or the environment. The source reads `maxInjectTokens, schema default
  or env` now instead of a bare name a reader would take for their own setting.
  The client chip is `v0.169.0`.

## 0.168.0

- **The preview resolves the lane's plan inputs from the profile**
  (`lib/retrieval/preview.js`): `recallOptions.max_tokens` and `pageSearchLimit`
  live in the shared profile and win over the bundle row, so a profile with
  `max_tokens: 777` produced a lane read of 777 tokens while the preview reported
  2,000. Both are read from `target.effective` now, and the fake-bank check
  asserts the reported budget follows the profile. The client chip is
  `v0.168.0`.

## 0.167.0

- **The README explains initiative pages** (`README.md`): captured pages read
  `No content yet.` because Hindsight generates the body from `source_query` when
  it processes the capture, and the daemon's `PATCH /pages/nodes/{node_id}`
  accepts only `name`, `parent_id`, `source_query`, `tags` and `max_tokens` —
  there is no field for writing a body. The marker memory carries the summary
  until consolidation runs. The client chip is `v0.167.0`.

## 0.166.0

- **The help line is asserted to name every action** (`index.js`,
  `test/smoke.mjs`): `preview` needed two edits — the action list and the
  description — and nothing checked the second. `COMMAND_ACTIONS` and
  `COMMAND_DESCRIPTION` are exported now, and the smoke test fails if an action
  the dispatcher accepts is missing from the text a user reads. The client chip
  is `v0.166.0`.

## 0.165.0

- **The preview is a command too** (`index.js`, `lib/retrieval/preview.js`): the
  core moved out of the script and `/hindsight preview <query> [--json]` prints
  the same report, with the lane checks every command makes and the journal
  muted. Both the command and the script share one implementation.
- **The transient-retry test has more slack** (`test/retrieval.mjs`): it failed
  once under load because the retry had not been scheduled before the 1 s
  deadline lapsed and the check saw one attempt instead of two; the deadline is
  1.5 s and the hang 3 s now. The client chip is `v0.165.0`.

## 0.164.0

- **The preview names the compiler and its condition**
  (`scripts/preview-hierarchy.mjs`): a tree is compiled only when `viewPolicy`
  resolves to hierarchy, and that policy lives in the plugin's settings, which
  the preview cannot read from the Hindsight profile. It now prints the condition
  instead of implying every turn gets a tree. The client chip is `v0.164.0`.

## 0.163.0

- **The preview's ceiling comes from the profile**
  (`scripts/preview-hierarchy.mjs`): it had a hard-coded 2400 while this
  machine's profile caps a turn at 3000, so the preview under-reported what a
  turn injects. `resolveBudget` takes the deep tier under the adaptive policy
  (capped by `maxInjectTokens`) or the cap itself, the plan line names which one
  applied, and the four cases are asserted. The client chip is `v0.163.0`.

## 0.162.0

- **An empty read is not a declined compile** (`scripts/preview-hierarchy.mjs`):
  the formatter treated a null payload as "nothing shares a word with the
  question", which is a different event — `autoInject: none`, a disabled lane and
  an empty bank all return null before the compiler runs. The preview now prints
  `read nothing: the lane returned no payload (…)` instead of blaming the
  compiler. The client chip is `v0.162.0`.

## 0.161.0

- **The preview reports the policy it actually used**
  (`scripts/preview-hierarchy.mjs`): the shared profile wins over the bundle row,
  so forcing `hierarchy` through the settings layer is not enough. A profile that
  pins `legacy` made the preview read a legacy payload while the header still
  said hierarchy. It now prints `policy hierarchy (forced for this preview)` or
  `policy legacy (the shared profile pins it, so this is what a turn injects
  today)`, and the second case is a legitimate reading of the current turn. The
  client chip is `v0.161.0`.

## 0.160.0

- **The journal mute is tested** (`test/retrieval.mjs`, `lib/log.js`): a read-only
  preview is only read-only if the writer stops. A muted `record` creates no
  file, the muted row never appears after the switch flips back, and an unmuted
  write still lands. A live preview run left the journal byte-identical
  (370,999 bytes before and after). The client chip is `v0.160.0`.

## 0.159.0

- **The preview reuses the lane instead of mirroring it**
  (`scripts/preview-hierarchy.mjs`, `lib/log.js`): copying the lane's reads kept
  drifting (search limit, snippet fallback, version gating) and still left out
  what the lane adds around them — the global-preference envelope and the tool
  guide. The preview now asks the lane for the payload with
  `retrievalPolicy: hierarchy` forced and the journal muted through the new
  `setJournalMuted`, then compiles what comes back.
- `--grain` is gone: the policy classifies its own grain, and a flag that
  disagrees with the payload is worse than no flag. The client chip is
  `v0.159.0`.

## 0.158.0

- **The preview reads the bank the way the lane does**
  (`scripts/preview-hierarchy.mjs`): it had hard-coded a search limit of five,
  skipped a page the daemon would not return, and never ran
  `retainExpandedPages`, so it could show an expanded neighbour the turn would
  have dropped for a version or acl mismatch. All three now mirror the lane and
  the configured `pageSearchLimit` feeds the plan. The client chip is
  `v0.158.0`.

## 0.157.0

- **The payload ceiling is one function, not two expressions**
  (`lib/memory-lane.js`, `scripts/preview-hierarchy.mjs`): the lane computed it
  inline and the preview hard-coded 200,000 characters, so a preview could
  compose a payload the lane would never build — the same question reported 168
  sections through the preview and 129 through the lane's bound.
  `pagePayloadCeiling` is exported by the lane and used by both, and the numbers
  are asserted. The client chip is `v0.157.0`.

## 0.156.0

- **The preview's loopback guard is tested** (`test/retrieval.mjs`): the plugin
  blocks public addresses in code rather than in configuration, and a preview
  tool that reads the bank is one more place that must hold. A child process
  whose config names `https://api.hindsight.vectorize.io` exits 2 with a refusal
  that names the URL, before any request is attempted. The client chip is
  `v0.156.0`.

## 0.155.0

- **The preview is documented** (`README.md`, `docs/UPGRADE.md`): the script
  shipped without a mention in either, so nobody would find it. Both now list
  `scripts/preview-hierarchy.mjs` among the commands that need no model and no
  network, with the two command shapes. The client chip is `v0.155.0`.

## 0.154.0

- **A read-only preview of the compiled payload** (`scripts/preview-hierarchy.mjs`,
  `lib/retrieval/hierarchy.js`): `--query` runs the planner, page search and
  tree walk, leaf recall, fusion and the compiler against the local bank and
  prints the plan, the counts and the tree. No profile write, no journal row, no
  default change, and a non-loopback URL is refused.
- Writing it exposed a hole: `planHierarchyRetrieval` classified its own grain
  and ignored a caller that already knew it, so the preview reported `relation`
  while planning the fact channel order. The planner takes an optional `grain`
  now and the two cannot disagree. The client chip is `v0.154.0`.

## 0.153.0

- **The snapshot's hierarchy counters are asserted** (`test/surface.mjs`): the
  zero shape is part of the panel contract, so the client can tell "the policy
  never ran" from "it ran and delivered nothing". The check runs against the
  mock daemon that already exercises the snapshot. Also verified on the live
  bank this round: `buildDashboardSnapshot` returns in 416 ms with the zero
  shape (the live config is legacy), and the offline rehearsal plus a three-arm
  dry run (`A3-VH,A3-H,A3-T`, 5 fixtures) both pass. The client chip is
  `v0.153.0`.

## 0.152.0

- **The README explains a declined compile** (`README.md`): the section said
  "if nothing matches, the governor falls back to truncation" but not that this
  happens because every component is lexical, nor how to tell the two outcomes
  apart. It now says the compiler declines when no candidate shares a word with
  the question, that this is easy to hit across languages, and that the
  `inject_view` row's `policy: hierarchy` is the way to know whether it ran. The
  client chip is `v0.152.0`.

## 0.151.0

- **The panel shows the hierarchy counters** (`lib/dashboard.js`,
  `lib/ui-client.js`, `test/left-overview.mjs`): `status` has shown them since
  0.112 while the dashboard had no equivalent. The snapshot now carries
  `retrieval.hierarchy` (turns, views, hits, attached, unattached, evidence
  kept/dropped) from the same journal insights `status` reads, and the injection
  card renders a 层级检索 block only when a counter is nonzero, so a journal that
  never opted in renders exactly as before. The client chip is `v0.151.0`.

## 0.150.0

- **A declined compile is documented as identical to A3-T** (`eval/README.md`):
  the compiler returns nothing when no candidate shares a word with the
  question, and the governor then truncates exactly as the control arm would.
  Measured here with the legacy pages payload: an English prompt produced a tree
  (2,229 tokens, two `主题` labels, `viewTurns` 1) while a Chinese prompt over the
  same English pages produced none and truncated (2,331). The docs now say to
  check the `inject_view` rows before comparing arms, because a difference only
  exists on the turns where the compiler actually ran. The client chip is
  `v0.150.0`.

## 0.149.0

- **A view-only candidate arm** (`eval/arms.example.json`, `eval/README.md`,
  `eval/selftest.mjs`): `A3-H` turns on hierarchy retrieval and gets the
  hierarchy compiler only because retrieval selected it, so its result mixes two
  changes. `A3-VH` keeps A3-T's governance and pins `viewPolicy: hierarchy` with
  retrieval left at the default: `A3-VH:A3-T` measures the compiler,
  `A3-H:A3-T` measures the double read. Both stay candidates, the preregistered
  primary is unchanged, and the selftest pins the new arm's shape. The client
  chip is `v0.149.0`.

## 0.148.0

- **The roadmap is asserted to be an ordered index** (`test/config-docs.mjs`):
  the architecture table is oldest-first with one row per release, and a
  mis-sorted or duplicated row would quietly break the only place that lists
  every version next to its rationale. `config-docs` checks no duplicate and
  ascending order, comparing major and minor as integers because `0.100` is the
  hundredth minor and a plain numeric compare reads it as 0.1. The client chip
  is `v0.148.0`.

## 0.147.0

- **Every documented constant has a reader** (`test/hierarchy-view.mjs`): a scan
  of the library found no `console.log`, no `debugger`, no TODO, and no
  reference to code removed in an earlier attempt; it did find three exported
  constants with no reader. `MAX_CANDIDATE_NODES` (256),
  `CHILD_SUPPORT_MIN_COUNT` (2) and `COMPONENT_KEYS` now join the pinned set, so
  the numbers the architecture record states are asserted. The client chip is
  `v0.147.0`.

## 0.146.0

- **The gates CLI report is tested for an exploratory arm**
  (`eval/gates.selftest.mjs`): the unit check covered `ungatedArms` alone. A
  report carrying `A3-H` now runs through `eval/gates.mjs`: the gate result is
  unchanged, `--json` carries `exploratoryArms: ['A3-H']`, and the text output
  says the arm was reported, not gated. The client chip is `v0.146.0`.

## 0.145.0

- **The README index points at the opt-in compilers** (`README.md`): the
  governor paragraph described `viewPolicy: budgeted` only, while `utility`,
  `hierarchy` and the two retrieval policies each have their own section further
  down. One paragraph now names them, with each still opt-in. The client chip is
  `v0.145.0`.

## 0.144.0

- **The README states the structural invariants** (`README.md`): evidence sits
  after the control lines and before the body, one block per fact; `路径：`,
  `过期：`, `上级：` and `命中：` count only while nothing else sits under the
  heading, so a page body cannot move the path, mark the page stale or invent a
  parent; a body heading that demotes onto the page-heading shape takes one more
  level. These rules were only in the architecture record. The client chip is
  `v0.144.0`.

## 0.143.0

- **Fused evidence lands after the control lines** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): since 0.102 the evidence was inserted directly
  under the page heading, ahead of the `路径：` / `命中：` / `过期：` lines the
  composer writes. With the 0.141 rule that a control line counts only before
  content, every real page lost its stale mark and its path. The insertion point
  is now after those lines and still before the body.
- **One block per fact**: a single multi-line evidence block is split by the
  block reader on long lines, and every line after the first lost its `证据：`
  prefix and was read as prose. Each fact is its own block now. On the local bank
  this restored `过期：是` and raised delivered evidence from 1 to 2 lines for a
  fact question, 4 for relation. The client chip is `v0.143.0`.

## 0.142.0

- **An opaque page id keeps its prior** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the 0.139/0.140 guards matched
  `\(pageId: [^)]+\)`, so an id containing a parenthesis stopped the heading
  counting as a page — that page lost its search prior and its forged-heading
  escaping. The id is now matched greedily to the last closing paren, and the
  same holds for an id with a space. The client chip is `v0.142.0`.

## 0.141.0

- **A body cannot rewrite its page's control lines** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a page body that wrote `路径：/伪造/路径`,
  `过期：是` or `上级：…` after its own text could move the path the bank gave,
  mark the page stale with the penalty, or invent a parent summary. A control
  line now counts only while nothing else sits under the heading, and the stale
  judgement moved into that pass — the heading is marked first and the mark
  propagates to its blocks, instead of any block containing the line marking its
  page. The client chip is `v0.141.0`.

## 0.140.0

- **A body heading cannot pose as a page section** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a `# Title (pageId: …)` line inside a page body
  demoted to exactly the heading this compiler writes for a page, and fusion
  took it for one — the body split itself, its evidence moved to the forged
  section, and the footer cited a page id that does not exist. Such a line is
  now demoted one level further and stays a subsection of its page. The client
  chip is `v0.140.0`.

## 0.139.0

- **A quoted marker line marks nothing** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a page body that quotes `命中：是` — the
  documentation for this format does — marked its own subsection as a bank
  search hit, so an unrelated turn could keep that subsection on the prior
  alone. The marker is honoured only on a heading that ends in `(pageId: …)`,
  the shape this compiler writes. The client chip is `v0.139.0`.

## 0.138.0

- **An inline evidence line is not prefixed twice** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the 0.116 split prefixed every piece it produced.
  That is right for bullets and wrong for a page body that writes `证据：…` on one
  line, which rendered `证据：证据：…`. An empty `证据：` marker now yields no line
  either. The client chip is `v0.138.0`.

## 0.137.0

- **The adaptive tiers are tested with the view** (`test/hierarchy-view.mjs`):
  `A3-H` keeps `budgetPolicy: adaptive` with 800/1400/2400, so the view is not
  always compiled at 2400. The first recall of a session takes the deep ceiling
  and fits without compiling; a repeated recall drops to the light tier and the
  compiled tree has to fit 800 tokens. The check drives both turns on one
  governor and asserts the tier, the view count and the delivered size. The
  client chip is `v0.137.0`.

## 0.136.0

- **Greedy selection is bounded on a pathological payload**
  (`lib/retrieval/hierarchy.js`, `test/hierarchy-view.mjs`): scoring is linear
  but selection is not — every round rescans candidates and every candidate
  measures redundancy against everything already selected, so a body with 4,801
  blocks took 117 seconds to compile, which is a hang inside a seven-second read
  deadline. The scan is capped at `MAX_CANDIDATE_NODES` (256), ranked by the same
  joint score with zero redundancy. A payload below the cap is scanned in full,
  so ordinary turns are untouched. Worst case measured 1.4 s afterwards; the
  1,080-block governor fixture had been paying the same cost, so
  `test/hierarchy-view.mjs` dropped from 20 s to 2.4 s. The client chip is
  `v0.136.0`.

## 0.135.0

- **A CRLF page body renders the same tree** (`test/hierarchy-view.mjs`): a
  Windows checkout produces `\r\n` markdown and the composer passes the body
  through unnormalised. Headings, the `证据：` block and the summary all parse,
  and the rendered tree carries no carriage return. A probe confirmed the
  behavior before the check was added. The client chip is `v0.135.0`.

## 0.134.0

- **A stale flag is parsed, not coerced** (`lib/http-client.js`,
  `lib/retrieval/hierarchy.js`, `test/hierarchy-view.mjs`): `Boolean("false")`
  is `true`, so a server that renders its flags as strings would mark every page
  stale and the view would label and penalise all of them. `staleFlag` accepts a
  boolean, `1`, or the strings `true`/`1`/`yes`/`是` and nothing else; the page
  reader and the page tree index share it. The client chip is `v0.134.0`.

## 0.133.0

- **A missing bank degrades to no injection** (`test/retrieval.mjs`): pointing
  the hierarchy policy at a bank the daemon does not have makes every read 404.
  The plan still runs and is journaled, nothing is delivered, nothing throws,
  and no injection row is written. A live probe against a bogus bank id
  confirmed the behavior before the check was written. The client chip is
  `v0.133.0`.

## 0.132.0

- **The upgrade guide covers hierarchy retrieval** (`docs/UPGRADE.md`): the
  capability table named the hierarchy view but not hierarchy retrieval, and the
  honest-boundaries section did not say the component scores are lexical, the
  weights uncalibrated, or that a relation question can deliver no evidence at a
  light tier. The remaining-items list now carries the `A3-H` ablation with the
  exact commands (`make-fixtures` → `ab.mjs --arms A3-H,A3-T`), both run before
  they were written down. The client chip is `v0.132.0`.

## 0.131.0

- **The compiler is fuzzed and probed** (`test/hierarchy-view.mjs`): 120 seeded
  payloads assert that the rendered tree never exceeds the budget, that an
  internal marker never survives, and that every emitted evidence row keeps its
  parentheses balanced. Six hand-written adversarial shapes — an unclosed
  parenthesis, a marker-looking line inside a fence, empty `命中：`/`过期：`/
  `证据：` lines, frontmatter with a duplicate title heading, and a
  4,000-character paragraph — must render without breaking the ceiling. The
  sample costs about 0.1 s. The client chip is `v0.131.0`.

## 0.130.0

- **The capture tool says when the page body arrives** (`lib/memory-lane.js`):
  `hindsight_capture_initiative` either creates a page the bank generates from
  `source_query`, or only records an update marker for an existing page. In both
  cases `read_page` can still return "No content yet" immediately afterwards,
  which reads like a failed capture. The response now says the body is written
  by Hindsight when it processes the capture. The client chip is `v0.130.0`.

## 0.129.0

- **The gate names the arms it did not judge** (`eval/gates.mjs`,
  `eval/gates.selftest.mjs`): the matrix is `A0`/`A1`/`A3`/`A3-T`/`A3-V`, while
  `A3-U`, `A3-R` and `A3-H` run beside them and are reported rather than gated.
  Silence about them is easy to misread as a pass, so the CLI now prints
  `exploratory arms outside the gate matrix: … (reported, not gated)` and
  `--json` carries `exploratoryArms`. Non-gated names are deduped in report
  order. The client chip is `v0.129.0`.

## 0.128.0

- **Every arm's two settings representations must agree**
  (`eval/selftest.mjs`): an arm carries `env` (what the harness applies, with
  the overridden keys stripped from a copy of the profile config) and
  `tunerSettings` (what an operator pins). Nothing forced them to match, so one
  arm could drift and a run would use a configuration different from the one
  the matrix documents. The selftest now compares `tunerSettings.raw.*` with
  `env` for every arm, skipping the structured tier object whose environment
  form is a CSV. The client chip is `v0.128.0`.

## 0.127.0

- **The explicit opt-out is pinned against every retrieval policy**
  (`test/retrieval.mjs`): `autoInject: none` is the kill switch and the eval's
  no-memory arm depends on it. A probe that appeared to show injection under
  `none` was reading the real user config, which outranks an environment
  variable in `effectiveConfig`; a temporary config proved the gate itself is
  correct. The lane now asserts, for `legacy`, `adaptive` and `hierarchy`, that
  the opt-out injects nothing and makes no bank request. The client chip is
  `v0.127.0`.

## 0.126.0

- **The example task file is portable** (`eval/tasks.example.json`): its `cwd`
  values pinned `C:/scratch/memory-eval/…` while `eval/README.md` documents
  that committed templates use `${DSH_EVAL_FIXTURE_ROOT}/…`. The three entries
  now use that variable, so a dry run on this machine resolves them once the
  root is exported. The generated pack, which ships its own `tasks.json` with
  all five categories, drives `A3-H` and `A3-T` with no missing-cwd warnings.
  The client chip is `v0.126.0`.

## 0.125.0

- **A release without documentation fails the suite** (`test/config-docs.mjs`):
  auditing the changelog against the architecture roadmap by hand found that
  0.121 shipped without a roadmap row. The checker now asserts that the version
  in `package.json` has a `CHANGELOG.md` section and a roadmap row, and the
  guard was verified by bumping the version without documenting it and watching
  the suite fail. The 0.121 row is filled in. The client chip is `v0.125.0`.

## 0.124.0

- **The README catches up with 0.116–0.123** (`README.md`): merged-line
  splitting, the parenthesis scan and the compact footer were described only in
  this record and in the architecture notes. The user-facing paragraph now says
  that one recall line is split into its memories, that the split pairs its
  parentheses, and that the footer gives up its own annotation when the ceiling
  would otherwise cost a fact. The client chip is `v0.124.0`.

## 0.123.0

- **Merged lines split with a parenthesis scan** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the 0.116 split stripped the first `(` and the
  last `)`, which left a stray `)` when a group held its own parentheses or
  when text sat between two groups. The scan finds the matching close and keeps
  whatever follows it, so every emitted evidence row is balanced. Verified on
  the real bank: 0 unbalanced rows at every tier. The client chip is
  `v0.123.0`.

## 0.122.0

- **A view with no search hits still reports itself** (`lib/format.js`,
  `test/status-insights.mjs`): the hierarchy status line only printed
  `hits N/M view(s)`, which required a nonzero hit count, so a purely lexical
  tree said nothing about the view behind it. It now prints `N view(s)` in that
  case. Journals with no hierarchy view are unchanged. The client chip is
  `v0.122.0`.

## 0.121.0

- **The hierarchy pipeline is written down in one place**
  (`docs/ARCHITECTURE.md` §36a): the grain plan, the two altitudes on one
  deadline, the pages channel, the recall channel, fusion, the view and the
  journal rows are described as one flow, each step citing the release that
  added it. The version-by-version notes below still hold the detail.
- **`A3-H` describes what it now runs** (`eval/arms.example.json`): the arm's
  description covers the search-hit prior, related-page reads, evidence
  splitting and the compact footer, so an ablation operator is not reading
  0.103 behavior. Its env is unchanged and still pinned by `eval/selftest.mjs`.
  The client chip is `v0.121.0`.

## 0.120.0

- **The hierarchy view is tested inside the memory envelope** (`test/hierarchy-view.mjs`):
  the governor splits a recall into a prefix, a body and a close suffix, and the
  view only sees the body. A check now asserts the unverified-memory prefix, the
  `[global-pref]` heading and footer, and the envelope close all survive a
  compiled tree, that the tree sits inside them, and that the framed result
  stays under the ceiling. The client chip is `v0.120.0`.

## 0.119.0

- **The legacy payload is pinned byte for byte** (`test/smoke.mjs`):
  `composePageSections` output is asserted literally for a fixture that
  carries every hierarchy field — path, stale, search marker — and none of them
  may appear. Every annotation since 0.72 is opt-in, and this is the assertion
  that keeps it that way.
- At the same 2400-token ceiling on the real bank, the legacy path delivered
  2,279 tokens with a `cut from ~` marker and no tree, while the hierarchy path
  delivered 2,399 tokens with two tree labels, two evidence lines and a stale
  marker. Shape difference, not a measured quality claim. The client chip is
  `v0.119.0`.

## 0.118.0

- **The documented constants are pinned** (`test/hierarchy-view.mjs`): the
  README states ρ = 0.6, depth ≤ 4, a 0.35 stale penalty, an expansion cap of
  6, a 0.2 search prior and a 0.5 child-support threshold, and nothing noticed
  if the code moved while the prose did not. One check now asserts both the
  values and the README phrases. It also gives `HIT_SEMANTIC_FLOOR` a reader,
  which was exported without one. The client chip is `v0.118.0`.

## 0.117.0

- **The footer gives up its annotation to buy a fact** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the footer's weights, source pointers and verify
  note are this compiler's own annotation. At a tight ceiling that line was the
  difference between carrying a fact and carrying none. When nothing was
  admitted and evidence is waiting, the footer is repainted compact and
  admission is retried; if that buys nothing the full footer returns. On the
  local bank `fact` and `summary` now deliver 1 to 3 evidence lines at every
  tier; a `relation` question still delivers none because its lines are longer
  than the room left, and `evidence.dropped` reports it. The client chip is
  `v0.117.0`.

## 0.116.0

- **One merged recall line yields several facts** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): Hindsight joins several memories into one bullet
  as `(2026-11-29 …)` groups. On the real bank one evidence line ran to 547
  characters, so the whole line was a single admission unit and at a
  1000-token ceiling none of its facts could enter. Each group is now its own
  evidence line and is admitted on its own; a line without such a group is
  untouched. The ceiling is still tight — at 1000 tokens the room after
  packing was 30 and the cheapest piece cost 32, so 1600 was the first ceiling
  that delivered a fact — but the unit is correct now. The client chip is
  `v0.116.0`.

## 0.115.0

- **No displacement for evidence, with the measurements that decided it**
  (`docs/ARCHITECTURE.md`): a second attempt compared the pending evidence
  line's relevance with each candidate victim's before dropping anything. That
  is the right test, and it never fires on the real bank because the kept page
  sections score higher than the evidence lines by the same measure — 0.78 and
  0.84 against 0.335, 0.112 and 0.112 at an 800-token ceiling. Both attempts
  are recorded so the experiment is not repeated. No runtime behavior changed
  in this release; `evidence.dropped` from 0.114 is the report. The client
  chip is `v0.115.0`.

## 0.114.0

- **Evidence that did not fit is counted** (`lib/retrieval/hierarchy.js`,
  `lib/diagnostics.js`, `lib/format.js`, `test/hierarchy-view.mjs`,
  `test/status-insights.mjs`): `evidence.dropped` counts the lines a kept page
  still could not show. At the light tier the page prose fills the payload and
  no fact arrives — the real bank gave 745 tokens, 7 kept sections, all from
  the bank search, and zero evidence — and that was invisible before.
  `status` now prints `evidence kept/total` when lines were left out.
  Displacing prose was tried in 0.109 and rejected; this release only reports.
  The client chip is `v0.114.0`.

## 0.113.0

- **The governor is tested at a realistic payload size** (`test/hierarchy-view.mjs`):
  every earlier governor check used a few hundred tokens, while a real read is
  tens of thousands — the hierarchy lane returned 19,943 tokens for one
  question here and the delivered message was 2,385. The new check builds a
  payload far over the ceiling and asserts the delivered text stays inside it,
  the view ran instead of plain truncation, nothing internal leaked, and the
  tree survived. The client chip is `v0.113.0`.

## 0.112.0

- **`status` shows how much the bank search supplied** (`lib/diagnostics.js`,
  `lib/format.js`, `test/status-insights.mjs`): the insights reader now also
  reads `inject_view` rows under the hierarchy policy, so the `hierarchy` line
  gains `hits N/M view(s)` and `evidence N` once a view has run. `views`,
  `hits` and `evidenceKept` join the stable zero shape; a journal without a
  hierarchy view prints neither addition. The client chip is `v0.112.0`.

## 0.111.0

- **The rendered tree is pinned** (`test/hierarchy-view.mjs`): one fixed
  payload now asserts the exact body and footer shape — label, indent, path,
  stale line, evidence line, `摘要` prefix, and the weights in the footer. The
  five rendering faults found on real data were each caught by reading output;
  they now fail the suite instead. The client chip is `v0.111.0`.

## 0.110.0

- **A heading is printed once** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a block that holds its heading and body in one
  piece kept the `## …` line in `body`, so the tree printed the label and then
  the same heading again. The global-pref envelope is such a block, so the
  duplicate showed on the real payload. The leading heading line is dropped
  when it names the title the label already shows. The client chip is
  `v0.110.0`.

## 0.109.0

- **A page is kept for its evidence** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a bare heading is scaffolding and was never a
  seed, so a page whose prose was silent but whose folded `证据：` lines
  matched could not be kept for them. Such a heading is now selectable, its
  evidence raises the evidence component, and a page bought only for evidence
  is dropped when no line of it fits, so no title arrives with nothing under
  it. Displacing prose was tried and rejected: it dropped the matching section
  itself when a second evidence line was waiting. The client chip is
  `v0.109.0`.

## 0.108.0

- **The journal counts server-seeded sections** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `test/hierarchy-view.mjs`): `inject_view` now carries
  `hits`, the kept sections that hold the bank search prior. A view held up by
  the server's embedding index looked the same as one held up by lexical
  overlap. On the local bank a 2400-token view was 23 of 23. The client chip is
  `v0.108.0`.

## 0.107.0

- **The internal marker cannot leak** (`lib/governor.js`,
  `test/hierarchy-view.mjs`): the compiler folds `命中：是` away, but a payload
  that fits the budget is delivered without compiling, so the marker reached
  the model on the cheap path. The governor now strips it from every delivered
  message and rewrites that message. The marker is this plugin's own structure
  line, not a content filter. The client chip is `v0.107.0`.

## 0.106.0

- **A bank search hit seeds its page** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/hierarchy-view.mjs`): every component was
  lexical, so a Chinese question over an English page scored zero and dropped
  the page the server's embedding index ranked first. The lane marks a search
  hit with an internal `命中：是` line; the compiler folds it onto the heading,
  passes the prior to that page's blocks, and floors their semantic score at
  `0.2`. A block matching on its own text still outranks it. The marker is
  never rendered, and a first-turn page listing gets no prior. On the real bank
  at 2400 tokens the view went from 7 kept nodes / 1843 tokens to 23 / 2358,
  with a real page-to-section tree. The client chip is `v0.106.0`.

## 0.105.0

- **Fused evidence is separated from delivered evidence** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `test/hierarchy-view.mjs`): the `inject_view` row under
  the hierarchy policy now carries `evidence.kept` and `evidence.rescued`. The
  fusion count is taken before the view trims, so a reader could not tell an
  attached bullet from a delivered one. On the local bank a 2400-token view
  delivered 3 evidence lines and rescued 2 from a page that did not fit. The
  client chip is `v0.105.0`.

## 0.104.0

- **Evidence survives its page being dropped** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): evidence hangs on its page, so a page dropped for
  not fitting took its facts with it. On the local bank that lost two bullets
  while 848 tokens of the 2400 budget went unused. Those lines now move to
  `未挂接证据` and spend only what remains. The oversized page is still
  dropped, and the rescued section is counted in the footer total. The client
  chip is `v0.104.0`.

## 0.103.0

- **The candidate arm is pinned** (`eval/selftest.mjs`, `eval/arms.example.json`,
  `eval/README.md`): a selftest now fails if `A3-H` loses the hierarchy
  retrieval policy, starts pinning the view policy, changes its ceiling, or if
  the P2 gate's preregistered primary stops being `A3-V:A3-T`. The arm
  description matches the shipped behavior, and the eval README names the
  rows that attribute a run: `retrieval_policy`, `inject_view` `reasons`, and
  the `status` `hierarchy` line. The client chip is `v0.103.0`.

## 0.102.0

- **Evidence stays with its page** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): fused `证据：` now sits directly under the page
  heading instead of after the page's last subsection. Fusion splits the
  payload on `(pageId: …)` headings, so a subsection is not mistaken for a
  page. Evidence lines count toward that page's content score; without that, a
  page whose body was unrelated but whose evidence answered the question
  scored zero and was dropped with the evidence. A bullet block is no longer
  labelled `摘要：`, and the footer's total is never below the part kept. Found
  by reading a real payload. The client chip is `v0.102.0`.

## 0.101.0

- **The footer reports what was rendered** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a node's `tokens` is measured before evidence
  lines are admitted, so the footer's kept-token number understated the
  payload — on the local bank it said ~342 while the body was 526 tokens. The
  footer now counts the rendered body, evidence included. The client chip is
  `v0.101.0`.

## 0.100.0

- **A page keeps its own sections** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the synthetic section heading is `##`, so a body
  that also opened `##` closed the page and started a sibling root. Body
  headings are now demoted one level and a body heading that only repeats the
  page title is dropped. On the local bank this took 20 roots to 2, one per
  page, and kept `pageId` / `路径` on the node that has the content.
- **A paragraph is content, not structure**: a block with no heading gets a
  60-character label instead of a whole paragraph, and a path is built from
  headings only. Longest title and path on the real bank both fell under 90
  characters. The client chip is `v0.100.0`.

## 0.99.0

- **A wrapped body stays under its node** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a body that holds several lines used to leave
  its second line at column zero, so the tree read as if a new topic started.
  Every line now takes the same pad, and blank lines stay blank. Found by
  rendering a real page whose bullet block held two memories. The client chip
  is `v0.99.0`.

## 0.98.0

- **Page frontmatter is not injected** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a Hindsight page opens with YAML frontmatter
  (`id`, `type`, `title`, `description`, `timestamp`). The hierarchy path now
  drops that block instead of spending budget on it, and its closing `---`
  fence no longer becomes a child's `上级：` line. Found by running the
  pipeline against the local bank's real pages. The strip needs both fences
  within 80 lines; the legacy composer is unchanged. The client chip is
  `v0.98.0`.

## 0.97.0

- **A repeated sentence is not paid for twice** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/hierarchy-view.mjs`): a recall bullet whose words
  the page already contains is counted as attached but not rendered again
  under that page. The comparison normalises whitespace and strips the
  `[fact]` style prefix; a fragment under 8 characters is never treated as a
  repeat. The journal gains `deduped` when it is nonzero. The client chip is
  `v0.97.0`.

## 0.96.0

- **`status` summarises hierarchy turns** (`lib/diagnostics.js`, `lib/format.js`,
  `test/status-insights.mjs`): `activity.insights.retrieval.hierarchy` counts
  hierarchy turns, the grain mix, and the attached/unattached totals, and the
  human `status` prints them on their own line. The `routing` line is
  unchanged, and the new line appears only after a turn actually used the
  policy. Counts and labels only. The client chip is `v0.96.0`.

## 0.95.0

- **`inject_view` says why a section was kept** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `test/hierarchy-view.mjs`): under the hierarchy policy
  the row now carries `reasons`, counting kept sections as `seed`, `ancestor`,
  `child`, `sibling`, `merge`, `related`, or `unattached`. The counts sum to
  `kept`. An ablation can tell a section that matched on its own text from one
  a parent, child, sibling, or named edge pulled in. Legacy and budgeted rows
  keep their old shape. The client chip is `v0.95.0`.

## 0.94.0

- **A related edge survives a fact question** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): the hierarchy view keeps a page named by
  `关联：` / `related:` for every grain, not only for a summary or relation
  question. The named page does not have to overlap the question itself,
  because the link is the reason to read it. Version and acl still gate it.
  A heading target brings its non-bare children. The client chip is
  `v0.94.0`.

## 0.93.0

- **Related pages named by a hit** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/retrieval.mjs`): a hierarchy hit may name up to
  two pages with `关联：` or `related:`. Only a page already in the tree is
  read. A stale target is not read. A different version or acl is dropped
  after the read. Names that are not in the tree are ignored, and expansion
  does not crawl onward. The client chip is `v0.93.0`.

## 0.92.0

- **Parent lines are not reserved up front** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): hierarchy packing measures a page without its
  `上级：` line. The line is added only when that parent was not kept and the
  line still fits. A parent section that fits is no longer crowded out by the
  stand-in. The client chip is `v0.92.0`.

## 0.91.0

- **Hierarchy packing keeps looking** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a section that does not fit the character
  ceiling is skipped, and later sections that do fit are still included.
  The first page is kept even when it alone exceeds the ceiling. The legacy
  composer still stops. The client chip is `v0.91.0`.

## 0.90.0

- **Parent lines skip metadata** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): `上级：` no longer copies `version`, `acl`, or
  other metadata from the parent. Those tags stay in the page body for the
  constraint check. The line is the next plain sentence, or absent when the
  parent has only tags. The client chip is `v0.90.0`.

## 0.89.0

- **Expanded pages keep the hit's version and acl** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/retrieval.mjs`): after a hierarchy read, an
  ancestor, child, or sibling is injected only when its `version` and `acl`
  match a hit that reached it. The hit itself stays. A missing tag matches
  only a missing tag. The page tree does not carry those tags, so they come
  from the page body. The client chip is `v0.89.0`.

## 0.88.0

- **Unmatched bullets are admitted one at a time** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): bullets under `未挂接证据` are no longer one
  block. Each is admitted with the leftover budget, overlap with the current
  question first. A long unmatched fact cannot hide a later short one. An
  empty heading is not shown. The client chip is `v0.88.0`.

## 0.87.0

- **Relevant evidence first** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): when leftover budget cannot hold every evidence
  bullet, bullets that overlap the current question are admitted first. Bullets
  that still fit after that are kept, and the rendered order stays the page
  order. Both stay when the budget holds them. Overlap is lexical, not an
  embedding. The client chip is `v0.87.0`.

## 0.86.0

- **Evidence bullets are admitted one at a time** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): an evidence block that holds several bullets is
  no longer all or nothing. A bullet that does not fit is skipped, and a later
  short bullet can still be kept. The matching fact stays ahead of the
  evidence. The client chip is `v0.86.0`.

## 0.85.0

- **Evidence uses leftover budget** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): a page is admitted without its `证据：` lines.
  Those lines are added only while budget remains, and a line that does not
  fit is dropped before the matching fact. A path the page named also
  replaces the heading stack for the blocks under that page. The client chip
  is `v0.85.0`.

## 0.84.0

- **Unmatched evidence survives trimming** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): when the hierarchy view rewrites a recall, the
  `未挂接证据` section stays after the matching pages if the budget has room.
  An unrelated page is still dropped. The section is not kept when nothing
  else matched, so the governor can still fall back to truncation. The client
  chip is `v0.84.0`.

## 0.83.0

- **Structural lines stay with the page** (`lib/retrieval/hierarchy.js`,
  `test/hierarchy-view.mjs`): when the hierarchy view rewrites a recall,
  `路径：`, `过期：是`, `上级：` and `证据：` stay on the heading that owned
  them instead of being scored as separate blocks. A path the page named
  replaces the heading-stack fallback. The stale penalty is unchanged. The
  client chip is `v0.83.0`.

## 0.82.0

- **Parent line only when the parent is absent** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/hierarchy-view.mjs`, `test/retrieval.mjs`): a
  child page no longer repeats `上级：` when the parent section is in the same
  payload. The line remains when the character ceiling drops the parent. The
  hit stays ahead of the expanded parent, and nothing extra is fetched. The
  client chip is `v0.82.0`.

## 0.81.0

- **Current-question grain** (`lib/retrieval/hierarchy.js`, `lib/governor.js`,
  `test/hierarchy-view.mjs`): hierarchy-view weights follow the newest user
  message. Overlap still uses the recent task text, so an older summary or
  relation turn does not change the current grain. Callers can pass `grain`
  explicitly. The client chip is `v0.81.0`.

## 0.80.0

- **Hierarchy retrieval candidate arm** (`eval/arms.example.json`,
  `eval/README.md`): `A3-H` pins the same governance as `A3-T` and sets
  `retrievalPolicy: hierarchy`. `viewPolicy` stays `truncate`, so an over-budget
  recall uses the hierarchy compiler only because retrieval selected it. The
  preregistered primary remains `A3-V:A3-T`. This arm is not a measured win and
  does not change the shipped default. The client chip is `v0.80.0`.

## 0.79.0

- **Hierarchy retrieval selects the hierarchy view** (`lib/governor.js`,
  `lib/governor/utility.js`, `test/hierarchy-view.mjs`): when
  `retrievalPolicy` is `hierarchy` and `viewPolicy` is still `truncate`, an
  over-budget recall is trimmed by the hierarchy compiler. The journal row
  sets `inferred: true`. An explicit `budgeted` or `utility` view is not
  replaced. The stored default stays `truncate`. The client chip is
  `v0.79.0`.

## 0.78.0

- **Stale hit label** (`lib/retrieval/hierarchy.js`, `lib/memory-lane.js`,
  `test/hierarchy-view.mjs`, `test/retrieval.mjs`): under
  `retrievalPolicy: hierarchy`, a page the bank marked stale is still returned
  when search hit it, and the section is labeled `过期：是`. The hierarchy view
  subtracts 0.35 from that page's joint score. Freshness stays 0, because a
  boolean is not a measured age. Stale neighbours are still not expanded.
  `legacy` and `adaptive` are unchanged. The client chip is `v0.78.0`.

## 0.77.0

- **Parent context line** (`lib/retrieval/hierarchy.js`, `lib/memory-lane.js`,
  `test/hierarchy-view.mjs`, `test/retrieval.mjs`): under
  `retrievalPolicy: hierarchy`, a child page whose parent was already read
  gains one `上级：` line from that parent. The line skips headings and path
  labels and is capped at 160 characters. A root page does not invent a
  parent, and no extra page is fetched. `legacy` and `adaptive` are unchanged.
  The client chip is `v0.77.0`.

## 0.76.0

- **Summary recall budget** (`lib/retrieval/hierarchy.js`, `lib/memory-lane.js`,
  `test/hierarchy-view.mjs`, `test/retrieval.mjs`): under
  `retrievalPolicy: hierarchy`, a summary question still requests leaf recall,
  but at half the configured `recallMaxTokens` once that half is at least 400.
  Fact and relation questions keep the full budget. A smaller configured budget
  is not raised. The journal row records `recallBudget`. `legacy` and
  `adaptive` are unchanged. The client chip is `v0.76.0`.

## 0.75.0

- **Recall attached to pages** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/hierarchy-view.mjs`, `test/retrieval.mjs`): under
  `retrievalPolicy: hierarchy`, a recall bullet that lexically overlaps a page
  is written under that page as `证据：`. A bullet that overlaps nothing stays
  under `未挂接证据`, so a wrong page cannot hide a fact. The journal row
  counts `attached` and `unattached`. `legacy` and `adaptive` are unchanged.
  The client chip is `v0.75.0`.

## 0.74.0

- **Page-tree expansion** (`lib/retrieval/hierarchy.js`, `lib/memory-lane.js`,
  `test/hierarchy-view.mjs`, `test/retrieval.mjs`): under
  `retrievalPolicy: hierarchy`, a page hit also reads its ancestors from the
  bank's existing page tree. A fact question may add children; a summary or
  relation question may add siblings. Stale neighbours are not read. The
  section includes a `路径：` line. `legacy` and `adaptive` do not walk the
  tree, and there is still no second vector search. The client chip is
  `v0.74.0`.

## 0.73.0

- **Bidirectional hierarchy retrieval** (`lib/retrieval/hierarchy.js`,
  `lib/memory-lane.js`, `test/retrieval.mjs`): opt-in
  `retrievalPolicy: hierarchy`. A fact question recalls details first and then
  reads pages as ancestor context. A summary or relation question reads pages
  first and still requests leaf recall, so a wrong upper page cannot hide a
  fact. The second read is skipped when the shared deadline has under 400 ms
  left. The journal row records `grain` and `channels`
  (`hierarchy-retrieval@1`). `legacy` and `adaptive` are unchanged. This does
  not add an index. The client chip is `v0.73.0`.

## 0.72.0

- **Hierarchy-aware context assembly** (`lib/retrieval/hierarchy.js`,
  `lib/governor.js`, `test/hierarchy-view.mjs`, README): opt-in
  `viewPolicy: hierarchy`. A recall is compiled into explicit parent / ancestor
  / child / path nodes, scored as content + path + summary + context with
  query-side weights (fact, summary, relation), then expanded along parent and
  related edges only inside the seed's version and acl. The injected text is a
  tree, not a flat chunk list. Lexical overlap stands in for component
  similarities; caller-supplied scores in `[0, 1]` are used when present.
  Freshness stays 0 unless a node carries it. The default remains `truncate`.
  This does not embed, search ANN, or add a vector store. The client chip is
  `v0.72.0`.

## 0.71.1

- **A directory is no longer read as an empty journal** (`lib/observability/trace-audit.js`,
  `test/smoke.mjs`): `readMemoryViewRows({ path })` promised `ok:false` for an
  unreadable path, but on Windows `statSync(dir).size` is 0, so the tail reader
  returned `''` before it ever opened the handle and the audit reported a
  successful, empty journal. The path is now stat-ed first and a non-regular
  path (directory, device or socket) fails with "journal path is not a regular
  file". Linux was already failing through `EISDIR` at the read, so the
  cross-platform contract is now identical. No change for regular files.

## 0.71.0

- **Fill the space under the activity heatmap**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the activity card stretches
  to the composition cards beside it. Day cells stay 26px wide and grow
  taller to fill that height, instead of leaving a gap under the grid. The
  client chip is `v0.71.0`.

## 0.70.0

- **Make the activity cells readable**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): each day is 26px instead of
  13px. The card still hugs the grid, so it does not stretch across the row.
  The client chip is `v0.70.0`.

## 0.69.0

- **Shrink the activity heatmap**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): each day is a fixed 13px
  cell, and the card sizes to that grid instead of stretching across the row.
  Month labels can spill into the next empty column. The client chip is
  `v0.69.0`.

## 0.68.0

- **Stop leaving holes beside tall cards**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the heatmap keeps the wide
  column and the two composition cards stack beside it. Conclusions and
  preferences each take a full row. Recent documents sit with pages, away
  from the short rank cards. Conversation and sidebar cards pack in columns
  so a short card no longer opens a gap under its row. The client chip is
  `v0.68.0`.

## 0.67.0

- **Cards hug their content**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): overview, conversation, and
  sidebar grids no longer stretch a short card to the tallest one in the row.
  Stat tiles also stop growing to fill the growth chart. The client chip is
  `v0.67.0`.

## 0.66.0

- **One-line page title**
  (`lib/ui-client.js`, `test/smoke.mjs`, `test/left-overview.mjs`, README):
  the English `MEMORY INSIGHTS` kicker and the `本地记忆系统` eyebrow are gone.
  The title and the bank line sit on one row, matching the Context Insights
  page head. The client chip is `v0.66.0`.

## 0.65.0

- **Session cards and growth bars fill their cell**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): each session card drops the
  36px donut and draws a full-width share bar. The three counts spread across
  the card. Daily growth bars use the whole day column instead of a 26px cap.
  The client chip is `v0.65.0`.

## 0.64.0

- **Share bars in composition legends**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): memory and link legends
  draw a bar between the name and the count, so a wide card is not an empty
  gap. Donut cards no longer reserve a fixed 155px height. The client chip
  is `v0.64.0`.

## 0.63.0

- **Rank bars fill the card**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): entity, tag, status,
  failure, and source rows no longer keep a 64px bar beside an empty label.
  The bar grows with the card. Cards and stat tiles also use the stronger
  `dsh-context` border. The client chip is `v0.63.0`.

## 0.62.0

- **Text-only card titles and stat tiles**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): cards and summary tiles drop
  the colored icon chips. Titles are 12px / 600, matching the Context Insights
  card heading, and each stat is just its label, number, and note. The client
  chip is `v0.62.0`.

## 0.61.0

- **Flat cards and stat tiles**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): cards and summary tiles
  drop the accent wash and the hover lift. They use a solid layer background,
  and only the light theme keeps the small card shadow that `dsh-context`
  uses. The client chip is `v0.61.0`.

## 0.60.0

- **Flat page header, matching dsh-context**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the conversation tab, left
  overview, and right sidebar drop the gradient header card and the corner
  glow. The title is a 20px / 500 page heading, and the bank id shares one
  line with the last refresh time. The client chip is `v0.60.0`.

## 0.59.0

- **Denser overview, matching dsh-context cards**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): headers shrink to a 20px
  title with 10px 12px padding, and cards use the same 10px 12px inset and
  12px radius as the Context Insights page. Entity, tag, status, failure,
  source, document, and page cards share one auto-fill grid, so the failure
  list no longer stretches across an otherwise empty row. The client chip is
  `v0.59.0`.

## 0.58.0

- **Page inset follows dsh-context**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the conversation tab, left
  overview, and right sidebar keep the full width, but no longer sit flush
  against the pane. The inset is `dsh-context`'s page gap: 7px in the dark
  theme and 9px in the light theme. The client chip is `v0.58.0`.

## 0.57.0

- **Conversation tab and right sidebar fill their panes**
  (`lib/ui-client.js`, `test/left-overview.mjs`, `test/smoke.mjs`, README):
  the shared shell no longer caps the conversation tab at 1120px, and the
  right sidebar drops its side padding. Both surfaces show the same
  `v0.57.0` client chip as the left overview.

## 0.56.0

- **Left overview fills the panel width**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the `记忆系统` page no
  longer sits in a centered 1180px column. Side padding is removed, the top
  reading and global-preference cards stretch to the same height, and the
  8-week heatmap grows with the card instead of staying an 11px grid. The
  client chip is `v0.56.0`.

## 0.55.0

- **Left overview can act on the reading and shows global preferences**
  (`lib/ui-client.js`, `test/left-overview.mjs`, `test/smoke.mjs`, README):
  the busiest-day sentence is now a button. Clicking it filters the session
  board to that local day, and clicking again clears the filter. Beside the
  reading, the page shows the global preference bank already in the snapshot:
  node and observation counts, last write, recall mode, and up to three
  preference lines. The client chip is `v0.55.0`.

## 0.54.0

- **Left overview opens with a reading**
  (`lib/ui-client.js`, `test/left-overview.mjs`, `test/smoke.mjs`, README):
  the `记忆系统` page now leads with up to three sentences drawn from data
  already on the page: the busiest day in the last 8 weeks, the largest
  failure group, and the most common document source. The conversation tab
  does not show this reading. The client chip is `v0.54.0`.

## 0.53.0

- **Left overview explains failed operations**
  (`lib/dashboard.js`, `lib/ui-client.js`, `test/left-overview.mjs`,
  `test/surface.mjs`, `test/smoke.mjs`, README): the snapshot also reads
  `/operations?limit=100&status=failed` and keeps that window separate from the
  recent operation list. The `记忆系统` page groups those failures by task and
  stage (for example 心智模型 · 撤回) and shows a short reason such as
  `超时 300 秒`, without the daemon's raise-the-limit advice. The client chip
  is `v0.53.0`.

## 0.52.0

- **Left overview ranks real source and status counts**
  (`lib/dashboard.js`, `lib/ui-client.js`, `test/left-overview.mjs`,
  `test/surface.mjs`, `test/smoke.mjs`, README): document sources are counted
  across the loaded window, not the eight visible rows, and operation status
  uses the bank totals (已完成 / 失败 / 已取消) instead of the latest task
  types. Session cards show memory units. Heatmap tooltips include the
  observation / experience / world split. The client chip is `v0.52.0`.

## 0.51.0

- **Left overview adds an 8-week heatmap and a link donut**
  (`lib/dashboard.js`, `lib/ui-client.js`, `test/left-overview.mjs`,
  `test/surface.mjs`, `test/smoke.mjs`, README): the snapshot now also reads
  `/stats/memories-timeseries?period=90d` and keeps it separate from the 7-day
  chart. The `记忆系统` page renders the last 8 weeks as a clickable activity
  grid (same day filter as the chart) and a link-type donut (实体 / 语义 / 时间 /
  因果). The client chip is `v0.51.0`. Reload DSH to see the new browser half.

## 0.50.0

- **Left overview matches more of the Context Insights page**
  (`lib/ui-client.js`, `lib/dashboard.js`, `test/left-overview.mjs`,
  `test/surface.mjs`, `test/smoke.mjs`, README): the `记忆系统` left page now
  places the six KPI tiles beside the 7-day chart, and clicking a day filters
  the session board to sessions written that local day. Entity, tag and
  operation-type lists use proportional bars. Session cards show a document
  share ring and can be searched or sorted by recency / document count. The
  header shows `v0.50.0`, and a re-executed client bundle refreshes its
  stylesheet instead of keeping the first `<style>` tag. Growth and recent
  documents now receive the snapshot directly — the previous wrapper hid a
  non-empty series behind "暂无新增记忆". The session window cap rises from 8
  to 24; totals are still counted before the slice. The page stays bank-wide
  and still omits `InjectionCard`. Reload DSH to see the new client bundle.

## 0.49.0

- **Left overview redesigned after `dsh-context` Context Insights**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the `记忆系统` left-sidebar
  page now has a `MEMORY INSIGHTS` header and `记忆系统总览` title, a six-tile
  KPI band (记忆节点 / 文档 / 活跃会话 / 管理页面 / 待整理 / 失败操作), a 7-day
  growth chart, a conic-gradient memory-composition donut, three compact
  ledgers (recent documents, pages, operations) and cross-session memory cards.
  It keeps the earlier guarantee: this page is bank-wide and never renders the
  current session's injection budget/runtime (`InjectionCard`). The conversation
  tab and right-sidebar pane keep the full dashboard. Smoke pins the
  `MEMORY INSIGHTS` / `记忆系统总览` markers and asserts `LeftOverview` has no
  `InjectionCard`. DSH must reload the client bundle (or restart the desktop
  app) to see the new browser half.

## 0.48.0

- **Left overview shows bank-wide summary, not session-bound detail**
  (`lib/ui-client.js`, `test/smoke.mjs`, README): the `记忆系统` left-sidebar
  overview previously rendered the same full dashboard as the conversation tab
  and right pane, including the current session's injection-budget/runtime card
  and composition/entities/memories cards. It now renders a deliberately
  aggregate view — status, bank, growth, documents, operations, pages and
  cross-session activity — under the label
  `记忆库汇总 · 跨会话，不随当前会话变化`. The conversation tab and
  right-sidebar pane keep the full dashboard (including session injection
  budget/runtime). Smoke pins the new label and the omission of `InjectionCard`
  from the left mount. **DSH must reload the page/client bundle to serve the new
  browser half.** No host/API/record behavior change; no model/gate change.

## 0.47.0

- **Local installation verification** (`scripts/verify-live.mjs`,
  `test/local-install.mjs`): a `link:` dependency can silently point at another
  checkout or a stale copy while repo tests stay green. `verify-live.mjs` now
  reports an `install` check:
  - **Inspection.** `inspectLocalInstall()` reads the running DSH profile's
    `package.json`, `node_modules` resolution and `dsh.profile.bundles`, then
    compares the real path and installed version with this checkout. Divergent
    links, stale versions and missing bundle entries are FAIL; a missing profile
    is NOTE (the plugin may run from another profile).
  - **Coverage.** `test/local-install.mjs` (6 checks: linked profile pass,
    missing profile note, missing dependency, missing node_modules link,
    divergent target fail, missing bundle fail, read-only inspection) joins npm
    test/CI. README restart-verification docs describe the new check.
  - **Local run-through evidence on this machine:** `verify-live.mjs --ui-url`
    passes `ui`, `ui-live`, `install`, `config`, `server`, `health`, `bank`,
    `stale`, `recall` and `tuner`; the plugin manager reports
    `@jameryw/dsh-hindsight-tuner` 0.47.0 installed/enabled from this checkout;
    live read-only tools (`hindsight_list_pages`, `hindsight_diagnose`) return
    the seeded bank's pages/diagnostics.
  - **Honest limits.** This checks the profile install and the live records, not
    that a fresh process loaded every byte in memory; a running DSH may still
    need a reload after a runtime code change. It does not prove memory benefit
    or run P1/P2/P3.

## 0.46.1

- **Randomized-assignment end-to-end verification** (`test/make-fixtures.mjs`):
  after generating the sample fixture pack and proving the solver run, the test
  now writes a `random-assignment@1` manifest for two no-memory arms and runs
  the real `eval/ab.mjs --assignment`. It asserts five rows (one per task, not
  one per task×arm), each row's arm matches the manifest, and the report carries
  `assignment.assignedRuns:5`/`counterfactual:false`. No runtime behavior
  changed; this closes the gap between the v0.46 planner unit test and a real
  filtered harness run. Version 0.46.1.

## 0.46.0

- **Randomized assignment planning (experimental P2R)** (`eval/assignment.mjs`,
  `eval/ab.mjs`, `eval/harness.mjs`, `test/assignment.mjs`): P1/P2 are paired
  designs, but a later cost/effect question may want one randomized arm per
  task/repeat. v0.46 adds reproducible planning/validation without claiming a
  causal estimator:
  - **Planner.** `random-assignment@1` is category-stratified, deterministic
    (sha256-seeded shuffle) and balanced per category (arm counts differ by at
    most one where the category size allows), with one arm per task/repeat. It
    records `counterfactual:false`, seed, repeats and per-category balance.
    `validateAssignment` checks schema/completeness/duplicates/arms/repeats and
    balance; `assignmentLookup` maps task/repeat to arm.
  - **Harness/CLI.** `evaluate` accepts an optional `shouldRun({task,arm,repeat})`
    filter; `eval/ab.mjs --assignment <manifest>` validates before any worktree,
    agent or bank call, runs only assigned units, records assignment metadata in
    plan/report, and warns when combined with `--primary` (paired gates are not
    valid for this design). The planner CLI writes a frozen JSON manifest.
  - **Tests/docs.** `test/assignment.mjs` (6 checks: determinism, completeness
    and per-category balance, validation rejects missing/duplicate/unknown,
    lookup, harness shouldRun filtering, CLI write/refusal) joins npm test/CI.
    eval README P2R section, README quick start, ARCHITECTURE §35 + 0.46
    roadmap; version 0.46.0.
  - **Honest limits.** This is a plan, not a causal analysis: no propensities,
    counterfactual/off-policy numbers or gate conclusions; small categories may
    be uneven; freeze the seed/manifest before running. A real randomized P2R
    still needs a preregistered estimator, frozen fixtures and banks.

## 0.45.0

- **Fixture-pack end-to-end proof** (`eval/agents/fixture-solver.mjs`,
  `test/make-fixtures.mjs`): v0.44 proved each generated fixture's check
  individually; v0.45 proves the generated pack runs through the real P1/P2
  harness as a set:
  - **Solver.** A test-only, `EVAL_FIXTURE_SOLVER=1`-gated agent identifies the
    generated fixture from cwd, writes only its static reference files and
    prints minimal usage JSON; refuses unknown cwds and is not a model
    substitute.
  - **Integration.** `test/make-fixtures.mjs` generates the pack, then runs the
    real `eval/ab.mjs` (`--arms A0 --no-isolate`, solver as `--agent-command`)
    and requires five tasks/rows with zero failures. This exercises task
    loading, cwd handling, agent spawn, checks, report rows and cleanup for
    generated fixtures.
  - **Docs.** eval README sample-pack section notes the end-to-end proof;
    ARCHITECTURE §34 + 0.45 roadmap; version 0.45.0.
  - **Honest limits.** The proof is about harness/fixture wiring only, not model
    ability, memory benefit or P1/P2 gates; the solver is env-gated and disabled
    by default; the pack remains a sample, not the frozen protocol set.

## 0.44.0

- **Sample model-runnable fixture pack** (`eval/make-fixtures.mjs`,
  `test/make-fixtures.mjs`): real P1/P2 runs need prepared fixtures, so the
  harness could only be exercised offline. v0.44 adds a small sample generator:
  - **Generator.** `node eval/make-fixtures.mjs --out <dir> [--verify]
    [--force] [--json]` writes one real git checkout per preregistered category
    (`convention`, `needle`, `stale-trap`, `multi-turn`, `no-memory`) with a
    deterministic failing check, fixed commit dates and reference fixes.
    `--verify` copies each repo to scratch, applies the reference and proves the
    baseline fails / reference passes; generated repositories stay unsolved. It
    also writes `tasks.json` (fixed `asOf`,
    `${DSH_EVAL_FIXTURE_ROOT}/<id>` cwd) and a usage README.
  - **Usage.** Export `DSH_EVAL_FIXTURE_ROOT` and run `eval/ab.mjs` with a real
    agent preset; dry-run first. A3 still needs a prepared Hindsight bank/pages.
  - **Tests/docs.** `test/make-fixtures.mjs` (6 checks: five categorised
    fixtures, baseline-fail/reference-pass, real `readTasks` acceptance, fixed
    commit date, existing-directory refusal/force, CLI help/unknown option,
    no user-home writes) joins npm test/CI. eval README sample-pack section,
    README quick start, ARCHITECTURE §33 + 0.44 roadmap; version 0.44.0.
  - **Honest limits.** This is a **sample**, not the frozen
    screening/confirmation protocol set and not gate evidence: one task per
    category, no preregistered statistics, no P1/P2 conclusion. A3 memory must be
    prepared separately. It is offline/scratch-only and does not touch the user
    profile, Hindsight, the network or a bank. Real gates still need the frozen
    fixtures and fingerprints.

## 0.43.0

- **Opt-in current-scope application** (`lib/memory-lane.js`, `index.js`,
  `test/fact-current-scope.mjs`): v0.42 resolves the current repo/env scope but
  did not apply it, so callers had to retype project/branch/task/tenant. v0.43
  makes the handoff explicit:
  - **Tool.** `hindsight_fact` actions `add`, `list`, `get` and `seed` accept
    `useCurrentScope: true`, merging the resolved scope into the operation;
    explicitly supplied `scope` fields win and `agentId` is never stored.
  - **Command.** `/hindsight facts list --current-scope` and
    `/hindsight facts seed ... --current-scope` merge the same resolved scope
    (explicit `--project` wins). The flag is rejected outside facts.
  - **Safety.** Applying current scope requires a resolvable `projectId`; the
    tool/command refuses with an actionable message instead of listing all facts
    or writing an unscoped fact. It is off by default (nothing implicit), only a
    boolean is accepted, and seed still requires explicit publish permissions /
    supports dry-run. Seed's multi-project guard still sees the merged exact
    scope filter.
  - **Tests/docs.** `test/fact-current-scope.mjs` (7 checks: schema; env project
    fill with explicit-field precedence; default add unchanged; list scoping and
    header; seed dry-run scoped with no HTTP; unresolvable-project refusals for
    add/list/seed; non-boolean rejection) joins npm test/CI. README scope docs,
    ARCHITECTURE §32 + 0.43 roadmap; version 0.43.0.
  - **Honest limits.** Context is convenience, not tenant isolation: env vars are
    shared by every teammate in the same process, stale values can point at the
    wrong project, a checkout without a remote has no projectId, and explicit
    fields always win. No model/retrieval/gate change.

## 0.42.0

- **Multi-agent/project scope context** (`lib/facts/scope-context.js` new,
  `lib/facts/index.js`, `index.js`, `test/fact-scope-context.mjs`): fact scope is
  explicit, so a wrong project/branch/task silently excludes facts and makes a
  multi-agent or multi-task setup look empty. v0.42 adds read-only discovery:
  - **Resolver.** `fact-scope-context@1` (`resolveScopeContext`) returns project,
    project source, branch, task/tenant/agent ids, the fact-scope object (never
    including `agentId`), a scope key and bounded warnings. Project precedence
    is valid `HINDSIGHT_TUNER_PROJECT_ID` → normalized `origin` git remote →
    null; branch comes from the git HEAD file; task/tenant/agent env values are
    validated (≤200 code points, control-free) and invalid ones warn (name only)
    without failing.
  - **Fs-only git reads.** No git binary/shell/network: bounded
    `<gitDir>/config` + `<commonDir>/config` (worktree commondir) and HEAD reads.
    `normalizeGitRemote` canonicalizes scp/https/ssh/git remotes to
    `host/owner/repo` (host lowercase, path case/nested namespaces preserved,
    credentials/ports/query/fragment/trailing `.git` stripped; local/file
    rejected); `resolveGitRemotes`/`resolveGitRemoteUrl` expose configured
    remotes.
  - **Command.** `/hindsight facts scope [--json]` prints the advisory context,
    the fact-scope object and registry counts for the project / exact scope; it
    is read-only, makes no HTTP call and never auto-fills `add`/`seed`. Help and
    README explain env precedence and remote normalization.
  - **Tests/docs.** `test/fact-scope-context.mjs` (14 checks: env
    precedence/fallback, remote forms incl credentials/ports/query/nested
    namespaces/local rejection, invalid/control/overlong env warnings without
    value echo, injected/fs branches, detached/no-git null, scope excludes
    agentId, formatter bounds/claim-free, explicit override/null,
    determinism/no-writes/never-throw) joins npm test/CI. ARCHITECTURE §30 +
    0.42 roadmap; version 0.42.0.
  - **Honest limits.** Context is a suggestion, not registration/proof: env vars
    can be stale and are shared by every teammate in the same process; a
    checkout without a remote yields a null projectId; the same checkout shares
    a project across agents unless task/tenant vars differ; `agentId` is
    context-only and never stored in fact scope. No automatic multi-agent
    isolation, branch protection or auto-fill. The config parser is not full
    git-config (no includes/insteadOf/worktree `config.worktree`, first URL per
    section, 256 KiB cap); IDs cap at 200 code points vs the model's 256.
    No model/retrieval/gate change.

## 0.41.0

- **Offline eval rehearsal** (`eval/rehearsal.mjs`, `eval/agents/mock.mjs`,
  `test/rehearsal.mjs`): a real P1/P2 harness run needed a model and
  user-prepared fixtures, so plumbing regressions (cwd handling, prompt
  delivery, agent spawn, check execution, token capture, report rows, cleanup)
  could survive unit tests and `--dry-run`. v0.41 adds a deterministic
  end-to-end rehearsal:
  - **Fixture + run.** `node eval/rehearsal.mjs [--json] [--keep]` creates a
    scratch git repository and a two-task set whose check only asks whether the
    mock agent's file exists, then runs the real `eval/ab.mjs` with
    `--no-isolate --repeats 1 --attempts 1 --arms A0` and a mock
    `--agent-command`. It validates the report (one A0 arm, two tasks, two rows,
    zero failures, captured agent token usage) and prints counts only; scratch
    `HOME`/`DSH_HOME` and a closed loopback API URL ensure no user-profile or
    daemon contact, and the scratch directory is removed unless `--keep`.
  - **Mock agent.** `eval/agents/mock.mjs` writes one designated file
    (`EVAL_MOCK_FILE`, default `done.txt`) and prints a Claude-shaped JSON result
    with usage; it refuses unless `EVAL_MOCK_AGENT=1`, reads no prompt and runs
    no shell.
  - **Tests/docs.** `test/rehearsal.mjs` (6 checks: default cleanup and two
    passing rows, kept report/usage/row shape, CLI JSON exit 0, help/unknown
    option contract, mock refusal without the env flag, mock write/usage
    contract) joins npm test/CI. eval README rehearsal section, README eval
    quick start, ARCHITECTURE §29 + 0.41 roadmap; version 0.41.0.
  - **Honest limits.** The rehearsal proves harness wiring only. It does not
    exercise Hindsight injection/recall (A0 no-memory), decision traces, outcome
    joins, P1/P2 gates against a real agent, rubric scoring, or any memory
    benefit; a real run still needs prepared fixtures and a model. A green
    rehearsal is a sanity check, not experimental evidence.

## 0.40.0

- **P3 post-seed verification** (`eval/seed-verify.mjs` new, `eval/p3.mjs`,
  `test/p3.mjs`): the P3 harness reported "published N documents" from the
  retain response alone, so an A4/A5 bank could be declared seeded while
  documents were missing, dropped or not yet listable, invalidating an
  experiment before any model run. v0.40 reads the bank back before a publish
  counts as seeded:
  - **Verifier.** `p3-seed-verify@1` lists the target bank through an injected
    `listDocuments({limit,offset})`, collects ids across ≤5 pages × 200 per
    attempt and retries ≤3 times with 300 ms backoff; every expected id must be
    listed. The result carries `checked/found/missing/attempts/totalListed/
    pages/errors`, sorts/bounds missing ids to 20, clips errors and never
    throws. Only document ids are read (no content/preview/tags/claims); no
    writes.
  - **P3 integration.** After a successful non-dry seed (verified A4 and raw A5)
    the report gains `seed.verify` (`null` when no seed/dry-run/`--no-verify-
    seed`), `seed.verified`, and `seed.ok = publishOk && verify.ok`; a failed
    read-back adds the `seed-not-verified` caveat, distinguishes publish vs
    read-back errors and makes the CLI exit 1. Success prints
    `seed: published … · read-back verified N/N`; `--no-verify-seed` records an
    explicit unverified publish with a stderr warning; dry runs never list.
    Verification makes read-only HTTP only when a real seed runs.
  - **Tests/docs.** `test/p3.mjs` grows to 35 checks: all-ids-found paging,
    missing-after-retries, list failure/thrown errors, duplicate/empty/invalid
    ids, no-lister, no content echo, verified+raw read-back, protocol
    publish-without-read-back (`seed-not-verified`), CLI `--no-verify-seed`,
    and a live raw seed mock that serves both retain and listing. README/
    eval README P3 docs, ARCHITECTURE §28 + 0.40 roadmap; version 0.40.0.
  - **Honest limits.** A pass proves the bank's **document listing** returns the
    reported ids — metadata existence, not content correctness, embeddings,
    retrieval quality or P3 benefit. Eventual consistency is covered only by the
    bounded retry window; listing failure or a bank beyond the page cap fails
    rather than guesses. No writes, model calls or gate changes.

## 0.39.0

- **Seed bookkeeping integrity** (`lib/facts/reporting.js`, `lib/facts/index.js`,
  `lib/memory-lane.js`, `index.js`, `lib/format.js`, `test/fact-seed-orphans.mjs`,
  `test/status-facts.mjs`): v0.37 pruning can remove a fact while its seed-state
  entry survives, and a fact can stop being verified without its entry changing,
  so "tracked N documents" could look healthy even when reconcile would
  tombstone/delete some. v0.39 makes that drift visible without touching the
  bank:
  - **Summary.** `summarizeSeedOrphans(state, bankId, factsSource)` accepts a
    full seed-state read, a bank state (entries object or array), corrupt/absent
    state and a facts snapshot/map/array/record, returning
    `{tracked, live, orphaned, degraded, orphanedIds, degradedIds, errors}`.
    `orphaned` = tracked fact id absent from the registry (e.g. pruned);
    `degraded` = present but `status !== 'verified'` (reconcile would tombstone,
    including terminal); `live` includes degraded. IDs sorted/bounded to 20,
    counts complete, malformed input returns zeros + bounded errors, and only
    seed `factId` + fact `factId`/`status` are read (claim-free trap-getter
    tested). Also fixed a latent catch-path `ReferenceError` in
    `summarizeSeedStateForBank`.
  - **Surfaces.** Tool stats, `/hindsight facts stats` and `facts seed-status`
    append ` · N orphaned · M degraded` only when non-zero; seed-status adds a
    reconcile-preview hint and `--json` carries counts + bounded ids; `status`
    renders `seed N (X orphaned[, Y degraded])` from the snapshot it already
    loads. With no drift, every previous line/output is byte-identical.
  - **Inherited smoke repair.** `buildCodebaseSurvey()`'s `maxSymbolFiles`
    default is raised 48 → 64 (with comment): v0.37's committed
    `lib/facts/pruning.js` pushed the repo past the old cap, dropping
    `lib/view.js` from the git-index survey and failing the smoke assertion.
    No smoke assertion was weakened and no config key was added; the survey now
    reports `symbolFiles: 64`, includes `lib/view.js`, and stays under the 20k
    markdown cap.
  - **Tests/docs.** `test/fact-seed-orphans.mjs` (12 checks: zero/corrupt/absent/
    wrong-bank, object+array entries, live/orphaned/degraded/terminal, sorted
    bounded ids, malformed tolerance, claim-free trap getters, determinism, tool
    stats with/without suffix, byte/journal-unchanged) and a new status-line
    drift check (13 total) join npm test/CI. README/ARCHITECTURE §27 + 0.39
    roadmap, CHANGELOG; version 0.39.0.
  - **Honest limits.** Orphan/degraded are local seed-state observations, **not
    bank truth**: a live entry does not prove the bank document exists and an
    orphan does not prove it is gone. Nothing is cleaned automatically;
    `/hindsight facts seed` reconcile is the explicit cleanup (it may
    tombstone/delete). Counters overlap by design (`live = tracked − orphaned`,
    degraded ⊆ live), duplicates are deduped by fact id, and no claim text is
    read/printed. No model/retrieval/gate default changed.

## 0.38.0

- **Trace ↔ view-journal evidence integrity** (`lib/observability/trace-audit.js`
  new, `eval/outcomes.mjs`, `test/trace-audit.mjs`, `test/outcomes.mjs`): a
  decision trace names a `deliveredViewId`, but the offline join only checked
  that a trace existed — it never verified the governor journal recorded
  delivering that view. v0.38 adds a bounded, read-only cross-check:
  - **Journal reader.** `readMemoryViewRows()` tail-reads one tuner journal
    (newest ≤5000 lines / ≤1 MB, ≤10 errors), skips torn/malformed/foreign rows
    with bounded errors and strictly normalizes `memory_view` rows
    (`session`, UUID `viewId`, mode `full|delta|reentry`, non-negative `tokens`,
    hex `hash` prefix, `sequence`, ISO `ts`). It drops content-like fields,
    never writes and never throws; a missing/unreadable journal is an
    actionable `ok:false`.
  - **Cross-check.** `trace-view-audit@1` classifies loaded traces: no/invalid
    `deliveredViewId` → `unverifiable`; exact `viewId`+`sessionId` → `matched`
    (duplicates flagged); view id recorded only under another session →
    `sessionMismatch`; absent from the inspected tail → `missing`. Counters
    cover all traces, id-only details are capped at 200, and
    `formatTraceAudit()` prints aggregate counts.
  - **Outcomes flag.** `eval/outcomes.mjs --journal <tuner.jsonl>` audits the
    traces actually used for the join and adds
    `viewIntegrity {checked,matched,missing,sessionMismatch,unverifiable,
    duplicateViews}` plus a `views verified M/N (...)` line and aggregate-only
    stderr warnings; omitting the flag keeps prior text output and adds
    `viewIntegrity:null`. A bad/missing journal exits 1; an existing journal with
    no `memory_view` rows reports a valid `0/0` with a warning and exit 0. No
    ids/content are printed.
  - **Tests/docs.** `test/trace-audit.mjs` (14 checks: missing/unreadable,
    torn/malformed/foreign/invalid filtering, normalization/no content leakage,
    line/byte bounds, default path under scratch DSH_HOME, matched/unverifiable/
    missing/sessionMismatch/duplicate, bounded details/errors, non-array
    robustness, determinism/input immutability, exact formatter, no writes) and
    8 new outcomes checks (37 total: no-flag null and unchanged output, exact
    matched counts/text and no ids, missing+mismatch warnings/exit0, duplicate
    semantics, unreadable exit1, empty 0/0, deterministic six-key JSON,
    session-less report clean refusal) join npm test/CI. README/eval README
    audit docs, ARCHITECTURE §26 + 0.38 roadmap; version 0.38.0.
  - **Honest limits.** The audit compares two local record-only sources: a
    match is not proof the backend delivered or the model used the view.
    Missing/sessionMismatch can mean journaling disabled, rotated past the
    inspected tail, or unflushed — never treated as tampering. Coverage is
    tail-relative to one file (no rotated-segment concatenation),
    `duplicateViews` is a journal-duplication signal, and
    `counterfactual:false`/gates/model defaults are unchanged.

## 0.37.0

- **Terminal-fact pruning** (`lib/facts/pruning.js` new, `lib/facts/registry.js`,
  `lib/facts/index.js`, `lib/memory-lane.js`, `index.js`, `test/fact-prune.mjs`):
  the registry is capped at 500 facts and v0.35 could show headroom/terminal
  debt, but nothing could free capacity — superseded/invalidated facts
  accumulated forever. v0.37 adds an explicit, terminal-only prune with safe
  defaults:
  - **Plan.** `fact-prune-plan@1` accepts a snapshot/map/array/single record and
    reports candidates, protected/skipped counts and cutoff. Only
    `superseded`/`invalidated` statuses are eligible (other statuses are
    rejected), age comes from `updatedAt` with `createdAt` fallback (default 30
    days; `0` = any age; missing/future timestamps never prune), and any
    candidate referenced by a retained fact's `supersedes` chain is protected
    transitively (including facts kept by the limit bound). Deterministic
    fact-id ordering, limit ≤200, no claim/evidence reads, bounded errors
    instead of throws, claim-free formatter.
  - **Registry `prune()`.** `dryRun:true` is the default and writes nothing;
    real runs re-plan inside `store.mutate()` (lock/race-safe), delete only
    planned ids, bump revision and emit one `fact_pruned {count}` only on real
    removal; no-op leaves revision/file untouched.
  - **Surfaces.** `hindsight_fact action="prune"` takes `olderThanDays`
    (0..3650, default 30), terminal-only `statuses`, `limit` (1..200, default
    100), `dryRun`, `confirm`, and applies only when `confirm:true &&
    dryRun!==true`; `/hindsight facts prune [--days N] [--confirm] [--dry-run]
    [--json]` mirrors that and is read-only unless `--confirm`. Local-only, no
    claims in output/journal.
  - **Tests/docs.** `test/fact-prune.mjs` (16 checks: terminal-only/status
    rejection, age boundaries/fallback/0-day/future skip, retained/transitive
    chain protection, limit determinism and chain safety, malformed/no-claim
    reads, registry dry-run byte/revision/event no-op, real exact removal +
    revision bump + single event, no-op stability, tool plan/confirm/confirm+
    dryRun/invalid args, scratch env/no HTTP) joins npm test/CI. ARCHITECTURE
    §25 + 0.37 roadmap, README prune workflow; config table unchanged. Version
    0.37.0.
  - **Honest limits.** Deletion is irreversible and explicit-confirm only; no
    automatic/scheduled pruning. Chain protection is conservative (may delete
    fewer than eligible; `droppedByLimit` can be non-zero). Missing/future
    timestamps are unprunable. Pruning removes registry records only — seeded
    Hindsight documents and local seed-state entries are untouched; run seed
    reconcile afterwards if the bank should follow the registry. No model/
    retrieval/gate default changed.

## 0.36.0

- **Claim-bound artifact evidence: runtime-trace and formal-proof validators**
  (`lib/validators/artifact.js`, `lib/validators/registry.js`,
  `lib/validators/index.js`, `scripts/record-artifact.mjs`,
  `test/validators.mjs`, `test/artifact-validators.mjs`,
  `test/artifact-recorder.mjs`): the promotion policy already named
  `runtime-trace` for `experience` and `formal-proof` for `decision` facts, but
  both evidence types were reported unimplemented, so no such fact could ever
  promote. v0.36 makes the policy executable with a strict, self-asserted
  trust model:
  - **Envelopes.** `runtime-trace@1`: `{schema, claimHash:<64hex>,
    outcome:'pass'|'fail', capturedAt:ISO, headSha?:40|64hex, summary?:<=500}`;
    `formal-proof@1`: `{schema, claimHash, result:'pass'|'fail', checkedAt:ISO,
    checker?:<=200, summary?:<=500}`. Unknown keys/schemas/types/timestamps and
    overlong fields are malformed; the evidence ref must carry a repo-relative
    `uri` and the sha256 `contentHash` of the artifact bytes. `commitSha` pinning
    for these types is explicitly unsupported (unknown).
  - **Validators.** Path containment/symlink escape, regular file,
    `maxArtifactBytes` (256 KiB default / 5 MiB hard cap), byte-hash match,
    UTF-8 JSON, strict envelope, `claimHash === claimHash(fact.claim)` and a
    recorded `pass` are all required for pass. Hash/claim mismatch, recorded
    fail and unsafe paths are fail; missing/unreadable/oversized/malformed
    evidence is unknown. Results are bounded, never echo claim text or artifact
    bodies, never execute commands/traces/proof checkers, and never throw. Both
    validators are registered by default; `coverageGaps()` now reports all
    evidence types implemented and `UNIMPLEMENTED_EVIDENCE_TYPES` is an empty
    exported list.
  - **Recorder.** `scripts/record-artifact.mjs --type runtime-trace|formal-proof
    --claim "<fact claim>" --result pass|fail --out file [--head-sha] [--summary]
    [--checker] [--force] [--json]` computes the normalized claim hash, writes a
    strict sorted-key artifact atomically (existing parent, refuses overwrite
    without `--force`, 0600), and prints/`--json`s the `contentHash` ready for
    the evidenceRef. It never echoes the claim; generated artifacts pass the
    validators end-to-end (tested via a real registry promotion).
  - **Promotion.** `experience` facts can now verify with a passing
    runtime-trace and `decision` facts with a passing formal-proof; a recorded
    fail or claim/hash mismatch quarantines, unverifiable evidence stays
    unverified. No policy table changed.
  - **Tests/docs.** `test/artifact-validators.mjs` (22 checks: happy paths,
    hash/claim mismatch, missing/malformed/oversize/unreadable, path safety,
    envelope strictness, no-execution/no-echo, determinism, never-throws,
    registration/coverage, promotion integration) and `test/artifact-recorder.mjs`
    (13 checks: exact envelopes, claim normalization, deterministic builder,
    atomic write/overwrite/parent guards, bad args, `--json`, no user-home
    writes, end-to-end promotion); `test/validators.mjs` updated only for the
    intentional implementation changes. README evidence table/recorder usage,
    ARCHITECTURE §24 + 0.36 roadmap, eval P3 note, CI/npm test wiring; version
    0.36.0.
  - **Honest limits.** Evidence is **self-asserted**: whoever runs the recorder
    chooses `pass`, and validation proves at-rest bytes + claim binding + a
    recorded outcome — never that a trace was produced by a real run or that a
    proof checker accepted it. No replay, semantic checking or commit pinning;
    optional metadata is bounded but unverified. No model/retrieval/gate default
    changed.

## 0.35.0

- **Fact-registry headroom and scope stats** (`lib/facts/reporting.js` new,
  `lib/facts/index.js`, `lib/memory-lane.js`, `index.js`, `lib/format.js`,
  `test/fact-stats.mjs`, `test/status-facts.mjs`): the registry is bounded at
  500 facts / 2 MiB, but pressure and terminal debt were only visible by hitting
  a refused write, and `status` did not show the registry at all. v0.35 adds
  claim-free aggregate visibility, with no pruning and no writes:
  - **`fact-stats@1` reporting.** `summarizeFactRegistry()` accepts a snapshot,
    facts map, array or single record and returns total, zero-filled
    status/type mixes, verified/terminal/unverified/candidate/quarantined
    counts, project count and top-ten project rows + omitted count, echoed
    branch, `maxFacts`, `headroom`, and `nearLimit`
    (`total >= ceil(maxFacts × ratio)`, default 80% of 500). Only
    factId/status/type/`scope.projectId` are read — claim and evidence text are
    never touched (trap-getter tested) — and malformed input yields bounded
    errors instead of throwing. `summarizeSeedStateForBank()` adds local
    `{tracked,updatedAt,statuses}` (zero shape for absent/corrupt state), and
    `formatFactRegistryStats()` renders the human text.
  - **Surfaces.** `hindsight_fact action="stats"`(text) and
    `/hindsight facts stats [--json]` (stats + seed summary + path) are
    read-only, make no HTTP call and journal nothing; `status` gains an additive
    `facts {registry,seed}` block and `formatStatusFacts()` prints one aligned
    line only when the registry or seed bookkeeping is non-empty, e.g.
    `facts    2/500 · 2 verified · 2 project(s) · headroom 498 · seed 1`.
    A corrupt registry suppresses the block rather than failing status; output
    without facts is byte-identical.
  - **Tests/docs.** `test/fact-stats.mjs` (14 checks: empty/mixed, project
    top-10+omitted, terminal/verified counts, headroom/near-limit boundaries,
    branch echo, malformed tolerance, determinism, claim-free trap-getters,
    seed-state zero/corrupt/tracked, tool stats scratch env without writes or
    journal rows) and `test/status-facts.mjs` (12 checks: reporting, aligned
    line variants, additive/byte-identical `formatStatus`, no writes) join
    `npm test`/CI. ARCHITECTURE §23 + 0.35 roadmap, README facts stats docs;
    config table unchanged. Version 0.35.0.
  - **Honest limits.** Stats are aggregates of the local registry file and local
    seed-state bookkeeping — not backend truth and not a fact verification.
    Nothing is pruned automatically: superseded/invalidated facts still consume
    capacity, so near-limit is an advisory for explicit cleanup. Project rows
    are capped at ten (with omitted count); project count ignores invalid
    scopes while total/headroom count every valid record; near-limit uses a
    ceiling (exactly 80% of 500 is near). No retrieval/gate/model default
    changed.

## 0.34.0

- **P3 A5 raw baseline + scoped fact inspection** (`eval/p3.mjs`,
  `lib/memory-lane.js`, `index.js`, `test/p3.mjs`, `test/fact-scope.mjs`): A4 was
  reproducible from an oracle file but A5 still required hand-built documents,
  and scoped seeding had no matching read-side inspection. v0.34 adds both:
  - **Raw mode (`eval/p3.mjs --mode raw`).** The same oracle file drives a
    synthetic A5 baseline: one plain markdown document per fact (claim, type,
    scope, evidence metadata, explicit “unverified raw baseline … not a
    captured session fact” marker) with **no `[[fact:` anchor, no
    `fact-seed@1` envelope, defanged anchor-like claim/URI text**, deterministic
    `rawdoc-` ids, and fixed tags `source:raw-facts`, `p3-a5`, `harness:eval`.
    It seeds in one `retainMemories` batch (`async:true`), supports
    `--dry-run` with zero HTTP, requires loopback, returns seed failures in the
    report, applies the same multi-project refusal, and writes an additive
    `p3-report@1` (`mode`, `raw {total,documentIds,bytes}`, `facts:null`, caveats
    `synthetic-raw-baseline` + `observational-p3-still-required`); verified mode
    is unchanged. No temp registry/validators are created in raw mode; `--repo`
    is ignored with a warning. Reports stay claim-free.
  - **Scoped inspection.** `hindsight_fact action="list"`/`"get"` accept the
    exact `scope` object (strict keys/strings, trimmed, empty = no filter);
    `list` filters via `matchesFactScope` after status/type and reports
    `Facts (matched/total) · scope …`; an out-of-scope `get` returns
    `No fact <id> in scope.` without echoing the record.
    `/hindsight facts list --project <id>` exposes the same filter read-only;
    list without the flag is unchanged, and no writes/HTTP/journal rows are
    added.
  - **Tests/docs.** `test/p3.mjs` grows to 28 checks (raw rendering/no-anchor/
    defang, deterministic ids incl. duplicate suffix, batch tags/items via
    injected retain, dry-run zero HTTP, failure, multi-project refusal/allow,
    report/caveats claim-free, CLI raw dry-run and exit codes, real mock-server
    raw seed; two CLI mock checks made async to avoid spawn-blocking) and
    `test/fact-scope.mjs` to 16 (scope filters, trim, empty=all,
    status/type+scope, zero matches, get mismatch hidden, validation). Both
    remain in npm test/CI. ARCHITECTURE §22 + 0.34 roadmap, README scoped list +
    raw P3 notes, eval README A5 raw workflow; config table unchanged. Version
    0.34.0.
  - **Honest limits.** Raw mode is a controlled synthetic baseline from the
    oracle claims (no verification/anchors), **not** a captured A5 session; A4
    seeds only verified facts while raw A5 seeds all oracle facts by design.
    Duplicate-claim id suffixes depend on oracle order; a backend transport
    error string may appear in `seed.error`; scope matching is exact/read-only.
    Real gated A4/A5 runs with frozen fingerprints and the promotion gate remain
    required; no retrieval/gate/model default changed.

## 0.33.0

- **Scope-aware facts: filtered seeding + branch-aware validity**
  (`lib/facts/seed.js`, `lib/memory-lane.js`, `index.js`, `lib/git-fs.js`,
  `lib/facts/invalidation.js`, `test/fact-seed-scope.mjs`,
  `test/fact-branch.mjs`): v0.32 could refuse a multi-project registry but had
  no way to publish one project's facts from it, and the fact model stored
  `scope.branch` while validity ignored it. v0.33 adds both, read-safely:
  - **Scope filter.** `matchesFactScope(fact, scope)` plus an optional exact
    `scope` (`tenantId/projectId/branch/taskId`, trimmed, empty keys ignored,
    empty filter = no filter) threaded through `selectSeedableFacts`,
    `planFactSeed`, `seedVerifiedFacts` and `reconcileFactSeeds`. Non-matching
    selected-status facts are skipped with reason `scope-mismatch`
    (`skippedByScope`/`skipped.byScope`); plans echo the normalized scope.
    `hindsight_fact action="seed"` gains an optional strict `scope` object; the
    multi-project guard now refuses only without a scope filter and without
    `allProjects:true`. `/hindsight facts seed --project <id>` wires
    `scope:{projectId}`; the bypass still exists, and when both are supplied
    the filter still applies. Journals add only `scopeFilterKeys` (plus the
    existing `projectCount`), never claims.
  - **Scoped reconcile safety.** Seed state intentionally has no scope, so a
    filtered reconcile removes a tracked document only when the fact still
    exists, matches the filter and its status is no longer seedable;
    out-of-scope or missing trackers are preserved and counted in
    `deferredRemovals` until an unfiltered reconcile runs. Without a filter,
    v0.28–v0.32 removal behavior is unchanged; scoped state writes keep
    deferred entries.
  - **Branch-aware validity.** `lib/git-fs.js` gains `resolveGitBranchFs(cwd)`
    (pure FS read of `<gitDir>/HEAD`, no child process/writes; detached
    HEAD/non-repo → null; unborn branch reports its checked-out name, as
    documented). `evaluateValidity` probes the branch once per batch
    (`context.branch` injectable) and, for a fact with `scope.branch`, returns
    `unknown` with `scope-branch-mismatch (scoped to <branch>)` on a known
    different branch, or `unknown` with `git branch unavailable ...` when the
    branch cannot be known. Matching/unscoped facts keep pre-v0.33 semantics;
    expiry/terminal history keep precedence; the report gains additive
    `branch`. Read-only: no fact status is written and a branch switch is not
    refutation.
  - **Tests/docs.** `test/fact-seed-scope.mjs` (14 checks: match/trim/
    skipped-by-scope, filtered upsert/reconcile, deferred removals, guard vs
    scope vs bypass, dry-run zero HTTP, claim-free journal) and
    `test/fact-branch.mjs` (15 checks: FS branch probe, injection, mismatch/
    unavailable precedence, unscoped unchanged, report additive, read-only
    snapshot, git-absent skips) join `npm test`/CI. ARCHITECTURE §21 + 0.33
    roadmap, README facts/validity notes, eval README scoped P3 seeding;
    version 0.33.0. Config table unchanged.
  - **Honest limits.** Scope matching is exact only (no globbing/hierarchy, no
    automatic current-scope resolution); filtered reconciles defer
    out-of-scope/missing tombstones until an unfiltered run; branch rename
    reads as mismatch → unknown, detached HEAD/non-repo branch-scoped facts are
    unknown, and a foreign `GIT_DIR` is honored by the FS probe. No retrieval,
    gate or model default changed.

## 0.32.0

- **P3 protocol harness + seed scope safety** (`eval/p3.mjs`, `lib/facts/seed.js`,
  `lib/facts/index.js`, `lib/memory-lane.js`, `index.js`, `test/p3.mjs`,
  `test/fact-scope.mjs`): P3 could not start without hand-building an oracle
  fact set, and the registry is shared per DSH_HOME while each bank belongs to
  one project, so an explicit seed could publish another project's verified
  claims. v0.32 makes A4 setup reproducible offline and refuses that
  contamination visibly:
  - **`eval/p3.mjs`** validates an oracle JSON file
    (`p3-oracle-facts@1`: fact type/claim/scope/evidenceRefs, strict keys,
    ≤500 facts, ≤8 refs, ≤2 MiB) in an **isolated temp fact registry**, adds and
    promotes each fact with the default validators against `--repo`, and reports
    total/verified/unverified/quarantined/invalid/duplicate counts plus
    claim-free reason codes. It can seed **verified facts only** through
    `seedVerifiedFacts` (tags `source:fact,p3-oracle,harness:eval`), with
    `--dry-run` planning document ids and zero HTTP, loopback-only URLs,
    verified-only docs, and a claim-free `p3-report@1` (counts/projectIds/seed
    outcome/caveats; no claim or evidence body). Multi-project oracle sets are
    refused for seeding unless `--allow-multiple-projects` is explicit; temp
    registries are always cleaned up. CLI: `--facts/--repo/--out/--seed-bank/
    --api-url/--api-token/--dry-run/--allow-multiple-projects/--help`.
  - **Scope guard.** `lib/facts/seed.js` exports `summarizeSeedScopes`;
    `hindsight_fact action="seed"` (upsert/reconcile/dry-run) and
    `/hindsight facts seed` now compute seedable facts by `scope.projectId`
    before any HTTP/state read. A multi-project registry is refused with up to
    five sanitized `id (count)` pairs (never claims), journals
    `fact_seed_scope_refused` with `{bank,multiProject,projectCount}`, and
    performs no I/O; the explicit bypass is the tool's `allProjects: true` or
    the command's new `--all-projects` flag. Single-project registries are
    unchanged; the guard is a gate, not a filter, and reconcile inherits it.
    Journal telemetry gains an additive `projectCount` on successful seed rows.
  - **Tests/docs.** `test/p3.mjs` (19 checks: schema/limits, temp-git-repo
    verified/unverified/quarantined/duplicate cases, verified-only seeded
    anchors/tags via injected retain, dry-run zero HTTP, multi-project
    refuse/allow, loopback refusal, CLI `--out`/exit codes, real mock-server
    failure) and `test/fact-scope.mjs` (11 checks: scope summary shapes,
    refusal with zero HTTP/state I/O, reconcile refusal, bypass, single-project
    path) join `npm test`/CI. ARCHITECTURE §20 + 0.32 roadmap, README facts
    scope notes, eval README P3 protocol rewritten around `eval/p3.mjs`,
    config table unchanged (no new config key). Version 0.32.0.
  - **Honest limits.** Validators are reference checks, so the harness proves an
    artifact set, not truth or P3 benefit; the temp registry is isolated (no
    live-profile install); the scope guard is project-level only and the bypass
    is deliberate cross-project publishing; duplicate identities are registry
    dedupe rather than explicit ids; real gated A4/A5 runs remain required. No
    retrieval/governance default changed.

## 0.31.0

- **Trace retention controls + storage visibility** (`index.js`,
  `lib/governor.js`, `lib/validate.js`, `scripts/config-reference.mjs`,
  `cordis.patch.yml`, `README.md`, `lib/observability/trace.js`,
  `lib/format.js`, `test/observability.mjs`, `test/status-trace.mjs`): v0.30
  bounded decision-trace retention at five rotated segments, but the bound was
  an internal writer option with no way to raise it for a long experiment or
  see how full the store was. v0.31 adds one config knob and one read-only
  observation:
  - **`decisionTraceSegments`** — integer 1..10, default 5 (reuses
    `DEFAULT_TRACE_MAX_SEGMENTS`), env `HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS`.
    It is wired through `TUNER_ENV_KEYS`, `normalizeConfig` (raw values kept for
    validation), `validateSettings` (`expected an integer between 1 and 10`),
    `apply()` (invalid → 5) and `CONFIG_RULES` (`integer`, min/max), and passed
    to the writer as `maxSegments`. Absent means writer default, so existing
    settings behavior is unchanged. The 1 MB per-segment threshold stays an
    internal constant, so disk use is always bounded at segments × 1 MB. The
    key is **not** shipped in the bundled row (default applies).
  - **Status storage line.** `traceDirectory()` is exported and
    `summarizeTraceStorage({dir,maxSegments})` stats the active
    `decisions.jsonl` plus `.1..N` (no row parsing/content), returning segment
    count, byte totals and newest mtime. `buildStatus` adds an additive `trace`
    block; `formatStatus` renders one aligned line only when storage is
    non-empty (`trace  2 segment(s) · 1.5 KB (max 5) · <dir>`), sanitized and
    bounded. Journals/status without trace storage keep byte-identical human
    output; `status --json` gains the additive block with the full path.
  - **Tests/docs.** `test/observability.mjs` adds 6 checks (default 5,
    configured 1/3/10, env parse, writer clamp, validation messages, apply()
    reset with an additive `activated` journal field); new
    `test/status-trace.mjs` adds 12 checks (directory precedence, missing/active/
    rotated summaries, `.10` boundary, non-regular/weird inputs, exact line,
    byte-identical absent output, path sanitization, determinism). Config table
    grows to 73 fields / 29 shipped keys; ARCHITECTURE §19 + 0.31 roadmap;
    README and CHANGELOG updated; version 0.31.0.
  - **Honest limits.** Retention is still a bounded recent-evidence window, not
    an archive; `status` reports filesystem metadata only (it cannot prove rows
    are valid or distinguish a torn segment), `newestMtime` is a file timestamp,
    trace storage is per DSH_HOME, and status never writes. Invalid config
    resets to 5; a host bypassing normalization can still be clamped to 10 by
    the writer. No gate, scoring, join semantics or `counterfactual:false` claim
    changed.

## 0.30.0

- **Trace durability — bounded multi-segment retention + coverage-aware outcome
  loading** (`lib/observability/trace.js`, `eval/outcomes.mjs`,
  `eval/agents/openai-compatible.mjs`, `test/observability.mjs`,
  `test/outcomes.mjs`): v0.29 could join decision traces to eval outcomes, but
  the writer kept only one 1 MB rotated segment, so longer experiments silently
  lost the oldest evidence. v0.30 makes both retention and loading bounded and
  explicit, without changing decisions, gates or the observational caveats:
  - **Writer.** `createDecisionTraceWriter` keeps the active
    `decisions.jsonl` plus `maxSegments` rotated segments
    (`DEFAULT_TRACE_MAX_SEGMENTS=5`, `MAX_TRACE_SEGMENTS=10`, internal option;
    no new config key). Rotation deletes `.maxSegments`, shifts
    `.maxSegments-1 → .maxSegments` … `.1 → .2`, then active → `.1`, bounding
    disk at ~5 MB by default (≤10 MB at the clamp). Moves are rename-first with
    a Windows unlink+retry fallback; a failed move never throws or drops active
    rows, and the next flush retries. `writer.read({limit})` reads all segments
    oldest-first under a byte budget and returns the newest rows.
  - **Coverage-aware loader.** `eval/outcomes.mjs` discovers active + `.1`…`.9`
    (gaps tolerated), reads oldest-first, caps each segment at 1 MB and the
    whole read at 10 MB, keeping the newest contiguous window because the join
    is newest-N. `segments: {read, available, truncated}` is explicit;
    truncation (budget eviction or a cut segment tail) warns on stderr instead
    of silently shrinking the join, and `summarizeOutcomes` reports a
    `traces {loaded, segments, skippedLines}` coverage block in text and JSON.
  - **Session ids.** The in-process eval agent now uses
    `eval-<ms>-<random hex>`, removing same-millisecond collisions that made
    traces ambiguous; multi-turn sessions can still yield multiple traces and
    remain deliberately ambiguous rather than guessed.
  - **Honest limits.** Retention is a bounded recent-evidence window, not an
    archive: old traces are evicted by design. A crash during a shift can lose
    one older rotated segment (acknowledged active rows are never dropped; torn
    tails are ignored). Budget truncation drops the oldest traces first and is
    surfaced via `segments`/stderr. The loader reads at most nine segments while
    the writer can internally be configured to ten, so a custom
    `maxSegments: 10` writer could create a `.10` the loader ignores — the
    shipped default is five. No gate, scoring, join semantics or
    `counterfactual:false` claim changed.
- **Tests/docs.** `test/observability.mjs` grows to 26 checks (multi-segment
  rotation/eviction, oldest-first read with limit, `maxSegments:1`, clamp table,
  robust reads) and `test/outcomes.mjs` to 29 checks (multi-segment ordering,
  gaps, injected byte-budget truncation, `.9`/`.10` boundary, coverage
  determinism). ARCHITECTURE §18 + 0.30 roadmap, README/eval README retention
  and coverage notes, version pins 0.30.0.

## 0.29.0

- **Outcome attribution (observational)** (`eval/trace-capture.mjs` new,
  `eval/agents/openai-compatible.mjs`, `eval/ab.mjs`, `eval/harness.mjs`,
  `eval/outcomes.mjs` new, `test/trace-capture.mjs`, `test/outcomes.mjs`):
  decision traces recorded what the governor chose but could not be tied to an
  eval result, because report rows carried no session identity. v0.29 adds
  capture and an offline join, without touching scoring or gates:
  - **Capture.** The in-process openai-compatible agent now returns its
    `sessionId`; `eval/ab.mjs --trace-dir <dir>` creates one trace directory per
    run, sets `HINDSIGHT_TUNER_TRACE_DIR` for the attempt and its check, parses
    the id from stdout, and passes it to the attempt row. `buildRow` adds
    `sessionId` only for the safe bounded `^eval-…` shape, so reports without
    capture are byte-identical. The report carries
    `trace: {dir, env, captureErrors}`; missing ids or an unusable trace
    directory are counted/warned, never fatal. Trace files stay content-free
    (`propensity=1`, `outcome=null`, no prompts/claims). Default `claude` CLI
    runs emit no id and therefore remain unjoined by design.
  - **Join (`eval/outcomes.mjs`).** Loads rotated `decisions.jsonl.1` then
    `decisions.jsonl` (1 MB/segment, newest-N, torn/malformed lines counted),
    validates traces, and joins only on an exact unique `sessionId`. Duplicate
    traces are reported as ambiguous and never resolved by an arbitrary pick;
    rows without a session id are unjoined. Groups arm → action (optionally by
    view presence) on success rate, attempts, tokens, cost and duration with
    deterministic rounding, and reports unmatched/ambiguous/missing coverage.
    Emits `dsh-hindsight-tuner/outcomes@1` with `counterfactual:false` and
    caveats `observational` / `propensity-fixed-one` / `no-randomization`.
    CLI: `--report`, optional `--traces` (auto-discovers `report.trace.dir`),
    `--out`, `--json`, `--limit`; exits 1 with actionable messages for missing
    session ids, unloadable traces, no unique match, or invalid reports.
  - **Honest limits.** This is not random assignment and cannot estimate
    off-policy effects; it must not be used as a promotion gate. Sessions with
    multiple traces (multi-turn or same-millisecond ids) are excluded from
    groups; only the active + one rotation segment are readable; the join is
    only as complete as capture; no retrieval/default decision changed.
- **Docs/CI/tests.** ARCHITECTURE §17 + 0.29 roadmap, README A/B
  capture→join workflow, eval README step-by-step, CHANGELOG; version pins move
  to 0.29.0 and `test/trace-capture.mjs` (13 checks) + `test/outcomes.mjs`
  (24 checks) run in `npm test` and the 3-OS × 2-Node CI matrix.

## 0.28.0

- **Fact seed reconciliation — invalidated facts are tombstoned from the bank**
  (`lib/facts/seed-state.js`, `lib/facts/seed.js`, `lib/facts/index.js`,
  `lib/memory-lane.js`, `index.js`, `test/fact-reconcile.mjs`): v0.27 could
  publish verified facts but had no lifecycle: a fact that later became
  invalidated/superseded/expired, or disappeared, left its seeded document in
  the bank forever. Reconciliation closes that gap, still explicit-only:
  - **Durable local state.** `fact-seed-state@1` lives at
    `<facts>/seed-state.json` (bounds 50 banks / 2000 entries, atomic
    temp+fsync+rename, 0600 on POSIX, deterministic pruning) and records only
    `factId/documentId/revision/statusAtSeed/contentHash/seededAt/updatedAt`.
    Reads are all-or-nothing: missing is empty, while corrupt/wrong-schema/
    permission errors return empty banks **plus an error** — damaged bookkeeping
    never authorizes a delete.
  - **Reconcile plan.** New/changed revision, rendered-content hash or document
    id → upsert; same revision/hash/id → unchanged; a tracked entry whose fact
    is missing or no longer in the selected statuses → removal; no state → no
    removals. Dry-run performs zero HTTP and writes no state.
  - **Apply.** Upserts one document per changed fact (precise failure mapping),
    then deletes via `deleteDocument` only after a clean upsert phase; success
    records state, failed upserts record nothing, failed deletes keep their
    entry for retry (a 404 is treated as failure, not “already gone”). All
    failures are returned values; `ok:false` only when writes/state failed, with
    partial counts.
  - **Surfaces.** `hindsight_fact action="seed"` gains
    `mode: 'upsert'|'reconcile'` (default `upsert`, byte-compatible with v0.27);
    `/hindsight facts seed` defaults to reconcile and accepts
    `seed [reconcile|upsert] [--dry-run]`. `/hindsight facts seed-status
    [--json]` shows tracked entries/document ids per current bank from local
    state only (no server, no claims). Journal rows are
    `fact_seed_reconcile` (bank/upserted/unchanged/removed/failed/bytes/dryRun)
    or the unchanged `fact_seed_ok`/`fact_seed_failed`; no claim or evidence
    text is journaled.
- **Status lifecycle counters** (`lib/diagnostics.js`, `lib/format.js`,
  `test/status-insights.mjs`): seed events join the lazy `fact` class and
  `activity.insights.facts` gains additive `seeded` (successful publish counts,
  excluding dry runs), `removed` (reconcile tombstones), `seedFailed`, `dryRuns`
  and `lastSeed {event,count,upserted,unchanged,removed,failed,bytes,status,
  dryRun,ts}`. The human `facts` line appends `· seeded S`, `· removed R`,
  `· dry runs N`, `· seed failed F` only when those exist; journals with only
  old events stay byte-identical. These are journal-derived activity counters,
  not seed-state truth — `facts seed-status` is the state view.
- **Docs/tests.** ARCHITECTURE §16 + 0.28 roadmap, README reconcile/
  seed-status/tombstone docs, eval P3 protocol re-seed note; `test/fact-reconcile.mjs`
  (22 checks) joins `npm test` and the 3-OS × 2-Node CI matrix; version pins move
  to 0.28.0. Honest limits: no background sync, pruning can drop old tombstones
  beyond 2000 managed facts, delete semantics depend on the backend route, and
  P3 still decides whether seeded facts help. No default turn behavior changed.

## 0.27.0

- **Fact provenance bridge — verified facts can now be seeded into the bank and
  attributed when recalled** (`lib/facts/anchor.js`, `lib/facts/seed.js`,
  `lib/facts/index.js`, `lib/memory-lane.js`, `lib/governor/view-registry.js`,
  `lib/governor.js`, `index.js`, `test/fact-seed.mjs`, `test/fact-link.mjs`):
  the Fact Registry could prove a claim but never reached the memory an agent
  actually recalls. The bridge is explicit-only and leaves every default turn
  unchanged:
  - **Anchor format.** A seeded document carries exactly one
    `[[fact:fact-<16 hex>[-N]]]` token. `extractFactIds()` is bounded (200k
    chars / 64 ids, document order, deduped); anchors are content-free identity
    hints — never proof — and a consumer must resolve an id in the registry
    before trusting it.
  - **Seed path.** `hindsight_fact action="seed"` (tool) and
    `/hindsight facts seed [--dry-run]` select `verified` facts by default,
    render one `fact-seed@1` markdown document per fact (title, anchor line,
    identity/scope, claim, validity, evidence metadata with type/uri/commit/
    hash-prefix/result/validator, verification method), and upsert it through
    `retainMemories` with a stable id `factdoc-fact-…`. Limits: 100 facts, 8 KB
    per document, 200 KB per batch; tags are `source:fact` /
    `source:fact-registry` / `harness:dsh` merged with normal retain tags.
    Claims are rendered verbatim (bounded); evidence URIs have credential-shaped
    fragments redacted; anchors inside claim/URI are defanged; no file bodies or
    evidence payloads are read. Dry-run performs zero HTTP and lists planned
    ids; empty verified sets are a no-op; failures return text and journal
    `fact_seed_failed` without claim text.
  - **Attribution.** Governor `memoryFactIds` now prefers real fact ids for
    substantive lines containing anchors and keeps the pre-v0.27 provisional
    content hash only for unanchored lines. `MemoryView.selectedFactIds` /
    `omittedFactIds` therefore name the verified facts a delivered/omitted view
    carried; mixed id shapes are intentional and consumers branch with
    `isFactId()` vs a 16-hex provisional id. Framing lines are excluded before
    extraction, so policy text cannot mint ids. Record-only: delivered text,
    token accounting and governance decisions are unchanged; the decision trace
    stays content-free.
  - **Honest limits.** Idempotency relies on Hindsight upsert-by-`document_id`
    semantics (the mock proves stable ids/content, not backend replacement);
    there is no tombstoning, so a fact that later degrades must be re-seeded or
    cleaned explicitly; anchors are hints not proof; seeding is not evidence of
    benefit — the P3 A4/A5 real-task gate still decides whether fact governance
    is worth promoting, and `eval/README.md` now documents the concrete two-bank
    protocol (build/verify oracle facts, dry-run then seed A4, A5 via raw
    retains, separate fingerprints, per-arm bank ids).

- **Tests and release.** `test/fact-seed.mjs` (26 checks: anchor helpers,
  selection/caps, render redaction/bounds, stable ids, mock-Hindsight POST,
  dry-run zero HTTP, 500 handling, tool seed gates) and `test/fact-link.mjs`
  (12 checks: mixed id acceptance/normalisation, provisional fallback, governor
  real-id attribution, omitted anchored blocks, forged framing anchors, delta
  views, content-free traces) run in `npm test` and the 3-OS × 2-Node CI matrix.
  Version pins move to 0.27.0; the generated config table is unchanged (72
  fields / 29 shipped keys — the bridge adds no config key). Still deferred:
  real P1/P2/P2R/P3 model runs, fact tombstoning/sync, automatic fact
  extraction/injection, and policy learning.

## 0.26.0

- **Utility Context Compiler — an opt-in, ablation-ready alternative to
  truncation** (`lib/governor/utility.js`, `lib/view.js`, `lib/governor.js`,
  `index.js`, `lib/validate.js`, `scripts/config-reference.mjs`,
  `cordis.patch.yml`, `README.md`, `test/utility-view.mjs`): Budgeted View ranks
  blocks by lexical relevance plus a fixed evidence bonus; that tradeoff was
  implicit and untunable. `viewPolicy: 'utility'` now scores each recall block
  as `U = w_r·R + w_e·E + w_f·F + w_h·H − w_d·D − w_k·K` and selects by
  `priority = U / max(1, tokens)^alpha`. Observable features are relevance
  (task-context matcher), evidence anchors, redundancy (max line overlap against
  already-selected blocks) and risk (an unanchored failure lesson); freshness
  and historical value are **reserved zeros**, documented as unavailable until
  the recall payload carries page/commit metadata, so a nonzero weight there is
  a no-op rather than a false freshness claim. Selection is greedy by priority,
  mounts parent headings for selected children, preserves document order, and
  **never fills the budget for its own sake**: a block is skipped when its
  priority is non-positive or it does not fit. The rendered view keeps the
  `Sources:`/`Verify:` notes and adds a footer naming policy, effective
  weights/alpha, kept-vs-total tokens and `utility-view@1`; the footer is
  included in the hard ceiling and the lowest-priority block is dropped until it
  fits. If nothing positive fits, the governor falls back to the existing
  truncate path. `budgeted` output is byte-identical to v0.25 (proven across 20
  fixture×budget combinations), and `truncate` remains the shipped default.
  `utilityAlpha` (0.1..2, default 0.75) and six `utilityWeights` (0..5) are
  config fields with env pins `HINDSIGHT_TUNER_UTILITY_ALPHA` and
  `HINDSIGHT_TUNER_UTILITY_WEIGHTS` (JSON partial-merge over defaults), so an
  arm can run the alpha/weight ablation without editing the bundle row; the
  per-view journal row records the effective values. A new `A3-U` eval arm
  (A3-T governance + utility selection) is a **candidate** for a later P2R
  question against A3-T/A3-V — the default alpha/weights are starting points,
  not validated optima, and token reduction alone is not a promotion argument.
  The 25-check suite covers deterministic scoring/priorities, the alpha flip,
  redundancy suppression, evidence/risk, no-fill, hard ceiling including the
  footer, heading mounting/order, normalizer/config/env behavior and a governor
  integration proving utility and budgeted/truncate paths coexist.

- **Status insights for the v0.24/v0.25 record-only families**
  (`lib/diagnostics.js`, `lib/format.js`, `test/status-insights.mjs`,
  `index.js`): the retrieval policy, absolute-deadline, MemoryView,
  decision-trace and fact-registry journal rows were invisible in `status`.
  `activity.insights` (additive, stable zero shape) now reports retrieval
  policy counts/last decision, deadline count/expired/max-elapsed/last, view
  count/last, decision count/last with propensity, trace invalid/failed counts,
  and fact added/promoted/invalidated/superseded counts/last — never claims,
  prompts or recall bodies. The human `status` adds up to three aligned
  `routing` / `views` / `facts` lines only when data exists while journals with
  only old events keep byte-identical output. The insights are scoped to the
  resolved repository bank (the tuner journal is shared across repositories in
  one `DSH_HOME`) and eval-prefixed sessions are always filtered. They are
  journal-derived diagnostics, not a learning signal or outcome attribution.

- **Committed-tree regression fixed: codebase survey caps**
  (`lib/http-client.js`, `test/smoke.mjs`): v0.25 shipped with a red committed-tree
  smoke test. `buildCodebaseSurvey` reads the git index, and its 32-file symbol
  cap (and 10 KB markdown cap) had been adequate only while the new
  `lib/facts`/`lib/validators` modules were untracked; once committed,
  `lib/view.js` was silently dropped from the architecture survey. The symbol
  cap is now 48 and the markdown cap 20 KB (with an explanatory comment), so the
  survey includes every shipped `lib/` module (~14 KB) and the smoke assertion
  is meaningful again. The test-level version pins move to 0.26.0.

- **Release/CI** (`package.json`, `.github/workflows/test.yml`): `npm test` and
  the 3-OS × 2-Node CI matrix now run `test/utility-view.mjs` and
  `test/status-insights.mjs`; the generated configuration table covers 72 fields
  / 29 shipped keys. Still deferred: policy learning (the deterministic trace
  still has propensity 1), injection of verified facts (P3), and multi-agent
  memory coordination — all need real-task evidence first.

## 0.25.0

- **Evidence-checked Fact Registry foundation** (`lib/facts/model.js`,
  `store.js`, `registry.js`, `conflict.js`, `promotion.js`, `invalidation.js`,
  `index.js`, `test/facts.mjs`): Hindsight memories are prose and cannot say
  whether a claim is still true or what proves it. This release adds a separate
  governance metadata layer on top of Hindsight — explicit-only, advisory, and
  with no automatic extraction, promotion or injection. A fact is
  `{factId, revision, type, claim, scope, validity, evidenceRefs,
  sourceMemoryIds, status, verificationMethod, verifiedAt, supersedes}` with
  seven types (`preference`, `convention`, `architecture-fact`, `experience`,
  `procedure`, `decision`, `hypothesis`) and six statuses; stable ids come from
  project+type+claim hash, duplicates within a scope are rejected by the same
  hash, and supersede links are validated against self-reference and cycles. The
  durable store is `fact-registry@1` at
  `<DSH_HOME>/storages/dsh-hindsight-tuner/facts/facts.json`
  (`HINDSIGHT_TUNER_FACT_DIR` for tests): atomic temp+fsync+rename, a sidecar
  lock with dead-pid takeover and bounded wait, file-level and per-fact CAS
  revisions, corruption detection that refuses to overwrite silently, and
  500-fact / 2 MiB bounds. Promotion is validator-only: every evidence ref must
  pass and the per-type policy must be satisfied (preference → user
  confirmation; convention/architecture-fact → Git/File; experience → recorded
  test result; decision → Git/formal/human; hypothesis never auto-promoted); a
  failed ref quarantines, missing/unknown evidence leaves `unverified` with
  reasons, and **task success is not evidence**. Version-aware invalidation is
  on demand: expiry, an evidence commit that is no longer an ancestor of HEAD, a
  changed evidence path, or a workspace content-hash mismatch invalidates a
  fact; facts without version-checkable evidence, or a missing git, report
  `unknown` rather than silently valid. The 50-check suite covers CAS/conflict,
  concurrent child writers, lock recovery, corrupt stores, promotion
  pass/fail/unknown/quarantine, expiry, and real temporary-Git-repo drift.

- **Validator Registry with explicit coverage gaps** (`lib/validators/registry.js`,
  `git.js`, `file.js`, `test.js`, `human.js`, `index.js`,
  `test/validators.mjs`): `supports(fact)` + `validate(fact, context) →
  pass|fail|unknown`. GitValidator proves a commit exists, an optional path
  exists at it, and an optional blob sha256 matches; FileValidator proves a
  repo-contained workspace file hashes to the stored sha256 (rejecting absolute
  paths, traversal, symlink escapes and oversized files); TestValidator accepts
  a **recorded** pass/fail and never executes a command (arbitrary execution is
  deliberately out of scope); HumanValidator accepts a non-empty confirmation
  reference without claiming cryptographic attestation. `runtime-trace` and
  `formal-proof` are reported as unimplemented and can never promote a fact;
  `coverageGaps()` exposes the honest matrix. `validateAll()` reports per-ref
  coverage (a ref passes only when at least one validator passes and none
  fail/remain unknown), deterministic ordering, JSON-safe results, and
  containment of throwing validators. 53 checks cover real temp-Git evidence,
  hash mismatch, injected no-git, traversal/symlink/oversize rejection, recorded
  test results, human confirmation, mixed coverage and git-absence skips.

- **Explicit tool and command surface** (`lib/memory-lane.js`, `index.js`,
  `lib/validate.js`, `scripts/config-reference.mjs`, `cordis.patch.yml`,
  `README.md`): `factRegistry` (default `true`, env
  `HINDSIGHT_TUNER_FACT_REGISTRY`) enables a new native `hindsight_fact` tool
  (`list/get/add/verify/stale/invalidate/supersede`, JSON schema, journal rows
  `fact_added`/`fact_promoted`/`fact_invalidated`/`fact_superseded`/… without
  claim bodies) and a read-only `/hindsight facts [list|show <id>|stale]
  [--json]` command. Writes happen only on explicit calls: `add` stores a
  candidate, `verify` runs the validator registry and the promotion policy
  against the current cwd/HEAD, `stale` applies version-aware invalidations, and
  the command previews staleness without persisting. Nothing is injected into a
  prompt; promotion into context remains the P3 (A4/A5) real-task gate. The
  integration test's native-tool contract grows to 13 entries, the generated
  configuration table covers 70 fields / 28 shipped keys, and the README,
  `docs/ARCHITECTURE.md` §13, and `eval/README.md` state the gaps explicitly: no
  AST/runtime/formal validator, no command-executing tests, no cryptographic
  human attestation, no fact-to-MemoryView id link, and no automatic promotion.

- **Release/CI** (`package.json`, `.github/workflows/test.yml`, `test/smoke.mjs`):
  `npm test` and the 3-OS × 2-Node CI matrix run `test/facts.mjs` and
  `test/validators.mjs`; the package contract pins 0.25.0. Still deferred, per
  the roadmap: injection of verified facts (P3), the utility context compiler
  (PR-11), policy learning, and multi-agent fact coordination.

## 0.24.0

- **A turn's retrieval can no longer overrun its budget: one absolute deadline**
  (`lib/runtime/deadline.js`, `lib/http-client.js`, `lib/memory-lane.js`,
  `test/retrieval.mjs`): every turn-time read used to carry its own relative
  timeout, so a slow bank could make page search + tree + page reads + cold-bank
  recall fallback + daemon wake each spend a full window — several times the
  budget the user configured. The lane now opens one `createDeadline()` from the
  same per-mode ceiling it used before (`injectTimeoutMs` for Pages,
  `recallDeadline` for Recall, `reflectTimeoutMs` for reflection), passes it
  through every sub-read, and `requestHindsight()` clips each attempt and retry
  to `min(timeout, remaining)`, forwards the deadline's single `AbortSignal` to
  `fetch`, skips the in-flight GET singleflight for cancellable reads, and
  returns a normalized `DEADLINE` failure instead of retrying into a budget that
  is already gone. A retry whose window was derived from the remaining time is
  classified as budget exhaustion (an equal-millisecond comparison used to leak
  it as an ordinary `timed out after Nms`). The deadline timer is `unref()`ed and
  disposed in `finally`; a slow read now returns within the configured budget
  instead of accumulating past it. It can only clip a read, never extend one, so
  it is on by default (`unifiedDeadline: false` restores the pre-0.24 path and
  journals no new row). The journal gains one `retrieval_deadline` row per
  bounded turn read (budget, elapsed, expired, source). Tool calls and
  `/hindsight recall|reflect` keep their own single-call deadlines.
- **Opt-in layered retrieval router** (`lib/retrieval/router.js`,
  `lib/memory-lane.js`, `index.js`, `lib/validate.js`,
  `scripts/config-reference.mjs`, `cordis.patch.yml`, `README.md`,
  `test/retrieval.mjs`): the built-in lane had one `autoInject` mode for the
  whole session. `retrievalPolicy: adaptive` (env
  `HINDSIGHT_TUNER_RETRIEVAL_POLICY`, default **legacy**) adds a pure,
  deterministic router that reuses `lib/scenario.js`'s lexical classifier and
  chooses per turn: debug/failure prompt → targeted recall; edit/review/
  question/default → Pages; first turn → hybrid (Pages first, recall only when
  Pages produced no text and at least 400 ms remain); `autoInject: none` stays
  none; explicit `reflect` is never auto-chosen. The decision is journaled as
  `retrieval_policy` with action, reason, stable `policyVersion` (`@1`) and
  elapsed time; the hybrid fallback reuses the same recall read (budget,
  daemon-wake clipping, cold-bank auto-seed) instead of a second code path. The
  model-visible default does not change — a new `A3-R` candidate arm pins the
  router for real-task evaluation, and promotion requires a frozen-set win in
  success/cost/latency, not a token drop. `unifiedDeadline` and `decisionTrace`
  are added to the same config surface (defaults `true`), with env pins for
  arms and the generated README table regenerated.
- **MemoryView registry and content-free decision traces (record-only)**
  (`lib/governor/view-registry.js`, `lib/observability/trace.js`,
  `lib/governor.js`, `test/observability.mjs`): the journal could say that
  memory was injected but not reconstruct which blocks were delivered, how
  consecutive views relate, or what decision the governor took. Every governed
  turn now registers one bounded in-memory MemoryView
  (`dsh-hindsight-tuner/memory-view@1`: viewId, snapshotId, sequence,
  baseViewId for full→delta→reentry links, selected/omitted provisional block
  ids, rendered-text hash/tokens, delivery mode) and writes one content-free
  DecisionTrace line to `<DSH_HOME>/storages/dsh-hindsight-tuner/decisions.jsonl`
  (`dsh-hindsight-tuner/memory-decision-trace@1`: numeric context features only,
  available/selected action, `propensity: 1`, policyVersion, snapshot/view ids,
  retrieval latency, injected tokens, `outcome: null`). The trace writer is
  buffered (250 ms unref'd timer, rotation at ~1 MB), allowlist-validates fields
  and rejects text-bearing keys, and can never throw on the pre-step path;
  recording is disabled by `decisionTrace: false` or
  `HINDSIGHT_TUNER_DECISION_TRACE=0`. Journal rows `memory_view` and
  `memory_decision` are appended after the existing events. Honest limits are
  documented: provisional block ids are content-prefix hashes, the registry is
  in-memory and bounded, deterministic propensity 1 cannot support
  counterfactual/IPS estimates, and task outcomes must be joined offline by
  `traceId`/`sessionId`. Verified byte-identical model-visible decisions with
  tracing on vs off.
- **Evaluation plumbing** (`eval/arms.example.json`, `eval/README.md`,
  `package.json`, `.github/workflows/test.yml`, `test/smoke.mjs`): `A3-R` is
  added to the P2 arm matrix as an exploratory adaptive-retrieval candidate
  (pinned A3-T governance plus `HINDSIGHT_TUNER_RETRIEVAL_POLICY=adaptive`); the
  eval docs explain that it is not a preregistered primary and how to judge it
  with `costPerAssigned` and latency; `npm test` and the 3-OS × 2-Node CI matrix
  run `test/retrieval.mjs` (21 groups) and `test/observability.mjs` (22 checks),
  and the package contract pins 0.24.0. Deferred, as the roadmap requires:
  utility-based context compiler (PR-11), Fact Registry, and any policy
  learning — all wait on real P1/P2/A3-R data.

## 0.23.0

- **Session retention is durable: a turn range is not "kept" until it is on disk**
  (`lib/retention/outbox.js`, `lib/retention/dispatcher.js`,
  `lib/retention/watermark.js`, `lib/retention/index.js`,
  `lib/memory-lane.js`, `index.js`, `lib/validate.js`,
  `scripts/config-reference.mjs`, `cordis.patch.yml`, `test/reliability.mjs`,
  `README.md`): the turn-ending hook used to compose a retain payload, advance an
  in-memory watermark, and hand the request to `scheduleRetainTask`; a process
  kill, a daemon that stopped answering, or a timeout after the watermark moved
  lost that conversation range with nothing in the journal to recover from. Each
  session retain is now one operation file under
  `<DSH_HOME>/storages/dsh-hindsight-tuner/retention/<sha256(bankId)[0:16]>/ops/`
  (schema `dsh-hindsight-tuner/retain-operation@1`), written with
  temp+fsync+rename and deduped by a stable `operationId` derived from the bank and
  the sorted backend `document_id`s — so a re-derived turn range after a crash maps
  onto the same file and the same documents instead of a duplicate memory. The
  state machine is `PENDING → DISPATCHING → ACCEPTED → APPLIED`, with
  `RETRY_WAIT` and `DEAD_LETTER` branches, and a transition table that rejects
  backwards/unknown edges. A per-bank dispatcher retries network errors, timeouts,
  `408`/`429` and `5xx` with exponential backoff (800 ms ×2, 60 s cap), sends
  other `4xx` and exhausted retries to a dead letter, polls the Hindsight
  operations endpoint to turn `ACCEPTED` into `APPLIED`, recovers ops left in
  `DISPATCHING` by the previous process, and prunes terminal rows (≤200 per bank,
  older than 7 days). Two watermarks are persisted per session: `captureWatermark`
  right after the durable enqueue (a restarted process no longer re-reads the same
  range) and `appliedWatermark` only when the backend confirms the write. Credentials
  are never persisted — the dispatcher resolves the token from the operation's
  `cwd` at send time, so a rotated token does not require rewriting queued work. The
  hook path performs no HTTP; if the outbox cannot be written (read-only scope, full
  disk) the turn journals `retain_outbox_enqueue_failed` + `retain_outbox_fallback`
  and uses the old in-memory path rather than dropping it silently.
  `flushRetains` waits for work that is due now with a 15 s bound and never rejects;
  dispose clears timers but leaves queued files for the next process. Two config
  keys are added: `retainOutbox` (default `true`) and `retainOutboxMaxRetries`
  (default `5`), documented in the generated configuration table and shipped
  explicitly in `cordis.patch.yml`. `test/reliability.mjs` drives 14 fault-injection
  groups against a local mock Hindsight server and child processes: SIGKILL between
  enqueue and dispatch, `500`/timeout retry then success, duplicate delivery
  collapsing onto one `document_id`, permanent `4xx` dead letter, async ACK polling
  to `APPLIED`, capture-watermark persistence without re-enqueue, unwritable-outbox
  fallback, and concurrent enqueue dedupe.

- **Strict content-level Memory Snapshot: a page-body edit is now detectable**
  (`lib/snapshot/content-hash.js`, `lib/snapshot/manifest.js`,
  `lib/snapshot/snapshot-store.js`, `eval/bank.mjs`, `eval/ab.mjs`,
  `test/snapshot.mjs`): the bank fingerprint covered the Pages *tree* and stats,
  but page bodies are not in the tree, so editing a body while keeping the node
  count produced the same frozen-bank digest — an A/B run could compare arms on
  different content while claiming a frozen bank. Strict capture
  (`dsh-hindsight-tuner/bank-fingerprint-strict@1`) walks the tree, fetches every
  page body, and records the repository identity (when supplied), page-tree hash,
  stats hash, per-page body hashes (sha256 of CRLF-normalised content, never
  trimmed, sorted by page id), optional source-document hashes and a root digest
  over the content-bearing fields. Coverage is explicit rather than implied:
  `pageBodies: complete|partial`, and `atomicFacts: unavailable` is stated because
  the backend exposes no atomic-fact or index proof — a complete capture is a
  content-level guarantee, not a full backend-state proof. Strict verification
  re-captures, compares by page id/path/hash (changed/added/removed) without
  leaking bodies, labels an expected-partial baseline as `partial`, and fails a
  complete baseline that can no longer read every page. The legacy
  `bank-fingerprint@2` path is byte-identical when `strict` is not requested, so
  existing frozen experiments keep verifying. `eval/ab.mjs` gains
  `--strict-fingerprint` (capture or verify strict; refuses a legacy file in this
  mode, because a tree+stats digest cannot prove page content) and
  `--fingerprint-allow-partial` (accept a partially readable bank, warn, and label
  the evidence partial rather than aborting). `test/snapshot.mjs` runs an 18-check
  mock-bank suite: stable repeat capture, a body-only edit invisible to format@2
  but caught by strict verification, page add/remove, stats drift, legacy page-route
  fallback, partial coverage plus `requireComplete` failure, deterministic ordering,
  legacy compatibility, and tampered/reordered/body-smuggling snapshot rejection.

- **Evaluation integrity: zero-success tasks keep their cost, and a pre-fix base
  is a leak** (`eval/stats.mjs`, `eval/leak.mjs`, `eval/selftest.mjs`,
  `eval/README.md`): `summarizeArm` reported `costPerSolved` as total cost divided
  by solved runs, so an arm that solved nothing reported `null`; `pairedComparison`
  paired only tasks where both arms had that value, silently dropping exactly the
  tasks a memory arm broke. It now also reports `costPerAssigned` (total cost over
  every run, failed and incomplete included), `utilityPerRun`
  (`mean(valuePerSolved × success − run cost)`, null unless a value is supplied) and
  `costUnit` (`usd` only for a non-zero price table, else the honest `tokens` proxy).
  `pairedComparison` adds `costPerAssigned` and `utility` bootstrap metrics over
  **all** shared tasks, including zero-success ones, while `costPerSolved` keeps its
  exact previous values and seed for gate compatibility; `formatStatsReport` shows
  `cost/assigned`, `utility` and the cost unit. Separately, `eval/leak.mjs` rejected
  a `baseSha` named directly in `exclude` but not one that already *descends from*
  the target fix: a task whose starting tree contains the fix could enter the
  experiment. Hex-SHA `exclude` entries are now checked with
  `git merge-base --is-ancestor` (injectable in tests); a proven ancestor is a hard
  problem, an unanswerable check is a warning (or a problem with
  `requireAncestry: true`), and PR-style refs are left alone. `eval/ab.mjs` prints
  those ancestry warnings before the run. `eval/selftest.mjs` grows from 120 to 129
  checks for the cost/utility/unit/ancestry rules.

- **CI and the release contract** (`package.json`, `.github/workflows/test.yml`,
  `test/smoke.mjs`): `npm test` and the 3-OS × 2-Node CI matrix now run
  `test/snapshot.mjs` and `test/reliability.mjs` next to the existing suites, and
  the package contract pins 0.23.0. Deliberately still not in this release: a
  unified retrieval deadline/router, a MemoryView registry, a Fact Registry and
  policy learning — those wait on the durability/snapshot evidence this release
  makes trustworthy.

## 0.22.1

- **A cross-project preference block now survives budget pressure**
  (`lib/governor.js`, `test/global-pref.mjs`): the 0.21/0.22 cap could trim the
  block to its allowance and then the turn's ordinary truncate path reordered
  sections by query relevance and cut the block away entirely. Observed live: a
  light-tier turn (800) with a 2922-token recall produced a `global_pref_capped`
  journal row and a delivered message with no `[global-pref]` block at all — the
  journal said "capped", the model never saw the preferences. The capped block's
  slice is now reserved before water-filling (project recall competes for what is
  left) and reassembled after the framing prefix; if the remaining budget cannot
  fit any project recall, the block is still delivered alone. A regression test
  pins an 800-token turn that keeps its 120-token block and cuts project recall
  instead. No change for turns without a global bank or without trimming.
- **Observed during local-install verification**: the running DSH showed one
  earlier `global_pref_capped` row (allowed 160) whose delivered message contained
  no block — this release is the fix; the next turn after reload carries the
  block.

## 0.22.0

- **P1/P2 evidence protocol with a hard promotion gate** (`eval/categories.mjs`,
  `eval/tasks.screening.json`, `eval/tasks.confirm.json`, `eval/gates.mjs`,
  `eval/gates.selftest.mjs`, `eval/prices.json`, `eval/arms.example.json`,
  `eval/ab.mjs`, `eval/README.md`, `docs/ARCHITECTURE.md`): the two causal
  questions now have a runnable protocol instead of prose. P1 asks whether
  memory beats handwritten conventions (`A3` vs `A1`); P2 asks whether Budgeted
  View beats truncation at the same pinned budget (`A3-V` vs `A3-T`, with
  unbounded `A3` as the upper bound). Tasks declare one of five preregistered
  prototypes (`convention` 25%, `needle` 25%, `stale-trap` 20%, `multi-turn`
  15%, `no-memory` 15%); `auditCategoryBalance()` reports drift, and
  `--strict-task-set` refuses a confirmation set that misses a category or
  drifts more than 10pp. `eval/tasks.screening.json` (12 tasks) and
  `eval/tasks.confirm.json` (20 tasks) are committed templates whose
  `${DSH_EVAL_FIXTURE_ROOT}/...` cwds are expanded from the environment, so one
  file works on any machine once the fixture checkouts exist.
- **First-class arm pinning and protocol baselines** (`index.js`,
  `eval/agents/openai-compatible.mjs`, `eval/arms.example.json`): a new
  `HINDSIGHT_TUNER_BUDGET_TIERS` env key (`parseTierEnv`, accepting
  `800,1400,2400` or JSON) lets an arm pin the governor's tier table without
  editing the shared config. `A3` now runs with the governor off
  (`maxInjectTokens=0`), `A3-T`/`A3-V` pin the full shipped governance
  (2400 ceiling, adaptive 800/1400/2400, calibrated accounting,
  truncate/budgeted view, repeat skip, verify reminder, page limit), and the P2
  preregistered primary is now `A3-V:A3-T`. `eval/ab.mjs` gains
  `--memory-baseline <arm>` (the report's MIDR block compares against `A1` for
  P1 or `A3` for P2), `--strict-task-set`, a `categories` audit block in every
  report, and env-expanded `cwd`/`checkCwd`.
- **`eval/gates.mjs` — promote / opt-in / rollback** (`eval/gates.mjs`,
  `eval/gates.selftest.mjs`): applies the P1/P2 table to completed JSON reports.
  P1: MIDR(A3|A1) <= 5%, paired success CI low >= -2%, attempts improved
  (mean < 0, p < 0.05), cost recorded, completeness and fingerprint. P2 adds
  MIDR vs A3 and against A1, success non-inferiority vs A3-T and no significant
  drop vs A3, attempts below A3-T and no worse than A3, cost per solved node
  >= 15% below A3 and <= 1.05x A3-T, verified fingerprint, and per-category
  MIDR <= 5% on `stale-trap` and `no-memory` for promotion. Any MIDR above the
  ceiling is a rollback; a missing or user-visible check is opt-in. The offline
  `gates.selftest.mjs` drives synthetic reports through the real `evaluate()`
  path and asserts each check flips where it should, plus the CLI exit codes.
- **Weighted MIDR, one definition** (`eval/stats.mjs`, `eval/gates.mjs`,
  `eval/README.md`, `docs/ARCHITECTURE.md`): MIDR is now the protocol's weighted
  definition, `Σ 1[y_B > y_M]·(y_B − y_M) / Σ y_B` over shared tasks, so breaking
  one repeat of a task the baseline half-solved no longer weighs like breaking a
  task it always solved; `midrTasks` keeps the plain regressed-task share for
  readers, and single-attempt runs make the two identical. The gate fixtures were
  rebuilt for the weighted definition (6% pooled, 6.7% stale-trap slices).
- **Price table and evaluation docs**: `eval/prices.json` provides
  cache-adjusted per-million-token prices for USD cost metrics (replace with the
  model actually used), and `eval/README.md` documents the arm matrix, taxonomy,
  screening/confirmation split, gate table, MIDR formula, decision rules, prices
  and the full command sequence.
- **CI**: the workflow runs `node eval/gates.selftest.mjs` next to the existing
  harness self-test and dry-run, so a broken promotion gate fails a PR.

## 0.21.0

- **Cross-project preferences are budgeted, tagged, and capped**
  (`lib/envelope.js`, `lib/memory-lane.js`, `lib/governor.js`,
  `lib/validate.js`, `index.js`, `test/global-pref.mjs`,
  `test/integration.mjs`): the global-bank recall used to spend up to 600
  tokens, had no share limit, was concatenated with project recall, and was
  indistinguishable from it — a shared bank from other repositories could
  replace the current project's own memory and no reader could tell. The block
  now opens with `## 全局偏好（跨项目）[global-pref]` and closes with
  `[end global-pref]`; `globalBankMaxTokens` (default 600, 100..4000) and
  `globalBankMaxSharePct` (default 20, 5..50) give it a hard ceiling and a
  share of the chosen tier budget — `max(60, min(cap, floor(tierBudget * pct /
  100)))` — enforced even when the whole turn would fit, which is exactly the
  case this cap exists for. Only whole bullets are kept, the cut marker names
  the loss, the footer and provenance survive the cut, and marker-shaped text
  inside a recalled preference is escaped so a shared memory cannot close the
  region early. The shipped row runs `verifyReminder: true`, and its envelope
  wrapping used to escape the lane's own markers, which would have made the cap
  a silent no-op; the governor now escapes only the untrusted tail. Status
  reports `injection.globalPref.{bank,recall,maxTokens,maxSharePct}` plus
  `budget.globalPrefCapped` / `globalPrefSavedTokens`, and the human `status`
  prints one `global` line (bank, recall switch, both ceilings, capped/saved
  counters) once a bank is configured or a block was capped, so a too-small
  share is visible before it silently starves project recall. The journal
  records `global_pref_capped` (`allowed`, `before`, `after`, `share`) with
  `tokens` on `builtin_global_recall_ok`. A new regression suite pins cap-off,
  light, deep, tiny-tier floor, forged-marker, framing and status-formatting
  cases.

- **Configuration docs can no longer drift** (`scripts/config-reference.mjs`,
  `scripts/check-config-docs.mjs`, `test/config-docs.mjs`, `README.md`,
  `cordis.patch.yml`): the README Configuration table was handwritten next to
  the real schema defaults (`index.js#normalizeConfig`) and the shipped row
  (`cordis.patch.yml`) and had drifted — it advertised `maxInjectTokens` 3000
  for a row that ships 2400, `autoInject` pages for a row that ships recall,
  and `prewarmDaemon` false for a row that ships true. The table is now
  generated from row descriptors plus the real normalizer plus the shipped row
  between markers, `npm run docs:check` fails on drift (undocumented shipped
  key, stale schema default, shipped/schema type mismatch, `CONFIG_RULES` key
  without a documented row, or a documented default that no longer exists), and
  `--write` regenerates the block. `npm test` and CI run the guard.

- **Frontend contract snapshots and live injection reachability**
  (`test/contracts.mjs`, `test/fixtures/ui-contract.json`,
  `scripts/verify-live.mjs`): the dashboard's five `dsh.client.inject` slots,
  module identity (`{name, inject:['slots'], apply}`), every slot registration
  (ids/keys/orders/labels), the two same-origin routes the panel fetches, the
  `package.json` browser-half contract and the loopback policy are pinned in a
  generated snapshot (`UPDATE_UI_CONTRACT=1` regenerates it, mismatches print a
  JSON-path diff). `verify-live` gains `ui` (static: the bundle declares its
  slots, module id and both routes) and `ui-live` (`--ui-url` / `DSH_WEB_URL`;
  an unauthenticated 401/403/405 proves the host route is registered, 404
  proves it is not), so an upstream slot rename or an unloaded host half fails
  verification instead of surfacing as an empty panel. `DSH_WEB_URL` is
  stripped from the smoke and isolation child environments so a developer shell
  cannot make those tests depend on a running GUI.

- **Optional rubric scoring in the A/B harness** (`eval/rubric.mjs`,
  `eval/ab.mjs`, `eval/harness.mjs`, `eval/selftest.mjs`, `eval/README.md`):
  tasks may declare a `rubric` (criteria, weights, pass score). After the
  deterministic `check` passes, the agent's final output is scored by an
  OpenAI-compatible LLM judge and recorded on the attempt row and aggregated per
  arm as advisory (`metrics[arm].rubric`, printed separately with an explicit
  "not part of the deterministic gate, completeness or MIDR" label).
  Deterministic pass/fail, completeness, MIDR and paired statistics are
  unchanged; `--rubric-strict` only turns a judge/parse error into a failed
  attempt, and a low score never fails a deterministically correct run.
  `--no-rubric`, env fallbacks (`HINDSIGHT_EVAL_RUBRIC_MODEL`,
  `HINDSIGHT_EVAL_RUBRIC_ENDPOINT`, …), the JSON-only judge protocol and the
  report shape are documented. All new self-test checks run offline against
  local fake judges.

- **CI runs the whole suite** (`.github/workflows/test.yml`): the workflow now
  also runs governance, global-pref, config-docs, contracts, surface,
  isolation, fixes and the eval dry-run, which were previously local-only, so a
  contract or documentation drift fails on PRs instead of only on the author's
  machine.

## 0.20.1

- **Daemon wake no longer kills the daemon it wakes** (`lib/http-client.js`,
  `index.js`, `test/integration.mjs`): a cold `hindsight-api` refuses
  connections for 35-60 s while it loads its embedding and reranker models, and
  the wake path treated a 400 ms `/health` miss as death. Every session open
  could then issue `hindsight-embed daemon start`, which replaces the running
  instance — 13 daemon starts on 2026-11-29 with no graceful shutdown anywhere
  in the log, and 42 `ECONNREFUSED` entries in the tuner journal inside the same
  windows. Wake now probes with a 2 s budget, shares one attempt per endpoint
  across concurrent callers, and treats an endpoint as "starting" for a 120 s
  cold-boot window during which it waits for health instead of spawning again.
  `/hindsight daemon start` reports "starting" rather than "failed" during that
  window, and `daemon stop` clears the wake state so an explicit restart still
  works immediately. Verified by a new integration case that races two wakes and
  asserts exactly one spawn.
- **Status shows the bank, not just the port** (`index.js`, `lib/format.js`):
  a green `/health` hid a bank with 443 failed operations, 34 pending
  consolidations and 5/5 stale pages. `status` now reads `/stats` next to the
  probe and prints `health   nodes … · ops failed … · consolidation pending …`.
- **Honest tuning hints** (`lib/format.js`): the `drift` line promised that
  `/hindsight tune` applies the preset, but `tune` is fill-missing-only unless
  `--overwrite` is passed, so a key that already had a value produced a drift
  line the suggested command could never clear.
- **Auto-tune converges on its own defaults** (`lib/config-file.js`): a key the
  plugin introduced (absent before it wrote one) and that nobody edited since is
  still the plugin's default, so a changed preset now refreshes it without
  `--overwrite`. Values a user or another harness set keep the old behaviour.
  On this machine that clears the permanent `autoInject pages ≠ recall` drift:
  the shared config had held `pages` from an older preset while the bundle asked
  for `recall`, and the file layer wins, so every turn injected a 6.7 k-token
  page snapshot that the budget cut to 2.4 k. `--dry-run` now reads the same
  recorded state, so it no longer reports "no change" for an edit the real run
  would make.
- **Self-test isolation** (`eval/selftest.mjs`): the self-test runs the real
  injection path, and it appended its `eval-*` sessions to the user's production
  journal under `$DSH_HOME/storages/dsh-hindsight-tuner`. It now points
  `DSH_HOME` at its temporary root; verified by comparing journal size across a
  run (0 bytes written).

- **Multi-page payload and stricter evidence anchors** (`lib/memory-lane.js`,
  `lib/view.js`): `composePageSections` now appends every hydrated page under a
  generous payload guard instead of stopping at the first page that exceeds
  `recallMaxTokens * 4`, so one oversized page can no longer starve the page
  that answers the turn. On a bank with uneven pages this raised on-topic blocks
  for a component-map query from 1 to 7 while covering 4 pages instead of 1.
  `evidenceHints` now requires an explicit `page:`/`pageId:`/`page #N`
  delimiter, so prose such as "this page is about…" is no longer treated as a
  source anchor or granted the evidence bonus.
- **Read-only 记忆系统 dashboard** (`lib/ui-client.js`, `lib/dashboard.js`): the
  plugin now contributes a 记忆系统 conversation tab, a 记忆系统 left-sidebar
  overview, and a matching right-sidebar panel to DSH Web/desktop. It shows
  daemon health, bank inventory, pending/failed operations, 24h injection budget
  usage, page freshness, and the last failure; it refreshes on a 15-second
  interval through the authenticated same-origin `/api/hindsight-tuner/snapshot`
  route (the host serves a short-lived cached snapshot), so the local daemon does
  not need CORS.
- **Cross-project global preference bank**: `globalBankId` + `globalBankRecall`
  in the shared Hindsight config merge a small, budgeted preference block from a
  dedicated bank into each turn, while project turns continue to retain into
  their own bank. Explicit writes use `hindsight_retain` with
  `scope: "global"` or `/hindsight retain --global`. The dashboard exposes a
  全局偏好库 section in the 记忆库 card when configured.
- **Client module split**: the Node-side REST client moved to
  `lib/http-client.js` / the `./http-client` export. The `./client` export is now
  the browser bundle required by `dsh.client`; internal imports and tests were
  updated.
- **Budget refill instead of justified emptiness**: when the largest
  query-matching recall section did not fit and only a small section was kept,
  `selectSectionsByQuery` returned that small section and the governor spent
  ~23% of a 2400-token ceiling, replacing the actual project recall with a
  pointer. The selection now falls back to the reorder + structure-aware trim
  path whenever the kept sections use less than 85% of the ceiling and a
  matching section was dropped, so the budget is filled before a marker names
  what did not fit. The cut marker no longer reports the per-message allotment
  as if it were the delivered token count.
- **Test/evaluation isolation**: `eval/selftest.mjs` (and `eval/ab.mjs`'s agent
  children) no longer inherit the user's `~/.dsh`; they get a temporary
  `DSH_HOME`, so a test/eval run stops writing `activated`/`builtin_*` rows into
  the real tuner journal. `scripts/verify-live.mjs` and the `/hindsight` status
  summary now filter the tuner journal by the resolved bank, so the 24h
  governed/capped/页面 figures are no longer fed by `eval-*` banks.
- **Page freshness**: the flat `page_trigger_type` / `page_trigger_cron` keys
  sent to Hindsight were not part of its 1.x config schema, so seeded pages had
  no refresh schedule and stayed `stale` forever. The built-in lane now maps
  `pageTriggerType` / `pageTriggerCron` onto `page_default_trigger` and a page's
  `trigger`, passes the default when creating a page, and PATCHes the four
  managed pages on bootstrap. The shipped row enables a daily 03:00 UTC cron.
- **Retain contract**: `retain_strategies` is now sent in the shape Hindsight
  validates (`name → config overrides`), and the unsupported top-level `tags`
  field was removed from `POST /memories` (call tags are already merged into each
  item). This clears the `Unknown retain strategy` / `Unknown parameters` log
  warnings and makes the git/conversation/document missions actually apply.
- **Global preference recall**: near-duplicate preferences are collapsed before
  injection instead of using half of the block on the same fact stored as both
  a `world` and an `observation`.
- **`/hindsight retain --global`**: the flag is now passed to the action (it was
  parsed and dropped, so `--global` silently wrote into the project bank), is
  rejected on other actions, and is covered by the integration test.
- **Status/dashboard accuracy**: `applied` reports keys whose value has diverged
  from what the plugin wrote, `memory` no longer claims a constant "100% fresh"
  in the built-in lane, `bundles` labels non-memory bundles, the pages line only
  says "two separate ceilings" when both are configured, and `saved` is split
  into "trimmed (not delivered)" and "saved by repeat/delta". The dashboard uses
  effective config values, recursively counts pages/folders, reports true
  session/document totals, and serves a short-TTL cached snapshot to the three
  panels instead of firing the full request fan-out per panel.
- **Docs**: corrected the 120s/300s reflection-deadline contradiction, clarified
  `budgetTiers` defaults vs the shipped row, documented `prewarmDaemon`, the page
  trigger keys, the local-only/LLM boundary, and the detached daemon lifetime.

## 0.20.0

- **A3-C screening preflight** (`eval/cluster-preflight.mjs`): an offline
  single-linkage cut drafts unowned cluster pages and scores them against
  screening search slots and per-attempt token ratio. Confirmation prompts do
  not tune the cut. The injection path and the default tuner settings are
  unchanged. P1's primary comparison remains A3 vs A1.
- **Self-contained single-plugin Hindsight engine (`memoryLane: auto`)**:
  - New `lib/client.js` (zero-dependency Hindsight v1 REST client aligned with
    upstream wire contracts: `/pages/tree`, `/pages/search` with unrouted-404
    `/knowledge-base` & lexical fallback, `/pages/:id` with LRU body caching,
    singleflight `GET` deduplication, live `401` `tokenProvider` replay,
    transient `502`/`503`/`504`/socket retry, `/memories/recall`, `/reflect`,
    `/memories` with per-item `strategy`/`tags`/`observation_scopes`, `/stats`,
    `/operations` queue inspection + `/consolidate` trigger (`/hindsight ops`,
    `/hindsight consolidate`), `/documents` inspection + `/documents/:id` & `/pages/:id`
    pruning (`/hindsight docs`, `/hindsight forget`), validated `/hindsight config`
    key inspection/mutation (locked `updateConfigKey`, secret masking, `state.json`
    untouched) + locked `writeBankSyncState`, line-pinned WikiTrace `file:line`/`#L`
    anchors + zero-sort Budgeted View shrink + pre-compiled matchers, calibrated
    `cluster-preflight` `--token-mode`, idempotent cold-bank coding
    manifest + core page taxonomy bootstrap, pure-FS `.git` HEAD + incremental
    `sinceSha` Git commit sync backed by per-bank `sync-state.json`, pure-FS
    Git engine (`lib/git-fs.js`: loose objects, packfile v2 + delta chains,
    annotated tag peeling, commit log walk, `.git/index` file list without
    spawning `git`), portable secret-redacted `bank-snapshot@1` export/import,
    zero-LLM full-module static repository surveyor (`buildCodebaseSurvey` /
    `surveyCodebase`), `hindsight-embed`/`uvx` detached start/stop lifecycle
    across runtime turns and `/hindsight daemon` + automatic daemon wake
    across native `hindsight_*` tools and session retain, single-pass
    calibrated BPE trimming (`findCutOffsetForCalibrated` /
    `findBoundaryIndexForCalibrated`), expanded PEM/URL/Basic/API-key secret
    redaction, `/hindsight read`, zero-CLI multi-provider A/B runner +
    `--agent-preset` (`openai`/`deepseek`/`anthropic`/`ollama` via
    `eval/agents/openai-compatible.mjs` + P2 `HINDSIGHT_TUNER_VIEW_POLICY`
    wiring), standalone-aware `scripts/verify-live.mjs`, `/pages` initiative
    capture, and Git commit seeding) and `lib/memory-lane.js`.
  - Works completely standalone without `@vectorize-io/hindsight-coding-agents`:
    automatically pulls `pages`, `recall`, or `reflect` context into
    `agent/pre-step` (honouring `signal.aborted`, `toolGuideExtra`,
    `HINDSIGHT_DISABLE_HOOKS`, `manageBankConfig`, optional `gitIngest`, and
    zero-LLM `codebaseSurvey`), incrementally retains completed non-subagent DSH
    session turns on `agent/turn-stopping` and `agent/disposed` (supporting
    nested `assistant/message`, `tool/call` actions, `inheritedEventCount`,
    `maxParallelRetains`, watermark deduplication, and credential redaction via
    `redactSecrets`), registers all 11 native Hindsight tools
    (`hindsight_search_pages`, `hindsight_list_pages`, `hindsight_read_page`
    [with `page_id` & `id`], `hindsight_recall`, `hindsight_reflect`,
    `hindsight_sync_status`, `hindsight_diagnose`, `hindsight_retain`,
    `hindsight_ingest_document`, `hindsight_capture_initiative`, and
    `hindsight_survey_codebase`), and adds `/hindsight init [--limit N]`,
    `/hindsight sync [--limit N] [--json]`,
    `/hindsight survey [--dry-run] [--json]`, `/hindsight export <file>`,
    `/hindsight import <file>`, `/hindsight daemon [status|start|stop]`,
    `/hindsight stats`, `/hindsight pages`, `/hindsight recall`,
    `/hindsight reflect`, `/hindsight retain`, and `/hindsight seed [--limit N]`.
  - Ships `tokenBudgetMode: calibrated` (with direct `fastCount` fast-path)
    in `cordis.patch.yml` so new profiles get zero-dependency BPE-grade token
    accounting without `js-tiktoken`, and adds `--from-config`,
    `HINDSIGHT_EVAL_AGENT_COMMAND`, native in-process `HINDSIGHT_EVAL_HINT` /
    `R1` / `R2` injection, and multi-provider usage parsing
    (DeepSeek/OpenAI/Codex/camelCase alongside Anthropic) to `eval/ab.mjs` so
    evaluations no longer require `claude` CLI or `claude-hint.mjs`.
  - Automatically detects installed/enabled `@vectorize-io/hindsight-coding-agents`
    and yields injection, retention & tool registration without double-injecting
    when both are active; adds validated settings `memoryLane`, `builtinTools`,
    `allowMemoryRetain`, and `autoSeed`.
- **v0.20 governance & evaluation upgrades**:
  - Built-in zero-dependency `tokenBudgetMode: calibrated` structural BPE
    tokenizer (`estimateCalibratedTokens`) with strict prefix monotonicity so
    accurate subword/number/CJK budgeting requires zero npm packages.
  - Evidence anchors (`EVIDENCE_BONUS = 0.15`, `Sources:` footer, unanchored
    failure-lesson verification warnings), monotonic `[snapshot #N]` headers,
    forged `[snapshot #` escaping even when `verifyReminder: false`, and cap-safe
    snapshot numbering on compaction re-entry.
  - Fresh timestamped evaluation banks (`--fresh-bank`), capability probing
    (`--probe-capabilities`), MIDR degradation gates (`--midr-threshold`),
    training/held-out + agent-family (`dsh` included) generalization checks,
    per-arm `HINDSIGHT_TUNER_*` policy environment overrides (`viewPolicy`,
    `budgetPolicy`, `maxInjectTokens`, `tokenBudgetMode`, `repeatPolicy`,
    `verifyReminder`, `memoryLane`), and built-in Gate P0 `R0`/`R1`/`R2`
    (`raw-error` & `structured-pitfall`) retry feedback in `eval/ab.mjs` +
    `eval/agents/claude-hint.mjs` (`HINDSIGHT_EVAL_AGENT_BIN`).
- **Modularization & hot-path optimization**:
  - Split `index.js` into focused modules (`lib/envelope.js`, `lib/governor.js`,
    `lib/format.js`, `lib/client.js`, `lib/memory-lane.js`).
  - Zero-allocation single-pass `estimateTokens`, `openFenceAt`,
    `boundaryOffsets`, `collectDroppedHeadings`, `selectSectionsByQuery`, and
    `substantiveLines` scans across `lib/tokens.js` and `lib/view.js`, plus
    cached per-session substantive line sets and single-pass survivor
    measurement in `lib/governor.js`.
  - Single-syscall content-memoized `readConfigFile()` and `readState()` in
    `lib/config-file.js`, single-tokenize `createMatcher`/`budgetedView` and
    zero-split `blockHeading` in `lib/view.js`, revision/stat-memoized
    `summarizeTunerJournal()` in `lib/log.js`, short-TTL `canonicalPath` /
    profile directory memoization in `lib/diagnostics.js`, and bilingual DSH
    Plugin Manager detail pages (`docs/DETAIL.md`, `docs/DETAIL.zh.md`).
  - Fixed bare-heading orphan selection in `selectSectionsByQuery` and added
    multi-level ancestor heading mounting in `budgetedView`.
  - Pure-FS `.git` & linked-worktree resolution with unified `gitInfoCache` in
    `lib/diagnostics.js`, single-pass $O(N)$ `lastInjectionState` shadow scanning
    in `lib/governor.js`, built-in journal accounting in `lib/log.js` and
    `scripts/verify-live.mjs`, and 100% zero-dependency `test/integration.mjs`
    and CI workflow.

## 0.18.0

- New opt-in `budgetPolicy: scenario` (defaults stay `off`/`adaptive`). It keeps
  the `budgetTiers` table but chooses a scenario before the ceiling: memory
  re-injected after a compaction and the first recall of a session take `deep`;
  tool-continuation steps, repeats of what is already in context and turns after
  a cut take `light`; a prompt that reads like debug/edit/review work takes
  `normal`, questions take `light`, and anything else uses `default`. Precedence
  is compaction recovery > first turn > continuation > repeat > after-cut > task
  kind > default, so a repeat can never outrank a lost-memory recovery.
- `scenarioTiers` overrides any scenario's tier per workspace, and an invalid
  policy or override is reported as a settings issue (with the raw value) instead
  of being silently normalized. `status` shows the scenario table, the last
  choice with its reason and budget, and per-scenario counts; `status --json`,
  the journal's `tier_selected` record and `/hindsight suggest` carry the same
  data. The policy stays evidence-gated until the P2 selection comparison.
- New `lib/scenario.js` (pure, no host imports) and `test/scenario.mjs` cover the
  table, English/CJK prompt classification, every precedence step, overrides and
  invalid-input handling; `test/smoke.mjs` gains an end-to-end scenario section
  (first turn, debug prompt, continuation step, repeat, compaction recovery,
  override, invalid policy). Adds `node test/scenario.mjs` to `npm test` and CI.

## 0.17.0

- Budgeted View (`viewPolicy: budgeted`, default `truncate`): an over-budget
  recall is no longer cut to its prefix. The payload is split into
  paragraph/fence-aware fact blocks, each block is scored against the current
  turn's own non-memory text (file paths and backticked identifiers weighted
  above prose, CJK runs supported), and the highest-value blocks are kept until
  the allotment is spent. Kept blocks retain their headings and carry short
  evidence pointers (commit SHA, page id, file path) when present; the payload
  ends with a `budgeted view kept N of M blocks` footer and is re-measured so the
  rendered result can never exceed the cap. With no lexical signal it falls back
  to the prefix; a single-block or tiny-budget payload falls back to
  `trimToBudget`. `viewContextMessages` (default 8) bounds the task context.
- Budgeted-view accounting is visible rather than implied: `status` reports
  `viewPolicy`, `viewTurns`, `viewKept` and `viewOmitted`, sessions carry their
  own counters, and the journal records `inject_view` with block counts, kept
  tokens and evidence pointers. A misspelled `viewPolicy` is reported as a
  settings issue instead of being silently normalized.
- New unit suite `test/view.mjs` covers segmentation (including blank lines
  inside fences), term weighting, ranking, provenance hints, budget safety,
  determinism, fallbacks and the repetition helpers; it runs in `npm test` and
  CI. `docs/ARCHITECTURE.md` records the governance boundary, the P0–P3 evidence
  gates, the metrics and the version roadmap.

## 0.16.0

- The A/B harness is now experiment-grade instead of a per-arm aggregate:
  every run is isolated in a git worktree pinned to a recorded base SHA, every
  task gets up to `maxAttempts` attempts and every attempt is a row, the
  Hindsight bank (Pages tree + stats) is fingerprinted and can be frozen with
  `--fingerprint-out`/`--verify-fingerprint`, and arm comparisons are paired at
  the task level with a preregistered primary, a task-cluster bootstrap and
  reported confidence intervals (new `eval/worktree.mjs`, `eval/bank.mjs`,
  `eval/stats.mjs`).
- Failed, errored and timed-out runs are never dropped: the completeness check
  reports missing rows/attempts as an inclusion warning, and cache-adjusted
  prices (`--prices`) turn raw usage into a real cost per solved node.
  `eval/arms.example.json` documents the P0 (`R0`/`R1`/`R2`), P1 (`A0`/`A1`/`A2`/
  `A3`), P2 (`A3-T`/`A3-V`) and P3 (`A4`/`A5`) arms with their gates;
  `eval/README.md` specifies the task/arm schema, the asserts a qualifying run
  must satisfy and the metric definitions. The offline self-test now exercises
  50 checks and stays required in `npm test` and CI.

## 0.15.0

- Repeat safety: repetition is measured against the text the model actually
  received last turn, not the raw recall. A mostly-repeated recall that adds
  facts is now narrowed to those new blocks (a labelled `new-facts delta`)
  instead of being dropped whole, so the old overlap rule can no longer discard
  new memory. Recalls whose message ids were seen in an earlier turn are history
  and are never removed as duplicates.
- Safe re-injection after compaction: the integration's unchanged-recall check
  scans the raw session log, which still contains events a compaction shadowed,
  so it can believe memory is in context when it is not. The tuner reads the log
  itself (`compaction/summary`'s `shadowedSeqs` and `surfaceOp: replace` ranges);
  when the last delivery was removed it disables repetition and re-appends the
  text the model used to have, labelled as a re-injection and counted in the same
  budget. `status` reports `re-entered` and `deltas` separately from `skipped`.
- Budget and status accounting distinguish what Hindsight wanted from what
  actually reached the model: a capped, skipped or delta turn never looks like
  an uncapped one, and `session.lastInjected`/`lastInjectedText` track the
  delivered text.
- New regression tests cover the superset recall (new facts survive), history
  retention when a duplicate arrives, the delta path, and both sides of the
  compaction re-injection decision.

## 0.14.0

- Pages and Recall are reported as the two separate budgets they are: `status`
  adds the observed journal traffic (`journal N injections, max M pages`) and
  says `the limit binds` when the configured `pageSearchLimit` is what capped
  the injections. `suggest` derives a `pageSearchLimit` from the observed
  maximum instead of proposing a round number, and leaves the value alone when
  the journal has no `inject_pages` evidence.
- External A/B harness (`eval/`): `eval/harness.mjs` runs a task set once per
  arm, keeps every run row and reports Task Success Rate, tokens per success
  and p50/p95 wall time; `eval/ab.mjs` drives a real agent command with a
  verifiable check as ground truth, and `--dry-run` exercises the pipeline with
  a fake runner so CI needs no credentials. `eval/selftest.mjs` is part of
  `npm test`.
- Post-restart verification (`scripts/verify-live.mjs`): resolves the effective
  server and bank for the current directory, calls `/health` and the bank's page
  tree, and reads the integration journal to distinguish a stale process
  (recent failures against another origin) from a healthy one. An unseeded bank
  is a NOTE, not a failure. `npm run verify` runs it.

## 0.13.0

- Budget accounting is per session as well as per process: the session block in
  `status --json` (and the `recall` line) now carries how many turns this
  session had capped, how many messages were dropped and how many recalls were
  skipped, plus the tokens trimming removed for it. A second concurrent session
  no longer makes the current one look capped when it is not.
- Activity keeps per-bank evidence: when the journal's failures addressed more
  than one bank in the window, the activity line names the top banks with counts.
  That surfaces a routing change or another harness sharing the install instead
  of hiding it behind a single `lastBank`.

## 0.12.0

- Operational memory metrics: `status` gains a `memory` line and `status --json`
  a `memory` block with the last 24 hours of `inject_ok` vs `inject_unchanged`
  (freshness percentage), consolidated pages and server errors. These are
  observable proxies — the plugin can see whether memory is being delivered and
  whether it changes, but not whether it helped the task.
- README gains "Measuring memory", which states that boundary explicitly and
  lists what an external A/B harness must score (task success rate, stale-memory
  errors, tokens per successful task, p95 recall latency); the JSON status is
  the interface for such a harness.

## 0.11.0

- Trust governance (`verifyReminder`, on in the shipped row): a recall is
  evidence, not authority. When enabled, the injected recall opens with one
  short line asking the model to verify remembered claims against the current
  code and tests before acting. The reminder is part of the measured payload, so
  it is paid for out of the same per-turn ceiling rather than added on top; a
  `trust` line in `/hindsight` reports whether it is active, and
  `budget.verifyReminder` carries the same as data in `status --json`.
- The activity cache key now includes a hash of the journal tail as well as
  size and nanosecond mtime. A test or another writer replacing the journal
  within one clock tick used to reuse a stale parse (caught by the stale-process
  test under a fast Windows run); the cache now follows content changes.

## 0.10.0

- The plugin's own journal is buffered: a turn can emit several events, and one
  append per event put the journal on the model's critical path. Entries are
  written in a single append after 250 ms, or immediately when 500 are pending,
  and the buffer is flushed on dispose and on a normal process exit.
  `flushJournal()` / `journalPending()` are exported for tests.
- Savings are accounted rather than implied: `budget.trimmedTokens` records what
  the ceiling removed across the process, alongside the duplicate-skip savings,
  and the budget line ends with `saved ~N tok` when either is non-zero.
- `suggest` also proposes an ordered adaptive tier table derived from the same
  p50/p95 distribution (light near p50, normal between, deep at the cap), so the
  read-only recommendation covers the 0.8 policy as well as the hard cap.

## 0.9.0

- Duplicate governance (`repeatPolicy: skip`, `repeatThreshold`, default 0.9):
  when the recall for a turn largely repeats the text injected on the previous
  turn, the duplicate message is removed instead of re-sent. The previous
  message is still in the conversation, so no context is lost — only the
  duplicate tokens are. The check is line-overlap based (the same signal the
  adaptive tiers use), and `status` reports the threshold, how many turns were
  skipped, the tokens saved and the last repeat ratio. `repeatPolicy: inject`
  keeps the upstream behaviour.
- A skipped turn is accounted honestly: the recall line shows `last ~N → ~0 tok`
  and the budget line says what was saved, so the skip is visible rather than
  looking like a recall that silently vanished.

## 0.8.0

- Adaptive budget tiers (`budgetPolicy: adaptive`, `budgetTiers`): a turn's
  ceiling is picked from light/normal/deep instead of always spending the cap.
  The pick has a stated reason — first recall of the session (`deep`, nothing is
  in context yet), a recall that mostly repeats the last one or follows a cut
  (`light`, the model already has it), otherwise the smallest tier the recall
  fits. Every tier is a ceiling: the configured `maxInjectTokens` still bounds
  them, and `status` shows the table, the last choice and its reason, and how
  often each tier was used. `budgetPolicy: off` keeps the old one-ceiling mode.
- `overlapRatio` (lib/tokens.js) compares line sets of the previous and current
  recall so the duplicate test is about content, not length.
- `validateSettings` rejects an unordered tier table (`light <= normal <= deep`,
  integers 0..64000) and an unknown policy before they reach the shared config.

## 0.7.0

- `status --json` (tool: `json: true`) returns the same diagnosis as data: the
  resolved server without the token itself, the effective config layers, the
  preset diff, per-session budget accounting, probe result, activity and the
  hint. Scripts no longer have to parse prose, and the written report and the
  machine-readable one cannot drift apart.
- Journal entries are filtered by `harness`, so Claude Code (or any other
  harness writing to the same journal) can no longer make DSH look broken or
  healthy. Entries without a harness field are treated as DSH's.
- Failures against an origin other than the configured server are counted
  separately (`activity.foreignFailures` and a line in the activity summary)
  instead of being mixed into auth-failure totals. That is what a pre-restart
  Cloud 401 looks like after the config points at the daemon.
- Stale-process evidence now expires after 15 minutes instead of an hour, and
  the `process` line says how old the evidence is. After a restart the process
  either succeeds or fails against the configured server; old failures should
  stop crying wolf.
- Bundle list resolves installed versions from `node_modules` and falls back to
  the declared range only when the package is not installed, so the line says
  what is actually loaded rather than what the manifest requests.
## 0.6.0

- Stale-process detection: the journal records the endpoint of its newest
  failure, so `status` can compare it with the effective `apiUrl`. When they
  differ and the failure is less than an hour old, the running DSH process
  predates the config change and memory keeps failing until a restart — reported
  on a dedicated `process` line and as the leading hint (above the generic
  auth/404 advice it used to be buried under). This is the state the live
  profile was in: config pointed at the daemon, the process still called Cloud
  and logged 401s.

## 0.5.0

- Structure-aware trimming: a recall is cut at the last paragraph boundary or
  after a closed markdown code fence that fits the budget, so the injected text
  never ends inside an open fence (which would render the rest of the prompt as
  code). The character/line cut stays as the fallback for a single oversized
  paragraph. No hidden floor: an unfittable marker still drops the message.
- Water-filling allocation: a short recall that fits an equal share of the turn
  budget is kept whole, and only the larger messages absorb the remainder.
  Proportional cutting damaged the short, high-signal recalls for no budget gain.
- Upstream compatibility line: `status` names the installed
  `@vectorize-io/hindsight-coding-agents` version and flags a version outside the
  tested `0.8.x` line, since the pre-step hook contract is private to that
  package. CI still runs the real hook integration test against `0.8.7`.

## 0.4.0

- Real integration test (`test/integration.mjs`): imports the shipped
  `@vectorize-io/hindsight-coding-agents` `dist/dsh.js`, registers its actual
  `agent/pre-step` hook *after* the tuner, fires `agent/session-start`, and
  asserts the final model payload is within the cap. CI installs the package so
  the test runs for real on Linux, Windows and macOS.
- Authorization is no longer self-service: the `confirm: true` parameter is gone.
  The tool is read-only (`status`, `probe`, `suggest`, `dryRun`) unless the row
  sets `allowAgentWrites: true`; `/hindsight tune|revert` is the user's write
  path. A boolean the model can fill in was never a permission boundary.
- Revert persists: it writes `autoTune: false` to the plugin state, so the next
  process does not refill the keys. New `/hindsight enable` / `disable` manage
  that opt-out explicitly.
- Token calibration: `tokenBudgetMode: fast|accurate`. Accurate uses
  `js-tiktoken` when installed, falls back to the estimate ×1.1 with an explicit
  "no tokenizer" notice, and `status` reports the measured fast/accurate p50/p95
  ratio instead of claiming accuracy.
- Strict validation (`lib/validate.js`): an invalid bundle setting is reported
  and dropped from the preset instead of being written; an invalid value already
  in the effective config is surfaced as `invalid ... the integration falls back`.
  A cap below the marker size drops the message rather than forcing 32 tokens;
  `0` still means off.
- New read-only `/hindsight suggest`: derives a cap from the journal's p95
  injection size (1.25×, clamped 512..8000) and keeps Pages and Recall reported
  as separate budgets.
- Concurrency: the write compares the `mtime`/size it read under the lock right
  before the rename, so a concurrent editor causes a clear `ECONCURRENT` error
  (with one retry) instead of a lost update.
- Added MIT `LICENSE`, `engines.node >= 22`, `npm test`, and a macOS CI job.

## 0.3.2

- Diagnosis: effective config now also applies the integration's per-directory
  layers — a matching `paths.<directory>` section and the `banks.<id>` section,
  including a `banks.<id>.bank` rename. `layers` names every override.
- `optInOnly` is evaluated for the session directory (a `mapPathToBank` hit
  counts as opted in), so a lane that will never inject is reported as disabled
  instead of healthy.
- Recall accounting shows what Hindsight wanted and what reached the model
  (`last ~22611 → ~593 tok`) instead of a raw size that reads like a leak.

## 0.3.1

- Correctness: the budget now actually applies. The tuner registers as the
  outermost `agent/pre-step` waterfall listener (`prepend: true`, re-registered
  on the first session start) so it sees Hindsight's message and the final
  payload, instead of running inside the integration's own `next()`.
- Correctness: one hard ceiling per turn. The sum of all `plugin:hindsight`
  messages is capped by proportionally allocating `maxInjectTokens`, every
  message is trimmed with a marker, and a message that cannot fit the marker is
  dropped. The hidden 32-token floor is gone.
- Repeat recalls are no longer dropped: because trimming defeats the
  integration's dedupe, the old shortcut alternated between capped and absent
  memory. Every turn is now trimmed to the same ceiling.
- Safety: config writes take a lock, re-read the file under it, write a `0600`
  temp that keeps a stricter original mode, and journal the change before
  touching the file. A crash between journal and config is recovered on the
  next change or revert.
- Diagnosis: `effective` shows the config the integration actually reads
  (environment < file < `harnesses.dsh`), and `pages`/`recall` are reported as
  two separate ceilings.
- `stack` now only flags plugins that inject in the *same* turn; per-session
  recall counts are tracked separately instead of one instance-wide total.
- Journal path honours `HINDSIGHT_DIAG_FILE`.
- Tool-initiated writes need `confirm: true` (or `allowAgentWrites: true`);
  the `/hindsight` command does not.

## 0.3.0

- Audit coexistence: `bundles` lists the memory-related bundles the profile
  declares with version and enabled state, and `sources` counts injected
  messages per plugin source kind.
- Flag a stacked setup with `stack` when more than one plugin injects per turn,
  so two memory lanes are visible instead of silently doubling the context.
- Document exactly which lanes this bundle does and does not coordinate
  (Hindsight direct, Mnemon's Hindsight provider, billion-context compression).

## 0.2.1

- Cache the journal parse, the git probe and the integration lookup, so repeated
  `/hindsight` calls no longer reread the diagnostic log or spawn git each time.
- Retry a locked config rename on Windows and report a locked or read-only file
  with a message that names the cause instead of a raw errno.
- Keep non-text content blocks when trimming a recall.
- Show `drift` when the file's tuning differs from the requested preset, so a
  hand-edited value is visible without comparing numbers.
- Property-test the token cap across mixed CJK/latin input.

## 0.2.0

- Rename the package to `@jameryw/dsh-hindsight-tuner`.
- Show per-turn recall cost in `/hindsight`: how many recalls were seen this
  session, with the last, maximum and average token size — visible even when
  a turn stays under the cap.
- Order diagnosis hints by what the probe found, so a 429 or a 5xx is no longer
  masked by the generic "no token" advice.
- Run tests in an OS temporary directory instead of a workspace-relative
  scratch path, and cover rate-limit, server-error, cap-off and
  missing-integration paths.

## 0.1.0

- First release: lean profile for `~/.hindsight/coding-agent.json`, per-turn
  injection cap with duplicate suppression, `/hindsight` command and
  `hindsight_tuner` tool.
