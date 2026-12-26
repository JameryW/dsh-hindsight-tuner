# Architecture and upgrade roadmap

This document records the design decisions behind `@jameryw/dsh-hindsight-tuner`
and the evidence gates that decide what gets built next. It is deliberately
short: the README explains *how to use* the plugin, this file explains *why it is
shaped this way* and what would have to be true to change that.

## 1. Scope: memory governance + optional standalone lane, not a custom database

The tuner does not build or host its own memory database — Hindsight server
remains the backend (Git cold start, Pages, Recall, consolidation and history
stay there). Instead, `@jameryw/dsh-hindsight-tuner` owns the complete DSH-side
lane and governance control plane in modular `lib/` units:

- **standalone memory lane** (`lib/http-client.js`, `lib/memory-lane.js`): direct
  Hindsight v1 REST client for `pages`/`recall`/`reflect` injection, native
  `hindsight_*` tools, and `/hindsight seed` when no external integration bundle
  is enabled (`memoryLane: auto`);
- **whether** an injected recall is worth its tokens (repeat safety, staleness),
- **which part** of it survives the budget (truncation or Budgeted View),
- **how much** the turn may spend (hard cap, adaptive tiers, token accounting),
- **what happened** (`lib/log.js`, `lib/format.js`, `lib/diagnostics.js`) so an
  experiment or live session can be audited.

Rewriting the Hindsight server/store itself, or building a new distributed
memory runtime, remains explicitly out of scope until the gates in §4 prove a gap.

```
Agent / orchestrator (planner, workers, retries, DAG)
        │  claims messages, asks for memory / tools
        ▼
dsh-hindsight-tuner — standalone lane + governance
   lib/http-client · lib/memory-lane · lib/governor · lib/envelope · lib/view
   lib/dashboard · lib/ui-client (read-only Web dashboard)
        │  pages / recall / reflect / retain (direct HTTP or wrapping external hook)
        ▼
Hindsight Server — backend
   Git cold start · Pages · Recall · consolidation · history
```

The governing principle: **the Hindsight server owns storage and retrieval; the
single DSH bundle owns transport, tool exposure, what is worth injecting, how
much, and whether a memory may become a shared fact.**

## 2. Why this boundary

A stored memory is cheap to add and expensive to trust. The main failure modes
observed in early use were not retrieval quality but governance quality:

1. A recall cut to the budget was compared against the *raw* recall on the next
   turn, so the integration thought it was unchanged and the trimmed prefix was
   never expanded.
2. Repeat detection used an overlap ratio with a `min()` denominator, so a recall
   that contained everything from the previous turn *plus* new facts scored 1.0
   and was dropped — the new facts were lost.
3. A repeat was judged against the log, not the model surface. After a DSH
   compaction shadowed the earlier injection, the integration believed memory was
   still present and stopped injecting: memory silently disappeared.
4. Truncation kept the prefix, which is arbitrary. The paragraph that matched the
   task could be the one cut away.

Each fix is small and testable *because* storage lives elsewhere. Adding AST
retrieval, a fact-promotion gate or a shared memory service before those
governance bugs were fixed would have measured noise.

## 3. What the plugin owns today

| Concern | Mechanism | Status |
| --- | --- | --- |
| Standalone Hindsight lane | zero-dependency REST client (`lib/http-client.js` + `lib/git-fs.js`, with Hindsight v1 wire parity, `/knowledge-base` unrouted-404 fallback, live 401 token refresh, page-body LRU cache, singleflight GET dedupe, transient gateway retry, bank stats/import sync, `/documents` listing + document/page pruning, `/consolidate` + `/operations` inspection, portable `bank-snapshot@1` export/import, idempotent cold-bank manifest + core page bootstrap, pure-FS `.git` object/packfile-v2/index incremental `sinceSha` sync via locked `sync-state.json`, zero-LLM static `codebaseSurvey`, & `hindsight-embed`/`uvx` daemon start/stop) + `lib/memory-lane.js` (`pages`/`recall`/`reflect` injection, automatic DSH `turn-stopping` session turn retention with expanded PEM/URL/API-key redaction, automatic daemon wake across hooks & tools, 11 native `hindsight_*` tools including `hindsight_sync_status`, `hindsight_diagnose` & `hindsight_survey_codebase`, `/hindsight config|init|sync|survey|docs|forget|consolidate|ops|export|import|daemon|stats|pages|read|recall|reflect|retain|seed`) when external bundle is absent/disabled (`memoryLane: auto`) | shipped |
| Hard per-turn cap | outermost `agent/pre-step` (`lib/governor.js`), re-registered on `agents` mount and `agent/created` / `agent/session-start` | shipped |
| Budget across messages | weighted water-filling (`allocateBudget`): equal share by default, query-relevance weights keep task evidence before unrelated text; no hidden floor | shipped |
| Over-budget payload | parent-preserving query-aware section selection rendered in original document order (prefix-cache safe, memoized section counts), then structure-aware single-pass trim that names the dropped sections and recovery tools; zero-allocation fenced-code `fast` estimator and built-in zero-dependency single-pass `calibrated` BPE estimator | shipped |
| Over-budget selection | Budgeted View (`lib/view.js`): block ranking with multi-level ancestor heading mounting, evidence anchors (`+0.15`), provenance `Sources:` footer, measured result | shipped, opt-in |
| Repeat safety | compare against delivered text; identical turns skipped; new blocks sent as a `new-facts delta`; history never removed; a cut or omitted Budgeted View does not count as a full repeat; a 20-minute pause resets stale cut state | shipped |
| Compaction safety | single $O(N)$ backwards scan of session events (`lastInjectionState`); re-inject delivered text with fresh monotonic snapshot header computed inside the cap | shipped |
| Adaptive spend | per-turn tier from recent activity and the prompt signal (a failing step outranks a continuation or the one-turn cooldown), with reasons in status | shipped |
| Diagnosis | pure-FS `.git`/worktree resolution, endpoint/token/bank/routing/effective config/probe/journal (`diag.jsonl` + built-in `tuner.jsonl`) | shipped |
| Evaluation | A/B harness: isolated worktrees, pure-FS Git commit cutoff checks (`lib/git-fs.js`), bank fingerprint verified before, between arms and after (session retain off), pinned plugin version and tuner-config hash, task-level statistics, paired memory benefit/tax, MIDR + generalization gates, native `HINDSIGHT_EVAL_HINT`, `--agent-preset` (`claude`/`openai`/`deepseek`/`anthropic`/`ollama`), and built-in zero-CLI multi-provider agent (`eval/agents/openai-compatible.mjs`) | shipped |

Configuration stays opt-in at the plugin boundary for anything that changes
model-visible text in a new way: the schema defaults are `budgetPolicy: off`,
`repeatPolicy: inject`, `viewPolicy: truncate` and `verifyReminder: false`, so a
bare `apply()` reproduces the 0.x behaviour. The shipped bundle row is where the
measured policy is switched on (`budgetPolicy: adaptive`, `repeatPolicy: skip`,
`verifyReminder: true`), because skipping a duplicate removes text and the
reminder labels existing text rather than adding a new model-visible claim; a row
is a deliberate deployment choice, not a hidden plugin default. Budgeted View
(`viewPolicy: budgeted`) and the scenario policy stay opt-in until their A/B gates
are answered. The later additions keep the same rule: query-aware section ordering
only reorders the recall's own characters, and the verify reminder wraps the text
as untrusted data without adding a claim, so both are on in the shipped row; the
recoverable truncation pointer only changes the cut marker.

## 4. Evidence gates

No new capability is built until the previous gate is answered with a real task
A/B run. All arms below are defined by the same frozen bank snapshot and the same
task set; the primary comparison is preregistered before the run.

### P0 — is retry structure enough?

Arms: `R0` no hint, `R1` raw error, `R2` structured pitfall experience (≤500
tokens). Control `A0` estimates task difficulty. Run a few `A1/A3` pairs to
estimate variance before spending the run.

Pass: the dataset is complete (no dropped failures), each Arm/Repeat ran in an
isolated worktree on a recorded Git base SHA, and the bank/plugin fingerprints
are frozen and recorded. If structured retry removes most repeated failures,
keep `R2` and only validate long-term memory cheaply; do not expand memory.

### P1 — is memory worth more than handwritten conventions?

Arms `A0` no memory, `A1` handwritten conventions, `A2` Reflect, `A3` Pages. Pages
and Recall budgets are reported separately; Component Map and shared/per-source
ablations are run separately. Preregistered primary: **A3 vs A1**.

Pass (enforced by `eval/gates.mjs`): MIDR(A3|A1) ≤ 5%; the paired success
difference has a 95% CI low ≥ −2% (no meaningful degradation); Attempts to
Success improves with a paired mean < 0 and p < 0.05; cost per solved node is
recorded for both arms. Stop: keep handwritten conventions + `R2`; no long-term
memory expansion.

### P2 — does selection beat truncation?

Same frozen bank and the same pinned ceiling (`maxInjectTokens=2400`, adaptive
tiers 800/1400/2400, calibrated accounting): `A3` native Pages with the governor
off (upper bound), `A3-T` tuner truncation, `A3-V` Budgeted View with evidence
anchors. Preregistered primary: **A3-V vs A3-T** (selection vs truncation at
equal budget); secondary **A3-V vs A3** (same success without the unbounded
payload). Ablate budget tiers, page count and repeat policy only on the
screening set.

Pass (enforced by `eval/gates.mjs`): MIDR(A3-V|A1) ≤ 5% and MIDR(A3-V|A3) ≤ 5%;
success non-inferior vs A3-T (mean ≥ −2%) and no significant drop vs A3 (CI low
≥ −2%); A3-V attempts below A3-T and no worse than A3; cost per solved node
≥ 15% below A3 and ≤ 1.05× A3-T; completeness and a verified bank fingerprint
recorded. Promotion additionally requires local MIDR(A3-V|A1) ≤ 5% on the two
risk categories (`stale-trap`, `no-memory`). Any MIDR > 5% is a rollback, not an
opt-in. Stop: if only injected tokens improve but task cost, retries or latency
do not, selection is a cosmetic change — revert it to opt-in and keep truncation.

### P3 — are promoted facts trustworthy?

`A4` orchestrator writes facts only after Validator + diff + test evidence;
`A5` retains raw session and can produce plausible false conventions. Run real
downstream tasks.

Pass: false facts cause measurable harm in `A5`, and the Oracle gate
significantly reduces that harm while retaining true facts. Stop: if pollution
harm is low or the gate has no stable gain, do not build promotion.

### P4 — build infrastructure only for a proven need

Only what P1–P3 showed cannot be delivered on the current backend.

### Task taxonomy (P1/P2)

Every task declares one of five prototypes (`eval/categories.mjs`), and the mix
is preregistered so a task set cannot drift toward tasks where memory helps:
`convention` 25%, `needle` 25%, `stale-trap` 20%, `multi-turn` 15%,
`no-memory` 15%. `stale-trap` keeps superseded pages in the bank while the tree
moved on; `no-memory` is a local fix that needs no history and measures the pure
injection tax. The promotion gate requires local MIDR ≤ 5% on both, because a
mean can improve while memory breaks tasks the model would otherwise solve.
Screening tasks may tune thresholds; the confirmation set is frozen before the
gate runs and `eval/leak.mjs` refuses shared checkouts/prompts and shared base
commits across the two sets. `--strict-task-set` refuses a set with a missing
category or a >10pp share drift.

## 5. Metrics

Primary:

- **Attempts to Success** — fixed max attempts per task; failed tasks are never
  dropped from the denominator.
- **Cost per Solved Node** — all attempt costs divided by solved nodes,
  cache-adjusted (prompt-cache hits must not be priced as fresh input). It keeps
  its historical definition for the gates, but it is only defined when the arm
  solved something, so it is reported next to:
- **Cost per Assigned Task** — total cost divided by every run of the arm, failed
  and incomplete attempts included. This is the denominator that cannot lose the
  tasks a memory arm broke, and it is the paired cost metric
  (`pairedComparison().metrics.costPerAssigned`).
- **Utility per Run** — `mean(valuePerSolved × success − run cost)` when an
  explicit value per solved task is supplied; failed attempts subtract cost, so a
  cheap failing arm no longer looks free. Both cost fields carry `costUnit`:
  `usd` only for a non-zero price table, otherwise the token-count proxy.

Guardrails and efficiency:

- Task Success Rate: first-attempt success, final success, repeated failure
  signatures.
- Injected tokens, tool calls, p50/p95 wall time.
- Memory Precision: manual audit of promoted facts and whether their evidence
  covers the claim.
- False Fact Adoption: downstream tasks that act on a wrong promoted fact.
- **Memory-Induced Degradation Rate (MIDR)** — over shared confirmation tasks,
  `MIDR(M|B) = Σ_i 1[y_B_i > y_M_i]·(y_B_i − y_M_i) / Σ_i y_B_i`, where `y` is the
  per-task success rate. It is the share of baseline-solved tasks the memory arm
  broke, weighted by how much; the gate ceiling is 5% overall and per risk
  category.

Statistics are task-level and paired, with a preregistered primary comparison,
stratified/clustered bootstrap and reported confidence intervals. Memory
timeouts and retrieval failures stay in the main analysis; they are never
dropped post-hoc.

## 6. Invariants the harness asserts

These are treated as executable tests, not intentions:

1. Every Arm/Repeat runs in a fresh worktree from a recorded base SHA.
2. Leak prevention (automated in `eval/leak.mjs`, refused before any run): tasks
   declare `asOf`; a starting commit created after that cutoff, a base commit
   named in the task's `exclude` list, a base commit that already *contains* the
   target fix (the exclude commit is its ancestor, checked with
   `git merge-base --is-ancestor`), a base commit shared by the `screening`
   and `confirmation` sets, and a checkout/prompt reused across the two sets are
   rejected. An ancestry check git cannot answer is a warning, not proof; set
   `requireAncestry: true` to turn it into a hard error. Only pre-cutoff history
   may be seeded into the bank — the fingerprint freezes what exists; choosing the
   cutoff while seeding stays an operator step.
3. Bank verifiability: A2/A3 share one pre-warmed frozen snapshot; A4/A5 are
   independently writable; the Bank/Pages version fingerprint is saved per run.
   The standard digest covers the Pages tree structure and the memory-bearing
   stats; the server's operation bookkeeping (queue and consolidation counters,
   last-write timestamps) and per-page refresh metadata (refresh timestamp,
   staleness flag) are excluded, because a healthy live bank moves them without
   changing a single memory. Page bodies are not in the tree at all, so a strict
   snapshot (`--strict-fingerprint`, format
   `bank-fingerprint-strict@1`) additionally hashes every page body and states its
   coverage: `pageBodies: complete|partial`, with `atomicFacts: unavailable` because
   the backend exposes no atomic-fact or index proof. A complete strict capture is
   content-level evidence, never a full backend-state proof; a partial capture is
   labelled partial and can only reproduce the pages it could read.
4. Config verifiability (pinned in the report): the plugin version, resolved
   Bank ID and a sha256 of the tuner config are recorded before the run. A
   config change during the run fails the experiment (`autoTune` must not
   mutate it); `state.json` changes are recorded but only config changes are
   fatal.
5. Write visibility: facts written in A4/A5 must finish extraction, consolidation
   and an explicit Pages refresh before a downstream test reads them
   (`pageTriggerType: manual` does not auto-refresh).
6. Complete records: the journal is classified into `injected`, `unchanged`,
   `fallback`, `timeout`, `cacheHit`, `notRecalled`, `failed` and `other`
   (`activity.classes`), so a fallback or timeout is never read as a recall;
   "configured Reflect" is not treated as "Reflect executed".

## 7. v0.20 memory-governance upgrades

Four upgrades follow the 2026 evidence reviewed for this release. They are
deliberately small: each adds a check to the existing governance path rather than
changing the memory backend.

- **P36 — evidence anchors.** Budgeted View adds `EVIDENCE_BONUS = 0.15` to a
  block that carries a `commit`, `page`, or `path` anchor, exposes the collected
  anchors as a `Sources:` footer, and sets `verificationNeeded` when a kept block
  reads like a failure lesson without any anchor. The footer then tells the model
  to check current code/tests before acting. A plausible lesson without evidence
  is not promoted by prose alone.
- **P37 — monotonic snapshot declarations.** Every delivered memory view starts
  with `[snapshot #N — supersedes earlier memory-governor views]`, where `N`
  increases per session; re-injection after compaction also receives a fresh
  number. This prevents a compacted stale view from being read as current. The
  status surface reports the cordis runtime version, isolate-realm readiness
  (>= 4.1.0), and whether the root config has an `include` section, so a hot
  reload cannot silently leave the plugin on an old boundary.
- **P38 — evaluation-bank isolation and capability probing.** `uniqueBankId()`
  appends a UTC timestamp plus random suffix to a bank name, and `--fresh-bank`
  refuses to combine with a fixed `--bank` or `--verify-fingerprint`. A
  crash-retry therefore cannot delete or reuse a newly created same-name bank.
  `probeCapabilities()` reports separated embedding and operation-validator
  support; when no capability endpoint exists it returns `ok: false` rather than
  inventing a capability.
- **P39 — MIDR gate and generalization check.** `memoryValue()` reports MIDR
  (memory-induced degradation rate) as the weighted share of baseline-solved
  success the memory arm destroyed —
  `Σ 1[y_B > y_M]·(y_B − y_M) / Σ y_B` over shared tasks, with `midrTasks` keeping
  the plain regressed-task share for readers. Weighting matters once a task has
  several repeats: breaking one repeat of a task the baseline half-solved is not
  the same harm as breaking a task it always solved. `memoryGate()` defaults to
  a 5% ceiling and the A/B report fails the gate above it. `generalizationCheck()` warns when tasks
  have no training/held-out split or when the experiment covers only one agent
  family, so a tuned harness cannot claim broad generalization from one model.
- **Deadline split.** One deadline cannot serve three different reads: a page
  lookup answers in milliseconds, a recall fans out over the bank (measured
  ~14–26 s on a local daemon), and a reflection is an agentic synthesis
  (measured 83 s and 143 s for the same query). Turn-time injection keeps
  `injectTimeoutMs` and uses `recallTimeoutMs` for recall, so a slow bank cannot
  stall the user; the `hindsight_recall` / `hindsight_reflect` tools and their
  `/hindsight` commands use `recallToolTimeoutMs` (60 s) and
  `reflectToolTimeoutMs` (300 s), because the caller asked for that work. Before
  the split, a 7 s inject deadline reported every recall as
  `timed out after 7000ms` and made reflection look broken.

## 8. Roadmap

