/**
 * Regression for the dry-run retained-document cleanup analyzer. It builds
 * clean candidates from legacy `dsh:session-*` docs without touching the bank.
 *
 * Zero dependencies. Run with `node test/retained-context.mjs`.
 */
import assert from 'node:assert/strict'
import {
  analyzeRetainedDocument,
  cleanRetainedUserText,
  isRetainedSessionDocument,
  summarizeRetainedContext,
} from '../lib/retained-context.js'

const id = 'dsh:session-abc:8-660'
assert.equal(isRetainedSessionDocument(id), true)
assert.equal(isRetainedSessionDocument('conversation:session-abc'), false)
assert.equal(isRetainedSessionDocument('dsh:other:1-2'), false)

const messy = [
  'Session turn (dsh):',
  'User: 请检查检索链路',
  '<system-reminder>',
  'The following information describes your current session:',
  'Current working directory: C:\\Users\\jamer\\dsh',
  '</system-reminder>',
  '<system-reminder>',
  'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
  '<available_skills>',
  '- `godot`: game build details',
  '</available_skills>',
  '</system-reminder>',
  'Time sampled while preparing turn 1, step 1: 2026-12-25T23:01:19+08:00',
  'background job pwsh-1 (pwsh: npm test) finished [status: completed]',
  '继续优化',
  '',
  'Actions: [tool: read], [tool: grep]',
  'Assistant: 已检查检索链路。',
].join('\n')
const clean = analyzeRetainedDocument(id, messy)
assert.equal(clean.affected, true)
assert.equal(clean.action, 'clean-candidate')
assert.equal(clean.emptyUser, false)
assert.deepEqual(new Set(clean.detectedMarkers), new Set(['system-reminder', 'available-skills', 'time-context', 'job-notice']))
assert.match(clean.cleanedText, /^Session turn \(dsh\):\nUser: 请检查检索链路\n\n继续优化\nActions: \[tool: read\], \[tool: grep\]\nAssistant: 已检查检索链路。$/)
assert.equal(clean.cleanedText.includes('system-reminder'), false)
assert.equal(clean.cleanedText.includes('<available_skills>'), false)
assert.equal(clean.cleanedText.includes('background job'), false)
assert.equal(clean.cleanedText.includes('Actions: [tool: read], [tool: grep]'), true)
assert.equal(clean.cleanedText.includes('Assistant: 已检查检索链路。'), true)

const harnessOnly = [
  'Session turn (dsh):',
  'User: Time sampled while preparing turn 2, step 22: 2026-11-29',
  'background job pwsh-1 (pwsh: npm test) finished',
  '<goal_complete>',
  'The goal is marked complete and this autonomous run is ending.',
  '</goal_complete>',
  '',
  'Assistant: 优化完成。',
].join('\n')
const manual = analyzeRetainedDocument(id, harnessOnly)
assert.equal(manual.affected, true)
assert.equal(manual.action, 'manual-review')
assert.equal(manual.emptyUser, true)
assert.equal(manual.residualHarness, true)
assert.equal(manual.cleanedText, null, 'no guessed clean document when the whole User segment was harness text')

const truncated = 'Session turn (dsh):\nUser: 继续\n<system-reminder>\nA skill is a reusable set of task-specific instructions\n- godot game build\nAssistant: ok'
const trunc = analyzeRetainedDocument(id, truncated)
assert.equal(trunc.action, 'clean-candidate')
assert.match(trunc.cleanedText, /User: 继续/)
assert.equal(trunc.cleanedText.includes('godot game build'), false)
assert.equal(trunc.cleanedText.includes('Assistant: ok'), true, 'the assistant line is a delimiter even after an unclosed reminder')

const goalCut = [
  'Session turn (dsh):',
  'User: 保留这段用户文本',
  'Browser time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.',
  'Elapsed since the preceding step context: 10m 8s.',
  '<goal_complete>',
  'Objective: "完成优化"',
  'The goal is marked complete and this autonomous run is ending. Truncated before its closing tag.',
].join('\n')
const cutGoal = analyzeRetainedDocument(id, goalCut)
assert.equal(cutGoal.action, 'clean-candidate')
assert.equal(cutGoal.emptyUser, false)
assert.equal(cutGoal.cleanedText, 'Session turn (dsh):\nUser: 保留这段用户文本', 'an unclosed goal wrapper and time-context tail are removed')
assert.equal(cutGoal.cleanedText.includes('goal_complete'), false)
assert.equal(cutGoal.residualHarness, false)

const ordinary = 'Session turn (dsh):\nUser: 这个实现的设计是什么？\nAssistant: Here is a quote: <system-reminder>not a real injected block</system-reminder> and more.'
const untouched = analyzeRetainedDocument(id, ordinary)
assert.equal(untouched.affected, false)
assert.equal(untouched.action, 'unchanged')
assert.equal(untouched.cleanedText, null)
assert.equal(untouched.detectedMarkers.length, 0)

const notSession = analyzeRetainedDocument('conversation:session-abc', messy)
assert.equal(notSession.applicable, false)
assert.equal(notSession.action, 'not-applicable')

const actionOnly = 'Session turn (dsh):\nActions: [tool: get_goal], [tool: pwsh]\nAssistant: I checked the status.'
const noUser = analyzeRetainedDocument(id, actionOnly)
assert.equal(noUser.affected, false)
assert.equal(noUser.action, 'no-user-turn')

const cleaned = cleanRetainedUserText('前文\n\n<system-reminder>noise</system-reminder>\n\n后文')
assert.equal(cleaned.text, '前文\n\n后文')
assert.equal(cleaned.residualHarness, false)

const summary = summarizeRetainedContext([clean, manual, untouched, notSession, noUser])
assert.deepEqual(
  {
    scanned: summary.scanned,
    sessionDocuments: summary.sessionDocuments,
    affected: summary.affected,
    cleanCandidates: summary.cleanCandidates,
    manualReview: summary.manualReview,
    unchanged: summary.unchanged,
    noUserTurn: summary.noUserTurn,
  },
  { scanned: 5, sessionDocuments: 4, affected: 2, cleanCandidates: 1, manualReview: 1, unchanged: 1, noUserTurn: 1 },
)
assert.deepEqual(summary.markerCounts, {
  'system-reminder': 1,
  'available-skills': 1,
  'time-context': 2,
  'job-notice': 2,
  'goal': 1,
})

const { parseArgs, AUDIT_VERSION } = await import('../scripts/audit-retained-context.mjs')
assert.equal(AUDIT_VERSION, 'dsh-hindsight-tuner/retained-context-audit@1')
assert.deepEqual(parseArgs(['--out-dir', 'out', '--bank=b', '--json']), { outDir: 'out', bank: 'b', maxDocs: 1000, json: true, help: false })
assert.throws(() => parseArgs(['--bogus']), /unknown argument/)
assert.throws(() => parseArgs(['--out-dir']), /requires a value/)
assert.throws(() => parseArgs(['--max-docs', '0']), /positive number/)

console.log('retained-context: all checks passed')
