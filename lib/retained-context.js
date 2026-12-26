/**
 * Read-only analysis of session documents retained before harness messages were
 * filtered out (v0.226.0). It never mutates Hindsight: the migration script
 * writes a backup plus a clean candidate per affected document for review.
 *
 * A retained turn has the shape the retention lane writes:
 *
 *   Session turn (project):
 *   User: <human prompt plus old harness reminders>
 *   Actions: [tool: …]
 *   Assistant: <reply>
 *
 * Only the User segment is cleaned. Assistant prose is model output and is
 * never rewritten; a block that looks like a reminder there may be a quotation.
 */

const SESSION_DOCUMENT_ID = /^dsh:session-[^:]+:\d+-\d+$/

const REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/gi
const UNCLOSED_REMINDER = /<system-reminder(?:\s[^>]*)?>[\s\S]*$/i
const SKILLS_BLOCK = /<available_skills>[\s\S]*?<\/available_skills>/gi
const GOAL_BLOCK = /<goal(?:_[a-z]+)?(?:\s[^>]*)?>[\s\S]*?<\/goal(?:_[a-z]+)?>/gi
// A 2000-character legacy retain could cut inside a goal wrapper before its
// closing tag. Such a host goal block owns the rest of the User segment.
const UNCLOSED_GOAL = /<goal(?:_[a-z]+)?(?:\s[^>]*)?>[\s\S]*$/i
const TIME_LINE = /^[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding step context:)[^\n]*(?:\n|$)/gim
const JOB_LINE = /^[ \t]*background job [^\n]*(?:\n|$)/gim
const RESIDUAL_HARNESS = /<(?:system-reminder|available_skills|goal(?:_[a-z]+)?)(?=[\s>])|^(?:[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding step context:)|[ \t]*background job )/im

export function isRetainedSessionDocument(id) {
  return SESSION_DOCUMENT_ID.test(String(id ?? ''))
}

/**
 * Strip known harness-authored blocks/lines from one retained User segment.
 *
 * @param {string} text
 * @returns {{ text: string, removedMarkers: string[], removedChars: number, residualHarness: boolean }}
 */
export function cleanRetainedUserText(text) {
  const original = String(text ?? '')
  let value = original
  const removed = new Set()
  // Detect nested markers (available_skills sits inside system-reminder) before
  // replacing the outer block so the report names every kind found.
  if (/<system-reminder(?:\s|>)/i.test(original)) removed.add('system-reminder')
  if (/<available_skills>/i.test(original)) removed.add('available-skills')
  if (/<goal(?:_[a-z]+)?(?:\s|>)/i.test(original)) removed.add('goal')
  if (/^[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding step context:)/m.test(original)) removed.add('time-context')
  if (/^[ \t]*background job /m.test(original)) removed.add('job-notice')
  const remove = (pattern, marker, onMatch = null) => {
    value = value.replace(pattern, (...args) => {
      removed.add(marker)
      if (onMatch) onMatch(args)
      return ''
    })
  }

  remove(REMINDER_BLOCK, 'system-reminder')
  // A truncated reminder (an old retain could cut at 2000 chars) has no closing
  // tag; everything from that opening tag to the end was host context.
  if (UNCLOSED_REMINDER.test(value)) {
    value = value.replace(UNCLOSED_REMINDER, '')
    removed.add('system-reminder')
  }
  remove(SKILLS_BLOCK, 'available-skills')
  remove(GOAL_BLOCK, 'goal')
  if (UNCLOSED_GOAL.test(value)) {
    value = value.replace(UNCLOSED_GOAL, '')
    removed.add('goal')
  }
  remove(TIME_LINE, 'time-context')
  remove(JOB_LINE, 'job-notice')

  value = value
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+\n/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return {
    text: value,
    removedMarkers: [...removed],
    removedChars: Math.max(0, original.length - value.length),
    residualHarness: RESIDUAL_HARNESS.test(value),
  }
}