| Version | Content | Gate |
| --- | --- | --- |
| 0.15 | repeat-rate fix, delta recall, safe re-injection after compaction, regression tests | must |
| 0.16 | reproducible A/B harness: worktrees, bank fingerprints, attempts/statistics | must |
| 0.17 | Budgeted View: block selection, provenance footer, measured budget | after P1 shows memory value |
| 0.18 | scenario-aware budget, `scenarioTiers` overrides (shipped opt-in; Pages/Recall policy optimization still after P2) | after P2 |
| 0.19 | Oracle fact promotion, conflict detection, rollback/audit | after P3 confirms harm |
| 0.20 | evidence-anchored selection, snapshot declarations, fresh eval banks/capability probe, MIDR + generalization gates | after the corresponding A/B gates |
| 0.21 | budgeted/provenanced cross-project preferences, generated config docs, browser/host contract snapshots, optional advisory rubric scoring | must (drift and UI-contract guards); rubric after a preregistered analysis plan |
| 0.22 | P1/P2 protocol tooling: task taxonomy, frozen screening/confirmation templates, weighted MIDR, `eval/gates.mjs` promote/opt-in/rollback | must (protocol and gate correctness); promotion itself only after the gates pass on real runs |
| 0.23 | durable retain outbox (crash-recoverable writes, ACK reconciliation, capture/applied watermarks), strict content snapshot (page-body hashes + explicit coverage), unbiased cost/utility statistics, ancestry leak check | must (reliability and evidence correctness); no new retrieval or policy behaviour |
| 0.24 | bounded adaptive retrieval: one absolute deadline per turn read, an opt-in deterministic retrieval router, MemoryView records and content-free decision traces | must (latency bound, record-only observability); adaptive routing is a candidate arm (A3-R), promoted only by a real-task gate |
| 0.25 | evidence-checked facts: explicit Fact Registry (durable store, revisions/CAS), Validator Registry (Git/File/recorded-test/Human), per-type promotion policy, version-aware invalidation | must (governance foundation; explicit-only, never auto-extracts or injects); P3 still decides whether verified facts may be injected |
| 0.26 | utility context compiler: observable-feature scoring, per-token priority with configurable alpha/weights, no forced fill, status insights for retrieval/view/decision/fact families, survey-cap regression fix | opt-in `viewPolicy: utility` / `A3-U` pending a real P2R ablation; status insights are journal-derived diagnostics, not a learning signal |
| 0.27 | fact provenance bridge: anchors `[[fact:<id>]]`, verified-fact seeding into Hindsight documents with stable ids, MemoryView real-fact attribution, explicit `hindsight_fact seed` / `/hindsight facts seed`, P3 A4/A5 protocol docs | explicit-only P3 experiment plumbing; anchors are identity hints, not proof; P3 real runs decide whether fact seeding helps |
| 0.28 | fact seed reconciliation: durable local seed state, changed-fact upserts, tombstone deletes for invalidated/missing facts, `mode=reconcile` / command default, `facts seed-status`, status lifecycle counters | explicit-only; no background sync; state is local bookkeeping, delete is backend-dependent; P3 unchanged |
| 0.29 | outcome attribution (observational): eval session ids in attempt rows, `--trace-dir` decision-trace capture, `eval/outcomes.mjs` join/grouping CLI with fixed-propensity caveats | observational only — no randomization, no counterfactuals, no gate changes; capture requires the in-process openai-compatible preset |
| 0.30 | trace durability: bounded multi-segment rotation (5×1 MB default), random-suffixed eval session ids, multi-segment outcomes loading with explicit coverage/truncation reporting | retention is a bounded evidence window, not an archive; no gate/scoring/observational-semantics change |
| 0.31 | trace retention controls: `decisionTraceSegments` config/env (1..10, default 5), governor writer wiring, read-only trace storage summary in `status` | bounded retention remains; only the segment count is configurable; status observes filesystem metadata, not row content; invalid values fall back to 5 |
| 0.32 | P3 protocol harness (`eval/p3.mjs`): oracle JSON schema, isolated temp fact registry, verified-only seeding, claim-free report; seed scope guard refuses multi-project registries unless explicitly bypassed | validator checks are reference checks, not P3 benefit; the guard is not a filter; real A4/A5 gated runs still required |
| 0.33 | scope-aware facts: exact-match `scope` filter for seed/reconcile (`--project`/tool `scope`), deferred removals for out-of-scope or missing trackers, branch-aware validity (`scope.branch` mismatch/detached -> unknown, no writes) | filter is a query, not automatic scope resolution; branch rename/detached yields unknown; no retrieval/gate change |
| 0.34 | P3 A5 raw baseline (`eval/p3.mjs --mode raw`) and scoped fact inspection (`list/get` scope, `facts list --project`) | raw mode is a synthetic controlled baseline (no anchors/verification, not captured sessions); inspection is read-only exact-match; real gated A4/A5 runs still required |
| 0.35 | fact-registry headroom & scope stats: claim-free `fact-stats@1` reporting, `hindsight_fact stats`, `/hindsight facts stats [--json]`, additive `status.facts` line | aggregates from local registry/seed-state files only, not backend truth; no automatic pruning; terminal facts still consume capacity; near-limit is advisory |
| 0.36 | claim-bound artifact evidence: runtime-trace/formal-proof strict JSON envelopes + validators, `scripts/record-artifact.mjs` recorder, promotion policy now executable for experience/decision | self-asserted artifacts; proves hash/schema/claim binding/recorded pass only — no execution, replay, semantic proof or commit pinning; no gate/retrieval change |
| 0.37 | terminal-fact pruning: `fact-prune-plan@1` planner, registry `prune()` (dry-run default, chain-safe, one revision/event per removal), `hindsight_fact prune` + `/hindsight facts prune [--days N] [--confirm]` | destructive but explicit-confirm; terminal statuses only; supersedes chains protected; seed documents/seed-state not cleaned (reconcile separately); no automatic schedule |
| 0.38 | evidence integrity: `trace-view-audit@1` cross-checks decision traces' `deliveredViewId`/session against governor `memory_view` journal rows; `eval/outcomes.mjs --journal` adds additive `viewIntegrity` coverage | compares two local record-only sources; match is not backend delivery proof; missing can mean journal disabled/rotated/unflushed, not tampering; bounded tail window; no ids/content; no gate change |
| 0.39 | seed bookkeeping integrity: `summarizeSeedOrphans` reports orphaned/degraded seed-state entries after prune/status drift in tool stats, `facts stats`, `facts seed-status` and `status` | local seed-state observations, not bank truth; prune creates orphans; no automatic cleanup — reconcile tombstones/deletes; bounded IDs; no claims |
| 0.40 | P3 post-seed verification: `p3-seed-verify@1` bounded read-back listing/retries, `seed.verify`/`seed.verified`, `seed-not-verified` caveat, `--no-verify-seed`; verified A4 and raw A5 seeds | proves document ids are listable (metadata existence), not content/embeddings/retrieval; retries bounded; publish success alone no longer counts as seeded; HTTP only when seeding; no model/gate change |
| 0.41 | offline eval rehearsal: `eval/rehearsal.mjs` builds a throwaway git fixture + two tasks and runs the real `ab.mjs` pipeline with `eval/agents/mock.mjs`; validates rows/usage/report | proves harness plumbing only (no model/network/Hindsight): injection, traces, outcome joins, gates against a real agent remain untested; mock agent refuses unless explicitly enabled; scratch HOME/DSH_HOME |
| 0.42 | multi-agent/project scope context: `fact-scope-context@1` resolver (env project > normalized git remote, branch/task/tenant/agent), fs-only git-config reads, `/hindsight facts scope [--json]` + scope counts | context is advisory; no auto-fill of add/seed; remote may be absent; same checkout shares project unless task/tenant env set; agentId never stored; no automatic multi-agent isolation |
| 0.43 | opt-in current-scope application: `useCurrentScope` on fact add/list/get/seed, `--current-scope` on `facts list`/`seed`; explicit fields win and a resolvable projectId is required | still no implicit scope; off by default; filters/writes remain explicit; context can be stale; no automatic multi-agent isolation |
| 0.44 | sample model-runnable fixture pack: `eval/make-fixtures.mjs` generates one real git fixture per category whose check fails before a reference fix; `--verify` proves solvability; writes `tasks.json` | sample, not the frozen protocol sets and not gate evidence; one task/category, no preregistered statistics; A3 still needs a prepared bank; real P1/P2 still require the frozen fixtures |
| 0.45 | fixture-pack end-to-end proof: `eval/agents/fixture-solver.mjs` (test-only, env-gated) solves generated fixtures, and `test/make-fixtures.mjs` runs the whole generated pack through real `ab.mjs` (5/5 rows) | proves generated tasks run as a set through the harness, not that a model or memory works; solver is not a model substitute and is disabled unless EVAL_FIXTURE_SOLVER=1 |
| 0.46 | randomized assignment planning (experimental P2R): `eval/assignment.mjs` deterministic category-stratified balanced plan + validator; `eval/ab.mjs --assignment` runs only the assigned arm per task/repeat and records manifest metadata | plan-only, no propensity/causal estimation; not a paired design; `--primary` gates are warned as invalid; exploratory until a preregistered estimator exists |
| 0.72 | hierarchy-aware context assembly: opt-in `viewPolicy: hierarchy` builds parent/ancestor/path nodes from a recall or an explicit node list, scores content/path/summary/context with query-side weights, decays ancestors, promotes a parent with several hot children, and renders a tree | candidate arm only; lexical components are not embeddings; no new vector index and no default change; version/acl constrain expansion, not the original hits; weights are uncalibrated |
| 0.73 | bidirectional hierarchy retrieval: opt-in `retrievalPolicy: hierarchy` reads recall-then-pages for fact questions and pages-then-recall for summary/relation questions, sharing the existing deadline | second channel skipped under 400 ms; not an ANN; `legacy` and `adaptive` unchanged |
| 0.74 | page-tree expansion on the hierarchy policy: ancestors plus grain-specific children or siblings, stale neighbours excluded, path line on the injected section | only `retrievalPolicy: hierarchy`; no extra semantic search; not a graph database |
| 0.75 | fuse recall bullets onto the overlapping page (`证据：`); unmatched bullets stay under `未挂接证据` | lexical overlap only; no bullet is dropped; `legacy` and `adaptive` stay concatenated as before |
| 0.76 | summary questions request leaf recall at half the configured budget once that half is at least 400 tokens | fact and relation keep the full budget; a smaller configured budget is not raised; not a new index |
| 0.77 | one `上级：` line on a child page, taken from a parent that was already read | no extra fetch; capped at 160 characters; roots stay unmarked; legacy composer unchanged |
| 0.78 | a stale hit stays in the result, labeled `过期：是`, and loses 0.35 joint score in the hierarchy view | not a measured age; freshness stays 0; stale neighbours are still not expanded |
| 0.79 | `retrievalPolicy: hierarchy` uses the hierarchy view when the recall exceeds the budget and `viewPolicy` is still `truncate` | explicit `budgeted` or `utility` wins; journal `inferred: true`; stored default stays `truncate` |
| 0.80 | candidate eval arm `A3-H`: A3-T governance plus `retrievalPolicy: hierarchy` | not a preregistered primary; compare with A3-T on a frozen set; do not promote on a shorter prompt |
| 0.81 | hierarchy-view weights follow the newest user question; overlap still uses the recent task text | an older summary or relation turn no longer changes the current grain |
| 0.82 | `上级：` is omitted when the parent section is in the same payload | the line remains when the ceiling drops the parent; no extra fetch; legacy composer unchanged |
| 0.83 | hierarchy view keeps `路径：`, `过期：是`, `上级：` and `证据：` on the page that owned them | an explicit page path replaces the heading-stack fallback; the stale penalty is unchanged |
| 0.84 | hierarchy view keeps `未挂接证据` after the matching pages when the budget has room | an unrelated page is still dropped; the section is not kept when nothing else matched |
| 0.85 | evidence lines use leftover budget and cannot push a matching fact out | a named page path also replaces the heading stack for the blocks under that page |
| 0.86 | an evidence block is admitted one bullet at a time | a long bullet is skipped; a later short bullet can still fit; the fact stays |
| 0.87 | leftover evidence budget prefers bullets that overlap the current question | both stay when they fit; page order is unchanged; overlap is lexical, not an embedding |
| 0.88 | unmatched bullets are admitted one at a time, overlap first | a long unmatched fact cannot hide a later short one; an empty section is not shown |
| 0.89 | expanded pages must share the hit's version and acl | the hit stays; a missing tag matches only a missing tag; the tree itself has no such fields, so the body is the source |
| 0.90 | a parent context line skips version, acl, and other metadata | the tags stay in the page body for the constraint check; they are not copied onto the child |
| 0.91 | hierarchy packing skips a section that does not fit and keeps looking | the first page is still kept when it alone exceeds the ceiling; the legacy composer still stops |
| 0.92 | hierarchy packing measures pages without the parent stand-in line | the line is added only when the parent was not kept and the line still fits |
| 0.93 | a hit can name up to two related pages that already exist in the tree | stale targets are not read; a different version or acl is dropped; names that are not in the tree are ignored |
| 0.94 | a related edge is kept for a fact question too | the named page may not match the question itself; version and acl still gate it; a heading target brings its non-bare children |
| 0.95 | the `inject_view` row counts kept sections by reason | seed, ancestor, child, sibling, merge, related and unattached sum to `kept`; legacy and budgeted rows are unchanged |
| 0.96 | `status` summarises hierarchy turns on their own line | the `routing` line is unchanged; the line appears only after a hierarchy turn; attached and unattached are totals |
| 0.97 | a recall bullet the page already says is not repeated | it still counts as attached; `deduped` is journaled only when nonzero; a fragment under 8 characters is never treated as a repeat |
| 0.98 | a page's leading YAML frontmatter is not injected | `stripFrontmatter` needs an opening and closing fence within 80 lines; the parent line no longer becomes `---`; legacy payloads are unchanged |
| 0.99 | a multi-line body keeps every line indented under its node | a wrapped sentence no longer sits at column zero and reads as a new root; blank lines are preserved |
| 0.100 | a page's own sections hang under the page, and a paragraph is content | body headings are demoted one level, a duplicate title heading is dropped, a body label is capped at 60 characters, and a path is built from headings only |
| 0.101 | the footer reports the body it actually rendered | the number includes admitted evidence lines; on real data it was understating by about 40% |
| 0.102 | evidence sits under the page heading and counts toward the page's score | fusion only splits on `(pageId: …)` headings; a bullet block is not labelled `摘要`; the footer total is never below the kept part |
| 0.103 | the example arms pin `A3-H` as a candidate and the eval README names its journal rows | a selftest fails if `A3-H` loses the hierarchy policy, pins the view, or the preregistered primary moves |
| 0.104 | evidence whose page did not fit moves to `未挂接证据` | the oversized page is still dropped; at most the remaining budget is spent; the rescued section is counted in the footer total |
| 0.105 | `inject_view` separates fused evidence from delivered evidence | `evidence.kept` and `evidence.rescued` are added under the hierarchy policy only; the fusion count is taken before the trim |
| 0.106 | a bank search hit seeds its page even with zero lexical overlap | the prior is 0.2, folded from an internal `命中：是` line; blocks inherit it; a first-turn listing gets none; the marker is never rendered |
| 0.107 | the governor strips the internal marker from every delivered message | a payload that fits is not compiled, so the compiler alone could not guarantee it; stripping forces a rewrite of that message |
| 0.108 | `inject_view` counts the kept sections that carry the bank search prior | `hits` is added under the hierarchy policy only; on the real bank a 2400-token view was 23 of 23 |
| 0.109 | a page that owns matching evidence is a candidate on its own | its evidence raises the evidence component; an empty page is dropped rather than shown as a title with no body; prose is never displaced by a line that will not fit |
| 0.110 | a heading is printed once | a block that opens with its own heading line does not repeat it under the `主题：` label; the global-pref envelope showed the duplicate on real data |
| 0.111 | the rendered tree is pinned by a golden assertion | one fixed payload covers the label, indent, path, stale line, evidence line, `摘要` and footer; the five earlier rendering bugs all fail it |
| 0.112 | `status` also reads `inject_view` for hierarchy turns | `hits N/M view(s)` and `evidence N` appear only after a hierarchy view; the zero shape and the other lines are unchanged |
| 0.113 | the governor is tested at a realistic payload size | a fixture far over the ceiling asserts the delivered payload stays inside it, the view ran, nothing was leaked, and the tree survived |
| 0.114 | evidence that did not fit is counted instead of implied | `evidence.dropped` is journaled; `status` prints `evidence kept/total`; at the light tier the page prose can fill the payload and no fact arrives |
| 0.115 | no section is dropped to make room for evidence, and why | both displacement attempts are recorded with the measured overlap that rejects them; `evidence.dropped` is the report |
| 0.116 | one merged recall line yields several facts | `splitMergedMemory` cuts at the `(2026-…` boundaries Hindsight writes; the line is no longer one admission unit; a line without a group is untouched |
| 0.117 | the footer gives up its own annotation to buy a fact | when nothing was admitted, the compact footer drops weights, sources and the verify note; relation questions still deliver none because their lines are longer than the room left |
| 0.118 | the documented constants are asserted against the README | hop decay, depth cap, stale penalty, expansion cap, search prior and child support are pinned; the prose phrases are checked too |
| 0.119 | the legacy composer is pinned byte for byte | `composePageSections` output is asserted literally, so a hierarchy annotation can never leak into the default policy; the same ceiling is also compared end to end |
| 0.120 | the hierarchy view is tested inside the memory envelope | the unverified prefix, the global-pref heading and footer, and the envelope close all survive a compiled view under one ceiling |
| 0.121 | the pipeline is written down in one place, and `A3-H` says what it runs | §36a describes one turn end to end; the arm description covers the hit prior, related reads, evidence splitting and the compact footer |
| 0.122 | `status` reports a hierarchy view that kept no search hit | prints `N view(s)` instead of dropping the count; journals with no view are unchanged |
| 0.123 | a merged line is split with a paren scan, not a slice | nested parentheses stay balanced and text between two groups is not glued to either; a line that opens with a group is left as its head |
| 0.124 | the README describes the last three behaviors | merged-line splitting, the compact footer and the paren scan were only in this record; the user-facing paragraph now says them too |
| 0.125 | a release that skips its documentation fails the suite | `config-docs` asserts the shipped version has a CHANGELOG section and a roadmap row; the audit that found 0.121 missing is a check now |
| 0.126 | the example task file uses the documented fixture-root variable | `cwd` is `${DSH_EVAL_FIXTURE_ROOT}/…` instead of a hardcoded Windows path, so one committed file works on any machine once the root is exported |
| 0.127 | the explicit opt-out is tested against every retrieval policy | `autoInject: none` injects nothing and spends no bank request under `legacy`, `adaptive` and `hierarchy`; the eval's no-memory baseline depends on it |
| 0.128 | every arm's env and profile settings must agree | `eval/selftest.mjs` compares `env` with `tunerSettings.raw.*` across the whole matrix; structured tiers are skipped because their env form is a CSV |
| 0.129 | the gate names the arms it did not judge | `ungatedArms` lists `A3-U`/`A3-R`/`A3-H` in `--json` and in the human output, so a missing gate is not read as a passing one |
| 0.130 | the capture tool says the page body arrives later | a new page is generated by the bank from `source_query` and an existing one is only marked as updated, so an empty `read_page` is expected, not a failed capture |
| 0.131 | the compiler is fuzzed and probed with adversarial bodies | 120 seeded payloads assert the ceiling, the marker and balanced evidence; six hand-written shapes (unclosed paren, fenced marker, empty markers, 4000-character line) must not crash |
| 0.132 | the upgrade guide covers hierarchy retrieval and its honest limits | capability table, the lexical-proxy boundary and the `A3-H` ablation are written down with commands that were run |
| 0.133 | a missing bank degrades to no injection | every read 404s, the plan is still journaled, nothing is delivered, nothing throws, and no injection row is written |
| 0.134 | a stale flag is parsed, not coerced | `staleFlag` accepts booleans, `1` and the strings `true`/`yes`/`是`, so a server that sends `"false"` no longer marks every page stale; the tree index uses the same parser |
| 0.135 | a CRLF page body renders the same tree | headings, `证据：` and the summary parse with Windows line endings and no carriage return reaches the model |
| 0.136 | selection is bounded on a pathological payload | `MAX_CANDIDATE_NODES` caps the greedy scan at 256 nodes ranked by the zero-redundancy joint; 4,801 nodes went from 117 s to 1.4 s and the test suite from 20 s to 2.4 s |
| 0.137 | the adaptive tiers are tested with the view | the first recall of a session takes the deep ceiling and is not compiled; a repeated recall drops to the light ceiling and the tree has to fit 800 tokens |
| 0.138 | an inline evidence line is not prefixed twice | the 0.116 split prefixed every piece, so an authored `证据：…` line rendered `证据：证据：…`; an empty marker now yields no line at all |
| 0.139 | a quoted marker line marks nothing | `命中：是` is honoured only on a heading ending in `(pageId: …)`, so a page documenting the format cannot seed its own subsection into an unrelated turn |
| 0.140 | a body heading cannot pose as a page section | a demoted `# Title (pageId: …)` takes one more level, so fusion cannot split the page, detach its evidence or invent a page id |
| 0.141 | a body cannot move the path, the stale mark or the parent line | control lines count only before content under the heading; staleness is judged there and propagated from the heading, not from any block that contains the line |
| 0.142 | an opaque page id keeps its prior | the id is matched greedily to the last closing paren, so an id containing `)` still counts as a page heading |
| 0.143 | fused evidence is inserted after the control lines and one block per fact | the 0.102 placement hid `路径`/`过期` behind the evidence and a long multi-line block lost its prefix on every line after the first |
| 0.144 | the README states the structural invariants | evidence order, the control-line rule and the forged-heading escape are user-facing now, not only in this record |
| 0.145 | the README index points at the opt-in compilers and routers | one paragraph names `utility`, `hierarchy`, `adaptive` and the hierarchy retrieval policy so a reader can find them from the governor section |
| 0.146 | the gates CLI is tested for the exploratory-arm report | `--json` carries `exploratoryArms` and the text mode names the arm; the extra arm does not change the gate result |
| 0.147 | every documented constant has a reader | `MAX_CANDIDATE_NODES`, `CHILD_SUPPORT_MIN_COUNT` and `COMPONENT_KEYS` join the pinned set; a scan found no leftover debug code, no removed-symbol references and no unread export outside `linkNodes` |
| 0.148 | the roadmap is asserted to be one ordered row per release | `config-docs` checks no duplicate and ascending major/minor; the comparison is by integer parts, because `0.100` is the hundredth minor and not 0.1 |
| 0.149 | a view-only candidate arm separates the compiler from the double read | `A3-VH` pins `viewPolicy: hierarchy` with retrieval unchanged, so `A3-VH:A3-T` and `A3-H:A3-T` answer different questions |
| 0.150 | a declined compile is documented as identical to A3-T | English prompt on the English pages produced a tree (2,229 tokens); a Chinese prompt over the same pages declined and truncated (2,331); check `inject_view` before comparing arms |
| 0.151 | the panel shows the hierarchy counters | the injection card gains a 层级检索 block (turns, views, hits, evidence kept/total) only when the counters exist, fed by the snapshot's new `retrieval.hierarchy` |
| 0.152 | the README explains a declined compile | the compiler declines when nothing overlaps and truncation follows; check `inject_view` for `policy: hierarchy` to know whether it ran |
| 0.153 | the snapshot's hierarchy counters are asserted against the mock daemon | the zero shape is part of the panel contract, so the client can tell "never ran" from "ran and found nothing" |
| 0.154 | a read-only preview answers "what would the model receive?" | `scripts/preview-hierarchy.mjs` runs the planner, composer, fusion and compiler against the local bank with no profile write, no journal row and no default change; `planHierarchyRetrieval` accepts an explicit grain so a preview cannot report one grain and plan another |
| 0.155 | the preview is documented | README's development list and `docs/UPGRADE.md`'s quick verify both name it, with the two command shapes |
| 0.156 | the preview's loopback guard is tested | a child process with a public `apiUrl` in its config exits 2 and names both the refusal and the URL, before any read |
| 0.157 | the payload ceiling is one function, not two expressions | `pagePayloadCeiling` is exported by the lane and used by the preview, so the bound cannot drift; the preview now composes with the lane's real ceiling instead of 200k |
| 0.158 | the preview reads the bank the way the lane does | configured `pageSearchLimit`, snippet fallback for an unreadable page, and `retainExpandedPages` version/acl gating are mirrored, so a preview cannot show content the turn would drop |
| 0.159 | the preview reuses the lane instead of mirroring it | the lane is asked for the payload with the hierarchy policy forced and the journal muted by `setJournalMuted`, so global preferences and the tool guide come along; `--grain` is gone because the policy classifies its own grain |
| 0.160 | the journal mute is tested, and the preview is measured to leave no trace | a muted write creates no file and never lands after the switch flips back; a live preview run left the journal byte-identical |
| 0.161 | the preview reports the policy it actually used | the shared profile wins over the bundle row, so a pinned `legacy`/`adaptive` is named instead of being silently overridden and still called a hierarchy preview |
| 0.162 | an empty read is not a declined compile | the lane can return nothing because `autoInject` is `none`, the lane is disabled or the bank is empty; the preview says that instead of blaming the compiler |
| 0.163 | the preview's ceiling comes from the profile | `resolveBudget` takes the deep tier under the adaptive policy capped by `maxInjectTokens`, otherwise the cap; the plan line names the source, and the value is asserted |
| 0.164 | the preview names the compiler and its condition | a tree is compiled only when `viewPolicy` resolves to hierarchy; the preview cannot read the plugin's view policy, so it says the condition instead of implying a turn always gets a tree |
| 0.165 | the preview is a command too | the core moved to `lib/retrieval/preview.js` and `/hindsight preview <query> [--json]` prints the same report; the retry test's timing slack was widened after a flake under load |
| 0.166 | the help line is asserted to name every action | `COMMAND_ACTIONS` and `COMMAND_DESCRIPTION` are exported, and the smoke test fails if a dispatcher action is missing from the text a user reads |
| 0.167 | initiative pages cannot be given a body, and the README says so | the daemon's `PATCH /pages/nodes/{node_id}` accepts name/parent/source_query/tags/max_tokens only; the body is generated when the capture is processed, and the marker memory carries the summary meanwhile |
| 0.168 | the preview resolves the lane's plan inputs from the profile | `recallOptions.max_tokens` and `pageSearchLimit` come from the shared profile like the lane reads them, so the reported plan cannot describe a read the lane never made |
| 0.169 | the preview labels where its ceiling comes from | the plugin's own `maxInjectTokens` is not readable from a tool, so the source reads `schema default or env` instead of implying the configured value |
| 0.170 | the preview tree is asserted byte-identical to the turn's tree | a real lane turn with the same settings is compiled independently and compared against `buildPreview`; two drifts (cwd and the plan inputs) were found this way |
| 0.171 | a pinned policy reports no plan | when the shared profile pins `legacy`/`adaptive` the lane never runs the hierarchy plan, so the preview prints `plan none: the lane read per "…"` instead of hierarchy channels |
| 0.172 | preference lines are counted apart from recall bullets | the global-preference envelope is part of the payload but not the project's recall; a fused payload has no leftover bullets, so zero counters are omitted instead of reading as "nothing arrived" |
| 0.173 | the README names the function the governor calls | the truncate path is `selectSectionsByQuery`; `prioritizeSectionsByQuery` is its text-only alias, and the preview labels its counters `evidence candidate(s)` because the kept count is the view's job |
| 0.174 | the README says how to turn the opt-in on | retrieval accepts a shared-profile `retrievalPolicy` (the profile wins, no restart) while the compiler's `viewPolicy` is read from the plugin settings, so a shared-profile value is ignored; `retrievalPolicy` alone still needs `viewPolicy` to resolve to hierarchy or nothing compiles |
| 0.175 | the panel docs name the hierarchy block | the dashboard paragraph lists the 层级检索 block and the four numbers it shows |
| 0.176 | the preview command is exercised through the plugin surface | a fake host captures the registered command, invokes `preview <question>`, and gets the rendered report; a missing question is an error |
| 0.177 | the preview splits the preference block, and a negative probe is recorded | the governor reserves the cross-project block before any view, so the preview must too; a crude exact-phrase probe found the tree carrying the target in 0–1/3 cases vs truncation's 1–2/3 |
| 0.178 | a preference-only payload is not a declined compile | when the lane returns only the cross-project block the preview says so, rather than blaming the compiler for a payload it never saw |
| 0.179 | the preview has an npm script, and the tarball is checked | `npm run preview -- --query …`; `npm pack --dry-run` lists 145 files (1.1 MB) including the script and `lib/retrieval/preview.js`, with no node_modules |
| 0.180 | absolute-weight evidence ranking was tried and rejected | on the five-question probe it scored 0/1/0 at 800/1,400/2,400 against the baseline's 0/1/1, so it was reverted rather than kept as a plausible knob |
| 0.181 | the eval docs say to probe the agent before a run | `claude -p "Reply with exactly: PROBE-OK"` (or the chosen `--agent-command`); an unauthenticated CLI records a model failure in every row |
| 0.182 | the eval docs say how to prepare the memory bank | one bank per fixture from its own history at `asOf`, never the expected answer; reused across arms and fingerprinted; `--fresh-bank` derives an id but seeds nothing |
| 0.183 | the memory arms have a seeder and a wrapper, and a first real run is recorded | `eval/seed-fixtures.mjs` seeds each fixture from its own files; `eval/agents/memory-lane.mjs` injects the governed memory; 5 tasks × 3 arms all passed, `A3-VH − A3-T` cost −327 tokens with a CI crossing zero — exploratory, not gate evidence |
| 0.184 | the eval isolation strips the operator's `retrievalPolicy`, and the first valid comparison finds no saving | the 0.183 matrix was contaminated (every arm inherited the profile's hierarchy policy); the valid 5×2×3 run has A3-H at 22,802 vs A3-T 21,617 tokens per solved task, +1,185 [−158.6, +2,310.8], p=0.069, success equal |
| 0.185 | a sensitive needle set is generated, seeded and piloted | hidden checkers outside the checkout, deployment profiles only in memory plus distractors; 3-task pilot passes 3/3 both arms with A3-H 3,577 vs A3-T 8,715 tokens, and the set currently separates memory from no memory rather than hierarchy from truncation |
| 0.186 | the needle set is made leak-proof and starts discriminating | profiles live outside the checkout and are deleted after seeding, checkers store a hash, and fixtures are git checkouts so arms get worktrees; 3-task pilot: A3-H 3/3 at 23,879 tokens, A3-T 0/3 after 203,281 |
| 0.187 | read-ahead is an opt-in setting and a recorded null result | `hierarchyReadAhead` lets a fact question read up to twice its recall budget (cap 4,000) before compiling; on a 60-distractor set A3-H and A3-HR both solved 1/3, because the local retriever stops ranking the profile into the read — the bottleneck is retrieval, not the compiler |
| 0.188 | a compiler-pressure variant exists and its window is measured | `--bulk-docs` makes the page exceed the turn budget while the needle stays in recall; A3-H solved 2/2 with the needle in the compiled tree, 25 distractors still retrieved it, 60 did not |
| 0.189 | admission knobs exist and hit the lexical ceiling | `hierarchyEvidenceFloorPct` reserves ceiling for evidence and `hierarchyEvidenceRank: idf` reweights rare terms; at a mid ceiling neither changed the payload, and at 800 tokens both failed because the compiler delivered the *wrong* near-duplicate profiles — a semantic gap, not a budget one |
| 0.190 | negation-aware admission wins its unit fixture and loses end to end | `hierarchyEvidenceNegation` de-ranks near-duplicate denials within a cue window; the unit fixture flips as intended, but at 800 tokens the real profile line is absent from the payload even though recall returns it — the page does not fit and the orphan rescue fills with unattached distractor bullets |
| 0.191 | the orphan rescue no longer drops a page's facts | an existing `未挂接证据` section used to silence the rescue entirely; rescued lines now merge into it (ranked by the same knobs), and a payload with no fitting section can be reduced to its facts — the 800-token benchmark still fails, one layer deeper in the budget arithmetic |
| 0.192 | first positive light-ceiling result | floor 30% + negation + a rescue that includes unadmitted kept evidence and can evict weaker lines + a wrapper that finally passes the user prompt to the governor: A3-ENF 3/3 at 29,045 tokens per solved task where A3-HL was 0/3 — one task, mechanism check, knobs still off |
| 0.193 | the light-ceiling win did not reproduce on a fresh set | three fresh needle tasks: A3-HL 3/3 (27,086 tokens/solved) and A3-ENF 3/3 (26,333), cost difference −753 [−1,798, +532], p=0.29 — the knobs fix a specific failure, not a broad gain; both stay off |
| 0.194 | the optimization ledger closes the loop | every knob with its arm, measurement and verdict; rescue fixes kept, knobs off, and the lexical ceiling named as the boundary that only semantic scoring can move |
| 0.195 | the 15% evidence floor ships on for the hierarchy view | measured knee: delivered evidence ×2.4–3.3 at the normal/deep ceilings with paths and summaries losing under 10%; at 800 tokens the floor alone takes the needle task from 0/3 to 3/3 |
| 0.196 | the hierarchy branch reads two pages and carries the bank's score | six live questions: payload 17,902 → 13,239 tokens, delivered evidence 2.8 → 3.5, labels and paths nearly unchanged; one page would halve the labels. `打分：<score>` is a control line the compiler accepts only before content |
| 0.197 | slim structure and evidence dedupe ship on | leaf summaries capped at ~40 tokens and child paths dropped, so delivered evidence rises 2.2 → 15.3 lines at 2,400 tokens (labels and ancestor paths intact); evidence identity ignores source tags/timestamps so the same fact is admitted once |
| 0.198 | an offline delivery probe finds the contradiction failure | `eval/fact-delivery.mjs` recovers the needle triple from the checker hash and reports delivery without a model; it shows the old config delivered the fact while the page summary denied it — slim mode now drops denial summaries when evidence exists (2,400 tokens: 15.8 → 16.3 evidence lines, labels 2.3 → 2.8) |
| 0.199 | the ten-task sweep bounds the compiler's contribution | on 9 recoverable tasks both old and new defaults deliver 9/9 at 800 and 2,400 tokens; the tenth task's profile is not returned by recall at all (0/5 repeats) — a retrieval-side gap. Delivery is saturated; the new defaults' gains are contradiction handling, a 26% smaller read and slimmer structure |
| 0.200 | live delivery triples and the tenth task turns out to be recall variance | journal after the reload: evidence delivery 14.2% → 40.8% (3 views) at the same ceiling; ten-task re-run: new defaults 9/9 vs old 8/9 at 800 tokens; the tenth task's document exists and recall returns it intermittently — bank-side variance, not a compiler gap |
| 0.201 | three candidate optimisations measured and dropped | near-duplicate suppression identical with the switch on/off on six questions; distilled recall query no better than the task prompt on ten tasks; document-title fallback rejected because real-bank document ids are UUIDs |
| 0.202 | the eval wrapper stops the agent's own MCP servers from wedging runs | `--strict-mcp-config` with an empty MCP config; a trivial call returns in 3.4s instead of hanging for 17 minutes. Live delivery after the reload: 5 views, 42.1% (53/126) against 14.2% before |
| 0.203 | read-ahead and negation-aware admission ship on for the hierarchy view | six live questions: delivered evidence 4.7 → 5.5 at 800, 9.3 → 11.7 at 1,400, 16.0 → 20.3 at 2,400 with labels and paths nearly unchanged; ten-task needle set: read-ahead alone 8/9 at 800, read-ahead + negation 9/9; pressure task passes at 25,047 tokens per solved task |
| 0.204 | a memory-QA spot check adds a view-only arm and finds no regression | three memory-only questions: A3-H (truncation view) and A3-HV (hierarchy view, new arm) both pass 3/3 at ~20.2k tokens per solved task; the questions are too easy to separate the views |
| 0.205 | slim stops truncating bullet lists | page sections that list facts as bullets kept only the first bullet; prose still caps at ~40 tokens while lists keep whole leading bullets up to 200 tokens (cut marked with …). Local-only section keeps all three layers and probeServer; evidence 18.8 lines at 2,400 with read-ahead+negation |
| 0.206 | QA at the shipped defaults scores 2/3; the ten-task agent run stays blocked | the failing question had no answer.md while its 800-token block carried all five keywords; with --max-turns 12 two tasks ended agent-exit-1 before the checker. Delivery stays measured offline (9/9 at 800 and 2,400) |
| 0.207 | the summary token cap becomes a setting; default stays 40 | token breakdown at 2,400: summaries 1,103 of ~2,122 tokens. Cap 25/15 adds 1.2–1.4 evidence lines at 2,400 and 0.9 at 1,400 with labels and paths unchanged, at the cost of shorter prose; exposed as `hierarchySummaryTokens` (10..80) |
| 0.208 | slim excerpts and lists follow the question's terms | prose is cut around the sentence containing the earliest matched term, lists keep matching bullets first; six live questions unchanged (evidence 5.3 / 11.8 / 19.8). The auto-refresh identifier is still absent because its paragraph node is not selected (joint 0.30), not because of truncation |
| 0.209 | a hit page's prior reaches its paragraphs | cross-language gap: the bank ranked Key Decisions 1.0 for a Chinese question but the English paragraph with `refresh_after_consolidation=false` scored 0.21 and was dropped. Descendants inherit 75% of the hit prior; the identifier now appears, six live questions unchanged (evidence 5.0 / 11.7 / 19.7), ten-task needle delivery still 9/9 |
| 0.210 | two ranking ideas re-measured and dropped | under the current defaults IDF is worse (evidence 3.8 / 8.8 / 17.7 against 5.3 / 11.8 / 20.0) and score-per-length density is identical to overlap; neither ships |
| 0.211 | view vs truncation on identical payloads | delivery probe gains `view=`; ten-task needle set 9/9 and bulk 2/2 under both views with identical tokens. A fourth QA question (page overview) has the view listing all four page names offline while truncation keeps one, but at agent level both arms pass 4/4 because the page names also exist in repo docs |
| 0.212 | a memory-only page question does not separate the views at agent level | `/hindsight retain --global` pitfall: offline the view keeps the evidence and truncation misses it, but a single run's view win did not reproduce — three repeats had both arms 3/3 (A3-T 110,004 vs A3-VH 151,655 tokens/solved); the agent can recover the answer without the injected line |
| 0.213 | retain outbox operation ids become UUIDs | Hindsight validates `operation_id` as a UUID; the outbox sent `op-<40 hex>` so every session retain dead-lettered 422 (437 since Dec 11, 62 in 24h). `operationIdFor` now returns a deterministic UUID; `wireOperationId` maps stale `op-` ids at dispatch; reliability test pins the format |
| 0.214 | recall scores are kept, not dropped | the http-client normalizer discarded `scores.semantic` (~0.9)/`final`/`keyword` from `/memories/recall`; now kept on each result for a semantic evidence-ranking experiment |
| 0.215 | semantic evidence ranking is a mixed result | recall bullets carry the bank's semantic score as a stripped `‹s=0.93›` marker; `hierarchyEvidenceRank: semantic` gains 1400 (11.3→11.8) and 2400 (19.7→21.0) but loses at 800 (5.2→4.5); default stays overlap, semantic is an experimental setting |
| 0.216 | a 0.7/0.3 semantic blend looked good on counts but failed delivery | six-question evidence 5.2 / 11.8 / 21.0; ten-task needle at 800 fell 9/9 → 6/9; reverted; delivery probe gains `rank=` |
| 0.217 | zero-overlap semantic fallback does not pay | semantic×0.5 for lexical-zero lines: needle 9/9 unchanged, six-question evidence 5.2→5.0 / 11.3→10.8 / 19.7→19.0; reverted; semantic score unused in ranking |
| 0.218 | the optimization report closes the campaign | docs/OPTIMIZATION-REPORT.md: final defaults (floor 15, page 2, slim, read-ahead, negation, summary 40), headline measurements, rejected ideas, and the Hindsight-side boundary |
| 0.219 | a semantic tie-break also lowers the count | equal-lexical-score tie-break by semantic: six-question evidence 5.2→4.8 / 11.3→11.0 / 19.7→19.2; reverted — semantic ranking now fully closed |
| 0.220 | score markers could leak through the null-view fallback | hierarchyView strips `‹s=…›` from its nodes, but a null view (one-bullet recall) falls back to truncation on the same text; `stripEvidenceScoreMarkers` now cleans the fallback base text; unit test covers it |
| 0.221 | score markers broke page-bullet dedupe | the v0.215 suffix made alreadyInPage miss, so a covered bullet was re-added (dedupe 1→0 on a fixture); fusion compares the bare bullet now; regression test pins it |
| 0.222 | score markers only ride the hierarchy view | a hierarchy retrieval with an explicit budgeted/utility view still got the ‹s=0.93› marker, which those views do not strip; withScores is gated on the resolved view; test pins both sides |
| 0.223 | bare continuation prompts recall the task they continue | a continuation/ack reuses prior substantive user prompts from the session log for the retrieval query and view context; ordinary and topic-bearing prompts stay batch-only; tool-continuation steps stay empty; no ranking or model change |
| 0.224 | template page placeholders are not evidence sources | `[[page:<id>]]`, `{{id}}` and `...` placeholders never earn a page source hint or `Sources:` entry; real wikilinks/page ids still do; no ranking change |
| 0.225 | compound generic continuations carry the prior task | `继续优化和提升`, `继续优化提升`, `继续修复并测试` and similar chained asks reuse prior substantive prompts for query, view context and grain; a prompt with its own topic (`继续优化和提升层级索引效果`) still keeps its query; no ranking or model change |
| 0.226 | review prompts take the summary grain; harness context stops steering views and retained user turns | the lexical classifier adds review/status/architecture/design cues (`全面审查`, `运行状况`, `review`, `architecture`); concrete data/parameter cues keep fact, relation cues win, and broad nouns alone stay fact; `taskContextText` and session retention keep only conversation sources and skip `runtime-context`/`skill-catalog`/`time-context`/`tool-jobs`, goal notices and other plugin injections (a 32k-char first-turn batch had 2,177 terms and leaked into a retained `User:` document). Same-recall replay: evidence kept 3→6, unrelated eval sources gone, compile 132→6 ms. Also: inherited hit pages take the owning hit's decayed score instead of the default full prior; multi-line recall facts stay on one bullet; `命中`/`打分`/`‹s›` markers are stripped on the fit path; an empty page tree recalls once; preview forwards slim/summary knobs; no model or storage change |
| 0.227 | cumulative delta baseline; measurement and origin honesty | governor keeps cumulative seen-line sets (base + deltas) for repeat skip/delta and adaptive-tier overlap while keeping the latest fragment for re-entry; `evidence.candidates` exposes the full evidence pool; offline delivery requires timeoutMs+retries+endpoint on one line and keeps unrecoverable tasks in the denominator; built-in success rows carry endpoint and stale-recovery checks origin; 依赖 in directives no longer selects relation; no model or storage change |
| 0.228 | preview reads the profile row; word-bounded excerpts; direct hits split from inherited hits | standalone `preview-hierarchy.mjs` resolves the active profile's hindsight-tuner row (or `--profile-config`), so budget/tiers/slim/verification knobs match live; slim query excerpts snap to word boundaries; `inject_view.directHits` separates owning hit pages from inherited descendants; no model or storage change |
| 0.229 | dry-run audit + backup for legacy retained documents | read-only `scripts/audit-retained-context.mjs` parses `dsh:session-*` documents, strips only known harness blocks from the User segment, writes a full original backup + clean-candidate plan, flags empty/manual segments and never mutates Hindsight; live dry-run on coding-agent::dsh: 95 session docs, 46 affected, 45 clean candidates, 1 manual-review, 20 unchanged, 29 action-only no-user turns, 33,267 chars removed |
| 0.230 | explicit migration CLI for clean-candidate retained docs | `scripts/migrate-retained-context.mjs` dry-runs by default; `--apply --confirm <bank>` deletes each verified-unchanged document and re-retains its cleaned text with original metadata/tags/strategy/timestamp/scopes, verifies the stored text, and attempts original restore on failure; mock-server regression `test/retained-migration.mjs`; no live bank mutation in tests |
| 0.231 | migration dry-run surfaces manual-review exclusions | `manualReviewEntries()` lists documents whose cleaned User segment is empty or still contains residual harness text; dry-run prints them separately and JSON/preview results include id+reason; clean-candidate-only migration logic unchanged |
| 0.232 | truncated goal/time tails removed; migration idempotent | cleaner removes unclosed `<goal_*>` through end of User segment and `Browser time zone…`/`Elapsed since…` time lines; residual check covers `goal_complete`/`goal_round`; migration detects already-clean documents with GET-only and reports `already-clean`; regression in retained-context and retained-migration tests |
| 0.233 | endpoint-less success no longer proves stale-process recovery | verify-live and status require the newer success's recorded endpoint to match the configured origin; all built-in `*_ok` tool rows in index.js now carry endpoint (lane rows already did); missing endpoint keeps stale warning; origin-recovery/smoke regressions |
| 0.234 | remaining-work phrases join bare continuations | `lib/governor.js` continuation actions add 剩余/余下的/剩下的/收尾/扫尾/跟进 so generic follow-up prompts are skipped instead of carried as the task; a real session probe now carries the review task + migration confirmation and classifies `summary`; continuation-query regression |
| 1.0 | unified memory governance for distributed DAG agents | only on real production demand |

