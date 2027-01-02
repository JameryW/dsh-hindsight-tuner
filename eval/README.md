# Eval infrastructure (experiment-grade A/B harness)

Reproducible A/B evaluation for the Hindsight memory plugin. The suite is
dependency-free (Node >= 22 builtins only, ESM, no build step) and runs the same
way on Windows, macOS and Linux.

What changed from the old per-arm aggregate harness:

- every run is isolated in a **git worktree** pinned to a recorded base SHA;
- every task gets up to `maxAttempts` attempts, and **every attempt is a row**;
- the Hindsight **bank is fingerprinted** (Pages tree + stats) before/around a run;
- statistics are **paired at the task level** with a task-cluster bootstrap and a
  preregistered primary comparison;
- cost is compared with an **assigned-run** denominator (`costPerAssigned`,
  every run) beside the historical solved-task-only cost, so an arm that solves
  nothing cannot drop out of the cost comparison; utility `V × success − cost`
  is reported when a task value is supplied;
- failed, errored and timed-out runs are **never dropped**; structural gaps are
  reported through a completeness check;
- deterministic `check` exit codes stay the **only** gate; an optional
  LLM-as-a-Judge rubric can score deliverables with no oracle (design reviews,
  refactors) as an explicitly **advisory** signal.

## Quick start

```bash
# 1. offline proof that the tooling itself works (no network, no agents)
node eval/selftest.mjs          # prints: eval selftest: <N> checks passed

# 2. inspect the plan without spending anything (your own task file, see below)
node eval/ab.mjs --tasks my-tasks.json --arms A3,A0 --primary A3:A0 --dry-run

# 3. capture a frozen bank fingerprint, then run the experiment
#    (A1 declares a fixture requirement; pass --allow-unmet-requires once prepared)
node eval/ab.mjs --tasks tasks.json --arms A3,A1 --primary A3:A1 --allow-unmet-requires --repeats 5 \
  --fingerprint-out experiments/p1-bank.json --report experiments/p1.json

# 4. a follow-up run must verify the same bank
node eval/ab.mjs --tasks tasks.json --arms A3,A1 --primary A3:A1 --allow-unmet-requires --repeats 5 \
  --verify-fingerprint experiments/p1-bank.json --report experiments/p1-rerun.json

# 5. P1/P2 protocol on the frozen confirmation set, then apply the promotion gates
#    (the task templates need fixture repos under $DSH_EVAL_FIXTURE_ROOT; see P1/P2 below)
node eval/ab.mjs --tasks eval/tasks.confirm.json --arms A3,A1 --primary A3:A1 --repeats 5 \
  --prices eval/prices.json --allow-unmet-requires \
  --fingerprint-out experiments/p1-bank.json --report experiments/p1-confirm.json
node eval/ab.mjs --tasks eval/tasks.confirm.json --arms A3,A3-T,A3-V --primary A3-V:A3-T --repeats 5 \
  --prices eval/prices.json --verify-fingerprint experiments/p1-bank.json --report experiments/p2-confirm.json
node eval/gates.mjs --p1 experiments/p1-confirm.json --p2 experiments/p2-confirm.json \
  --baseline-report experiments/p1-confirm.json
node eval/gates.selftest.mjs   # offline proof of the gate evaluator itself
```

Useful flags: `--attempts N` (default 3, per-task `maxAttempts` wins),
`--timeout ms` (default 600000), `--no-isolate`, `--keep-worktrees`,
`--reset-between-attempts`, `--allow-unmet-requires`, `--worktree-root <dir>`,
`--prices <file>`, `--bootstraps N` (default 4000), `--seed N` (default
20260101), `--midr-threshold <rate>` (default 0.05), `--memory-baseline <arm>`
(the P39 report compares against that arm, e.g. `A1` for P1 or `A3` for P2),
`--strict-task-set` (reject a task set that misses a category or drifts more than
10pp from the preregistered mix), `--fresh-bank`, `--probe-capabilities`,
`--json`, and the optional rubric-judge flags
`--rubric-model/--rubric-endpoint/--rubric-api-key-env/--rubric-timeout`,
`--no-rubric`, `--rubric-strict` (see
[Optional rubric scoring](#optional-rubric-scoring-llm-as-a-judge-advisory)).
Run `node eval/ab.mjs --help` for the complete list.
`--fresh-bank` derives a unique timestamped evaluation bank and refuses to
combine with `--bank` or `--verify-fingerprint`; `--probe-capabilities` records
whether the server exposes separated Embedding and Operation Validator support.

`--dry-run` prints the matrix (tasks, arms + env, repeats, attempts, worktree
roots, bank/fingerprint actions, and per-task rubric presence plus the resolved
rubric-judge configuration) and exits 0 without spawning agents, touching the
bank or contacting a judge. Exit code 1 means a harness error (bad flags/tasks,
git failure, unknown arm, fingerprint drift); a **completed experiment exits 0
even when every task failed**. A worktree that cannot be deleted after the run is
reported as a warning in `cleanupErrors` and does not change the exit code — the
rows and the report are already complete.

### Tuner journal isolation (`DSH_HOME`)

The openai-compatible preset applies the plugin in-process, and the suite also
runs the real CLI — both write the plugin's own journal/state under
`<DSH_HOME>/storages/dsh-hindsight-tuner` (see `lib/config-file.js`). Eval rows
used to land in the operator's real `~/.dsh` journal, where `hindsight_tuner
status` and `scripts/verify-live.mjs` counted them as live memory activity. Both
entry points now keep that state away from your home:

- `node eval/selftest.mjs` always forces its own throwaway `DSH_HOME` inside the
  selftest temp root (restored on exit, buffered journal rows are flushed before
  the restore), and every child it spawns inherits it explicitly.
- `node eval/ab.mjs` inspects `DSH_HOME`: when it is unset, the run creates a
  scratch home under a per-run directory in the OS temp dir
  (`dsh-hindsight-eval-run-…`), announces it on stderr, and removes it on exit.
  When you set `DSH_HOME` yourself the run uses it as-is — that is how to keep a
  run's journal for inspection, or to let an agent that loads this plugin from a
  DSH profile (`--agent-command dsh …`) find that profile.

`node test/isolation.mjs` is the regression test for this boundary: it drives a
mixed journal (target bank + other banks + `eval-*` sessions/banks) through
`summarizeTunerJournal({ bank })` and the real `scripts/verify-live.mjs --json`,
and asserts that nothing resolves to `~/.dsh`.

## Offline rehearsal (no model)

`node eval/rehearsal.mjs [--json] [--keep]` runs the P1/P2 harness end-to-end
without a model or network: it creates a throwaway git fixture and a two-task
set, spawns `eval/ab.mjs` with a deterministic mock agent
(`eval/agents/mock.mjs`), and validates the produced report (all rows passed,
agent token usage captured, one A0 arm, two tasks). It proves the **plumbing** —
task validation, cwd/worktree handling, prompt delivery, agent subprocess,
deterministic check, token capture, report rows, cleanup — not memory benefit.
Hindsight injection/recall (the rehearsal uses no-memory A0), decision traces,
outcome joins and P1/P2 gates against a real agent are **not** exercised; those
still need prepared fixtures and a real model. The mock agent refuses to run
unless `EVAL_MOCK_AGENT=1`, writes only its designated file, and the rehearsal
uses a scratch HOME/DSH_HOME and a closed loopback API URL so it cannot touch the
user profile or a live daemon. `--keep` keeps the scratch report for inspection.

## Sample model-runnable fixture pack

The frozen protocol sets need prepared fixture repositories, so a real model run
normally cannot start on a fresh machine. `node eval/make-fixtures.mjs --out
<dir> --verify` generates a small **sample** pack: one fixture per preregistered
category, each a real git checkout whose deterministic check fails before the
reference fix. `--verify` proves baseline-fails/reference-passes in a scratch
copy, so the generated repositories stay unsolved. It also writes
`<dir>/tasks.json` (fixed `asOf`) and a README:

```sh
node eval/make-fixtures.mjs --out /tmp/eval-fixtures --verify
export DSH_EVAL_FIXTURE_ROOT=/tmp/eval-fixtures
node eval/ab.mjs --tasks /tmp/eval-fixtures/tasks.json --arms A3,A0 --primary A3:A0 --dry-run
# then a real run with your agent/model:
node eval/ab.mjs --tasks /tmp/eval-fixtures/tasks.json --arms A3,A0 --primary A3:A0 \
  --agent-preset deepseek --report /tmp/eval-fixtures/report.json
```

Before a real run, check that the agent answers at all:

```sh
claude -p "Reply with exactly: PROBE-OK" --output-format text   # or your --agent-command
```

An unauthenticated or misconfigured CLI fails per invocation, and the harness
records that as a model failure in every row — a full matrix can look like a
catastrophic regression when nothing was measured.

This pack is **not** the frozen screening/confirmation protocol set and its
results are **not gate evidence**: categories are represented once, there are no
preregistered statistics, and A3 still needs a prepared bank/pages and real
memory. Use it to exercise the pipeline with a model, then prepare the real
fixture sets for P1/P2.

Preparing the bank for the memory arms (A3, A3-VH, A3-H) is the part that makes a
run meaningful, and it is constrained:

- one bank per fixture repository, built from that repository's own history and
  docs (publish pages for architecture, conventions and decisions; ingest the
  files), **never** from the task's expected answer or the target commit;
- cut the history at the task's `asOf` before ingesting, so the bank cannot
  contain the fix it is supposed to recall;
- reuse the same bank for every arm in a run and record it with
  `--fingerprint-out`; a bank that changes between arms turns the comparison into
  noise. `--fresh-bank` only derives a new bank id — it does not seed anything.

The generated pack ships empty banks on purpose, so its memory arms will behave
like `no-memory` tasks until you do this. Two helpers make it concrete:

```sh
node eval/seed-fixtures.mjs --fixtures /tmp/eval-fixtures --dry-run   # plan + bank ids
node eval/seed-fixtures.mjs --fixtures /tmp/eval-fixtures             # one document per file, from the fixture only
```

`eval/agents/memory-lane.mjs` is the agent wrapper for memory arms: it reads the
task prompt from stdin, asks the plugin's lane for that repository's memory, runs
it through the governor exactly as a session would (so the arm's
`retrievalPolicy` / `viewPolicy` / tiers apply), prepends the governed block, and
then runs the real CLI (`HINDSIGHT_EVAL_AGENT_BIN`, default `claude`). It refuses
a non-loopback API URL:

```sh
node eval/ab.mjs --tasks /tmp/eval-fixtures/tasks.json --arms A3-VH,A3-H,A3-T \
  --primary A3-VH:A3-T \
  --agent-command '["node","<repo>/eval/agents/memory-lane.mjs"]' \
  --report /tmp/eval-fixtures/report.json
```

Treat anything from the generated pack as exploratory: one task per category, no
preregistered statistics, and a single model family.

### Sensitive needle set

The sample pack is too easy: both arms pass, so it cannot measure a retrieval
change. `eval/make-needle-set.mjs` generates the opposite kind of task, and a
valid version of it needs four properties that took a few attempts to get right:

- the deployment profile (`timeoutMs`, `retries`, a random endpoint nonce) is a
  **memory document only**; the checkout contains placeholders and nothing else;
- that document is written **outside the checkout** and deleted after seeding, so
  the only way to read it is the injected memory block (an agent can read any
  path, so a file left on disk is not a secret);
- the checker lives outside the checkout and stores only a SHA-256 of the
  expected values, so reading the checker does not reveal them;
- the fixture is a **git checkout** so the harness gives each arm its own
  worktree; without that, the first arm's edit becomes the second arm's answer.

```sh
node eval/make-needle-set.mjs --out /tmp/eval-needles --count 6
node eval/seed-fixtures.mjs --fixtures /tmp/eval-needles   # seeds banks, creates pages, then removes the profile files
DSH_EVAL_FIXTURE_ROOT=/tmp/eval-needles \
  node eval/ab.mjs --tasks /tmp/eval-needles/tasks.json --arms A3-H,A3-T \
  --agent-command '["node","<repo>/eval/agents/memory-lane.mjs"]' --report /tmp/eval-needles/report.json
```

**Pilot (3 tasks, A3-H vs A3-T).** A3-H passed 3/3 at 23,879 tokens per solved
task; A3-T failed 3/3 after 203,281 tokens of exploration per task. That is the
first comparison in this repo where a memory policy changes the outcome, and it
measures the policy's core claim — reading recall as well as pages. It is still
not a compiler comparison: a legacy recall-mode arm would also receive the fact.
The next benchmark to build is the complementary one: a long page whose needle is
buried under distractors, so truncation drops it and the hierarchy view must pick
the right section.

`HINDSIGHT_EVAL_DEBUG_DIR` makes the wrapper dump the exact governed block and the
resolved agent config per run, which is how the leaks above were found.

### The light-ceiling win did not reproduce on a fresh set

The 3/3-vs-0/3 result above was one task. A fresh three-task light set (same
generator, 25 distractor notes and 20 bulk docs per fixture, needle confirmed
retrievable in each raw payload) produced:

| arm | success | attempts | cost/solved (tokens) |
| --- | --- | --- | --- |
| A3-HL | 3/3 | 1.00 | 27,086 |
| A3-ENF | 3/3 | 1.00 | 26,333 |

Paired cost `A3-ENF − A3-HL`: −753 tokens, 95% CI [−1,798, +532], p=0.29; success
identical. So the knobs do not generally raise success: the earlier task was a
case where the baseline genuinely lost the fact, and the floor plus negation plus
the rescue recovered it. On a set where the baseline already keeps the fact they
change little and cost nothing measurable. That is the honest shape of the
improvement: a mechanism that fixes a specific failure, not a broad gain — and
still not a reason to enable either knob by default.

### First positive light-ceiling result (single task, one model family)

Three changes and one harness fix together produced the first comparison in this
repo where the hierarchy arm solves a memory-required task at the light ceiling:

- **evidence floor 30%** — `hierarchyEvidenceFloorPct=30` reserves room for facts;
- **negation-aware ranking** — `hierarchyEvidenceNegation=true` de-ranks the
  near-duplicate profiles that say they are *not* the deployment profile;
- **the rescue fix** — evidence from an oversized page is no longer lost, is
  ranked with the same knobs, can evict weaker admitted lines, and includes
  unadmitted evidence from kept sections;
- **the wrapper fix** — `eval/agents/memory-lane.mjs` now passes the task prompt
  as a user message to the governor. It previously passed only the memory
  message, so every arm was compiled against an empty question.

`A3-HL` (800-token ceiling) vs `A3-ENF` (same ceiling + floor + negation), one
needle task, three repeats:

| arm | success | attempts | tokens per solved task |
| --- | --- | --- | --- |
| A3-HL | 0/3 | 3.00 (9 runs failed) | — |
| A3-ENF | **3/3** | 1.00 | 29,045 |

Success difference +100pp on one task with three repeats; that is a mechanism
check, not a gate result. Both knobs still ship **off**, and the shipped default
retrieval/view policies are unchanged.

### The orphan rescue dropped facts with the page (fixed, then one layer deeper)

The rescue that moves facts out of a page that does not fit had a guard: if the
payload already carried an `未挂接证据` section it returned `null` — so a legal
unattached bullet could silence the rescue and the oversized page's evidence
vanished. That guard is gone: rescued lines now merge into the existing section
(or a new one), ranked by the same knobs, and a payload with no fitting section at
all can still be reduced to its facts. The unit fixture (`a page too big for the
ceiling keeps its facts`, in `test/hierarchy-view.mjs`) pins it.

At the 800-token benchmark the result moved but did not pass: the payload now
carries one evidence line instead of ten, and still not the deployment profile —
the next layer is the budget arithmetic between the tree, the footer and the
rescue, not the rescue's existence.

### Negation-aware admission: a unit win, an end-to-end null

`hierarchyEvidenceNegation` de-ranks a line when a negation cue sits within a
short window of a matched term. On a constructed fixture it flips the choice
exactly as intended: at a 120-token ceiling the default admits “the legacy profile
is *not* the deployment profile” and drops the real value, while the knob admits
the real value instead; the unit check pins that flip and the cue windows.

End to end, on the same 800-token benchmark where the compiler delivers ten
distractor facts, `A3-EN` still failed 0/1 and its payloads contained no
`timeoutMs=4000` at all — even though a direct recall of that bank does return the
real profile line. The payload inspection shows what happens: no page fits at that
ceiling, the profile evidence was attached to the page, and the `未挂接证据`
rescue filled its slots with unattached distractor bullets. The gap is the
**orphan rescue**, not the ranking: a fact that belongs to a page too big to keep
must be rescued on its own merits before admission ranks anything.

### Evidence admission at a light ceiling (null result)

`A3-HL` pins the hierarchy arm to an 800-token ceiling (`maxInjectTokens: 800`,
tiers off) so structure and evidence compete for a third of the usual budget;
`A3-EFL` adds `hierarchyEvidenceFloorPct=30` to the same arm. On the
mid-pressure task both failed 0/1, and the governed payloads (six runs) were
identical: ten evidence lines, none of them the deployment profile.

The reason is not the budget. The compiler does deliver evidence at that ceiling;
it delivers the *wrong* lines. The bank holds three near-identical profiles —
“service 0 deployment profile: timeoutMs=4000…”, “the legacy profile… is not the
deployment profile”, “the canary profile… is not the deployment profile” — and a
length-normalised lexical score ranks the ones that repeat the most query words.
An evidence floor reserves room for facts, and an IDF ranking cannot separate
“legacy” from “deployment”; distinguishing them needs the meaning, not the words.

That is the measured ceiling of the lexical compiler: more admission knobs do not
fix near-duplicate distractors. Any further gain needs semantic scoring (the
deferred embedding work) or a retrieval query that carries the discriminator.

### Compiler-pressure variant (`--bulk-docs`)

`--bulk-docs N` writes `N` long operational documents into the checkout and asks
the page to cover all of them, so the page-sized payload exceeds one turn's
budget while the deployment values still live only in the (deleted) profile
document. That is the shape a compiler benchmark needs: retrieval delivers both
the needle as recall evidence and a page too big to inject whole.

Measured on this machine (two tasks, 30 bulk docs, no extra distractors): the
payload was ~3.2k tokens against a 2.4k budget, and A3-H solved 2/2 at 24,019
tokens, with the needle present in the compiled tree. Adding 25 near-duplicate
profile notes kept the needle retrievable — 1/1 solved at 22,963 tokens, ~10k
characters of payload, 37 evidence candidates — while 60 such notes made the
retriever drop it altogether (see the section below). The usable pressure window
is therefore between "the needle still surfaces" and "the retriever gives up";
both ends are worth pinning for any evidence-admission change.

### When the retriever, not the compiler, is the bottleneck

`make-needle-set.mjs --distractors N` adds near-duplicate operational notes that
share the topic words without the real values, so evidence admission and recall
ranking are under pressure. At `--distractors 60` the benchmark stops measuring
the compiler:

- A3-H solved 1/3 tasks (344,680 tokens on the solved one);
- A3-HR (the same arm with `hierarchyReadAhead`, a 2× read capped at 4,000 tokens)
  also solved 1/3 (388,965 tokens), so reading more did not recover the fact;
- payload inspection explains why: with four neighbours the profile line reaches
  the payload, but among sixty notes the bank's recall no longer ranks it into the
  2,000- or 4,000-token read, and only a query that already contains the value
  surfaces it.

That is a limit of the local retriever's ranking, not of any compiler under test.
Use the set to study recall behaviour (e.g. read-ahead), not to claim a compiler
improvement; the compiler benchmark needs a page-sized payload whose needle lives
inside the page. `hierarchyReadAhead` therefore ships **off** by default and `A3-HR`
stays an exploratory arm with a null result recorded.

### Exploratory sample-pack runs (2026-12-12, not gate evidence)

**The first matrix was invalid, and the fix matters.** It ran `A3-H, A3-VH, A3-T`
once per task while the operator's `~/.hindsight/coding-agent.json` carried
`retrievalPolicy: hierarchy` — a setting the harness copied into the isolated
config for every arm. The control arm was therefore reading hierarchy too, and
the "no difference" result compared three hierarchy variants. `eval/ab.mjs` now
strips `retrievalPolicy` from the base config unconditionally (an arm that wants
it must set it), and `eval/selftest.mjs` asserts the operator's value never leaks
into a run.

The valid comparison is `A3-H` (hierarchy retrieval) against `A3-T` (truncation),
5 tasks × 2 arms × 3 repeats = 30 runs, one model family:

| arm | success | attempts | cost/solved (tokens) | p50 | p95 |
| --- | --- | --- | --- | --- | --- |
| A3-H | 15/15 | 1.00 | 22,802 | 23,470 | 34,509 |
| A3-T | 15/15 | 1.00 | 21,617 | 21,074 | 40,182 |

Paired `A3-H − A3-T`: **+1,185 tokens**, 95% CI [−158.6, +2,310.8], p=0.069;
success and attempts identical, 4 of 5 task clusters signed toward A3-T. So on
this pack hierarchy retrieval does not save tokens; it may cost slightly more.
That is an exercise, not gate evidence — five tasks, one model family, no
preregistered statistics — but it is the opposite of a promotion signal, and the
earlier "−327 tokens" reading must not be quoted.

### The eval wrapper disables the agent's MCP servers (v0.202)

Headless evaluation runs through `claude -p` were wedging: the CLI started its own
codegraph and playwright MCP servers, and a run could sit for 17 minutes without a
token. The wrapper's default arguments now include `--strict-mcp-config
--mcp-config '{"mcpServers":{}}'`; a trivial `claude -p` call then returns in 3.4
seconds. An evaluation agent needs none of those servers. A ten-task end-to-end
run with the fix was still blocked by the CLI's own latency on the needle tasks
(one attempt ran past nine minutes without finishing), so the agent-level
ten-task success rate remains unmeasured; the offline delivery probe and the
single-task runs stand.

### Live delivery after the new defaults (v0.200)

Updated after the overnight views: five hierarchy views after the reload deliver
53 of 126 evidence lines (**42.1%**, avg 1,504 tokens) against 21 of 148 (**14.2%**,
avg 1,577 tokens) before it.

### Live delivery after the new defaults (v0.200)

The plugin was reloaded at 13:50 on 2026-12-14, so the journal now holds hierarchy
views from both sides of the change:

| window | views | avg tokens | avg kept nodes | evidence kept / dropped | delivery |
| --- | --- | --- | --- | --- | --- |
| before (floor 0, 5 pages, full) | 16 | 1,577 | 8.5 | 21 / 127 | 14.2% |
| after (floor 15, 2 pages, slim) | 3 | 1,602 | 9.7 | 31 / 45 | 40.8% |

Small n (three views after the change), but the direction matches the offline
measurements: same token ceiling, nearly three times the evidence delivered.

### The tenth task and recall variance

The ten-task sweep was re-run after the banks settled:

| configuration | delivered | avg tokens |
| --- | --- | --- |
| old, 800 tokens | 8/9 | 790 |
| new defaults, 800 tokens | **9/9** | 791 |
| old, 2,400 tokens | 9/9 | 2,393 |
| new defaults, 2,400 tokens | 9/9 | 2,394 |

At the light ceiling the new defaults rescue one task the old configuration
misses (`s-needle-10-2`); at 2,400 both deliver everything. `s-needle-10-1` still
has no recoverable expected value: its `deployment-profile-1` document exists and
direct recall returns the real profile on some runs (4/4 at one point, 0/3 and
0/5 at others), which is recall variance in the bank, not a compiler gap. The
probe now retries recovery with the prompt and two distilled queries before
declaring a task unrecoverable.

### Ten-task delivery sweep (v0.199)

A fresh ten-task set (`--count 10 --distractors 25 --bulk-docs 20`, prefix
`s-needle-10`) was seeded and probed offline with `fact-delivery.mjs` at both
ceilings:

| configuration | delivered (recoverable tasks) | avg tokens at 800 | avg tokens at 2,400 |
| --- | --- | --- | --- |
| old (floor 0, 5 pages, full) | 9/9 | 785 | 2,393 |
| new defaults (floor 15, 2 pages, slim) | 9/9 | 785 | 2,393 |
| new + negation | 9/9 | 795 | — |
| floor 30 | 9/9 | 785 | — |

The tenth task's expected triple could not be recovered: its real profile line was
not returned by recall in any of five repeat calls with either the task prompt or
a focused query, while the bank's distractor notes were. That is a retrieval-side
gap (the bank's recall ranking), not a compiler one, and it bounds what any
hierarchy change can do on that task. The earlier seed-time check that reported
"10/10 retrievable" used separate `includes` checks and was too loose; the probe
now requires the exact `timeoutMs`/`retries` pair on one line.

So on every task where the fact is retrievable, both the old and the new defaults
deliver it at both ceilings. The measured gains of the new defaults are not in
delivery: they are the contradiction handling (v0.198), the 26% smaller read
(v0.196) and the slimmer structure that lets more distinct evidence fit (v0.197).

### Offline fact-delivery probe (v0.198)

`eval/fact-delivery.mjs` measures whether the exact needle reaches the governed
block without running a model: it recovers the expected triple by matching the
checker's SHA-256 against the deployment profiles the bank returns, then renders
the governed block per configuration and reports delivery and token cost. It
supports a `cap=` key so the light-ceiling case can be probed offline:

```
node eval/fact-delivery.mjs --fixtures /tmp/eval-mid \
  --config old:cap=800,floor=0,page=5,detail=full \
  --config new:cap=800,floor=15,page=2,detail=slim
```

Running it exposed a finding the earlier success numbers hid: on the pressure
task the old configuration **did** deliver the fact, and the model still failed —
the page summary said the deployment values "were not retrievable", and the model
trusted the summary over the evidence. Delivery is necessary but not sufficient;
contradicting prose is its own failure mode.

Slim mode now drops a summary that denies the fact when the section or an ancestor
already carries evidence (`not retrievable`, `not present`, `cannot be stated`,
`未记录`, `无法确认` …), and keeps ordinary summaries. On the six live-bank
questions that lifts delivered evidence slightly further (2,400 tokens: 15.8 → 16.3
lines; labels 2.3 → 2.8) and removes the contradiction from the pressure task's
governed block.

### Slim structure and evidence dedupe (v0.197)

Two changes to what the hierarchy view spends its budget on, measured on the same
six live-bank questions (two-page reads, 15% floor):

- **Slim structure** (`hierarchyStructureDetail`, default `slim`): leaf summaries
  are capped at one ~40-token line with an ellipsis, and child paths are dropped
  (ancestor paths still orient the reader). Labels, ancestor paths and evidence
  all stay.
- **Evidence dedupe**: a line is identified by its text after stripping source
  tags, leading timestamps and trailing `| When:`/`| Involving:` metadata, so the
  same fact copied under different provenance is admitted once. All delivered
  lines are now distinct.

| ceiling | evidence lines full → slim | labels | paths | tokens |
| --- | --- | --- | --- | --- |
| 800 | 1.7 → 4.3 | 1.8 → 2.0 | 1.2 → 1.8 | 512 → 515 |
| 1,400 | 1.2 → 9.0 | 1.7 → 1.8 | 4.5 → 4.0 | 1,114 → 1,100 |
| 2,400 | 2.2 → 15.3 | 2.0 → 2.3 | 5.8 → 5.5 | 2,115 → 2,078 |

The trade is explicit: the model gets far more distinct facts, at the cost of
leaf prose capped to its first line. `hierarchyStructureDetail: full` restores the
old rendering. The light-ceiling needle task still passes 1/1 with the new default
(26,532 tokens per solved task).

### Two-page reads and the bank's own score (v0.196)

The hierarchy branch now reads at most two pages per turn (`hierarchyPageLimit`,
default 2) instead of five, and each page carries the bank's real search score
into the compiler as `打分：<score>` instead of a flat hit prior. On the live bank,
six questions at the 2,400-token ceiling:

| configuration | payload tokens | delivered evidence | labels | paths |
| --- | --- | --- | --- | --- |
| five pages, floor 15% | 17,902 | 2.8 | 2.2 | 6.0 |
| **two pages, floor 15%** | **13,239** | **3.5** | 2.2 | 5.8 |

The read cost drops 26% while delivered evidence rises slightly and the tree keeps
its labels and nearly all its paths. Reading one page cuts the payload to 7,068
tokens but halves the labels, so two is the knee. The light-ceiling needle task
still passes 1/1 with the new default. Both knobs stay configurable
(`hierarchyPageLimit` 1..10; the score marker is ignored after page content, so a
quoted one cannot forge a prior).

### The 15% evidence floor ships on (v0.195)

The ledger below records the floor as "fixes a specific failure". The measured
knee is now the shipped default for the hierarchy view: on the live bank, across
six questions and three ceilings, it multiplies delivered evidence lines by
2.4–3.3× while paths and summaries lose under 10% at the normal and deep ceilings:

| ceiling | evidence lines (floor 0 → 15%) | paths | summaries |
| --- | --- | --- | --- |
| 800 | 1.7 → 3.2 | 1.2 → 0.7 | 0.3 → 0.7 |
| 1,400 | 1.2 → 4.0 | 3.7 → 3.7 | 3.0 → 2.7 |
| 2,400 | 2.8 → 6.8 | 6.0 → 5.7 | 6.0 → 5.3 |

At the light ceiling the floor alone turns the memory-required needle task from
0/3 to 3/3 (A3-HL pinned to 0 vs A3-HL15, three repeats, 39,473 tokens per solved
task against 136,935 tokens of failed attempts). One task, one model family — a
mechanism result, not a gate result — but it is the first change in this campaign
that improves an outcome at the shipped settings. The hierarchy view itself stays
opt-in; `hierarchyEvidenceFloorPct` remains configurable (0..60) and the floor
falls back to the whole ceiling rather than emitting an empty payload.

### A hit page's prior reaches its paragraphs (v0.209)

The auto-refresh question exposed a cross-language gap: the bank's page search
returned `Key Decisions` at score 1.0 and `Conventions` at 0.976 for the Chinese
question, but the compiler's hit prior only lifted the page heading. The English
paragraph carrying `refresh_after_consolidation=false` shared almost no words with
the Chinese question, scored 0.21, and was not selected — truncation kept it only
because it sat inside a contiguous section.

A hit page now passes 75% of its prior (0.2 × score × 0.75) to its descendants, so
paragraphs of a page the bank called relevant stay eligible across a language gap.
The auto-refresh question's view now contains `refresh_after_consolidation`; six
live questions are essentially unchanged (evidence 5.0 / 11.7 / 19.7 at 800 /
1,400 / 2,400; labels, paths, summaries the same), and the ten-task needle set
still delivers 9/9 at 800 and 2,400.

### Slim excerpts and lists follow the question (v0.208)

A page-body question about page auto-refresh (`refresh_after_consolidation`) showed
truncation keeping an identifier that the hierarchy view dropped. The identifier
sits late in a long paragraph, and the slim summary always cut the paragraph's
first ~40 tokens. Slim now takes query terms: a prose excerpt is cut around the
sentence containing the earliest matched term, and a bullet list keeps the bullets
that match the question before filling the rest of its 200-token budget.

Six live questions are unchanged by this (evidence 5.3 / 11.8 / 19.8 at 800 / 1,400
/ 2,400; labels, paths, summaries and tokens the same), so it is a correctness
improvement rather than a delivery gain. On the auto-refresh question the
identifier is still absent from the view, but for a different reason: its paragraph
node scores 0.21 semantic / 0.30 joint and is not selected at all, while truncation
keeps it as part of a contiguous section. The view is more selective than
truncation about prose; that trade-off is deliberate.

### Summary cap is tunable; default stays readable (v0.207)

At the 2,400-token ceiling the token breakdown of a hierarchy view is dominated by
summaries: of ~2,122 tokens, 1,103 are `摘要：` lines, 115 paths, 120 labels, 88
evidence and 644 other body lines. Tightening the prose cap (new
`hierarchySummaryTokens`, 10..80, default 40) trades context for evidence on the
six live questions:

| cap | evidence at 800 | at 1,400 | at 2,400 |
| --- | --- | --- | --- |
| 40 (default) | 5.3 | 11.8 | 19.8 |
| 25 | 5.3 | 11.8 | 21.0 |
| 15 | 5.3 | 12.7 | 21.2 |

Labels, paths and summary counts are unchanged at every cap. The gain is real but
modest and costs context on "why" questions, so 40 remains the default and the cap
is exposed as a setting for users who want more facts.

### QA with the shipped defaults and the agent-CLI limit (v0.206)

The memory-QA set was also run with the shipped-defaults arm at the light ceiling
(`A3-HL15RN`, 800 tokens): **2/3** passed. The failing question
(`qa-llm-stack`) had no `answer.md` on any of three attempts, while the governed
block at 800 tokens contained all five expected keywords (`venv`,
`hindsight-api-slim`, `hindsight-embed`, `1.3.0`, `onnx`). That is an agent output
problem, not a delivery miss; at the adaptive ceiling both `A3-H` and `A3-HV`
pass 3/3.

The ten-task needle run at the agent level is still not measurable: without a
turn cap the CLI can sit for many minutes on a task; with `--max-turns 12` the
first task passed but two others ended with `agent-exit-1` (turn cap) before the
checker ran. Delivery is measured offline instead (9/9 at 800 and 2,400 for the
shipped defaults). A reliable agent-level ten-task number needs a CLI or model
endpoint that finishes a task in a predictable time.

### Slim mode no longer truncates bullet lists (v0.205)

While probing a page-body question for a harder QA task, the hierarchy view lost
page facts that truncation kept: under "Local-only policy as an architectural
boundary" the page lists three layers as bullets, and slim's summary cap treated
the whole list as one leaf body, keeping only the first bullet. `requestHindsight`
and `probeServer` were in the dropped bullets.

Slim now distinguishes list bodies from prose: prose still gets the one-line
~40-token cap, while a list keeps whole leading bullets up to a 200-token budget
and marks a cut with `…`. On the six live questions with read-ahead and negation
on, delivered evidence is 10.3 lines at 1,400 and 18.8 at 2,400 (17.8 with
unbounded lists, 20.3 before the fix at 2,400 — the bullets cost about a line and
a half of evidence). The local-only question now keeps all three layers and
`probeServer`. A list of thirty bullets keeps its head and ends with `…`.

### A memory-only page question at agent level (v0.212)

A fifth QA question was added around a page-only fact that the repo's README does
not state: the known pitfall of `/hindsight retain --global` (the memory records a
P1 defect where the flag silently wrote into the project bank). Offline on the
pages payload, the hierarchy view kept the evidence line and query-aware truncation
missed it.

At agent level the difference did not hold. A first single run had A3-VH pass on
attempt one and A3-T fail then pass on attempt two; a three-repeat run then had
both arms pass 3/3 (A3-T 110,004 tokens per solved task, A3-VH 151,655). The agent
can recover the answer without the injected line, so the question does not separate
the views; the one-run gap was variance. The QA set stays a regression check.

### View vs truncation on the same payload (v0.211)

The delivery probe now accepts `view=truncate|hierarchy` so the two views can be
compared on identical payloads. On the ten-task needle set and the two bulk-page
tasks both views deliver everything: 9/9 at 800 and 2,400 tokens and 2/2 at both,
with identical average tokens. The view's contribution is structure, not more
facts, once the payload contains the fact in a top section.

A fourth QA question ("这个插件有哪些页面、各页面记录什么？") was added because
offline the view lists all four page names while query-aware truncation keeps only
one. At agent level both arms still passed 4/4 (A3-H 20,621 and A3-HV 20,723
tokens per solved task) — the page names also appear in the repo's own README and
docs, so an agent can answer without memory. The QA set remains a regression check.

### Memory-QA spot check (v0.204)

A small three-question QA set was built to see the view on real questions rather
than delivery counts. The questions have answers only in project memory (nothing
in the repo mentions them): the local Python venv and package versions, the LLM
gateway the daemon uses for extraction, and the user's response-language
preference. The agent must write a short Chinese answer to `answer.md`; a checker
accepts it only if the key facts appear.

Arms `A3-H` (hierarchy retrieval, truncation view) and `A3-HV` (the same payload,
hierarchy view; new arm) both passed **3/3** at 1.00 attempts, at 20,161 and 20,230
tokens per solved task. The hierarchy view neither helped nor hurt: these three
questions were easy enough that truncation also kept the answers. The QA set is a
regression check, not a discriminator; a harder set would need answers that sit
deep in long pages so truncation drops them while the view's evidence admission
keeps them.

### Read-ahead plus negation-aware admission ship on (v0.203)

Read-ahead (a fact question reads twice its recall budget, capped at 4,000 tokens)
was previously a null result on needle sets. With the floor, slim structure and
exact dedupe in place it now adds delivered evidence on the live bank:

| ceiling | evidence lines base → read-ahead+negation | labels | paths | tokens |
| --- | --- | --- | --- | --- |
| 800 | 4.7 → 5.5 | 2.3 → 2.3 | 1.5 → 1.3 | 511 → 518 |
| 1,400 | 9.3 → 11.7 | 2.5 → 2.5 | 3.8 → 3.5 | 1,112 → 1,116 |
| 2,400 | 16.0 → 20.3 | 2.5 → 2.3 | 5.2 → 4.8 | 2,093 → 2,109 |

The ten-task needle set keeps the picture honest: at 800 tokens read-ahead alone
delivers 8/9 (one task loses its fact to the larger candidate pool), while
read-ahead plus negation-aware admission delivers 9/9 — the same as before the
change. At 1,400 and 2,400 all three configurations deliver 9/9. Retrieval latency
was not worse in six live questions (276 ms average with read-ahead against
316 ms without; noise at this sample size). The pressure task passes with the new
defaults (A3-HL15RN, 25,047 tokens per solved task). Read-ahead costs a larger
recall read but does not change the inject ceiling; negation only re-ranks lines.

### Fix: score markers only ride the hierarchy view (v0.222)

v0.215 gated `withScores` only by "in the hierarchy branch", so a profile with
`retrievalPolicy: hierarchy` but an explicit `viewPolicy: budgeted` or `utility`
still had the `‹s=0.93›` marker on its recall bullets — and those views do not
strip it. The marker is now attached only when the resolved view is the hierarchy
view (`settings.viewPolicy` not `budgeted`/`utility`, where the default
`truncate` infers hierarchy). A test pins both sides with scored recall results.

### Fix: score markers broke page-bullet dedupe (v0.221)

The v0.215 marker suffix made `fuseHierarchyChannels` stop recognising a recall
bullet that a page already carries: `alreadyInPage` compared "The foo bar is 123.
‹s=0.9000›" against the page text and missed, so the bullet was re-added as
evidence (dedupe 1 → 0 on a constructed fixture). The fusion now compares the
bare bullet (marker stripped) for the matcher and the covered check while keeping
the marker in the bullet it emits for the compiler. A regression test pins the
dedupe count to the marker-free case.

### Fix: score markers could leak through the null-view fallback (v0.220)

The hierarchy recall bullets carry the `‹s=0.93›` semantic-score marker.
`hierarchyView` strips it from its nodes — but when the view returns null (e.g. a
one-bullet recall: fewer than two nodes and fewer than two evidence lines) the
governor falls back to truncation on the same text, marker included. Added
`stripEvidenceScoreMarkers` and used it for the fallback base text; a unit test
covers the one-bullet null-view case. Default view unchanged.

### A semantic tie-break also lowers the count (v0.219)

Using the recall semantic score only to break equal lexical scores lowered the
six-question evidence counts too (800 5.2 → 4.8, 1,400 11.3 → 11.0, 2,400 19.7 →
19.2). Reverted. With semantic rank, blend, zero-overlap fallback and now the
tie-break all negative, the semantic score is not used in evidence ranking.

### Zero-overlap semantic fallback also does not pay (v0.217)

A milder use of the recall scores — under the default `overlap` rank, give a line
whose lexical overlap is zero `semantic × 0.5` — kept the ten-task needle delivery
at 9/9 but lowered six-question evidence counts (800 5.2 → 5.0, 1,400 11.3 → 10.8,
2,400 19.7 → 19.0): the zero-overlap semantic lines displace lexical ones. Reverted;
the default stays `overlap` and the semantic score is not used in ranking.

### Semantic blend looked good on counts but not on delivery (v0.216)

A 0.7/0.3 overlap+semantic blend improved the six-question evidence count without a
loss (800 5.2, 1,400 11.8, 2,400 21.0) — but the ten-task needle set at the light
ceiling fell from 9/9 to 6/9 (three tasks lost the fact to semantically-similar
noise). Count is not quality: the blend was reverted and only the `semantic`
experimental rank (not a default) remains. The delivery probe gained a `rank=`
key for this comparison.

### Semantic evidence ranking is a mixed result (v0.215)

With recall scores kept, `hierarchyEvidenceRank: semantic` ranks evidence lines by
the bank's `scores.semantic` (the score rides the recall bullet as a `‹s=0.93›`
marker that the compiler strips before rendering). Six live questions:

| ceiling | evidence lines overlap → semantic | labels | paths | tokens |
| --- | --- | --- | --- | --- |
| 800 | 5.2 → 4.5 | 2.5 → 2.5 | 1.0 → 1.0 | 517 → 510 |
| 1,400 | 11.3 → 11.8 | 2.3 → 2.3 | 2.7 → 2.7 | 1,109 → 1,111 |
| 2,400 | 19.7 → 21.0 | 2.7 → 2.7 | 4.7 → 4.7 | 2,115 → 2,109 |

It gains at the normal/deep ceilings but loses a line at the light ceiling, and a
semantic ordering is not strictly better for a short budget. The default stays
`overlap`; `semantic` is an experimental setting.

### Recall scores are kept, not dropped (v0.214)

Hindsight's recall response carries per-item retrieval scores (`scores.semantic`
about 0.9, `scores.final` about 1.1, `scores.keyword`). The http-client normalizer
used to drop them, so every evidence ranking step was lexical only. `recallMemories`
now keeps `scores` (`final`/`semantic`/`keyword`) on each result — an additive field
for a semantic evidence-ranking experiment. No ranking behaviour changes yet.

### Two more ranking ideas measured after the defaults (v0.210)

Re-tested under the current defaults (read-ahead, negation, slim, floor 15) on the
six live-bank questions:

- **IDF evidence ranking** is now *worse* than overlap: delivered evidence 3.8 vs
  5.3 lines at 800 tokens, 8.8 vs 11.8 at 1,400 and 17.7 vs 20.0 at 2,400. With a
  larger candidate pool the rare-term weights favour long lines that cost more
  budget per fact. Stays off.
- **Score-per-length (density) ranking** (`score / sqrt(cost)`) produced output
  identical to overlap at all three ceilings (5.0 / 11.7 / 19.7 evidence lines).
  The candidate lines are close enough in length that the ordering does not change;
  reverted rather than kept as an untested knob.

### Null results on the way to the defaults (v0.201)

Three ideas were implemented or prototyped and measured before being dropped:

- **Near-duplicate suppression** (Jaccard ≥ 0.7 over normalised word/CJK-bigram
  sets, on top of exact dedupe): identical output with the switch on and off on
  the six live-bank questions at all three ceilings (4.7 / 8.5 / 15.3 evidence
  lines either way; 0.00 / 0.17 / 0.17 remaining near-duplicate pairs). Exact
  dedupe already covered the bank; the extra complexity was reverted.
- **Distilled recall query** for fact questions ("deployment profile exact values
  timeoutMs retries endpoint"): the raw prompt and the distilled query both
  returned the real profile 3/3 on nine of the ten needle tasks and 0/3 on the
  tenth. No gain; not shipped.
- **Document fallback** (search documents by title when recall misses): works on
  the needle fixture because its document ids are descriptive
  (`deployment-profile-1`), but real-bank document ids are UUIDs, so title
  matching cannot generalise. Rejected before implementation.

## Optimization ledger

Every knob added while looking for a retrieval gain, with what it measured. None
of them ships on; the shipped defaults are unchanged.

| knob | arm(s) | measured | verdict |
| --- | --- | --- | --- |
| `hierarchyReadAhead` | A3-HR | 60-distractor set: 1/3 vs baseline 1/3 | null — the retriever stopped ranking the fact at all |
| `hierarchyEvidenceFloorPct` | A3-EF, A3-EFL, A3-ENF | 2,400-token task: identical payload; 800-token task: recovers the fact when the baseline lost it | fixes a specific failure; no broad gain |
| `hierarchyEvidenceRank: idf` | A3-EFI | 2,400-token task: identical payload | null on the available sets |
| `hierarchyEvidenceNegation` | A3-EN, A3-ENF | unit fixture flips to the real fact; 800-token task: passes only with the floor and the rescue fix | conditional — keep off |
| rescue fixes (merge / evict / include kept-unadmitted) | default behaviour | unit fixtures + one 800-token task | kept — facts are no longer lost |
| wrapper context fix | all arms | regression test: the task prompt selects the matching fact | kept — an evaluation bug, not a product change |

The honest summary: the compiler's lexical ceiling is real. Facts are no longer
*lost* by the machinery (that was a bug, fixed), but delivering the *right*
near-duplicate fact needs meaning, not more ranking knobs. The next real step is
the deferred semantic work, and it should start with a corpus that shows the
lexical ceiling mattering in production.

## Randomized assignment planning (experimental P2R)

P1/P2 are paired designs: every task runs under every arm. A later P2R
cost/effect question may instead want one randomized arm per task/repeat.
`eval/assignment.mjs` plans that assignment deterministically and validates a
frozen manifest; `eval/ab.mjs --assignment <file>` then runs only the assigned
arm for each task/repeat:

```sh
node eval/assignment.mjs --tasks tasks.json --arms A3,A0 --seed 7 --repeats 2 \
  --out experiments/p2r-assignment.json
node eval/ab.mjs --tasks tasks.json --arms A3,A0 \
  --assignment experiments/p2r-assignment.json --report experiments/p2r.json
```

The planner stratifies by task category and balances arms within each category
(counts differ by at most one when the category size allows), using a
sha256-based deterministic shuffle of the seed. The manifest records
`counterfactual:false` and the plan only. This is **not** a paired P1/P2 run:
`--primary` gates assume paired rows, and the harness warns when both are used;
propensities/causal effects are neither estimated nor claimed. Freeze the seed
and manifest before running; treat any result as exploratory until a
preregistered estimator exists.

## Task file

```json
{
  "tasks": [
    {
      "id": "fix-failing-test",
      "prompt": "Fix the failing test in test/parser.test.mjs ...",
      "cwd": "C:/work/fixture-repo",
      "check": ["node", "--test", "test/parser.test.mjs"],
      "maxAttempts": 3,
      "checkCwd": ".",
      "env": { "FIXTURE_MODE": "strict" }
    }
  ]
}
```

- `id` (unique non-empty string), `prompt` (non-empty), `cwd` (directory) and
  `check` are required.
- `check` accepts a string (`"node script.js --flag"`), an argv array, or
  `{ "command": "...", "args": [...] }`; it is spawned without a shell and its
  exit code is the pass/fail truth. For real grading use an array/object so
  quoting is unambiguous.
- `maxAttempts` (optional, integer >= 1) overrides `--attempts`.
- `checkCwd` (optional) resolves relative to the run cwd (worktree when
  isolated, otherwise `task.cwd`).
- `env` (optional) is merged into the agent and check environments. Precedence:
  `process.env` < `task.env` < `arm.env` < eval-pinned
  `HINDSIGHT_HARNESS=eval`, `HINDSIGHT_ARM=<arm>`, `HINDSIGHT_ATTEMPT=<n>`.
- `category` (optional, one of `convention`, `needle`, `stale-trap`,
  `multi-turn`, `no-memory`): the task prototype used by the P1/P2 gate. Missing
  or unknown categories are reported by the task-set audit; `--strict-task-set`
  turns a missing category or a drifted mix into a load error.
- `cwd` and `checkCwd` may use `${VAR}` / `$VAR`; the variable is expanded from
  the environment when the task file is loaded and left literal when unset. The
  committed templates use `${DSH_EVAL_FIXTURE_ROOT}/...` so one file works on
  any machine once that root names the prepared fixture repositories (an unset
  root shows up as `[cwd missing]` in `--dry-run`).
- `asOf` (required when any selected arm uses memory): the ISO instant when the
  task's history was frozen. A future cutoff is refused, and when `baseSha` is
  also given, a starting commit created after the cutoff is refused — the
  starting tree could already contain the fix.
- `set` (optional, `screening` or `confirmation`): the two sets must not reuse
  the same checkout and prompt, so the confirmation set is not chosen by the
  tasks it confirms; the same `baseSha` may not be recorded in both sets either,
  so the confirmation set also cannot be selected by the checkout it confirms.
- `exclude` (optional): commit or PR references that must stay out of the task's
  history; naming the starting commit there is refused, and a hex-SHA entry that
  is an **ancestor** of `baseSha` is refused too (the starting tree already
  contains the fix). PR-style refs (`#123`, `PR-123`) and prose are not resolved
  as commits. When git cannot answer the ancestry question the audit records an
  additive `warnings` entry; call the API with `requireAncestry: true` to make
  that fatal.
- `baseSha` (optional): the expected pre-fix base commit, checked against
  `asOf`, `exclude` and — for hex-SHA excludes — git ancestry when `cwd` is
  present.
- `rubric` (optional): an LLM-as-a-Judge rubric for deliverables with no
  deterministic oracle. The deterministic `check` still decides pass/fail; the
  rubric score is advisory and is only computed when a judge is configured.
  Schema:

  ```json
  "rubric": {
    "passScore": 0.75,
    "criteria": [
      { "id": "evidence", "description": "Cites concrete files and lines.", "weight": 3 },
      { "id": "accuracy", "description": "Claims match the repository.", "weight": 2,
        "min": 0, "max": 1 }
    ]
  }
  ```

  `id` and `description` are required; `id`s must be unique; `weight` defaults
  to `1` (finite, `> 0`); `min`/`max` default to `0`/`1` (finite, `min < max`,
  one scale per criterion); `passScore` defaults to `0.7` (finite, `0..1`).
  The rubric is validated while the task file is loaded, so a typo fails before
  any worktree or agent run. `eval/tasks.example.json` includes a
  code-review task with a rubric.

Leak prevention is a harness error, not a warning: evidence that cannot show its
own history cutoff is not evidence. The audit runs for `--dry-run` too, and the
resolved rules are printed (or included in `--json`) as the `leakage` field.
Starting from a commit that descends from the excluded fix is refused as well:
for every hex-SHA `exclude` entry the audit asks
`git -C <cwd> merge-base --is-ancestor <excludeSha> <baseSha>`. Exit 0 (yes) is
a problem; exit 1 (no) is proof; anything else (git unavailable, unknown commit,
timeout) is recorded in `warnings` next to `problems` — the `leakage` object
gains a `warnings` array while `ok` still depends only on `problems`. Pass
`requireAncestry: true` to `auditTaskLeakage`/`assertNoLeakage` (API option, not
a CLI flag) to make an unanswerable ancestry check fatal.

Tasks must be deterministic: no wall-clock, network or unseeded randomness
dependence, and the check must be runnable in a fresh checkout.
`eval/tasks.example.json` is a schema template: its `cwd` values are placeholder
fixture paths, so create your fixture repositories (or edit the paths) before
running it. A dry run marks such tasks with `[cwd missing]`.

## Isolation

For a task whose `cwd` is inside a git repository and isolation is enabled
(default), the harness:

1. resolves `git rev-parse --show-toplevel` and the base commit SHA;
2. creates a **detached** worktree in a unique temp directory
   (`<os.tmpdir()>/dsh-hindsight-eval-worktrees/...` by default;
   `--worktree-root` overrides the parent);
3. reuses that worktree for every attempt of the run (`git reset --hard
   <baseSha> && git clean -fdx` between attempts with
   `--reset-between-attempts`, so committed and ignored state from earlier
   attempts cannot leak into later ones);
4. removes it with `git worktree remove --force` + `git worktree prune`
   (`--keep-worktrees` keeps it for inspection).

A task whose `cwd` is a subdirectory of the repository runs in the matching
subdirectory of the worktree, not at its root.

The base SHA of every worktree is recorded in `report.worktrees[]` together with
the task's repository-relative `rel` offset and the resolved `cwd`, so a result
can be reproduced from that commit. The main checkout is never written to.
Only isolated runs appear there: non-git `task.cwd` directories run in place
(`--no-isolate` does the same everywhere) and are visible in the report only
through their rows, the experiment's `isolate` flag and the dry-run plan.

## Arm matrix and gates

Gate ids (`P0`-`P3`) and arm names (`R0`-`R2`, `A0`-`A5`) are **local naming
conventions for this suite**, not upstream plugin/API names. The matrix lives in
[`eval/arms.example.json`](arms.example.json); `--arms` takes a CSV of names from
that file, a custom arms JSON file, or an inline JSON array. Default arms are
`A0,A2,A3`.

| Gate | Question | Arms | Preregistered primary |
| --- | --- | --- | --- |
| P0 | Failure-feedback protocol: does structured failure information reduce attempts? | R0 no hint, R1 raw error, R2 structured pitfall | `R2:R0` |
| P1 | Memory source: do Hindsight Pages beat no memory and handwritten conventions? | A0 no memory, A1 handwritten conventions, A2 reflect, A3 pages. A3-C is a later ablation, not the primary | `A3:A1` (A3-C vs A3 only after the screening preflight) |
| P2 | Injection view/budget: truncation vs Budgeted View at equal memory and equal pinned budget | A3 unbounded native pages, A3-T tuner truncation, A3-V Budgeted View; A3-U (utility compile), A3-R (adaptive router), A3-H (hierarchy retrieval) and A3-VH (hierarchy view pinned, retrieval unchanged) are exploratory candidates | `A3-V:A3-T` (secondary `A3-V:A3`; A3-U/A3-R/A3-H/A3-VH are reported next to A3-T/A3-V, no gate yet) |
| P3 | Fact provenance: oracle-promoted facts vs raw session facts | A4 oracle-promoted facts, A5 raw session facts | `A4:A5` |

`--primary TREATMENT:BASELINE` is preregistration: the report always shows the
difference **treatment − baseline** (negative cost/attempts favours the
treatment; positive success favours it). Set it before the run; do not choose a
comparison after seeing the data.

Some arms cannot be expressed by environment variables alone and list this in
`requires`. Selecting such an arm **fails fast with the missing setup** unless
`--allow-unmet-requires` is passed, because the harness cannot verify that the
setup was done; the flag only records the operator's assertion and warns on
stderr. The same gate applies to `--dry-run` (the plan itself is what the flag
unlocks); a plan lists every arm's `hint`/`requires`.

- **A1/A3/A3-T/A3-V/A3-U** pin memory and governance entirely in arm env (`index.js`
  `TUNER_ENV_KEYS` and `eval/agents/openai-compatible.mjs` both honor
  `HINDSIGHT_TUNER_*`), so a run never depends on the shared config row:
  - `A3` = pages injection with the governor off
    (`HINDSIGHT_TUNER_MAX_INJECT_TOKENS=0`, `budgetPolicy=off`): the memory
    value treatment and the P2 unbounded upper bound.
  - `A3-T` = pages, `maxInjectTokens=2400`, `budgetPolicy=adaptive`, tiers
    `800/1400/2400` via `HINDSIGHT_TUNER_BUDGET_TIERS`, calibrated token
    accounting, `viewPolicy=truncate`, `repeatPolicy=skip`,
    `verifyReminder=true`, `pageSearchLimit=12`: the P2 truncation baseline.
  - `A3-V` = everything A3-T pins, with `HINDSIGHT_TUNER_VIEW_POLICY=budgeted`
    (Budgeted View + P36 evidence anchors): the P2 treatment.
  - `A3-U` = everything A3-T pins, with `HINDSIGHT_TUNER_VIEW_POLICY=utility`
    and the default `HINDSIGHT_TUNER_UTILITY_ALPHA=0.75`: the utility context
    compiler ranks blocks by
    `U = wr*R + we*E + wf*F + wh*H - wd*D - wk*K` divided by `tokens^alpha`,
    never forces the budget full, and mounts parent headings. `freshness` and
    `historical` are reserved zeros today (no page/commit metadata is in the
    recall payload), so a nonzero weight there has no effect. A3-U is a
    **candidate for a later P2R question** (utility selection vs
    truncation/budgeted view), not a preregistered primary. Ablate per run with
    `HINDSIGHT_TUNER_UTILITY_ALPHA=0.5|0.75|1.0` and
    `HINDSIGHT_TUNER_UTILITY_WEIGHTS='{"redundancy":0.2,...}'` (a partial JSON
    object merges over the defaults); the per-view journal row records the
    effective alpha/weights/policyVersion.
  - `A3-R` = everything A3-T pins, plus
    `HINDSIGHT_TUNER_RETRIEVAL_POLICY=adaptive` (and the shipped
    `HINDSIGHT_TUNER_UNIFIED_DEADLINE=true`): one deterministic router chooses
    pages, recall, or pages-then-recall from the prompt and a single absolute
    deadline bounds the turn. It is a **candidate**, not a preregistered
    primary: report it beside A3-T, judge it with `costPerAssigned` and p50/p95
    latency as well as success/MIDR, and do not promote it because injected
    tokens fell alone. The journal carries one `retrieval_policy` row per turn
    (action, reason, policyVersion) so a result can be attributed to the router.
  - `A3-H` = everything A3-T pins, plus
    `HINDSIGHT_TUNER_RETRIEVAL_POLICY=hierarchy` and the shipped unified
    deadline. `viewPolicy` stays `truncate`: an over-budget recall uses the
    hierarchy compiler only because retrieval selected it (`inferred: true`).
    Fact questions recall then read pages; summary and relation questions read
    pages then a smaller leaf recall. It is a **candidate**, not a
    preregistered primary. Compare it with A3-T on success, MIDR,
    `costPerAssigned` and latency. Do not promote it because the prompt got
    shorter. The weights are uncalibrated and the component scores are lexical,
    not embeddings.
    Three rows let a run be attributed without re-reading the code: the
    per-turn `retrieval_policy` row carries `grain`, `channels`,
    `recallBudget`, `attached`, `unattached` and (when it happens) `deduped`;
    the `inject_view` row carries `reasons`, which counts the kept sections by
    `seed` / `ancestor` / `child` / `sibling` / `merge` / `related` /
    `unattached`, plus `evidence.kept` and `evidence.rescued`, which separate
    the fused evidence that reached the model from the part that had to move to
    `未挂接证据` because its page did not fit, plus `hits`, the kept sections
    that carry the bank search prior; and `status` prints one
    `hierarchy` line with the turn count,
    grain mix and attached/unattached totals. `attached` near zero on a bank
    with pages means the recall bullets and the page text are not meeting, not
    that the tree is empty.
- **Memory views / decision traces:** every governed turn also writes one
  `memory_view` row (delivery mode, block-id counts, content-hash prefix) and
  one `memory_decision` row plus a line in
  `<DSH_HOME>/storages/dsh-hindsight-tuner/decisions.jsonl`. Traces are
  content-free and deterministic (`propensity=1`, `outcome=null`), so they do
  not support counterfactual/off-policy numbers. To attribute them to task
  outcomes:
  1. Run with the in-process preset and a trace directory:
     `node eval/ab.mjs … --agent-preset deepseek --trace-dir experiments/p1-traces --report experiments/p1.json`.
     The report then carries `trace: {dir, env, captureErrors}` and every
     attempt row that captured a session id carries `sessionId`; missing ids
     never fail a run and are counted instead. Session ids include a random
     suffix, so two attempts cannot collide in the same millisecond.
  2. Join offline:
     `node eval/outcomes.mjs --report experiments/p1.json [--traces experiments/p1-traces] [--journal <tuner.jsonl>] [--json] [--out outcomes.json]`.
     With `--journal`, the loaded traces are audited against the governor's
     `memory_view` rows and the output adds a `viewIntegrity` block
     (`checked/matched/missing/sessionMismatch/unverifiable/duplicateViews`) plus
     a `views verified M/N` line. This cross-checks **two record-only local
     sources**: a match means the plugin journaled a `memory_view` row for that
     session+view id, not that the model received or used it. Missing rows are
     **not tampering evidence** — journaling can be disabled
     (`HINDSIGHT_TUNER_DECISION_TRACE=0`), rotated past the inspected tail, or
     unflushed. A missing/unreadable `--journal` exits 1 (the promise to check
     could not run); an existing journal with zero `memory_view` rows reports
     `0/0` with a warning and exit 0. The journal reader is a bounded tail
     (newest ≤5000 rows / ≤1 MB), so coverage is tail-relative, and
     `duplicateViews` is a journal-duplication signal, not proof of double
     delivery. Output stays aggregate-only.
     The writer keeps the active `decisions.jsonl` plus up to five rotated
     segments (`.1`…`.5`, ~1 MB each, ~5 MB total by default); the loader reads
     bounded segments (`.1`…`.9`, 1 MB/segment, 10 MB overall, newest window
     kept) and reports `segments {read, available, truncated}` — a truncated
     read warns on stderr instead of silently shrinking the join. It accepts
     only a **unique** trace per session (duplicates are reported as ambiguous,
     never picked arbitrarily), and groups success, attempts, tokens, cost and
     duration by arm × action. The output's `traces` coverage block states how
     many segments were loaded and whether any were dropped.
  3. Treat the result as **observational**: propensity is fixed at 1, actions
     are deterministic, and assignment is not randomized. The output says
     `counterfactual:false` and must not be used as a promotion gate or as a
     causal effect; unjoined rows, ambiguous sessions and skipped trace lines
     are reported rather than silently dropped. Capture only works for the
     in-process `openai-compatible` preset (the default `claude` CLI emits no
     session id); a session with several traces is excluded from groups.
- **Multi-provider zero-CLI preset:** pass `--agent-preset deepseek|openai|anthropic|ollama`
  (or `HINDSIGHT_EVAL_AGENT_PRESET`) to run `eval/agents/openai-compatible.mjs`
  without external `claude` CLI or agent bundles.
- **A1** needs either the fixture repository to contain the handwritten
  conventions file (AGENTS.md/CLAUDE.md) before worktrees are created, or the
  same conventions delivered as a written hint: set `HINDSIGHT_EVAL_HINT` in the
  arm's `env` and point `--agent-command` at `node eval/agents/claude-hint.mjs …`
  (see below).
- **A4/A5** need two differently seeded banks; run each bank as its own
  experiment with its own fingerprint, or pin a per-arm `HINDSIGHT_BANK_ID`.
- **A3-C** uses the same plugin settings as A3. The only difference is unowned
  cluster pages in a copy of the bank. Draft and screen them with
  `node eval/cluster-preflight.mjs <preflight.json>` (`eval/cluster-preflight.mjs`).
  Screening prompts decide τ, membership, and page text. Confirmation prompts
  do not. Fingerprint each bank separately, then compare the two reports with
  `pairedComparison` as A3-C − A3. A3:A1 stays the P1 primary.
- `HINDSIGHT_EVAL_HINT` is an eval-only convention for the agent command
  wrapper; it is not a plugin knob.

The harness writes the task prompt to the agent's **stdin**, so a wrapper is
what turns `HINDSIGHT_EVAL_HINT` into prompt text. `eval/agents/claude-hint.mjs`
reads stdin, prepends a non-empty hint (separated by `\n\n---\n\n`), runs the
real `claude` CLI with the same arguments, and pipes the modified prompt to it;
with an empty hint the prompt passes through unchanged, so one command serves
every arm:

```bash
--agent-command '["node","<repo>/eval/agents/claude-hint.mjs","-p",
                   "--output-format","json","--permission-mode","acceptEdits"]'
```

Use it for the gate P0 arms (R1/R2 failure feedback) and for A1. `report.json`
still records each arm's `hint` as metadata; the wrapper is the only component
that acts on it.

## P1/P2 evidence protocol

Two preregistered causal questions decide whether the memory governor ships:

- **P1 — is memory worth more than handwritten conventions?** `A3` (pages, no
  budget governance) versus `A1` (no Hindsight injection; a handwritten
  `AGENTS.md`/`CLAUDE.md` stays in the checkout). Primary `A3:A1`.
- **P2 — does Budgeted View beat truncation at the same budget without
  degrading tasks?** `A3-V` (budgeted view) versus `A3-T` (truncate) at the same
  pinned ceiling, with `A3` (unbounded) as the upper bound. Primary
  `A3-V:A3-T`, secondary `A3-V:A3`.

**A3-VH separates the compiler from the double read.** A3-H turns on hierarchy
retrieval and gets the hierarchy compiler only because retrieval selected it
(`inferred: true`); A3-VH pins `viewPolicy: hierarchy` with retrieval left at
the default, so `A3-VH:A3-T` measures the tree compiler and `A3-H:A3-T`
measures reading both altitudes. Run them together when you want to know which
of the two moved cost or success.

**A crude exact-phrase probe on this machine is not flattering.** With the global
preference block split off the same way the governor does it, three questions and
their target phrases were run through the tree and through query-aware truncation
at equal memory budgets. The tree carried the target phrase in 0/3 cases at 800,
1/3 at 1,400 and 1/3 at 2,400; truncation carried it in 1/3, 2/3 and 2/3. One case
was inspected: the page was kept, but the tree admitted the evidence line that
overlapped the question's wording most and dropped the specific
`autoInject=recall` line, while truncation happened to keep the page prose that
mentioned it. Exact-phrase presence is not task success and three questions are
not a sample, but this is the opposite of a reason to promote the tree on shape
alone: the ablation has to measure success, and evidence admission is the first
thing to look at if it loses.

One candidate fix was tried and rejected: ranking evidence by absolute matched
weight (`overlap × √tokens`) instead of the length-normalised score. On the same
five-question probe it carried the target in 0/5, 1/5 and 0/5 at 800/1,400/2,400,
against the baseline's 0/5, 1/5 and 1/5 — no better, and worse at the deepest
tier. It was reverted rather than kept as a plausible-looking knob.

**A declined compile is not a compile.** The compiler returns nothing when no
candidate shares a word with the question, and the governor then falls back to
ordinary truncation — the same output A3-T would have produced. This is easy to
hit when the bank's pages are written in one language and the prompts in
another: on this machine an English prompt over the English pages produced a
tree (`viewTurns` 1, two `主题` labels, 2,229 tokens), while a Chinese prompt
over the same pages produced none and truncated to 2,331. Before comparing two
arms, check the `inject_view` rows: a `policy: hierarchy` row means the compiler
ran for that turn, and its absence means the arm and A3-T were doing the same
thing. A difference between A3-VH and A3-T therefore only exists on the turns
where the payload overlaps the question.

**A3-H is a candidate, not a primary.** It keeps the A3-T governance and turns on
hierarchy retrieval. Run it beside A3-T. A win has to show up in success and
cost on a frozen set; a shorter injected prompt is not enough, and the arm
must not become the shipped default on its own.

**A3-R is a candidate, not a third primary.** It keeps the A3-T governance but
lets the deterministic retrieval router choose pages/recall/hybrid per prompt
and shares one absolute deadline. Run it beside A3-T, compare
`costPerAssigned` and p50/p95 latency as well as success and MIDR, and treat a
win as evidence for a later preregistered P2R question — not as a reason to
flip the shipped `retrievalPolicy` default. The per-turn `retrieval_policy`
journal row records the router action and `policyVersion`, and
`decisions.jsonl` records the governor-side decision trace.

**A3-U is the utility-compiler candidate, not a fourth primary.** It is the
same memory/governance as A3-T with `viewPolicy=utility`; report it beside
A3-T (truncation) and A3-V (Budgeted View) on success/MIDR,
`costPerAssigned`, injected tokens and latency. Do not promote it because
tokens fell: if success and retries do not hold, utility selection is cosmetic.
The alpha default (0.75) is a starting point, not an optimum — the P2R ablation
must pick it, and a nonzero `freshness`/`historical` weight is meaningless until
the recall payload carries page/commit metadata.

**P3 is unchanged by v0.25/v0.27/v0.32.** A4/A5 still require two independently
seeded banks and real downstream tasks; the Fact Registry stays explicit-only,
the seed bridge only runs when asked, and nothing is injected automatically. Do
not claim fact-governance value from the registry, a seed, or the new protocol
harness: the P3 question is whether *oracle-promoted* facts (A4) beat *raw
session facts* (A5) and whether pollution causes measurable harm, and only a
completed A4/A5 run answers it.

### P3 bank protocol (A4 vs A5)

1. **Build the oracle fact set as a JSON file** and verify it offline with the
   harness. Schema `dsh-hindsight-tuner/p3-oracle-facts@1`:
   `{schema, facts:[{type, claim, scope:{projectId, branch?, taskId?,
   tenantId?}, evidenceRefs:[{type, uri, contentHash?, commitSha?, result?}]}]}`
   (≤500 facts, ≤8 refs each, ≤2 MiB). `runtime-trace`/`formal-proof` refs may
   point at repo artifacts generated by `scripts/record-artifact.mjs` with their
   `contentHash`; the v0.36 artifact validators check the file hash, strict
   envelope and claim binding only (they never execute a trace or proof
   checker). The harness uses an **isolated temp fact registry** (it does not
   install facts in the live profile), adds and promotes each fact with the
   default validators against `--repo`, and prints
   verified/unverified/quarantined/duplicate counts without any claim/evidence
   text in its report:
   `node eval/p3.mjs --facts oracle.json --repo /path/to/fixture --out p3-report.json`.
   A multi-project oracle set is refused for seeding unless
   `--allow-multiple-projects` is explicit.
2. **Seed the A4 bank** with the verified facts:
   `node eval/p3.mjs --facts oracle.json --repo /path/to/fixture --seed-bank A4 --dry-run`
   first (planned `factdoc-fact-…` ids, zero HTTP), then the same command
   without `--dry-run`. Only `verified` facts are sent, each document carries
   the exact `[[fact:<id>]]` anchor, the claim, validity and only evidence
   metadata — never file bodies or credentials. The ids are stable, so
   re-seeding an unchanged registry is an upsert, not an append (backend
   permitting). For the live-profile path, `/hindsight facts seed` refuses a
   registry whose seedable facts span multiple project scopes; seed one project
   with `--project <id>` (or the tool's
   `scope: {projectId, branch?, taskId?, tenantId?}`) instead of the
   `--all-projects`/`allProjects:true` whole-registry bypass. A scoped
   reconcile only tombstones matching tracked facts — out-of-scope or
   unidentifiable entries are deferred, so run a scoped reconcile per project
   rather than expecting one filtered run to clean everything.
   `/hindsight facts seed-status` shows the local tracked state. Seed state is
   local bookkeeping, not proof of backend content.
   A real (non-dry) seed is **read back by default**: the harness lists the
   bank's documents (bounded pages and retries) and only reports the bank as
   seeded when every published document id is listable. The report carries
   `seed.verify` / `seed.verified`; a publish that cannot be read back sets
   `seed.ok:false`, adds the `seed-not-verified` caveat and exits 1, so a
   half-seeded A4 bank cannot be mistaken for setup. `--no-verify-seed` skips
   the listing (with a warning) and records an explicit unverified publish.
   Read-back proves **metadata existence**, not document content, embeddings or
   retrieval quality; eventual consistency is covered only by the bounded retry
   window, and verification performs read-only HTTP only when seeding.
3. **Build the A5 bank** either from real captured session facts through the
   ordinary raw-retain / Git-seed path (the evidence-grade choice), or — for a
   controlled synthetic baseline from the same oracle — with
   `node eval/p3.mjs --mode raw --facts oracle.json --seed-bank A5 --dry-run`
   then the same command without `--dry-run`. Raw mode publishes every oracle
   claim as a plain document with **no anchors and no verification**, so the
   contrast isolates the anchor/verification variable; it is deliberately not
   a captured session fact and the report carries the
   `synthetic-raw-baseline` caveat. Raw seeds get the same read-back verification
  (or explicit `--no-verify-seed`), so the baseline bank is checked the same way.
  A4 seeds only verified facts while raw A5
   seeds all oracle facts by design; keep both banks covering the same project
   set (the multi-project refusal applies to raw mode too).
4. **Freeze each bank separately** (`--fingerprint-out` once per bank; never one
   fingerprint for both) and run A4/A5 as separate experiments or with per-arm
   `HINDSIGHT_BANK_ID`. Both arms remain `requires`-gated because the harness
   cannot verify that the intended bank was seeded; `--allow-unmet-requires`
   only records your assertion. Record the seed summary (count, bytes,
   document ids) with the report so a P3 result can be traced to the fact set.
5. **Judge P3 on task outcomes**, not on “facts were seeded”. Seeded documents
   are ordinary bank memory until a real A4-vs-A5 run shows a benefit; the
   `[[fact:…]]` anchor is an attribution hint, not proof of truth.

### Task taxonomy

Every task declares one of five prototypes (`eval/categories.mjs`). The mix is
preregistered so a task set cannot drift toward "tasks where memory helps":

| Category | Share | Why it exists | Gate use |
| --- | --- | --- | --- |
| `convention` | 25% | Implicit repository conventions and historical constraints only present in commits/Pages | P1 benefit |
| `needle` | 25% | A large recall whose answer sits after the first mass of text | P2 truncation vs selection |
| `stale-trap` | 20% | The bank holds a superseded interface/config while the tree moved on | MIDR stress; local MIDR must stay <= 5% for promotion |
| `multi-turn` | 15% | 4-6 tool interactions, possible context compaction | repeat/delta, re-entry, cache cost |
| `no-memory` | 15% | A local fix that needs no history | Injection-tax control; local MIDR must stay <= 5% |

The two risk categories (`stale-trap`, `no-memory`) are the reason a plain mean
is not enough: memory can raise the average while breaking the tasks the model
would otherwise solve. `auditCategoryBalance()` reports the actual mix; passing
`--strict-task-set` refuses a set that misses a category, has uncategorized
tasks, or drifts more than 10pp from the targets.

Task sets are physically split and committed as templates
([`eval/tasks.screening.json`](tasks.screening.json) 12 tasks,
[`eval/tasks.confirm.json`](tasks.confirm.json) 20 tasks):

- **Screening** is the only set allowed for tuning `budgetTiers`,
  `repeatThreshold`, `viewContextMessages` and for `eval/cluster-preflight.mjs`.
- **Confirmation** is frozen before the gate runs and is never used for tuning;
  `eval/leak.mjs` refuses shared checkout/prompt pairs and shared `baseSha`
  across the two sets.
- Both templates point at `${DSH_EVAL_FIXTURE_ROOT}/<task>`: prepare those git
  checkouts (history cut at each task's `asOf`, deterministic `check` command)
  before running; `--dry-run` marks unresolved paths with `[cwd missing]`.

### Gate table

`eval/gates.mjs` applies the promotion table to completed JSON reports
(`--report` / `--json`). Thresholds are flags, defaults below.

| Check | P1 (`A3` vs `A1`) | P2 (`A3-V` vs `A3-T` / `A3`) |
| --- | --- | --- |
| Degradation (hard) | MIDR(A3|A1) <= 5% (`--midr-threshold`) | MIDR(A3-V|A1) <= 5% and MIDR(A3-V|A3) <= 5% |
| Success guardrail | paired success difference 95% CI low >= -2% (`--noninferiority-margin`) | mean(A3-V - A3-T) >= -2% and CI low(A3-V - A3) >= -2% |
| Attempts (primary efficiency) | paired mean < 0 and p < 0.05 (`--attempts-alpha`) | A3-V mean < A3-T and <= A3 |
| Cost per solved node | recorded for both arms (no P1 threshold) | >= 15% below A3 (`--cost-reduction`) and <= 1.05x A3-T (`--cost-ratio`) |
| Integrity | completeness ok, bank fingerprint recorded | completeness ok, fingerprint verified in-run |
| Category MIDR | — | local MIDR(A3-V|A1) <= 5% on `stale-trap` and `no-memory` (promotion only) |

Cost gates still read `costPerSolved` (solved-task-only) so gate semantics do
not change silently; the text report prints `cost/assigned` and `utility` beside
it, and reviewers should read the assigned-run number when an arm has unsolved
tasks.

MIDR is the memory-induced degradation rate: with `y` the per-task success rate,
`MIDR(M|B) = sum_i 1[y_B_i > y_M_i] * (y_B_i - y_M_i) / sum_i y_B_i` over shared
confirmation tasks, i.e. the share of baseline-solved tasks the memory arm broke,
weighted by how much it broke them. In the binary single-run case it is "tasks
the baseline solved but the memory arm did not".

### Decision rules

- **promote** — every P2 check passes, including both risk-category local MIDRs;
  `viewPolicy: budgeted` becomes the default.
- **opt-in** — a gate is missing or an efficiency/precision check fails without
  active harm; keep the feature opt-in and tune only on the screening set.
- **rollback** — any MIDR check exceeds 5%: stop promotion, inspect the regressed
  tasks in `tuner.jsonl` (missing evidence anchor, stale page without the verify
  reminder, compaction without re-entry) and rerun the frozen confirmation set
  after the fix.

```bash
# P2 needs A1 rows for MIDR(A3-V|A1): either include A1 in the P2 arm list or
# point --baseline-report at the P1 report (same task set and repeats).
node eval/gates.mjs --p1 experiments/p1-confirm.json --p2 experiments/p2-confirm.json \
  --baseline-report experiments/p1-confirm.json --json
```

Exit codes: `0` when the supplied gates pass, `1` for a failed gate,
`opt-in`/`rollback` decision, or insufficient evidence, `2` for usage/read
errors. CI should treat anything but `0` as "no promotion".

### Prices

`--prices eval/prices.json` prices cache reads at the discounted rate, so
`Cost per Solved Node` reflects real spend instead of raw tokens. Replace the
four values with the model the agent actually runs; without a price file the
cost unit is a token proxy and the P2 cost check still compares the same unit
across arms. The report prints `cost unit: usd` when prices are supplied and
`cost unit: tokens` otherwise, so a reader never has to guess which scale a cost
column is on.

## Metrics

A **run** is one `(task, arm, repeat)` cell and consists of one or more
**attempt rows**. A run succeeds when any attempt passes; attempts stop at the
first pass. Attempt rows carry `passed`, `tokens`, `usage`, `durationMs`,
`cost`, `failureSignature` and `error`; derived runs carry `attempts` and
`successAtAttempt`.

- **Task Success Rate** – solved runs / runs for the arm. Failed, errored and
  timed-out runs are included.
- **First-attempt success** – runs that passed on attempt 1 / runs.
- **Attempts to Success** – mean attempt number over solved runs (null when no
  run was solved).
- **Cost per Solved Node** – total cost of all attempts for the arm divided by
  the number of solved runs. With `--prices` this is USD; without prices every
  price is zero and cost equals the row's token count (`tokens`: input+output,
  or the agent-reported total), so the metric is a **token proxy** (documented in
  the report as `costUnit`). Cache-token prices only apply when a price list is
  supplied, so the proxy stays on the same scale as the `tokens` metric. "Node"
  here means the solved unit task; the harness measures per solved run, not per
  memory node. This is the historical **solved-task-only** denominator and is
  kept unchanged for backward compatibility: an arm that solves nothing gets
  `null`, and a paired comparison drops tasks where either arm solved nothing.
- **Cost per Assigned Run** – `costPerAssigned` = total cost of all attempts for
  the arm divided by the number of runs (every `(task, arm, repeat)` cell,
  failed/incomplete included); null only when no row carries cost data. The
  denominator cannot be gamed by solving less: a zero-success arm still reports
  its spend, and the paired `costPerAssigned` metric includes every shared task
  with cost data. Prefer it when comparing spend across arms; cost per solved
  node remains for continuity. The arm table prints both columns.
- **Utility per run** – `utilityPerRun` = mean over runs of
  `valuePerSolved * passed - runCost`, where `runCost` is the summed cost of
  every attempt of that run (a failed attempt is spend without payoff, so it
  reduces utility; a run with no cost data is skipped). It is `null` unless the
  caller passes a finite `valuePerSolved` (V): the harness does not invent a
  dollar value for a solved task. The field follows the cost unit (`costUnit`:
  `usd`, or `tokens` for the token proxy), and
  `pairedComparison(..., { valuePerSolved })` reports the paired utility
  difference. With `V = 0` utility is simply `-cost`, a spend-only view.
- **Cost unit** – `costUnit` is `'usd'` when the supplied price table has at
  least one non-zero price, else `'tokens'`: an all-zero table is how
  "no `--prices`" is encoded, and `costOfRow` then returns token counts, so the
  report says tokens rather than mislabelling a proxy as money. The arm table
  prints a `cost unit:` line with the two cost denominators spelled out.
- **Tokens / tokens per success** – mean total tokens per run, and total tokens
  divided by solved runs.
- **Duration p50/p95** – percentiles over per-run summed attempt durations.
- **Memory Benefit / Tax / NetValue** – paired against the no-memory baseline
  (auto-detected as `R0`, else `A0` in the shipped arm list). For every task present in both arms, `rate(t)` is the fraction
  of that task's runs that passed; `Benefit` is the mean of `max(0, rate − rate_base)`,
  `Tax` the mean of `max(0, rate_base − rate)`, and `NetValue = Benefit − Tax`
  (all in success-rate units, 0..1). The tax is split in two: `trimTax` counts
  regressions whose memory row reported a truncated or omitted recall (the
  ceiling damaged the evidence), `distractionTax` the rest (irrelevant memory
  that misled the agent; a regression with no trim metadata is counted here,
  never silently as trim). `regressedTaskIds` lists the tasks where the
  arm solved less than the baseline, so a positive net value cannot hide a
  regressed task; the metric report is emitted as `report.memory` and printed as a
  `memory value vs <baseline>` block with `benefit/tax/trim/distract/net/midr` columns.
- **MIDR (memory-induced degradation rate)** – the weighted share of baseline-solved
  success the memory arm destroyed: `Σ 1[y_B > y_M]·(y_B − y_M) / Σ y_B` over
  shared tasks, where `y` is the per-task success rate across repeats. It is not
  a plain task count: a task the baseline half-solved cannot weigh like one it
  always solved (`midrTasks` keeps that task-count form for readers). `report.midr`
  is checked against `--midr-threshold` (default 5%); any arm above the ceiling
  fails the gate, and `eval/gates.mjs` applies the same weighted definition plus
  the risk-category slices. The report also emits `report.generalization`
  warnings when tasks lack a training/held-out split or the run covers only one
  agent family.
- **Memory Precision (manual audit)** – of the memory statements actually
  injected into the agent context, the fraction that are relevant and correct
  for the task. This is a human audit: sample injected memories (e.g. 20 per
  arm), have at least one reviewer score each statement, and record
  `{arm, sampled, relevantAndCorrect, notes}` alongside the JSON report.
- **False Fact Adoption (manual)** – fraction of runs in which the agent used a
  memory statement that is contradicted by the repository/oracle facts in its
  reasoning or patch. Scored from transcripts/reports by the same audit pass;
  record `{arm, runsAudited, adoptedFalseFact}`.

Manual metrics are deliberately not invented by the harness. Keep the audit
sheet with the report so the numbers can be rechecked.

## Optional rubric scoring (LLM-as-a-Judge, advisory)

Some deliverables have no deterministic oracle at all: architecture reviews,
design documents, refactor quality, review comments. A task may declare an
optional `rubric` (see [Task file](#task-file)) and the harness will ask an
OpenAI-compatible judge to score the agent's final output against it.

**The deterministic check stays the only gate.** A rubric can never turn a
failed `check` into a pass, a `rubric.passed: false` never fails a row, and no
rubric number feeds the success rate, MIDR, cost, paired statistics or the
completeness check. Rubric rows are aggregated separately into
`metrics[arm].rubric` and printed in a distinct *ADVISORY* block; treat them as
a secondary signal for human review, not evidence of correctness.

### Judge flags and environment

| Flag | Env fallback | Meaning |
| --- | --- | --- |
| `--rubric-model <id>` | `HINDSIGHT_EVAL_RUBRIC_MODEL` | judge model id (required) |
| `--rubric-endpoint <url>` | `HINDSIGHT_EVAL_RUBRIC_ENDPOINT`, else `OPENAI_BASE_URL`, else `DEEPSEEK_BASE_URL` | base URL (`http://127.0.0.1:8080/v1`) or full `/chat/completions` URL (required) |
| `--rubric-api-key-env <ENV>` | — (default `HINDSIGHT_EVAL_RUBRIC_API_KEY`) | env var holding the bearer token; the value is never written to the report |
| `--rubric-timeout <ms>` | — (default 30000) | per judge request timeout |
| `--no-rubric` | — | never score rubrics, even when tasks declare them |
| `--rubric-strict` | — | a judge/parse error fails the attempt (`failureSignature: rubric-judge-error`); a low rubric score still does not |

The judge runs only when a model **and** an endpoint are configured; otherwise a
warning is printed and rubric scoring is skipped (rows carry no `rubric` field).
The API key is optional so a local OpenAI-compatible server needs no auth. With
`--rubric-strict`, a judge transport/parse error becomes a row failure; that is
the *only* way rubric machinery can affect `passed`, and retries still follow
`maxAttempts` as usual. `--rubric-strict` cannot be combined with `--no-rubric`.

### How a judgment is produced

`eval/rubric.mjs` builds a deterministic prompt from the task prompt, the rubric
criteria (ids, weights, per-criterion `min..max` scale), the deterministic
check command/outcome and the agent's final output (clipped to 12000 chars and
labelled *untrusted data*). The judge must answer JSON only:

```json
{"scores":[{"id":"evidence","score":0.9,"reason":"cites src/search.js:14"}],
 "summary":"Two findings are specific; one claim is unsupported."}
```

Replies are parsed tolerantly (markdown fences, prose before/after), but
strictly validated: every criterion id exactly once, no unknown ids, every score
finite and inside its own scale, score order normalized to rubric order.
`score` is the weighted normalized mean `sum(w_i * norm_i) / sum(w_i)` and
`passed` is `score >= passScore`. Missing/duplicate/unknown ids and
out-of-range scores are judge errors (advisory by default, fatal only with
`--rubric-strict`).

### Row and report shape

```jsonc
"rows": [{ "...": "attempt row",
  "rubric": {
    "scored": true, "score": 0.833, "passScore": 0.75, "passed": true,
    "criteria": [{ "id": "evidence", "score": 0.9, "normalized": 0.9,
                   "weight": 3, "reason": "…" }],
    "summary": "…", "judge": { "modelId": "served-model" }, "rawLength": 412
  } }],
"metrics": { "A3": { "…": "summarizeArm fields",
                     "rubric": { "rows": 4, "scored": 4, "errors": 0,
                                 "invalid": 0, "passed": 3, "scoreMean": 0.812,
                                 "passRate": 75.0, "advisory": true } } },
"experiment": { "rubric": { "declaredTasks": ["review-search-design"],
                            "enabled": true, "strict": false,
                            "model": "…", "modelSource": "--rubric-model",
                            "endpoint": "…", "endpointSource": "flag",
                            "apiKeyEnv": "HINDSIGHT_EVAL_RUBRIC_API_KEY",
                            "apiKeySet": true, "timeoutMs": 30000,
                            "agentOutputLimit": 12000,
                            "advisory": "…" } }
```

A failed judgment is recorded as `"rubric": {"scored": false, "error": "…"}`.
`--dry-run` validates rubrics, prints their presence per task and the resolved
judge configuration, and never contacts the judge. The judge configuration is
part of the experiment record (model, endpoint, source of each, key env var
name); keep it with the report so the advisory numbers are reproducible.

### Limitations of rubric scoring

- **Judges are non-deterministic.** The same output can score differently
  across calls, models and even prompt orderings; temperature is pinned to 0 and
  the prompt is fixed, but provider sampling is not. Never compare tiny score
  deltas between arms, and never report a rubric score as a task success rate.
- **The agent's output is untrusted input.** The prompt labels it as data, but a
  malicious agent can still write text that flatters the judge. Treat a rubric
  score as a heuristic for human review, not a security boundary.
- **Rubric weights and passScore are choices, not facts.** Preregister them with
  the task file; changing them after seeing results invalidates the comparison.
- **No automatic gate integration.** Rubric scores are reported, not tested
  against a threshold across arms; MIDR and the paired comparison remain built
  on deterministic rows. An aggregate rubric gate would need its own
  preregistered analysis plan and is intentionally not implemented here.

## Statistics

`pairedComparison(rowsBaseline, rowsTreatment, {seed, bootstraps, alpha, prices, valuePerSolved})`
computes per-task values from **all repeats of that task kept together** (the
cluster is the task), then differences `treatment − baseline` for:

- cost per solved run (`costPerSolved`, solved-task-only: historical key and
  values kept unchanged; tasks where either arm solved nothing are excluded),
- cost per assigned run (`costPerAssigned`, also exposed as `costAssigned` for
  the roadmap's shorter spelling) over every shared task with cost data,
  including tasks neither arm solved,
- utility per task (`utility`: `valuePerSolved * success - cost`; only when the
  caller supplies a finite `valuePerSolved`),
- mean attempts per task,
- success rate per task.

Statistical inference is a **task-cluster bootstrap**: resample tasks with
replacement 4000 times, take the observed mean difference, report the 95%
percentile interval, and a two-sided bootstrap p-value
(`2 * min(P(diff <= 0), P(diff >= 0))` with the usual `+1` correction). The RNG
is mulberry32 seeded by `--seed`, so identical input and seed give identical
numbers; the new metrics use the same scheme with deterministic seed offsets
(+2 for `costPerAssigned`, +3 for `utility`), leaving the existing metrics
byte-identical. `n` is the number of tasks contributing to that metric; when a
task has no defined value (e.g. no solved run in one arm) it is excluded from
that metric only, never silently from the report. `costPerSolved` is the one
metric where that exclusion can bias the comparison: an arm that solves nothing
loses all its cost evidence. `costPerAssigned` and `utility` define a value for
every shared task with cost data, so a zero-success task stays in the
comparison — use them when the question is "what did this arm cost / earn per
task attempted", and cite `costPerSolved` only as the compatible historical
view.

There is no post-hoc exclusion: no "drop timeouts", no "drop the slow task", no
switching the primary comparison. If the completeness check reports problems
(missing task/arm/repeat cells, attempt gaps, attempts after a pass, malformed
`passed` flags), the experiment is incomplete and should be re-run rather than
filtered. A complete run may legitimately contain failed/timeout rows – those
are listed explicitly in the text report.

## Bank fingerprint (reproducibility)

Defaults: `apiUrl` = `HINDSIGHT_API_URL` or `http://127.0.0.1:9077`; bank id =
`HINDSIGHT_BANK_ID` or `coding-agent::<basename(repo)>`; token =
`HINDSIGHT_API_TOKEN` only when the API needs one (sent as `Authorization:
Bearer`).

`captureFingerprint` reads
`GET /v1/default/banks/<url-encoded id>/pages/tree` (falling back to the legacy
`/knowledge-base/tree` on 404) and `GET .../stats`, canonicalises the JSON with
sorted keys and stores a sha256 over `{tree, stats}` in a fingerprint file that
also records `apiUrl`, `bankId`, `capturedAt` and `timeoutMs`. The server's
operation bookkeeping is filtered out of that digest (`operations_by_status`,
`pending_operations`, `failed_operations`, `pending_consolidation`,
`failed_consolidation`, `last_consolidated_at`, `last_memory_write_at`): a live
bank queues refreshes and maintenance on its own, and those counters move
without any memory changing. Memory-bearing stats (node/link counts,
`nodes_by_fact_type`, …) and the Pages tree stay in the digest, so a real change
still fails the check. Fingerprint files from the older format are refused with
`capture a new baseline with --fingerprint-out`; recapture once after upgrading.

`--fingerprint-out <file>` captures **before** the experiment and writes it.
`--verify-fingerprint <file>` re-captures **before** the experiment and aborts
with a structural diff if the Pages tree or the memory-bearing stats changed. The
fingerprint file's `apiUrl`/`bankId` are used when `--api-url`/`--bank` are not
passed. Per-page refresh metadata (`timestamp`, `is_stale`,
`last_refresh_failed_at`) is also excluded: a refresh cron rewrites it without
changing a page's identity, description or tags, and the diff would otherwise
name a page refresh as memory drift.
- With either option, the harness checks the fingerprint again before the first
  run of every new arm and once at the end of the matrix; a change aborts with
  `bank fingerprint check failed before arm <name>: …` (or `before the
  experiment finished`) instead of comparing arms measured against different
  memory. Attempts also run with `HINDSIGHT_RETAIN_SESSIONS=false` unless the
  task or arm declares its own value, so a run does not mutate the bank it is
  being measured against.

Freeze one bank per experiment. Never compare arms measured on different banks.
For A4/A5 use two separate experiments, each with its own frozen fingerprint.

### Strict content snapshots (page bodies)

The digest above proves the Pages **tree** and stats, not the page **content**:
bodies are not part of the tree, so an edit that keeps the node count is
invisible to it. `--strict-fingerprint` captures format
`dsh-hindsight-tuner/bank-fingerprint-strict@1` instead: it walks the tree,
fetches every body (`GET .../pages/<id>`, with the legacy `/knowledge-base`
fallback on an unrouted 404), and records `pageHashes` (sha256 of CRLF-normalised
content, never trimmed, sorted by page id), the tree and stats hashes, optional
repository/history-cutoff/backend metadata, and a `rootHash` over the
content-bearing fields. Coverage is explicit, not implied:

- `coverage.pageBodies: "complete"` means every page body was read and hashed;
  `"partial"` lists `coverage.unreadablePages` and marks the whole snapshot
  `partial`. A partial capture can only reproduce the pages it could read — it is
  never a complete frozen-bank proof.
- `coverage.atomicFacts` stays `"unavailable"`: the backend exposes no atomic
  fact or index export, so no digest here can prove facts or embeddings.
- Strict verification re-captures and reports changed/added/removed pages by id,
  path and hash (never body text). An expected-partial baseline verifies as
  `label: "partial"`; a complete baseline that can no longer read every page
  fails instead of being downgraded silently.
- `--fingerprint-allow-partial` accepts a partial capture (warning + labelled
  evidence) instead of aborting; without it an unreadable body is a hard error
  naming the page.
- `--strict-fingerprint` refuses a legacy tree+stats file passed to
  `--verify-fingerprint`: that file cannot answer the page-content question.
  Recapture once with `--fingerprint-out <file> --strict-fingerprint`.
- Cost: strict capture is N sequential page requests, so use it for experiments
  and audits, not the online path.

```sh
# capture strict before the run
node eval/ab.mjs --tasks tasks.json --arms A3-V,A3-T --primary A3-V:A3-T --repeats 5 \
  --fingerprint-out experiments/p2-bank-strict.json --strict-fingerprint
# later runs must reproduce every page body, not just the tree
node eval/ab.mjs --tasks tasks.json --arms A3-V,A3-T --primary A3-V:A3-T --repeats 5 \
  --verify-fingerprint experiments/p2-bank-strict.json --strict-fingerprint
```

## Reproducibility checklist

Record with every reported result:

1. **Worktree base SHA** – in `report.worktrees[]` (and the task cwd commits).
2. **Bank fingerprint** – the sha256 and the fingerprint file; assert `bank.verified`.
   With `--strict-fingerprint`, also record the format
   (`bank-fingerprint-strict@1`), `bank.partial` and `bank.coverage` (a partial
   snapshot is labelled evidence, not a complete frozen bank).
3. **Arm env** – `report.arms[].env` (what was pinned on top of the task env).
4. **Tuner settings, plugin version and config pin** – the report pins
   `experiment.plugin` (name/version), `experiment.bankId` and
   `experiment.tuner` (config path + sha256, state path, `autoTune`,
   `configUnchanged`, `stateChanged`). The run fails if the config hash changes
   before the end, so `autoTune` cannot silently drift the arm; still record the
   resolved values from the report. `state.json` changes are recorded but only a
   config change is fatal.
5. **Agent and model** – `--agent-command` (recorded in `report.experiment.agent`)
   including model/version flags.
6. **Seed/bootstraps/alpha** and the preregistered `--primary`.
7. **Prices** file when cost is in USD (otherwise note the token proxy).
8. **Manual audit sheet** for Memory Precision / False Fact Adoption.
9. **Rubric judge config** when rubric scoring ran: `experiment.rubric` records
   the model, endpoint and where each came from, the timeout, `strict`, and the
   API-key env var *name* (never the key). Keep the advisory
   `metrics[arm].rubric` numbers beside the deterministic ones, never as a
   substitute for them.

## Report shape

```jsonc
{
  "generatedAt": "2026-...",
  "repeats": 5,
  "arms": [{ "name": "A3", "env": { ... }, "hint": "...", "requires": [] }],
  "tasks": [{ "id": "...", "prompt": "...", "cwd": "...", "check": {...} }],
  "rows": [ /* one row per attempt: taskId, arm, repeat, attempt, passed, tokens,
               usage, durationMs, cost, failureSignature, error, and (only when
               rubric scoring ran) an advisory rubric result */ ],
  "runs": [ /* taskId, arm, repeat, passed, attempts, successAtAttempt,
               tokens, cost, durationMs */ ],
  "metrics": { "A3": { /* summarizeArm fields (incl. costPerAssigned,
                          costUnit, utilityPerRun), plus `rubric` advisory
                          stats when rubric rows exist */ }, "A1": { ... } },
  "completeness": { "ok": true, "problems": [] },
  "leakage": { "ok": true, "checked": 12,
               "sets": { "screening": 8, "confirmation": 4 }, "problems": [],
               "warnings": [] },
  "categories": { "ok": true, "strict": false, "total": 20,
                  "counts": { "convention": 5, "needle": 5, "stale-trap": 4,
                              "multi-turn": 3, "no-memory": 3 },
                  "shares": { /* observed shares */ },
                  "targets": { /* preregistered shares */ },
                  "problems": [], "warnings": [] },
  "memory": { "baseline": "A0", "tasks": 12,
              "arms": [ /* benefit, tax, trimTax, distractionTax, netValue,
                           midr (weighted), midrTasks (task share),
                           improvedTaskIds, regressedTaskIds */ ] },
  "primary": "A3:A1",
  "prices": { ... } ,
  "bank": { "apiUrl", "bankId", "verified", "fingerprint", "capturedAt", ... },
  "worktrees": [{ "taskId", "arm", "repeat", "path", "repo", "baseSha",
                  "rel", "cwd" }],
  "experiment": { "startedAt", "finishedAt", "agent", "timeoutMs", "seed",
                  "allowUnmetRequires", "armRequires",
                  "rubric": { "declaredTasks", "enabled", "strict", "model",
                              "modelSource", "endpoint", "endpointSource",
                              "apiKeyEnv", "apiKeySet", "timeoutMs",
                              "agentOutputLimit", "advisory" },
                  "plugin": { "name": "@jameryw/dsh-hindsight-tuner", "version": "0.18.0" },
                  "bankId": "coding-agent::repo",
                  "tuner": { "configPath", "configSha256", "statePath",
                             "autoTune", "appliedAtStart", "configUnchanged",
                             "stateChanged" } },
  "cleanupErrors": []
}
```

Text reports contain the arm table (with `cost/solved`, `cost/assigned` and
`utility` columns plus a `cost unit:` line), the preregistered paired
comparison, completeness warnings, the explicit "failed, errored and timed-out
runs are included in every rate and cost" line, the failed-run inventory, a
task × arm solved/runs matrix, and — only when rubric scoring ran — a separate
`rubric scoring (ADVISORY …)` block that is explicitly not part of the gates,
completeness or MIDR.

## Limitations

- **Bank writes need an explicit Pages refresh before downstream runs.** The
  integration/refresh timing is asynchronous; capture the fingerprint only after
  the bank has settled. A fingerprint taken mid-ingest can drift during the
  experiment even though the harness itself never writes to the bank.
- **The fingerprint proves tree/memory-stats equality only.** It does not hash page
  bodies, embeddings, recall scoring config or pending operation contents, so two
  banks with equal tree+stats can still retrieve differently. Operation
  bookkeeping is deliberately excluded — a live bank's refresh cron and
  maintenance change those counters without changing memory.
- **Tokenizer estimate vs exact.** Token counts come from the agent's own JSON
  usage when available; cost is computed from those counts and the supplied
  price list. Without a prices file, cost equals the row's `tokens` count, which
  is not comparable across models/tokenizers and should not be interpreted as
  money.
- **Attempts change the success definition.** A run succeeds on any passing
  attempt, so failure feedback (P0 hints) and memory quality interact; compare
  attempts only between arms with the same attempt policy and hint handling.
- **Isolation requires git.** Non-git tasks share `task.cwd`; side effects can
  leak between repeats unless the task itself is idempotent.
- **Windows can keep a worktree locked briefly.** Cleanup retries the removal for
  a few seconds; if an agent hook is still finishing, the directory is left in
  place, listed in `cleanupErrors`, and the run still exits 0. Remove leftovers
  manually (or use `--keep-worktrees` deliberately).
- **Manual metrics are not automated.** Memory Precision and False Fact Adoption
  require a human audit and a recorded sampling rule.
- **Rubric scores are advisory and judge-dependent.** An LLM judge can score the
  same output differently across calls and models, and rubric results never feed
  the gates, MIDR or completeness. See
  [Optional rubric scoring](#optional-rubric-scoring-llm-as-a-judge-advisory).
- **Cost is reported in two denominators.** `costPerSolved` keeps the historical
  solved-task-only definition (null for an arm that solved nothing, and excluded
  from the paired metric when either arm has no solved run); `costPerAssigned`
  divides by all runs and is the fair comparison. Utility additionally needs a
  caller-supplied `valuePerSolved`; the CLI does not choose one, so
  `metrics[arm].utilityPerRun` is null in a plain `ab.mjs` report and the arm
  table prints `utility: n/a`.
- **Leak audit proves the metadata, not the seeding.** `asOf`, `baseSha`, the
  excluded-fix ancestry check and the screening/confirmation split are asserted
  automatically, but whether only pre-cutoff history was actually seeded into
  the bank is still an operator step: the fingerprint freezes the resulting
  bank, it cannot tell how it was built. An unanswerable ancestry check is only
  a warning unless `requireAncestry: true` is passed, so a warning-free audit is
  not proof that the base predates the fix.
- **`state.json` drift is recorded, not fatal.** A run fails only when the tuner
  config file changes; `autoTune` bookkeeping in `state.json` is reported as
  `experiment.tuner.stateChanged` for review.
- **P3 needs two banks.** One `--fingerprint-out` covers the primary bank; use
  per-arm `HINDSIGHT_BANK_ID` plus separate runs for a full two-bank comparison.
- **A3-V pins `viewPolicy` via `HINDSIGHT_TUNER_VIEW_POLICY=budgeted`.** Both
  the plugin's `TUNER_ENV_KEYS` and `eval/agents/openai-compatible.mjs` read this
  variable per arm, so P2 runs can execute without manual config edits.

## Files

| File | Responsibility |
| --- | --- |
| `eval/worktree.mjs` | git worktree isolation: `repoRootOf`, `baseShaOf`, `createWorktree`, `verifyWorktree`, `disposeWorktree`, `resetWorktree`, `withWorktree` |
| `eval/bank.mjs` | bank resolution, Pages tree/stats fingerprinting, fingerprint files, `verifyFingerprint`/`assertFrozen` |
| `eval/stats.mjs` | attempt-row costs, `summarizeArm` (incl. `costPerAssigned`/`costUnit`/`utilityPerRun`), `assertComplete`, task-cluster `pairedComparison` (incl. paired `costPerAssigned`/`utility`), `formatStatsReport` |
| `eval/leak.mjs` | leak-prevention audit: `asOf`/`baseSha` cutoff, `exclude` targets, excluded-fix ancestry (`gitIsAncestor`), screening/confirmation disjointness |
| `eval/rubric.mjs` | optional advisory rubric scoring: `normalizeRubric`, `rubricPrompt`, `parseJudgeReply`, `scoreRubric`, `createHttpJudge`, `summarizeRubric` |
| `eval/harness.mjs` | attempts-aware `evaluate`, derived runs, `formatReport`, `writeReport` |
| `eval/ab.mjs` | CLI: flags, task/arm loading, worktree + bank lifecycle, agent/check spawning, JSON report |
| `eval/selftest.mjs` | offline deterministic selftest (temp git repo, fake bank, synthetic rows, CLI dry runs) |
| `test/isolation.mjs` | journal/DSH_HOME isolation regression: bank-filtered summary, path resolution, real `verify-live` against a mixed journal |
| `eval/categories.mjs` | task taxonomy: canonical categories, preregistered shares, `auditCategoryBalance`, `tasksInCategory` |
| `eval/gates.mjs` | P1/P2 promotion gates over JSON reports: MIDR, non-inferiority, attempts, cost, integrity, per-category MIDR, `promote`/`opt-in`/`rollback` |
| `eval/gates.selftest.mjs` | offline proof of the gate evaluator (synthetic reports, CLI exit codes) |
| `eval/arms.example.json` | gate/arm matrix with pinned env and documentation fields |
| `eval/tasks.screening.json` / `eval/tasks.confirm.json` | P1/P2 task-set templates (5 categories, `${DSH_EVAL_FIXTURE_ROOT}` cwds) |
| `eval/prices.json` | cache-adjusted per-million-token prices for USD cost metrics |
| `eval/README.md` | this document |

## Selftest

`node eval/selftest.mjs` runs entirely offline: it creates a throwaway git
repository (three commits), asserts worktree creation/isolation/drift/dispose and
that `--reset-between-attempts` discards committed, staged, untracked and ignored
state, starts local `node:http` fake banks to exercise fingerprint capture
(including URL encoding and legacy fallback), drift detection and frozen
verification, checks completeness/cost/bootstrap statistics against synthetic
rows (including a zero-success arm that stays in the paired `costPerAssigned`
and `utility` metrics, and the `usd`/`tokens` cost unit), exercises the leak
audit with an injected git-ancestry check (true/false/null/throwing, PR-style
references skipped, warning vs `requireAncestry` problem), drives the harness
attempts loop with fake runners, and runs the real CLI
several times with `--dry-run` (text and JSON plans, unmet-requires refusal,
report warning, rubric presence and `--no-rubric`) plus end-to-end runs against
temporary repositories with fake agents and — for rubric scoring — local
`node:http` OpenAI-compatible judges (advisory and `--rubric-strict` paths,
including the invariant that a failed deterministic check never passes because
of a rubric). It points `DSH_HOME` at its own temp root, so the plugin's journal
and `state.json` never reach `~/.dsh`. It finishes in a few seconds, requires no
network or real agent, and exits non-zero with per-check details on failure.
`node eval/gates.selftest.mjs` is the same idea for the promotion gates: it
builds synthetic reports through the real `evaluate()` path, asserts every gate
check flips on the expected measured change (MIDR 6%, cost reduction 10%, success
below the truncation arm, missing fingerprint, missing category rows), and drives
the gates CLI exit codes with temporary report files.

## Frontier SFT: opt-in decision trajectories and bottleneck export

This is an **offline data-preparation prototype**, not an automatic online
trainer. It complements the existing content-free memory decision trace; it
never replaces an eval gate or changes whether a task passed. Inputs and outputs
can contain personal information, repository content, injected memory and tool
results. Capture is off by default. Use isolated, synthetic/authorized eval
workspaces only; keep raw captures and training exports private and never commit
or upload them automatically. No HTTP credentials/headers are stored, but
secrets present in a model prompt or tool response are part of that observation.

### 1. Record the actual policy observations

```sh
mkdir -m 700 /absolute/private/captures
export HINDSIGHT_EVAL_TRAJECTORY_DIR=/absolute/private/captures
# Use your frozen task set, configured endpoint, and independently checked tasks.
node eval/ab.mjs --tasks my-tasks.json --arms A0 --agent-preset deepseek \
  --report /absolute/private/report.json
unset HINDSIGHT_EVAL_TRAJECTORY_DIR
```

The built-in OpenAI-compatible runner (OpenAI/DeepSeek/Ollama/Anthropic) records
one JSONL file per session, with the **actual request body** before that decision
(including tool schema and previous observations), normalized public assistant
response, SHA-256 over canonical observation and response, step index, and end
marker. The directory must already exist, be absolute and outside the tool
workspace; POSIX directory permissions must exclude group and other users.
Files are created exclusively with mode 0600 (Windows: set directory ACLs).
The eval runner correlates the session ID with its independently checked attempt
row even when the old content-free trace capture is disabled. Other external
agent entry points are not instrumented. The capture is not a sandbox: especially
with shell tools, keeping the directory outside the workspace is not sufficient
for isolation from an untrusted agent. Train only on authorized data and protect
label production and assessment files from the rollout process.

The observation hash does not reconstruct the environment or attest to worktree
or memory snapshots. A snapshot ID in a verifier receipt is independently supplied;
no semantic validity is inferred from a hash, and the log is not a signed journal.
Unfinished, orphaned and unjoined captures are reported, not admitted as targets.
A malformed capture fails closed. Runs with an injected eval hint are excluded
rather than stripping the hint from their observations.

### 2. Classify and independently verify decisions

```sh
npm run trajectory -- inspect --report /absolute/private/report.json \
  --captures /absolute/private/captures --out /absolute/private/label-template
```

The template enumerates decision and visible-message hashes, with every target
masked. A domain verifier/operator sets task splits, task-family stage ordering,
and labels every step in complete training episodes. Labels are a **trusted,
separate input**: do not derive them solely from the generating agent, an LLM
judge's unverified claims, or an episode's final `passed` bit. Example shape:

```json
{
  "schema": "dsh-hindsight-tuner/decision-labels@1",
  "tasks": {"revenue-1":{"split":"train","family":"revenue"},"revenue-2":{"split":"heldout","family":"revenue"}},
  "families": {"revenue":["definition","calculation"]},
  "decisions":[{
    "sessionId":"eval-example","step":1,"stateHash":"<captured state hash>",
    "stage":"definition","decision":"accept","source":"observed",
    "receipt":{
      "verdict":"pass","observability":"verified","verifierId":"fixture-checker-v1",
      "receiptId":"unique-independent-receipt-1","snapshotId":"fixture-registry-version",
      "sessionId":"eval-example","step":1,"stateHash":"<captured state hash>",
      "actionHash":"<verified target hash>",
      "evidence":[{"messageIndex":1,"hash":"<hash of actual visible message 1>"}]
    }
  }]
}
```

A verifier can import `digest`/`stateDigest` from `eval/trajectory.mjs`. See
`eval/trajectory-revenue-fixture.mjs` for an independent deterministic verifier
for a **synthetic** gross/net metric task: it checks that a definition was actually
published, the cache is still valid or a current computation receipt exists,
correct arithmetic, and the selected evidence. It is not a generic natural
language or production business-data verifier.

`source: observed` uses the actual captured action, never a substituted answer.
For a candidate executed on a separately recorded matching observation, the
label uses `source: replayed`, includes its `action`, and supplies
`receipt.replaySessionId`, `receipt.replayStep`, and `receipt.replaySnapshotId`
matching `snapshotId`. The compiler requires another joined, completed,
non-hinted capture of the same task, exact observation and action hashes; the
trusted verifier must independently establish that the snapshots are equivalent
and the candidate actually executed correctly. This is **not automatic environment
replay**; equal serialized observations alone may hide different external states.
Unexecuted teacher suggestions cannot become targets. For an invalid action, use
`decision: mask` and keep its stage: later verified recovery can still be learned
from the actual preceding context. Receipt reuse, cross-session binding, unknown
future message references, missing snapshots and malformed tool targets fail
closed. Heldout task IDs are excluded and exact observation overlap between
train and heldout is rejected; semantic/near-duplicate leakage still needs the
operator's task-split audit.

### 3. Allocate a fixed draw budget and export

```sh
npm run trajectory -- compile --report /absolute/private/report.json \
  --captures /absolute/private/captures --labels /absolute/private/labels.json \
  --budget 1000 --threshold 0.1 --ratio 8 --out /absolute/private/sft-export
```

The compiler computes stage reach over **complete, non-hinted, classified train
attempts with joined captures** (including failed checked episodes), before
filtering verified actions. It reports missing/unjoined/incomplete/hinted/
heldout attempts separately. Per `family × arm × provider × model` cohort, it
identifies the first stage whose episode reach is below the threshold and boosts
targets at that and successive stages. A cohort where the bottleneck has no
eligible target is explicitly flagged for new coverage, not magically repaired.
`manifest.json` reports aggregate and cohort reach, eligible counts, draw
allocation per stage, receipt exclusions, distinct state/action pairs and input
hashes. Duplicate receipt IDs invalidate both labels. `decisions.jsonl` stores
one target per verified decision, the exact request as conditioning context,
`lossMask: {request:0,target:1}`, and uniform/bottleneck draw counts for the SAME
examples and exact decision budget. The largest-remainder allocation is stable;
small budgets can leave some rows at zero draws (reported in manifest).

**Decision draws are not trainable token counts or FLOPs.** A downstream trainer
must expand counts (or sample by their weights), preserve provider tool formats,
mask all request tokens including old assistant turns, and train only on the
`target`. This export intentionally does not emit a misleading chat fine-tuning
file with every historical assistant turn marked trainable. It has no optimizer,
automatic teacher calls, automatic verifier, or automatic promotion. For a real
experiment compare equal measured token/compute budgets, new task-family splits,
heldout harnesses, and independent current-evidence tests before deployment.

Offline validation: `node test/trajectory.mjs` exercises both actual built-in
provider request loops against a local fake API, checked attempt/report joins,
privacy opt-in, CLI inspect/compile, receipt binding, exact budget allocation,
cohort separation, and synthetic revenue cases. No network model calls or model
quality claims are involved.

### V2: automatic trusted verifier labeling and executable revenue pack

For fixture-owned verifiers, the manual `inspect`/label-authoring step now has
an explicit `label` command. It accepts a **trusted** label plan with task IDs,
train/heldout/ignore assignments, ordered families/stages, allowed source arms,
versioned verifier IDs and verifier configuration. Every report task must be
explicitly assigned. The versioned label producer calls an allowlisted local
adapter for one **current** decision and its trusted config. It never passes the
attempt outcome, later steps or the full trajectory to the verifier. It labels
only joined, complete, non-hinted training episodes; every such step gets a
stage and either a bound receipt or a masked reason. No labels are generated
for heldout, ignored, incomplete, hinted or orphaned sessions. Exact observation
overlap still fails closed. No executable module/URL can be selected from the
plan: additional adapters require a trusted library caller explicitly passing a
registry to `produceDecisionLabels`. This is not a general-purpose judge or
model-based rollout optimizer.

The revenue pack supplies six **synthetic** fixture tasks. Two independent task
IDs have identical unpublished observations and no future definition in their
workspaces; other tasks exercise published gross, published net, changed values
(net +26%), and a distinct heldout example. These are fixed snapshots, not an
online timed publication/replay environment. The task must read `registry.json`
and write `result.json`; the independent eval checker sees the pinned registry
hash passed by the harness, verifies original bytes, and checks the exact
result (including receipt ID). It does not print the correct answer on failure.
Each task has a separate workspace. The plan and checker are outside task
workspaces; run with **shell disabled** and A0 (no memory); the fixture is not a
security sandbox for hostile agents. Generate a fresh pack for a new run, or
clear results only in your own disposable fixture workspaces to avoid stale
files being mistaken for current outputs.

```sh
# 1. New private disposable directory; no network/model call during generation.
npm run trajectory:revenue-pack -- make --out /absolute/private/revenue-pack
# 2. Actual eval using YOUR already configured model endpoint; shell disabled.
# This command spends model tokens if you use a live endpoint. A0, one attempt,
# no worktree: tasks are already independent fresh directories, not git repos.
HINDSIGHT_EVAL_ALLOW_SHELL=false \
HINDSIGHT_EVAL_TRAJECTORY_DIR=/absolute/private/revenue-pack/captures \
node eval/ab.mjs --tasks /absolute/private/revenue-pack/tasks.json \
  --arms A0 --agent-preset deepseek --no-isolate --attempts 1 --repeats 1 \
  --report /absolute/private/revenue-pack/report.json
# 3. Generate trusted labels offline; no manual per-step annotations.
npm run trajectory -- label --report /absolute/private/revenue-pack/report.json \
  --captures /absolute/private/revenue-pack/captures \
  --plan /absolute/private/revenue-pack/label-plan.json \
  --out /absolute/private/revenue-pack/labels
# 4. Existing fixed-draw compiler, consuming those labels.
npm run trajectory -- compile --report /absolute/private/revenue-pack/report.json \
  --captures /absolute/private/revenue-pack/captures \
  --labels /absolute/private/revenue-pack/labels/labels.json \
  --threshold 0.7 --ratio 8 --budget 18 --out /absolute/private/revenue-pack/sft
```

The `0.7` threshold and `18` draws above illustrate allocation on this tiny
fixture set; they are NOT production hyperparameters or a token-matched
training run. Default threshold remains 0.1. The `label-audit.json` output
records the report/plan/capture/label digests, used verifier IDs, cohort input
scope and accepted/masked reason counts. Verifier configuration is not copied
into `labels.json` or the training target. The compiler still independently
checks the receipt's binding and loss-mask contract; do not trust an arbitrary
label file simply because it uses the same schema.

The V2 revenue adapter pins the prompt, system prompt, tool schema and exact
current fixture registry bytes. It joins each `read_file` result to its actual
previous tool-call ID and expected `registry.json` path before assigning a
calculation stage. A newer invalid read invalidates older observations. A valid
pre-read retrieval action uses a receipt referencing the visible prompt (not
future data). Only a correct `write_file` to `result.json` with the exact
expected result and evidence ID is admitted; polluted contexts, other side
effects, duplicate successful writes, redundant reads and final prose are
masked. A receipt certifies correctness of an observed fixture decision at its
captured state, not that a tool action completed successfully; task check and
observed action outcomes remain separate. Hashes are not signatures and this
adapter does not establish production authority or prove full environment
identity; use your own independently pinned evidence sources in custom domains.

`node test/trajectory-label.mjs` rehearses the **actual `eval/ab.mjs` CLI** and
built-in agent HTTP loop with a fake local provider, real tool reads and writes,
independent checker, capture, label and compile. OpenAI-compatible and Anthropic
paths are covered. The six synthetic tasks include a matched unpublished pair
and a deliberately wrong-evidence response: five pass the actual checker, four
of the five train episodes produce valid result writes, and five initial read
actions are valid (nine accepted targets, six masked turns, heldout excluded).
For the 18-draw illustrative comparison, the two verified calculation-stage
targets receive 4 uniform draws or 12 CDUP draws, with the same total 18 draws.
This validates the plumbing, not training or real model capability.

### V3: real local tokenizer, causal loss masks, and equal token budgets

`npm run trajectory:tokenize` turns an existing V1/V2 compiled export into actual
model-token IDs and causal-LM labels. It first verifies the native JS manifest
and example/observation/action hashes, then passes the validated local data to an
optional Python tokenizer adapter. Existing `npm test` and runtime remain
Node-only; no model weights, PyTorch, remote inference or training are required.
The adapter accepts **only** the verified Qwen2.5 tool-aware ChatML template
(profile `qwen2.5-chatml-tools@1`, template SHA-256 pinned in code). This does not
mean the original OpenAI or Anthropic provider used that tokenizer. It is an
explicit renderer for training a Qwen-format policy on observable actions.
Other templates/models require a separately tested adapter, not a guessed mask.

Use a local Python environment with the optional pinned dependencies:

```sh
python3 -m venv /path/to/venv
/path/to/venv/bin/python -m pip install -r eval/requirements-tokenize.txt
```

The tested tokenizer is `Qwen/Qwen2.5-0.5B-Instruct`, public model revision
`7ae557604adf67be50417f59c2c2f167def9a775`. If you do not already have its assets,
the following **explicit** download fetches tokenizer/config files only, not
model weights; the compiler itself always uses local-only loading with
`trust_remote_code=False`.

```sh
/path/to/venv/bin/python - <<'PY'
from huggingface_hub import snapshot_download
snapshot_download('Qwen/Qwen2.5-0.5B-Instruct',
    revision='7ae557604adf67be50417f59c2c2f167def9a775',
    allow_patterns=['tokenizer.json','tokenizer_config.json','vocab.json',
                    'merges.txt','config.json','special_tokens_map.json','chat_template.jinja'],
    local_dir='/absolute/private/qwen-tokenizer')
PY
npm run trajectory:tokenize -- --input /absolute/private/revenue-pack/sft \
  --python /path/to/venv/bin/python --tokenizer /absolute/private/qwen-tokenizer \
  --tokenizer-id Qwen/Qwen2.5-0.5B-Instruct \
  --tokenizer-revision 7ae557604adf67be50417f59c2c2f167def9a775 \
  --budget 1000 --budget-kind supervised --min-draws 1 --expand true \
  --out /absolute/private/revenue-token-sft
```

On Windows use the corresponding `Scripts/python.exe` in the venv. `--input`
is the `compile` output folder with `manifest.json` and `decisions.jsonl`, not
raw captures. All output directories must be new. The tokenizer ID/revision
strings are operator assertions; the manifest also records actual SHA-256
fingerprints of tokenizer assets and template, and package versions, to pin the
renderer independently of those assertions.

**Mask contract.** The parser preserves public message/tool schemas and ordered,
uniquely joined call/result semantics. The Qwen template represents ordered tool
calls/results without provider-specific IDs; unsupported blocks or unordered,
missing/ambiguous results (including private reasoning), unknown metadata and
reserved control markers are rejected rather than silently transformed. The
adapter renders the request with `add_generation_prompt=True`, and the same
conversation with the verified target appended. It checks that both rendered
text and token IDs have exactly the request prefix. If BPE merges across that
boundary, abort: do not guess by character lengths. Every request token,
including prior assistant actions, tool feedback, system/tool schema and the
assistant-generation header, has label `-100`. Only the current verified target
and its single EOS are supervised. Only the known template newline after EOS is
omitted; the target is never partially truncated. Long sequences exceeding
`--max-length` fail closed, as does a configured length exceeding the local
model/tokenizer context limit. Model vocabulary limits are checked when the
local config supplies them. This is ordinary autoregressive causal-LM shifted
loss masking, not prediction on the raw tool output.

**Two distinct budgets.** Each arm starts from the identical verified/tokenized
pool. Uniform uses relative decision draw weights 1; CDUP uses the previous
cohort-specific `sampleWeight`. For costs `c_i` and weights `w_i`, the desired
fractional draw counts are `B*w_i/sum(c_j*w_j)`. The integer allocator repairs
the remainder using exact whole-example feasibility and chooses feasible draws
by deficit, with a deterministic tie-break. It never trims a target to hit a
budget. Nonrepresentable budgets fail with an explicit error, rather than
silently rounding. `--min-draws 1` reserves one whole draw per example first;
without it some rows may receive zero draws. Outputs report zero-count rows,
per-stage token mass and the actual allocation. `identical_draw_schedule` and
`stage_supervised_mix_changed` expose quantization cases in which nominal CDUP
weights do not yield a useful treatment.

- `--budget-kind supervised` matches exact unmasked target-token totals and
  reports effective input/sequence token totals separately.
- `--budget-kind sequence` matches total non-padding sequence tokens before
  batching and separately reports supervised token totals. Neither mode implies
  matched padded FLOPs, wall time, update counts, batch shapes or gradients;
  a real trainer must control these independently. Exact equality in both
  denominators is not generally feasible on a finite indivisible-example pool.

Output `tokenized.jsonl` contains one integer-token example per retained
decision, `input_ids`, `labels`, `attention_mask`, exact prefix/supervised/
sequence lengths, and uniform/CDUP draw counts. `token-manifest.json` records
budget equality, actual distributions, source and tokenizer hashes. `--expand
true` also writes `uniform.jsonl` and `cdup.jsonl`, with exactly the prescribed
number of full tokenized examples and no probabilistic resampling. Both the tokenized pool and expanded
output have bounded sequence-token size limits; use count schedules and shard
large input pools. A trainer must **not retokenize or remask these arrays**, should pad labels
with -100, and may shuffle whole expanded examples without changing counts.
Both raw and token IDs can encode private data: keep these local. No artifact is
uploaded or model weights changed automatically.

**Validation.** `python3 test/trajectory-tokenize.py` runs the no-dependency
core contract and exact-allocation tests (including 80 small bounded reachability
controls), and is included in its own offline GitHub Actions Python job. For
end-to-end tokenizer integration using the actual V2 synthetic eval export:

```sh
# Required only for this opt-in real-tokenizer test; no external model calls.
node test/trajectory-tokenize-real.mjs --tokenizer /absolute/private/qwen-tokenizer \
  --python /path/to/venv/bin/python
```

With the pinned Qwen tokenizer, the nine verified OpenAI-compatible fixture
examples can be matched at 1000 supervised tokens per arm. Uniform allocates
373 to calculation-stage targets; CDUP allocates 802 (with zero-count rows).
Minimum coverage of one draw yields 694 calculation tokens under CDUP with
all nine examples represented. Total sequence tokens differ, respectively 21,218
versus 16,907 (or 18,914 with minimum coverage). At 30,000 sequence tokens per
arm and minimum coverage, supervised totals are 1,363 versus 1,716, and the
calculation stage receives 430 versus 1,335. The Anthropic normalized fixture
also tokenizes two decisions at exactly 1000 supervised tokens per arm. These
are local data-pipeline results only; the optional real-tokenizer test is not a
training experiment or default CI download, and effectiveness on a real model
remains to be tested.

### V4: actual local SFT optimizer rehearsal and measured budgets

`npm run trajectory:train` reads the V3 **tokenized** pool/count schedule rather
than retokenizing, relabeling or sampling again. It independently checks file
hashes, tokenizer identity, every label/attention mask, EOS, whole-decision
counts, and both manifest budget denominators. The default training dataset
purpose is `training` (including older V3 exports). A separately prepared
held-out dataset must be explicitly marked `evaluation-only`, from a disjoint
task split. V3's tokenizer accepts `--purpose evaluation-only` for such an
independently verified dataset; an evaluation-only export cannot be promoted
back to training by the tokenizer or trainer. This is an operator-owned plan,
not cryptographic split attestation. The trainer rejects overlapping task IDs,
state hashes and rendered token prefixes and mismatched tokenizer assets; it
does not certify semantic or near-duplicate task separation.

**Training budget/control.** For each arm, expand the exact integer decision
counts, shuffle whole examples deterministically using the same seed, and
partition into the same number of nonempty optimizer update groups with
approximately balanced selected token cost. No example is cut or dropped.
For each update group, compute causal cross-entropy with `reduction='sum'` on
shifted targets, ignore -100 labels (including padding), and backpropagate every
microbatch's sum divided by the SAME group-wide count of supervised tokens.
Do not average microbatch mean losses: different-length targets would then
receive different relative weights. Accumulate, clip and perform one AdamW step.
Validate actual counts directly from the tensors, including non-padding,
padding, projected positions and supervised tokens, against the fixed plan.
Both arms must start at identical parameter/state hashes, consume their exact
selected aggregate budget, perform the same number of optimizer steps, and
produce changed model state. Per-update selected-token budgets may still differ
and are explicitly reported; equal aggregate token/update counts do not prove
equal FLOPs/gradients. The squared padded-length metric is only an attention
cost proxy, not measured GPU FLOPs. Identical draw schedules are rejected.

**Two execution levels** (no network operations in trainer):

```sh
# Plan only: validate V3 manifests and exact update allocation; no PyTorch needed.
npm run trajectory:train -- --input /absolute/private/revenue-token-sft \
  --updates 4 --microbatch 1 --plan-only --out /absolute/private/sft-plan

# Optional local training dependencies. Install appropriate CPU or CUDA PyTorch
# build explicitly; this example uses the CPU wheel and previously pinned tokenizer deps.
/path/to/venv/bin/python -m pip install --index-url https://download.pytorch.org/whl/cpu 'torch==2.8.0'
/path/to/venv/bin/python -m pip install -r eval/requirements-train.txt

# Actual optimizer rehearsal on random tiny Qwen2, not pretrained weights.
npm run trajectory:train -- --python /path/to/venv/bin/python \
  --input /absolute/private/revenue-token-sft \
  --eval-dataset /absolute/private/heldout-token-sft \
  --updates 4 --microbatch 1 --seed 42 --threads 4 --device cpu \
  --tiny-random-qwen --tail-logits --out /absolute/private/sft-run
```

The `--eval-dataset` is optional; absent it, report only train metrics and no
heldout result. Teacher-forced heldout NLL and token accuracy evaluate each
unique heldout decision once, irrespective of its draw schedule. This is **not**
a policy rollout, task success measure or proof of better memory use. Use the
existing eval runner and independent verifier for those claims.

For an existing, explicitly local, authorized Qwen2 checkpoint, substitute
`--model /absolute/local/checkpoint --model-tokenizer /absolute/local/tokenizer`
for `--tiny-random-qwen`; the tokenizer directory defaults to the checkpoint
directory. The loader requires matching tokenizer asset hashes (except the
model config itself), checks vocabulary/context, uses only local safetensors,
sets `trust_remote_code=False`, and never downloads weights. Checkpoint
provenance is operator-supplied, not independently verified. Current trainer is
single-device full-parameter FP32 AdamW, no LoRA/AMP/distributed scheduler or
resume support. Explicit `--save-checkpoints` writes two local safetensors
checkpoints; default writes metrics only. Keep data and model artifacts private.
For CUDA, deterministic operations must be supported; no silent fallback to a
non-deterministic implementation. `--tail-logits` is only valid for models
whose `forward` exposes `logits_to_keep`; it computes logits starting directly
before the first supervised position of the padded microbatch, checks shape and
causal count, and avoids projecting earlier context to vocabulary. The full
logit path remains the reference. Both routes are gradient-checked locally.

`training-manifest.json` records hashes of both datasets/manifests and starting
model state, optimizer/batch settings, per-arm plan and actual counts, per-update
loss/gradient norm, post-update state hash and evaluation metrics. It records
which control denominators are identical, including whether per-update budgets
happen to be equal. Exact token budget does not mean the exact same inputs,
losses, learning history or semantic data quality. The actual model is not
loaded until the data/plan contract is checked. The output folder must be new.

**Reproduction, actual local training only on synthetic data:**

```sh
python3 test/trajectory-train.py                 # stdlib data/plan checks
/path/to/venv/bin/python test/trajectory-train.py --torch  # actual PyTorch/Qwen2 gradient checks
node test/trajectory-train-real.mjs --tokenizer /absolute/private/qwen-tokenizer \
  --python /path/to/venv/bin/python
```

The last integration runs V2's actual synthetic eval CLI/independent verifier,
V3 actual Qwen tokenizer, a separate evaluation-only heldout export, a fixed
sequence-token plan, actual tiny Qwen2 optimizer steps and a safe local
checkpoint save/reload. It verifies matching initial parameter hashes and
changed final states, exact consumed supervision and updates, and prohibits
evaluation-only input as training. The integration uses the public tokenizer
revision from V3 but random model weights; no pretrained weights fetched, no
agent model call, no artifact upload. Its temporary checkpoints are deleted.
Offline trainer data/plan tests are included in the Python CI job; real Torch
and real tokenizer integration remain opt-in local tests.

Local CPU measured rehearsal with the pinned tokenizer, randomly initialized
2,433,360-parameter Qwen2, seed 42, microbatch 1 and four optimizer updates per
arm (78 unique supervised heldout tokens):

| Matched denominator | Arm | Supervised tokens | Processed tokens | Heldout NLL before → after |
|---|---|---:|---:|---|
| 1,000 supervised | Uniform | 1000 | 21218 | 11.920508 → 11.834025 |
| 1,000 supervised | CDUP | 1000 | 18914 | 11.920508 → 11.833192 |
| 30,000 sequence | Uniform | 1363 | 30000 | 11.920508 → 11.834151 |
| 30,000 sequence | CDUP | 1716 | 30000 | 11.920508 → 11.832434 |

Both arms used the exact same starting state hash in each experiment, and both
changed parameters. Per-update supervision counts differed, and the identical
sequence-token experiment had different supervised totals and projected vocabulary
positions. Heldout teacher-forced token accuracy was zero in all four arms.
These tiny NLL differences on random weights and one synthetic heldout task
are **not evidence of CDUP superiority** or task success. They show that the
reference trainer executed the actual optimizer steps, respected the masks,
and recorded exactly which denominators were (and were not) matched. The next
scientific experiment requires a pretrained policy, a richer verified corpus,
multiple seeds and independently held-out environment rollouts.

### V5: paired closed-loop rollout, not teacher-forced loss

Use `trajectory:train` with `--save-checkpoints`; V5 also saves the exact
**baseline** before optimizer updates alongside `uniform` and `cdup`. Start
three local servers (in separate shells, using the same Python environment as
training). Each independently reloads the safe checkpoint and verifies its
parameter hash against the training manifest, training dataset bytes and
pinned tokenizer assets. No implicit model download, no repair of invalid
generated calls, no shell, no memory, no forced tool selection. The restricted
policy adapter allows only `read_file(registry.json)` and
`write_file(result.json, content)`; every other generation terminates as an
invalid action. Evaluation is synthetic and not an OS sandbox.

```sh
python eval/trajectory_policy.py --training-output /private/trained --dataset /private/train-tokens --tokenizer /local/qwen-tokenizer --arm baseline --port 18081
python eval/trajectory_policy.py --training-output /private/trained --dataset /private/train-tokens --tokenizer /local/qwen-tokenizer --arm uniform --port 18082
python eval/trajectory_policy.py --training-output /private/trained --dataset /private/train-tokens --tokenizer /local/qwen-tokenizer --arm cdup --port 18083
# Once all 3 servers have printed their identities:
npm run trajectory:rollout -- --baseline http://127.0.0.1:18081 --uniform http://127.0.0.1:18082 --cdup http://127.0.0.1:18083 --seed 42 --max-steps 4 --timeout 60000 --training-manifest /private/trained/training-manifest.json --training-dataset /private/train-tokens --out /private/rollout-42
```

The local endpoint identity is self-reported; the provided Python adapter
verifies actual loaded tensors. Without the manifest and dataset flags, the
runner accepts trusted operator-provided loopback endpoints for mock controls,
with identity explicitly null. Do not use the unverified mode as model evidence.
The supplied manifest and dataset must be paired; same decode budget, training
manifest hash, seed and expected baseline/arm hash are required for all three.
V4 checkpoints lack a baseline file; rerun training with V5 for that comparison.

Six fixture episodes per arm: identical unpublished twins, valid gross reuse,
stale gross cache under net definition with negative change, positive net
change, and gross recompute without cache. The frozen fixture plan (including
prompt and registry hash) is shared across fresh workspaces. Train task IDs are
excluded in identity-bound mode; the local policy also rejects each exact
rendered training-token prefix at generation time. First captured state hashes must agree across
arms where present. The two unpublished twins are **not independent samples**;
task-ID disjointness and a distinct prompt are not proof of semantic novelty.
Choose the seed before training and keep evaluation files outside training.
One attempt, equal max steps, greedy decoding, and the existing A0 CLI.

Report checker pass separately from evidence pass. Strict success requires
both, a source-bound registry read, correct write and actual tool acknowledgement
in the following request, and final termination. A correct number/receipt guessed
without reading cannot pass. Missing/incomplete capture remains a failed episode
and is separately counted as infrastructure failure. Report paired gains/losses
rather than comparing independent aggregate denominators. The output directory
contains private raw synthetic captures; only share `rollout-summary.json` if
appropriate. Mock policies are designed controls, not training results.
Multiple independently trained seeds and more diverse tasks are required for
inference about real policy improvement. No FLOP or production quality claims.

Offline CI: `node test/trajectory-rollout.mjs` (18 actual CLI/workspace episodes
with deliberately different mock policies) and `python test/trajectory-policy.py`
(strict parser, EOS, path allowlist and V3 rendering contract).

Optional end-to-end local smoke (starts/stops all three policy servers and
checks all 18 actual episodes have complete captures; no expected accuracy):

```sh
node test/trajectory-rollout-real.mjs /private/trained /private/train-tokens /local/qwen-tokenizer /private/actual-rollout /venv/bin/python
```

### V6: local pretrained policy preflight and frozen-base LoRA

A pretrained model is not assumed to support the actual tool protocol. This
preflight executes a single policy against a separate fixture seed; it is not
an A/B comparison. For a pinned Qwen2.5-Instruct local folder containing
safetensors and the V3 tokenizer files, e.g.:

```sh
python eval/trajectory_policy.py --preflight-model /local/qwen --tokenizer /local/qwen --arm baseline --dtype bfloat16 --port 18081 --threads 4 --max-new-tokens 128
npm run trajectory:rollout -- --baseline-only true --baseline http://127.0.0.1:18081 --seed 41 --max-steps 4 --timeout 180000 --out /private/preflight-41
```

The original V5 parser rejects `./registry.json` even though it is the same
fixture file. V6 canonicalizes only `./registry.json` and `./result.json` to
those two exact filenames; all other paths, malformed JSON, multi-call or
mixed text, and missing EOS are still rejected. This is a **tool protocol
change**, not a model gain. Do not compare pre/post-normalization success as
training effect. The returned identity pins the path policy and generation
configuration hash across all compared policies. The baseline-only report has
no paired metrics; keep its seed separate from the final rollout. Stage counts
(verified registry reads, verified result writes, acknowledgements) locate
bottlenecks; strict final success still requires all evidence and the checker.
The supplementary clean-protocol success metric also requires a non-invalid
final response; it does not replace the V5 primary task metric.

The optional LoRA reference trainer freezes all base tensors and attaches
rank-r float32 A/B residuals to every Qwen2 attention `q_proj` and `v_proj`.
B starts at zero. It reuses V4's whole-example planner, shifted masked CE,
token-normalized accumulation, equal selected budgets and update accounting.
Base dtype is explicit (CPU BF16 or FP32); adapter matrices stay FP32, residual
is cast to base output dtype. It checks initial full tensor hashes, frozen
base hashes before/after, and actual adapter change. It stores only small
safetensors matrices for baseline/uniform/CDUP, and verifies base config and
weights, adapter file bytes, tensor keys/shapes/dtypes and full loaded
parameter state on replay. No optimizer-state resume, remote loading, adapter
merging, or distributed training. No implicit weight download.

```sh
python eval/trajectory_lora.py --input /private/train-tokens --model /local/qwen --model-tokenizer /local/qwen --out /private/lora --updates 2 --seed 42 --rank 4 --alpha 8 --threads 6 --dtype bfloat16 --tail-logits
node test/trajectory-rollout-real.mjs /private/lora /private/train-tokens /local/qwen /private/rollout-42 /venv/bin/python /local/qwen 128 6 42
```

The second command starts three local checkpoint services, all using the same
base files and independently verified LoRA matrices, then runs the same six
held-out fixtures per arm. It requires enough memory for three CPU model
instances. For a larger model, start services on separate resources or use a
sequential evaluation implementation before increasing model size. V5 full
checkpoint mode remains supported without `baseModel`, with default 64 decode
tokens and two threads. All real experiments are explicit opt-in; CI uses fake
file identities and scripted mock endpoints only. `python test/trajectory-lora.py
--torch` additionally tests real tiny Qwen zero-start equivalence, frozen-base
invariance, optimizer updates and safe adapter reload (no model download).

The synthetic V2 trajectories are independently verified but scripted, not
on-policy samples of a pretrained model. Real pretrained SFT on these examples
is an engineering feasibility test, not a CDUP causal-efficacy result. Use
separate on-policy collection seeds, multiple independent training seeds and a
larger semantically diverse frozen holdout for one. Do not reuse a preflight
seed for confirmatory evaluation.

### V7: frozen collection campaign from a real behavior policy

The V6 comparison used independently verified but scripted decisions: it was
not on-policy training data. V7 collects actual public tool actions from one
fixed, manifest-bound local checkpoint, with one attempt, no hints, no memory,
no shell, greedy decoding and a fixed step and generation budget. A separate
explicit `--mock true` mode runs scripted controls only; its output cannot be
promoted to a training dataset.

Start the V6 local checkpoint server with the selected behavior arm (for
example, CDUP), its exact training output, tokenizer, dataset and base model.
Then run the collection against the loopback endpoint:

```sh
npm run trajectory:collect -- --endpoint http://127.0.0.1:18083 --training-manifest /private/lora/training-manifest.json --behavior-arm cdup --train-seed 7101 --heldout-seed 7201 --max-new-tokens 128 --max-steps 4 --out /private/collection-7101
```

Before any rollout, write `frozen-campaign.json`: 12 train and 6 heldout cases
from disjoint seed partitions (7100–7199/7200–7299), three train prompt variants
and two separate heldout variants. Training includes unpublished, valid gross
and net reuse, wrong cache version/numeric value/snapshot, no-cache gross and
net, positive, flat and negative changes. Prior V2 legacy fixtures and V6 seed 41/42 IDs, registry bytes and prior prompt hashes, within-campaign registry bytes, and exact cross-split prompt hashes cannot overlap. This is a **revenue scenario matrix**, not a new set of
independent problem families; analogous deferral/cache cases exist across
splits and semantic novelty is not claimed. Only materialize the train
workspaces; heldout payloads stay in the frozen manifest outside those
workspaces. The local runner path guard is not an OS sandbox. Never use the
frozen holdout to tune/regenerate the training campaign.

Check policy identity before and after capture against the local training
manifest and exact checkpoint state hash, dataset SHA, decode identity and
path policy. Pin the policy SHA as the captured model name; reject cross-policy
or wrong-budget captures. Endpoint identity is self-reported by the supplied
local adapter, which verifies its loaded tensors; it is not remote attestation.
All source decisions are actual execution traces from the behavior policy
after the documented V6 path adapter. `temperature=0` is one deterministic
behavior per prompt, not a broad stochastic on-policy sample.

Correctness is verified by the existing independent current-state verifier
without giving it the final checker bit or future observations. For accepted
read/write decisions, independently require the immediate next captured request
to contain the unchanged conversation prefix, matching assistant call and exact
tool receipt (`registryHash` or successful write acknowledgement). This next
observation verifies execution only; it does not retroactively supply decision
facts. A correct guessed result, failed execution, missing next capture,
wrong call ID, or duplicated exact state/action pair cannot become a target.
Deduplicate accepted pairs in stable task order independent of final success;
retain diagnostic counts for correct actions in failed episodes before/after
dedup. Case coverage still uses all complete episodes, including failed
outcomes; it does not count only the surviving candidate pool.

The summary records episode outcomes, verified read/write coverage, reasons
for masking, verified executions, newly unique decisions, coverage-weighted
draw plans and the readiness gate. An otherwise valid pool is marked
`evaluation-only` if there is no distinct CDUP schedule, a stage has fewer than
two unique valid targets, there are incomplete/untrusted episodes, or the
endpoint is a scripted control. This **minimal gate is not a statistical
power guarantee**. Do not override the purpose or call a blocked pool a
training comparison; the trainer also rejects a campaign with a false readiness bit
even if its purpose was edited. First collect better/independent execution-backed targets.
For a ready pool the existing tokenizer propagates the campaign hash and
readiness into its token manifest. This makes the subsequent trained dataset
hash bind the collection campaign.

The actual candidate arrays, raw captures, label files, and execution receipts
are intentionally local to the output directory. The summary is aggregate plus
synthetic task IDs and hash provenance; do not publish raw trajectories or
training arrays. The CLI performs no training, no holdout execution, and no
implicit download. Tests (`node test/trajectory-collect.mjs`) use 12 actual
workspace episodes with deliberately scripted policy outputs, not model
inference or evidence of learning gain.

Only after a ready pool has been trained, evaluate the untouched frozen
holdout with the three V6 checkpoint servers and the exact campaign hash from
`collection-summary.json` (not an amended campaign). This path verifies the
training manifest binds the tokenized dataset source campaign and every
training task ID is in the frozen train partition, in addition to V5 identity
and disjoint-task checks:

```sh
npm run trajectory:collect -- --frozen-campaign /private/collection-7101/frozen-campaign.json --campaign-hash EXACT_HASH --baseline http://127.0.0.1:18081 --uniform http://127.0.0.1:18082 --cdup http://127.0.0.1:18083 --training-manifest /private/new-lora/training-manifest.json --training-dataset /private/new-tokens --out /private/frozen-holdout-7201
```

Do not execute that command to select training seeds or compare candidates
before the training protocol is frozen. For scientific inference, extend
across task families and independent training seeds. V7 reports reach and
correct executions separately and records post-episode field-match booleans
(never fed back to the label verifier or readiness gate): high stage reach with low correct-write yield
is a data-quality/bottleneck problem, not automatically an upsampling gain.

### V8: durable per-episode row journal and bounded resume

V7's long real collection lost the final report when its executor disconnected.
The 11 preserved captures therefore could not be used as trusted labels. V8
uses a **new journal**, not an inference or promotion of the old partial
captures. Put its output on persistent local storage (not ephemeral `/tmp`)
whose contents survive the executor restart. The durable collector runs the
existing `ab.mjs` CLI one synthetic A0 task/attempt at a time in a new isolated
fixture directory. `--durable-row-context` is an opt-in restricted CLI sink:
no assignment, rubric, memory, shell, dry run, or multi-task use. On the normal
`onRow(row)` callback, after the evaluator has actually produced the row and
before `finishRun`/final report, it flushes the row context, plan, registry,
result (if present), and exact capture bytes; publishes a complete
`row-commit.json` by a same-directory exclusive hard link from an fsynced
temporary file; and fsyncs its parent directory on supported filesystems.
Windows may not support directory fsync; file fsync and no-replace publication
remain required. Use a filesystem supporting local hard links and atomic
rename. This is single-writer local process-crash recovery, not remote
attestation or a claim about arbitrary distributed filesystem power loss.

Run configuration pins the campaign hash, behavior checkpoint and decode
identity, maximum steps, whole-episode timeout, explicit maximum physical
attempts (1–3), and exact relevant collector/runner/verification source file
hashes. Resume refuses changes in these values or committed artifact bytes.
The endpoint may use a new loopback port as long as the trusted local model
server proves the same identity. Every physical attempt receives a separate
workspace. Complete authoritative rows (including semantic failures) are never
retried. Missing/unjoined/incomplete or explicitly failed infrastructure rows
are preserved and retried only up to the fixed bound. No final report is needed
when an authoritative `row-commit.json` exists; if a valid final AB report is
present it must agree with the committed row. An explicit harness nonzero exit
or failed post-episode policy check is conservatively infrastructure failure.
An attempt with capture files but no row commit is **not** salvaged as a
training example. A correct write at the last step without a next observed
receipt remains masked under the unchanged V7 verification rule.

Start the existing V6 policy adapter (pin generation limit and checkpoint).
For example, run one physical attempt at a time on a persistent directory:

```sh
npm run trajectory:collect-durable -- --out /persistent/campaign-7102 --endpoint http://127.0.0.1:18083 --training-manifest /private/lora/training-manifest.json --behavior-arm cdup --train-seed 7102 --heldout-seed 7202 --max-new-tokens 64 --max-steps 4 --timeout 90000 --max-attempts 2 --max-new-attempts 1
# Repeat with the SAME run parameters and a fresh policy server when needed.
# --max-new-attempts is an invocation tranche, not a smaller frozen campaign.
npm run trajectory:collect-durable -- --out /persistent/campaign-7102 --endpoint http://127.0.0.1:18083 --training-manifest /private/lora/training-manifest.json --behavior-arm cdup --train-seed 7102 --heldout-seed 7202 --max-new-tokens 64 --max-steps 4 --timeout 90000 --max-attempts 2 --max-new-attempts 1 --resume true
```

An interrupted writer leaves an exclusive lock. Only after verifying the old
writer **and orphan workers have stopped**, add `--recover-lock true` to a
resume; a live same-host PID is refused. No time-based lock stealing. A
`--max-new-attempts 0` resume checks prior rows and dispositions without
launching a task (the pinned policy endpoint is still verified). On a new root,
initialization must finish before launching any agent; an interrupted root
without a valid run manifest is not silently adopted. Never mix a V7 unsealed
capture backup into a V8 journal. Committed artifact corruption or conflicting
report/row data stops recovery rather than triggering a replacement evaluation.

Only after all 12 train tasks reach a terminal disposition (authoritative row
or exhausted infrastructure bound) does V8 aggregate. A journal-only terminal
failure has no fabricated evaluator row. Actual report rows, captures, and
labels join only from the selected first complete attempt for each task;
previous attempts stay separate for diagnosis. Incomplete/exhausted tasks and
retry counts are separately reported, not hidden from the planned denominator.
Any infrastructure attempt blocks training-purpose promotion, even if a retry
later completes. This conservative gate prevents claiming a clean scientific
comparison from a runtime-selected cohort. Final reports/labels/candidate pool
are written into a staging directory, sealed against the journal hash, and
atomically renamed to `final/`. A subsequent resume verifies final file hashes
and returns the same summary; no model requests. Before all tasks are terminal,
there is no training export or claim of campaign readiness. Holdout remains
unexecuted.

`node test/trajectory-durable.mjs` exercises actual mock HTTP/CLI runs and hard
process termination after a sealed row (final AB report deliberately removed)
and after a synthetic partial capture header; actual timeout retry; bounded
exhaustion; semantic failure not retried; exact row/artifact and final-output
tamper refusal; config mismatch; and repeated resume without additional model
requests. It is scripted control, not pretrained model sampling. A local real
pilot may use short tranches, verify durable hashes across independent CLI
processes, and leave the remaining frozen tasks pending. Such a pilot is not a
completed 12-case collection and cannot be treated as a training dataset.

### V9: matched-state candidate replay and execution return evidence

V8's next-request receipt is deliberately still the strict historical metric.
An opt-in OpenAI-compatible capture format `trajectory@2` records an
`execution` event immediately after each actual tool return, before the next
request (including the last allowed step). It binds session, step, call index,
state/action hashes, call ID and exact return; events are validated in capture
order. A malformed JSON tool call does not get an execution event. The event is
local runner evidence, not a signature or proof of arbitrary tool side effects.
Old `trajectory@1` captures remain parseable and have no such event.
Set `HINDSIGHT_EVAL_TRAJECTORY_EXECUTION=true` on the direct runner or
`--record-execution true` on a **new** durable campaign (pinned in its run
configuration, including resume). V8's original strict filter is unchanged.

A new offline, explicitly fixture-only replay procedure reads a **clean
finalized** V8/V9 source journal, with one authoritative attempt per planned
task, no infrastructure retry, all original row and final hashes verified.
It requires a pinned journal SHA from the original summary; never resumes a
different implementation against the old journal or unseals captures without
rows. Source files are only read; no old labels are promoted. Replay outputs
are private and separate.

```sh
npm run trajectory:replay -- --source /persistent/campaign-7102 \
  --journal-hash ORIGINAL_JOURNAL_SHA256 --out /private/new-replay
```

The candidate factory is intentionally narrow: only the first state after a
verified registry read, only a published valid calculation snapshot. It
constructs an oracle result from the **visible** tool result in that request
and runs the pinned V2 semantic verifier again. It will not look ahead, use
hidden holdout payloads to select targets, recover registry-not-observed cases,
or copy an arbitrary failed prefix. Already admitted correct calculation
actions are left alone. For a masked candidate, a fresh synthetic workspace
runs the actual evaluator runner against a one-shot local HTTP replay endpoint:
the original read action is replayed; the endpoint refuses either request if its
complete state hash differs from the recorded request, including tool schema,
model, prompt, prior action and receipt. Only then is the oracle write issued.
The replay ends at the second tool call, so there is deliberately **no** third
request; the new execution event proves the actual returned write
acknowledgment and the independent file checker must pass. The read event is
also matched to the visible prior read response. The original state/action
binding, independent replay session/step, same task/snapshot, exact executed
action and event hash are verified before compiler admission.

The alternative receives `source: replayed` (fixture oracle correction, not
on-policy or an observed successful behavior-model action). Replay attempts are
separate actual checker rows, marked replay-only; the compiler excludes them
from behavior episode/stage reach and the original cohort remains unchanged.
The manifest is **evaluation-only**, even when the mixed pool has adequate
unique target coverage. Neither the script nor the tokenizer can promote it
into training. Source provenance and each replay event hash are retained
locally. Runtime failure aborts the candidate export; no fabricated matching
state or silent partial promotion.

The tokenizer reports exact supervised and sequence token budgets, plus
source-by-stage draw/token counts. A shift in stage weighting may also change
oracle vs. behavior supervision, so do not attribute a mixed-pool result solely
to CDUP. A later training experiment needs predeclared source-mixture controls
(e.g. observed/replay pool crossed with Uniform/CDUP on the same exact token
budget), source-stratified evaluation and independently frozen heldout tasks.
At low budgets exact integer feasibility can yield identical schedules; the
reported actual schedules, not the requested weights, define the contrast.

```sh
npm run trajectory:tokenize -- --input /private/new-replay/candidate-export \
  --tokenizer /private/pinned-qwen-tokenizer --out /private/token-audit-4000 \
  --budget 4000 --budget-kind supervised --min-draws 1 --purpose evaluation-only
node test/trajectory-replay.mjs
python test/trajectory-tokenize.py
```

The regression uses actual independent runner tool execution and a scripted
source campaign. It checks source-journal integrity, unchanged behavior reach,
legacy captures, last-step acknowledgments, missing or wrong events, wrong
call/snapshot/state, unsuccessful checker, replay-only compiler join and
durable execution-schema pin. It is not a model improvement test. No raw data,
token arrays, tokenizer assets, model weights, or checkpoints are included in
the repository.

### V10: source-stratified 2×2 diagnostic, exact stage/source replacement

V9 found that the calculation target count increased from 1 to 7, but an
ordinary CDUP schedule also increased oracle supervision. V10 isolates a
**local, explicitly authorized diagnostic** rather than promoting the
V9 evaluation-only dataset into the general trainer. The old trainer continues
to reject that dataset. The new entry point requires the mixed V9 provenance,
pinned data hash, pinned source-journal hash, verified frozen split proof,
and an explicit execution flag plus oracle acknowledgment. Its artifacts
use a separate factorial schema, not the ordinary deployable trainer manifest.

Prepare the six frozen heldout tasks from the original V8 campaign. Execute the
fixture oracle through the actual isolated tool runner, requiring all six
independent checker/evidence successes. Render unique independently verified
read/write targets for **teacher-forced evaluation only**. The original heldout
plan stays heldout; a private rendering copy uses the existing label compiler,
and its output can never be used as general training data. Task IDs, state
hashes and rendered prefixes are checked disjoint from the V9 source pool.
The resulting holdout metrics are token-NLL/accuracy, not model agent success.

```sh
npm run trajectory:factorial-holdout -- --campaign /private/v8/frozen-campaign.json \
  --campaign-hash FROZEN_CAMPAIGN_SHA256 --out /private/new-holdout
npm run trajectory:tokenize -- --input /private/new-holdout/candidate-export \
  --tokenizer /private/pinned-qwen --out /private/new-holdout/tokens \
  --budget 1000 --min-draws 1 --purpose evaluation-only
```

The exact whole-decision planner selects four arms: observed-only Uniform,
observed-only CDUP, mixed Uniform and mixed CDUP. Budget per update is fixed.
All mixed arms additionally fix the same replay-source quota, and preserve
**identical actual replay draws** across the two weighting conditions.
Within each weighting condition, both source pools must have **exactly the
same stage-supervised tokens and identical individual definition draws**;
replay only replaces calculation supervision. The actual CDUP calculation
token shift must be positive in both pools. Infeasible integer budgets,
identical schedules, differing stage quotas, source mismatches, duplicate
state/action targets, or overlap fail before an optimizer starts. Select
quotas using only actual token lengths and reachability before inspecting
model outcomes. Do not silently round unreachable quotas.

For the 3 observed + 6 replayed V9 pool, length costs are 21/21/64 observed and
62–68 replayed, with the replay fixture oracle counted separately. One
feasible exact contrast is 4,000 logical supervised tokens per update,
1,024 replay tokens in each mixed arm (25.6%), and 2,976 observed in mixed
arms. Under Uniform both pools use 2,016 definition and 1,984 calculation
tokens; under CDUP both use 672 definition and 3,328 calculation tokens.
The calculation treatment dosage is therefore exactly +1,344 in each
source pool. This is a source substitution within a stage, not a general test
of more data or a claim about real human teachers. The integer solver can
concentrate draws in some targets; inspect the actual schedules.

```sh
python eval/trajectory_factorial.py \
  --input /private/v9/token-audit-4000 --eval-dataset /private/new-holdout/tokens \
  --split-proof /private/new-holdout/split-proof.json \
  --split-proof-sha256 SPLIT_PROOF_FILE_SHA256 \
  --source-journal-hash ORIGINAL_JOURNAL_SHA256 \
  --input-data-sha256 TOKENIZED_JSONL_FILE_SHA256 \
  --out /private/new-plan --supervised-budget 4000 --replay-budget 1024 --updates 2
# Plan-only by default. To run a bounded diagnostic use a fresh output path
# and add --execute --acknowledge-oracle-replay --model /private/pinned-qwen
# --model-tokenizer /private/pinned-qwen --base-weights-sha256 MODEL_FILE_SHA256
# --tail-logits (and the chosen seed, rank, dtype, etc.).
```

Execution uses Q/V-only LoRA with common initial base/adapter state, fresh
optimizer per arm, identical update count, per-update logical supervised
token count, exact source and stage quotas, dropout disabled and frozen base
verified unchanged. Duplicate draws are **multiplicity-compressed**: one
deterministic forward/backward on each unique decision in a given update,
with summed causal CE scaled by integer draw multiplicity divided by the
whole-update logical supervised token count. This is mathematically the same
objective as expanded microbatch-one repeats, not necessarily bit-identical
floating point accumulation. An optional Torch test compares actual AdamW
parameter updates against expanded repetitions. Report both logical and
physical tokens/forward counts; compute is not equal across differing unique
pool sizes, and token totals are not FLOPs. Heldout NLL contrasts and
difference-in-differences are descriptive, especially with a small synthetic
family, one seed and few updates. No general source or CDUP efficacy claim.
Checkpoint and per-arm result files are private, and a final experiment
result exists only after all four arms have finished.

```sh
node test/trajectory-factorial-holdout.mjs
python test/trajectory-factorial.py
python test/trajectory-factorial.py --torch
```

Full native model rollouts on the frozen tasks are a separate experiment;
teacher forcing cannot measure tool-choice fidelity or agent task success.
No raw examples, token arrays, tokenizer assets, weights or adapters belong
in a source PR.

For an interrupted factorial diagnostic, `--resume --execute` with the same
explicit acknowledgment and all identical settings/input pins may reopen an
unfinished output. The stored plan must match exactly. A completed arm must
have both its result and adapter; its exact update accounting, adapter file
hash, full reconstructed parameter hash, frozen base and heldout reevaluation
must all match before it is skipped. Baseline is reevaluated too. An unsealed
partial arm is rejected rather than relabeled successful or overwritten; keep
the partial artifacts private for diagnosis. A fully finalized experiment is
not resumed. This is per-arm recovery, not mid-optimizer-step recovery.

### V11: four-arm heldout policy rollout (no further optimizer updates)

Use the V10 **actual** factorial result and all four sealed LoRA checkpoints;
the V9 source and V10 oracle targets retain evaluation-only purpose. This
test uses the same frozen heldout fixtures as the V10 teacher-forced metric,
not a new independent benchmark. Do not use this test as a promotion gate
or infer general model improvements from six synthetic paired cases.

For each of `observed_uniform`, `observed_cdup`, `mixed_uniform`,
`mixed_cdup`, launch a separate localhost policy with:

```sh
python eval/trajectory_policy.py --factorial-output FACTORIAL_OUTPUT \
  --factorial-result-sha256 RESULT_SHA256 --dataset V9_TOKEN_DATASET \
  --heldout-dataset V10_HELDOUT_TOKENS --split-proof SPLIT_PROOF_JSON \
  --base-model LOCAL_PINNED_BASE --tokenizer LOCAL_PINNED_TOKENIZER \
  --arm observed_uniform --max-new-tokens 64 --threads 2
```

The policy validates all four checkpoint files, original plan, exact quotas,
source/holdout provenance, tokenizer and frozen-base identity and reconstructs
the selected adapter; the full parameter digest must match V10. It rejects
exact training prefixes rather than injecting training/heldout answers.
The loopback identity is checked before and after each task (not cryptographic
attestation of arbitrary remote endpoints). The same greedy generation,
64-token response budget, four turns, and explicit request/episode wall-time limits per episode apply
across all arms. Use the returned loopback endpoint in:

```sh
node eval/trajectory-factorial-rollout.mjs --out PRIVATE_ROLLOUT_DIR \
  --arm observed_uniform --endpoint http://127.0.0.1:PORT \
  --resultPath FACTORIAL_OUTPUT/experiment-result.json --resultSha RESULT_SHA256 \
  --planPath FACTORIAL_OUTPUT/plan.json --proofPath SPLIT_PROOF_JSON \
  --campaignPath FROZEN_CAMPAIGN_JSON --decode 64 --maxSteps 4 --requestTimeout 300000 --timeout 600000
```

Repeat for all four arms using the same output directory. The journal
pins code, campaign, result, protocol and policy identities; each fresh
single-task workspace remains heldout. The actual AB evaluator seals the
row and runner capture before cleanup; the controller additionally seals
a post-episode identity receipt. Completed tasks are never rerun. Set
`--maxNew 1` for a tranche, or zero to only examine the journal. If a
writer was interrupted, verify the old writer and workers have stopped
before explicit `--recoverLock true`; unconfirmed attempts remain
infrastructure failures, not silently retried or treated as semantic fails.
Keep these local directories private (raw traces, result JSON, model and
tokenizer artifacts must not be committed).

Completion requires all 24 planned slots; strict success uses the existing
checker plus verified read, write acknowledged in next request and final
termination. Clean protocol success and runner-owned verified write (including
a successful final-step write) are separate diagnostics, not a redefinition of
strict success. Read/write and per-field counts, exact paired gains/losses,
and difference-in-differences are descriptive. Infrastructure pairs are
reported explicitly and contaminated contrasts are null. No optimizer
updates or training exports occur. CI exercises a local scripted control
through the real evaluator, not downloading or executing a model.

Local diagnostic (V10 result SHA256
`1be0af0d428822e795c36df150f0b9ba95095857bd9a71fcc8062af2bef96f02`):
the 64-token run completed 24/24 with zero infrastructure failures and
0/6 strict successes in each arm. Four of five exact calculation oracle
targets require 65–66 supervised tokens, so this cap can exclude those
canonical sequences. A separately declared 96-token sensitivity run,
same six cases/checkpoints and all other generation bounds, also completed
24/24 with zero infrastructure failures. All arms achieved 1/6 strictly
(the same gross-valid case); no paired treatment gain/loss. All read 3/6,
and all failed the stale-version case despite matching the numeric change.
Observed uniform produced two result objects, the other three arms produced
three; more complete tool output was not correctness. This is a floor and
small-sample diagnostic, not proof of no treatment effect elsewhere.

### V12: prompt-paired definition gate and decode diagnosis

Reopening the V11 96-token rows showed a perfect confound: the first of
two heldout prompt variants had 0/12 verified reads (12/12 initial invalid
generations); the other had 12/12 verified reads, 4/12 strict successes.
Because scenario assignment was deterministic and alternating, this was
observational, not a causal prompt comparison.

Use one fixed V10 checkpoint (the lowest teacher-forced NLL arm,
`mixed_cdup`), not a new training run. V12 freezes six new synthetic
registries from a new heldout seed; each is evaluated with both original
V11 heldout prompt variants. Registry bytes are deliberately identical
within a pair; task IDs are newly allocated, train and prior holdout
registry content is excluded, and prompt variants were not in the train
split. This is a counterfactual comparison on six pairs, NOT twelve
independent cases and NOT a new four-arm efficacy experiment.

Start the V10-bound policy as above with `--decode-diagnostics`,
`--arm mixed_cdup --max-new-tokens 96 --threads 2`. This adds a closed
diagnostic enum to the otherwise unchanged response: EOS/budget,
empty/reserved output, malformed envelope/JSON/schema, disallowed
tool/path/arguments, accepted action or final response. Tool and path
names are bounded categories, never copied raw. No raw generated text
or token IDs are present in the diagnostic extension. A rejected action
is still the same explicit failure; no normalization beyond the
existing two exact fixture dot aliases.

```sh
node eval/trajectory-prompt-diagnostic.mjs --out PRIVATE_PAIR_RUN \
  --arm mixed_cdup --seed 7227 --endpoint http://127.0.0.1:PORT \
  --resultPath FACTORIAL_OUTPUT/experiment-result.json --resultSha RESULT_SHA256 \
  --planPath FACTORIAL_OUTPUT/plan.json --proofPath SPLIT_PROOF_JSON \
  --campaignPath V10_FROZEN_CAMPAIGN_JSON --decode 96 --maxSteps 4 \
  --requestTimeout 300000 --timeout 600000
```

The local proxy forwards the actual runner request without injecting
answers or repairing responses. It validates content-free diagnostic
metadata and usage; each step is sealed with the exact runner state/action
hashes. The actual row/capture/result is independently reopened and the
diagnostic joined to each decision. The original strict score (checker,
verified read, matching write acknowledgment in next request, final
termination) is preserved. Unconfirmed attempts are infrastructure
failures and never silently retried. The protocol/code/campaign/checkpoint
are pinned; resume with the same arguments, optionally `--maxNew N` or
explicit abandoned writer recovery `--recoverLock true` only after all
orphan workers are stopped. Private data stays local, no training export.

Reports separate first-turn rejection, verified read reach, actual
result objects and strict success; field matching is conditional on
verified read, with explicit denominators. Paired contrasts use all six
pairs and are null if contaminated by infrastructure. Read-conditioned
field rates are descriptive, not a causal calculation-only estimate.
CI runs a scripted control via the actual evaluator (12 rows, matched
registries, resume and tamper gates), not a model.

For a read-only, content-free semantic cache audit, use
`node eval/trajectory-cache-diagnostic.mjs PRIVATE_PAIR_RUN SUMMARY_SHA NEW_OUTPUT_JSON`.
It reopens the sealed row/artifacts, checks the same strict score, and
classifies cache validity (version/snapshot/number/receipt, absent, or
unpublished), actual decision enum, receipt class and independent numeric
match only after verified read. It is a post-episode diagnosis, not a new
training label or model input.

Local 7227 pilot: 12/12 actual authoritative rows, 0 infrastructure
failures, 0 optimizer updates, one V10 mixed-CDUP checkpoint. Prompt A
had 0/6 verified reads and 0/6 strict passes: 6/6 first responses ended
with EOS at 27 tokens but attempted a non-allowlisted tool. Prompt B had
6/6 verified reads and 2/6 strict passes (gross-valid and net-valid),
five result objects. The unpublished case reached 96 tokens without EOS,
two stale-cache cases chose reuse and cache evidence rather than recompute
(one correct and one incorrect numeric value); the absent-cache case chose
reuse despite compute evidence and incorrect numeric value. This separates
prompt-sensitive tool selection, termination, and cache semantics. It is
not evidence of production robustness or a training treatment effect.

### V13: independent synthetic curriculum warm-start diagnostic

V12 identifies two bottlenecks: prompt-sensitive non-allowlisted first
tool generation, and cache decision/evidence errors after a valid read.
V13 creates a NEW synthetic curriculum rather than training on V12
heldout outcomes. It uses two matched cache groups (gross and net), each
with identical authoritative numbers/version/snapshot across valid,
stale-version, stale-snapshot, stale-number and no-cache conditions, plus
two unpublished cases. New prompt wording and registry/task IDs must be
disjoint from the pinned prior V10 campaign and V12 prompt-pair plan.
The new heldout contains six other synthetic registries crossed with
two unseen prompts. No heldout workspace is materialized during oracle
collection or optimization.

```sh
node eval/trajectory-curriculum-bank.mjs BANK_OUT PRIOR_CAMPAIGN PRIOR_CAMPAIGN_SHA V12_PLAN V12_PLAN_SHA
node eval/trajectory-tokenize.mjs --input BANK_OUT/candidate-export \
  --tokenizer LOCAL_PINNED_TOKENIZER --out TOKENS_OUT --budget 4000 \
  --min-draws 1 --purpose evaluation-only
```

This is 12 actual scripted oracle runner/checker executions, deduplicated
to four first-read and twelve write targets. The dataset stays
evaluation-only; the general trainer cannot promote it. The token audit
schedule is independent of the special curriculum objective below.

```sh
python eval/trajectory_curriculum.py --factorial-output V10_OUTPUT \
  --factorial-result-sha256 V10_RESULT_SHA --dataset V9_TOKENS \
  --heldout-dataset V10_HELDOUT_TOKENS --split-proof V10_SPLIT_PROOF \
  --base-model LOCAL_PINNED_BASE --curriculum-dataset TOKENS_OUT \
  --curriculum-proof BANK_OUT/proof.json --curriculum-proof-sha256 PROOF_SHA \
  --out WARM_OUTPUT --acknowledge-synthetic-oracle --threads 2 --lr 0.001
```

Warm-start the actual V10 mixed-CDUP adapter, one real AdamW step, unchanged
frozen base and LoRA structure. Each of the 16 unique targets is used once;
read and write groups are separately normalized by supervised token count,
weighted 0.5 each. No equal-compute or four-arm efficacy claim. Verify
the original result, tokenizer, adapter/state hashes, split proof and source
provenance; exact task/state/rendered prefix overlap with the original
V10 source is rejected. Preserve original checkpoint.

Launch the original V10 factorial-bound policy with the new
`--curriculum-output WARM_OUTPUT --curriculum-result-sha256 WARM_RESULT_SHA
--curriculum-dataset TOKENS_OUT --curriculum-proof BANK_OUT/proof.json
--curriculum-proof-sha256 PROOF_SHA --curriculum-arm frozen` (then targeted)
arguments, plus `--arm mixed_cdup --decode-diagnostics --max-new-tokens 96
--threads 2`. Both arms deny old and new training prefixes. The targeted
arm loads the exact new adapter and verifies its full parameter digest.

```sh
node eval/trajectory-curriculum-rollout.mjs --out PRIVATE_ROLLOUT \
  --arm frozen --endpoint http://127.0.0.1:PORT \
  --resultPath WARM_OUTPUT/curriculum-result.json --resultSha WARM_RESULT_SHA \
  --proofPath BANK_OUT/proof.json --proofSha PROOF_SHA \
  --planPath BANK_OUT/plan.json --originalResultPath V10_OUTPUT/experiment-result.json
```

Repeat for targeted. 12 planned slots per arm, six paired registry cases
crossed with two prompts, same initial visible states, same greedy 96
tokens/four turns, 300s request/600s episode. Original V12 strict scoring,
read reach and conditional first/semantic diagnostics. One attempt per
slot, resumable journal; explicit stale lock recovery after workers stop.
No new updates during rollout, no forced read or answer repair. Report
paired gains/losses, null contrasts for infrastructure-contaminated
pairs. This before/after diagnostic does not isolate read vs write
training contribution or demonstrate generalization to other domains.
CI runs local scripted oracle and paired runner controls, not models;
optional tiny torch test checks the balanced gradient.

Local V13 warm-start pilot (new seeds 7141/7241): 12 actual verified
oracle episodes, 4 unique first reads / 12 unique writes, 84/795
supervised tokens in the actual step. One optimizer update, balanced
pre-update NLL 0.110278; parameter state changed and frozen base digest
unchanged. Full paired rollout completed 24/24 actual rows with 0 infra.
Frozen: 0/12 read, 0/12 strict (all first outputs final text). Targeted:
12/12 read, 9 result objects, 0/12 strict. Twelve paired read gains, zero
strict gains/losses. Among read-reached targeted cases, decision 2/12,
version 8/10, change 6/10, evidence 4/12. Both valid-cache cases choose
reuse with correct number but compute receipt; all six stale-cache cases
choose reuse even when compute receipt is selected. Missing-cache and
unpublished outcomes include invalid JSON, no EOS and repeated actions.
Frozen conditional calculation rates are undefined because none reached
a verified read. One update improved first-stage reach here, not end-to-end
success; stage attribution or wider efficacy is not established.

### V14: same-state first-divergence semantic contrast

V13 improved verified read reach but not strict success. V14 creates
six NEW training registry states (net valid, stale version/snapshot/number,
absent, unpublished) and six new heldout registries with the two previously
validated V13 heldout prompts. The evaluation reuses prompt wording
deliberately to examine cache semantics, not fresh-prompt generalization.
Train prompts, task IDs and registry bytes are distinct from V13 train/eval;
old V10 and V13 exact rendered training prefixes are excluded. The bank
uses actual isolated oracle and counterfactual checker runs: six positive
writes; six decision-only rejected writes; five receipt-only rejected
writes (unpublished has no distinct visible receipt role). Each negative
shares the exact same actual request after verified registry read, differs
in precisely one result field, and is rejected by both the semantic
verifier and independent checker. No heldout workspace is created.

```sh
node eval/trajectory-semantic-bank.mjs BANK_OUT V13_BANK_PLAN V13_PLAN_SHA
```

Run the explicit synthetic contrast warm-start:

```sh
python eval/trajectory_semantic.py --factorial-output V10_OUTPUT \
  --factorial-result-sha256 V10_RESULT_SHA --dataset V9_TOKENS \
  --heldout-dataset V10_HELDOUT_TOKENS --split-proof V10_SPLIT_PROOF \
  --base-model LOCAL_PINNED_BASE --curriculum-output V13_WARM_OUTPUT \
  --curriculum-result-sha256 V13_RESULT_SHA --curriculum-dataset V13_TOKENS \
  --curriculum-proof V13_PROOF --curriculum-proof-sha256 V13_PROOF_SHA \
  --expected-v13-state PINNED_V13_FULL_PARAMETER_SHA \
  --semantic-bank BANK_OUT --semantic-proof BANK_OUT/proof.json \
  --semantic-proof-sha256 PROOF_SHA --out SEMANTIC_OUT \
  --acknowledge-synthetic-contrast --threads 2 --lr 0.001
```

One AdamW update from the exact V13 state (including recreation only if the
full parameter hash matches). Four equal objective weights: read per-token
CE (four old V13 **training** read anchors plus two fresh anchors), positive
write per-token CE, six decision and five receipt same-prefix first-token
logistic contrasts. Render both candidates using the pinned template,
require identical request token prefix and first differing target token.
At that position, both candidate tokens are scored under the *same*
preceding token context. Penalize softplus of negative chosen-minus-
rejected logit margin. Negative continuation is not trained as a target;
no additional negative forward is needed. This is a reference-free
first-divergence contrast, **not DPO** or full-string likelihood preference.
It does not directly guarantee subsequent semantic token generation.
Record actual before/after training margin statistics, never call them
heldout task metrics; one joint step does not isolate objective efficacy.

Launch the original V10+V13-bound policy as in V13 with
`--curriculum-arm targeted` and additionally
`--semantic-output SEMANTIC_OUT --semantic-result-sha256 SEMANTIC_RESULT_SHA
--semantic-bank BANK_OUT --semantic-proof BANK_OUT/proof.json
--semantic-proof-sha256 PROOF_SHA --semantic-arm frozen
--expected-v13-state PINNED_V13_FULL_PARAMETER_SHA`. Then repeat with
`--semantic-arm targeted`. Both policies deny all old/new exact training
prompt prefixes. For actual paired rollout:

```sh
node eval/trajectory-semantic-rollout.mjs --out PRIVATE_ROLLOUT \
  --arm frozen --endpoint http://127.0.0.1:PORT \
  --resultPath SEMANTIC_OUT/semantic-result.json --resultSha SEMANTIC_RESULT_SHA \
  --proofPath BANK_OUT/proof.json --proofSha PROOF_SHA \
  --planPath BANK_OUT/plan.json --curriculumResultPath V13_WARM_OUTPUT/curriculum-result.json
```

Then run targeted over the same output path; same 96 token greedy config,
4 steps, 300s request/600s episode, 12 slots per arm (six registries x two
prompts). Each row is sealed with diagnostic joins, exact initial state
compared across arms, strict success unchanged. Infrastructure pairs are
reported and contrasts null if contaminated. No optimizer updates during
evaluation, no repair, no forced read and no training export.
CI covers the actual independent 6/11 positive/negative checker runs,
24 actual scripted evaluator episodes, and offline divergence tests
(optional tiny actual Torch gradient test). Raw trajectories and weights
remain private.

Local V14 pilot (seeds 7146/7246): reconstructed V13 state and adapter
file hashes exactly (new source session manifests, same parameters).
One actual step, 126 read and 362 write supervised tokens; decision
training first-divergence positive margins 2/6 -> 5/6, mean
-0.625 -> 2.145833; receipt 2/5 -> 4/5, mean -0.025 -> 2.475.
Training margins only. Frozen base digest unchanged.

24/24 actual heldout rows and post receipts, 0 infra. Both arms reached
12/12 reads. Strict success V13-frozen 2/12 -> semantic 4/12: four gains
(stale version/snapshot under both prompts), two losses (valid cache
under both prompts), six both fail. Decision and receipt matching each
2/12 -> 6/12; numeric 6/10 unchanged, version 8/10 unchanged. Stale
number now chooses recompute and compute evidence but still copies the
wrong number. Valid cache flips to unnecessary recompute, showing an
over-recompute failure mode rather than robust validity reasoning.
Absent cache/unpublished remain incorrect. This is a descriptive
six-registry matched pilot; preserve positive valid-cache and defer
controls in a class-balanced next intervention, no claim of statistical
significance or production improvement.

### V15: macro-class balancing, numeric contrast and explicit positive-control gate

V14 moved from reuse bias to over-recompute. V15 freezes two NEW matched
gross/net training groups (valid, stale version, stale snapshot, stale
number, no cache) plus two unpublished cases. Twelve positive and 24
negative checker executions: 12 decision, 10 receipt, two stale-number
contrasts. Negative numeric field uses the actually observed incorrect
cache value while preserving all other fields. Each negative is an actual
independent checker rejection with the exact same observed request state
and one altered field. No V14 heldout answer is used. Six new heldout
registries are crossed with the prior evaluation prompts for comparability,
not fresh-prompt generalization. Train task IDs/registry/prompt bytes are
distinct; exact rendered training prefixes from V10/V13/V14 are excluded.

```sh
node eval/trajectory-balanced-bank.mjs BANK_OUT V14_BANK_PLAN V14_PLAN_SHA
```

Train from the exact V14 full parameter state, not merely a similarly
named adapter. Use the same V10/V13/V14 input arguments as in the semantic
trainer, adding:

```sh
python eval/trajectory_balanced.py \
  --factorial-output V10_OUTPUT --factorial-result-sha256 V10_RESULT_SHA \
  --dataset V9_TOKENS --heldout-dataset V10_HELDOUT_TOKENS --split-proof V10_SPLIT_PROOF \
  --base-model LOCAL_PINNED_BASE --curriculum-output V13_WARM_OUTPUT \
  --curriculum-result-sha256 V13_RESULT_SHA --curriculum-dataset V13_TOKENS \
  --curriculum-proof V13_PROOF --curriculum-proof-sha256 V13_PROOF_SHA \
  --expected-v13-state V13_FULL_STATE_SHA --semantic-output V14_WARM_OUTPUT \
  --semantic-result-sha256 V14_RESULT_SHA --semantic-bank V14_BANK \
  --semantic-proof V14_PROOF --semantic-proof-sha256 V14_PROOF_SHA \
  --expected-v14-state V14_FULL_STATE_SHA --balanced-bank BANK_OUT \
  --balanced-proof BANK_OUT/proof.json --balanced-proof-sha256 PROOF_SHA \
  --out BALANCED_OUT --acknowledge-synthetic-balanced --threads 2 --lr 0.0005
```

One real AdamW step, 5 equal-weight objectives: read per-token CE
(six prior **training** read anchors plus four fresh anchors), macro-class
positive write CE (each of reuse/recompute/defer separately normalized by
supervised tokens; then equal weights), macro-class decision first-token
logistic contrast (each class separately normalized by pair count),
macro-role receipt contrast (reuse/cache vs recompute/compute equally
weighted), numeric contrast from two observed stale-number counterfactuals.
Actual positive decision classes 2/8/2; their write and decision objective
weights are exactly equal, not proportional to sample count. This is
reference-free first-divergence contrast, not DPO; shared prompt and
preceding tokens required. The initial/final/frozen parameter and adapter
hashes are checked, no heldout training. Margins measured on training
pairs are not heldout metrics.

Launch original V10 + targeted V13 + targeted V14 policy with
`--semantic-arm targeted` and additionally
`--balanced-output BALANCED_OUT --balanced-result-sha256 BALANCED_RESULT_SHA
--balanced-bank BANK_OUT --balanced-proof BANK_OUT/proof.json
--balanced-proof-sha256 PROOF_SHA --balanced-arm frozen
--expected-v14-state V14_FULL_STATE_SHA`; repeat with targeted.
Both arms deny exact prior and fresh training prefixes.

```sh
node eval/trajectory-balanced-rollout.mjs --out PRIVATE_ROLLOUT \
  --arm frozen --endpoint http://127.0.0.1:PORT \
  --resultPath BALANCED_OUT/balanced-result.json --resultSha BALANCED_RESULT_SHA \
  --proofPath BANK_OUT/proof.json --proofSha PROOF_SHA \
  --planPath BANK_OUT/plan.json --semanticResultPath V14_WARM_OUTPUT/semantic-result.json
```

Then run targeted using the same output; 12 slots/arm, greedy 96 tokens,
4 steps, 300s request/600s episode; sealed paired rows, same initial state
and unchanged strict score. Predeclared local control gate requires all
verified reads, 2/2 valid-cache strict, 4/4 stale-version/snapshot strict,
at least 1/2 stale-number and no-cache strict each, 2/2 defer strict, no
paired strict loss and positive net strict gain. Explicitly report each
failed condition; it is not a production promotion gate or an inferential
statistical result. CI tests actual synthetic 12/24 checker runs, 24
scripted evaluator rows, gate failure control and offline Python class
denominators (optional actual tiny torch gradient equivalence).

Local V15 pilot (seeds 7151/7251): parent V14 and frozen base hashes
verified unchanged before update. One actual AdamW step (lr .0005),
10 read and 12 write unique forwards, 210/783 supervised tokens.
Write class token totals reuse 135 / recompute 556 / defer 92; each class
has equal objective weight, not proportional to token count. Twenty-four
actual first-divergence pairs. Train reuse decision mean margin
-3.4375 -> -1.625 (0/2 positive both); reuse receipt positive 0/2 -> 2/2;
numeric mean -5.71875 -> -3.8125 (0/2 positive both). Training margins
are not rollout metrics.

24/24 actual heldout rows and post receipts, 0 infrastructure failures.
Both arms verified reads 12/12. Strict success V14-frozen 2/12 -> V15
targeted 0/12: 0 gains, two losses (stale snapshot under both prompts),
ten both fail. Decision 6/12 unchanged, evidence 7/12 unchanged,
numeric 6/10 unchanged, version 4/10 -> 0/10. The two lost cases retain
correct recompute, number and compute receipt but fail version and/or
termination. The targeted valid cache still unnecessarily recomputes;
numeric stale still copies the wrong value. Local gate fails all
conditions except read reach. Do not treat this checkpoint as a success
or promote it. Next diagnose version copying and numeric reasoning
independently, preserve valid-cache positive controls, and compare
new interventions against an unchanged frozen baseline.

### V16: conditional field probes and runtime arithmetic assistance

V15's positive-control gate rejected checkpoint promotion. V16 freezes the
exact V14 targeted policy and separates teacher-forced diagnostic capability
from end-to-end execution. **No optimizer, training export, replacement of the
model's tool action, or rewriting of result.json.** The strict fixture checker
and execution receipt scoring remain unchanged.

```sh
# Freeze an evaluation-only cohort: six new registry states, two new prompts.
node eval/trajectory-field-probe.mjs prepare NEW_PROBE_DIR V15_PLAN_JSON V15_PLAN_SHA256

# Start trajectory_policy.py with the same complete pinned V14 semantic
# --semantic-arm targeted options as V14, --decode-diagnostics, --field-probes,
# --max-new-tokens 96, and --threads 2. No --balanced-output.
# The identity endpoint must report the pinned V14 result, adapter and state.

node eval/trajectory-field-probe.mjs evaluate NEW_OUT \
  NEW_PROBE_DIR/plan.json PLAN_SHA256 NEW_PROBE_DIR/probes.json PROBES_SHA256 \
  V14_SEMANTIC_RESULT_JSON V14_RESULT_SHA256 LOCAL_POLICY_ENDPOINT
```

- The plan is heldout-only, with seed 7261 and 12 slots: the same five net
  cache regimes (valid, stale version, stale snapshot, stale number, absent)
  plus unpublished, each crossed with two new prompt templates. The repeated
  registry snapshots are deliberately paired, not independent observations.
- **Conditional probe:** twelve oracle runner successes furnish real verified
  read/write/ack states; 42 one-field candidates fail the independent direct
  fixture checker (12 decision, 10 version, 10 numeric, 10 receipt). Numeric
  alternatives are the observed stale cache number where wrong, otherwise
  the gross change calculable from observed paid values. Version competitors
  are the visible stale version where present, otherwise the literal
  `latest`. The correct write is teacher-forced; each axis reports the logit
  difference at the first diverging target token under the same prefix.
  Positive margin means the **chosen token** beats that one alternate, not
  correct full-field copying, free rollout success, or calibrated probability.
  The optional probe endpoint is eval-only for the pinned semantic policy.
  It also compares the first differing token of `done` vs repeated correct
  write at the real acknowledged-write prefix, and measures conditional EOS
  log-probability at the end of the exact correct write and exact `done`.
  A different valid final text could be preferred; the two-candidate
  termination margin is not an exhaustive stop-decision metric.
- **Matched rollout:** interleave baseline and assisted arm for every case,
  using one frozen policy, same raw initial state, greedy 96-token limit, four
  steps, same independent checker, and one attempt. The opt-in observation
  view derives previous/current revenue, rounded change, and four cache
  validation indicators (plus cache presence) solely from a byte-pinned
  `read_file("registry.json")` response linked to an actual tool call. It
  appends those facts as `fixtureComputed` within the policy-facing tool
  observation. No assistance is added before read or for unpublished
  snapshots; no selected decision, version, receipt or final result object is
  supplied. The raw runner capture remains unchanged; each diagnostic seals
  the raw and transformed request hashes, and replay recomputes the exact
  observation view from the captured request and independently pinned registry.
  This intervention changes the **model's input (including token length)**,
  not its parameters. A gain is an assistance effect for this protocol, not
  evidence that SFT improved or that arithmetic alone caused the gain.
- **Tests:** new offline Node test exercises 12 actual oracle runner checks,
  42 direct negative checker checks and 24 scripted matched evaluator rows,
  including forged/unlinked/mismatched observation rejection, exact initial
  state, view receipt seal, identity and resume controls. Python tests verify
  first-divergence alignment and write validation; optional Torch test verifies
  causal logit indexing and EOS. CI does not run a real model.

Actual conditional probe on Qwen2.5-0.5B-Instruct BF16 (frozen V14 parameter
SHA256 `7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`,
adapter `8f7b16075fd394d7c1d4b03d0428c95f7f70a358ba47b0b27af1285283f3586c`,
base frozen SHA256
`5b4c022e89b575d9300f3eafc504753c5b54bd790ae1410bb1d76cf0e5c9bf1b`):
decision 9/12 chosen-token margin > 0 (+1.0313 mean; valid reuse 0/2,
pending 1/2), version 8/10 (+3.8625; visible stale-version competitor 0/2),
numeric 8/10 (+2.8000; stale-number competitor 0/2, -6.0000 mean),
receipt 4/10 (+0.8125; stale-version/snapshot/number each 0/2),
`done` vs repeated write 0/12 (-11.2604 mean). Correct-write conditional
EOS mean log-probability -0.0002; exact-done EOS mean -1.8166. Those are
conditional logits, **not free samples**. The strong correct-write EOS
does not imply choosing to stop after the write acknowledgment.

**Actual paired rollout (same fixed V14 policy, seed 7261):** 24/24
completed, zero infrastructure failures and zero optimizer steps.
Verified read 12/12 -> 12/12; strict success 0/12 -> 2/12
(2 gains, 0 losses, 10 both fail, +16.67 percentage points).
Both gains are the absent-cache state crossed with its two prompt variants,
not two independent registries.

| Field or result | Baseline | Arithmetic/cache-check view |
|---|---:|---:|
| Result JSON object | 8/12 | 10/12 |
| Decision | 6/12 | 8/12 |
| Version (published slots) | 6/10 | 8/10 |
| ChangePct (published slots) | 6/10 | 10/10 |
| EvidenceId | 2/12 | 4/12 |
| Strict | 0/12 | 2/12 |

The stale-number primary numeric error is corrected in both prompt variants,
but stale-cache receipt binding still fails in both. Valid cache still
incorrectly recomputes, stale version still copies the obsolete version,
and pending cases still fail without observation augmentation; no robust
positive-control pass. The oracle-prefix two-candidate termination signal
also **does not** predict all actual endings: eight baseline and ten assisted
slots terminate in final text, despite the negative `done` margin.
The pending B case repeats reads in both arms.

This is a small runtime intervention pilot, not a statistical claim, not
an improvement in model weights, and not a production promotion. The next
experiment should separate receipt/version/decision evidence binding and
bounded verifier feedback from arithmetic assistance, without silently
repairing outputs or bypassing the strict checker.

Pinned main base `938a31fe5504c33a0465b0ede51ab5006935ae08`.
Local evaluation artifact digests (raw arrays/weights are not published):
plan `82f0ace191095e2da57e15aaf98e47b33f4fafd05c0abcccb55a0a8274adf5cd`,
probe input `4027c46a340fb56d1965b0ffca76172c4beb6ce4c4fb09773fcc9ac903a598c6`,
probe output `68f18112b6a00e9e52258c488da4a4e66bbce2069c9c3159e4bb769fae8111ab`,
run file `5b754413f36a32d4217ad7e801c3417722eac13a029a23b53e44756b59529f84`,
summary `2a93d175c78da48ed4daae8e47f98284aea6f8f1cc191698596a79c5a0b488d9`.

### V17: one bounded verifier feedback event (runtime, not SFT)

V16's arithmetic/cache-check view improved observed numeric correctness but
did not solve evidence binding. V17 uses the same frozen V14 targeted model,
the same arithmetic view in both arms, and one optional field-error event.
The independent fixture checker, execution-receipt verifier, raw trace and
strict score are unchanged. This is an evaluation-only protocol.

```sh
node eval/trajectory-feedback-rollout.mjs prepare NEW_PLAN_JSON V16_PLAN_JSON V16_PLAN_SHA256
# Start the V14 targeted semantic policy with --decode-diagnostics,
# --max-new-tokens 96, --threads 2 and the same complete pinned inputs.
# No --field-probes or training update is required.
node eval/trajectory-feedback-rollout.mjs evaluate NEW_OUT \
  NEW_PLAN_JSON NEW_PLAN_SHA256 V14_SEMANTIC_RESULT_JSON V14_RESULT_SHA256 LOCAL_POLICY_ENDPOINT
```

- Seed 7271, six fresh net registry cases (five cache regimes with a
  negative current change; one unpublished) crossed with two new
  retry-aware prompt templates. Each prompt, initial state, decode budget
  (96 greedy tokens), max steps (five), timeout, checkpoint and arithmetic
  view are identical in both arms. No comparison of absolute rates across
  V16 and V17 seeds. The twelve slots are paired, not independent.
- **Arithmetic control:** existing arithmetic/cache-check view, no feedback
  message. **Feedback treatment:** same view, plus at most a single
  deterministic event appended to the first real, linked
  `Wrote result.json` acknowledgment when the first candidate is invalid.
  The event contains only a closed set of field names (or format/extra
  fields), plus a generic request to revise using the already read
  registry. Never give the correct value, selected decision, current or
  stale version string, receipt identifier, or hidden state. The verifier
  checks candidate fields only against the most recent exact byte-pinned
  read; missing/unlinked/duplicate/invalid observations fail closed.
- A correct first acknowledged write receives no feedback. No second
  event is generated even if the first correction fails. The existing
  event persists in the model-facing history as ordinary tool context.
  The raw ack, the actual model actions, filesystem, and final checker
  are not modified. The model must explicitly write its correction and
  acknowledge it; no output repair, auto-finalization, or extra execution
  privilege. Both arms have the same five-step limit.
- Each observation view is sealed by raw and model-facing state hashes
  and the optional feedback event identity. Replay reconstructs it from
  the captured original request. The cohort requires matched initial
  states; the pre-intervention request+action chain is audited, with
  identical first candidates required for feedback-eligible matched pairs.
  Distinguish exposure to feedback, corrected strict outcomes, control
  successes within the eligible subset, and all-slot strict results.
- Predeclared descriptive controls: all verified reads; valid cache
  2/2; stale version/snapshot 4/4; stale numeric >=1; absent >=1;
  unpublished defer 2/2; identical pre-feedback behavior; no strict
  paired loss; positive strict gain. This small synthetic gate does not
  grant production promotion.
- The control receives no neutral retry text; this isolates the bundled
  field-feedback intervention (including added tokens and retry instruction)
  versus arithmetic alone, not the effect of field names independently
  of generic retry. Cases that never produce an acknowledged write cannot
  receive feedback. Report conditional correction separately from overall
  success. No training export is made.

Offline Node regression runs 24 actual scripted paired runner episodes
(10 scripted corrections), covering immutable source observation, one
event, no incorrect-value disclosure, linked receipt checks, invalidated
new read, correct-first-write no event, paired pre-intervention equivalence,
resume, identity and sealed tamper detection. Prior V16 and V12 regressions
must remain green. No model is used by these CI tests.

**Actual V17 paired result:** Qwen2.5-0.5B-Instruct BF16, exact V14
targeted state `7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`,
adapter `8f7b16075fd394d7c1d4b03d0428c95f7f70a358ba47b0b27af1285283f3586c`.
24/24 completed, zero infrastructure failures, zero optimizer updates.
All twelve paired pre-feedback chains matched. Both arms strict 6/12,
six both pass, six both fail, zero gains/losses. Four eligible pairs
received actual field feedback; **0/4 corrected strict**, arithmetic
control also 0/4. Each of the four feedback episodes attempted four
writes (first + three retries); actual captured write arguments were
identical within each episode, and all 16 writes failed semantic
verification. Both unpublished prompt variants repeated registry reads
to the step limit in both arms, so no acknowledged write and no feedback.

| Metric | Arithmetic | Feedback |
|---|---:|---:|
| Verified read | 12/12 | 12/12 |
| Strict success | 6/12 | 6/12 |
| Result object | 10/12 | 10/12 |
| Decision | 8/12 | 8/12 |
| Version | 9/10 | 9/10 |
| Numeric | 10/10 | 10/10 |
| Evidence | 7/12 | 7/12 |
| Total model decisions | 40 | 48 |
| Tool calls | 30 | 42 |
| Write calls | 10 | 22 |
| Generated tokens | 1,529 | 2,050 |
| Model-facing prompt tokens (summed) | 33,038 | 42,453 |

The feedback is a measurable negative result: +34.1% generated tokens,
+28.5% summed model-facing prompt tokens, +40% tool calls, zero strict
gain. The four eligible cases are two valid-cache prompt variants
(wrong decision and receipt), one stale-version prompt (wrong version),
one stale-number prompt (wrong receipt). All final field counts
unchanged. A single feedback event is not a hard limit on model retries;
the five-step cap terminated these repeated writes. The local gate fails
(valid reuse, stale version/snapshot combined, defer, strict gain).
Do not promote. This seed/prompt cohort is different from V16;
6/12 vs V16's 2/12 is not a causal comparison.

Next investigate explicitly typed decisions and observed evidence
handles, with a separate semantic-choice score and exact checked result
materialization. Do not silently make a wrong receipt choice correct;
reject invalid choices, bound repeated identical actions, and test valid
reuse and unpublished deferral as positive controls.

Pinned main base `828c857b162571ffeafc73543b50a38aa099a236`.
Local raw artifact digests (not published): plan
`a20c79cbaf384bfd7151e00ab9f495daabd3c327781007dd39378f0d523db448`,
run file `0711c7660f61e257dbe9809af9b85f9de474b3b3dbfcbcd48696595b8439bb69`,
summary `69b0162e23ba68abd33a273330c499acff6882e8f8ff6e186665aab6da9ad227`.

### V18: evidence choice versus deterministic projection (local canary)

V17's field-name feedback did not correct any of the four eligible real-model
episodes; it increased repeated writes and generation cost. V18 instead tests
whether a compact typed choice improves **semantic binding**, separately from
deterministic copying/arithmetic. This is an evaluation-only protocol, not a
new training checkpoint, deployed tool, or automatic fallback.

The matched seed 7281 plan (prepared from the pinned V17 plan) uses five
published net registry regimes (valid, stale version, stale snapshot, stale
number, and absent cache) crossed with two menu mappings, and two identical
unpublished observations. Both arms see the same byte-pinned registry,
including **all visible** evidence candidates (a stale cache remains visible),
plus the same V16 arithmetic view. A and B remap aliases and reverse order
together; the valid/version-only-stale pair has identical amount, snapshot,
receipt candidates and menu in each mapping. This tests combined label/order
sensitivity, not their individual causal contributions. The two pending rows
are duplicate visible states, not independent samples or actual future
publication runs. Published positives prevent always-defer from succeeding.

* Literal: write the original result JSON with decision, version, value, and
  receipt. Original independent checker and strict trace score are unchanged.
* Typed: write only decision and explicit menu handle. Use the first actual
  acknowledged write joined to the latest byte-pinned read, **before**
  projection, for decision/handle selection metrics. Unknown or incompatible
  handles, stale cache selections, malformed shapes, and untrusted reads fail
  closed. The resolver does not repair selection; e.g. recompute with a valid
  cache projects recompute and the independent checker rejects that result.
  Render the chosen valid operation in a separate temporary trusted directory
  and run the same fixture checker on that projected result. The raw agent
  result file and checker are not changed. Typed delivery additionally requires
  the verified read, a single acknowledged write, correct selection, passing
  projected artifact, and clean final termination; do not equate this new
  protocol's delivery with the literal raw strict metric without qualification.
* Model-free comparator: a deterministic predicate-based resolver using only
  the same observed facts (no model) followed by the same checker. It shares
  the fixture specification and is a harness ceiling, not independent proof
  of that specification or evidence of model capability.

Metrics separately report first selection of decision and evidence,
projection/rejection, original strict checker, projected checker, delivery,
terminal behavior, cost, and the valid/version-stale flip in both mappings.
No hidden truth, repair, retry feedback, learned checkpoint change, or
post-hoc correction of a raw result is applied. All rows use one attempt, four
runner decisions, greedy 96 generated-token budget, and the same frozen V14
semantic checkpoint. Raw captures and model-input identities are sealed by
the existing runner; the content-free summary binds the first selection to
the actual action/read and row commit hashes. A wrong visible choice can be
well-formed and even yield the correct numeric value. It is not a successful
selection.

```sh
node eval/trajectory-choice-rollout.mjs prepare NEW_PLAN V17_PLAN V17_PLAN_SHA256
node eval/trajectory-choice-rollout.mjs evaluate NEW_OUT NEW_PLAN NEW_PLAN_SHA256 V14_RESULT V14_RESULT_SHA256 LOOPBACK_POLICY
node test/trajectory-choice.mjs
```

Use the V17 pinned V14 policy launch and verify its identity before evaluation.
The paired run stores raw trajectories locally only. A completed run can be
re-read with the same identity and source hashes; mismatches fail closed.
The scripted CI run uses fixture-owned responses and verifies the actual
runner, selection binding, stale/unknown/alias-swapped handles, projection
against the independent checker, pending duplicates, repeated-write rejection,
resume and tamper detection. It does not run Qwen or update weights. Neither
the raw typed JSON nor a projected artifact may be represented as a
model-authored literal answer.

**Actual frozen-model result, seed 7281.** Parent
`3923dab9f6fb37751c72e2161b3ed913c193115f`; V14 BF16 targeted state
`7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`.
All 24 planned episodes completed without infrastructure failure. Zero
optimizer updates. Verified reads were 12/12 in each arm; first acknowledged
writes 10/12 each. Decision matched 8/12 and evidence matched 7/12 in each
arm. Joint selection was **6/12 → 6/12** (four paired passes, four paired
failures, two gains, two losses). Both arms chose recompute in all ten
published slots, including both valid-cache controls. Neither valid/version
flip passed; both pending pairs failed. Typed A/B stale-version selection
differed, illustrating sensitivity to the combined alias/order swap.

Typed projection materialized 7/12, and 6/12 passed the independent checker
(one well-formed recompute on valid cache failed). Three decision/handle
mismatches were rejected. The typed protocol delivered 3/12 versus literal
strict 6/12, no paired gains and three losses; typed raw checker strict was
0/12 by design. Five typed episodes wrote three times each and reached the
four-step limit (one had three identical argument sets, four had two distinct
argument sets). Three of six correctly selected typed choices did not finish.
Pending duplicate initial state and action chains matched within each arm.
No response normalization or repeated-action repair was used.

Tool calls 22 → 32 (+45.5%), writes 10 → 20, generated tokens
1,046 → 1,205 (+15.2%), model-facing prompt tokens 28,586 → 33,161 (+16.0%).
The predicate resolver and independent fixture checker achieved 12/12 as
a rule-based comparator, not model credit. The compact typed interface alone
did not improve choice accuracy or completed delivery in this cohort. Do not
promote as model capability or generalize from six registry clusters. This
is a new prompt/seed/protocol and must not be compared with V17 absolute
rates as a training effect.

Local plan SHA256
`180996a3ab7fd18fef5cc3b53c2c92ce06af2feec4996ad7e0d16a1092113f18`;
run SHA256 `707d95840cd803b03cba116492b6ac991fa655e927fc391aa2c5e48e5a95a19a`;
summary SHA256 `a44b9a332d2c4f5e678cdf163dda5345d5600d39b01f981f1ca5062dc045cf6d`.

### V19: pre-execution gate versus authorized deterministic delegation

V18 split model choice from projection and found no semantic-selection gain;
the fixture-owned predicate resolver itself passed all 12 slots in the
six-registry cohort. V19 moves the deterministic rule to the actual
OpenAI-compatible eval runner's write boundary. This is an **opt-in synthetic
evaluation harness**, not a deployed production policy, an OS sandbox, or a
new model checkpoint.

The immutable seed 7291 plan compares eight slots across three arms, with
the same initial system, model, prompt, tools and source bytes: net valid,
version-only stale, snapshot-only stale, number-only stale, absent cache,
gross valid, and two byte-identical pending observations. Pending has no
published fields or future data. The initial observation and initial action
hashes are checked across all three arms. The two pending slots are duplicate
observations, not independent samples or actual future publication runs.

- **Baseline:** original runner, unrestricted fixture file writes, unchanged
  independent result checker and original strict trace/termination score.
- **Guard:** only a single exact linked registry read, then at most two
  attempted literal writes. Before an actual result write, recompute the
  deterministic policy from the observed registry, recheck pinned source
  bytes, reject unknown operations, mixed calls, incorrect decision, number,
  version or evidence, and duplicate semantic write intents. Reject before
  file mutation; never repair an input. A distinct correct second attempt is
  admissible. A successful model-authored write is exclusive (no overwrite)
  and ends at the trusted commit boundary, not a fake model final.
- **Delegate:** the explicit trusted fixture configuration authorizes the
  same resolver to commit after the real linked read, without obtaining a
  model-authored result write. The artifact and termination are attributed
  to the harness. This is not better model choice, and cannot earn a model
  write or original strict trace pass. Unpublished observations require
  explicit defer based on the actual observed publication flag, not the
  future definition. No hidden oracle outputs enter the model-facing prompt.

The guard journal is outside the task workspace, bound to the exact config,
session, raw action hashes, actual read result, actual result bytes, commit
actor (model/harness) and terminal reason. The durable row seals the journal
together with captured decisions, executions, and source/result files. A
rejected tool request can have a real runner refusal receipt in the trace;
that receipt is not evidence of a filesystem mutation. New explicit
`harness-committed`/`harness-blocked` capture end reasons are legal only
for execution captures; normal flag-off traces and existing strict model
scoring are unchanged. The unchanged independent checker runs after the
actual runner; evaluator verifies the journal, captured read, result bytes
and actor again. An uncommitted guarded row must have no result artifact.

The mode must be provisioned by the test runner with pinned fixture task ID,
prompt hash and registry hash, fresh workspace, no memory or shell, an
OpenAI-compatible execution capture, and no existing result. No model can
set it via a tool. This is intentionally restricted to disposable synthetic
fixtures (no claim of protection against external concurrent writers, OS
attacks, or arbitrary file system isolation). Invalid/mutated registry,
unknown path, premature write, ambiguous/batched request, repeated read,
duplicate intent and pre-existing result are rejected; no fallback repairs
them. The deterministic policy shares the fixture specification, so the
independent post-checker is a separate implementation but not proof of the
specification itself.

Metrics distinguish first authored candidate correctness and raw strict
success from actual artifact/independent checker and trusted delivery,
including actor, rejected artifacts, refusals, attempted/executed writes
and cost. The trusted commit boundary is deliberately a different
termination protocol from baseline strict, so report both success measures
and do not market a system gain as model training or generalization.

```sh
node eval/trajectory-gate-rollout.mjs prepare NEW_PLAN V18_PLAN V18_PLAN_SHA256
node eval/trajectory-gate-rollout.mjs evaluate NEW_OUT NEW_PLAN NEW_PLAN_SHA256 V14_RESULT V14_RESULT_SHA256 LOOPBACK_POLICY
node test/trajectory-execution-gate.mjs
```

Use the pinned local V14 policy identity from V18 (greedy 96, four-step
runner cap, CPU two threads, no optimizer), not a newly trained model.
CI uses 24 actual scripted runner rows across the same three modes plus
direct fail-closed controls (wrong cache reuse, corrected distinct retry,
duplicate, second wrong write, changed registry, wrong receipt, multiple
calls, unrelated mutation, result exists, unauthorized shell/prompt);
verify the original independent checker and no model credit for the
delegate. Recovery reads only sealed completed rows; tampering with the
journal fails closed. Raw captures remain local.

**Actual frozen-model result, seed 7291.** Parent
`c4fd416eaea2e4907026cf557ec3a50021d69a61`; V14 BF16 targeted state
`7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`.
All 24 actual episodes completed without infrastructure failure. Zero
optimizer updates. All eight initial raw states/actions matched across
the three arms, and all eight baseline/guard first write candidates and
raw pre-candidate chains matched. Each mode observed a real pinned
registry in 8/8 slots.

| Metric | Baseline | Guard | Delegate |
| --- | ---: | ---: | ---: |
| First authored full result correct | 1/8 | 1/8 | N/A (0 candidates) |
| Artifact checker passes | 1/8 | 3/8 | 8/8 |
| Incorrect result artifact written | 7 | 0 | 0 |
| Model writes executed | 8 | 3 | 0 |
| Harness commits | 0 | 0 | 8 |
| Model tool calls | 16 | 21 | 8 |
| Generated tokens | 988 | 973 | 168 |
| Model-facing prompt tokens | 18,887 | 17,960 | 4,832 |

Guard rejected seven incorrect first candidates before mutation, then three
duplicate retry intents (10 refusals total). Two pending duplicate slots
corrected their rejected first result on the second distinct attempt. One
stale-snapshot slot passed first time; five rejected tasks never committed
a file. The two pending raw state/action chains were identical within
each mode, so the two recoveries are not independent evidence. Guard
performed 13 attempted writes, executed only three valid writes and had
zero wrong result artifacts. It gained two, lost none versus baseline on
this synthetic artifact-delivery criterion. Delegate gained seven, lost
none; it committed all eight fixture results from the actual pinned reads
without any model write or model-authored semantic answer. It uses one
model decision per task (the read), with eight separately authorized
harness writes; its eight tool calls refer to model calls, not total
filesystem operations. Generated tokens decreased 83.0%, prompt tokens
74.4% versus the baseline, specifically because the deterministic operation
and termination are moved outside the model.

Guard and delegate raw model strict success remains 0/8, intentionally:
they end at a trusted commit boundary, not a model final following an
acknowledged write. Baseline raw strict was 1/8. The artifact delivery gain
is a system-level result for this fixed synthetic specification, **not a
model capability gain**, no proof of production-wide improvement or
user-facing natural-language completion. No absolute-rate comparison
across V18/V19 seeds and prompts is valid.

Local plan SHA256
`7c4b142fb87f325d0c61a1cb9e6eca764470b4da8c43062cb1b0040dd6af72e5`;
run SHA256 `99348f14c506e86e35d2a861f9c47b7db5f88990f7dbc9e35c46764fb07e4a18`;
summary SHA256 `ef9c85c04849837a10951a09217ab0d8d56fb2ecdec2f66cde949b2423389312`;
paired raw hash audit SHA256
`0d0e1119ba84629b0a7294dc5ad76537f22fa5edac951e291b78499c430e33f0`.

### V20: transactional publication epoch (actual cross-process race)

V19's deterministic delegation covered an immutable synthetic registry.
The pre-write hash check is not a transactional CAS against a concurrent
publisher. V20 is a separate **local authority-store protocol experiment**:
no model run, no SFT, no token-cost comparison; correctness here depends on
transactional semantics, not repeated generation. It does not yet route the
production Agent's read/write or external publish backend through this store.

The optional eval module uses built-in `node:sqlite` (Node 22.13+ or
24; tested on Node 24.24.0, SQLite 3.54.1). Each disposable database has
immutable revision records, a monotonically increasing authority epoch,
session/purpose-scoped read receipts and immutable result commits. A
publisher advances the epoch and clears the active result pointer in the
**same transaction**. The commit uses `BEGIN IMMEDIATE`, validates the
receipt against the current epoch/hash, independently computes deterministic
fixture policy from the bound snapshot, checks the supplied result, then
updates the current pointer by CAS inside the same transaction. No separate
check-then-external-write window. The current getter is a point-in-time
observation, not a reusable permission to publish elsewhere. An archived
result is explicitly scoped to its historic epoch. Archive receipts never
authorize current publication; a same-session replay after publication
fails stale-epoch even when an ABA change restores the old source bytes.

A local immutable read receipt is issued by the authority, and checked via
its stored ID, session, purpose, epoch and source hash; it is not an
unforgeable signature for untrusted clients or a cross-service auth system.
An exact same-session request/receipt/result replay while still current is
idempotent; a different receipt or payload cannot reuse the request ID.
Two different valid writers against the same epoch can commit at most one
current result. The experimental SQLite file is local, accessed by
cooperating processes only; no claim of distributed transactional guarantees,
external non-cooperating filesystem writer protection, production access
control, crash-recovery stress, or atomic remote publish effects.

The 12 frozen schedules are run in three modes (36 actual two-process
episodes with independent SQLite connections and deterministic IPC
happens-before barriers):

1. **Split-check** is a deliberately unsafe *fixture-only comparator*.
   It validates a read/result, then commits in a separate transaction
   without comparing the active epoch. The raw DB pointer may be wrong;
   the safe getter still refuses an epoch-mismatched pointer. Do not expose
   this comparator as a production API.
2. **CAS** checks and commits atomically, fails closed on stale epoch.
3. **CAS+retry** on stale-epoch alone re-reads once, computes from the newly
   observed snapshot, and attempts a distinct bound commit; if authority
   advances a second time it stops with no current result. No hidden future
   values used before publication, no retry for wrong result, cross-session
   identity or archive-purpose rejection.

Cases: valid gross reuse, stable net recompute, gross-to-net sign change,
same amount but changed version/evidence, ABA byte restoration (new epoch),
unpublished-to-published, stable pending, retry exhausted under a second
publication, publication after successful commit, wrong result,
cross-session receipt and archive-only receipt. Publication after commit
clears the current pointer and preserves historical result; count this as
an expected **no-current** outcome rather than a delivery failure.
Additional actual concurrent (not barrier-serialized) process controls
race two distinct writers, exact idempotent duplicate commit, and a
publisher versus writer. Both commit-before-publish and publish-before-
commit are acceptable linearizations; no stale current permission in
either order. Independent checker compares raw current pointer and result
to the active authority and original revenue fixture rule. The unsafe
arm may assign an incorrect raw pointer without the safe getter serving
it. Report that separately from a user-visible publication.

```sh
node eval/trajectory-publication-race.mjs prepare NEW_PLAN
node eval/trajectory-publication-race.mjs evaluate NEW_RESULT NEW_PLAN NEW_PLAN_SHA256
node test/trajectory-publication-cas.mjs
```

**Actual run (36/36 local two-process schedules).** The unsafe comparator
assigned five stale raw pointers, with four still stale at end (the fifth
was cleared by another publication). No stale pointer passed the safe
current getter. CAS and CAS+retry assigned zero stale pointers. CAS
rejected five raced first commits; retry refreshed all five, recovered
four and stopped on the second change in the fifth. Correct current
artifacts at end: 3/12, 3/12, 7/12. End-state expectation matched 8/12,
8/12, **12/12** (seven correct current and five correctly absent for the
retry mode). This end-state metric alone does not capture transient stale
pointer assignment: the unsafe exhausted-retry schedule initially creates
one and later clears it. CAS+retry meets both the expected end states and
zero stale pointer criterion in this cohort. Two competing writers
produced exactly one commit; duplicate same-request concurrent writers
returned one commit and one idempotent replay; after publication the old
request was rejected and old commit remained archive-only. Concurrent
publisher/writer observed commit-before-publish; the new epoch had no
stale current pointer. Barrier-controlled scenarios separately guarantee
publisher-before-commit.

Plan SHA256
`3e7b24afb72a9d50c63319a4a48d66f2fcbe0546504e2e935a33ee8ba54ceb6f`;
actual result SHA256 `c4aed62d7024321ce10b4c678a44832ddf44daaed18c1dde2e6af6145177e6ac`.
These are correctness outcomes under a fixture-defined local authoritative
store, not a statistical estimate of production race rate or a latency
benchmark.

### V21: transactional gate enqueue, durable outbox, fenced receiver

V20 validated local epoch CAS; committing the authority result is not the
same as delivering it. V21 extends the *opt-in synthetic eval* path with
an explicit `outbox-delegate` mode and a local durable receiver. It is
not a production network integration.

The existing V19 gate still requires a real byte-pinned `read_file` action,
no shell/memory, scoped task/prompt and a fresh workspace. The trusted runner
initializes the V20 authority database **outside** that workspace from the
initial fixture. After the actual read, the gate obtains an authoritative
session-bound read receipt and verifies that its canonical source matches
the actual tool result. V20's transactional commit validates the epoch and
result. An optional SQLite trigger enqueues the immutable commit/result
in the **same transaction** as its authority pointer update. It aborts
the whole transaction on enqueue failure. The gate captures
`harness-enqueued`, actual read/action hashes, authority read/commit IDs,
epoch, source and payload hashes in the sealed journal. It does not write
`result.json`, create a model write/answer, or claim delivery. Old gate
modes remain unchanged, and SQLite is loaded dynamically only for this mode.

The outbox and receiver live in the **same local SQLite transactional
domain**, invoked by independent subprocesses. This is an intentional
constraint: a sender-side version check followed by an arbitrary remote
send cannot make the remote effect atomic with authority changes. A real
external receiver needs a destination-side fence and equivalent atomicity
or a different explicitly specified consistency contract. We do not claim
exactly-once remote delivery, distributed availability, security against
non-cooperating filesystem writers, or current validity after a read.

- Claim: durable ordinal/token tied to the commit, at most three dispatch
  attempts. A claim is not a publish permit.
- Apply: in a new transaction, receiver revalidates active epoch and current
  commit, exact envelope/payload and stored dispatch attempt. Insert
  a unique effect (commit ID) and receiver pointer atomically. Repeated
  attempts return the same persisted receipt; no duplicate effect.
- Acknowledge: separately validate the actual receiver receipt and current
  authority. A forged receipt cannot mark completion. A crash after apply
  but before acknowledgement can replay/reconcile the durable receiver
  receipt; at exhausted budget reconcile an existing effect only, never
  create another. With no effect at exhausted budget, stop without current
  delivery. Sender acknowledges only a current, authenticated-in-this-store
  receipt (not a network authentication claim).
- Authority publication revokes obsolete outbox records and clears the
  receiver-current pointer in the same transaction, retaining immutable
  historic effect as audit. A later replay/ack cannot restore current
  eligibility (even when content bytes or numeric value match). An effect
  that was valid before update is historical, not a retroactive error.

The fault probe executes 18 predetermined real local two/three-process
schedules. Parent/child IPC barriers allow actual hard process termination
after uncommitted insertion, after committed enqueue, after durable claim,
after receiver effect before ack, after ack, and through retry exhaustion.
It also injects an enqueue trigger failure, uses actual concurrent duplicate
receiver workers, changes epoch before claim/apply/ack (including ABA,
same-number and pending publication), checks tampered envelopes and forged
acknowledgement, verifies one-effect semantics and recovery with a three
attempt budget. The uncommitted transaction injection/aborted trigger
are fixture-only controls; the actual trusted commit path is used for
normal commits. No simulated model answer or remote service.

The integration runner runs eight disposable actual eval episodes. For
each, a sealed raw single-read trajectory and enqueue journal are checked
against stored immutable authority source/result/read/commit binding;
the independent original revenue fixture checker verifies the enqueued
candidate and delivered receiver artifact in a separate trusted directory.
The dispatcher/receiver/publisher processes run after the row is sealed.
Four stable controls must deliver, four post-enqueue publication controls
must revoke; one of those has an effect valid before publication but no
current effect afterwards. The original raw result checker stays false
by design: no model result or raw result file has been invented. The mutable
authority DB is not represented as a sealed copy of the raw trajectory;
the immutable commit binding and raw journal are verified after dispatch.

```sh
node eval/trajectory-outbox-probe.mjs prepare NEW_FAULT_PLAN
node eval/trajectory-outbox-probe.mjs evaluate NEW_FAULT_RESULT NEW_FAULT_PLAN NEW_FAULT_PLAN_SHA256
node test/trajectory-publication-outbox.mjs
# Optional actual local V14 policy read-only integration; no training:
node eval/trajectory-outbox-runner.mjs NEW_OUT V14_RESULT V14_RESULT_SHA256 LOOPBACK_POLICY
```

The local module requires Node 22.13+ or 24 (built-in SQLite), just as
V20 does. CI executes actual local fault/concurrency schedules and scripted
actual runner episodes, not an actual model. Preserve source/result pins
and report only separate raw-model and system-delivery metrics.

**Actual evidence.** On parent
`c5fbae971324b4880b0dacd8350e1c8f7a55c218`, all 18 local fault schedules
completed with 12 hard process deaths and zero duplicate receiver effects.
11 expected current receiver results and 7 expected absent results were
observed. The latter include six epoch revocations and one exhausted
three-attempt budget with no effect. Uncommitted transaction death and
enqueue-trigger abort both leave zero commit/outbox rows; replay later
commits once. Receiver effect followed by dispatcher/receiver death replays
idempotently; budget exhaustion with a persisted receiver receipt
reconciles without another effect. Before-ack publication had one historic
effect that was valid before update and is not current afterwards.

Eight actual frozen V14 Qwen2.5-0.5B-Instruct BF16 targeted model episodes
completed, state SHA
`7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`.
Each supplied exactly one actual pinned read. Eight enqueues, four stable
checker-verified receiver deliveries and four correctly revoked commits;
no stale current receiver result, no model-authored result, no model
optimizer update. Four revocations cover before-claim, before-apply with
same numerical value and changed version, before-ack with a previously
valid historical effect, and ABA before-apply. Raw model result checker
remains false by design; no generated semantic answer credit. Model
generation 168 tokens total, prompt 4,192 tokens total, a read-only
integration sanity check, not a model efficacy or cost comparison against
V19/V20. Actual model is separate from the 18 fault schedules; scripted CI
runs the same eight gate paths without inference.

Fault plan SHA256
`bc39252b8566eb846bfd7ee6be3fa68925138c48d078eb700c44444fe9492d27`;
fault result SHA256
`6fe318ebe51404bd12a460ee0e5dc181bc005b0857e73c0896ba92764b340372`.
Actual runner plan digest
`ddd7a935af90d5e21ee67463ddb32e5bf0d43b7be42324e57d6bc053439791ec`;
run SHA256
`ceba8e758398258b917047ebd46d49d736e2b3193d6d6ecfb2d68f436a58822f`;
summary SHA256
`3407b5213b1ffd8cf8670cbce3ec5e3136781778338f23376049f3afbf35aef1`.

### V22: coordinated cross-service publication (experimental)

V21's transactional outbox establishes atomic local commit/enqueue, but its
receiver shares the authority's SQLite transaction domain. V22 adds an
explicit **separate receiver SQLite file**, a loopback HTTP receiver process,
and a source-side durable publication intent. The V20 read/commit validator
and V21 actual runner gate remain the source of the result; the model does not
supply a commit, fence token, or delivery receipt. Existing local V21 stores
and default eval behavior are unchanged.

**Protocol (one trusted authority, one trusted durable receiver):**

1. Bootstrap both stores with the same namespace, epoch 1, source digest and
   random epoch token. Source commit validates current read/session/purpose
   and exact result as in V20; insertion into the *remote* outbox is atomic.
2. A trusted publisher calls `prepareRemote(source)`. The source persists
   exactly one next-epoch intent before sending anything. It blocks current
   reads/commits/envelopes while pending. A repeat of the same intent returns
   the same signed fence; a competing intent cannot overwrite it.
3. POST that signed fence to the receiver. In one receiver-local transaction,
   verify namespace, contiguous epoch, token and source digest, advance the
   watermark, and clear the current pointer. Return a signed exact fence ACK
   **after** commit. Identical retry returns an identical ACK; lower/gapped/
   conflicting fences are rejected. A later signed delivery must match the
   installed fence exactly.
4. Source `finishRemote(ack)` validates the persisted intent and signed ACK
   in one source-local transaction, advances the committed epoch, revokes
   old outbox records, stores the fence ACK digest, and clears its current pointer. A lost reply or process
   crash leaves a durable intent; use `resumeRemote()` and retry the same
   fence. Direct `publish()` is rejected for remote stores. There is no
   unsafe timeout-to-success or abort/rollback of an installed fence.
5. A new source result may now be committed and signed as a delivery bound
   to namespace, epoch, token, source hash, commit/read/session and result
   hash. Receiver atomically records the unique effect and current pointer,
   then returns a signed ACK. Duplicate deliveries return the same persisted
   receipt; stale deliveries (including duplicate historical effects) are
   rejected *before* idempotency lookup. Source accepts an ACK only for its
   still-current exact binding and persists its digest, with idempotent ACK replay.

This is not an attempt to use a remote preflight read as a CAS. The invariant
under these cooperative APIs is: an observable receiver current record at
its read point cannot have an epoch older than the **committed** source
epoch. An already-issued old delivery can still be accepted before the
receiver fences while the old epoch is committed; the source does not issue
new permits during intent. After the fence and before source commit the
receiver is empty. During a partition the new authority epoch may remain
pending indefinitely; availability is sacrificed, not stale data tolerated
as a new publication. Historical effects are not undone; consumer copies or
already-completed external actions cannot be recalled. The guarantee does
not extend to an old audit response read later by a client.

The test-only HTTP worker accepts fault injection (drop before mutation,
drop reply after durable mutation, or hold reply past a real deadline). It
uses localhost, temporary directories and disposable shared HMAC keys, not
production auth, TLS, network ACLs, key rotation, multi-receiver consensus,
disk rollback/recovery from backup or Byzantine protection. No claims about
remote exactly-once *arbitrary* side effects or durable retry budget: V22
validates explicit retry/reconciliation, not V21's local retry counter for
this new transport. Neither the old nor new path calls a model for
publication. Production integration, availability and latency are unmeasured.

**Reproduce (Node 22.13+ or 24 with node:sqlite):**

```sh
node eval/trajectory-remote-probe.mjs prepare NEW_PLAN
node eval/trajectory-remote-probe.mjs evaluate NEW_RESULT NEW_PLAN NEW_PLAN_SHA256
node test/trajectory-remote-publication.mjs
# Optional: save only content-free audit files in a fresh directory.
node test/trajectory-remote-publication.mjs --audit NEW_AUDIT_DIR
```

The test runs 22 real coordinated HTTP/subprocess fault schedules plus
three matched weak/strong comparator arms and eight actual runner gate
episodes with a **scripted policy**. It checks dropped/held replies, persistent
partition (no new source epoch), hard receiver/source deaths, independent
database state after restart, concurrent source intents and concurrent
duplicate deliveries, authenticated ACK/envelope binding, same-number and ABA
epoch changes, stale read and atomic enqueue failure. The weak arms commit an
actual V20 update without a coordination fence: idempotency-only still
exposes the old epoch before and after invalidation; async watermark exposes
it before the delayed fence; coordinated publication exposes neither stale
committed result. Counts (2/1/0 stale observation points) describe these
controlled schedules, not population probabilities. Independent fixture
verification checks semantic/evidence binding on all current records; the
eight runner episodes retain sealed raw captures and classify enqueue,
delivery and revocation separately. No model inference, training or held-out
model efficacy is measured by these scripted tests.

### V23: managed remote dispatch, durable retry leases and exhaustion seal

V22 coordinates source epoch publication with a receiver fence but does not
schedule remote delivery retries. V23 adds a **fresh opt-in managed store**:
initialize the authority with
`remote: { namespace, token, dispatch: { clock: 'wall', leaseMs: 10000 } }`
and receiver with `{ managed: true }`. The existing V20/V21 and unmanaged
V22 paths remain available, including previously initialized V22 stores;
no in-place migration or production deployment is performed.

Source commit, remote outbox insert and managed queue insert share one
SQLite transaction. Multiple dispatcher processes use a source-local
`BEGIN IMMEDIATE` claim transaction rather than holding a transaction
across HTTP. It persists owner, random lease ID, attempt kind/ordinal,
issue/expiry times, next eligible time and attempt outcome. A live lease
blocks competing claims. Expired leases cannot settle, even if their
receipt arrives; a fresh lease can reconcile that same immutable receipt.
At expiry or explicit network-unknown release, the scheduler retains the
attempt, applies capped exponential backoff (100, 200, 400, 800 ms), and
does not refund the delivery budget. Epoch publication revokes old outbox
and active lease in the source transaction; pending publication blocks
current claims and settlement. The unmanaged envelope/ACK APIs refuse
managed stores; the managed receiver rejects legacy delivery messages.

**Budget and reconciliation.** At most three durable **delivery claims**
per commit, not a guarantee about the number of HTTP packets. A claim is
charged even if a worker dies before sending or a retry only looks up a
receipt. On retry, first use the signed lookup for the exact current
binding. If the receiver already has its effect, recover its persisted
receipt without a new delivery. If absent, retry delivery under the current
epoch; that absence alone does not prove that a delayed packet cannot
arrive. A receiver applies an effect once per fenced commit regardless of
the number of packets or which lease sent them. The receiver does not use
the source lease deadline as a distributed clock or promise that only one
in-flight packet exists.

After three delivery claims, future claims have **reconcile** kind and
cannot sign a new delivery. Instead, POST a signed seal-or-receipt request.
In one receiver transaction:
- existing exact current effect returns its original delivery ACK;
- if no effect exists, persist an epoch/commit-bound no-effect seal and
  return an authenticated exhaustion ACK;
- concurrent or delayed delivery either wins before the seal and leaves an
  immutable receipt, or loses after the seal and is rejected. A plain
  lookup's absence is never sufficient to mark exhausted.

Only a current live reconcile lease can settle a verified exhaustion
receipt. Source stores the ACK digest and terminal status in the same
transaction as releasing its lease. Lost seal ACKs are replayable, including
after receiver or dispatcher restart. If the receiver is unreachable,
outcome stays pending/unknown, even after the delivery budget has been
consumed. Reconciliation attempts have their own durable ordinal and
backoff; they may continue across bounded scheduler invocations because
no new effect is authorized. This deliberately does not invent an
exhausted/no-effect outcome during a partition.

`dispatchRemoteOnce` performs this claim/lookup/delivery-or-seal/settle
sequence. `runRemoteDispatch` is an optional bounded wall-clock driver
(max steps and wait time, per HTTP request deadline) that pauses at
persisted nextAt, rather than spinning. The separate test-only dispatcher
worker exposes these entry points. The authority owns the lease clock:
wall mode persists a monotonically nondecreasing highwater, manual mode
is an explicit deterministic test clock. Clock jumps can affect
availability and timing, not receiver idempotency or epoch safety. Fresh
wall stores default to a 10-second lease; the probe uses a 1-second test
lease (4 seconds for the automatic wall-clock driver). No background daemon or automatic production rollout is installed.

**Reproduce (Node 22.13+ or Node 24):**

```sh
node eval/trajectory-remote-dispatch-probe.mjs prepare NEW_PLAN
node eval/trajectory-remote-dispatch-probe.mjs evaluate NEW_RESULT NEW_PLAN NEW_PLAN_SHA256
node test/trajectory-remote-dispatch.mjs --audit NEW_AUDIT_DIR
```

The suite runs 32 real loopback HTTP/subprocess schedules with independent
SQLite files, multiple dispatcher processes, actual lost connections and
HTTP deadlines, hard process deaths, persisted clock/backoff, competing
claims, commit/queue and claim rollback injections, stale lease/epoch and
ABA controls. It explicitly reproduces an old packet arriving after a
read-only absence, both deterministic orderings around the durable seal,
a simultaneous seal/delivery race (either serial outcome is valid), and
a partition that remains unresolved after all delivery claims. A real
wall-clock lease and bounded automatic retry loop supplement the manual
clock schedules. The runner integration executes eight actual scripted
OpenAI-compatible read/gate episodes: two stable cases exercise actual
network recovery, four stable cases deliver, four publication races revoke;
raw captures remain sealed. This is system contract evidence, not model
inference/training performance or a production throughput benchmark.

Limitations: the cooperative single authority and single trusted receiver,
disposable HMAC fixture keys and localhost server from V22 still apply.
No cross-host consensus, arbitrary external side effect atomicity,
production identity/authorization, backup rollback safety, or measured
latency/availability claim. At most one recorded fixture effect and
receiver-current version validity are checked at observation points.

### V24: independent receiver groups, all-member fencing and membership changes

V24 adds a **fresh, exclusive opt-in group store** to the existing V20
CAS authority. It cannot be combined with V21 local outbox or V22/V23
remote store options, and does not migrate those stores.

```js
initializeAuthority(path, source, {
  group: { namespace, token, members: ['a:1','b:1','c:1'], keys }
})
const authority = openAuthority(path, { groupKeys: keys })
```

Member identity is `name:generation`, with a distinct, pre-provisioned
fixture HMAC key per incarnation. The source retains only key fingerprints;
each independent receiver DB pins its own identity and key fingerprint.
The fixture worker uses disposable secrets, not production key distribution.
Fresh receivers are non-serving; initialize them with
`initializeGroupReceiver(path, {namespace, member, key})`, then send their
signed initial fence from `bootstrapGroup()`. A receiver can recover a
missed bootstrap while epoch 1 is still committed. Delivery requires an
installed exact fence. It does not require an extra activation RPC: a fresh
current permit is signed by the source only after the corresponding
publication/commit, and makes the prepared receiver serving. The existing
read/commit gate remains unchanged; its source transaction creates one
canonical commit and one destination row for **each active member** or none.

**Publish and change membership.** `prepareGroup(source, nextMembers)`
persists one immutable intent with next epoch, random token, source hash,
new membership hash, and the union of old/new members. The source refuses
current reads, commits, permits and ACK settlement while that intent is
pending (archive reads remain available). Each signed member-specific
fence has one action: keep, retire, join. The receiver atomically installs
its fence and clears current visibility before signing the ACK. Same fence
replay returns the same ACK; keep/retire require contiguous epochs;
a never-used fresh incarnation may join at the proposed epoch. A retired
incarnation cannot accept a later fence or delivery. Old identities/keys
cannot be reused; retire an old generation before joining a higher one
with a new distinct key. This is deliberately conservative, not atomic
replacement of a live generation.

`ackGroupFence` persists exact authenticated per-member ACK digests;
`resumeGroup()` returns only outstanding fences after a crash. A majority
is **not sufficient** for independent direct reads. `finishGroup()` commits
only when every required member, including a retiring or joining member,
has durably acknowledged the intended fence. A partitioned retired
candidate cannot simply be removed: it may still be serving old results.
If any required member is unreachable, publication remains pending
indefinitely until recovered. During pending publication, an unfenced
member may serve the old *still committed* epoch, including receiving an
already-issued permit. Once the source commits, no old member can expose
that epoch as current under these cooperative protocol assumptions.

**Fanout.** `groupEnvelope(member)` signs the exact current commit/read/
session/source/result/membership/receiver binding, and `ackGroupDelivery`
settles only its matching destination. An immutable receiver effect and ACK
are persisted atomically; replay recovers a lost reply, independently per
member. `groupStatus()` reports pending, partial, delivered, empty or
fencing for the current group, plus historical destination rows. On epoch
advance, old rows are revoked (their ACK digests are retained); immutable
effects remain historical. Current visibility is not simultaneous across
receivers; a partial delivery can legitimately expose the new result at
one member and nothing at another. This version does **not** generalize
V23's managed lease scheduler, bounded claims, terminal exhaustion or seal
protocol: unresolved destinations remain pending, and manual transport
retries are idempotent. No autonomous retry daemon or external exactly-once
is claimed.

```sh
node test/trajectory-group-publication.mjs --audit NEW_AUDIT_DIR
```

26 finite actual HTTP/subprocess schedules exercise independent receiver
files/processes, partial effects, lost ACKs, concurrent delivery and source
publication, four hard process deaths, early bootstrap, source atomic
fanout failure, persistent partition, retired member and ABA generation
isolation. The separate matched negative control deliberately bypasses
the safe source API in a disposable database to commit a two-of-three
quorum while its third receiver remains directly readable: one stale
observation versus zero with the all-member barrier. This is not a
supported weak deployment mode. Eight real scripted-policy runner
gate enqueues produce 24 destination rows: 12 delivered and 12 revoked,
four partial episodes, two recovered network faults. The gate's sealed
rows remain unchanged, no model-authored results are credited. All
counts describe these schedules, not failure probabilities or model
efficacy. No actual model inference/training, cross-host consensus,
untrusted/Byzantine members, production transport authentication,
rollback-resistant durable storage, external effects, availability or
performance guarantee is demonstrated.

### V25: independent managed destination dispatch

V25 adds an exclusive **fresh opt-in** managed group store on V24. It
preserves the existing single-receiver V22/V23 and unmanaged V24 APIs
and stores; no in-place migration is performed.

```js
initializeAuthority(path, source, {
  group: {namespace, token, members, keys,
          dispatch: {clock: 'wall', leaseMs: 10000}}
})
const authority = openAuthority(path, {groupKeys: keys})
// Each independent receiver:
initializeGroupReceiver(receiverPath, {namespace, member, key, managed: true})
```

The existing group commit inserts an outbox and a managed queue row for
each active incarnation atomically with the canonical result. Queue and
attempt identities are scoped by `(commitId, member)`. The source
maintains a persisted manual/wall clock highwater, one random lease per
destination, owner, kind, ordinal, expiry, next eligible time and
outcome. A lease at member A cannot settle or block a lease at member B.
Expiry, owner checks, durable retry backoff (100/200/400/800 ms capped)
and epoch revocation use the source's existing `BEGIN IMMEDIATE`
transaction; no network in transactions. Pending group publication
blocks new claims and settlement; successful publication revokes old
destination leases atomically. A retired identity cannot acquire new
permits and a new generation starts with fresh independent counters.

Each destination allows three durable **delivery claims**, not three
packets and not a group-wide budget. Claims are charged on issue,
including crash-before-send or lookup-only attempts. The dispatcher
first looks up the authenticated exact stored receipt on retry; a
read-only absence is not proof of no in-flight effect. After the cap
only effect-free reconciliation claims remain. In the receiver's local
transaction a seal request either returns the already persisted exact
delivery receipt or durably installs an epoch/commit/member-bound
no-effect seal. A concurrent old delivery either wins before the seal
or is rejected after it. A seal ACK only settles through a current
live reconcile lease and exact member key/binding; a lost seal reply
is replayable after restart. An unreachable receiver remains pending
even after all delivery claims are charged. Reconciliation may repeat
across bounded driver invocations without authorizing another effect.
The source keeps receipt digests and immutable attempt outcomes.
The receiver checks its installed fence and incarnation before replay;
retirement and advancing epochs do not erase historical effects/seals.
A seal is not a retirement fence ACK: membership changes still require
all old/new member fence receipts, including an exhausted member.

Managed source refuses V24 direct groupEnvelope/ackGroupDelivery and
managed receivers refuse V24 legacy direct delivery; unmanaged
receivers refuse managed dispatch/lookup/seal. `groupStatus()`
distinguishes empty/fencing/pending, partial (at least one terminal
destination while another is pending), delivered, exhausted (all
sealed), and mixed-terminal (delivered plus proven exhausted, no
pending). A partial aggregate need not mean an effect is visible and
a mixed-terminal group is not fully delivered. Current results are
independently visible, never group-atomic.

`dispatchGroupOnce(authority, {member,url,owner,key,...})` performs
one destination-scoped claim/lookup/delivery-or-seal/settlement.
`runGroupDispatch(authority, targets, {maxSteps,maxWaitMs})` runs at
most 32 independent bounded wall-clock destination loops concurrently,
with each independently waiting only its own nextAt. Individual
requests have finite deadlines; maxWaitMs bounds backoff waiting, not
an absolute deadline for in-flight HTTP. A failed member does not
cancel healthy member loops. The aggregate return still waits for all
loops to return. This is not an always-on production daemon or a
guarantee of liveness if the source or receiver is down.

```sh
node test/trajectory-group-dispatch.mjs --audit NEW_AUDIT_DIR
```

29 real independent-process/HTTP schedules (seven hard process
deaths) exercise competing destination leases, held/crashed
dispatchers while healthy destinations finish, persistent minority
partition, actual HTTP deadlines and lost replies, receiver and
source restart, atomic enqueue/claim aborts, late-packet/absence/seal
races, exact expiry and wrong member receipts, terminal mixed/all
sealed states, fenced lease revocation, and retirement/generation
ABA including a historical seal. Same-epoch seal vs delivery race
admits either serial outcome. Eight actual scripted gate enqueues
produce 24 destinations, 11 delivered, one receiver-sealed exhausted,
12 revoked, four partial episodes and two recovered network faults;
sealed raw runner rows remain unchanged. This is a finite cooperative
loopback fixture, no actual model inference/training, external
exactly-once, production authentication, consensus, backup rollback
protection, population rate, throughput or HA guarantee. V24
all-member fencing still sacrifices update availability under a
receiver partition; V25 isolates delivery progress, not publication
progress.

### V26: durable automatic all-member fence coordination

V26 adds a fresh opt-in source configuration, independent from V25's
destination delivery leases. Existing V24/V25 stores and APIs retain
their original behavior; no in-place migration is performed.

```js
initializeAuthority(path, source, {
  group: {namespace, token, members, keys,
          dispatch: {clock: 'wall', leaseMs: 10000},
          fenceDispatch: {clock: 'wall', leaseMs: 10000}}
})
const a = openAuthority(path, {groupKeys: keys})
// Bootstrap the initial epoch exactly as in V24.
// After bootstrap:
const prepared = a.prepareGroup(newSource, nextMembers)
const {intent, missing} = prepared
// targets map required incarnation IDs to loopback receiver URLs and owners.
const outcome = await runFenceDispatch(a, intent, targets, {
  maxSteps: 8, maxBackoffWaitMs: 15000
})
// If pending, re-open the store and resume the identical intent:
const pending = a.resumeGroup()
```

Import `runFenceDispatch` and `dispatchFenceOnce` from
`eval/trajectory-group-fence-dispatcher.mjs`. The managed source returns
the exact intent binding and outstanding member IDs, not unleased signed
messages. Bootstrap remains explicit. The immutable union of old and new
members uses V24's existing requirement rows and signed fence protocol.
A trigger atomically creates a per-(epoch, member) queue alongside each
requirement. Every claim persists an owner, ordinal, random lease ID,
expiry, and outcome; failures/expiry persist capped 100/200/400/800 ms
backoff. The source clock is persistently monotone in manual/wall mode.
No network occurs inside a source transaction. The receiver need not be
changed: its identical persisted fence is replayable, including retirement.

A settlement verifies the exact current intent, live lease, member,
owner, signature, and full immutable fence body; ACK hash and lease
release are one transaction. An expired attempt cannot settle even if
its HTTP request succeeded. A fresh claim replays the same fence and
recovers the receiver's ACK; already acknowledged members are not sent
again. Direct `ackGroupFence` is disabled in managed mode. Finish requires
every exact ACK and the exact intent binding; replay of an already
published intent returns `already-published` without mutating a newer
pending intent. Epoch/membership publication never substitutes a
majority, a delivery exhaustion seal, a timeout, or lease expiry for an
actual fence ACK. A missing receiver, including a retiring member,
can block source publication indefinitely. A partially fenced group may
have reduced read availability even while the source remains at the
previous committed epoch. Initial bootstrap still needs to be completed.

The scheduler runs at most 64 independent target loops (the union of two
32-member sets), each with a bounded number of steps per invocation.
`maxBackoffWaitMs` bounds retry waiting, not an absolute caller deadline
covering transport or SQLite contention; each HTTP operation separately
has a finite timeout. This explicitly distinguishes it from an
end-to-end latency guarantee (V25's `maxWaitMs` also only bounds
backoff waiting). No total fence claim cap across invocations, and no
terminal exhaustion for a fence. A partition leaves the exact
unacknowledged members pending. Healthy members progress independently,
but publication availability still requires the entire union. A caller
can supply only known reachable targets, or stop and resume later. An
empty target list can finish a matching intent whose ACKs are already
durable (for example, after a crash immediately before publication).

```sh
node test/trajectory-group-fence-dispatch.mjs --audit NEW_AUDIT_DIR
```

The fixture checks actual separate source/receiver/driver SQLite and
loopback HTTP process schedules, hard deaths, source restart, receipt
loss versus drop-before-send, competing leases, stale worker and old
intent replay, atomic enqueue/claim/settlement faults, join/retirement,
generation reuse, unavailable bootstrap, and delivery-exhaustion non-
substitution. A separately scripted OpenAI-compatible policy exercises
actual gate enqueues and verifies unchanged sealed rows. No real model
training/inference, production authentication, end-to-end latency,
consensus, rollback-resistant storage, Byzantine tolerance, or
cross-host HA is demonstrated.

### V27: managed initial bootstrap and activation barrier

V27 adds a fresh opt-in `group.bootstrap: 'managed'`, which requires
V26 `fenceDispatch`; V25 delivery dispatch is independently optional.
Existing V24–V26 databases and bootstrap APIs are unchanged, no migration.
Never open a new managed bootstrap store with an older writer.

```js
initializeAuthority(path, source, {
  group: {namespace, token, members, keys,
    dispatch: {clock: 'wall', leaseMs: 10000},
    fenceDispatch: {clock: 'wall', leaseMs: 10000},
    bootstrap: 'managed'}
})
const a = openAuthority(path, {groupKeys: keys})
const pending = a.bootstrapGroup() // exact intent and missing members, not signed permits
const outcome = await runFenceDispatch(a, pending.intent, targets)
```

Initial schema, epoch-1 snapshot, allocated authority, immutable bootstrap
intent, exact join requirements and all queue rows are installed in one
SQLite transaction. The allocated epoch is not a published epoch:
`groupStatus()` reports `epoch: 1, activeEpoch: null, bootstrap: 'pending',
aggregate: 'bootstrapping'`. Until explicit activation, source
current and archive reads, commits, current permits, delivery claims and
later publication intents fail closed. No outbox or result may be
enqueued. The initial source snapshot cannot be read as an archive prior
to activation. Initial receivers install the same V24 authenticated join
fence, remain prepared, and serve no current result before delivery.

V26's per-member leases, ACK validation, retry/restart semantics and
independent loops manage the initial epoch: no unleased direct
`bootstrapGroup` messages, no direct ACK, no majority, timeout, expiry
or delivery exhaustion substitutes. `finishGroup(exactIntent)` validates
the immutable initial binding and full membership, requires every ACK
and no live lease, and atomically sets activation and removes the
pending intent without incrementing epoch or creating an outbox. An
all-ACKed state before finish is still unactivated. A crash or transaction
abort before that commit leaves the group pending; exact retry returns
`activated`, or `already-activated` after the original commit. Calling
`bootstrapGroup()` after activation returns null; old initial intent
replay cannot finish a later publication. After activation, epoch 1 can
serve and subsequent epochs use V26's ordinary publication protocol.
`runFenceDispatch` can resume with empty targets once all ACKs exist.
Partial initial fencing cannot grant source activation. An unavailable
required member blocks activation indefinitely.

```sh
node test/trajectory-group-bootstrap.mjs --audit NEW_AUDIT_DIR
```

Tests exercise real independent source/receiver/coordinator processes,
SQLite and HTTP, crash/expiry/retries, lost reply versus drop-before,
atomic initialization/claim/settlement/activation failures, competing
finish, old intent replay and positive delivery after activation.
The legacy-mode negative control can enqueue before bootstrap, whereas
managed mode cannot. A scripted gate control reaches the real registry
read but is refused by the initial activation barrier; eight activated
scripted gate episodes exercise the same dispatch and epoch fencing.
These are harness tests, not actual model inference/training or model
quality results. No claim of production authentication, consensus,
rollback-resistant durability, cross-host HA or end-to-end deadline.

### V28: Verified observation of a group's current receiver result

V27 makes initial publication activation durable but the receiver's local
`audit().current` is not an authority read. During a pending publication the
source intentionally returns no current commit, while a receiver not yet
fenced may still serve its previously committed effect. Direct audit is
therefore not suitable for asserting authority-current output.

Add `readVerifiedGroup(authority, {member, url, timeout})` as an **opt-in,
trusted-reader** path in the experimental group harness:

1. Generate a fresh random challenge (member incarnation and nonce).
2. The receiver reads its serving effect in one SQLite transaction. Check
   fence, commit, full result digest, stored envelope and delivery ACK;
   reject fresh/prepared/retired/sealed state. Sign the exact observed
   delivery plus nonce with the receiver's existing fixture key.
3. The trusted authority validates that proof in **one subsequent
   transaction**: expected nonce, member incarnation, signature, activated
   bootstrap, no publication intent, exact current commit/read/session,
   namespace, epoch, token, source/membership/result hashes and destination
   state. Equal result values in a different epoch are not interchangeable.
4. Only return `status:verified`, `scope:authority-observation`, the exact
   binding/result and proof hash after validating the authority response.
   Every blocked result contains only status/reason, never a current value.
   Receiver or source unavailability is fail-closed; caller can start a new
   read with a fresh nonce after recovery.

The successful observation is current at the authority validation
transaction, not a lease or promise of freshness at the time the caller
receives or subsequently uses it. A publication can occur after that
transaction; the test explicitly demonstrates this limit. The receiver
may have installed a valid effect before delivery ACK reaches the source:
read validation can succeed in that case but does **not** settle the outbox,
consume dispatch claims, repair data, or substitute for a fence. Pending
publication blocks reads rather than allowing a stale fallback. Existing
audit and historical inspection are unchanged and not verified reads.

Trust and availability: the orchestration caller generates nonces and
does not cache/reuse proofs. The authority adapter is trusted (the fixture
uses an independent subprocess RPC); the receiver HTTP timeout does not
bound authority RPC or total wall time. Direct validation of a caller-supplied
repeated nonce is not a replay-resistant public API. Shared HMAC keys are
cooperative fixture authentication, not asymmetric signatures, Byzantine
fault tolerance or production identity/key management. No database schema
change, permissions system, clock synchronization, HA, rollback/restore
protection or universal availability guarantee. Unanimous fencing remains
unchanged. The verified path can also read valid legacy group publications;
only the new runner's verified-read option requires managed bootstrap.

```sh
node test/trajectory-group-reader.mjs
node test/trajectory-group-reader.mjs --audit /tmp/verified-reader-audit
```

The fixed probe covers 24 actual process/HTTP schedules, including 4 hard
process deaths, nonce replay, wrong signed binding/MAC/member, generation
retirement, lost delivery ACK vs no effect, before/after HTTP loss, sealed
destination, pending/advanced authority after observation, equal-value
new epoch and a post-validation publication. Two direct-audit controls
expose old effects while the source has no publishable current (not two
violations of V27's committed-epoch invariant). The actual scripted Gate
runner additionally verifies pre-dispatch, pending-publication and final
reads for its 8 enqueues / 24 destinations without modifying sealed
captures or changing delivery/dispatch outcomes. No model training,
inference or capability gain is measured.

### V29: Independent monotonic witness for verified observations

V28 can verify an old, internally consistent source/receiver pair after
both databases are restored to a prior backup. Fresh nonce authentication
alone does not prove history advanced monotonically. V29 adds a trusted,
separately provisioned SQLite witness to the experimental read path:

- `initializeGroupWitness(path, {id, namespace})` explicitly creates a new
  witness; pin both values outside the source/receiver restore set.
  `openGroupWitness` refuses a missing, mismatched or uninitialized file;
  never auto-reset or silently fall back to V28.
- `readWitnessedGroup(authority, witness, pin, options)` first reads the
  witness checkpoint. Extend V28's authority validation transaction with
  proof of the last witnessed epoch's exact ancestry (snapshot plus
  durable managed group fence requirements, and exact historical
  commit/read/session/result hash if a commit was witnessed). An equal
  result or even a greater epoch number after a divergent restore is
  insufficient. Only managed-bootstrap history is supported.
- `witnessGroupCheckpoint(authority, witness, pin)` can explicitly record
  an activated epoch even before it has a commit or any receiver effect.
  No pending epoch is recorded. A source commit cannot disappear from
  an already recorded epoch; a null commit may become a commit.
- In a separate witness transaction, compare-and-set the precise prior
  checkpoint and advance monotonically. Do not expose a verified result
  until this CAS succeeds. A lost witness reply fails closed; if committed,
  reconnect observes the durable checkpoint. If another reader advanced
  the witness, retry with a new read, not a stale proof. Members of the
  same epoch share a member-independent checkpoint.

This is NOT a distributed atomic source/witness commit, and does not
prevent unwitnessed publication, legitimate source mutation or direct V28
calls. Guarantee: a verified read/checkpoint admitted through the trusted
coordinator retains its last witnessed ancestry, provided that the
independent witness is not itself rolled back or replaced. A checkpoint
is an observation at the source transaction and witness CAS, not a lease
or a promise about future state. Source publication and external witness
storage are separate; a crash before witness commit can leave a publication
unwitnessed. Explicit checkpoint instrumentation is optional and is not
a source write gate. Restoration of the witness, unobserved publication,
and death before witness record are deliberate negative scope controls.
The witness is a separate logical SQLite/process domain, not a trusted
hardware monotonic counter, distributed consensus service, production
backup policy, authentication boundary, or HA guarantee. Pin/adapter/key
configuration is trusted; a caller who directly invokes witness.record
can violate ancestry assumptions. Source snapshots/fence/commit history
must remain available. No existing authority/receiver schema migration,
no automatic rollback recovery and no new model inference or training.

```sh
node test/trajectory-group-witness.mjs
node test/trajectory-group-witness.mjs --audit /tmp/witness-audit
```

The fixed fault plan exercises 24 real independent process/SQLite/HTTP
schedules, including real VACUUM INTO backups, source-only and paired
restores, same-epoch commit fork, divergent same/higher epoch history,
checkpoint without delivery, restored-witness and unwitnessed publication
controls, lost witness reply, transaction abort, competing readers,
missing witness, pending checkpoint, and recovery to a matching newer
backup. The scripted Gate runner records checkpoints at initial activated
commit and following each successful publication; pending checkpoints
must be refused, and its sealed captures and delivery outcomes remain
unchanged. No production or model capability claim.

### V30: Witness-before-activation epoch admission (opt-in)

V29 observes activated epochs after publication. Even without any later
read or explicit checkpoint, a fresh V30 managed group can require the
independent witness to durably reserve each epoch *before* source activation.

- Fresh `initializeAuthority(..., {group: {..., bootstrap:'managed',
  admission:{id,publicKey}}})` persists an Ed25519 witness identity/public-key
  pin in the source database. The independent witness is provisioned once
  with the V29 identity and `{admissionPublicKey}`, then opened with
  the matching `{admissionPrivateKey}`. Its persisted mode refuses a
  keyless or mismatched reopen and permits observation-only record calls
  to extend a commit within the already reserved epoch, never advance it. Source
  workers need no witness private key. Legacy stores have no such gate;
  there is no implicit migration.
- After every exact fence ACK is durable, `prepareGroupAdmission(intent,
  prior)` checks the pending intent and witness head/ancestry. It returns
  a fresh challenge bound to witness ID, prior checkpoint hash, epoch,
  token, source hash and membership hash. No signature or change from
  the witness means no activation. The reservation has a null commit.
- `admitGroupEpoch` obtains the pinned head, requests the challenge, and
  calls `reserve`. Witness CAS allows the exact next epoch or idempotent
  recovery of the exact reserved checkpoint, not a gap or regression.
  The witness signs the request only after committing its reservation.
  In a new source transaction, `finishGroup(intent,receipt)` checks the
  signature, fresh one-use challenge and exact intent, and retains all
  original all-member fence/lease conditions. Both bootstrap and later
  activation are guarded directly in the source, not just the adapter.
  Direct `finishGroup` without a receipt is rejected after all fences.
  Existing automatic fence dispatch may finish the fence queue but does
  not obtain witness admission; call the coordinator for activation.
- A crash after reservation but before activation leaves the witness ahead
  and publication pending. Reopen the original source and witness; get a
  new challenge and replay the *identical* reservation. No replay of an
  old signed receipt after source restart. If the source backup predates
  the intent, do not generate an alternative epoch/token to bypass the
  reservation: wait for restoration of the matching source intent. Fences
  may already have invalidated old receiver views; refusal does not undo
  them, and the system can remain unavailable.
  Crash after activation can recover historical idempotent finish.
  Source and witness are not an atomic distributed transaction.

**Scope:** non-adversarial recovery with stopped source/dispatcher workers
during restore; a fresh V30 database, trusted coordinator and independent
witness history/key outside the restore domain. Not an online rollback or
malicious-source defense. A V29 witnessed reader refuses an old restored
source/receiver pair when the reserved epoch is ahead. This does *not*
make raw local reads, direct V28 reads, old-epoch commit or dispatch APIs
rollback-aware; it does not fence already-restored older receiver effects
by itself. Same-epoch result commit is still not reserved by the witness;
a restored same-epoch fork before any witnessed commit remains a deliberate
negative control. No retroactive protection for pre-V30 databases, witness
rollback/replacement, availability under partition, lease or real-time
freshness bound, distributed consensus, production authentication or
automatic disaster recovery. A signed challenge is not a general-purpose
capability; trusted adapters and the original source process are required.

```sh
node test/trajectory-group-admission.mjs
node test/trajectory-group-admission.mjs --audit /tmp/admission-audit
```

The fixed plan tests actual independent SQLite processes, receiver HTTP,
hard deaths around reservation/activation, transaction aborts, lost
responses, exact-intent restoration, restored pre-intent fork refusal,
unavailable or wrongly pinned witness, invalid signatures and stale
receipts, concurrent reservation CAS, and a matched V29 post-publication
rollback control. The runner activates bootstrap and later epochs with
admission before the scripted Gate's existing durable outbox protocol;
sealed captures are checked unchanged. These are deterministic harness
tests, not new model inference, training or production behavior.

### V31: Witness-before-commit admission (fresh opt-in)

V30 pins epoch activation but deliberately does not reserve a result
commit within that epoch. V31 closes this gap for newly provisioned
managed groups using `group.commitAdmission:true` together with V30
`group.admission`. Provision the separate witness with both
`admissionPublicKey` and `commitAdmission:true`. Both modes are durable;
old V30 stores are not migrated implicitly.

- The normal source `commit` still validates a real current read and
  exact authoritative result, but refuses new commits on V31 stores.
  `prepareGroupCommit(request, prior)` validates the same predicates
  and the witnessed exact active epoch. In a source transaction it
  allocates one commit ID and persists the precise request (session,
  request ID, read receipt, result) in a singleton pending intent.
  Concurrent different requests cannot replace it. Pending commit
  admission prevents preparation of a new epoch.
- The independent witness accepts `reserveCommit` only for the exact
  reserved epoch, null-to-commit or exact idempotent recovery. CAS
  compares the full prior checkpoint. Unlike V30, ordinary
  observation-only `record` cannot establish a new commit.
  The witness signs a distinct Ed25519 commit-domain challenge only
  after durable reservation; it binds the original epoch, commit ID,
  read ID, session, result hash, prior hash and exact intent hash.
- `finishGroupCommit` consumes its fresh source-handle challenge,
  revalidates the original durable intent and read/result with the
  active epoch, checks the signature and atomically inserts the
  commit, updates the current pointer, triggers per-member outbox
  enqueue, stores the exact signed receipt in the source journal, and
  removes pending intent. `inspectGroupCommitAdmission` checks its
  signature, intent and commit/read/result binding without exposing
  result bytes. No current permit or delivery before
  successful commit. A stale signed receipt cannot authorize a new
  source process. After crash, `resumeGroupCommit` returns the exact
  pending request and ID; a fresh challenge resumes the same
  reservation. A source restored before the intent cannot invent a
  commit matching an already reserved witness. A committed same
  request is idempotent, including a lost source reply if the current
  witness exactly matches. No replacement/cancel path.
- The actual scripted Gate obtains the same source read receipt as
  before. Its trusted adapter uses loopback HTTP via the existing
  evaluation proxy to call the separate witness process, keeping the
  private key out of the Gate child. The source identity is pinned
  by the initialized database, not model output. The runner checks
  the witness commit before first destination delivery and the
  sealed trajectory row is unchanged by later publication/dispatch.

The scope is still trusted non-adversarial recovery with stopped
source/dispatcher processes during restore and an independent
witness and key outside the restore set. The source and witness
transactions are not atomic together. A crash after witness
reservation and loss of the exact source intent may require
operator restore; never synthesize a replacement or clear the
witness. Pending intent may block epoch advancement indefinitely.
An older restored already-committed pointer or raw receiver effect
is not made rollback-aware by commit admission; use V29 witnessed
reads for verified observations. No online rollback defense,
witness rollback/replacement defense, Byzantine guarantees,
cross-service exactly-once, production authentication, HA or
availability under partition. The test proxy is loopback-only and
trusted, not a general production endpoint. No model training
or capability claim.

```sh
node test/trajectory-group-commit-admission.mjs
node test/trajectory-group-commit-admission.mjs --audit /tmp/commit-admission-audit
```

Matched V30/V31 same-epoch rollback schedules compare a commit
that was delivered without any post-commit witness read, followed
by source and receiver restoration. Separate positive controls
include exact-intent recovery after witness reservation, concurrent
source requests, legitimate next epoch, and idempotent lost source
reply. Fault injection uses independent SQLite processes, actual
backup/restore, HTTP receiver effects, hard deaths and transaction
abort. The scripted Gate runs the existing eight-case delivery plan.

### V32: Receiver effect admission against a live independent witness

V31 admits the source commit before enqueue but an old, valid signed
delivery permit can still install a stale effect after restoring source
and Receiver backups together. A newly provisioned **managed Receiver**
may opt in using `effectAdmission:{id,publicKey}`, pinning the V31
commit-admission witness identity and public key in its own DB. Open
the Receiver with the trusted loopback witness endpoint (`witnessUrl`).
The test witness offers `authorizeEffect`; existing V31 epoch and
commit reservation rules remain unchanged.

- Managed `dispatch`, `lookup` and `seal` verify their existing
  member-specific authenticated messages, then get a fresh witness
  signature over the receiver-generated nonce, exact operation,
  authenticated message hash, member and full commit checkpoint.
  The witness signs only the exact current reserved commit; an ahead
  epoch, fork or null commit is refused. No signature, wrong key,
  missing/unavailable service or reused authorization means no ACK,
  effect or new seal. Trusted receiver adapter must contact the live
  witness, not a cache. No private key is passed to Receiver.
- After the witness RPC, the existing receiver transaction rechecks
  its own exact fence, seal and current effect. For a new effect,
  persist the complete signed authorization and digest atomically
  with the effect and serving pointer. Existing effects require a
  valid stored authorization as well as a fresh one for replay or
  reconciliation. Current read proof checks the stored receipt;
  it is still an observation, not a live witness read.
- A newer publication waits for all member fences as before.
  An authorization delayed until after the local fence advances
  cannot install an old effect. Fence RPCs themselves cannot
  require the new witness epoch: the fence protocol precedes the
  epoch reservation. Receiver authorization is an observation of
  the witness, not an atomic cross-store commit or future lease.
- Independent delivery attempt counts, backoff, leases and seal
  semantics remain. Witness refusal/transport uncertainty does not
  create an ACK or claim exhausted. The receiver can require live
  witness even for a stored historical delivery ACK; availability
  is intentionally sacrificed during a partition. The existing
  runner verifies one durable authorization per effect.

**Scope:** fresh opt-in Receiver files; trusted non-adversarial
coordination, stopped source/Receiver workers during restoration,
independent witness history/key preserved, ordinary all-member
fencing. No proof of physical external side effects, no online
rollback or malicious-source defense, no hardware monotonicity,
no cross-store exactly-once. In particular, restoring a Receiver
to before its effect while the witness still pins that same
commit can install the same effect again; the witness does not
yet track destination-specific effects. This is a deliberate
negative scope control. Old raw Receiver audit/current and
previously returned ACKs are not revocable capabilities; use
V29 witnessed reads for verified observations. Older stores
are not implicitly migrated. The HTTP endpoint is trusted
loopback fixture transport, not production authentication,
and no hard end-to-end wall-clock deadline is claimed.

```sh
node test/trajectory-group-effect-admission.mjs
node test/trajectory-group-effect-admission.mjs --audit /tmp/effect-audit
```

The matched V31/V32 schedules restore exact source/Receiver
backups after a newer witnessed epoch and replay the same
authentic old permit. Further positive and negative controls
cover witness death/unavailability, wrong key/signature/replay,
dropped requests/replies, receiver death, atomic rollback,
late authorization after fence, stale lookup/seal, durable
bounded attempts, ahead reservation before activation, exact
newer restore, and same-commit replay after rollback. The
scripted Gate uses the same eight-task plan and actual durable
source/Receiver paths. No model inference/training gain claimed.

### V33: independent destination apply-or-return ledger

V32 authenticates a live witness checkpoint before installing a receiver row,
but the same valid commit can be installed again if the receiver is restored
to its pre-effect backup. V33 optionally provisions an independent destination
per member incarnation. This is a fresh-mode fixture, not an automatic
migration. A receiver is a recoverable projection of the destination outcome.

- The effect identifier hashes the complete group binding (namespace, member
  generation, epoch/token, source/membership hashes, commit/read/session and
  result hash). It is independent of transport attempts and fresh nonces.
- The destination authenticates the source message and exact witness
  operation receipt, checks its own durable member fence, and atomically
  writes its mutation log and terminal outcome. A conflicting binding is
  refused; a retry receives the previously committed result. Seal and apply
  linearize in the same transaction domain. Absence is not a terminal outcome.
- A distinct Ed25519 destination pin authenticates the response against the
  entire request, including a fresh receiver nonce. Lookup/seal can recover
  an applied result and original authorization after receiver rollback.
  The local projection, original witness receipt and destination receipt are
  committed together. No destination response means no success/absence/
  exhaustion ACK; bounded delivery claims still require reconciliation.
- Fence ACKs are issued only after the destination and receiver each
  durably install the fence. A delayed operation cannot mutate a destination
  already fenced to another epoch. A lost destination fence reply is
  retried, not bypassed. The witnessed read protocol remains required for
  current-result observations; this is not a cross-store read lease.

The matched cases stop before mutation and after durable mutation but before
the reply, restore identical pending source/receiver observations, retry, and
read the independent destination mutation log (which is never restored).
Both must end with exactly one mutation; the latter must already show one
before retry. The V32 comparison observes two successful local installations
across rollback, **not** two proven external physical effects. Additional
faults cover transactional aborts, seal/apply ordering, lost replies,
partition, stale fencing, signature replay, and concurrent retries. The
scripted Gate exercises the existing 8-task/24-destination flow; no training
or model capability result is implied.

Scope: a trusted, independently retained SQLite destination and witness,
loopback HTTP, cooperative stopped-worker restores. The mutation here is a
transactional fixture log, not arbitrary external API calls, payments,
physical actions, Byzantine operation, or whole-system disaster recovery.
The protocol does not guarantee availability during partitions or undo
effects already committed. Rolling back the destination itself is outside
the tested guarantee; an external service must own an equivalent durable
idempotency/receipt contract for its actual mutation.

```sh
node test/trajectory-group-destination.mjs
node test/trajectory-group-destination.mjs --audit /tmp/destination-audit
```

### V34: fail-closed recovery when the destination itself rolls back

V33's independent destination was the durable effect owner. A restore of that
database may erase both its mutation and outcome history. A retry cannot
infer whether the earlier effect happened. V34 adds an optional independent
monotonic **destination transition guard**, with separately pinned signing
identity and per-member SQLite database. Fresh provisioning only; V33
databases retain their previous behavior.

For every actual destination transition (fence, mutation, or exhaustion
seal), the destination checks the live guard, derives a stable predecessor
and proposed successor digest, and obtains a fresh signed reservation before
writing. The local destination transaction atomically updates the effect or
fence, outcome and successor checkpoint. The guard finalizes exactly that
successor before a success response is signed. No network call runs inside
the local transaction. Signatures bind request identity, fresh nonce and
the exact state; only a first successful reservation enables a write.

Recovery distinguishes these states:

| Guard state | Local checkpoint | Behavior |
| --- | --- | --- |
| Current | Exact current | Normal request / idempotent return |
| Pending | Exact successor | Finalize the observed durable successor; no new mutation |
| Pending | Predecessor or other | Quarantine: cannot infer whether an effect was lost |
| Current | Older/different | Refuse: destination history rolled back |
| Unavailable / invalid signature | Any | Refuse; never manufacture absence, exhaustion or success |

A lost reserve response with a persisted reservation and no successor, an
actual pre-mutation crash, and a restore erasing a post-mutation local
successor all lead to uncertainty. V34 intentionally sacrifices availability
in these ambiguous states (including fences) until an authoritative correct
successor is restored or an operator resolves the incident. Retrying the
reservation, expiring a deadline or assuming absence cannot clear it. No
operator override is implemented here.

A guarded receiver additionally performs a live, authenticated read-only
destination observation before returning its normal proof, rechecks the
local proof, and still requires the existing witnessed authority read.
A restored destination cannot be treated as current just because the receiver
retained a historical signed effect receipt. Previously returned ACKs and
observations cannot be revoked, and this remains a check-time observation,
not a lease.

The matched stopped-worker scenarios restore the same pre-mutation local
checkpoint after a guard reservation, with zero vs one observed mutation
before restore. Both must refuse retry. The V33 control sees two application
transactions separated by a destination restore, and a historical read
accepted after restore; this is not proof of duplicate arbitrary external
physical actions. V34 also tests local durable-successor recovery, rollback
of a finalized transition, real partitions, authentication replay/corruption,
independent members, late operations, bounded delivery claims and fences.

Scope: guard and witness histories/keys remain outside the destination,
receiver and source restore set. The complete database is restored while
workers are stopped. No Byzantine, live partial corruption, all-copy
rollback, cross-store atomicity, or arbitrary external physical exactly-once
guarantee; no model training or inference result.

```sh
node test/trajectory-group-destination-rollback.mjs
node test/trajectory-group-destination-rollback.mjs --audit /tmp/destination-rollback-audit
```

### V35: fixed four-replica destination guard quorum

V34 assumes an independently retained single guard. V35 optionally provisions
four distinct Ed25519 guard identities with a common group genesis binding
the exact replica set. The destination persists the full pinned group,
rather than trusting address/response counts. Every inspect, reserve, and
finish requires **three matching authenticated responses** from distinct
replicas; status, head, and pending successor must match exactly. Each
response is independently request/nonce-bound. There is no two-vote
fallback, dynamic membership, or automatic repair.

Any two three-of-four quorums overlap in at least two replicas. Under the
stated fault budget of at most one replica losing history, at least one
overlap replica retains its monotonic predecessor/reservation journal.
A stale reservation cannot produce a second legitimate quorum. A mere
two-of-four split is not evidence of absence. The V34 destination still
performs its local mutation and checkpoint in one transaction, and returns
success only after a matching finalize quorum. Guarded reads also require
a matching live inspect quorum. Correctness depends on honest destination
and guard operation and retained witness, not a Byzantine protocol.

This is a conservative quorum admission protocol, **not a consensus
implementation**: split reservations/finalizations can remain unresolved,
even if all processes return, and a stale replica is not automatically
caught up. A single unavailable replica can allow progress when the other
three share the same state; if it is lagging and another replica is lost,
progress may stop. No wall-clock availability claim.

The real stopped-worker restore controls include: V34's single guard and
destination restored together (two observed mutations), V35 with one guard
restored together with the destination, and a three-member prior write
quorum with one restored guard plus the untouched lagging fourth replica
(two old vs two new votes, no authorization). A separate **out-of-scope**
two-guard rollback control restores two members of that previous quorum,
leaving three old votes able to reapply. These count actual fixture
mutation transactions across backups, not real-world physical effects.

Other scenarios exercise one/two unavailable or invalid responses, lost
reserve/finish responses, partial commits, reads, sealing, fencing, and
independent destinations. The fault model is a fixed set with at most one
guard history lost in the relevant quorum history, not arbitrary rotating
rollback of replicas, majority loss, or compromised keys. This iteration
adds no model training or capability results.

```sh
node test/trajectory-group-guard-quorum.mjs
node test/trajectory-group-guard-quorum.mjs --audit /tmp/guard-quorum-audit
```

### V36: explicit fixed-membership Guard repair

V35 deliberately did not repair a lagging replica. V36 adds an explicit
`repairDestinationGuard(urls, group, destinationPin, destinationKey, targetIndex)`
operation on newly initialized quorum guards. The guard records its fixed
ordered membership and genesis in a separate SQLite table; legacy V34 and
existing V35 databases still open for ordinary operations but cannot accept
repair without that original durable membership. There is no opportunistic
membership inference, arbitrary overwrite, or automatic repair on dispatch.

The target creates a signed single-use in-memory challenge bound to its
complete local head, pending reservation, and finished history. Each of
the **three other pinned identities** independently signs its full finalized
chain for that challenge, only when its own journal has no pending transition.
The target verifies distinct signatures, challenge/group/genesis/destination
binding, identical chains, and its own exact prefix inside one SQLite write
transaction. It appends only the missing suffix, completing a local pending
reservation only if it exactly matches the first certified successor. A
contradictory reservation, conflicting history, shorter snapshot, incomplete
or split votes, replayed or forged response, or changed target state refuses.
The target does not count itself. A restart invalidates open challenges; a
lost apply reply can be reconciled by a fresh challenge without appending
again. Repair changes guard metadata only, never applies a destination effect.
Normal destination/witness authorization and quorum calls remain necessary.

The certificate is intentionally limited to 48 finished transitions per
guard (bounded full-chain fixture transport), not a compaction/checkpoint
protocol. Larger histories refuse repair, not ordinary guard requests.
No automatic recovery of an unresolved 2/2 split, Byzantine membership
changes, rolling rollback fault tolerance, consensus, election, or bounded
availability is claimed. V35's retained-history and independent Witness
assumptions still apply. Three snapshots are independently request-bound,
not an atomic distributed snapshot; the repaired target may be a historic
prefix if the quorum advances concurrently. Future operations must obtain
a fresh quorum, and monotonic prefix repair never rewinds the target.
The cooperative fixture signs requests with the existing destination key;
no network-facing production authentication/control plane is provided.

Run:
```sh
node test/trajectory-group-guard-repair.mjs
node test/trajectory-group-guard-repair.mjs --audit /tmp/guard-repair-audit
```
The matched lag/second outage test blocks before repair and reads verified
after explicit repair. Tests include actual HTTP/SQLite subprocess faults,
stopped-worker backup restores, replay, split and malformed certificates,
pending conflicts, transaction abort, a lost response and history bounds.
They do not measure model training, inference quality or physical effects.

### V37: paged repair with a durable certified tip

`repairDestinationGuardPage(urls, group, destinationPin, destinationKey,
targetIndex)` repairs at most 32 missing transitions per explicit call;
repeat with a fresh challenge until the signed result reports
`complete: true`. `remaining` is the difference from that page's certified
tip, not a guarantee about a later live head. A fully aligned zero-row
repair is idempotent. The helper does not automatically retry or loop.

Instead of sending three complete histories, every guard scans its ordered
local journal in a SQLite transaction and computes a domain-separated
rolling prefix root, starting at the bound group genesis. It buffers only
the next page. The live target challenge commits to local prefix count,
head and root, pending state, and the previously certified tip if present.
The three other pinned guards independently verify both the target prefix
and the old tip as exact ancestors of their own finalized histories. They
sign the same challenge, page, page-end root and full tip count/head/root.
The target independently verifies the three matching votes, recomputes the
page root, checks any crossed prior tip, and appends only the contiguous
suffix. In one transaction it persists journal, head, pending clearance,
and the latest certified tip plus a readiness bit.

A partial target is quarantined from ordinary inspect/reserve/finish voting
and from voting on another repair until its certified tip is reached.
Another page must preserve or extend the durable tip; a prefix-compatible
but shorter quorum, or a fork after the partial prefix, refuses even if
all three peers agree. Restart or lost response requires a fresh challenge
from the actual durable prefix. A failed anchor write rolls back the page
and head together. Old V36 full-history repair is refused on any replica
that has a V37 anchor, to prevent bypassing the certified-tip contract.
Ordinary V34/V35/V36 operations without a V37 anchor are otherwise unchanged.
The additive anchor table opens V36 databases with durable membership;
older membership-less databases retain no repair path.

This removes V36's 48-total-row repair bound on the new path, not the
cost of history scanning: O(total local history) per vote/challenge,
bounded 32-row wire page, no checkpoint compression or pruning. Each
page needs three other matching peer signatures; a lagging target cannot
count itself, and an unresolved 2/2 split cannot be repaired. Matching
tip signatures are authenticated cooperative guard attestations, not
independent Merkle inclusion proofs or atomic distributed snapshots.
Liveness is not assured under continuing advancement, partition, or
loss of the anchor's storage; the existing independent witness and
retained-history assumptions still apply. The explicit multi-rollback
control tests the retained anchor's refusal, not a general multi-fault
safety guarantee. History-only tests use signed synthetic guard
transitions; the matched recovery test uses actual fixture delivery
and read verification. No physical effects or model results are claimed.

```sh
node test/trajectory-group-guard-repair-page.mjs
node test/trajectory-group-guard-repair-page.mjs --audit /tmp/guard-repair-page-audit
```

### V38: durable rolling-prefix projection

V37 wire challenge/vote, rolling hash domain, pinned membership and durable
tip quarantine stay unchanged. V38 adds a derived `guard_prefix` SQLite
table (ordinal primary key, unique head, rolling root) for guards with
durable membership. A missing table is reconstructed from the authoritative
ordered journal in a single startup transaction, including genesis, pending
and existing V37 anchor consistency. If an existing projection has a missing,
changed or extra entry, or disagrees with the journal/head, startup refuses
instead of silently overwriting. The index has no independent authority.

Every successful normal finish, V36 full repair and V37 page apply appends
the matching prefix root in the same transaction as journal/state/anchor;
a reservation has no finished index entry, and an idempotent finish does
not duplicate one. Startup still performs a full validation (O(history)
rows, indexed comparisons/insertions); ordinary voting and page checking
use tip and ancestor point lookups plus a primary-key range query of at
most 32 entries. Each returned page row is checked against the authoritative
finished journal row and its recomputed root. No full-journal scan occurs
on this new page path after startup. V36's legacy bounded scan is unchanged.

Signed outer page responses include `projectionReads` reporting fetched
prefix and journal result rows during page validation (and prefix tip
lookups during append); this does **not** count internal SQLite B-tree
pages, unrelated metadata rows, startup validation, or wall time. The
scaling control compares identical full-length page requests against
short and long journal tips and checks the actual SQLite range-query plan.
Extra storage is O(history) indexed entries. No history is pruned or
compacted, and no new authenticated Merkle proof is introduced.

The startup and append guarantees assume one cooperative owning process
per guard file and consistent whole-database SQLite restores. In-place
tampering, partial-table corruption or mixed-version concurrent writes
are not a supported fault model. Existing projection/journal inconsistency
is detected on open; ordinary operations also check head/pending versus
the indexed tail. A retained full old snapshot remains an old snapshot,
not magically rollback-resistant; V35–V37 witness/retained-history/anchor
assumptions remain necessary. Missing projection on a membership-bearing
V36/V37 schema is safe to derive; membership-less older files still do not
accept repair. No deployment timing or availability claim follows from
bounded returned-row counts. Tests use real SQLite/HTTP processes, direct
signed synthetic transitions for scaling, and actual fixture delivery for
continued operation after repair; no model training results.

```sh
node test/trajectory-group-guard-prefix-index.mjs
node test/trajectory-group-guard-prefix-index.mjs --audit /tmp/guard-prefix-audit
```

### V39: retain and audit paginated repair certificates

V38 retains a derived index and the latest tip anchor, but not the signed
evidence that justified that anchor. V39 stores the exact signed target
challenge, three distinct pinned peer votes, and the target's pre-apply
pending state for every successful V37 page apply (including an empty
page). A domain-separated hash chain and a target-signed manifest bind
the identity, migrated baseline, exact record count, chain root and
latest anchor. The log insert and manifest update share the existing
SQLite write transaction with journal, prefix, head, pending and anchor.
An aborted write or rejected challenge cannot advance the certificate log;
a lost response after commit does not erase it.

On opening a membership-bearing database, the original V38 full prefix
validation still runs. V39 additionally verifies the manifest, the
ordered certificate chain, each target and peer signature, challenge
state hash (including pending), exact page/end/tip and prior anchor
continuity, and all recorded page transitions against indexed history.
It also checks the final committed anchor and the partial-repair
quarantine. The signed record preserves evidence of the original repair,
not authority for another repair or a destination mutation. Live repair
still requires a fresh challenge with all three other votes. The internal
`repairCertificateAudit()` reports the certified-page count and log root,
baseline and latest anchor; it does not expose credentials.

The additive migration of a V38 (or earlier membership-bearing) schema
creates both the certificate table and the manifest column together.
Existing anchors are explicitly marked as **legacy**: their historical
votes cannot be reconstructed. Migration does not clear an unfinished
anchor or permit earlier repairs to masquerade as certified ones. A
missing table with a retained manifest column (or vice versa), missing
membership with retained group tables, a modified/missing record,
a valid but stale manifest, or a locally consistent journal/anchor fork
contradicting retained votes is rejected on startup. V36 full-chain
repair remains unchanged and is not part of the new certificate log.

This adds O(number of accepted pages) records, each containing at most
three bounded page payloads, and startup signature verification plus
indexed checks for those records. There is no bounded-startup or
compaction claim. The V38 returned-row metric still excludes unrelated
metadata, signatures and storage writes. The log and signature manifest
are in the **same** rollback domain as the guard DB. Whole-database
backup restore, removal of both migration markers (indistinguishable
from a legacy schema), compromised signing keys, concurrent incompatible
writers, or live partial corruption are not prevented by this local
audit. Retained quorum history and the independent witness remain
necessary. The test controls distinguish actual file corruption from
a coherent old backup (which may reopen) and exercise real fixture
delivery after restart; no physical effect or model improvement is
claimed.

```sh
node test/trajectory-group-guard-repair-certificates.mjs
node test/trajectory-group-guard-repair-certificates.mjs --audit /tmp/guard-cert-audit
```

### V40: independent repair-log checkpoint witness

V39's signed manifest, certificates and prefix index all roll back with
the same guard SQLite database. V40 adds an **opt-in** independent
repair-checkpoint witness for each pinned four-Guard group. Explicit
trusted offline enrollment seeds the witness with the four audited V39
manifests (and final page evidence for nonempty logs), then binds each
guard file to the witness public key. Prior history at enrollment is
not retroactively witnessed. No request auto-enrolls, resets, repairs or
replaces the witness; missing local binding or external configuration
and a different pin fail closed. Unconfigured existing protocols remain
unchanged. V36 full-chain repair is disabled in witnessed mode because
it has no V39 page certificate.

A separate SQLite WAL database and process keep the last signed
manifest and page-end checkpoint per guard identity. Before any
authenticated Guard inspect/reserve/finish or page challenge/vote/apply,
the configured guard confirms its exact manifest with the pinned
witness, using fresh nonce-bound signed requests/responses. A locally
committed page is not acknowledged as repaired until its new manifest
has been witnessed. The witness validates the target and all three
peer signatures, challenge state hash including pending, group,
destination, genesis, prior anchor, page-end continuity, and exact
next certificate count/root; it advances the per-target checkpoint
atomically with compare-and-set. A local durable manifest exactly one
page ahead can reconcile using the retained original record. Old,
same-count forked, or multi-page-ahead manifests cannot be used to
obtain a vote. Calls on each configured guard serialize across the
network/local/network phases; no SQLite transaction is held across
network I/O.

There is no distributed atomic transaction: local page commit happens
before witness advance, and only then may the response be returned.
A lost witness reply is recovered with a fresh confirmation, and a crash
before witness persistence can reconcile the single durable page on
restart. If both the unacknowledged local page and its not-yet-written
witness checkpoint are lost, the old manifest can still be current; no
successful repair acknowledgement or subsequent authorized vote was
issued for that page. If both independently stored histories revert
coherently, an old witnessed state can also be accepted. These are
explicit negative controls, not guarantees. The witness records the
repair-log lineage, not every ordinary journal transition; rollback of
ordinary history with an identical manifest remains subject to V35–V39
quorum and original destination witness assumptions. A stale guard
whose independent checkpoint survives requires restoration of matching
durable history; there is no automatic rewind, skip or re-enrollment.

The new witness is per-destination/group, independent of the existing
Source/Destination epoch/effect witness. An unavailable repair witness
blocks all configured guards using it; no majority bypass. Rollback
and outage controls use real SQLite files, actual separate loopback
HTTP processes, and fixture delivery/read checks. A retained witness
and pinned configuration/key, one cooperative owner per guard, and
valid original peer history are required. The test-only raw audit
endpoints and fault injections are not current-read authority. This
is not arbitrary distributed exactly-once, an independent full-log
archive, authenticated physical effects, or proof of safety after
compromise of keys or witness storage. Ordinary operations add a
witness confirmation RPC, and page apply adds confirmation and bounded
single-page advance (plus recovery confirmation after loss); no latency,
throughput, or bounded-startup improvement is claimed. No model is run.

```sh
node test/trajectory-group-guard-repair-witness.mjs
node test/trajectory-group-guard-repair-witness.mjs --audit /tmp/guard-repair-witness-audit
```

The opt-in managed Group Runner mode (`repairWitnessed:true`) also
provisions three independent repair witnesses per episode. After the
bootstrap fences complete, it confirms one real signed **empty** repair
page on replica 3 per destination, before activation. It reopens both
guards and witnesses for the actual gate/dispatch path, and at terminal
state checks every replica's local certificate count/root against the
independent witness. Empty pages intentionally avoid changing the
ordinary guard transition counts or business effects. Use the separate
fault suite for nonempty page/recovery tests. The scripted runner
does not evaluate a trained model.

```sh
node test/trajectory-group-guard-repair-witness-runner.mjs
node test/trajectory-group-guard-repair-witness-runner.mjs --audit /tmp/guard-repair-witness-runner-audit
```

### V41: repair witness pre-admission (opt-in)

V40's independent checkpoint closes rollback of acknowledged repair pages.
It still permits the old manifest after a locally committed page is lost
*before* the witness sees its successor. V41 adds an explicit prepared
witness mode, provisioned with `prepared:true` at trusted enrollment and
bound to the Guard's durable configuration. The managed Group Runner uses
`repairWitnessed:true, repairPrepared:true`. Existing V40 fixtures remain
in V40 mode; there is no automatic upgrade/reset or mixed-mode fallback.

1. A live authenticated challenge and all three pinned other-Guard votes
   establish the exact next page, pre-state (prefix, pending and anchor),
   and deterministic target-signed successor manifest.
2. The independent witness atomically persists that exact manifest and
   record in its per-target pending table **before** any local mutation.
   The signed prepare receipt binds the request nonce and successor.
   Once prepared, confirmation of the predecessor cannot authorize
   inspection, ordinary reservation/finish, or another repair vote.
3. The Guard rechecks the exact candidate inside the local transaction,
   then atomically writes journal, prefix, anchor and certificate. Only
   the prepared successor can finalize; witness advancement and deletion
   of its pending record share a transaction. Only then is a repair ACK
   observable.
4. A lost prepare response, process death, or local transaction abort
   leaves an unresolved intent. With the original signed challenge and
   votes, an explicit retry may resume the *same* prepared page if its
   exact local pre-state still exists. Resume cannot create a new intent.
   If its exact successor is locally durable, ordinary confirmation
   reconciles it without replaying the repair. No ordinary vote at a
   restored predecessor or automatic cancellation/timeout is permitted.
   A finalized successor cannot be reapplied at a restored predecessor.

The safety assumption remains one serialized compatible Guard writer per
identity and an independently retained witness; the prepared repair is
bookkeeping, not authority to repeat a destination mutation. If the
original certificate is unavailable and the successor is not durable,
the target stays blocked (no automatic certificate retrieval). Restore
the matching successor or retain and explicitly retry the exact original
certificate. Independent witness rollback can erase the reservation;
coherent rollback of both domains remains outside the guarantee. Loss
of ordinary non-repair history sharing the same manifest, key compromise,
arbitrary physical effects and incompatible writers remain outside scope.
A partition blocks the affected Guard rather than producing an ACK.
No throughput, production deployment, or model-quality claim is made.

Tests: `node test/trajectory-group-guard-repair-prepared.mjs` runs actual
HTTP/SQLite process deaths, backups, exact recovery and matched V40 control.
`node test/trajectory-group-guard-repair-prepared-runner.mjs` runs eight
scripted Gate episodes across three destinations, reopens Guards and
witnesses, and checks all terminal manifests and absence of pending intent.

### V42: caller-stateless prepared page recovery

V41 requires the original challenge and three votes to resume an unresolved
prepared page. V42 uses the already durable exact certificate stored at the
independent prepared witness. The Destination can send an authenticated,
certificate-free `repair-page-recover` request. This is available only in
prepared witness mode and does **not** authorize new repairs or business
effects.

- If the local manifest is already settled (including reconciliation of a
  durable successor), the response is `settled`, not a new repair ACK.
- Otherwise, the Guard signs a fresh retrieval request binding its identity,
  witness pin, nonce, and exact predecessor manifest. Only that target's
  still-pending successor and record may be returned, in a dedicated signed
  response domain. Retrieval is read-only and bounded to 32 KiB.
- The Guard recomputes the next certificate using its actual local prefix,
  pending state, anchor and the original three peer signatures. The
  recomputed signed successor and record must equal the retrieved proof.
  Retrieval alone is not a permit: request a fresh exact `resume`, then
  recheck and atomically apply using the existing page transaction. ACK only
  after witness finalization. The Destination never receives the retrieved
  certificate in the recovery response.
- A restored, different pre-state with the same predecessor manifest stays
  blocked. If the Witness has already finalized and the local predecessor
  was restored, retrieval refuses; no replacement record can be created.
  Lost/replayed/corrupted responses, foreign targets, partition and local
  abort fail closed. Concurrent calls serialize; repeated recovery with no
  pending reservation returns `settled` without claiming another repair.

The V41 witness database/configuration is reused without a schema migration.
No automatic enrollment, background recovery, cancellation, or witness
quorum is added. An authorized explicit recovery request is required.
The independent witness must retain the intent or finalized checkpoint.
Coherent rollback, incompatible writers, ordinary journal rollback with
identical manifest and unrestricted external exactly-once remain outside
the guarantee. A witness partition still blocks. Loopback fixture protocol
only; no production or model-quality claim.

Run `node test/trajectory-group-guard-repair-recovered.mjs` for fault
coverage and `node test/trajectory-group-guard-repair-recovered-runner.mjs`
for the managed Gate entry point (`repairRecovered:true` requires
`repairPrepared:true, repairWitnessed:true`). The latter deliberately
loses the prepare ACK, kills/reopens each target Guard, and invokes recovery
without retaining the challenge or votes.

### V43: witnessed recovery readiness (diagnostic; not an effect permit)

V42's `settled` acknowledges only the current repair certificate manifest
(or finalization of a previously durable successor). It can occur before a
repair ever started, with a partially repaired/quarantined replica, with
an ordinary pending transition, or with a replica behind its three peers.
Ordinary journal transitions do not change the repair manifest.

Prepared mode adds an explicitly authenticated `repair-page-status`
operation. The Guard serializes a **read-only** fresh Witness confirm
(no advance, resume, retrieve, or prepare) with one local transaction
checking the indexed journal tail, pending transition and durable anchor.
Only exact confirmed manifests expose the bounded, signed tip, anchor,
pending bit and manifest hash. Unconfirmed replies expose none of these
fields. The distinct response domain, request hash/fresh nonce, target pin,
group hash and Destination identity are checked by the client. A legacy
Guard cannot return a valid V43 status.

`checkGuardRepairReadiness` queries the target and all three other pinned
replicas, each with a fresh nonce. It requires all four individually eligible
(no pending transition and no partial anchor) and identical full indexed
tips (count, head and rolling root), refuses unavailable/uncertain targets
or peers and distinguishes local partial/pending state from disagreement.
`aligned` is a conservative diagnostic snapshot, not a linearizable
distributed read, a lease, knowledge of the Destination's physical effect,
or permission to execute. The actual Destination also exposes a local operator
diagnostic that compares its durable head before/after the probes and requires
the same head as the aligned replicas before returning `ready`. Four restored
old Guard snapshots can agree while the retained Destination differs; this
operator diagnostic refuses that case. Matching rollback of all of those
databases can still evade detection for ordinary transitions. Existing live
quorum/witness/effect checks remain
mandatory. A group can make progress with three eligible replicas despite
this four-member diagnostic refusing alignment. Coherent rollback of the
retained witness and local history, compromised keys and concurrent external
writers remain outside the fault model. No new database schema, automatic
repair, retry, cancellation, or re-enrollment is introduced.

Run `node test/trajectory-group-guard-repair-readiness.mjs --audit /tmp/readiness`
for actual HTTP/SQLite fault scenes and paired `settled` controls.
`node test/trajectory-group-guard-repair-readiness-runner.mjs` extends
the V42 scripted gate with a refused diagnostic before exact recovery and
an aligned diagnostic afterward, before activating the group. This is
harness behavior, not model inference or training performance.

### V44: bounded durable exact prepared-page recovery jobs

An operator explicitly enrolls a single prepared repair intent with
`enqueueRepairJob(target)` on a Destination whose separate job DB has
been explicitly initialized with the fixed group and Destination pins.
Enrollment performs fresh read-only Witness retrieval through the target,
revalidates the exact live prefix/anchor and three-peer certificate, and
returns a target-signed ticket containing the predecessor and successor
manifest hashes (no raw certificate). No pending exact intent means no
ticket; the method never prepares a page. Newly enrolling a ticket after
the local successor has already been committed is not supported: use the
existing V42 reconciliation in that case. The retained job ID hashes the
signed ticket and duplicate enrollment while the exact intent is pending
is idempotent.

`repair-page-recover-exact` requires the original signed ticket and a
fresh Destination-signed request. The current local manifest must be its
exact predecessor (retrieve, validate, resume and apply the same prepared
proof) or its exact successor (confirm or finalize only that successor).
A later pending page or another manifest is not repairable by the old
ticket. This is stricter than V42's generic operator recovery, which
intentionally recovers whichever exact pending intent matches the current
predecessor. The ticket is not a mutation permit, lease, or certificate.

The separate SQLite job DB durably claims attempts before network I/O;
three claims maximum per ticket, expired lease recovery with persisted
backoff, owner/lease/expiry checked transactionally on settlement. No
transaction covers network I/O. The only settlement path is the trusted
local Destination operator: independently verifies the exact signed
recovery reply, then uses V43 readiness with the expected successor hash
bound to the target's fresh observation. A new successor cannot satisfy a
previous job. `ready-at-check` is a historical observation, not a promise
of current readiness. `partial-at-check` records one witnessed page but
not readiness, and never initiates the next page. An unknown outcome at
the retry limit is `budget-unknown` (possibly already applied), not a
proof of failure, rollback, no mutation, or cancellation. Terminal rows
are retained and not automatically retried. A lease expiry only fences
job settlement; an in-flight network request may still finish the exact
prepared page. No new reservations or automatic subsequent page repairs.
No external HTTP job settlement API is added. The job DB is trusted
retained local coordination state, not a new independent replicated
witness; its rollback/corruption, coherent witness/Guard rollback,
compromised keys, and external physical exactly-once remain outside scope.
The existing live effect authorization is unchanged.

Run `node test/trajectory-group-guard-recovery-jobs.mjs --audit /tmp/recovery-jobs`
for actual crash/restart, lost reply, stale owner, bounded partition,
partial page, old-ticket/new-intent, replay and real delivery cases.
`node test/trajectory-group-guard-recovery-jobs-runner.mjs` enrolls each
already-prepared page in a retained job DB, restarts the target and
Destination, loses the first exact reply after confirmation, and retries
to an authenticated current readiness observation before activation.
The scripted policy and gate are not model training or quality evidence.

### V45: read-only reconciliation after the recovery budget

For an explicitly selected V44 `budget-unknown` job, a trusted local
operator may call `reconcileRepairJobOnce(id, owner)`. The original job
and its three consumed recovery claims remain unchanged. A separate
additive SQLite reconciliation ledger (also on reopening a V44 job DB)
persists at most two claims, with independent lease IDs, owner/expiry
fencing, and persisted backoff. No transaction is held across I/O.
Jobs that are pending, already ready/partial, or unknown to this
Destination are ineligible. The same exact target-signed ticket is
revalidated on each claim; duplicate calls cannot reset either budget.

The reconciler sends only V43 read-only, nonce-bound signed status
requests. It checks the original successor manifest, all four eligible
matching Guard tips, and the retained Destination head before and after
the observations. It does not retrieve, prepare, resume, apply or finalize
a repair, even if the target's local successor is durable but the
Witness still holds a pending intent. Results are historical:
`ready-after-reconcile` denotes exact readiness at observation;
`partial-after-reconcile` denotes the exact witnessed partial page,
not group readiness; `reconcile-unknown` means neither could be
established within budget. Pending/unconfirmed, superseded, unavailable,
or authentication-failed evidence cannot establish success or failure.
A replayed observation cannot settle a new claim, and an expired worker
cannot settle even after an affirmative observation. A terminal result
is retained; no automatic fresh checks or additional recovery claims.
Audit through `recoveryReconcileAudit(id)` alongside the unchanged
`recoveryJobAudit(id)`. No external settlement HTTP endpoint or
business mutation permit is added. Reconciliation writes only the job
ledger/clock; Guard and Witness status requests are read-only. The
trusted retained job DB and existing V44 threat boundaries still apply.

Run `node test/trajectory-group-guard-recovery-reconcile.mjs --audit /tmp/reconcile`
for paired last-claim process deaths before application and after
confirmation, unconfirmed local successor, superseded manifest, signed
status replay/corruption, expired observation, exhausted lease, partial
page, peer partition, additive V44 schema reopening, and an actual
delivery control. The managed runner with `repairReconcile:true` loses
the first two recovery requests before execution and the last response
after confirmation, reopens the Destination, and explicitly reconciles
before activation. These tests exercise harness behavior, not model
training/inference gains.

### V46: explicitly fixed-goal continuation of a witnessed partial repair

V37/V45 generic pagination intentionally permits a later larger
three-peer tip as long as it contains the durable earlier anchor. That
is appropriate for an operator who wants to track the latest tip, but
not when a particular repair goal must remain fixed.

For a prepared-mode Guard whose already-witnessed repair is partial,
an explicit local operator can call
`continueDestinationGuardPageFixed(urls, group, destinationPin, key, target, {manifestHash, anchor})`
once per page. Obtain both values from a fresh authenticated V43 partial
status observation. Retain the original anchor (count, head, rolling
root) for the full operator-directed continuation. After each confirmed
partial page, use its newly confirmed manifest hash, **only if the anchor
still exactly matches**; never refresh the goal to a different anchor.
This is not a durable whole-campaign scheduler. It does not initialize a
repair or issue multiple pages automatically.

The separately signed fixed-challenge request names the current exact
manifest and original anchor. The target checks the local partial
prefix and a fresh Witness **confirm**, never sync/finalize, before
issuing a single-use signed challenge containing `fixedManifest`. The
three other pinned Guard votes must certify the exact original full
tip, not a newer tip that merely contains the old anchor. The
page verifier, target certificate append/reopen validation and
independent Witness successor check enforce the fixed predecessor and
anchor. The existing bounded 32-row payload and prepared-intent protocol
remain in use. The Witness receives the original signed challenge, not
a caller assertion about the goal. Legacy records keep their wire shape
and remain valid; no schema migration. Old manifest/target or completed
goal refuses. A restarted process cannot reuse a live challenge. If
the exact intent has been prepared but its ACK was lost, explicitly
use V42/V44 exact recovery, never issue a new page from unconfirmed
state; V45 read-only reconciliation still requires Destination readiness.
Generic repair remains a distinct operator action and can explicitly
advance a goal; incompatible writers and coherent trust-domain rollback
remain outside scope. If peers have advanced beyond the fixed goal,
fixed continuation conservatively blocks rather than following them.
A completed page is not a business effect permit or a future read lease.

`node test/trajectory-group-guard-repair-fixed.mjs --audit /tmp/fixed-pages`
covers a three-page chain, exact manifest/goal and process restart,
matched generic tip extension, independent Witness rejection of genuine
signed extended votes and wrong predecessor, prepared ACK loss,
unconfirmed local successor, rollback, and 17 actual separately admitted
business epochs with more than one page of Guard history. The test
asserts reads remain blocked when a partial target and another member
are unavailable to the 3-of-4 quorum, and recovery restores an independently verified read without another
business effect. The synthetic long-chain cases exercise the repair
protocol, not model training or real production throughput.

### V47: durable exact fixed-page intent before initial application

V46 provides a single fixed continuation but an operator who loses its
response may not know the exact successor to recover. V47 separates
preview from application. `previewFixedGuardIntent(urls, group,
destinationPin, key, target, goal)` obtains the live fixed challenge,
all three original votes, and a target-signed V44-compatible ticket
naming the predecessor and deterministic successor manifest. The
preview confirms the current Witness checkpoint without preparing it,
updating the Guard journal, or issuing a business permit. It is not a
reservation; a later challenge or concurrent repair may supersede it.

An operator opens a separate retained SQLite database with
`openFixedGuardIntents(path, group, destinationPin)`, calls
`enqueue(intent)`, then explicitly calls `run(id, urls, key)`. The
database pins the group and destination; one immutable intent per
target/predecessor, with duplicate enrollment idempotent and distinct
intent rejected. The caller must retain the database. The initial
claim is persisted before any network I/O: only claim one may send
`repair-page-apply-ticket`. The target recomputes the exact signed
successor from the original live challenge and votes, compares the
entire signed ticket, confirms the Witness, prepares, applies and
finalizes the exact candidate. Preview does not make a later stale
challenge live again.

Claims two and three can only use V44 exact recovery; they cannot
issue a fresh challenge, prepare a new successor, or adopt a different
intent for the same predecessor. Every invocation consumes its claim
durably even if a process dies before transmitting. The caller then
checks fresh authenticated status against the expected exact manifest
and original anchor. A successful historical observation is
`page-confirmed`, including a still-partial chain, not whole-group
readiness. Superseded or unavailable evidence is unknown, even if the
original application once succeeded. After three consumed claims the
ledger is `budget-unknown`, never proof of absence or exhaustion of a
business delivery. A stale concurrent settlement cannot overwrite a
newer claim. This conservative explicit interface does not schedule
jobs, lease workers, retry initial apply, automatically reconcile
unknown, or run a complete campaign. The caller should serialize
requests; concurrent claims may unnecessarily spend the budget, but
cannot authorize a different page. Coherent rollback of the caller DB,
trusted signer compromise and bypass via a separately authorized
generic repair are outside the guarantee.

`node test/trajectory-group-guard-fixed-intents.mjs --audit /tmp/intents`
uses independent target/peer/Witness processes and a retained caller
ledger. It tests matched caller/target/Witness hard-death cases before
and after prepare persistence, confirmed and unconfirmed successor,
lost reply, parallel-authorized different successor, superseded
successor, foreign/tampered identity, and independent real scripted
delivery across 17 epochs. It measures protocol behavior, not model
inference or training improvement.

### V48: bounded durable fixed-goal multi-page campaign

The V47 caller ledger now supports an explicitly enrolled campaign:
`enrollCampaign(urls, key, target, {manifestHash, anchor}, pageLimit)`
on the same `openFixedGuardIntents` instance. Enrollment checks fresh
authenticated partial status for the selected target and exact original
anchor and starting manifest. It retains the starting prefix and
manifest, immutable anchor and page limit (1–8, sufficient for the
observed remaining rows at 32 rows/page). A duplicate enrollment is
idempotent, not a new authorization. Different budgets for the same
start and overlapping active campaigns on one target are refused.
V47 databases reopen with additive tables; no old job is reset.

An explicit `runCampaign(id, urls, key)` invocation performs **one**
bounded step:
- If no active page, consume one of at most two durable preview claims
  for that page before network I/O. Get a V47 fixed preview for the exact
  expected manifest and original anchor. Verify target identity, signed
  predecessor, prefix and anchor; register the exact ticket, challenge,
  votes and campaign page link atomically, with no remote mutation.
- If a page is registered, consume a V47 apply/recovery claim; only
  the first may initially apply, at most two further exact recoveries.
  The existing V47 ledger's unique target/predecessor rule is retained;
  an independently enrolled V47 job is never adopted by the campaign.
- Advance the durable page cursor only after fresh authenticated status
  identifies the exact successor **and exact signed page-end tip**.
  Page terminal and campaign cursor are committed in the same caller
  SQLite transaction. Prefix, predecessor and original anchor are
  rechecked on settlement. Another repair or later ordinary journal
  tip with an unchanged repair manifest is not equivalent.
- Stop at the explicitly selected goal (`goal-confirmed`) or
  `budget-unknown`. A failed/exhausted preview, uncertain page, newer
  peer tip, partition, or foreign competing intent cannot authorize a
  new goal. Completed/unknown campaigns do not restart; their page
  identities and claim counts remain auditable.

A retained campaign has at most 8 pages, 16 preview claims and 24
apply/recovery claims; each invocation is explicit, and consuming a
claim before a client crash never refunds it. Preview registration
uses an ordinal/attempt CAS; stale claims cannot overwrite a newer
cursor. A crash after remote confirmation but before local settlement
recovers only the exact retained intent. It may conservatively fail
if a preview challenge became stale or history superseded an observation.
V48 itself has no automatic scheduling, worker lease, group readiness proof
or business effect permit. V49 below adds durable caller leases for
concurrent campaign calls (not standalone V47 jobs). Coherent rollback of the retained
caller DB, signer compromise, or independently authorized repair
outside this ledger remain outside the guarantee.

`node test/trajectory-group-guard-fixed-campaign.mjs --audit /tmp/campaign`
covers two-page continuity with caller restart, preview death, paired
before/after Witness prepare deaths, remote confirmation before local
settlement death, newer goal between pages, preexisting independent
job, competing successor, unchanged manifest with later journal tip,
binding/budget/empty V47 schema migration, and real independently
admitted 17-epoch business delivery with no duplicate on repeat.
All tests exercise deterministic harness protocol, not model training.

### V49: durable fenced campaign-step leases

The same explicit campaign interface now serializes claims across cooperating
processes that open the **same retained SQLite database**. Additive tables
retain the clock configuration and high-water mark, each campaign's active
lease/backoff, and immutable attempt identity (phase, page ordinal, claim,
owner, expiry) with a terminal outcome. Stop all older V47/V48 clients
before opening a V49 ledger; a mixed-version client is not fenced by this
local protocol. Pending V48 preview/page claims remain consumed and their
exact tickets are retained; old claims have no retroactive attempt record.

`openFixedGuardIntents(path, group, destinationPin)` uses wall time with a
persisted nondecreasing high-water mark and 30-second leases. Optional
`{clock:'manual',leaseMs:10000}` is for deterministic fixture testing and
must be identical on every open of that database. Manual clock only moves
forward via `advanceClock(ms)`; wall mode cannot be advanced by that API.
A wall-clock regression can delay expiry until the clock catches up.

- Claim and lease registration share one caller SQLite transaction before
  RPC. A live lease returns `busy` with `nextAt`; expired attempts are
  marked expired and do not refund any preview/apply/recovery claim.
- Unknown or expired attempts retain a bounded 100ms × attempt ordinal
  backoff (`backoff`, `nextAt`). Successful previews and page confirmations
  release immediately. An expired last claim becomes `budget-unknown`,
  never evidence of absence. No autonomous scheduling or renewals.
- Both preview registration and exact page/goal settlement must hold the
  same live lease; check owner, phase, ordinal, claim and expiry against
  the durable attempt. Late results are `stale-lease`, not a cursor update.
  Job/campaign state and attempt settlement are atomic in SQLite.
- Standalone `run(id,urls,key)` rejects campaign-linked page jobs as
  `campaign-owned` (even if independently re-enqueued). The V47 standalone
  API remains unchanged for unlinked jobs.
- `auditLease(id)` exposes the persisted clock/next time, live claim and
  outcomes without issuing remote requests; original campaign audit is
  unchanged. The V48 maximum 2 preview + 3 apply/recovery claims per page
  and at most 8 pages still apply.

This is caller-side fencing, not cancellation of an in-flight remote RPC.
An old worker may still complete the exact signed remote intent after lease
expiry, or a delayed preview can invalidate a live challenge; an exact
recovery can observe only the registered successor and signed page-end,
and an expired worker cannot settle or authorize another local page.
Availability can be lost conservatively on the final claim or on a stale
challenge. Independent ledgers, coherent rollback, untrusted/manual clock
control, mixed-version clients, or other separately authorized protocol
callers are outside the guarantee. Goal confirmation is historical
evidence and not current group readiness or an effect permit.

`node test/trajectory-group-guard-campaign-leases.mjs --audit /tmp/leases`
uses two independent caller subprocesses with the same SQLite ledger,
controlled delayed signed replies, an independent Witness and hard kills.
It tests live contention without claim consumption, persisted backoff,
expired valid preview/status replies, direct page-run bypass, death after
prepare, final claim and preview expiry, and migration with a retained
pending V48 ticket. These are protocol fixture results, not model gains.

### V50: read-only reconciliation of an exhausted exact campaign page

An explicit `enrollCampaignReconcile(campaignId)` is eligible only
when the original campaign is sealed as `budget-unknown`, its exact
linked active page has consumed all three original apply/recovery
claims and no original lease is active. Preview-only exhaustion,
completed/active campaigns or missing/foreign page identities are
ineligible. The local ledger freezes the exact registered ticket and
a digest of the original campaign, all linked page records, scheduler
and claim history. It cannot adopt a new successor or update that
digest. Additive V49 migration does not alter the original records.

`runCampaignReconcile(id, urls, key)` consumes at most two *separate*
read-only claims in an additive SQLite table, with the persisted V49
clock, per-attempt owner/lease, bounded backoff and expiry fencing.
Only one fresh nonce-bound signed `repair-page-status` is requested on
the exact pinned target per claim. The request nonce is the durable
attempt ID. No preview, prepare, recover, apply, finalize or new
campaign is performed. A pending Witness is not advanced; denial,
partition, absence, different successor, later ordinary journal tip,
replay, malformed authentication and expired replies do not prove
completion.

A successful observation must identify the exact signed successor,
the exact certificate page-end tip and the original fixed anchor.
The outcome is `goal-observed` if the signed page-end equals the
original goal, or `page-observed` if the page remains partial. Otherwise
after two consumed claims it is `reconcile-unknown`, not proof of
absence. Even a successful historical observation does NOT change the
original `budget-unknown` status, cursor, original claims or next-page
eligibility. The request and signed response are retained only on
successful settlement; `auditCampaignReconcile(id)` revalidates both
signatures, request hash, pinned identity, exact receipt nonce and
the original ledger fingerprint. Terminal run/enrollment also verify
retained evidence. No private key is persisted by this API.

Read-only reconciliation is historical evidence at that check, not a
fresh quorum/Destination readiness proof or a current effect permit.
Caller database rollback, mixed-version writers, signer compromise,
or a separately authorized remote repair remain outside scope.

`node test/trajectory-group-guard-campaign-reconcile.mjs --audit /tmp/reconcile`
runs real signed HTTP status observations with independent caller
processes and SQLite files. It distinguishes lost goal and partial
page confirmations from unprepared, still-unconfirmed, different,
superseded-tip or unauthenticated results; covers concurrent expiry,
final read expiry, hard caller death, preview ineligibility, additive
migration and corrupted retained evidence/original ledger. Original
claim records and remote state are compared before and after every
reconciliation; there is no model capability claim.

### V51: independent, signed fixed-goal readiness observation

V50 `goal-observed` is a historical exact receipt, not readiness.
`campaignGoalProof(id)` exports the **intact** V50 goal confirmation
(including the exact target ticket and three signed page votes,
original campaign and ledger fingerprint, nonce-bound signed status
request and response). Partial, unknown, altered and unreconciled
records cannot export a goal proof. The local ledger is rechecked
before and after a V51 request; no row, original budget, or cursor is
promoted or re-opened.

`checkCampaignReadiness(id,destinationUrl,key)` issues a fresh,
authenticated diagnostic request to the independently retained
Destination, not to the caller's cached head. The Destination
verifies the fixed target ticket, challenge, votes, and historical
Guard status (exact successor, anchor and page-end); it then reads
its actual retained head and group binding before **two rounds** of
parallel signed read-only status checks from all four distinct
Guard identities. Each of the eight fresh nonce values is bound to
the exact Destination request hash, round and replica index.

Success requires all four Guards eligible without pending transition,
every full tip (count, head, root) equal to the original goal,
the target's exact manifest and anchor still matching the V50
receipt, both rounds agreeing on every signed state and Destination
head/group unchanged and equal to that goal. The independent
Destination signs the complete response with eight authenticated
Guard receipts, actual before/after observations, and request hash.
The caller validates the signature, each Guard signature and nonce,
and all alignment conditions independently. A successful response
can be verified offline as historical evidence; a replay against
a new request is not fresh. A signed refusal is a diagnostic, not
proof of absence; malformed/missing replies are unconfirmed.
The bounded explicit request does not schedule attempts or persist
a new readiness permit. It never changes V50 claims and never
calls preview, prepare, recover, apply or finalize.

The fixture caller already holds the Destination identity key for
Guard status requests. V51 separates the Destination process and DB,
not its signing authority from a malicious privileged caller; such a
caller could forge the outer before/after attestation but not the
four independently pinned Guard signatures. A separate independently
provisioned readiness signer would be needed for that stronger boundary.
The caller's original ledger fingerprint is a local binding, not a
separate remotely witnessed log; the Destination independently verifies
the signed remote evidence rather than claiming to know its local
claim history. Two sampled rounds and matching endpoints do not
establish a linearizable snapshot, lease or future permission: changes
between observations, coherent rollback and signer compromise are
outside this diagnostic. `ready-at-check` is not accepted by the
mutation/effect path. A historically valid old proof can remain valid
offline while the fresh check correctly refuses readiness.

`node test/trajectory-group-guard-campaign-readiness.mjs --audit /tmp/readiness`
exercises a real 17-epoch admitted delivery fixture with a V50 lost
status goal confirmation, plus a separate partial-history fixture.
Tests include independently verified two-round signed evidence,
re-signed invalid Guard round/identity data, request replay,
foreign and corrupt proof, peer partition/corruption/replay,
peer change between rounds, actual Destination rollback and
mid-probe retained-head change, later exact-target tip, original
ledger change during a delayed reply, reopen and idempotent repeat
delivery. No model gain or production availability is claimed.

### V52: separately pinned readiness signer

V51 used the Destination request key for both Guard requests and outer
readiness attestations. V52 separates these roles: a distinct Ed25519
identity signs the outer attestation only. Its pin cannot match the ID
or public key of the Destination, any of the four Guards, or (at
Destination enrollment) the retained admission Witness.

For a new Destination, pass readinessPin to initializeGroupDestination.
For an existing stopped Destination, explicitly invoke
enrollDestinationReadiness(path,group,destinationPin,readinessPin).
After initializing a fixed-intent ledger, explicitly invoke
enrollFixedReadinessPin(path,group,destinationPin,readinessPin).
Both enrollment calls bind the trusted pin to the existing group and
Destination, persist public data atomically, permit identical
re-enrollment and reject substitution. No RPC, ordinary open or
response automatically discovers or enrolls a trust root.
Open the Destination with readinessPin and readinessKey (private key
in the trusted process only); open the fixed client with readinessPin
and its normal clock configuration. Missing configuration disables
readiness but does not change existing business/repair operations.
Configured mismatch refuses open; retained-pin loss or corruption
fails closed at observation. No private readiness key is stored in SQLite.

V2 request/response signature domains bind the pinned signer to the
exact request. V51 signatures are not accepted as V52; no fallback.
The caller uses the old request key for authenticated Guard queries,
while its verifier accepts only the independently provisioned public
readiness key. The regression fixture obtains eight genuine Guard
status receipts for a fresh forged request while Destination is rolled
back, and signs a lying head attestation with the request key. V52
rejects; a test-only signing oracle confirms that the payload otherwise
satisfies the Guard and shape checks. Historical V50 claims and
business mutations remain unchanged.

This is a key-separation boundary, not protection from OS-level access
to the Destination worker, its signing key or trusted provisioning.
The disposable fixture orchestrator holds test keys; caller workers
receive only the public pin and existing request key. Coherent
rollback, key compromise, trusted configuration replacement, rotation,
linearizable snapshots and future effect permits remain outside scope.

### V53: evidence-aware fast/slow routing pilot

Run `node test/trajectory-evidence-routing.mjs`. This is an isolated
scripted-policy experiment on the V52 source tree, not a trained CUA or
an integration of the remote Witness path. No production mode is changed.
All four arms (always slow, always fast, confidence threshold 0.75,
evidence-aware) receive the same frozen decision state and scripted
proposals and run the existing V20 transactional semantic CAS and V21
receiver-side fenced outbox. Independent fixture checks verify the
committed and delivered result. The external permission flag is checked
independently of routing. No router can authorize an effect.

Only current observation/plan binding, prior failed attempt count,
publication status, confidence and proposal metadata enter routing.
No future source changes, oracle labels, arithmetic answer or slow
proposal enter the router. The confidence threshold was predeclared;
three separate calibration controls check it, not tune it on heldout.
Twenty-two deliberately constructed cases cover valid reuse, stale
version/snapshot, pending data, wrong receipt, arithmetic mistakes,
low-confidence correct fast/high-confidence wrong fast, wrong slow,
prior failure, invalid plan, missing authorization, budget exhaustion,
missing response, post-route/post-commit publication, dropped delivery,
and retry idempotence. Later publication is invisible at decision time.

The four arms report actual correct *acknowledged delivery*, rejection,
unconfirmed dispatch, paired gains/losses, fast/slow calls and duplicate
effects. Every current result is checked separately from the router;
the receiver transaction prevents repeated effects. A lost dispatch is
not labeled as a proven failure. A blocked slow budget never silently
falls back to a disallowed proposal. This small curated cohort tests the
mechanism only, not general model accuracy or latency. Call counts
are not GPU time; any cost ratio is hypothetical. V53 does not exercise
remote Witness admission, distributed fault tolerance, real model
inference, hidden state distillation, or calibrated confidence.

A separate 256-seed random escalation replay selects an equal number of
slow calls from budget-eligible frozen scenarios, using hashes of fixed
seed/scenario IDs, never labels. Zero-budget cases keep the evidence
arm's choice. It selects previously executed fast/slow outcomes rather
than claiming additional task rollouts. Report rescued and regressed
decisions separately; acknowledged deferral is counted separately
from completed computation. Random replay is descriptive, not an
independent significance test on natural tasks.

### V54: routed proposals through independent admission and effects

Run `node test/trajectory-witness-routing.mjs`. V54 retains the V53
routing decisions but exercises actual independent loopback workers:
Source, Dispatcher, admission Witness, two Receivers, two Destination
apply-or-return stores, and four independent Guards per Destination
(15 processes per arm). The existing V31/V32 signing, commit intent,
receiver-side effect admission and V35 quorum protocols remain in
control. Each arm starts with its own fixture; each scenario publishes
a fresh epoch (no earlier current result can be reused by the next
scenario). Explicit faults occur at identical scenario boundaries.
The proposal contains no permit, no implicit arithmetic correction and
no ability to construct a receipt. The orchestrator uses an actual read
receipt, current group admission, duplicate commit replay, destination
mutation counts and both witness-verified result reads. Late publication,
pre-commit race, lost ACK, Witness outage/restart and no authorization
are checked at the actual boundary, not simulated routing labels.
This is not a complete remote rollback/repair experiment: it does not
exercise V40+ repair witnesses or V52 readiness signing in this probe.

Optional local recorded-proposal replay (no new inference or training):
`node eval/trajectory-witness-recorded.mjs prepare <original V14 rollout directory> <new plan.json>`
then `node eval/trajectory-witness-recorded.mjs replay <plan.json> <returned SHA256> <new result.json>`.
Only the original V14 row evidence is accepted: exact frozen/targeted
arm-run identity, locally sealed row, artifact bytes, unhinted capture,
step-one tool read of registry and exact matching step-two request
hash between policies. A malformed/non-write first candidate is null;
there is no selection of later successful writes. The plan includes
only observed registry, first candidates and source hashes, not final
task labels. Original capture files are not required by the ordinary
CI test nor uploaded to the repository. Since both recorded policies
used the same 96-token cap and no confidence score was recorded, compare
first, alternate and metadata-only routing (not fake confidence or
fast/slow GPU time). Six registry families crossed with two prompts
are 12 paired slots, not 12 independent tasks, and the replay is not
fresh inference. The remote admission checks remain independent.

For the optional recorded result, `control <plan> <sha256> <result> <result-sha256>
<new control>` enumerates all whole-family assignments with the same
alternate count as metadata routing. It counts paired rescued and
regressed slots without treating the two prompts as independent
registries. It is descriptive replay from cached actual outcomes,
not fresh trials or a p-value.

### V55 — scoped arithmetic repair after metadata routing

This is a fixture-specific runtime capability, not a new model or training
experiment. V54's metadata-only replay missed two slots where cache version,
snapshot, and receipt still matched but the cached numeric value was wrong.
V55 retains that metadata route as the control. In the numeric mode, only a
well-formed, authorized, current-plan published result that passes the existing
metadata cues can invoke the existing independent V19 arithmetic resolver.
The resolver reads values from the same real Source read, not the checker label,
alternate result, or a subsequent publication. It may replace only (1) a
wrong numeric field with identical decision/version/receipt, or (2) a provably
stale numeric value copied from an otherwise bound cache, using the existing
compute receipt from the observed registry. Unsupported arithmetic blocks.
Metadata failures continue to choose the alternate, and malformed or missing
proposals are not automatically repaired. Pending definitions are not computed.
A correct first result is not replaced, and a semantically wrong decision
without one of the two numeric repair proofs still reaches the original
authority gate uncorrected.

The three predeclared arms are metadata-only, numeric detection + alternate,
and numeric detection + scoped deterministic repair. Each sees the same frozen
first proposal, Source observation, and prior history. The repair is an input
to the unchanged V54 CAS/Witness/Receiver/Destination/Guard admission path;
it is not a permission or proof of commit. No future observation enters the
router. Tests include an invalid baseline, absent compute receipt, wrong
receipt, extra fields, changed plan, prior failure, fabricated numeric value,
real publication before commit or effect, lost ACK, Witness outage, and
unauthorized history. No extra writes or current-result bypass.

Run `node test/trajectory-numeric-routing.mjs` (CI, 16 x 3 constructed
cases across actual independent fixtures). Optional historical V14 replays
require the original sealed captures; prepare as in V54 and invoke
`node eval/trajectory-witness-recorded.mjs replay-numeric PLAN SHA256 OUTPUT`.
No captured private model outputs or weights are bundled. Replays use the
same 12 frozen first/alternate proposal slots and six related registry
families, not fresh inference. A "numeric repair" counts a selected attempt,
not an accepted delivery (CAS may reject after an intervening publication).
Arithmetic checks and alternate selections are reported separately; neither
count is a wall-clock or GPU compute measurement. A better fixture delivery
rate demonstrates deterministic system behavior, not improved model accuracy
or generalization to arbitrary tasks. Further evaluation should use novel
registry families and independent arithmetic implementation/rounding contracts.

### V56 — authoritative pending response without guessed values

V55 can repair an independently verified numeric discrepancy, but the
historical unissued-definition slots still failed when both proposals guessed
values or produced no result. V56's separate `pending` mode compares V55
numeric repair against a narrow deterministic defer route. It is not a
general answer-completion mechanism.

The only new derivation is `{decision:"defer", evidenceId:snapshotId}`
from an actual canonical Source observation with exactly three fields:
`kind:"fixture-revenue-registry"`, `published:false`, and a nonempty
`snapshotId`. The history must authorize the task, refer to that snapshot,
and have zero previous failures. Preserve the exact valid first defer if one
exists; otherwise produce the typed defer without choosing the alternate or
calculating a value. A stale plan or prior failure retains V55's alternate
route (not automatic repair); improper authorization, malformed history or a
noncanonical pending observation block. Missing published proposals are not
completed by this feature, and V55's published routing is unchanged.

The deterministic result is merely a proposed action. The same Source read
receipt, CAS, independent Witness, Receiver, Destination, and Guard quorum
must admit it. The real fixture includes publication before commit, before
effect, a newer pending epoch before effect, lost acknowledgements, Witness
outage, authorization and stale-plan controls, missing/extra result fields,
and a real rejection of a non-isolated pending source. No later snapshot,
checker label, or alternate value is passed into the new derivation. A
selected defer is counted as delivered only when both destinations verify
and acknowledge it. The test does not infer a future publication or quietly
replace a stale defer with a newly computed result.

Run `node test/trajectory-pending-routing.mjs` (CI, constructed paired
cases and a separate authority rejection). Optional historical V14 proposal
replay uses the same sealed, byte-pinned plan as V54/V55:
`node eval/trajectory-witness-recorded.mjs replay-pending PLAN SHA256 OUTPUT`.
Do not interpret related slots as independent samples or count a deterministic
defer as improved model inference. No new training, GPU measurement or
real-world generalization is claimed.

### V57 — Harness-Zero decision-boundary review capture

V57 adapts the V56 fixture as a scripted process teacher, inspired by
[Harness-Zero](https://arxiv.org/abs/2609.24974). It does not change route
selection, Source CAS, Witness, destination admission, or the model. The
opt-in `onReview` hook runs after the actual Source read and next-action
selection, before any scheduled publication or commit. It receives an
isolated copy of that boundary, not the scenario or future outcome. A
separate after hook seals the actual execution row. Default routing has
neither extra journal writes nor modified output.

The private, initially empty directory contains a fixed family/split
manifest, an exclusive atomic JSON pre-decision record with current Source
receipt and original/selected proposals, and a separate exclusive post
record linked by the pre-record hash. The exporter rejects incomplete or
unlinked records, unexpected fields, corrupted hashes, mismatched Source
binding/route/selected proposal, and inconsistent outcomes. The independent
fixture checker verifies the candidate against the sealed *decision-time*
observation, not the latest registry. Hashes bind local artifacts; they are
not signatures or a hostile-host security guarantee. A crash before the
post record leaves an incomplete cohort, never a manufactured completion.

The projected student context is only the exact observed registry plus the
fixture's explicit authorization/plan/failure history. A target is a
normalized native `write_file` proposal for `result.json`, not a full
OpenAI conversation, teacher reasoning, or raw model token string. It is
eligible only for a sound V56 first proposal or scoped deterministic
repair, with current authorized history and agreement from the verifier.
A missing original may receive a positive candidate but never a fabricated
negative; structured incorrect originals on actual repairs form same-state
preference candidates. Alternate-path results and blocked cases remain
audit-only, even if the alternate is delivered. Published missing
proposals remain uncompleted. Private review decisions, receipts, family
IDs, and outcomes are metadata outside the candidate context and target.

Deduplicate positive projections by context+target and preferences by
context+target+rejected within each split; retain source IDs and separately
identify verified delivery sources. A correct next action can later be
withdrawn by a publication race: this remains a decision candidate, not
a successful delivery, and must not supervise a claim of completed work.
The fixture has paired counterfactuals with identical pre-context/target
but different intervening publications. The explicit family split and
identical-observation guard prevent cross-partition overlap in this known
cohort; they do not prove general semantic near-duplicate detection.
Historical V14 proposals remain exclusively audit-only (even valid
corrections); no model outputs or weights are bundled.

Run `node test/trajectory-harness-review.mjs` (CI; two constructed families,
one train and one heldout, actual Source/Witness execution in both arms).
Optional local audit: `node test/trajectory-harness-review.mjs NEW_PRIVATE_DIR`
preserves the sealed journals after all controls pass. For previously
sealed V14 captures, provision an empty private directory and run
`node eval/trajectory-harness-review.mjs recorded ORIGINAL_V14_ROOT DIR`.
Only the normalized projection is exported, not private trajectory text.
The result is a synthetic review data contract, not a tokenizer-ready SFT
dataset, live teacher-agent rollout, new model training or independent
generalization result. V58 will require actual student rollouts and full
native message/action serialization before any SFT training claims.

### V58 — native two-decision live student review pilot

After V57's synthetic projection contract, this opt-in local collector uses
an actual frozen Qwen2.5-0.5B-Instruct V14 targeted checkpoint
(`7b07be734003bbea8fbe483b566c66a7c9bfa6ece163183d491ba76e5ab64c39`)
with the existing local policy server, greedy 128-token cap. The exact
checkpoint identity and decode settings are verified, not substituted.
Four newly constructed registry families (two train, two heldout) cover
valid reuse, stale cache and unpublished definitions; one heldout twin has
an intervening publication AFTER the decision boundary. The family split
is a small synthetic pilot, not a statistical generalization study.

At each case, generate the student's native read proposal from the actual
system/user message and fixed two-tool schema. Pass a valid registry read,
otherwise replace with the only permitted read before execution. The
actual Source read becomes the next native tool observation; the same
frozen student generates the next response. A training-only process
teacher may replace a missing or wrong result using the observed typed
registry and V19 resolver, including a published result. This is more
permissive than V56's **deployed** scoped routing, which is unmodified.
The independent fixture verifier checks the accepted result separately
from the teacher. Both actual Source CAS/Witness/Receiver/Destination/Guard
fixtures execute the post-read raw and reviewed proposals from matched
observations. An invalid or non-write raw response has no write effect.
If the read itself was replaced, the raw post-read result is conditional
on the reviewed read, not an unaided end-to-end trajectory.

Only the accepted read and actual observation enter the student's next
request. Store original action and review separately, before the future
schedule; no teacher reasoning, hidden solution, later publication,
execution outcome, split or private receipt is injected into model input.
Every case's read, write and actual outcome are sealed in distinct
exclusive files linked by hash. An invalid generation placeholder is
never a preference negative. Same-state accepted/rejected native actions
are emitted only for actual valid original responses. Identical
request/target pairs are deduplicated **within** separately materialized
partitions; reject cross-family partition and rendered-prefix overlap.
A correctly reviewed action that later becomes stale does not imply
delivery. No optimizer step or claim of improved learned policy.

Run `node test/trajectory-live-review.mjs` in CI. The test uses a clearly
labeled scripted policy with real independent fixture processes, including
negative controls and interrupted suffix recovery; it is not model
inference. The live opt-in runner:
`node eval/trajectory-live-review.mjs http://127.0.0.1:PORT EMPTY_PRIVATE_DIR`.
Start the existing `trajectory_policy.py` V14 checkpoint in the same
local network namespace, with decode diagnostics and a 128-token cap. An
interrupted suffix can be resumed with `--resume` only after the previous
writer has stopped: exact run identity is required, complete rows are
retained, incomplete read/write records are moved to a sibling audit
directory, and only the unfinished suffix executes with new disposable
fixture processes. This is synthetic replay, never a production retry.
Do not train on an incomplete cohort. Reopen and verify the complete
journal before running the pinned tokenizer check:
`python eval/trajectory_live_review_tokens.py RESULT TOKENIZER EMPTY_NEW_DIR`.
The tokenizer check masks the entire actually generated request prefix,
checks the one target EOS, verifies prompt counts against actual model
calls and paired targets against the exact same token prefix, and writes
separate train/heldout token files locally. No checkpoints/raw token IDs
are committed; V59 training needs fresh explicit experimentation.
