/**
 * Regression: harness-authored context is neither view context nor a user turn
 * in a retained memory. DSH delivers runtime/skill/time/goal/job notices as
 * `user/message` events with their own source kind; only human, model and tool
 * messages are conversation text.
 *
 * Zero dependencies. Run with `node test/retain-context.mjs`.
 */
import assert from 'node:assert/strict'
import { classifyEventRole, extractCompletedExchanges } from '../lib/memory-lane.js'
import { isConversationSourceKind } from '../lib/view.js'

const source = (kind) => ({ kind })
const userEvent = (seq, kind, text) => ({
  type: 'user/message',
  seq,
  time: 1_800_000_000_000 + seq,
  data: { source: source(kind), content: [{ type: 'text', text }] },
})

assert.equal(isConversationSourceKind('user', 'plugin:hindsight'), true)
assert.equal(isConversationSourceKind('model', 'plugin:hindsight'), true)
assert.equal(isConversationSourceKind('tool', 'plugin:hindsight'), true)
assert.equal(isConversationSourceKind('', 'plugin:hindsight'), true, 'legacy source-less tests stay compatible')
assert.equal(isConversationSourceKind('skill-catalog', 'plugin:hindsight'), false)
assert.equal(isConversationSourceKind('runtime-context', 'plugin:hindsight'), false)
assert.equal(isConversationSourceKind('plugin:hindsight', 'plugin:hindsight'), false)
assert.equal(isConversationSourceKind('plugin:other', 'plugin:hindsight'), false)

const events = [
  userEvent(1, 'user', '请继续优化检索质量并检查设计'),
  userEvent(2, 'runtime-context', '<system-reminder>session settings</system-reminder>'),
  userEvent(3, 'skill-catalog', '<available_skills>godot game build</available_skills>'),
  userEvent(4, 'time-context', '<system-reminder>time sampled</system-reminder>'),
  userEvent(5, 'goal', 'goal round context'),
  userEvent(6, 'tool-jobs', 'background job finished'),
  userEvent(7, 'dsh-mnemon', 'another plugin injection'),
  userEvent(8, 'plugin:hindsight', 'our own memory injection'),
  {
    type: 'assistant/message',
    seq: 9,
    time: 1_800_000_000_009,
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '这是助手的回答，其中说明了设计审查的结论。' }] } },
  },
]

assert.equal(classifyEventRole(events[0], 'plugin:hindsight'), 'user')
for (const event of events.slice(1, 8)) {
  assert.equal(classifyEventRole(event, 'plugin:hindsight'), null, `${event.data.source.kind} is not a user turn`)
}
assert.equal(classifyEventRole(events[8], 'plugin:hindsight'), 'assistant')

const { exchanges } = extractCompletedExchanges(events, 0, 'plugin:hindsight')
assert.equal(exchanges.length, 1)
assert.equal(exchanges[0].userText, '请继续优化检索质量并检查设计', 'the retained User text is only the human prompt')
assert.equal(exchanges[0].userText.includes('system-reminder'), false)
assert.equal(exchanges[0].assistantText, '这是助手的回答，其中说明了设计审查的结论。')

console.log('retain-context: all checks passed')