Decision tree: P0 retry structure solves most repeated failures → keep `R2` and
validate memory cheaply. If room remains → P1 `A3` vs `A1`. If memory is worth
it → validate Budgeted View (P2). If pollution causes real harm → validate the
promotion gate (P3). Build a memory runtime only if the existing stack proves
insufficient.

A3-C is an ablation after that P1 primary, not a new runtime. An offline
single-linkage cut (`eval/cluster-preflight.mjs`) drafts unowned bank pages.
Screening prompts decide whether those pages enter search slots and whether
their token ratio can pay for itself. Confirmation prompts do not tune the
cut. `agent/pre-step` still only fetches and governs pages.

## 9. Deliberately not doing now

- Rewriting the Hindsight store or consolidation pipeline.
- OpenViking TrieHI, a default Hy-Memory-30B-A3B extractor, a global
  `per_source` mandate.
- Proving value by token reduction alone.
- A new TiKV/Qdrant/PostgreSQL memory service.
- Treating the current three budget tiers or dedupe thresholds as optimal without
  ablation.
- A nearest-neighbour graph or spanning tree inside `agent/pre-step`. Cluster
  pages, when used, are drafted offline and judged as arm A3-C.

## 10. v0.21 boundary upgrades

Four upgrades, each closing a surface that previously failed silently.

- **P40 — budgeted, provenanced cross-project preferences.** The global bank is
  another repository's memory, not this project's rules. Its block now carries
  explicit provenance (`## 全局偏好（跨项目）[global-pref]` … `[end global-pref]`),
  a hard ceiling (`globalBankMaxTokens`, default 600) and a share of the chosen
  tier budget (`globalBankMaxSharePct`, default 20; allowance
  `max(60, min(cap, floor(tierBudget * pct / 100)))`). The cap is enforced after
  the tier is chosen and even when the whole turn would fit — that is exactly
  the case where a shared block silently replaces project recall — and only
  whole bullets survive a cut, so a truncated block cannot read as complete.
  The shipped row runs `verifyReminder: true`, whose envelope wrapping escaped
  the lane's own markers; the governor now escapes only the untrusted tail,
  otherwise the cap would have been a no-op in the default configuration.
  The capped slice is reserved before the turn's water-filling allocation, so a
  query-relevant project recall is what gets cut on an over-budget turn — without
  the reservation the truncate path reordered sections and silently dropped a
  block the journal already reported as capped. `status --json` reports
  `injection.globalPref` and the capped/saved counters, the human `status` prints
  one `global` line once a bank is configured or a block was capped, and the
  journal records `global_pref_capped`.
- **P41 — generated configuration documentation.** The README table is rendered
  from `scripts/config-reference.mjs` (meanings), `normalizeConfig({}, {})`
  (schema defaults) and `cordis.patch.yml` (the shipped row); `npm run
  docs:check` fails on any drift, and `--write` regenerates. The guard exists
  because the drift was real: the table advertised `maxInjectTokens` 3000 for a
  row shipping 2400, `autoInject` pages for a row shipping recall, and
  `prewarmDaemon` false for a row shipping true.
- **P42 — browser/host contract snapshots.** The five `dsh.client.inject`
  slots, module identity, every slot registration, the two same-origin routes,
  the package browser-half contract and the loopback policy are pinned in a
  generated fixture with a JSON-path diff on drift. `scripts/verify-live.mjs`
  adds a static `ui` check and an opt-in `ui-live` probe: an unauthenticated
  401/403/405 proves the host route is registered, 404 proves it is not. Since
  0.20.x the breakage risk moved from backend hooks into frontend containers;
  an upstream slot rename previously only made the panel vanish.
- **P43 — advisory rubric scoring.** The `check` exit code remains the only
  gate. A task may declare weighted criteria; after the deterministic check
  passes, an OpenAI-compatible LLM judge scores the agent output, and the result
  is recorded on the attempt row and aggregated per arm under an explicit
  advisory label. Deterministic pass/fail, completeness, MIDR and paired
  statistics are untouched, and `--rubric-strict` only converts a judge/parse
  error into a failed attempt. Design/review tasks get a secondary measurement
  without making the primary evidence gates depend on a model's opinion.

## 11. v0.23 reliability upgrades

Three surfaces that were previously silent are now explicit. None of them adds a
retrieval algorithm or changes the model-visible policy: v0.23 exists so that
later evidence (P1/P2, fact promotion, policy learning) is worth trusting.

- **Durable retain outbox (`lib/retention/`).** A session retain is written to
  one atomic operation file before the turn is considered captured, then
  dispatched from a per-bank state machine
  (`PENDING → DISPATCHING → ACCEPTED → APPLIED`, `RETRY_WAIT`, `DEAD_LETTER`).
  Retryable transport failures back off exponentially; permanent `4xx` and
  exhausted retries become dead letters instead of disappearing; the Hindsight
  operations endpoint turns an accepted async write into an applied one. Two
  watermarks are persisted per session: capture (the turn range is on disk) and
  applied (the backend confirmed it) — the old single in-memory number could only
  express "we sent a promise", not either guarantee. Recovery scans every bank on
  start, so a killed process finishes its own queued work. Limits stated up
  front: multiple DSH processes can still send the same operation concurrently
  (safety rests on the stable backend `document_id`, state files are
  last-writer-wins), the operations debug endpoint is not a durable audit log, and
  an unwritable outbox falls back to the old in-memory path with a journal row.