/**
 * Locate the User segment inside a retained `dsh:session-*` document.
 * Returns null when the id or the expected layout does not apply.
 */
export function splitRetainedSessionText(originalText) {
  const text = String(originalText ?? '')
  const lines = text.split('\n')
  const userLine = lines.findIndex((line) => line === 'User:' || line.startsWith('User: '))
  if (userLine === -1) return null
  const first = lines[userLine] === 'User:' ? '' : lines[userLine].slice('User: '.length)
  let delimiter = lines.length
  for (let index = userLine + 1; index < lines.length; index += 1) {
    if (/^(?:Actions|Assistant):/.test(lines[index])) {
      delimiter = index
      break
    }
  }
  const userText = [first, ...lines.slice(userLine + 1, delimiter)].join('\n')
  return { lines, userLine, delimiter, userText }
}

/**
 * Build a clean candidate for one retained session document. Pure; no network.
 *
 * @param {string} id document_id
 * @param {string} originalText
 * @returns {object}
 */
export function analyzeRetainedDocument(id, originalText) {
  const base = {
    id: String(id ?? ''),
    applicable: false,
    affected: false,
    action: 'not-applicable',
    detectedMarkers: [],
    removedMarkers: [],
    userCharsBefore: 0,
    userCharsAfter: 0,
    removedChars: 0,
    residualHarness: false,
    emptyUser: false,
    cleanedText: null,
  }
  if (!isRetainedSessionDocument(id)) return base
  base.applicable = true
  const parts = splitRetainedSessionText(originalText)
  if (!parts) {
    const text = String(originalText ?? '')
    if (text.startsWith('Session turn') && /\nAssistant:/.test(text)) {
      return { ...base, action: 'no-user-turn', residualHarness: false }
    }
    return { ...base, action: 'unparsed', residualHarness: true }
  }
  const cleaned = cleanRetainedUserText(parts.userText)
  const affected = cleaned.removedMarkers.length > 0 || cleaned.residualHarness
  const emptyUser = cleaned.text.length === 0
  const action = !affected
    ? 'unchanged'
    : emptyUser || cleaned.residualHarness
      ? 'manual-review'
      : 'clean-candidate'
  let cleanedText = null
  if (action === 'clean-candidate') {
    const prefix = parts.lines.slice(0, parts.userLine).join('\n')
    const suffix = parts.delimiter < parts.lines.length
      ? `\n${parts.lines.slice(parts.delimiter).join('\n')}`
      : ''
    cleanedText = `${prefix ? `${prefix}\n` : ''}User: ${cleaned.text}${suffix}`
  }
  return {
    ...base,
    affected,
    action,
    detectedMarkers: cleaned.removedMarkers,
    removedMarkers: cleaned.removedMarkers,
    userCharsBefore: parts.userText.length,
    userCharsAfter: cleaned.text.length,
    removedChars: cleaned.removedChars,
    residualHarness: cleaned.residualHarness || emptyUser,
    emptyUser,
    cleanedText,
  }
}

/** Summarize per-document analysis rows for a dry-run report. */
export function summarizeRetainedContext(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  const applicable = list.filter((row) => row.applicable)
  const affected = applicable.filter((row) => row.affected)
  const count = (action) => applicable.filter((row) => row.action === action).length
  return {
    scanned: list.length,
    sessionDocuments: applicable.length,
    affected: affected.length,
    cleanCandidates: count('clean-candidate'),
    manualReview: count('manual-review'),
    unchanged: count('unchanged'),
    noUserTurn: count('no-user-turn'),
    unparsed: count('unparsed'),
    removedChars: affected.reduce((sum, row) => sum + (row.removedChars ?? 0), 0),
    markerCounts: affected.reduce((out, row) => {
      for (const marker of row.detectedMarkers ?? []) out[marker] = (out[marker] ?? 0) + 1
      return out
    }, {}),
  }
}
