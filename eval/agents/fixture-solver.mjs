#!/usr/bin/env node
/**
 * Deterministic solver for generated sample fixtures (test-only).
 *
 * WHY: v0.44 generates fixture repositories with a reference fix, but proving
 * "the reference patch makes the check pass" directly is not the same as
 * proving the generated task set runs through `eval/ab.mjs` end-to-end. This
 * agent writes the reference files for the fixture named by the current cwd and
 * exits, so an integration test can run the real harness over the generated
 * pack without a model.
 *
 * Safety: refuses unless EVAL_FIXTURE_SOLVER=1, reads only the generator's
 * static FIXTURES table, writes only the reference files inside cwd, and never
 * touches the network or a Hindsight bank. It is not a model substitute and
 * must not be used for evidence.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FIXTURES } from '../make-fixtures.mjs'

if (process.env.EVAL_FIXTURE_SOLVER !== '1') {
  process.stderr.write('fixture solver is test-only: set EVAL_FIXTURE_SOLVER=1\n')
  process.exit(2)
}

const id = basename(process.cwd())
const fixture = FIXTURES.find((entry) => entry.id === id)
if (!fixture) {
  process.stderr.write(`fixture solver: no generated fixture matches cwd ${id}\n`)
  process.exit(3)
}

for (const [name, content] of Object.entries(fixture.reference)) {
  const path = join(process.cwd(), name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

process.stdout.write(JSON.stringify({
  type: 'result',
  result: `reference fix applied for ${id}`,
  usage: { input_tokens: 10, output_tokens: 4 },
}))