- **Strict content snapshot (`lib/snapshot/`, `eval/bank.mjs`).** The standard
  fingerprint's own comment said the page content is not in the tree; v0.23
  therefore adds an opt-in strict format that hashes every page body plus the
  filtered tree/stats and reports coverage instead of implying completeness.
  `atomicFacts` and index state remain `unavailable`: a strict snapshot proves
  page content, not the whole backend. Capture is sequential (N page requests),
  so it is for experiments and audits, not the online path.
- **Unbiased evaluation arithmetic (`eval/stats.mjs`, `eval/leak.mjs`).** Cost is
  reported per assigned task as well as per solved task, utility charges failed
  attempts, and every shared task contributes to the paired cost metric; an
  `exclude` fix that is already an ancestor of the task's base commit is refused
  as a leak (with an explicit warning when git cannot answer).

Next gates: v0.24 started the bounded retrieval runtime and the record-only
MemoryView/DecisionTrace foundation (§12); v0.25 added the explicit Fact
Registry and validator layer (§13); v0.26 adds the utility context compiler
(§14), built now because it is pure policy with no model dependency — but its
weights and the `α` in `U/T^α` are unvalidated starting points, so it stays
opt-in and `A3-U` must earn a P2R promotion on a real frozen set. Injection of
verified facts still waits for P3 showing pollution harm. The existing P1/P2
runs decide whether any of that is worth adopting — v0.23 made their evidence
harder to fake, v0.24 made the online path bounded and attributable, v0.25
gave facts an evidence gate, v0.26 gave selection a measurable alternative.

## 12. v0.24 bounded adaptive retrieval

Three additions, two of them record-only; no retrieval default changed.

- **One absolute deadline per turn-time read (`lib/runtime/deadline.js`,
  `lib/http-client.js`, `lib/memory-lane.js`).** Before v0.24 every request had
  its own relative timeout, so page search 7 s + tree 7 s + recall fallback 7 s
  + daemon wake 3 s could block a turn far past the configured inject budget.
  The lane now creates one deadline from the same per-mode ceiling it used
  before (`injectTimeoutMs` for pages, `recallDeadline` for recall,
  `reflectTimeoutMs` for reflection), passes it through every sub-read, and the
  HTTP client clips each attempt and retry to `min(timeout, remaining)`,
  forwards one AbortSignal to `fetch`, skips the shared GET singleflight for
  cancellable reads, and returns a normalized `DEADLINE` failure instead of
  retrying into a budget that is already gone. It can only clip a read, never
  extend one, so it is on by default; `unifiedDeadline: false` restores the
  pre-0.24 per-request timeout path and emits no new journal row. Tool and
  `/hindsight` command reads keep their own single-call deadlines.
- **Layered retrieval router (`lib/retrieval/router.js`, opt-in).** `autoInject`
  still chooses one mode for the session (`pages|recall|reflect|none`). With
  `retrievalPolicy: adaptive`, a pure rule table reuses `lib/scenario.js`'s
  lexical task classifier and chooses per turn: debug/failure → targeted recall;
  edit/review/question/default → Pages; first turn → hybrid (Pages first, recall
  only when Pages produced nothing and ≥400 ms remain); `none` stays none;
  explicit `reflect` is never auto-chosen. Every decision carries a stable
  `policyVersion` and a specific reason and is journaled as `retrieval_policy`.
  The default stays `legacy`; `A3-R` is the candidate arm and a real frozen-set
  run must show a win in success/cost/latency before promotion. Hybrid is a
  fallback, not a concatenation: Pages remain the primary source.
- **MemoryView and DecisionTrace (`lib/governor/view-registry.js`,
  `lib/observability/trace.js`, record-only).** Every governed turn now
  registers one bounded in-memory MemoryView (`viewId`, `snapshotId`, sequence,
  `baseViewId` for full→delta→reentry links, selected/omitted provisional block
  ids, rendered text hash/tokens) and writes one content-free trace line to
  `decisions.jsonl` (context features as numbers, available/selected action,
  `propensity: 1`, `policyVersion`, latency, injected tokens, `outcome: null`).
  The journal gains `memory_view`, `memory_decision` and `retrieval_deadline`
  rows. Honest limits: block ids are content-prefix hashes rather than fact
  identity (the v0.25 Fact Registry exists but is not wired into view ids yet);
  the registry is in-memory and bounded, so links can
  dangle after eviction; the policy is deterministic, so propensity 1 cannot
  support IPS/counterfactual estimates; the plugin never sees task success, so
  outcomes must be joined offline by `traceId`/`sessionId`.

Deliberately deferred after v0.24: the utility-based context compiler was built
in v0.26 (§14) rather than waiting, because it is pure selection policy; policy
learning (bandit/counterfactual) still waits on the P1/P2 (and A3-R/A3-U)
real-task runs that would produce the data to justify it.

## 13. v0.25 evidence-checked facts (advisory)

Memory stored by Hindsight is prose. That is useful for retrieval but it cannot
answer "is this still true, and what proves it?" — the gap between a memory
system and memory infrastructure. v0.25 adds a **separate, explicit governance
metadata layer** on top of Hindsight; it does not copy the bank, does not
extract facts automatically, and does not inject them into the model context.

- **Fact Registry (`lib/facts/`).** A fact is
  `{factId, revision, type, claim, scope, validity, evidenceRefs,
  sourceMemoryIds, status, verificationMethod, verifiedAt, supersedes}` with
  seven types (`preference`, `convention`, `architecture-fact`, `experience`,
  `procedure`, `decision`, `hypothesis`) and six statuses. Facts are created
  only by an explicit `hindsight_fact action="add"` (or a future importer), start
  as `candidate` revision 1, and live in
  `<DSH_HOME>/storages/dsh-hindsight-tuner/facts/facts.json`
  (`fact-registry@1`): atomic temp+fsync+rename, a sidecar lock with dead-pid
  takeover, file-level and per-fact CAS revisions, 500-fact / 2 MiB bounds.
  Duplicate facts in the same scope+type are rejected by claim hash; supersede
  links are validated for self-reference and cycles.
- **Validator Registry (`lib/validators/`).** A validator is
  `supports(fact)` + `validate(fact, context) → pass|fail|unknown`. The honest
  matrix in v0.25:

  | Evidence | Validator | What is actually proven |
  | --- | --- | --- |
  | `git-diff` / `source-code` + `commitSha` | GitValidator | commit exists; optional path exists at that commit; optional blob sha256 matches |
  | `source-code` / `config-value` without `commitSha` | FileValidator | workspace file inside the repo hashes to the stored sha256 (content only) |
  | `test-result` | TestValidator | a recorded pass/fail; commands are **never executed** (arbitrary execution is a security boundary, not a v0.25 feature) |
  | `user-confirmation` | HumanValidator | a non-empty confirmation reference; identity is not cryptographically attested |
  | `runtime-trace` / `formal-proof` + `uri` + `contentHash` | ArtifactValidators (v0.36) | a repo JSON artifact with the documented envelope; checks path/hash/strict schema and that its `claimHash` equals the fact's normalized claim hash plus a recorded `pass`. The trace is never replayed and the proof/checker is never executed: this is self-asserted, claim-bound evidence |

  `validateAll()` reports per-evidence coverage; a ref is covered only when at
  least one validator passes and none fail or remain unknown.
- **Promotion is validator-only (`lib/facts/promotion.js`).** Every evidence ref
  must pass, the type's policy must be satisfied, and coverage must be 100%:
  `preference` needs user confirmation; `convention`/`architecture-fact` need
  Git/File evidence; `experience` needs a recorded test result (or the
  unimplemented runtime trace); `decision` needs Git/formal/human;
  `hypothesis` is never auto-promoted. Any failed ref quarantines the fact;
  missing/unknown evidence leaves it `unverified` with reasons. **Task success
  is not evidence**: a passing test run does not promote the explanations the
  agent invented during that run.
- **Version-aware invalidation (`lib/facts/invalidation.js`).** `hindsight_fact
  action="stale"` checks every fact against HEAD: expiry; evidence commit no
  longer an ancestor (branch validity); evidence path changed between its commit
  and HEAD; workspace content hash drift. It invalidates only on proven drift;
  facts with no version-checkable evidence report `unknown`, and a missing git or
  timeout is `unknown`, never silently valid. Invalidation is on demand, not on
  the turn path, and the read-only `/hindsight facts stale` command previews it
  without writing.
- **Surface and gates.** `factRegistry: true` (default) enables the explicit
  tool/command surface only: `hindsight_fact` (`list/get/add/verify/stale/
  invalidate/supersede`) and `/hindsight facts [list|show|stale]`. Writes happen
  only on explicit calls, and the verification result is advisory metadata — no
  fact is injected into a prompt in v0.25. Promotion into model context remains
  the P3 gate (`A4`/`A5` real runs), which has not been run.
- **Known gaps, stated rather than implied.** No automatic extraction, no
  AST/AST-symbol validator, no semantic runtime-trace replay or proof checker
  (v0.36 validates claim-bound artifacts only), no command execution for tests,
  no cryptographic attestation of human confirmation, no fact-to-MemoryView
  identity link yet, and no conflict resolver beyond duplicate/supersede
  detection. These are the next investments *if* P3 shows pollution harm worth
  governing.

## 14. v0.26 utility context compiler + status insights

Two changes: an opt-in selection policy with a measurable alternative to
truncation, and visibility for the v0.24/v0.25 record-only machinery. The
shipped default (`viewPolicy: truncate`, `retrievalPolicy: legacy`,
`factRegistry` explicit-only) is unchanged.

- **Utility Context Compiler (`lib/governor/utility.js`, opt-in).** Budgeted
  View ranks blocks by lexical relevance plus a fixed evidence bonus; the
  utility compiler makes the tradeoff explicit and ablation-ready:
  `U = wr·R + we·E + wf·F + wh·H − wd·D − wk·K`, priority `U / tokens^α`, then
  greedy selection by priority. Observable features today are relevance `R`
  (task-context matcher), evidence `E` (anchors), redundancy `D` (line overlap
  against already-selected blocks) and risk `K` (unanchored failure lesson).
  Freshness `F` and historical value `H` are **reserved zeros** and documented
  as unavailable: the recall payload carries no page/commit metadata, so a
  nonzero weight there is a no-op, not a freshness-aware selector. Selection
  never fills the budget for its own sake; parent headings are mounted for a
  selected child; the rendered view keeps document order, the `Sources:` /
  `Verify:` notes, and a footer naming policy/alpha/weights/kept-vs-total. The
  footer is counted against the hard ceiling and the lowest-priority block is
  dropped until it fits; if nothing positive fits, the governor falls back to
  the existing truncate path. `budgeted` output is byte-identical to v0.25
  (verified across 20 fixture×budget combinations).
- **Exposure and ablation.** `viewPolicy: utility` is opt-in; `utilityAlpha`
  (0.1..2, default 0.75) and six `utilityWeights` (0..5) are config fields with
  env pins (`HINDSIGHT_TUNER_UTILITY_ALPHA`,
  `HINDSIGHT_TUNER_UTILITY_WEIGHTS` as JSON, partial merges over defaults) so
  one arm can ablate them without editing the bundle row. The per-view journal
  row records `policy:'utility'`, effective weights, alpha and
  `utility-view@1`. `A3-U` is the candidate arm (A3-T governance +
  utility selection) for a later P2R question against A3-T/A3-V; it is **not** a
  preregistered primary and the defaults are a starting point, not an optimum.
- **Status insights (`lib/diagnostics.js`, `lib/format.js`).** `status` now
  exposes an additive `activity.insights` block derived from the plugin's own
  tuner journal: retrieval-policy actions and deadline hits, MemoryView and
  decision-trace counts/last rows, trace errors, and fact added/promoted/
  invalidated/superseded counts. The human status adds up to three `routing` /
  `views` / `facts` lines only when data exists; journals with only old events
  keep byte-identical output, and no claim, prompt or recall body is ever read
  or printed. Insights are bank-scoped to the resolved repository bank (the
  tuner journal is shared across repositories in one DSH_HOME) and eval-prefixed
  sessions are always filtered. They are diagnostics, not a learning signal.
- **Committed-tree regression fixed.** v0.25's committed-tree smoke was red
  because `buildCodebaseSurvey` reads the git index and a 32-file symbol cap
  silently dropped `lib/view.js` once the new `lib/facts`/`lib/validators`
  modules were committed (the cap had been fine only while they were untracked).
  v0.26 raises the symbol cap to 48 and the survey markdown cap to 20 KB with an
  explanatory comment; the architecture survey now includes every shipped
  `lib/` module (~14 KB).
- **Honest limits.** Alpha/weights are unvalidated; freshness/history are
  reserved; redundancy is whole-block line overlap against selected candidates
  only (no semantic or cross-message dedupe); `lib/view.js#VIEW_POLICIES` keeps
  the historical `truncate|budgeted` export while `VIEW_POLICY_VALUES` is the
  authoritative three-value enum; a null utility view falls back to truncation
  (journal shows `inject_capped`, not `inject_view`); status insights are
  journal-derived diagnostics with no outcome attribution.

## 15. v0.27 fact provenance bridge

The Fact Registry can prove a claim, but a fact only matters to an agent if it
reaches the Hindsight bank and is recalled. v0.27 adds the narrow, explicit
bridge between those layers; it does not change what any default turn retrieves.

- **Anchors (`lib/facts/anchor.js`).** A seeded fact document carries exactly
  one machine-readable anchor `[[fact:fact-<16 hex>[-N]]]`. The format is
  bounded, lowercase and content-free; `extractFactIds()` scans at most 200k
  characters and returns at most 64 unique ids in document order. Anchors are
  identity *hints*: a random recall body can forge one, so any consumer that
  acts on an id must resolve it in the Fact Registry (and check its status).
- **Seeding (`lib/facts/seed.js`).** `hindsight_fact action="seed"` (tool) or
  `/hindsight facts seed [--dry-run]` selects `verified` facts (default; other
  statuses only on explicit request), renders one markdown document per fact
  (`fact-seed@1`: title, anchor line, identity/scope, claim, validity, evidence
  bullets with type/uri/commit/hash-prefix/result/validator, verification
  method) and upserts it through `retainMemories` with a stable document id
  `factdoc-fact-…`. Limits: 100 facts, 8 KB per document, 200 KB per batch.
  Tags are `source:fact`, `source:fact-registry`, `harness:dsh` merged with the
  normal retain tags. Claims are rendered verbatim (bounded); evidence URIs have
  credential-shaped fragments redacted; no file bodies or evidence payloads are
  read or rendered; anchors inside claim/URI text are defanged so a fact cannot
  smuggle a second identity.
- **Idempotency and its limits.** Re-seeding an unchanged registry sends the
  same document ids and byte-identical content, which relies on Hindsight's
  document-id upsert/replace semantics. The mock verifies what we send, not the
  backend's implementation. There is no tombstoning: a fact that later becomes
  stale/invalidated leaves its previously seeded bank document in place until a
  re-seed (with a replacement) or an explicit cleanup. Seeding is explicit
  only — nothing seeds automatically on a turn, and a seed is not evidence that
  the fact helps.
- **MemoryView attribution (`lib/governor`).** For each substantive non-framing
  line, the governor now extracts anchors and puts the **real fact ids** into
  `MemoryView.selectedFactIds`/`omittedFactIds`; lines without an anchor keep
  the pre-v0.27 provisional content hash. Mixed arrays are intentional: consumers
  must branch with `isFactId()` (`fact-…`) versus a 16-hex provisional id.
  Anchors in framing lines are ignored so policy text cannot mint ids. This
  attribution is record-only: the delivered recall text, token accounting and
  governance decisions are unchanged, and the decision trace remains
  content-free. A future evaluator can therefore ask “which verified facts were
  delivered in this view?” without putting claims into the trace file.
- **P3 protocol.** `eval/README.md` now documents the concrete A4/A5 setup:
  build and verify an oracle fact set in the profile, seed the A4 bank from it
  (dry-run then real seed), prepare A5 through the ordinary raw-retain/Git-seed
  path, freeze two separate bank fingerprints, and run A4/A5 as separate
  experiments (or with per-arm `HINDSIGHT_BANK_ID`). Both arms remain
  `requires`-gated; a seed summary must be recorded with the report so a result
  traces back to the fact set. P3 still decides whether oracle-promoted facts
  beat raw session facts, and whether fact governance is worth promoting.

Honest limits: anchor spoofing in ordinary text is undetectable at the
governor (id hints only); seeding depends on backend upsert semantics and has no
tombstones; claim text is rendered as fact content (bounded, URI-redacted);
v0.36 adds claim-bound runtime-trace/formal-proof artifact validators, but they
prove only file hash/schema/claim binding and a recorded pass — not that a
trace ran or a proof was checked. No verified fact is injected unless an
operator seeds it into a bank — even then, P3, not seeding, is the gate.

## 16. v0.28 fact seed reconciliation (tombstones)

v0.27 could publish verified facts into the bank, but a fact that later became
invalidated, superseded, expired or removed left its seeded document behind
forever — a stale-trap with a provenance marker. v0.28 adds explicit
reconciliation; it still does not run on any turn.

- **Durable local seed state (`lib/facts/seed-state.js`).** Reconciliation needs
  to know which documents this machine published, for which fact and revision.
  `seed-state@1` stores per-bank entries `{factId, documentId, revision,
  statusAtSeed, contentHash, seededAt, updatedAt}` — an allow-list, so claim,
  evidence or credential text can never be persisted. Bounds are 50 banks /
  2000 entries with deterministic oldest-first pruning; writes are atomic
  temp+fsync+rename with mode 0600 on POSIX and never throw. Reads are
  all-or-nothing: a missing file is empty with no error, while corrupt JSON,
  wrong schema, unknown fields, invalid entries or permission errors return
  **empty banks plus an error**, never a partially trusted set. That is what
  disables deletions when bookkeeping is damaged.
- **Planning (`planFactSeed`) and reconciliation (`reconcileFactSeeds`).** The
  plan is deterministic: a fact that is new, has a new revision, renders to a
  different content hash, or maps to a different document id → upsert; the same
  revision/hash/id → unchanged; a tracked entry whose fact is missing or whose
  status is no longer in the selected seedable set → removal
  (`fact-missing`, `status-invalidated`, …). With no state, there are no
  removals. Dry-run plans only: zero HTTP and zero state writes. A real run
  upserts one document per changed fact (so failures map to entries), then
  deletes only when the upsert phase is fully clean; a successful upsert records
  state, a failed upsert records nothing, and a failed delete keeps its entry
  for a retry. A DELETE returning 404 is treated as a failure, not “already
  gone”, because the backend contract is not assumed. Failures are values, not
  exceptions.
- **Surfaces.** The `hindsight_fact` tool gains `mode: 'upsert'|'reconcile'`
  (default `upsert`, so v0.27 callers are unchanged); the explicit
  `/hindsight facts seed` command defaults to `reconcile`. Both journal
  `fact_seed_reconcile` (bank, counts, bytes, dryRun, no claims) or the
  unchanged `fact_seed_ok`/`fact_seed_failed` rows. `/hindsight facts
  seed-status [--json]` reads the local state for the current bank and lists
  tracked entries/document ids without contacting the server. `status` adds
  journal-derived `seeded`/`removed`/`seed failed` counters — activity trace,
  not state truth; `seed-status` is the state view.
- **Honest limits.** Reconciliation is explicit-only: invalidation without a
  later re-seed leaves the document in place. State pruning can drop the oldest
  tombstones beyond 2000 managed facts, after which those documents fall outside
  reconciliation. Deletes depend on `DELETE /documents/:id` semantics and a 404
  is retried rather than ignored; one POST per changed fact is slower than the
  v0.27 batch path but gives precise failure attribution. The state file is local
  bookkeeping, not proof that the backend content matches it, and P3 still
  decides whether seeded facts help at all.

## 17. v0.29 outcome attribution (observational)

The decision trace records what the governor chose, but the plugin never sees
whether the task succeeded, so the rows were only inspectable, never attributable
to an eval result. v0.29 closes that loop for observation — not for causal or
counterfactual claims.

- **Capture.** `eval/agents/openai-compatible.mjs` applies the plugin in-process
  and creates one session per attempt (`eval-<timestamp>`). v0.29 returns that
  `sessionId` in the agent JSON. `eval/ab.mjs --trace-dir <dir>` resolves and
  creates one directory per experiment, sets `HINDSIGHT_TUNER_TRACE_DIR` for the
  attempt and its check, parses the session id from stdout, and copies it onto
  the attempt outcome. `eval/harness.mjs#buildRow` adds `sessionId` only when it
  matches the safe `^eval-…` shape (bounded), so reports without capture are
  byte-identical. The report carries
  `trace: {dir, env, captureErrors}`; a missing id or an unusable trace
  directory never fails a run — attempts are counted instead. Capture only
  works for the in-process preset: the default `claude` CLI has no session id,
  and `--trace-dir` then yields unjoined rows rather than an error.
- **Join (`eval/outcomes.mjs`).** The CLI loads traces from the directory
  (rotated `decisions.jsonl.1` first, then `decisions.jsonl`, 1 MB per segment,
  newest N, torn/malformed lines counted and skipped), validates each with
  `validateDecisionTrace`, and indexes them by `sessionId`. A row joins only when
  its session has **exactly one** trace; several traces are reported as
  ambiguous and never resolved by an arbitrary pick, and rows without a session
  id are listed as unjoined. Inputs are never mutated and the tool never writes
  to the trace store.
- **Summarise.** Groups are arm → action (optionally split by view presence):
  `n`, `successRate`, average attempts/tokens/cost/duration, plus coverage notes
  for unjoined, ambiguous and missing-trace rows. Numbers are rounded
  deterministically. The output schema is
  `dsh-hindsight-tuner/outcomes@1` with
  `counterfactual:false` and caveats
  `observational`, `propensity-fixed-one`, `no-randomization` — this is a
  descriptive table, not an effect estimate and not a promotion gate.
- **Data and retention.** Trace files are content-free by construction
  (`outcome:null`, no prompt/claim text). The eval-created trace directory is
  intentional evidence and is not cleaned up by `eval/ab.mjs`; if it lives
  inside the throwaway isolated DSH_HOME it disappears with that home. Only the
  active file and one `.1` rotation are readable, so very long experiments need
  a larger rotation budget in a future version. A session with multiple traces
  (multi-turn or same-millisecond id collision) is conservatively excluded from
  grouped statistics.

Honest limits: fixed propensity and deterministic policy mean the grouping
cannot identify off-policy effects, cannot replace randomization, and must not be
used to promote a policy; default agent paths emit no session id; the join is
only as complete as trace capture; duplicate sessions reduce coverage rather than
being guessed; and no gate or default retrieval decision changed in this release.

## 18. v0.30 trace durability and evidence coverage

v0.29 could join traces to outcomes, but the writer kept only one 1 MB rotated
segment: a real multi-arm eval run produces more traces than that and silently
lost the oldest evidence. v0.30 makes retention and loading bounded but explicit,
without changing any decision, gate, or observational caveat.

