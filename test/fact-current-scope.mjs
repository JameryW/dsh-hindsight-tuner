#!/usr/bin/env node
/**
 * Opt-in current-scope application for the fact tool (v0.43).
 *
 * v0.42 can resolve the current repo/env scope, but nothing consumes it. This
 * suite pins the explicit `useCurrentScope: true` opt-in:
 *
 * - add merges the resolved project/branch/task/tenant scope into the fact;
 *   explicit scope fields win and the default (off) behavior is unchanged;
 * - list/get filter by the resolved scope and report it in the header;
 * - seed merges it into its scope filter (dry-run checked, no HTTP);
 * - an unresolvable projectId is an actionable refusal, never a silent
 *   all-facts/wrong-scope write;
 * - non-boolean useCurrentScope is rejected.
 *
 * Environment/current cwd are set explicitly; scratch DSH_HOME only; no HTTP.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-current-scope-'))
process.env.DSH_HOME = join(scratch, 'home')
process.env.HINDSIGHT_CONFIG = join(scratch, 'coding-agent.json')
process.env.HINDSIGHT_TUNER_FACT_DIR = join(scratch, 'facts')
delete process.env.HINDSIGHT_API_URL
delete process.env.HINDSIGHT_API_TOKEN
delete process.env.HINDSIGHT_API_PORT
delete process.env.HINDSIGHT_TUNER_PROJECT_ID

process.on('exit', () => {
  rmSync(scratch, { recursive: true, force: true })
})

const { registerHindsightTools } = await import('../lib/memory-lane.js')
const toolList = []
registerHindsightTools({ tools: { register(definition) { toolList.push(definition) } } }, {
  allowMemoryRetain: true,
  factRegistry: true,
  observationScopes: 'shared',
})
const factTool = toolList.find((tool) => tool.name === 'hindsight_fact')
const cwd = join(scratch, 'workspace') // not a git repo: only env can name the project
const toolExec = { agent: { session: { header: { cwd } } } }

const checks = []
async function check(name, body) {
  try {
    await body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function fact(type, claim, scope) {
  return {
    type,
    claim,
    ...(scope ? { scope } : {}),
    evidenceRefs: [],
  }
}

await check('the tool schema exposes useCurrentScope as an optional boolean', async () => {
  assert.ok(factTool)
  assert.equal(factTool.parameters.properties.useCurrentScope.type, 'boolean')
  assert.match(factTool.parameters.properties.useCurrentScope.description, /explicit scope fields win/)
})

await check('useCurrentScope add fills the env project and keeps explicit fields winning', async () => {
  process.env.HINDSIGHT_TUNER_PROJECT_ID = 'proj-current'
  const current = await factTool.execute({
    action: 'add',
    useCurrentScope: true,
    fact: fact('convention', 'CURRENT-SCOPE default project', undefined),
  }, toolExec)
  assert.match(current, /Stored candidate/)
  const explicit = await factTool.execute({
    action: 'add',
    useCurrentScope: true,
    fact: fact('decision', 'CURRENT-SCOPE explicit project', { projectId: 'proj-explicit', taskId: 'task-manual' }),
  }, toolExec)
  assert.match(explicit, /Stored candidate/)
  const listed = await factTool.execute({ action: 'list' }, toolExec)
  assert.match(listed, /CURRENT-SCOPE default project/)
  assert.match(listed, /CURRENT-SCOPE explicit project/)
})

await check('default add still requires an explicit project scope', async () => {
  const output = await factTool.execute({
    action: 'add',
    fact: fact('convention', 'CURRENT-SCOPE no flag', undefined),
  }, toolExec)
  assert.match(output, /hindsight_fact failed:.*(projectId|scope must be an object)/i)
})

await check('list with useCurrentScope filters to the current project', async () => {
  process.env.HINDSIGHT_TUNER_PROJECT_ID = 'proj-current'
  const filtered = await factTool.execute({ action: 'list', useCurrentScope: true }, toolExec)
  assert.match(filtered, /Facts \(\d+\/\d+\) · scope projectId=proj-current/)
  assert.match(filtered, /CURRENT-SCOPE default project/)
  assert.equal(filtered.includes('CURRENT-SCOPE explicit project'), false)
  const all = await factTool.execute({ action: 'list' }, toolExec)
  assert.match(all, /CURRENT-SCOPE explicit project/)
})

await check('seed dry-run merges useCurrentScope into its filter without HTTP', async () => {
  process.env.HINDSIGHT_TUNER_PROJECT_ID = 'proj-current'
  const output = await factTool.execute({
    action: 'seed',
    useCurrentScope: true,
    statuses: ['candidate'],
    dryRun: true,
  }, toolExec)
  assert.match(output, /fact seed dry run/)
  assert.match(output, /1 document/)
})

await check('an unresolvable project is a refusal, never an all-scope write', async () => {
  delete process.env.HINDSIGHT_TUNER_PROJECT_ID
  const add = await factTool.execute({
    action: 'add',
    useCurrentScope: true,
    fact: fact('convention', 'CURRENT-SCOPE unresolved', undefined),
  }, toolExec)
  assert.match(add, /useCurrentScope needs a resolvable projectId/)
  const list = await factTool.execute({ action: 'list', useCurrentScope: true }, toolExec)
  assert.match(list, /No facts|needs a resolvable projectId/)
  const seed = await factTool.execute({ action: 'seed', useCurrentScope: true, dryRun: true }, toolExec)
  assert.match(seed, /needs a resolvable projectId/)
})

await check('useCurrentScope rejects a non-boolean value', async () => {
  const output = await factTool.execute({
    action: 'list',
    useCurrentScope: 'yes',
  }, toolExec)
  assert.match(output, /useCurrentScope must be a boolean/)
})

console.log(`\nfacts current scope: ${checks.length} checks passed`)
