# Hierarchy-aware retrieval — optimization report (v0.185 → v0.218)

The goal was to make the hierarchy-aware retrieval path measurably better.
This report records what shipped as default, what was measured, and what was
tried and rejected. Raw detail lives in `eval/README.md` (ledger) and `CHANGELOG.md`.

## Final defaults for the hierarchy view (all opt-in: `retrievalPolicy: hierarchy`)

| setting | v0.185 | now | why |
| --- | --- | --- | --- |
| `hierarchyEvidenceFloorPct` | 0 | **15** | multiplies delivered evidence 2.4–3.3× at normal/deep; lights task 0/3 → 3/3 |
| `hierarchyPageLimit` | 5 | **2** | payload 17,902 → 13,239; evidence 2.8 → 3.5 |
| `hierarchyStructureDetail` | full | **slim** | evidence 2.2 → 15.3 lines at 2,400; labels/paths stay |
| `hierarchyReadAhead` | false | **true** | +25% evidence at 1,400/2,400; negation covers the light ceiling |
| `hierarchyEvidenceNegation` | false | **true** | de-ranks "not the deployment profile" near-duplicates |
| `hierarchySummaryTokens` | — | 40 | tunable cap (25/15 add 1.2–1.4 evidence lines but shorten prose) |
| `hierarchyEvidenceRank` | overlap | overlap | semantic/idf/blend all lost somewhere when tested |

Also shipped: evidence dedupe (exact), denial-aware summary drop, query-aware
slim excerpts/lists, hit-page prior to descendants (0.75×), page score prior
(`打分：`), and the evaluator fixes (fact-delivery probe, needle sets, wrapper
context and MCP fixes).

## Measured headline

- Live journal: evidence delivery 14.2% (16 views, before) → 42.1% (5 views after reload).
- Six live questions, 2,400 tokens: evidence lines 2.2 → 19.7–21.0 depending on
  knobs (all defaults: ~19.7); labels 2.2 → 2.5; tokens ~2,100 both.
- Ten-task needle delivery at 800 tokens: old defaults 8/9 → new defaults 9/9.
- Pressure task (one needle task, three repeats): old defaults 0/3 → new 3/3 at
  ~25–39k tokens per solved task.

## What was tried and rejected (all recorded in eval/README.md)

- IDF evidence ranking (worse: 3.8/8.8/17.7 vs 5.3/11.8/20.0); score-density
  ranking (identical to overlap); near-duplicate suppression (identical);
  distilled recall query (same as prompt); document-title fallback (ids are
  UUIDs); read-ahead alone (8/9 at 800 — negation fixed it); semantic rank
  (mixed: 2400 +1.3, 800 −0.7); semantic blend (needle 800 6/9); zero-overlap
  semantic fallback (counts down); higher floors (diminishing, loses prose).

## Boundary

The compiler is saturated on retrievable facts: on every task whose facts the
bank returns, both old and new views deliver 9/9 (offline probe). The remaining
gap is Hindsight-side: recall ranking variance (s-needle-10-1 comes and goes),
cross-lingual semantics (partly handled by the hit-page prior), and the
deferred P6 embedding work. Further gains need Hindsight-side changes, not more
compiler knobs.

## Rebuild the evidence

```
npm run delivery -- --fixtures /tmp/eval-needle10 --config new800:cap=800,floor=15,page=2,detail=slim
node eval/make-needle-set.mjs --out /tmp/eval-needle10 --count 10 --distractors 25 --bulk-docs 20 --prefix s-needle-10
node eval/seed-fixtures.mjs --fixtures /tmp/eval-needle10
node scripts/preview-hierarchy.mjs --query '...'
```
QA fixture: `/tmp/eval-qa` (5 questions, answer.md checkers, local only).
Operational fix adjacent to this work: v0.213 (retain outbox `operation_id` UUID).