- **Bounded multi-segment retention (`lib/observability/trace.js`).**
  `createDecisionTraceWriter` now keeps the active `decisions.jsonl` plus
  `maxSegments` rotated segments (`DEFAULT_TRACE_MAX_SEGMENTS=5`,
  `MAX_TRACE_SEGMENTS=10`, internal writer option, no config key). Rotation
  deletes `.maxSegments`, shifts `.maxSegments-1 → .maxSegments` … `.1 → .2`,
  then active → `.1`, so disk use is bounded at about `maxSegments × 1 MB`
  (~5 MB default, ≤10 MB at the clamp). Moves are rename-first with a Windows
  unlink+retry fallback; a failed move never throws or drops the active rows
  (the next flush retries). `writer.read({limit})` reads segments oldest-first
  (`.maxSegments … .1`, then active) under a bounded byte budget and returns the
  newest `limit` rows.
- **Crash window.** A crash during a shift can lose one older rotated segment;
  acknowledged rows in the active file are never dropped, and a torn trailing
  line is ignored by readers rather than failing the load.
- **Coverage-aware loading (`eval/outcomes.mjs`).**
  `loadDecisionTraces` discovers the active file plus `.1`…`.9` (gaps
  tolerated), reads oldest-first (`.9 → .1 → active`), caps each segment at
  1 MB and the whole read at 10 MB, and keeps the newest contiguous window
  because `limit` is newest-N. It returns additive
  `segments: {read, available, truncated}`; `truncated` is true when any present
  segment was not read or a segment tail was cut, and the CLI warns on stderr
  rather than silently shrinking the join. `summarizeOutcomes` reports a
  `traces {loaded, segments, skippedLines}` coverage block, so an outcomes
  report states how complete its trace evidence was.
- **Session ids.** The in-process eval agent now appends a random 3-byte hex
  suffix (`eval-<ms>-<hex>`), removing the same-millisecond collision that made
  two attempts' traces ambiguous; multi-turn sessions can still produce
  multiple traces and remain explicitly ambiguous rather than guessed.
- **Honest limits.** Retention is a bounded recent-evidence window, not an
  archive: old traces are evicted by design. The writer allows up to ten
  segments internally while the outcomes loader reads at most nine, so a custom
  writer with `maxSegments: 10` can create a `.10` the loader ignores; the
  shipped default is five, so this cannot occur without an internal option.
  Budget truncation drops the oldest traces first (newest kept) and is surfaced
  in `segments`/stderr. No gate, scoring, join semantics or `counterfactual:false`
  claim changed; a larger trace window does not make observational data causal.

## 19. v0.31 trace retention controls and storage visibility

v0.30 bounded decision-trace retention at five rotated segments, but that bound
was an internal writer option: an operator could neither raise retention for a
long experiment nor see how full the store was. v0.31 exposes one precise knob
and one read-only observation; it does not change any decision or default.

- **Config (`decisionTraceSegments`).** Integer 1..10, default 5 (imported from
  the writer's `DEFAULT_TRACE_MAX_SEGMENTS`, not duplicated), env pin
  `HINDSIGHT_TUNER_DECISION_TRACE_SEGMENTS`. It flows through
  `TUNER_ENV_KEYS`, `normalizeConfig` (raw values are preserved so validation
  can report them), `validateSettings` (`expected an integer between 1 and 10`),
  `apply()` (invalid values reset to 5), and `CONFIG_RULES` (precise `integer`
  kind with min/max). The governor passes it as the writer's `maxSegments`;
  absent means the writer default, so older settings objects behave exactly as
  before. The field is not shipped in the bundled config row (default applies)
  and only the segment count is configurable: the 1 MB per-segment threshold
  stays an internal constant so disk use is always `segments × 1 MB`.
- **Storage visibility (`status`).** `lib/observability/trace.js` exports
  `traceDirectory()` (env override > tuner dir) and
  `summarizeTraceStorage({dir, maxSegments})`, which stats the active
  `decisions.jsonl` plus rotated `.1..N` and returns segment count, byte totals
  and newest mtime without parsing rows or reading content. `buildStatus` adds
  an additive `trace` block (`enabled` from `decisionTrace`, the configured
  retention bound and the storage summary); `formatStatus` renders one 8-char
  aligned line only when storage is non-empty:
  `trace    2 segment(s) · 1.5 KB (max 5) · <dir>`. Absent/empty storage leaves
  the old human output byte-identical; the JSON block is additive and the full
  path stays in JSON while the human line is bounded/sanitized.
- **Honest limits.** Retention is still a bounded recent-evidence window, not an
  archive; raising `decisionTraceSegments` raises the disk bound linearly.
  `status` reports filesystem facts (files exist, sizes, mtimes) — it does not
  prove rows are valid, cannot tell a torn segment from a good one, and its
  `newestMtime` is a file timestamp, not the last trace event. Trace storage is
  per DSH_HOME and the status summary never writes. Invalid config resets to 5;
  a host that bypasses normalization can still pass a larger value, which the
  writer clamps to 10. No gate, scoring, join semantics or
  `counterfactual:false` claim changed.

## 20. v0.32 P3 protocol harness and seed scope safety

P3 could not start without hand-building an oracle fact set, and the registry is
shared per DSH_HOME while a bank belongs to one project — an explicit seed could
therefore publish another project's verified claims into the current bank. v0.32
makes A4 setup reproducible offline and makes that contamination visibly
refused. Neither change promotes facts into model context or alters any gate.

- **Oracle file and harness (`eval/p3.mjs`).** The oracle file is
  `p3-oracle-facts@1`: `{schema, facts:[{type, claim, scope:{projectId,
  branch?, taskId?, tenantId?}, evidenceRefs:[{type, uri, contentHash?,
  commitSha?, result?}]}]}` with strict allow-listed keys, bounded to 500 facts,
  8 refs each and 2 MiB. The harness creates a **temp file fact store**
  (`createFileFactStore({dir})`), adds every fact, promotes it with the default
  validator registry and `{cwd: repo, headSha}`, and returns counts
  (total/verified/unverified/quarantined/invalid/duplicate), fact ids and
  claim-free reason codes. `runP3Protocol` then offers optional seeding of
  `verified` facts only via `seedVerifiedFacts` with tags
  `source:fact,p3-oracle,harness:eval`; a `--dry-run` plans document ids with
  zero HTTP, a missing `--seed-bank` performs no HTTP at all, and the target URL
  must be loopback. The report `p3-report@1` carries counts, project ids and
  the seed outcome with caveats (`verified-only`,
  `observational-p3-still-required`) — never a claim or evidence body. Multi-
  project oracle sets are refused for seeding unless
  `--allow-multiple-projects` is explicit; the temp registry is always removed.
- **Scope guard (`summarizeSeedScopes` + tool/command).** Facts carry a
  `scope.projectId`, and the registry is shared. Before a dry-run, upsert or
  reconcile — and before any seed-state read or HTTP — `hindsight_fact
  action="seed"` and `/hindsight facts seed` summarize the seedable facts by
  project. If more than one distinct project id is present, the operation is
  refused with up to five sanitized `id (count)` pairs (never claims), journals
  `fact_seed_scope_refused` with `{bank, multiProject, projectCount}`, and
  performs no I/O. The explicit bypass is `allProjects: true` (tool) or
  `--all-projects` (command); single-project registries are unchanged. This is
  a gate, not a per-project filter: an accepted seed still publishes every
  selected fact. Reconcile inherits the same guard, so a multi-project registry
  cannot silently delete or publish across banks.
- **Honest limits.** The default validators are reference checks
  (user-confirmation checks a reference exists, test-result is recorded and
  never executed, file evidence is a content hash), so the harness proves an
  artifact set, not that the facts are true or beneficial. The temp registry is
  deliberately isolated: it does not install facts in the live profile, and
  persistence remains the explicit tool/command path. Duplicate oracle
  identities are the registry's claim/type/scope dedupe (`duplicate`), not
  explicit ids. The guard is project-level only (tenant/branch/task differences
  do not count as separate projects), and an accepted seed through the bypass is
  intentional cross-project publishing. A seed-failure string may carry backend
  transport text, never the oracle's claim/evidence text. P3 still requires the
  real gated A4/A5 runs with frozen fingerprints; nothing here is evidence of
  benefit, and no retrieval/governance default changed.

## 21. v0.33 scope-aware facts: filtered seeding and branch validity

The v0.32 guard refused multi-project seeding, but the only alternative was the
whole-registry `allProjects` bypass — there was no way to publish one project's
facts from a shared registry. Separately, the fact model stored
`scope.branch` but validity ignored it. v0.33 closes both gaps read-safely; no
retrieval, gate or model behavior changed.

- **Exact-match scope filter (`lib/facts/seed.js`).** `matchesFactScope(fact,
  scope)` and an optional `scope` object (`tenantId/projectId/branch/taskId`)
  now flow through `selectSeedableFacts`, `planFactSeed`, `seedVerifiedFacts`
  and `reconcileFactSeeds`. Supplied keys are trimmed and must match the fact
  scope exactly; undefined/empty keys are ignored and an empty filter matches
  all. Non-matching selected-status facts are reported as `scope-mismatch`
  (`skippedByScope`/`skipped.byScope`); a scoped plan/reconcile echoes the
  normalized filter. This is a query, not automatic resolution: it does not
  infer the current project/branch, does not inherit from a parent scope, and
  `{branch:'main'}` intentionally matches every project's main branch.
- **Scoped reconcile safety.** Seed state deliberately does not store scope, so
  a filtered reconcile cannot prove that an out-of-scope or missing tracked
  entry belongs to the filtered scope. It therefore removes a tracked document
  only when the fact still exists, matches the filter, and its status is no
  longer selected; out-of-scope/missing trackers are preserved and reported as
  `deferredRemovals` (a safety count, not a stale-document count) until an
  unfiltered reconcile runs. State write keeps deferred entries. Without a
  filter, removal behavior is byte-identical to v0.28–v0.32.
- **Tool and command surfaces.** `hindsight_fact action="seed"` gains an
  optional `scope` object (strict keys/strings, empty = no filter); the
  multi-project guard refuses only when no scope filter and no `allProjects:
  true` is supplied. `/hindsight facts seed --project <id>` passes
  `scope:{projectId}`. An explicit scope does not need the bypass; the bypass
  still exists and, if both are given, the filter applies. Journals record only
  `scopeFilterKeys`/`projectCount` — never a claim.
- **Branch-aware validity (`lib/git-fs.js` +
  `lib/facts/invalidation.js`).** `resolveGitBranchFs(cwd)` reads
  `<gitDir>/HEAD` directly (no child process, no writes, never throws; detached
  HEAD/non-repo → null; an unborn branch reports its checked-out name as
  documented). `evaluateValidity` probes the branch once per batch
  (`context.branch` injectable as string or function) and, for a fact with a
  non-empty `scope.branch`, returns `unknown` with
  `scope-branch-mismatch (scoped to <branch>)` on a known different branch, or
  `unknown` with `git branch unavailable ...` when the branch cannot be known
  (detached/non-repo). Matching branch and unscoped facts keep pre-v0.33
  semantics exactly; expiry and terminal invalidated/superseded keep
  precedence. The report gains an additive `branch` field. This is read-only:
  no fact status is written, and a branch switch is not treated as refutation.
- **Honest limits.** Scope matching is exact per supplied field (no globbing or
  hierarchy); filtered reconciles defer out-of-scope/missing tombstones
  indefinitely without an unfiltered run; task/tenant scopes are caller
  metadata (nothing verifies them); branch names are case-sensitive and a
  branch rename reads as a mismatch → `unknown` until re-scoped; a foreign
  `GIT_DIR` is honored by the filesystem probe; a branch-scoped fact becomes
  `unknown` on detached HEAD even if its evidence would otherwise validate;
  unscoped facts are unchanged. No retrieval/governance default changed and no
  gate applies to validity.

## 22. v0.34 P3 A5 raw baseline and scoped fact inspection

A4 (verified facts) is reproducible from an oracle file, but A5 still required
hand-built raw documents, so the P3 contrast was not reproducible from the same
source. Scoped seeding existed, but an operator could not inspect which facts
belong to a scope. v0.34 closes both, without changing any default turn.

- **Raw baseline (`eval/p3.mjs --mode raw`).** The same oracle file drives a
  second mode: each fact is rendered as a plain markdown document (claim, type,
  scope, evidence metadata, an explicit “unverified raw baseline … not a
  captured session fact” marker) with **no `[[fact:` anchor, no `fact-seed@1`
  envelope, and anchor-like claim/URI text defanged**, then seeded as one
  `retainMemories` batch with fixed tags `source:raw-facts`, `p3-a5`,
  `harness:eval`. Document ids are deterministic `rawdoc-` + the registry-derived
  fact id, so a repeat run upserts; duplicate claims get ordered collision
  suffixes. No temp registry/validators are created; `--repo` is ignored (with
  a warning), `--dry-run` plans ids with zero HTTP, loopback is required, seed
  failures return in the report, and the same multi-project refusal applies. The
  report keeps `p3-report@1` additively: `mode`, `raw {total, documentIds,
  bytes}`, `facts:null` in raw mode, and caveats `synthetic-raw-baseline` +
  `observational-p3-still-required`; verified mode keeps its counts and
  `verified-only` caveat. Claim/evidence text never enters the report.
- **Scoped inspection.** `hindsight_fact action="list"`/`"get"` accept the
  v0.33 exact `scope` object (strict keys/strings, trimmed, empty = no filter)
  and filter with `matchesFactScope` after status/type filtering. A filtered
  list header says `Facts (matched/total) · scope <key=value> · path`; an
  out-of-scope `get` returns `No fact <id> in scope.` without echoing the
  record. `/hindsight facts list --project <id>` exposes the same filter
  read-only. No writes, HTTP or journal rows.
- **Honest limits.** Raw mode is a **synthetic controlled baseline** built from
  the oracle's claims with verification and anchors removed; it is not a
  captured A5 session and does not replace one. A4 seeds only verified facts
  while raw A5 seeds every oracle fact by design — that difference is the P3
  variable, stated in the report. Deterministic ids depend on oracle order for
  duplicate-claim collision suffixes; a backend seed error string may appear in
  `seed.error` (transport text only, never oracle claims). Scope inspection is
  exact-match and read-only, so it cannot infer a current scope. Real gated
  A4/A5 runs with frozen fingerprints and the promotion gate remain required;
  no retrieval, gate or model default changed.

## 23. v0.35 fact-registry headroom and scope stats

The Fact Registry is deliberately bounded (500 facts / 2 MiB), but an operator
could only discover pressure by hitting a refused write; status showed injection
health, not the registry that supplies provenance. v0.35 adds claim-free
aggregate reporting, no pruning and no writes.

- **Reporting (`lib/facts/reporting.js`).** `summarizeFactRegistry()` accepts a
  registry snapshot, a facts map, an array or one record and returns
  `fact-stats@1` with `total`, zero-filled `byStatus`/`byType`, `verified`,
  `terminal` (superseded+invalidated), `unverified`/`candidate`/`quarantined`,
  `multiProject`/`projectCount`, top-ten `projects` rows
  `{projectId,count,verified}` plus `projectsOmitted`, echoed `branch`,
  `maxFacts`, `headroom` and `nearLimit` (`total >= ceil(maxFacts × ratio)`,
  default 80% of 500). It reads only fact id/status/type/`scope.projectId` —
  claim text, evidence refs, URIs and reasons are never touched (trap-getter
  tested) — and malformed input produces bounded `errors` instead of throwing.
  `summarizeSeedStateForBank()` adds local `{tracked, updatedAt, statuses}` (or
  a zero shape for absent/corrupt state), and `formatFactRegistryStats()`
  renders claim-free text.
- **Surfaces.** `hindsight_fact action="stats"` (text) and
  `/hindsight facts stats [--json]` (stats + seed summary + path) are read-only,
  make no HTTP call and journal nothing; `status` carries an additive `facts`
  block (`{registry, seed}`) and `formatStatusFacts()` prints one aligned line
  only when the registry or seed bookkeeping is non-empty, e.g.
  `facts    2/500 · 2 verified · 2 project(s) · headroom 498 · seed 1`. A
  corrupt registry suppresses the block rather than failing status; status
  output without facts is unchanged.
- **Honest limits.** These are aggregates of the local registry file and local
  seed-state bookkeeping — not proof of backend content and not a verification
  of facts. Nothing is pruned automatically: `superseded`/`invalidated` facts
  still occupy capacity (that is what terminal debt means), so a near-limit
  warning asks for explicit operator cleanup, not background deletion. Project
  rows are capped at ten with an omitted count, project count ignores invalid
  scopes while total/headroom count every valid record, and `nearLimit` uses a
  ceiling (exactly 80% of 500 is "near"). No retrieval, gate or model default
  changed.

## 24. v0.36 claim-bound artifact evidence

The Fact Registry's promotion policy has always named `runtime-trace` for
`experience` facts and `formal-proof` for `decision` facts, but both evidence
types were reported unimplemented: a fact using them could never promote.
v0.36 makes the policy executable with a narrow, honest trust model.

- **Strict envelopes.** A `runtime-trace` ref points at a repo JSON artifact
  `{schema:'dsh-hindsight-tuner/runtime-trace@1', claimHash:<64 hex>,
  outcome:'pass'|'fail', capturedAt:<ISO-8601>, headSha?:<40|64 hex>,
  summary?:<=500 chars}`; a `formal-proof` ref points at
  `{schema:'dsh-hindsight-tuner/formal-proof@1', claimHash, result:'pass'|'fail',
  checkedAt:<ISO-8601>, checker?:<=200 chars, summary?:<=500 chars}`. Unknown
  keys, wrong schemas, bad types/timestamps and overlong optional fields are
  malformed; the ref must carry a repo-relative `uri` and the sha256
  `contentHash` of the exact bytes. `commitSha` pinning is deliberately
  unsupported (returns `unknown`) because these validators read the workspace,
  not a historical tree.
- **What a pass means.** The artifact file is inside the validation cwd (realpath
  containment, symlink escape rejected), is a regular file within
  `maxArtifactBytes` (256 KiB default, 5 MiB hard cap), its byte hash matches,
  it parses as UTF-8 JSON, its envelope is strict and within bounds, its
  `claimHash` equals `claimHash(fact.claim)` (NFKC + whitespace normalization),
  and the recorded `outcome`/`result` is `pass`. Hash or claim mismatch, a
  recorded `fail`, and unsafe paths are `fail`; missing hashes/files,
  unreadable/oversized artifacts, malformed envelopes and unsupported
  commit-pinned refs are `unknown`. Results are bounded and never echo claim
  text or artifact bodies; validation never executes a command, replays a trace
  or invokes a checker.
- **Recorder (`scripts/record-artifact.mjs`).** Produces a strict artifact from
  a claim and a result, computing the normalized `claimHash`, with optional
  `--head-sha` (runtime-trace only), `--summary` (≤500) and `--checker`
  (formal-proof only, ≤200). It writes atomically (temp+rename, refuses
  overwrite without `--force`, requires an existing parent), prints the
  `contentHash` ready for the evidence ref, and never echoes the claim. The
  generated artifact passes the validators end-to-end (tested through a real
  registry promotion).
- **Promotion and coverage.** Both validators are in the default registry;
  `coverageGaps()` now reports every evidence type implemented, and the
  existing policy unlocks `experience` via a passing runtime-trace and
  `decision` via a passing formal-proof (`preference`/`convention` etc. are
  unchanged). `UNIMPLEMENTED_EVIDENCE_TYPES` remains exported as an empty list
  for compatibility; a dynamically unsupported ref still reports
  `no-validator`.
- **Honest limits.** This is **self-asserted** evidence: whoever runs the
  recorder chooses `pass`, and validation proves at-rest bytes + claim binding +
  a recorded outcome, never that a trace was produced by a real run or that a
  proof checker accepted it. There is no trace replay, no semantic checking, no
  commit pinning, and optional metadata is bounded but unverified. Promotion is
  still evidence-consistency, not truth; P3 still decides whether fact
  governance helps, and no retrieval/gate default changed.

## 25. v0.37 terminal-fact pruning

The registry is capped at 500 facts, and v0.35 exposes headroom/terminal debt,
but there was no way to free capacity: superseded and invalidated facts
accumulate forever. v0.37 adds an explicit, terminal-only prune with safe
defaults; it does not prune automatically and does not touch memory context.

- **Plan (`lib/facts/pruning.js`).** `fact-prune-plan@1` accepts a snapshot/map/
  array/single record and computes candidates from the local registry: only
  `superseded`/`invalidated` statuses are eligible (any other status is
  rejected), age comes from `updatedAt` with a `createdAt` fallback and must be
  at least `olderThanDays` old (default 30; `0` = any past age; missing or
  future timestamps are never pruned), and a candidate named in another
  **retained** fact's `supersedes` chain is protected (transitively; protection
  also accounts for facts kept by the `limit` bound, so no retained supersede
  edge can dangle). Ordering is deterministic fact-id sort and `limit` is
  bounded at 200. The planner reads only id/status/supersedes/timestamps —
  claim and evidence text are never touched — and malformed input yields
  bounded errors instead of throwing. `formatFactPruneReport()` renders
  claim-free plan/removal text.
- **Registry (`registry.prune`).** `dryRun: true` is the default and writes
  nothing. A real run re-plans inside `store.mutate()` (lock + race-safe),
  deletes only the planned candidate ids, bumps the revision and emits one
  `fact_pruned {count}` event only when something was removed; a no-op returns
  the store's "no change" signal so the revision and file stay untouched.
- **Surfaces.** `hindsight_fact action="prune"` accepts `olderThanDays`
  (0..3650, default 30), terminal-only `statuses`, `limit` (1..200, default
  100), `dryRun` and `confirm`; it applies only when `confirm === true` and
  `dryRun !== true`, otherwise it returns the plan. `/hindsight facts prune`
  mirrors that: `--days N`, `--confirm`, `--dry-run` and `--json`; without
  `--confirm` it is read-only and tells the operator how to apply. Both are
  local-only (no HTTP) and journal only the count on a real removal, never a
  claim.
- **Interaction with seeded memory.** Pruning removes registry records only:
  already-seeded Hindsight documents and local seed-state entries are not
  deleted. If the bank should follow the registry, run the seed reconcile
  (`/hindsight facts seed`) afterwards; a filtered reconcile may defer
  out-of-scope/missing trackers as documented in §21.
- **Honest limits.** Deletion is irreversible and explicit-confirm only; no
  background/scheduled pruning exists. Protection is conservative, so a run may
  delete fewer than eligible and `droppedByLimit` can be non-zero. Facts with
  missing/future timestamps are unprunable (age cannot be proven); an empty
  `statuses` list falls back to both terminal statuses. Pruning does not
  validate that a terminal status was correct and does not affect retrieval,
  gates or model defaults.

## 26. v0.38 trace ↔ view-journal evidence integrity

Decision traces identify a delivered view, but the offline outcome join only
checked that a trace existed: it never verified that the governor's journal
recorded delivering that view. v0.38 adds a bounded, read-only cross-check so a
P1/P2 join can report whether its trace evidence is corroborated at the record
level.

