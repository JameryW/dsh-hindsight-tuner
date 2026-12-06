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

The one-line summary: **Hindsight stores memory, the tuner governs memory,
Budgeted View improves information per token, and real task A/B runs decide what
is built next.**
