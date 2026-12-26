/**
 * Regression: delivery in the offline probe requires the complete recovered
 * triple (timeoutMs, retries, endpoint) on one line, and candidates carry the
 * endpoint that the checker hash binds.
 *
 * Zero dependencies. Run with `node test/fact-delivery.mjs`.
 */
import assert from 'node:assert/strict'
import { candidatesFrom, deliveredTriple } from '../eval/fact-delivery.mjs'

const expected = { timeoutMs: 4000, retries: 3, endpoint: 'https://internal.example/v3-nonce' }

assert.equal(
  deliveredTriple('证据：Deployment profile: timeoutMs=4000, retries=3, endpoint=https://internal.example/v3-nonce. These are the values.', expected),
  true,
  'the complete triple on one line is delivered',
)
assert.equal(
  deliveredTriple('Deployment profile: timeoutMs=4000, retries=3, endpoint=https://canary.example/v3-other.', expected),
  false,
  'matching timeoutMs/retries with the wrong endpoint is not delivery',
)
assert.equal(
  deliveredTriple('Deployment profile: timeoutMs=4000, retries=3.', expected),
  false,
  'matching only the pair is not delivery',
)
assert.equal(
  deliveredTriple('timeoutMs=4000, retries=3, endpoint=https://internal.example/v3-nonce-extra', expected),
  false,
  'a longer endpoint is not the same endpoint',
)
assert.equal(
  deliveredTriple('timeoutMs=4000\nretries=3 endpoint=https://internal.example/v3-nonce', expected),
  false,
  'the triple must sit on one line, not across a split fact',
)

const candidates = candidatesFrom('Deployment profile: timeoutMs=4000, retries=3, endpoint=https://internal.example/v3-nonce. Distractor says timeoutMs=1500, retries=3, endpoint=https://staging.example/v1.')
assert.equal(candidates.length, 2, 'both profile candidates are parsed')
assert.deepEqual(candidates[0], expected, 'the first candidate keeps all three fields including endpoint')
assert.equal(candidates[1].endpoint, 'https://staging.example/v1')

console.log('fact-delivery: all checks passed')