- **Journal source (`lib/observability/trace-audit.js`).** The governor writes
  one `memory_view` row per governed turn
  (`{event:'memory_view', session, viewId, mode, tokens, hash:<prefix>,
  sequence, ts}`). `readMemoryViewRows()` tail-reads one journal (newest ≤5000
  lines / ≤1 MB, ≤10 errors), drops a torn head line, skips malformed/foreign
  rows with bounded errors, strictly validates `session`/UUID `viewId`/`mode`
  (`full|delta|reentry`)/non-negative `tokens`/hex `hash`/`sequence`/ISO `ts`,
  and returns normalized rows. It never copies content-like keys, never writes
  and never throws; a missing, unreadable or non-regular journal (a directory,
  device or socket) is an actionable `ok:false` — the stat check comes first
  because a Windows directory reports size 0 and would otherwise tail-read as
  an empty success.
- **Cross-check (`trace-view-audit@1`).** `auditTracesAgainstViews()` classifies
  every loaded trace: no `deliveredViewId`/invalid id → `unverifiable`; exact
  `viewId`+`sessionId` → `matched` (extra identical rows flag
  `duplicateViews`); the view id recorded only under another session →
  `sessionMismatch`; absent from the inspected tail → `missing`. Counters cover
  all traces; `details` (ids only) is capped at 200. `formatTraceAudit()` prints
  aggregate counts.
- **Outcome integration.** `eval/outcomes.mjs --journal <path>` audits the
  traces actually loaded for the join and adds additive
  `viewIntegrity {checked,matched,missing,sessionMismatch,unverifiable,
  duplicateViews}`, a `views verified M/N (missing X, session mismatch Y,
  unverifiable Z)` line and aggregate-only stderr warnings. Omitting the flag
  keeps previous text output and adds `viewIntegrity:null`. A bad/missing
  journal path exits 1 (the requested check cannot run); an empty journal is a
  valid `0/0` with a warning and exit 0. No trace/view ids or content are
  printed.
- **Honest limits.** This compares **two local record-only sources** written by
  the same process: a match means the plugin journaled that session+view, not
  that the backend delivered it or the model used it, so it cannot prove
  delivery. `missing`/`sessionMismatch` are not tampering evidence — journaling
  can be disabled, rotated past the inspected tail, or unflushed at process
  exit. Coverage is tail-relative and one-file only (no rotated-segment
  concatenation), `duplicateViews` counts traces whose view id appeared more
  than once (not double delivery), and the audit does not change
  `counterfactual:false` or any gate/model default.

## 27. v0.39 seed bookkeeping integrity

Seed-state is the local record that lets reconcile delete only documents this
machine published. v0.37 pruning can remove a factual record while its seed
entry survives, and a fact can stop being verified without its entry changing —
so a "tracked N documents" line could look healthy even when reconcile would
tombstone or delete some of them. v0.39 exposes that drift without touching the
bank.

- **Summary (`lib/facts/reporting.js`).** `summarizeSeedOrphans(state, bankId,
  factsSource)` accepts a full seed-state read, a bank state (entries object or
  array) or corrupt/absent state, plus a registry snapshot/map/array/record. It
  returns `{tracked, live, orphaned, degraded, orphanedIds, degradedIds,
  errors}`: `orphaned` = tracked fact id absent from the registry (e.g. pruned);
  `degraded` = present but `status !== 'verified'` (reconcile would tombstone,
  including terminal facts); `live` includes degraded. IDs are sorted and capped
  at 20, counts are complete, malformed input returns zeros with bounded errors
  instead of throwing, and only seed `factId` + fact `factId`/`status` are read
  (claim/evidence/document id/content hash never touched).
- **Surfaces.** `hindsight_fact action="stats"`, `/hindsight facts stats`, and
  `/hindsight facts seed-status` append ` · N orphaned · M degraded` only when
  either count is non-zero; `seed-status` additionally hints at
  `/hindsight facts seed --dry-run` for reconcile preview. `seed-status --json`
  and stats JSON carry the counts plus bounded id lists. `status` builds the
  same counters from the snapshot it already loads and renders
  `seed N (X orphaned[, Y degraded])`; with zero drift every previous line is
  byte-identical.
- **Honest limits.** This is **local bookkeeping, not bank truth**: a live
  entry does not prove the seeded document still exists, and an orphan does not
  prove the bank document is gone (the state can be stale, partially written or
  from another machine/profile). Nothing is cleaned automatically; reconcile
  (`/hindsight facts seed`) is the explicit action that tombstones/deletes, and
  it remains bounded by its own scope/state rules. The counters overlap by
  design (`live = tracked − orphaned`, degraded ⊆ live), duplicate seed entries
  are deduped by fact id, and no claim text is read or printed.
- **Inherited repair.** `buildCodebaseSurvey()`'s `maxSymbolFiles` default was
  raised 48 → 64: v0.37's committed `lib/facts/pruning.js` pushed the repo past
  the old cap, dropping `lib/view.js` from the checked-in survey and failing the
  smoke assertion. The intent of the cap is "every current lib module"; 64
  restores it with headroom (survey markdown 18.9k under the fixed 20k cap).

## 28. v0.40 P3 post-seed verification

`eval/p3.mjs` used to report "published N document(s)" from the retain response
alone. A retain success means the backend accepted the request, not that the
documents are listable: ingestion is asynchronous, a batch can be dropped, or a
misconfigured bank can accept documents elsewhere. An A4/A5 run could therefore
start against a half-seeded bank and silently measure the wrong thing.

- **Verification (`eval/seed-verify.mjs`).** `p3-seed-verify@1` lists the target
  bank through an injected `listDocuments({limit, offset})`, collects document
  ids across at most 5 pages × 200 per attempt, and retries up to 3 times with a
  300 ms backoff (all bounds injectable for tests; sleeps injectable). Success
  requires **every** expected id to be listed; the result carries
  `checked/found/missing/attempts/totalListed/pages/errors`, sorts and caps
  missing ids at 20, clips errors, and never throws. It reads document ids only
  — never content, previews, tags or claim text — and writes nothing.
- **P3 integration.** After a successful non-dry seed in both verified and raw
  modes, the harness attaches `seed.verify` (null for no seed/dry-run/skipped),
  `seed.verified`, and sets `seed.ok = publishOk && verify.ok`. A failed
  read-back adds the `seed-not-verified` caveat, distinguishes publish failure
  from read-back failure in `seed.error`, and makes the CLI exit 1; the report's
  seed line prints `published … read-back verified N/N` only on success.
  `--no-verify-seed` skips the listing, records `seed.verify:null`/`verified:
  false`, warns on stderr, and leaves the publish explicitly unverified; dry
  runs never list. Verification performs read-only HTTP only when a real seed
  ran.
- **Honest limits.** A pass proves the bank's **document listing** returns every
  reported id: metadata existence, not body/content correctness, embedding
  state, retrieval quality, or that A4/A5 memory helps. Eventual consistency is
  covered only inside the bounded retry window; a permanent listing failure or
  a very large bank outside the page cap is reported as failure rather than
  guessed. The check adds no writes, no model calls and no gate; a verified
  seed remains a precondition for a clean P3 run, not evidence of benefit.

## 29. v0.41 offline eval rehearsal

Every P1/P2 harness layer could regress while unit tests and `--dry-run` stayed
green, because a real run needs a model and user-prepared fixtures. v0.41 adds a
real subprocess rehearsal that proves the plumbing without touching either.

- **Fixture (`eval/rehearsal.mjs`).** Creates a scratch git repository, writes a
  two-task set (categories `convention`/`no-memory`) whose deterministic check
  only asks whether the mock agent's file exists, then invokes the real
  `eval/ab.mjs` with `--no-isolate --repeats 1 --attempts 1 --arms A0
  --agent-command "['node','eval/agents/mock.mjs']" --report … --json`. It sets
  scratch `HOME`/`DSH_HOME` and a closed loopback `HINDSIGHT_API_URL`, uses no
  network, and removes the scratch directory unless `--keep`.
- **Mock agent (`eval/agents/mock.mjs`).** A deterministic subprocess that writes
  one designated file (`EVAL_MOCK_FILE`, default `done.txt`) and prints a
  Claude-shaped JSON result with token usage; it refuses to run unless
  `EVAL_MOCK_AGENT=1`, so it cannot be picked accidentally in a real
  experiment. It reads no prompt and executes no shell.
- **Validation.** The rehearsal parses the generated report and requires exactly
  the A0 arm, two tasks, two rows, zero failed rows, and captured agent token
  usage before reporting success; JSON/human output contains counts only. Tests
  cover default cleanup, `--keep`, CLI JSON/help/unknown options, and the mock
  agent's refusal/write contract.
- **Honest limits.** This proves task validation, cwd handling, prompt delivery,
  agent subprocess spawn, deterministic check execution, token capture, report
  rows and cleanup. It does **not** exercise Hindsight injection/recall (A0),
  decision traces, outcome joins, P1/P2 gates against a real agent, rubric
  scoring, or any memory benefit. A real P1/P2 run still needs prepared fixtures
  and a real model; a green rehearsal is a harness sanity check, not
  experimental evidence.

## 30. v0.42 multi-agent/project scope context

Fact scope (`projectId`, `branch`, `taskId`, `tenantId`) is deliberately
explicit: a wrong scope silently excludes facts from list/seed and can make a
multi-agent or multi-task setup look empty. v0.42 adds read-only discovery of
the *current* context so operators can see the exact identities instead of
guessing them.

- **Resolver (`lib/facts/scope-context.js`).** `fact-scope-context@1`:
  `resolveScopeContext({cwd, env, remoteUrl, gitFs})` returns
  `{projectId, projectSource, branch, taskId, tenantId, agentId, scope,
  scopeKey, errors}`. Project precedence is a valid
  `HINDSIGHT_TUNER_PROJECT_ID` (source `env`), else the `origin` git remote
  normalized (source `remote`), else null. `/hindsight facts scope [--json]`
  prints the advisory context, the fact-scope object (with `agentId` excluded)
  and counts of registry facts matching the project / exact scope; it never
  writes and never auto-fills a fact or seed.
- **Remote/branch reads.** The resolver is fs-only: it reads bounded
  `<gitDir>/config` + `<commonDir>/config` (worktree `gitdir:`/`commondir`
  honored) for remotes and `HEAD` for the branch; no `git` binary, shell,
  network, daemon or user profile write. `normalizeGitRemote` accepts
  scp/https/ssh/git forms and canonicalizes to `host/owner/repo` (host
  lowercased, path case/nested namespaces kept, credentials/ports/query/
  fragment/trailing `.git` stripped); local and `file:` URLs are rejected.
  Optional env vars `HINDSIGHT_TUNER_{TASK,TENANT,AGENT}_ID` are validated and
  bounded; invalid values warn (name only) and are ignored.
- **Honest limits.** This is a **suggestion, not registration or proof**: env
  variables can be stale or shared by every teammate in the same process, and a
  remote can be absent (projectId null). The same checkout therefore shares a
  project across agents unless task/tenant variables are set explicitly;
  `agentId` is context-only and never enters a fact scope; no automatic
  multi-agent isolation, branch protection or fact auto-fill exists. The
  config parser is not full git-config (no includes/insteadOf/worktree
  `config.worktree`, first URL per section, 256 KiB read cap); branch/task env
  IDs are capped at 200 code points while the fact model allows 256. Context
  counts are exact-match aggregates and never include claims.

## 31. Architecture upgrade record

The engineering scope of this upgrade cycle (v0.16 → v0.43) is recorded in
[docs/UPGRADE.md](UPGRADE.md): the completed layers and their tests, the explicit
honest boundaries, the completion criteria, and the remaining user/production
inputs (real P1/P2/P2R/P3 runs and a demand-gated v1.0 provider design). That
document is the baseline to consult before adding further runtime complexity;
code capability is not evidence that memory helps.

## 32. v0.43 opt-in current-scope application

v0.42 resolved the current repo/env scope but deliberately did not apply it.
v0.43 makes the handoff explicit: a caller can ask an operation to use the
resolved context, while the default and every write remain explicit.

- **Flag/argument.** `hindsight_fact` actions `add`, `list`, `get` and `seed`
  accept `useCurrentScope: true`; `/hindsight facts list` and
  `/hindsight facts seed` accept `--current-scope`. The resolved scope
  (`projectId` from env or normalized git remote, plus branch/task/tenant) is
  merged into the operation; explicitly supplied `scope` fields and `--project`
  win. `agentId` never enters a fact scope.
- **Required project.** Applying current scope requires a resolvable
  `projectId`; the tool/command refuses with an actionable message instead of
  silently listing all facts or writing an unscoped fact. `useCurrentScope`
  must be a boolean and is rejected otherwise. Off by default, nothing is
  filled/filtered implicitly; seed still requires an explicit publish action
  (dry-run supported) and permissions.
- **Honest limits.** The context can be stale (env variables are shared by every
  teammate in the same process; a checkout without a remote has no projectId),
  so this is convenience, not tenant isolation. It does not change seed's
  multi-project safety rules: the merged filter is still an exact scope filter,
  and explicit fields override discovery. No model/retrieval/gate change.

## 33. v0.44 sample model-runnable fixture pack

Real P1/P2 runs still require prepared fixture repositories, which meant the
harness could only be exercised with the mock rehearsal. v0.44 adds a small
sample generator so a real model/agent run can start immediately; it does not
replace the frozen protocol sets.

- **Generator (`eval/make-fixtures.mjs`).** `--out <dir> [--verify] [--force]
  [--json]` writes one git checkout for each preregistered category
  (`convention`, `needle`, `stale-trap`, `multi-turn`, `no-memory`), each with a
  small source tree, a deterministic failing check, fixed commit dates and a
  README. `--verify` copies every fixture to a scratch tree, applies the
  reference files and runs the check: a fixture is accepted only when the
  baseline fails and the reference passes, and generated repositories themselves
  remain unsolved. It also writes `tasks.json` with fixed `asOf` and
  `${DSH_EVAL_FIXTURE_ROOT}` cwd values.
- **Usage.** After generation, export `DSH_EVAL_FIXTURE_ROOT` and run
  `eval/ab.mjs` with a real agent preset; A3 still needs a prepared Hindsight
  bank/pages and memory is not magically populated by these fixtures.
- **Honest limits.** This is a **sample**, not the frozen screening/confirmation
  protocol set: one task per category, no preregistered sample size, no P1/P2
  gate conclusion. A run on it demonstrates the pipeline and can expose harness
  issues, but it is not evidence that memory helps or a basis for promoting a
  default. Real gates still require the frozen fixture sets, frozen fingerprints
  and the full category mix. The generator is offline/scratch-only and does not
  touch the user profile, Hindsight, the network or a bank.

## 34. v0.45 fixture-pack end-to-end proof

`--verify` in v0.44 proved each generated fixture's check individually, but not
that the generated pack actually runs through the P1/P2 harness as a task set.
v0.45 adds a deterministic, test-only solver and an integration check:

- **Solver (`eval/agents/fixture-solver.mjs`).** Env-gated by
  `EVAL_FIXTURE_SOLVER=1`; it identifies the generated fixture from cwd, writes
  only that fixture's static reference files and prints a minimal usage JSON. It
  refuses unknown cwds and without the gate; it is not a model substitute and
  must not be used for evidence.
- **Integration.** `test/make-fixtures.mjs` generates the pack, then runs the
  real `eval/ab.mjs` with `--arms A0 --no-isolate` and the solver as
  `--agent-command`, and requires five tasks/rows with every row passing. This
  exercises task loading, cwd handling, agent spawn, check execution, report
  rows and cleanup for generated fixtures.
- **Honest limits.** A green run proves the generated task set and harness
  wiring work; it proves nothing about a real model's ability, memory benefit or
  P1/P2 gates. The solver uses the generator's reference patches and is disabled
  by default. The pack remains a sample, not the frozen protocol set.

## 35. v0.46 randomized assignment planning (experimental P2R)

P1/P2 remain paired designs. A later P2R question may prefer one randomized arm
per task/repeat, but such a plan must be reproducible, balanced and auditable
before it can be used. v0.46 adds planning and validation, without claiming
causal identification.

- **Planner (`eval/assignment.mjs`).** `planAssignment({tasks, arms, seed,
  repeats})` produces `random-assignment@1`: category-stratified, deterministic
  (sha256-seeded shuffle), with one arm per task/repeat and per-category arm
  counts differing by at most one where the category size allows. It records
  `counterfactual:false`, arms, seed, repeat and per-category balance.
  `validateAssignment()` checks schema, completeness, duplicates, arm/repeat
  membership and balance; `assignmentLookup()` maps task/repeat to arm.
- **Harness hook.** `evaluate({...})` accepts an optional `shouldRun({task, arm,
  repeat})`; when it returns false the unit is skipped before a worktree/agent
  run. This is a general seam, not P2R-specific.
- **CLI.** `eval/ab.mjs --assignment <manifest>` validates the manifest against
  the task set/arms/repeats before any run, filters the matrix, records
  `assignment` metadata in the report/plan, and warns when combined with
  `--primary` (paired gates are not valid for this design). The planner CLI
  writes a frozen JSON manifest; no model/network is involved.
- **Honest limits.** This is a **plan**, not a causal estimator: no propensity
  scores, no counterfactual/off-policy numbers, no gate conclusions. Categories
  with fewer units than arms are necessarily uneven. Freeze the seed/manifest
  before running; a randomized P2R analysis still needs a preregistered
  estimator and the usual frozen fixtures/banks.

## 36a. One turn, end to end (hierarchy policy)

This is the shape the ~40 version notes below build up. Every step is opt-in:
with the default `retrievalPolicy: legacy` and `viewPolicy: truncate`, none of
it runs.

1. **Grain and plan** (0.72, 0.80): `planHierarchyRetrieval` reads the newest
   user message and picks `fact`, `summary` or `relation`, the channel order
   and the leaf-recall budget. A summary question reads pages first and halves
   the recall budget once that half is at least 400 tokens.
2. **Two altitudes, one deadline** (0.75, 0.74): the second channel only
   starts while the shared absolute deadline has at least 400 ms left.
