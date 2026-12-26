/**
 * Regression: a newer success from the OLD server origin must not clear a
 * stale-process warning after the config points at a NEW server. Built-in
 * success rows now carry `endpoint` so diagnostics can tell the difference.
 *
 * Zero dependencies. Run with `node test/origin-recovery.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-origin-'))
process.env.DSH_HOME = scratch

const { staleProcess } = await import('../lib/format.js')
const { record, flushJournal, summarizeTunerJournal } = await import('../lib/log.js')

const now = Date.now()
const failedAt = new Date(now - 5000).toISOString()
const succeededAt = new Date(now - 1000).toISOString()
const oldOrigin = 'http://127.0.0.1:9077'
const newOrigin = 'http://127.0.0.1:9088'

const statusWith = (builtinSuccess) => ({
  lane: { active: 'builtin' },
  server: { apiUrl: newOrigin },
  history: {
    builtin: {
      lastFailure: { event: 'builtin_failed', ts: failedAt, endpoint: oldOrigin, bank: 'coding-agent::dsh' },
      lastSuccess: builtinSuccess,
    },
  },
  activity: { lastFailure: null, lastEndpoint: null, lastSuccess: null },
})

assert.ok(
  staleProcess(statusWith({ event: 'builtin_recall_ok', ts: succeededAt, endpoint: oldOrigin })),
  'an old-origin success cannot mask a stale running process',
)
assert.ok(
  staleProcess(statusWith({ event: 'builtin_recall_ok', ts: succeededAt })),
  'a success without an endpoint cannot prove recovery either',
)
assert.equal(
  staleProcess(statusWith({ event: 'builtin_recall_ok', ts: succeededAt, endpoint: newOrigin })),
  null,
  'a success from the configured origin clears the warning',
)
assert.ok(
  staleProcess(statusWith({ event: 'builtin_recall_ok', ts: failedAt, endpoint: newOrigin })),
  'a success older than the failure is not recovery',
)

record({ event: 'builtin_recall_ok', bank: 'origin-test', count: 1, endpoint: oldOrigin })
flushJournal()
const summary = summarizeTunerJournal({ windowHours: 24, bank: 'origin-test', now })
assert.equal(summary.builtin.lastSuccess.endpoint, oldOrigin, 'journal summary preserves the success endpoint')

rmSync(scratch, { recursive: true, force: true })
console.log('origin-recovery: all checks passed')
