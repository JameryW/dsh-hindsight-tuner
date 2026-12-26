/**
 * Unit tests for the Budgeted View policy and the repetition helpers it rests on.
 *
 * These are deliberately separate from smoke.mjs: smoke.mjs drives the plugin
 * through a fake DSH harness, while this file checks the pure selection rules
 * (segmentation, scoring, provenance, hard-budget safety, determinism) without a
 * harness, so a ranking regression is easy to localize.
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_VIEW_CONTEXT_MESSAGES,
  EVIDENCE_BONUS,
  budgetedView,
  createMatcher,
  evidenceHints,
  extractTerms,
  needsEvidenceVerification,
  prepareMatchTarget,
  taskContextText,
  VIEW_POLICIES,
} from '../lib/view.js'
import {
  estimateCalibratedTokens,
  estimateTokens,
  overlapRatio,
  repetitionRatio,
  splitBlocks,
  subtractRepeated,
  trimToBudget,
} from '../lib/tokens.js'

function check(name, body) {
  try {
    body()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

check('splitBlocks keeps blank lines inside fences and splits paragraphs', () => {
  const text = [
    '### Page A',
    'commit 3f8a1c9',
    '',
    '- alpha fact that is long enough to count',
    '',
    '```js',
    'const a = 1',
    '',
    'const b = 2',
    '```',
    '',
    '### Page B',
    'beta fact that is long enough to count',
  ].join('\n')
  const blocks = splitBlocks(text)
  assert.equal(blocks.length, 4)
  assert.ok(blocks[2].includes('const a = 1\n\nconst b = 2'), 'the fence body stays in one block')
  assert.ok(blocks[3].startsWith('### Page B'))
})

check('splitBlocks keeps nested 4-backtick and tilde fences intact across blank lines', () => {
  const text = [
    'Before paragraph',
    '',
    '````md',
    'Example fence:',
    '```js',
    'const x = 1',
    '',
    'const y = 2',
    '```',
    '',
    'After nested fence',
    '````',
    '',
    '~~~sh',
    'echo one',
    '',
    'echo two',
    '~~~',
    '',
    'After tilde',
  ].join('\n')
  const blocks = splitBlocks(text)
  assert.equal(blocks.length, 4)
  assert.ok(blocks[1].includes('```js') && blocks[1].includes('After nested fence'), '4-backtick fence stays intact across inner fences and blank lines')
  assert.ok(blocks[2].includes('echo one\n\necho two'), 'tilde fence stays intact across blank lines')
  assert.equal(blocks[3], 'After tilde')
})

check('extractTerms weights paths and backticked identifiers above prose', () => {
  const terms = extractTerms('Fix lib/tokens.js so `trimToBudget` respects the cap and zetaFunction does not leak')
  assert.ok(terms.get('lib/tokens.js') >= 4, 'a slash-path is a strong term')
  assert.ok(terms.get('trimtobudget') >= 3, 'a backticked identifier is a strong term')
  assert.ok(terms.get('zetafunction') >= 1, 'plain identifiers still count')
  assert.equal(terms.has('fix'), false, 'stopwords are not terms')
})

check('createMatcher ranks the task-matching block above unrelated ones', () => {
  const score = createMatcher('Fix the budget accounting in lib/tokens.js so trimToBudget never exceeds the cap')
  const relevant = '### Budget accounting\n- `lib/tokens.js` trimToBudget must never exceed the cap (commit 3f8a1c9).'
  const unrelated = '### Deployment\n- The old service used a different queue and was removed years ago.'
  assert.ok(score(relevant) > 0)
  assert.equal(score(unrelated), 0)
})

check('createMatcher rewards tilde fences identically sized to plain text', () => {
  const score = createMatcher('Inspect `lib/tokens.js` trimToBudget boundary')
  const withTilde = 'lib/tokens.js trimToBudget\n~~~\n~~~'
  const plain = 'lib/tokens.js trimToBudget\n   \n   '
  assert.equal(estimateTokens(withTilde), estimateTokens(plain))
  assert.ok(score(withTilde) > score(plain), 'tilde fence receives fence bonus')
})

check('createMatcher matches short prose words only at word boundaries', () => {
  const score = createMatcher('fix the bug')
  assert.ok(score('### Notes\n- the bug is in the parser') > 0)
  assert.equal(score('### Notes\n- bugfix helpers and prefixes'), 0, 'bug does not match inside bugfix')
})

check('createMatcher reaches compound identifier subwords', () => {
  const score = createMatcher('refactor trimToBudget in lib/tokens.js')
  assert.ok(score('### Budget accounting\n- the budget accounting rule caps tokens') > 0, 'the camelCase subword budget matches')
})

check('budgetedView mounts the nearest parent heading for a matching child', () => {
  const context = 'The greeting helper must be sayHello in src/greeting.mjs'
  const text = '## Conventions\n### Greeting helper\n- the named export is `sayHello(name)` from `src/greeting.mjs`\n\n### Unrelated\n- retired service trivia about queues\n'
  const view = budgetedView({ text, contextText: context, budget: 160, count: estimateTokens })
  assert.ok(view)
  assert.ok(view.text.includes('## Conventions'), 'the parent heading is mounted with its winning child')
  assert.ok(view.text.includes('sayHello'), 'the matching child is rendered')
  assert.equal(view.text.includes('Unrelated'), false)
})

check('evidenceHints keeps commit, page and path pointers', () => {
  assert.deepEqual(evidenceHints('commit 3f8a1c9 path `lib/tokens.js`'), ['commit 3f8a1c9', 'path lib/tokens.js'])
  assert.deepEqual(evidenceHints('pageId: kp-1a976de9'), ['page kp-1a976de9'])
  assert.deepEqual(evidenceHints('no pointers here'), [])
})

check('evidenceHints never treats prose "page <word>" as a page anchor', () => {
  assert.deepEqual(evidenceHints('this page is about hooks'), [], 'bare "page is" is prose')
  assert.deepEqual(evidenceHints('see page to continue'), [], 'bare "page to" is prose')
  assert.deepEqual(evidenceHints('open page 42 for the appendix'), [], 'a bare page number is prose')
})

check('evidenceHints still accepts explicit page forms', () => {
  assert.deepEqual(evidenceHints('page: kp-1a976de9'), ['page kp-1a976de9'])
  assert.deepEqual(evidenceHints('page id: kp-1a976de9'), ['page kp-1a976de9'])
  assert.deepEqual(evidenceHints('page=12'), ['page 12'])
  assert.deepEqual(evidenceHints('page #12'), ['page 12'])
})

check('evidenceHints ignores template page placeholders', () => {
  assert.deepEqual(
    evidenceHints('None of the supporting memories carries a `[[page:<id>]]` link.'),
    [],
    'angle-bracket placeholder is not a page anchor',
  )
  assert.deepEqual(evidenceHints('see [[page:{{id}}]] for detail'), [], 'mustache placeholder is not a page anchor')
  assert.deepEqual(evidenceHints('page=...'), [], 'ellipsis placeholder is not a page anchor')
  assert.deepEqual(evidenceHints('see [[page:kp-e468e79c443f4ec9aede9629fd2a36e9]]'), ['page kp-e468e79c443f4ec9aede9629fd2a36e9'], 'a real wikilink is still a page anchor')
  assert.deepEqual(evidenceHints('page: kp-1a976de9 and `[[page:<id>]]`'), ['page kp-1a976de9'], 'the real id survives beside a placeholder')
})

check('evidence-anchored blocks receive the +0.15 bonus and render Sources', () => {
  assert.equal(EVIDENCE_BONUS, 0.15)
  const context = 'Fix lib/tokens.js trimToBudget boundary'
  const plain = '### Plain\n- lib/tokens.js trimToBudget has a boundary issue'
  const anchored = '### Anchored\n- lib/tokens.js trimToBudget boundary (commit 3f8a1c9, path lib/tokens.js)'
  const view = budgetedView({ text: `${plain}\n\n${anchored}`, contextText: context, budget: 120, count: estimateTokens })
  assert.ok(view)
  assert.ok(view.text.includes('Anchored'), 'the evidence-anchored block wins the tight budget')
  assert.ok(/Sources: .*commit 3f8a1c9/.test(view.text), 'Sources footer exposes anchors')
  assert.ok(view.sources.some((source) => source.startsWith('commit ')))
})

check('needsEvidenceVerification flags only unanchored failure lessons', () => {
  assert.equal(needsEvidenceVerification('This approach failed with an error in the parser.'), true)
  assert.equal(needsEvidenceVerification('This approach failed with an error in the parser; see commit 3f8a1c9.'), false)
  assert.equal(needsEvidenceVerification('A neutral description of the module.'), false)
  const view = budgetedView({
    text: '### Lesson\n- the previous fix failed with an error in lib/tokens.js\n\n### Other\nunrelated prose about a retired service',
    contextText: 'fix lib/tokens.js error',
    budget: 200,
    count: estimateTokens,
  })
  assert.ok(view)
  assert.equal(view.verificationNeeded, true)
  assert.match(view.text, /Verify: an unanchored failure lesson is included/)
})

check('budgetedView selects the matching block and never exceeds the budget', () => {
  const context = 'Fix the budget accounting in lib/tokens.js so trimToBudget never exceeds the cap; update the recallBudget test.'
  const unrelated = Array.from({ length: 12 }, (_, i) => `### Unrelated note ${i}\nOld deployment trivia number ${i} about a service that no longer exists here.`)
  const relevant = '### Budget accounting\n- `lib/tokens.js` trimToBudget must never exceed the cap; a `recallBudget` test asserts the boundary (commit 3f8a1c9, path lib/tokens.js).'
  const text = [...unrelated, relevant].join('\n\n')
  const view = budgetedView({ text, contextText: context, budget: 200, count: estimateTokens })
  assert.ok(view, 'a multi-block recall with a match yields a view')
  assert.equal(view.blocks, 13)
  assert.ok(view.kept >= 1 && view.omitted > 0)
  assert.ok(view.text.includes('lib/tokens.js'))
  assert.ok(view.text.includes('budgeted view kept'))
  assert.equal(view.text.includes('Unrelated note 0'), false, 'unrelated leading blocks are not paid for')
  assert.ok(view.tokens <= 200, 'the rendered view is measured against the hard budget')
  assert.ok(view.sources.some((source) => source.startsWith('commit ')), 'evidence survives selection')
})

check('budgetedView is deterministic', () => {
  const context = 'Fix lib/tokens.js trimToBudget'
  const text = `${'### A\nunrelated prose about a retired service.\n\n'}### B\n- \`lib/tokens.js\` trimToBudget caps tokens.\n\n### C\nanother unrelated note about a retired service.`
  const first = budgetedView({ text, contextText: context, budget: 300, count: estimateTokens })
  const second = budgetedView({ text, contextText: context, budget: 300, count: estimateTokens })
  assert.deepEqual(first, second)
})

check('budgetedView falls back to the prefix when there is no lexical signal', () => {
  const blocks = Array.from({ length: 6 }, (_, i) => `### Unrelated note ${i}\nsome prose that shares nothing with the task.`)
  const view = budgetedView({ text: blocks.join('\n\n'), contextText: 'completely different words about gardening', budget: 120, count: estimateTokens })
  assert.ok(view)
  assert.ok(view.text.startsWith('### Unrelated note 0'), 'the prefix is the no-signal fallback')
  assert.ok(view.tokens <= 120)
})

check('budgetedView returns null when there is nothing to select or no room', () => {
  const context = 'Fix lib/tokens.js'
  assert.equal(budgetedView({ text: 'a single block about `lib/tokens.js`', contextText: context, budget: 400, count: estimateTokens }), null)
  assert.equal(budgetedView({ text: '### A\ntext\n\n### B\ntext', contextText: context, budget: 0, count: estimateTokens }), null)
  const big = Array.from({ length: 5 }, (_, i) => `### Note ${i}\n${'long prose '.repeat(60)}`)
  assert.equal(budgetedView({ text: big.join('\n\n'), contextText: context, budget: 5, count: () => 40 }), null)
})

check('taskContextText reads recent non-memory messages in chronological order including string content', () => {
  const messages = [
    { id: 'a', source: { kind: 'user' }, content: 'first' },
    { id: 'b', source: { kind: 'plugin:hindsight' }, content: 'memory' },
    { id: 'c', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }, { type: 'image' }] },
  ]
  assert.equal(taskContextText(messages, 'plugin:hindsight'), 'first\nsecond')
  assert.equal(taskContextText(messages, 'plugin:hindsight', 1), 'second')
  assert.equal(DEFAULT_VIEW_CONTEXT_MESSAGES, 8)
  assert.deepEqual(VIEW_POLICIES, ['truncate', 'budgeted'])
})

check('taskContextText ignores harness context and other plugin injections', () => {
  const messages = [
    { id: 'u', source: { kind: 'user' }, content: '继续优化和提升' },
    { id: 'r', source: { kind: 'runtime-context' }, content: '<system-reminder>runtime context ' + 'noise '.repeat(100) + '</system-reminder>' },
    { id: 's', source: { kind: 'skill-catalog' }, content: '<system-reminder>' + 'Godot game build save/load design review '.repeat(100) + '</system-reminder>' },
    { id: 't', source: { kind: 'time-context' }, content: '<system-reminder>Time sampled while preparing turn 1</system-reminder>' },
    { id: 'j', source: { kind: 'tool-jobs' }, content: 'background job finished' },
    { id: 'g', source: { kind: 'goal' }, content: 'goal round context' },
    { id: 'm', source: { kind: 'plugin:hindsight' }, content: 'memory text' },
    { id: 'o', source: { kind: 'plugin:other' }, content: 'other plugin injection' },
    { id: 'a', source: { kind: 'model' }, content: 'assistant reply' },
    { id: 'k', source: { kind: 'tool' }, content: 'tool output' },
    { id: 'l', role: 'assistant', content: 'legacy message without source' },
  ]
  assert.equal(
    taskContextText(messages, 'plugin:hindsight'),
    '继续优化和提升\nassistant reply\ntool output\nlegacy message without source',
    'only conversation text reaches the relevance matcher',
  )
})

check('repetitionRatio measures what is new, not what is old', () => {
  const old = ['- line one is long enough', '- line two is long enough', '- line three is long enough'].join('\n')
  const superset = `${old}\n- line four is brand new and long enough`
  assert.equal(repetitionRatio(old, old), 1)
  assert.ok(repetitionRatio(old, superset) > 0.5 && repetitionRatio(old, superset) < 1, 'a superset with new facts is not a full repeat')
  assert.equal(repetitionRatio(old, '- totally different content here'), 0)
})

check('repetitionRatio, overlapRatio, and subtractRepeated handle CJK facts and ignore bare fences', () => {
  assert.equal(overlapRatio('```\n```', '```\n```'), 0, 'bare fences alone carry no substantive lines')
  const oldCjk = ['- 端口 9077', '- 模式 daemon'].join('\n')
  const supersetCjk = `${oldCjk}\n\n- 新增配置检查`
  assert.equal(repetitionRatio(oldCjk, oldCjk), 1)
  const ratio = repetitionRatio(oldCjk, supersetCjk)
  assert.ok(ratio > 0.5 && ratio < 1, `CJK superset ratio is between 0.5 and 1, got ${ratio}`)
  const delta = subtractRepeated(oldCjk, supersetCjk)
  assert.equal(delta.text, '- 新增配置检查')
  assert.equal(delta.omitted, 1)
  assert.equal(delta.kept, 1)
  assert.equal(delta.novelLines, 1)
})

check('subtractRepeated keeps only the new blocks of a superset recall', () => {
  const old = '### Old\n- keep diffs small and update the changelog\n- run the smoke test before committing'
  const next = `${old}\n\n### New\n- freeze the bank fingerprint before a benchmark run`
  const delta = subtractRepeated(old, next)
  assert.ok(delta.text.includes('freeze the bank fingerprint'))
  assert.equal(delta.text.includes('keep diffs small'), false)
  assert.ok(delta.omitted >= 1 && delta.kept >= 1)
  const identical = subtractRepeated(old, old)
  assert.equal(identical.text, '')
})

check('extractTerms splits kebab-case and dotted identifiers into subwords', () => {
  const terms = extractTerms('Tune budget-policy and server.timeout for the session')
  assert.ok(terms.has('budget') && terms.has('policy'), 'kebab-case subwords are indexed')
  assert.ok(terms.has('server') && terms.has('timeout'), 'dotted identifier subwords are indexed')
})

check('budgetedView never emits an orphaned bare heading after shrinking or no-signal fallback', () => {
  // Heading matches strongly, child inherits partial weight, tight budget forces shrink.
  const matchingBare = [
    '## Greeting helper',
    '',
    'Plain details about the function return value that will be dropped when tight.',
    '',
    '### Unrelated',
    'Other notes.',
  ].join('\n')
  const tight = budgetedView({
    text: matchingBare,
    contextText: 'Check the Greeting helper',
    budget: 55,
    count: estimateTokens,
  })
  if (tight !== null) {
    assert.equal(tight.text.startsWith('## Greeting helper\n\n…['), false, 'shrink loop must not leave an orphan bare heading')
  }

  // No-signal prefix fallback: bare heading fits, its large child does not -> must not emit bare heading alone.
  const noSignalBare = [
    '## Huge section',
    '',
    'word '.repeat(120),
    '',
    '## Small note',
    'fits cleanly on its own.',
  ].join('\n')
  const fallback = budgetedView({
    text: noSignalBare,
    contextText: 'completely unrelated gardening query',
    budget: 80,
    count: estimateTokens,
  })
  assert.ok(fallback, 'non-bare block still survives no-signal fallback')
  assert.equal(fallback.text.includes('## Huge section'), false, 'no-signal fallback drops orphaned bare heading')
  assert.ok(fallback.text.includes('## Small note'), 'real non-bare block survives')
})

check('evidenceHints extracts [[page:...]] wikilinks and budgetedView supports estimateCalibratedTokens', () => {
  const hints = evidenceHints('See [[page:p1]] and [[page:core/arch]] plus `lib/client.js`.')
  assert.deepEqual(hints, ['page p1', 'page core/arch'])

  const context = 'Inspect lib/client.js surveyCodebase'
  const text = [
    '### Unrelated trivia\nold log details that do not match anything here.',
    '### Surveyor\n- `lib/client.js` `surveyCodebase` creates `survey:codebase-map` ([[page:arch1]]).',
  ].join('\n\n')
  const calibrated = budgetedView({
    text,
    contextText: context,
    budget: 220,
    count: estimateCalibratedTokens,
  })
  assert.ok(calibrated, 'budgetedView succeeds with calibrated counter')
  assert.ok(calibrated.tokens <= 220)
  assert.ok(calibrated.sources.includes('page arch1'))
})

check('evidenceHints handles file:line anchors and bare repo paths without capturing URLs', () => {
  assert.deepEqual(
    evidenceHints('Bug fixed in `lib/tokens.js:312:5` after checking docs/DETAIL.md#L12.'),
    ['path lib/tokens.js', 'path docs/DETAIL.md'],
  )
  assert.equal(
    needsEvidenceVerification('Failed before fix in lib/governor.js:488'),
    false,
    'bare repo path:line satisfies WikiTrace evidence anchor check',
  )
  assert.deepEqual(
    evidenceHints('See https://example.com/assets/app.js for browser info only.'),
    [],
    'HTTP URLs are never mistaken for local repo path anchors',
  )
})

check('evidenceHints preserves order, 2-hint cap, and dedup across mixed hint types', () => {
  const mixed = [
    'See commit 3f8a1c9, commit 3f8a1c9, [[page:arch1]], page: arch2,',
    'backtick `lib/tokens.js`, url https://example.com/a/b.js:10, and lib/view.js#L12.',
  ].join(' ')
  assert.deepEqual(evidenceHints(mixed), ['commit 3f8a1c9', 'page arch1'])

  const pathsOnly = 'Url https://example.com/a/b.js:10 vs lib/tokens.js:12 and `lib/view.js`.'
  assert.deepEqual(evidenceHints(pathsOnly), ['path lib/view.js', 'path lib/tokens.js'])
})

check('createMatcher.prepared matches createMatcher identically across repeated calls', () => {
  const block = [
    'Worker config handles `fix` and deployment retry.',
    '```js',
    'export const deployment = { fix: true, suffix: "prefix" }',
    '```',
  ].join('\n')
  const target = prepareMatchTarget(block)
  for (const query of [
    '',
    'completely unrelated prose',
    'Check fix in deployment prefix',
    'fix deployment',
    'prefix only',
  ]) {
    const matcher = createMatcher(query)
    const direct = matcher(block, Math.max(1, estimateTokens(block)))
    assert.equal(matcher.prepared(target), direct, `prepared matches direct for "${query}"`)
    assert.equal(matcher.prepared(target), direct, `cached prepared hit matches direct for "${query}"`)
  }
})

check('estimateTokens matches exact CJK and astral surrogate pair counts inside and outside fences', () => {
  // 2 CJK chars + 1 astral emoji (UTF-16 len 2, 1 codePoint) + 5 ASCII chars => length 9, cjk=2, other=7
  const plain = '测试😀abc12'
  assert.equal(estimateTokens(plain), Math.ceil(2 * 1 + 7 * 0.28))

  // Inside a fence: astral surrogate pair counts as 1 fenced codePoint and total length shrinks `other` accordingly
  const insideFence = '```js\n测试😀abc\n```'
  // len = 18; open `\`\`\`js` (5) + `\n` + close `\n\`\`\`` (3) are outside (`other`),
  // inside line `测试😀abc`: cjk=2, fenced=4 (1 surrogate pair + `abc`), remaining len = 18 - 2 - 4 = 12
  assert.equal(estimateTokens(insideFence), Math.ceil(2 * 1 + 4 * 0.38 + 12 * 0.28))
})

check('estimateCalibratedTokens and trimToBudget preserve exact char-scanner rules and monotonicity', () => {
  // Reference regex oracle matching the calibrated specification
  const CALIBRATED_RE = /'[A-Za-z]{1,2}| ?[A-Za-z]+|\d{1,3}|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|\s+|./gu
  const SUBWORD_RE = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+/g
  const oracle = (text) => {
    if (!text) return 0
    let total = 0
    for (const [chunk] of text.matchAll(CALIBRATED_RE)) {
      const first = chunk.codePointAt(0)
      if (first <= 32 || (first >= 127 && /^\s+$/u.test(chunk))) total += Math.ceil(chunk.length / 4)
      else if (
        (first >= 0x3040 && first <= 0x30ff)
        || (first >= 0x3400 && first <= 0x9fff)
        || (first >= 0xac00 && first <= 0xd7af)
        || (first >= 0xf900 && first <= 0xfaff)
        || (first >= 0xff00 && first <= 0xffef)
      ) total += 0.85
      else if (first === 39 && chunk.length > 1 && chunk.length <= 3 && /[A-Za-z]/.test(chunk[1])) total += 1
      else if (/[A-Za-z]/.test(chunk[first === 32 ? 1 : 0] ?? '')) {
        const subs = (first === 32 ? chunk.slice(1) : chunk).match(SUBWORD_RE) ?? []
        for (const s of subs) total += Math.ceil(s.length / 5)
      } else if (first >= 48 && first <= 57) total += 1
      else total += first > 127 ? 1.5 : Math.ceil(chunk.length / 3)
    }
    return Math.ceil(total)
  }

  const mixed = "It's ''foo HTTPServer aBCd XMLHttpRequest 12345 --- 'st 中文🚀café\u00a0\u3000\ufeff\uD800lone"
  for (let i = 0; i <= mixed.length; i += 1) {
    const sub = mixed.slice(0, i)
    assert.equal(estimateCalibratedTokens(sub), oracle(sub), `calibrated parity at prefix len ${i}`)
  }
  const allAscii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).join('')
  assert.equal(estimateCalibratedTokens(allAscii), oracle(allAscii))

  const trimmed = trimToBudget(`${mixed}\n`.repeat(12), 45, '\n…[cut]', estimateCalibratedTokens)
  assert.ok(trimmed.length > 0 && estimateCalibratedTokens(trimmed) <= 45)
})

console.log('view: all checks passed')