3. **Pages channel** (0.75–0.98): search → `expandPageHits` (ancestors,
   children for a fact question or siblings for a summary/relation one, stale
   neighbours skipped, four additions) → hydrate → `retainExpandedPages`
   (an expanded page must share the hit's version and acl) → up to two related
   pages named by `关联：` (only if already in the tree, stale not read) →
   `annotateParentContext` → `composeHierarchySections` (path, an internal
   `命中：是` marker for a search hit, body headings demoted, a duplicate title
   heading dropped, frontmatter stripped).
4. **Recall channel** (0.75): the leaf facts, at the budget from step 1.
5. **Fusion** (0.75–0.97): sections split on `(pageId: …)`; a bullet hangs on
   the page it overlaps, directly under that page's heading; a sentence the
   page already contains is not repeated; everything that overlaps nothing
   stays under `未挂接证据`.
6. **View** (0.72–0.117): the governor strips internal markers, and when the
   payload does not fit it compiles a tree — grain weights, parent decay,
   graph and evidence components, child support, greedy selection, evidence
   admitted one line at a time by overlap, evidence rescued from pages that
   did not fit, and a compact footer when the annotation would otherwise cost
   a fact.
7. **Journal** (0.80, 0.95, 0.105, 0.108, 0.112, 0.114): `retrieval_policy`
   carries grain, channels, `recallBudget`, `attached`, `unattached` and
   `deduped`; `inject_view` carries `reasons`, `hits` and `evidence`; `status`
   prints one hierarchy line. A run can be attributed without reading code.

Every annotation this record adds is hierarchy-only. v0.119 pins that: the
legacy composer's output is asserted byte for byte.

## 36. v0.72 hierarchy-aware context assembly

The retrieval boundary does not move. Hindsight still embeds, recalls and stores.
`viewPolicy: hierarchy` (`lib/retrieval/hierarchy.js`, opt-in, default remains
`truncate`) is a context compiler in front of an already-retrieved recall:

- Every block becomes a node with parent, ancestors, children, path and level.
  An explicit node list (`parentId`, `relatedIds`, `version`, `acl`, and
  component scores in `[0, 1]`) bypasses the markdown parse.
- Query grain is lexical and deterministic: a relationship cue selects
  `relation`, a summary cue without a fact cue selects `summary`, everything
  else is `fact`. The four component weights live on the query
  (fact 0.7/0.1/0.1/0.1, summary 0.25/0.25/0.4/0.1, relation 0.35/0.15/0.15/0.35).
  Supplied similarities are used as-is. Otherwise each component is lexical
  overlap normalized inside the candidate set. That weighted sum is the
  stand-in for one multi-vector dot product. It is not an embedding and not ANN.
- The joint score adds hop-decayed ancestors (ρ = 0.6, depth ≤ 4), a one-hop
  related-node score, evidence, reserved freshness (0 unless the node carries
  a measured value), child-support, and a redundancy penalty. A node with no
  semantic signal and no hot children is not a seed: depth alone cannot spend
  the budget.
- Expansion mounts compatible ancestors, follows one explicit related edge on a
  relation question, and may add a sibling or child that itself matches.
  Version and acl are equality constraints. Null matches only null. This
  constrains expansion and ancestor mounting, not hits that already scored on
  their own text.
- The rendered context is a tree (`主题` / `子主题` / `路径` / `摘要` / `关联`).
  The journal row records `policy: hierarchy`, `grain`, `componentWeights` and
  `hierarchy-view@1`. Nothing relevant returns null and the governor truncates
  as before.

v0.96 adds `activity.insights.retrieval.hierarchy` and a matching `status`
line. It counts hierarchy turns, the grain mix, and the attached/unattached
totals. `policyCounts` still counts every action, so the `routing` line is
unchanged. The hierarchy line prints only when a turn actually used that
policy, so a journal that never opted in keeps its old output. Like the rest
of the insight block, it is counts and labels only: no prompt, page body, or
recall text.

v0.200 checks the change where it matters and corrects the sweep. The live
journal after the reload shows evidence delivery rising from 14.2% to 40.8% at the
same token ceiling (three views after the change). Re-running the ten-task probe
after the banks settled gives the new defaults 9/9 against the old 8/9 at 800
tokens — one task rescued at the light ceiling — while both are 9/9 at 2,400. The
"tenth task" is not a permanent gap: its document exists and recall returns the
profile intermittently (4/4 at one point, 0/3 and 0/5 at others), so it is bank
recall variance; the probe retries recovery before calling a task unrecoverable.

v0.199 runs the delivery probe across a fresh ten-task set. Nine tasks have a
recoverable profile and both the old and the new defaults deliver it 9/9 at both
the 800- and 2,400-token ceilings (785 and 2,393 tokens on average). The tenth
task's profile line is not returned by recall in five repeat calls with either the
task prompt or a focused query, so no compiler change can reach it. Delivery is
therefore saturated on retrievable tasks; what the new defaults buy is
contradiction handling, a 26% smaller read and a slimmer structure that fits more
distinct evidence.

v0.198 adds an offline way to judge delivery and uses it to find a second failure
mode. `eval/fact-delivery.mjs` recovers the expected needle triple by matching the
checker hash against the bank's deployment profiles, renders the governed block
per configuration, and reports delivery and tokens without spawning a model. It
showed the old configuration delivered the fact on the pressure task while the
model still failed: the page summary said the values were "not retrievable" and
the model trusted the summary over the evidence. Slim mode now drops a summary
that denies the fact when the section or an ancestor already carries evidence, and
keeps ordinary summaries. Six live questions: delivered evidence 15.8 → 16.3 lines
at 2,400 tokens, labels 2.3 → 2.8.

v0.197 changes what the view spends its budget on. Leaf summaries are capped at
one ~40-token line and child paths are dropped (`hierarchyStructureDetail: slim`,
the default; `full` restores the old rendering), and evidence lines are identified
by their text after stripping source tags, timestamps and provenance metadata so
the same fact is admitted once. Six live questions: delivered evidence rises
1.7 → 4.3 lines at 800 tokens, 1.2 → 9.0 at 1,400 and 2.2 → 15.3 at 2,400, while
labels, ancestor paths and tokens stay about the same. The light-ceiling needle
task still passes at 26,532 tokens per solved task.

v0.196 cuts the read cost. The hierarchy branch now asks for two pages
instead of five (`hierarchyPageLimit`, default 2) and each page carries the bank's
real search score into the compiler as a `打分：` control line instead of a flat
hit prior. Six live questions at 2,400 tokens: payload 17,902 → 13,239 tokens,
delivered evidence 2.8 → 3.5, labels 2.2 → 2.2, paths 6.0 → 5.8. Reading one page
would drop the payload to 7,068 but halve the labels, so two is the knee. The
score marker is honoured only on a page heading and only before content, so a
quoted line cannot forge a prior.

v0.195 turns the measured knee into the shipped default for the hierarchy view.
The floor was the one knob with a real effect: across six live-bank questions and
three ceilings it multiplies delivered evidence lines 2.4–3.3× while paths and
summaries lose under 10%, and at an 800-token ceiling it alone moves the
memory-required needle task from 0/3 to 3/3 (39,473 tokens per solved task against
136,935 tokens of failed attempts). The view remains opt-in and the setting stays
configurable; the reserve still falls back to the whole ceiling rather than
emitting an empty payload.

v0.194 closes the loop with an optimization ledger in `eval/README.md`: each knob,
its arm, what it measured and the verdict. Rescue fixes are kept because they stop
the machinery from losing facts; the ranking knobs stay off because no set showed a
broad gain, and the ledger says plainly that the lexical ceiling is the boundary
and semantic scoring is the next real step.

v0.193 checks the win against a fresh set and finds it does not generalise. A
three-task light set (needle confirmed retrievable in each raw payload) has both
arms solving everything: A3-HL 3/3 at 27,086 tokens per solved task, A3-ENF 3/3 at
26,333, paired cost −753 [−1,798, +532], p=0.29. The earlier +100pp came from a
task where the baseline genuinely lost the fact, and the floor plus negation plus
the rescue recovered it — a mechanism that fixes a specific failure, not a broad
gain. A regression test now drives the real lane and governor through the wrapper
and asserts the task prompt selects the matching fact, so the empty-context bug
cannot return.

v0.192 finds the first mechanism that wins. The rescue stopped losing a page's
evidence, started ranking rescued lines with the same knobs, evicted weaker
admitted lines to make room, and included evidence of kept sections that never
fit. The eval wrapper turned out to pass only the memory message to the governor,
so every arm had been compiled against an empty question; it now passes the task
prompt as well. With an evidence floor of 30% and negation-aware ranking,
`A3-ENF` solved the light-ceiling needle task 3/3 at 29,045 tokens per solved task
where `A3-HL` failed 0/3. One task and one model family — a mechanism check, not a
gate result; both knobs remain off by default.

v0.191 fixes the rescue it located. `orphanEvidenceNode` returned `null`
whenever the payload already carried an `未挂接证据` section, so an unrelated
unattached bullet could silence the rescue and a too-large page's evidence
vanished with it. Rescued lines now merge into that section (or a fresh one),
ranked by the same admission knobs; when no section fits at all, the facts are
still delivered. The view result is built by one helper now, with the same fields
as before. At the 800-token benchmark the payload changed but still does not carry
the deployment profile — the next layer is the budget arithmetic between the tree,
the footer and the rescue.

v0.190 adds negation-aware admission and locates the next real gap.
`hierarchyEvidenceNegation` de-ranks a line when a negation cue sits within 24
characters after (or 10 before) a matched term; the constructed 120-token fixture
flips from the "not the deployment profile" line to the real value and the unit
check pins it. End to end it changed nothing: at an 800-token ceiling the payload
never contained the real profile line, although a direct recall of the same bank
returns it. The evidence belonged to a page that cannot fit, and the
`未挂接证据` rescue filled its slots with unattached distractor bullets — so the
next thing to fix is the rescue, not the ranking.

v0.189 adds the admission knobs and measures their ceiling.
`hierarchyEvidenceFloorPct` reserves up to 60% of the ceiling for evidence before
the tree competes (with a fallback so a reserve can never empty the payload), and
`hierarchyEvidenceRank: idf` weights rare query terms in the candidate pool. Both
ship off and `A3-EF`/`A3-EFI` pin them. On the mid-pressure task at 2,400 tokens
neither changed the payload; at an 800-token ceiling `A3-HL` and `A3-EFL` both
failed, and six governed payloads were identical with ten evidence lines — none of
them the deployment profile. The compiler delivered evidence; it delivered the
wrong near-identical profiles, which needs meaning rather than more knobs.

v0.188 builds the compiler-pressure variant. `--bulk-docs N` adds long
operational documents so the page built from them exceeds one turn's budget while
the deployment values remain a recall-only fact. On this machine the payload was
about 3.2k tokens against 2.4k and A3-H solved both tasks with the needle present
in the compiled tree; 25 near-duplicate profile notes still left the needle
retrievable (1/1, 37 evidence candidates), while 60 made the retriever drop it.
The benchmark now has both ends of the usable pressure window pinned.

v0.187 adds the read-ahead knob and records why it did not help. `hierarchyReadAhead`
lets a fact question request up to twice its recall budget (capped at 4,000
tokens) before the compiler chooses what to inject; it ships off. `A3-HR` pins it
for an ablation. On a set whose banks carry sixty near-duplicate operational
notes, A3-H and A3-HR both solved 1 of 3 tasks — reading more did not recover the
profile, because the local retriever no longer ranks it into the read at all.
The measurement locates the bottleneck in retrieval ranking, not in the compiler,
and the compiler benchmark still needs a page-sized payload with the needle
inside the page.

v0.186 makes the needle benchmark actually discriminate. Three leaks had to be
closed first: the profile document was sitting in the checkout (the agent read
it), it was left on disk after seeding (any path is readable), and the fixture
was not a git repository, so the harness could not give arms separate worktrees
and the treatment's edit became the control's answer. Profiles now live outside
the checkout and are deleted after seeding, the checker stores a SHA-256 only, and
fixtures are committed git repos. The pilot then separated the arms for the first
time: A3-H 3/3 at 23,879 tokens per solved task, A3-T 0/3 after 203,281 tokens.

v0.185 builds the benchmark the earlier attempts lacked. The sample pack is too
easy for any retrieval change to matter, so `eval/make-needle-set.mjs` generates
tasks whose deployment profile exists only in memory, surrounded by distractor
profiles, with a hidden checker outside the checkout. A three-task pilot passes
3/3 in both arms and shows A3-H at 3,577 tokens per solved task against A3-T's
8,715, with the needle present in every governed block. The set as generated
separates memory from no memory; making it separate hierarchy from truncation
needs a page seeded from repository files so the pages-only arm stops falling
back to recall.

v0.184 corrects the first run. Its matrix was contaminated: the operator's
profile had `retrievalPolicy: hierarchy`, and the harness copied that key into
every arm's isolated config, so the "truncation" control was reading hierarchy as
well. The isolation now strips `retrievalPolicy` unconditionally and the selftest
asserts it. The valid comparison — 5 tasks × 2 arms × 3 repeats — has every run
passing on the first attempt, with A3-H at 22,802 tokens per solved task against
A3-T's 21,617: +1,185, CI [−158.6, +2,310.8], p=0.069, 4 of 5 clusters toward the
control. No saving, possibly a small penalty; the earlier −327 reading is
withdrawn.

v0.183 makes the memory arms runnable and records the first run. Two helpers:
`eval/seed-fixtures.mjs` seeds each fixture's bank from that repository's own
files (never the expected answer), and `eval/agents/memory-lane.mjs` reads the
task prompt from stdin, asks the lane for the repository's memory, runs it
through the governor with the arm's policies and prepends the governed block
before the real CLI. The first sample-pack run — 5 tasks × 3 arms, one model
family — had every run pass on the first attempt; cost per solved was 22,836
(A3-H), 23,373 (A3-VH) and 23,700 (A3-T), with the paired A3-VH − A3-T interval
crossing zero (p=0.62). Exploratory only, and the honest reading is "no measured
gain on this pack", not "promote".

v0.182 documents the missing half of a memory ablation: preparing the bank. One
bank per fixture, built from the repository's own history cut at the task's
`asOf` and never from the expected answer; reused across arms and recorded with
`--fingerprint-out`; and `--fresh-bank` only derives an id. The generated pack
ships empty banks, so its memory arms behave like `no-memory` until this is done.

v0.181 adds the probe the eval docs were missing. This machine has `claude`,
`codex` and `opencode` installed, and `claude -p` answered a one-line probe; but
the harness records an unauthenticated or misconfigured CLI as a model failure in
every row, so a full matrix can look like a regression when nothing was measured.
The README now says to check the agent first.

v0.180 records a rejected change. Evidence admission ranks lines by a
length-normalised lexical score, and the earlier probe suggested it drops a
specific fact. Ranking by absolute matched weight (`overlap × √tokens`) was tried
on the same five questions: 0/5, 1/5, 0/5 at 800/1,400/2,400 against the
baseline's 0/5, 1/5, 1/5 — no better and worse at the deepest tier. It was
reverted, and `eval/README.md` says so, so the next attempt starts from evidence
rather than from a plausible knob.

v0.179 adds `npm run preview -- --query "…"` as a short form and checks the
published tarball. The pack listing was blocked by a root-owned npm cache in this
environment (EPERM under `~/.npm/_cacache`), so the check ran with a temporary
cache: 145 files, 1.1 MB packed, 4.2 MB unpacked, the new script and
`lib/retrieval/preview.js` included, no `node_modules`.

v0.178 finishes the same edge from the other side. Once the preference block is
split off, a payload can be nothing but that block; the preview now prints
`read only the preference block: the lane returned no project memory` instead of
`declined`, which would blame the compiler for text it never saw.

v0.177 fixes the preview and records an unflattering measurement. The governor
splits the cross-project preference block off and reserves its tokens before any
view sees the candidate; the preview compiled the whole payload, so preferences
competed with memory and could be reported as dropped when a turn would keep
them. It now splits the same way and prints `prefs reserved N token(s)` and
`view X of Y memory tokens`. That correction also made a crude comparison fair:
three questions, exact target phrases, equal memory budgets — the tree carried the
target in 0/3 at 800 and 1/3 at 1,400 and 2,400, while query-aware truncation
carried it in 1/3, 2/3 and 2/3. One inspected case kept the page but admitted the
evidence line that overlapped the question's wording, dropping the specific
`autoInject=recall` line. The probe is in `eval/README.md` as a warning against
promoting the tree on shape.

v0.176 tests the command, not just the function behind it. A fake DSH context
captures the descriptor `apply()` registers, then invokes `preview <question>`
against the fake bank: the report renders, and a missing question returns the
error kind. The command path had no coverage at all before this.

v0.175 documents the panel block itself. The dashboard paragraph listed the
injection-budget card but not the 层级检索 block added in 0.151, so a reader could
not tell the panel had been extended.

v0.174 says how to enable the opt-in. The README showed only the eval-time
environment variable, and it did not warn that the two routes differ: retrieval
reads the shared profile (which wins, and needs no restart), while the compiler's
`viewPolicy` is a plugin setting a shared-profile edit cannot reach. It also did
not say that `retrievalPolicy: hierarchy` alone compiles nothing unless
`viewPolicy` resolves to `truncate` or is set to `hierarchy` explicitly. Verified
on this machine: a profile `retrievalPolicy` resolves to hierarchy, and
`normalizeConfig` still reports `viewPolicy: truncate`.

v0.173 corrects a stale name and a loose label. The README credited the
query-aware truncate path to `prioritizeSectionsByQuery`, which is the text-only
alias the tests use; the governor calls `selectSectionsByQuery`. The preview also
said `evidence line(s)` for the candidates in the payload while the view line
reports how many were kept, so the two readings could be confused.

v0.172 fixes what the preview counts. The global-preference envelope is part of
every payload, and its `- [world]` lines were being reported as the project's
recall bullets; under the hierarchy policy the bullets are fused into `证据：`
lines anyway, so the old line read `0 recall bullet(s) · 20 evidence line(s)`
while the preferences were invisible. Preference lines are counted separately now
and zero counters are omitted.

v0.171 stops the preview from printing a plan that never ran. `retrievalPolicyFor`
lets the shared profile win, so a pinned `legacy`/`adaptive` means the lane read
per that policy; the plan line still listed hierarchy channels and a leaf-recall
budget. It now prints `plan none: the lane read per "legacy", so the hierarchy
plan did not run`, and the fake-bank check asserts the empty channel list and the
zero recall budget.

v0.170 pins the preview's central claim. A real lane turn is run with the same
settings and its payload compiled independently; the tree must equal
`buildPreview`'s byte for byte, and cost the same tokens. Writing the check found
two ways the two could differ — the helper's default working directory and the
plan inputs — which is exactly the class of drift this guard exists for.

v0.169 labels the preview's ceiling. `maxInjectTokens` lives in the plugin's
settings, which a script or command cannot read, so the number it prints is the
schema default or the environment. The source now says so, which is more useful
than a bare `maxInjectTokens` that a reader would take for their own setting.

v0.168 makes the preview resolve its plan inputs the way the lane does.
`recallOptions.max_tokens` and `pageSearchLimit` live in the shared profile and
win over the bundle row, so a profile with `max_tokens: 777` produced a lane read
of 777 tokens while the preview reported 2,000. Both are read from
`target.effective` now, and the fake-bank check asserts the reported recall
budget follows the profile.

v0.167 closes the initiative-page question with evidence instead of an offer.
Captured pages read `No content yet.` because Hindsight generates the body from
`source_query` when it processes the capture; the daemon's
`PATCH /pages/nodes/{node_id}` takes `name`, `parent_id`, `source_query`, `tags`
and `max_tokens` and nothing for the body, so a direct write is not available at
this layer. The README now states that, and names the marker memory as what
carries the summary until consolidation runs.

v0.166 keeps the help line honest. `preview` needed two edits — one in the action
list and one in the description — and nothing checked that the second happened.
`COMMAND_ACTIONS` and `COMMAND_DESCRIPTION` are exported now, and the smoke test
fails if an action the dispatcher accepts is missing from the text a user reads.

v0.165 makes the preview reachable from the GUI. The core moved to
`lib/retrieval/preview.js` and `/hindsight preview <query> [--json]` prints the
same report, with the lane checks every command makes (lane active, server
enabled) and the journal muted. The same round widened the transient-retry test's
timing slack from 1 s to 1.5 s after it failed once under load: the retry had not
been scheduled before the deadline lapsed, and the check saw one attempt instead
of two.

v0.164 has the preview name the compiler. `viewPolicy` lives in the plugin's
settings, which the preview cannot read from the Hindsight profile, so it now
prints the condition rather than implying that every turn gets a tree: a turn
compiles this only when `viewPolicy` resolves to hierarchy, and the governor
truncates otherwise.

v0.163 makes the preview's ceiling follow the profile. It had a hard-coded 2400
while this machine's profile caps a turn at 3000, so the preview under-reported
what a turn injects. `resolveBudget` now takes the deep tier under the adaptive
policy (capped by `maxInjectTokens`) or the cap itself, the plan line names which
one applied, and the four cases are asserted. Measured here: `view ceiling 3000
(maxInjectTokens)` and `view 2985 of 3000 tokens`.

v0.162 separates an empty read from a declined compile. The formatter treated a
null payload as "nothing shares a word with the question", which is a different
event: `autoInject: none`, a disabled lane and an empty bank all return null
before the compiler runs. Measured with `autoInject: none` in the profile, the
preview now prints `read nothing: the lane returned no payload (…)` and no view
line.

v0.161 makes the preview name its policy. `retrievalPolicyFor` lets the shared
profile win over the bundle row, so forcing `hierarchy` through the settings layer
is not enough: a profile that pins `legacy` would make the preview read a legacy
payload while the header still said hierarchy. It now prints
`policy hierarchy (forced for this preview)` or
`policy legacy (the shared profile pins it, so this is what a turn injects today)`,
and the second case is a legitimate reading of the current turn rather than a
wrong one.

v0.160 tests the mute. A read-only preview is only read-only if the writer
stops, so the switch itself is checked: a muted `record` creates no file, the
muted row never appears after the switch flips back, and an unmuted write still
lands. A live run of the preview on this machine left the journal byte-identical
(370,999 bytes before and after), which is the property the promise rests on.

v0.159 replaces the mirror with the thing itself. Copying the lane's reads kept
drifting — the search limit, the snippet fallback, the version gating — and it
still left out what the lane adds around them: the global-preference envelope
and the tool guide. The preview now asks the lane for the payload with
`retrievalPolicy: hierarchy` forced and the journal muted (`setJournalMuted`), and
compiles what comes back. `--grain` went with it: the policy classifies its own
grain, and a flag that disagrees with the payload is worse than no flag. On this
machine the payload now carries the global-preferences envelope the earlier
mirror never showed.

v0.158 makes the preview read the bank exactly as the lane does. It had hard-coded
a search limit of five, skipped a page the daemon would not return, and never ran
`retainExpandedPages` — so it could show an expanded neighbour the turn would
have dropped for a version or acl mismatch. All three now mirror the lane, and the
configured `pageSearchLimit` feeds the plan. Real runs still agree with the lane's
numbers (fact: 19 bullets, 19 attached, 2,383 of 2,400 tokens; summary at 800:
leaf recall halved to 1,000, 767 of 800 tokens).

v0.157 shares the payload ceiling. The lane computed it inline and the preview
hard-coded 200,000 characters, so a preview could compose a payload the lane
would never build: the same question reported 168 sections through the preview
and 129 through the lane's bound. `pagePayloadCeiling` is one exported function
now, used by both, and the numbers are asserted (2000 tokens → 64k, a small
budget keeps the 40k floor, a large one stops at 200k).

v0.156 tests the preview's loopback guard. The plugin blocks public addresses in
code rather than in configuration, and a preview tool that reads the bank is one
more place that must hold: a child process whose config names
`https://api.hindsight.vectorize.io` exits 2 with a refusal that names the URL,
before any request is attempted.

v0.155 documents the preview. The script shipped without a mention in README or
`docs/UPGRADE.md`, so nobody would find it; both now list it among the commands
that need no model and no network.

v0.154 adds a read-only preview. The opt-in policies are hard to judge from a
config diff, so `scripts/preview-hierarchy.mjs --query "…"` reads the bank the
way the lane does — search, tree, page reads, leaf recall, fusion, compile — and
prints the plan, the counts and the tree. It writes no profile and no journal
row and changes no default, and it refuses a non-loopback API URL. Writing it
exposed a hole: `planHierarchyRetrieval` classified its own grain and ignored a
caller that already knew it, so the preview reported `relation` while planning
the fact channel order. The planner now takes an optional `grain` and the two
cannot disagree.

v0.153 pins the snapshot contract the panel reads. The hierarchy counters are
part of the snapshot even when the journal has no row, so the client can tell
"the policy never ran" from "it ran and delivered nothing"; `test/surface.mjs`
now asserts the zero shape against the mock daemon.

v0.152 states the declined-compile behavior where a user of the view will look
for it. The README said "if nothing matches, the governor falls back to
truncation" but not that this happens because every component is lexical, nor
how to tell the two outcomes apart afterwards.

v0.151 puts the hierarchy counters in the panel. `status` has shown them since
0.112 while the dashboard had no equivalent; the snapshot now carries
`retrieval.hierarchy` (turns, views, hits, attached, unattached, evidence
kept/dropped) from the same journal insights `status` reads, and the injection
card renders a 层级检索 block only when one of those counters is nonzero, so a
journal that never opted in renders exactly as before.

v0.150 documents when the compiler declines. It returns nothing when no
candidate shares a word with the question, and the governor then truncates
exactly as A3-T would. Measured on this machine with the legacy pages payload:
an English prompt produced a tree (2,229 tokens, two `主题` labels, viewTurns 1)
while a Chinese prompt over the same English pages produced none and truncated
(2,331 tokens). An ablation reading only the delivered text could conclude the
compiler changes nothing, when in fact it never ran.

v0.149 adds a view-only candidate arm. `A3-H` turns on hierarchy retrieval and
receives the hierarchy compiler only because retrieval selected it
(`inferred: true`), so its result mixes two changes: reading both altitudes and
compiling a tree. `A3-VH` keeps A3-T's governance and pins
`viewPolicy: hierarchy` with retrieval left at the default, so `A3-VH:A3-T`
measures the compiler and `A3-H:A3-T` measures the double read. Both stay
candidates; the preregistered primary is unchanged and `eval/selftest.mjs`
pins the new arm's shape.

v0.148 asserts the roadmap is an index. The table is oldest-first with one row
per release; a mis-sorted or duplicated row would quietly break the only place
that lists every version next to its rationale. `config-docs` now checks both,
comparing major and minor as integers — `0.100` is the hundredth minor, and a
plain numeric compare reads it as 0.1.

v0.147 finishes the constants sweep. A scan of the library found no
`console.log`, no `debugger`, no TODO and no reference to code that was removed
in an earlier attempt; it did find three exported constants with no reader.
`MAX_CANDIDATE_NODES` (256), `CHILD_SUPPORT_MIN_COUNT` (2) and
`COMPONENT_KEYS` now join the pinned set, so the numbers the architecture record
states are asserted.

v0.146 tests the exploratory-arm report through the CLI. The unit check covered
`ungatedArms` alone; a report carrying `A3-H` now runs through `eval/gates.mjs`
and is asserted in both modes — the gate result is unchanged, `--json` carries
`exploratoryArms: ['A3-H']`, and the text output says it was reported, not
gated.

v0.145 points the README index at the opt-in compilers. The governor paragraph
described `viewPolicy: budgeted` only, while `utility`, `hierarchy` and the two
retrieval policies each have their own section further down; a reader of the
index could not tell they exist.

v0.144 states the structural rules in the README. Where evidence sits, which
lines count as the compiler's own, and what happens to a body heading that
demotes onto the page-heading shape were only in this record; a reader of the
user-facing paragraph could not tell that a page body cannot move its own path,
mark itself stale or invent a parent.

v0.143 fixes where fusion puts the evidence. It used to be inserted directly
under the page heading, which put it ahead of the control lines the composer
writes there; with the 0.141 rule that a control line counts only before content,
every real page lost its `过期：是` and `路径：`. The insertion point is now after
those lines and still before the body. The evidence is also emitted one block per
fact: a single multi-line block is split by the block reader on long lines, and
every line after the first then lost its `证据：` prefix and was read as prose.
On the real bank this restored the stale mark and raised delivered evidence from
1 to 2 lines for a fact question (4 for relation).

v0.142 makes the page-heading shape accept an opaque id. The 0.139/0.140
guards matched `\(pageId: [^)]+\)`, so an id containing a parenthesis — no real
bank uses one, but the id is whatever the server says — stopped counting as a
page heading, and that page lost its search prior and its forged-heading
escaping. The id is now matched greedily to the last closing paren.

v0.141 keeps a body from rewriting its page's control lines. A page body that
wrote `路径：/伪造/路径`, `过期：是` or `上级：…` after its own text could move
the path the bank gave, mark the page stale with the penalty, or invent a parent
summary — the probe showed all three. A control line now counts only while
nothing else sits under the heading, and the stale judgement moved into that
same pass: a heading is marked first and the mark propagates to its blocks,
instead of any block that happens to contain the line marking its page.

v0.140 stops a body heading from posing as a page section. `# Title (pageId: …)`
inside a page body demotes to exactly the heading this compiler writes for a
page, and fusion took it for one: the body split itself, its evidence moved to
the forged section, and the footer cited a page id that does not exist. Such a
line is now demoted one level further, so it stays a subsection of the page it
came from. The visible text still contains what the body said — only the
structure is no longer forgeable.

v0.139 restricts the search marker to the heading it was written for. A page
body that quotes `命中：是` — the documentation for this format does — marked its
own subsection as a bank search hit, so an unrelated turn could keep that
subsection on the prior alone. The marker is now honoured only on a heading that
ends in `(pageId: …)`, which is the shape this compiler writes.

v0.138 stops prefixing an inline evidence line twice. The 0.116 split prefixed
every piece it produced, which was right for bullets and wrong for a page body
that writes `证据：…` on one line: that rendered `证据：证据：…`. An empty `证据：`
marker now yields no line either.

v0.137 pins the tier interaction the candidate arm actually runs. `A3-H` keeps
`budgetPolicy: adaptive` with 800/1400/2400, so the view is not always compiled
at 2400: the first recall of a session takes the deep ceiling, and a repeated
recall drops to the light one. The check drives two turns on one governor and
asserts the first fits without compiling and the second compiles a tree inside
800 tokens.

v0.136 bounds the greedy selection. Scoring is linear but selection is not:
every round rescans candidates and every candidate measures its redundancy
against everything already selected, so a body with 4,801 blocks took 117
seconds to compile. Inside a turn with a seven-second read deadline that is a
hang, not slowness. The scan is now capped at `MAX_CANDIDATE_NODES` (256),
ranked by the same joint score with zero redundancy — an upper bound on what a
node can reach — and a payload below the cap is scanned in full, so ordinary
turns are untouched. The worst case measured 1.4 s afterwards, and the
suite-wide effect was incidental: the 1,080-block governor fixture had been
paying the same cost, so `test/hierarchy-view.mjs` went from 20 s to 2.4 s.

v0.135 pins CRLF bodies. A Windows checkout produces `\r\n` markdown, and the
composer passes the body through without normalising it: headings, the
`证据：` block and the summary all parse, and the rendered tree carries no
carriage return. A probe confirmed the behavior before the check was added.

v0.134 parses the stale flag instead of coercing it. `Boolean("false")` is
`true`, so a server that renders its flags as strings would mark every page
stale, and the view would label and penalise all of them. `staleFlag` accepts a
boolean, `1`, or the strings `true`/`1`/`yes`/`是` and nothing else; the page
tree index now uses the same parser as the page reader.

v0.133 pins what a missing bank does. Pointing the hierarchy policy at a bank the
daemon does not have makes every read 404; the plan still runs and is journaled,
nothing is delivered, nothing throws, and no injection row is written. A live
probe against a bogus bank id confirmed it before the check was written.

v0.132 brings the upgrade guide up to date. It named the hierarchy view but
not hierarchy retrieval, and its honest-boundaries section did not say that the
component scores are lexical, that the weights are uncalibrated, or that a
relation question can deliver no evidence at a light tier. The remaining-items
list now carries the `A3-H` ablation with the exact commands, which were run
before writing them down.

v0.131 fuzzes the compiler. Page bodies are written for a reader, not for
this parser, so the invariants are asserted over a seeded sample instead of
hand-picked fixtures: the rendered tree never exceeds the budget, an internal
marker never survives, and every emitted evidence row keeps its parentheses
balanced. Six hand-written shapes cover what a generator will not produce — an
unclosed parenthesis, a marker-looking line inside a fence, empty `命中：` /
`过期：` / `证据：` lines, a duplicate title heading under frontmatter, and a
4,000-character paragraph.

v0.130 has the capture tool say when the page body exists. `capture_initiative`
either creates a page for the bank to generate from `source_query`, or only
records an update marker for an existing one; in both cases `read_page` can
still return "No content yet" right after the call. The response now says so,
so an empty page is not read as a failed capture.

v0.129 makes the gate say which arms it did not judge. The gate matrix is
`A0`/`A1`/`A3`/`A3-T`/`A3-V`; `A3-U`, `A3-R` and `A3-H` run beside them and are
reported, not gated. Silence about them is easy to misread as a pass, so the CLI
now lists them — `exploratory arms outside the gate matrix: A3-H (reported, not
gated)` — and `--json` carries the same list as `exploratoryArms`.

v0.128 checks that every arm states its settings twice the same way. An arm
carries `env` (what the harness applies, with the overridden config keys
stripped from a copy of the profile) and `tunerSettings` (what an operator pins
in the profile). Nothing forced the two to agree; one arm could drift and a run
would use a different configuration from the one the matrix documents. The
selftest compares them for every arm and skips the structured tier object,
whose environment form is a CSV.

v0.127 pins the kill switch against every retrieval policy. `autoInject: none`
is the explicit opt-out, and the eval's no-memory arm depends on it. A probe
that seemed to show injection under `none` turned out to be reading the real
user config, which outranks an environment variable in `effectiveConfig`; a
temporary config proved the gate is correct. The lane is now tested for
`legacy`, `adaptive` and `hierarchy`: no injection and no bank request.

v0.126 makes the example task file portable. `eval/tasks.example.json` pinned
`C:/scratch/memory-eval/…` while `eval/README.md` documents that committed
templates use `${DSH_EVAL_FIXTURE_ROOT}/…`, so a dry run on this machine could
only report `[cwd missing]`. The three entries now use the variable. A dry run
with the root exported resolves them, and the generated pack — which ships its
own `tasks.json` with all five categories — drives `A3-H` and `A3-T` with no
missing-cwd warnings.

v0.125 makes the documentation audit a check. Reading the whole changelog
against the roadmap table found that 0.121 shipped a changelog entry without a
roadmap row — a manual catch. `config-docs` now asserts that the shipped
version in `package.json` has both, and the guard was verified by bumping the
version without documenting it and watching the suite fail.

v0.123 splits a merged line with a parenthesis scan. The 0.116 split stripped
the first `(` and the last `)`, which left a stray `)` when a group contained
its own parentheses or when text sat between two groups. The scan finds the
matching close and keeps the text after it, so every emitted row is balanced.

v0.122 reports a view that kept nothing from the bank search. `hits N/M view(s)`
needed a nonzero hit count, so a purely lexical tree said nothing about the
view that produced it. The line now prints `N view(s)` in that case.

v0.120 tests the view inside the envelope. The governor splits a recall into a
prefix, a body and a close suffix, and the hierarchy view only ever sees the
body — so the framing has to survive a compiled tree. A check now asserts the
unverified-memory prefix, the `[global-pref]` heading and footer, and the
envelope close are all still there, that the tree sits inside them, and that
the framed result stays under the ceiling.

v0.119 pins the legacy payload byte for byte. `composePageSections` output is
asserted literally for a fixture that carries every hierarchy field — path,
stale, search marker — and none of them may appear. Every annotation added
since 0.72 is opt-in only; this is the assertion that keeps it that way. The
same 2400-token ceiling was also compared end to end on the real bank: the
legacy path delivered 2,279 tokens with a `cut from ~` marker and no tree, the
hierarchy path 2,399 tokens with two tree labels, two evidence lines and a
stale marker. That is a shape difference, not a quality claim; the ablation in
`A3-H` is still the only thing that can measure one.

v0.118 pins the documented constants. The README states ρ = 0.6, depth ≤ 4,
a 0.35 stale penalty, an expansion cap of 6, a 0.2 search prior and a 0.5 child
support threshold, and nothing noticed if the code moved while the prose did
not. One check now asserts both sides, including the prose phrases.

v0.117 spends the footer on a fact. The footer is this compiler's own
annotation — weights, source pointers, the verify note — and at a tight ceiling
it was the difference between carrying a fact and carrying none. When nothing
was admitted and something is waiting, the footer is repainted in a compact
form and admission is tried again; if that still buys nothing, the full footer
comes back. On the real bank this turned `fact` and `summary` from 0 or 1
evidence lines into 1 to 3 at every tier. A relation question still delivers
none: its evidence lines are longer than the room the page structure leaves,
and `evidence.dropped` says so.

v0.116 splits a merged recall line into its facts. Hindsight joins several
memories into one bullet as `(2026-11-29 …)` groups; on the real bank a single
evidence line ran to 547 characters, so the whole thing was one admission unit
and at a 1000-token ceiling none of its facts could enter. Each group is now its
own evidence line and is admitted on its own. The measured ceiling is still
tight — at 1000 tokens the room left after packing was 30 and the cheapest
piece cost 32, which is why 1600 was the first ceiling that delivered a fact —
but the granularity is now correct instead of all-or-nothing.

v0.115 records why no section is dropped to make room for evidence. Two
attempts were made and both were reverted. The first dropped the weakest
sections until evidence fit, and it removed the section that answered the
turn. The second compared the pending line's relevance with the candidate
victim's, which is the right test — but on the real bank it never fires,
because the kept page sections score higher than the evidence lines by that
same measure: at an 800-token ceiling the seats carry 0.78, 0.84 and higher,
while the evidence lines reach 0.335, 0.112 and 0.112. Dropping them for the
weaker line would be wrong. The trade stands as measured in 0.114 and
`evidence.dropped` reports it, so a run that delivered no facts says so
instead of pretending the tree was all there was.

v0.114 counts the evidence a kept page still could not show. At the light
ceiling (800) the page prose fills the payload and not one evidence line fits:
the real bank produced 745 tokens, 7 kept sections, all of them from the bank
search, and zero facts. That is a legitimate trade at a small ceiling, but it
was invisible. `evidence.dropped` is journaled and `status` prints
`evidence kept/total` when it is nonzero, so a run that lost facts says so.
Displacing prose to make room was tried in 0.109 and rejected; this release
only reports the outcome.

v0.113 tests the governor at a bank-sized payload. Every earlier governor check
used a few hundred tokens, but a real read is tens of thousands: on this
machine the hierarchy lane returned 19,943 tokens for one question and the
delivered message was 2,385. The new check builds a payload far over the
ceiling and asserts the delivered text stays inside it, the view ran rather
than plain truncation, nothing internal leaked, and the tree survived.

v0.112 reads `inject_view` in the status insights. The `hierarchy` line now
adds `hits N/M view(s)` and `evidence N` once a view has run, which is what
tells a reader whether the delivered tree came from the bank's search or from
the lexical components. `views`, `hits` and `evidenceKept` are part of the
stable zero shape, and a journal without a hierarchy view prints neither
addition.

v0.111 pins the rendered tree with one golden assertion. The five rendering
faults found on real data — a heading printed twice, a wrapped body at column
zero, a path built from a paragraph, a section outside its page, a bullet
labelled `摘要` — were each caught by reading output, not by a test. One fixed
payload now asserts the exact body and the footer shape, so the next one fails
in the suite.

v0.110 stops printing a heading twice. A block that holds its heading and its
body in one piece (no blank line between them) kept the `## …` line in `body`,
so the tree printed `主题：全局偏好（跨项目）[global-pref]` and then the same
heading again one line below. That happened on the real payload, because the
global-pref envelope is one block. The leading heading line is dropped when it
names the same title the label already shows.

v0.109 makes a page that owns matching evidence a candidate on its own. A
bare heading is scaffolding and was never a seed, so a page whose prose did not
match but whose folded `证据：` lines did could not be kept for them. Such a
heading is now selectable, its evidence raises the evidence component, and a
page bought only for evidence is dropped when not one line of it fits, so the
payload never shows a title with nothing under it. Displacing prose to make
room for evidence was tried and rejected: it dropped the matching section
itself when only a second evidence line was waiting.

v0.108 counts the kept sections that carry the bank search prior. After the
hit prior landed, a view could be held up entirely by the server's embedding
index while looking identical to one held up by lexical overlap. `hits` is
that count; on the real bank a 2400-token view was 23 of 23, which says the
tree came from search and the lexical components only ordered it.

v0.107 closes a leak the marker opened. The compiler folds `命中：是` away, but
a payload that fits the budget is delivered without being compiled, so the
marker reached the model on exactly the cheap path. The governor now strips it
from every delivered message and rewrites that message, which also means an
otherwise untouched turn can still be rewritten. The marker is ours, so this
is not a content filter.

v0.106 lets the bank's own search seed the tree. Every component so far is
lexical, so a Chinese question over an English page scored zero and the page
the server's embedding index ranked first was dropped. The lane now marks a
search hit with an internal `命中：是` line; the compiler folds it onto the
heading, passes the prior to that page's blocks, and gives them a `0.2`
semantic floor. A block that matches the turn on its own text still outranks
it. The marker is folded away and never rendered, and a first-turn page
listing is not a hit. On the real bank at a 2400-token ceiling this moved the
view from 7 kept nodes and 1843 tokens to 23 kept nodes and 2358 tokens, with
a real page-to-section tree instead of a few isolated blocks.

v0.105 separates fused evidence from delivered evidence. Fusion counts a
bullet as attached when it overlaps a page, but the view can still drop that
page, so the two numbers were not the same thing. The `inject_view` row now
carries `evidence.kept` and `evidence.rescued`, both taken from the rendered
nodes. On the real bank a 2400-token view delivered 3 lines and rescued 2.

v0.104 rescues evidence whose page did not fit. Evidence hangs on its page,
so a page dropped for being too large used to take its facts with it — on the
real bank that lost two bullets from an oversized page while 848 tokens of the
2400 budget sat unused. Those lines now move to `未挂接证据` and spend only
what remains. The oversized page is still dropped, and the rescued section is
counted in the footer total so `kept` never exceeds it.

v0.103 pins the candidate arm so it cannot drift into a primary by accident.
`eval/selftest.mjs` now fails if `A3-H` loses
`HINDSIGHT_TUNER_RETRIEVAL_POLICY=hierarchy`, starts pinning the view policy,
changes the ceiling, or if the P2 gate's preregistered primary stops being
`A3-V:A3-T`. The arm description and the eval README also name the three rows
that attribute a run: `retrieval_policy` with `grain`/`channels`/`attached`/
`unattached`/`deduped`, `inject_view` with `reasons`, and the `status`
`hierarchy` line.

v0.102 attaches a page's evidence directly under the page heading. It used to
be appended at the end of the section, which meant the last subsection owned
it. Fusion also split the payload on every `##`, so a subsection could be
mistaken for a page and take the evidence; it now splits on `(pageId: …)`
headings whenever the payload has them. Evidence lines count toward the page's
own content score, otherwise a page whose body is unrelated but whose evidence
answers the question would score zero and be dropped, taking the evidence with
it. A bullet block is no longer labelled `摘要：`, and the footer's total is
never smaller than the part it kept.

v0.101 measures the footer against the body it rendered. A node's `tokens`
is computed before evidence lines are admitted, so summing nodes understated
the payload: on the real bank the footer said ~342 while the body was 526
tokens. The footer now counts the rendered body, evidence included.

v0.100 keeps a page's own sections under that page. The synthetic section
heading is `##`, so a body that also opens `##` used to close the page and
start a sibling root: the `pageId` and path were left on a heading with no
content, and a real two-page payload produced 20 roots. Body headings are now
demoted one level, and a body heading that only repeats the page title is
dropped. On the real bank this took 20 roots to 2, one per page.

The same release stops treating a paragraph as structure. A block with no
heading gets a 60-character label instead of a whole paragraph, and a path is
built from headings only, so a paragraph inherits its heading's path. Longest
title and longest path on the real bank both fell to under 90 characters.

v0.99 keeps a multi-line body under its node. A wrapped sentence used to
leave its second line at column zero, which reads as a second topic in the
tree. Every line now takes the same pad, and blank lines stay blank. This
showed up on a real page whose bullet block held two memories.

v0.98 strips a page's leading YAML frontmatter before the hierarchy path
renders it. Hindsight pages open with `id`/`type`/`title`/`description`/
`timestamp` between `---` fences; that block is bookkeeping, and its closing
fence used to become a child's `上级：` line. The strip needs an opening and a
closing fence within 80 lines, so a body that merely starts with a rule is
left alone. `parentContextLine` uses the same strip, so a parent summary is a
real sentence. `composePageSections` is untouched.

v0.97 drops a recall bullet that the page it would attach to already says
word for word. The bullet still counts as attached, because the page covers
it, and `deduped` is journaled only when it is nonzero. The comparison
normalises whitespace and strips the `[fact]` style prefix. A fragment under
8 characters is never treated as a repeat, because short strings match too
easily to call a duplicate.

v0.95 adds `reasons` to the `inject_view` row under the hierarchy policy.
It counts the kept sections by why they were kept: `seed`, `ancestor`,
`child`, `sibling`, `merge`, `related`, `unattached`. The counts sum to
`kept`. `view.reasons` is derived from the same nodes that fill
`view.selected`, so the two cannot disagree. The row is the only place this
lands; legacy and budgeted rows keep their old shape byte for byte.

v0.94 keeps that related edge for a fact question too. The named page may
not overlap the question at all; the link is the reason to keep it. Version
and acl still gate it. A heading target brings its non-bare children, so a
named topic is not a title with no body. Before this, only a summary or
relation question survived the rewrite with its related pages.

v0.93 reads up to two pages named by a hit's `关联：` or `related:` line
when those pages are already in the bank's tree. A name that is not in the
tree is ignored. A stale target is not read. A target with a different
version or acl is dropped after the read. Expansion does not crawl onward
from those pages.

v0.92 measures hierarchy sections without `上级：`. That line is added
after the pages are chosen, and only for a page whose parent was not kept,
while the line still fits. A parent section that fits is not crowded out by
the stand-in that would have replaced it.

v0.91 skips a hierarchy section that does not fit the character ceiling
and continues with later sections. One oversized page cannot hide a smaller
page after it. The first page is kept even when it alone exceeds the ceiling.
`composePageSections` still stops, so legacy payloads are unchanged.

v0.90 does not copy `version`, `acl`, or other metadata into `上级：`.
Those lines stay in the page body so the constraint check can still read
them. The parent line is the next plain sentence, or nothing if the parent
has only tags.

v0.89 drops an expanded page after it is read when its `version` or `acl`
does not match a hit that reached it. The hit is not dropped. The page tree
does not carry those tags, so they are read from the page body. A missing tag
matches only a missing tag.

v0.88 treats bullets under `未挂接证据` the same way as evidence on a page.
Each bullet is admitted on its own, overlap first. A long unmatched fact
cannot hide a later short one. If no bullet fits, the empty heading is not
shown.

v0.87 ranks evidence bullets by lexical overlap with the current question
when the leftover budget cannot hold all of them. Bullets that still fit
after that stay, and the rendered order is the page order. This is not a
second embedding.

v0.86 splits an evidence block into bullets. Each bullet is admitted on its
own. A bullet that does not fit is skipped, so a later short bullet is not
hidden by an earlier long one. The matching fact is still admitted first.

v0.85 admits a page without its evidence lines. Those lines are added only
with the budget that remains, and a line that still does not fit is removed
before any matching fact. A path the page named replaces the heading stack
for the blocks under that page.

v0.84 keeps the unmatched-evidence section when the hierarchy view trims.
Matching pages are chosen first. The leftover bullets are added only if the
budget still has room, and only when at least one matching page was kept.
An unrelated page is still dropped. If nothing matches, the governor still
falls back to truncation.

v0.83 folds path, stale, parent and evidence lines back onto their heading
before the hierarchy view rewrites the tree. The model still sees those
labels on the page that was kept. A path the page named replaces the path
built from the heading stack. The 0.35 stale penalty is unchanged.

v0.82 omits the copied parent line when the parent section itself fits.
The line remains only as a stand-in for a parent the character ceiling dropped.
The hit still comes before the expanded parent, so a tight ceiling keeps the
hit. No extra page is fetched.

v0.81 classifies hierarchy-view weights from the newest user message. The
recent task text still supplies the lexical overlap. An older "概括" or
"关系" no longer changes the current question's grain.

v0.80 adds the candidate arm `A3-H` beside A3-T. It does not change the
preregistered `A3-V:A3-T` primary and it does not change the shipped default.

v0.79 resolves the view at trim time. Hierarchy retrieval with the default
truncate policy uses the hierarchy compiler once the recall exceeds the
budget. An explicit budgeted or utility view is not replaced. The stored
default remains truncate, so a turn that is not over budget is unchanged.

v0.78 keeps a stale search hit, labels it `过期：是`, and subtracts a fixed
0.35 from its hierarchy-view joint score. The marker applies to the heading and
the blocks under it. Freshness is still not invented for pages that are not
stale.

v0.77 copies one plain line from an already-read parent onto the child as
`上级：`. It does not fetch the parent again, and a root page gets no line.

v0.76 halves the recall token budget for a summary question when half of the
configured budget is at least 400. Fact and relation questions keep the full
budget. The request is still one recall call.

v0.75 places each recall bullet under the page it lexically overlaps, as
`证据：`. A bullet that overlaps no page stays under `未挂接证据`. The journal
counts `attached` and `unattached`. This is not a learned reranker.

v0.74 walks the page tree the bank already returns. Around a search hit it
reads ancestors (nearest first, depth ≤ 4) and, by grain, up to two children
(fact) or two siblings (summary, relation). A stale neighbour is not read. The
injected section gains a `路径：` line. Legacy and adaptive page reads do not
call this expansion. It is still not a graph database.

v0.73 adds the other half that can be done without a new index:
`retrievalPolicy: hierarchy` (`planHierarchyRetrieval`). Fact questions read
recall then pages; summary and relation questions read pages then recall. The
second channel is skipped below the existing 400 ms hybrid floor. `legacy` and
`adaptive` keep their previous decisions. This is still two Hindsight reads,
not a multi-vector ANN.

Honest limits: the weights are an uncalibrated starting point; lexical overlap
is not cosine similarity; there is no multi-vector index, no hierarchy-aware
ANN, and no trained embedding. A real gain still requires a frozen-task
ablation. Do not promote this policy on a shorter prompt alone.

The one-line summary: **Hindsight stores memory, the tuner governs memory,
Budgeted View improves information per token, hierarchy view assembles an
already-retrieved recall into a tree, and real task A/B runs decide what is
built next.**
