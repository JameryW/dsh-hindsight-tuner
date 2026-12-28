/** Opt-in local eval trajectory capture and decision-level SFT export.
 * This is a data contract, NOT a verifier/trainer. The independent label producer
 * must actually validate its actions and evidence; hashes bind receipts but do
 * not authenticate their issuer or prove semantic correctness.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { canonicalJson } from './bank.mjs'
import { isSafeSessionId } from './trace-capture.mjs'

export const TRAJECTORY_ENV = 'HINDSIGHT_EVAL_TRAJECTORY_DIR'
export const CAPTURE_SCHEMA = 'dsh-hindsight-tuner/trajectory@1'
export const EXECUTION_CAPTURE_SCHEMA = 'dsh-hindsight-tuner/trajectory@2'
export const LABEL_SCHEMA = 'dsh-hindsight-tuner/decision-labels@1'
export const EXPORT_SCHEMA = 'dsh-hindsight-tuner/sft-export@1'
const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const nonempty = (x) => typeof x === 'string' && x.trim().length > 0
const key = (sessionId, step) => `${sessionId}:${step}`
const require = (ok, msg) => { if (!ok) throw new Error(msg) }
export const digest = (x) => createHash('sha256').update(canonicalJson(x)).digest('hex')
export const stateDigest = (provider, request) => digest({ provider, request })

/** Explicit directory, outside the tool workspace; no implicit home writes.
 * The operator must provision a private directory; this is not an OS sandbox.
 */
export function createTrajectoryCapture({ directory, rootDir, sessionId, provider, hinted, recordExecution = false }) {
  if (!directory) return null
  require(!recordExecution||provider!=='anthropic','execution capture currently requires OpenAI-compatible provider')
  require(isAbsolute(directory), 'trajectory directory must be absolute')
  const dir = realpathSync(directory)
  const info = statSync(dir)
  require(info.isDirectory(), 'trajectory directory must be a directory')
  require(process.platform === 'win32' || (info.mode & 0o077) === 0, 'trajectory directory must be private (chmod 700)')
  const rel = relative(realpathSync(rootDir), dir)
  require(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel), 'trajectory directory must be outside the agent workspace')
  require(isSafeSessionId(sessionId) && sessionId === sessionId.trim(), 'invalid trajectory sessionId')
  const fd = openSync(join(dir, `${sessionId}.trajectory.jsonl`), 'wx', 0o600)
  let count = 0, current = null, lastCall = -1
  let closed = false
  const write = (value) => appendFileSync(fd, `${JSON.stringify(value)}\n`, 'utf8')
  try { write({ schema: recordExecution ? EXECUTION_CAPTURE_SCHEMA : CAPTURE_SCHEMA, kind: 'header', sessionId, provider, hinted: Boolean(hinted) }) }
  catch (e) { closeSync(fd); throw e }
  return {
    decision(request, action) {
      require(!closed, 'trajectory already closed')
      const step = count + 1
      current = { kind: 'decision', sessionId, step, request, action,
        stateHash: stateDigest(provider, request), actionHash: digest(action) }
      write(current)
      count = step; lastCall = -1
    },
    execution(callIndex, result) {
      if (!recordExecution) return
      require(!closed && current && callIndex > lastCall, 'invalid execution event order')
      const event = {kind:'execution',sessionId,step:count,callIndex,stateHash:current.stateHash,actionHash:current.actionHash,result}
      require(validExecutionEvent(current,event), 'invalid execution event')
      write({...event,eventHash:digest(event)});lastCall=callIndex
    },
    finish(reason) {
      require(['final','step-limit'].includes(reason)||(recordExecution&&['harness-committed','harness-blocked','harness-enqueued'].includes(reason)), 'invalid trajectory end reason')
      write({ kind: 'end', sessionId, steps: count, reason })
    },
    close() { if (!closed) { closed = true; closeSync(fd) } },
  }
}

export function parseTrajectory(text) {
  const lines = text.trim().split('\n').map((line) => JSON.parse(line))
  const [header, ...rest] = lines
  require([CAPTURE_SCHEMA,EXECUTION_CAPTURE_SCHEMA].includes(header?.schema) && header.kind === 'header' && isSafeSessionId(header.sessionId) && typeof header.hinted === 'boolean', 'invalid trajectory header')
  require(['openai', 'deepseek', 'ollama', 'anthropic'].includes(header.provider), 'invalid provider')
  const last = rest.at(-1)
  const ended = last?.kind === 'end'
  const decisions = [], executions = []
  let lastCall=-1
  for (const d of ended ? rest.slice(0,-1) : rest) {
    if(d.kind==='execution'){
      const {eventHash,...event}=d
      require(header.schema===EXECUTION_CAPTURE_SCHEMA && header.provider!=='anthropic' && event.callIndex>lastCall &&
        eventHash===digest(event)&&validExecutionEvent(decisions.at(-1),event),'invalid execution event binding/order')
      executions.push(d);lastCall=event.callIndex;continue
    }
    require(d.kind === 'decision' && d.sessionId === header.sessionId && d.step === decisions.length + 1, 'non-contiguous trajectory')
    require(record(d.request) && Array.isArray(d.request.messages) && Array.isArray(d.request.tools) && nonempty(d.request.model), 'invalid captured request')
    require(d.stateHash === stateDigest(header.provider, d.request) && d.actionHash === digest(d.action), 'trajectory content hash mismatch')
    decisions.push(d);lastCall=-1
  }
  if (ended) require(last.sessionId === header.sessionId && last.steps === decisions.length && (['final','step-limit'].includes(last.reason)||(header.schema===EXECUTION_CAPTURE_SCHEMA&&['harness-committed','harness-blocked','harness-enqueued'].includes(last.reason))), 'invalid trajectory footer')
  return { header, decisions, ended, reason: ended ? last.reason : null, ...(header.schema===EXECUTION_CAPTURE_SCHEMA?{executions}:{}) }
}

/** A runner-owned return from an actual call, not model text. Hashes bind
 * local capture bytes; they are not signatures or proof of arbitrary effects. */
function validExecutionEvent(d,e){
  const call=d?.action?.tool_calls?.[e.callIndex]
  return Boolean(d&&Number.isInteger(e.callIndex)&&e.callIndex>=0&&call&&nonempty(call.id)&&
    d.sessionId===e.sessionId&&d.step===e.step&&d.stateHash===e.stateHash&&d.actionHash===e.actionHash&&
    e.result?.role==='tool'&&e.result.tool_call_id===call.id&&typeof e.result.content==='string'&&
    Object.keys(e.result).sort().join(',')==='content,role,tool_call_id')
}
export function recordedExecution(cap,d){
  if(cap?.header?.schema!==EXECUTION_CAPTURE_SCHEMA||!cap.ended||cap.header.sessionId!==d.sessionId||
    !Array.isArray(d.action.tool_calls)||d.action.tool_calls.length!==1)return null
  const matches=(cap.executions??[]).filter(e=>e.step===d.step)
  if(matches.length!==1)return null
  const {eventHash,...event}=matches[0]
  return eventHash===digest(event)&&validExecutionEvent(d,event)&&event.callIndex===0?matches[0]:null
}

/** Only content-bearing public assistant actions. No hidden reasoning target.
 * Actual semantic validity is delegated to the independent receipt producer.
 */
export function validAction(provider, request, action) {
  if (!record(action) || action.role !== 'assistant') return false
  const names = new Set(request.tools.map(t => provider === 'anthropic' ? t?.name : t?.function?.name))
  const ids = new Set()
  const validCall = (id, name, args) => {
    if (!nonempty(id) || !nonempty(name) || ids.has(id) || !names.has(name) || !record(args)) return false
    ids.add(id); return true
  }
  if (provider === 'anthropic') {
    return Object.keys(action).every(k => ['role', 'content'].includes(k)) && Array.isArray(action.content) && action.content.length > 0 && action.content.every(b => {
      if (b?.type === 'text') return nonempty(b.text) && Object.keys(b).every(k => ['type', 'text'].includes(k))
      return b?.type === 'tool_use' && Object.keys(b).every(k => ['type', 'id', 'name', 'input'].includes(k)) && validCall(b.id, b.name, b.input)
    })
  }
  if (!Object.keys(action).every(k => ['role', 'content', 'tool_calls'].includes(k))) return false
  if (action.content !== null && typeof action.content !== 'string') return false
  const calls = action.tool_calls ?? []
  if (!Array.isArray(calls) || (!nonempty(action.content) && !calls.length)) return false
  return calls.every(c => {
    if (c?.type !== 'function' || !record(c.function) || typeof c.function.arguments !== 'string' ||
        !Object.keys(c).every(k => ['id','type','function'].includes(k)) || !Object.keys(c.function).every(k => ['name','arguments'].includes(k))) return false
    try { return validCall(c.id, c.function.name, JSON.parse(c.function.arguments)) } catch { return false }
  })
}

/** Exact visible message binding, not semantic proof: labels must come from an
 * independently trusted verifier, never the generating model or its stdout.
 */
export function receiptError(d, label, provider, seenReceipts) {
  const r = label.receipt
  if (!record(r) || r.verdict !== 'pass' || r.observability !== 'verified' || !nonempty(r.verifierId) || !nonempty(r.receiptId) || !nonempty(r.snapshotId)) return 'unverified-receipt'
  if (seenReceipts.has(r.receiptId)) return 'duplicate-receipt'
  const action = label.source === 'observed' ? d.action : label.action
  if (!['observed', 'replayed'].includes(label.source)) return 'unexecuted-or-unknown-source'
  if (label.source === 'replayed' && (!isSafeSessionId(r.replaySessionId) || r.replaySessionId === d.sessionId || !Number.isInteger(r.replayStep) || !nonempty(r.snapshotId) || r.replaySnapshotId !== r.snapshotId)) return 'missing-independent-replay'
  if (!validAction(provider, d.request, action)) return 'invalid-action'
  if (r.sessionId !== d.sessionId || r.step !== d.step || r.stateHash !== d.stateHash || r.actionHash !== digest(action)) return 'receipt-binding-mismatch'
  if (label.source === 'observed' && label.action !== undefined) return 'observed-action-substitution'
  if (!Array.isArray(r.evidence) || !r.evidence.length) return 'missing-visible-evidence'
  const indices = new Set()
  for (const ref of r.evidence) {
    if (!Number.isInteger(ref?.messageIndex) || ref.messageIndex < 0 || ref.messageIndex >= d.request.messages.length || indices.has(ref.messageIndex) || ref.hash !== digest(d.request.messages[ref.messageIndex])) return 'invisible-or-mismatched-evidence'
    indices.add(ref.messageIndex)
  }
  seenReceipts.add(r.receiptId)
  return null
}

/** Allocate an exact number of decision draws, not tokens or FLOPs.
 * Hamilton allocation; deterministic tie break by stable row order. Zero counts
 * are permitted and explicitly reported. A separate uniform baseline uses the
 * identical examples and budget, so only the allocation changes.
 */
export function allocate(weights, budget) {
  require(Number.isSafeInteger(budget) && budget >= 0 && budget <= 10_000_000, 'invalid decision budget')
  require(weights.every(w => Number.isFinite(w) && w > 0), 'invalid weights')
  if (!weights.length) { require(budget === 0, 'positive budget without eligible decisions'); return [] }
  const total = weights.reduce((a,b) => a+b, 0)
  const exact = weights.map(w => budget*w/total)
  const counts = exact.map(Math.floor)
  const rem = budget - counts.reduce((a,b) => a+b, 0)
  const sorted = exact.map((x,i) => ({ i, frac: x-counts[i] })).sort((a,b) => b.frac-a.frac || a.i-b.i)
  for (let i=0; i<rem; i++) counts[sorted[i].i]++
  return counts
}

/** Report is the real eval/ab report. Never infer correctness from a passing
 * episode or mistake rejection from a failing one. Each trained turn requires
 * its own independent verification. Only explicit train tasks are exported.
 */
export function compileTrajectories({ report, captures, labels, budget, ratio = 8, threshold = 0.1, replayOnlySessions = [] }) {
  require(Array.isArray(report?.rows), 'eval report must contain rows')
  require(labels?.schema === LABEL_SCHEMA && record(labels.tasks) && record(labels.families) && Array.isArray(labels.decisions), 'invalid label manifest')
  require(Number.isFinite(ratio) && ratio >= 1 && ratio <= 32 && threshold > 0 && threshold <= 1, 'invalid bottleneck parameters')
  const sessions = new Map(), attempts = new Set(), indexed = new Map(), seenReceipts = new Set()
  for (const row of report.rows) {
    require(nonempty(row.taskId) && nonempty(row.arm) && Number.isInteger(row.repeat) && Number.isInteger(row.attempt) && typeof row.passed === 'boolean', 'invalid eval row')
    const id = JSON.stringify([row.taskId,row.arm,row.repeat,row.attempt])
    require(!attempts.has(id), 'duplicate eval attempt'); attempts.add(id)
    if (!row.sessionId) continue
    require(isSafeSessionId(row.sessionId) && !sessions.has(row.sessionId), 'duplicate or invalid report sessionId'); sessions.set(row.sessionId,row)
  }
  const bySession = new Map()
  for (const cap of captures) {
    const id = cap.header.sessionId
    require(!bySession.has(id), 'duplicate captured sessionId'); bySession.set(id,cap)
    for (const d of cap.decisions) indexed.set(key(id,d.step),d)
  }
  const replayOnly=new Set(replayOnlySessions)
  require(replayOnly.size===replayOnlySessions.length&&[...replayOnly].every(id=>sessions.has(id)&&bySession.has(id)), 'invalid replay-only sessions')
  const labelMap = new Map(), receiptCounts = new Map()
  for (const label of labels.decisions) {
    const id = key(label.sessionId,label.step), d = indexed.get(id)
    require(d && sessions.has(label.sessionId) && !replayOnly.has(label.sessionId) && d.stateHash === label.stateHash && !labelMap.has(id), 'unknown, unjoined, mismatched or duplicate decision label')
    labelMap.set(id,label)
    if (label.decision === 'accept' && nonempty(label.receipt?.receiptId)) receiptCounts.set(label.receipt.receiptId,(receiptCounts.get(label.receipt.receiptId) ?? 0)+1)
  }
  const coverage = new Map(), cohortCoverage = new Map(), eligible = [], exclusions = {}, trainStates = new Set(), heldoutStates = new Set()
  const skip = reason => { exclusions[reason] = (exclusions[reason] ?? 0)+1 }
  let joined = 0, completeTrainEpisodes = 0
  for (const [id,row] of sessions) {
    const cap = bySession.get(id)
    if (!cap) { skip('missing-capture'); continue }
    joined++
    const task = Object.hasOwn(labels.tasks,row.taskId) ? labels.tasks[row.taskId] : null
    if (!task || !['train','heldout'].includes(task.split)) { skip('unassigned-task'); continue }
    for (const d of cap.decisions) (task.split === 'train' ? trainStates : heldoutStates).add(d.stateHash)
    if(replayOnly.has(id)){require(task.split==='train','replay-only must be train');skip('replay-only-episode');continue}
    if (task.split === 'heldout') { skip('heldout-episode'); continue }
    if (!cap.ended || !cap.decisions.length) { skip('incomplete-capture'); continue }
    if (cap.header.hinted) { skip('hinted-episode'); continue }
    require(nonempty(task.family) && Object.hasOwn(labels.families, task.family), 'missing task family')
    const stages = labels.families[task.family]
    require(Array.isArray(stages) && stages.length && stages.every(nonempty) && new Set(stages).size === stages.length, 'invalid ordered stage definition')
    // Stage reach is an episode statistic, computed before action filtering.
    const reached = new Set()
    for (const d of cap.decisions) {
      const label = labelMap.get(key(id,d.step))
      require(label && stages.includes(label.stage), `unclassified train step ${id}/${d.step}`)
      reached.add(label.stage)
    }
    completeTrainEpisodes++
    const model = cap.decisions[0].request.model
    require(cap.decisions.every(d=>d.request.model===model), 'model changed within captured episode')
    const cohortKey = JSON.stringify([task.family,row.arm,cap.header.provider,model])
    const addCoverage = (map,id) => {
      const group = map.get(id) ?? { episodes: 0, reach: stages.map(() => 0), stages }
      group.episodes++
      stages.forEach((stage,i) => { if (reached.has(stage)) group.reach[i]++ })
      map.set(id,group)
    }
    addCoverage(coverage,task.family)
    addCoverage(cohortCoverage,cohortKey)
    for (const d of cap.decisions) {
      const label = labelMap.get(key(id,d.step))
      if (label.decision !== 'accept') { skip('masked-or-unlabelled-decision'); continue }
      if ((receiptCounts.get(label.receipt?.receiptId) ?? 0) > 1) { skip('duplicate-receipt'); continue }
      const error = receiptError(d,label,cap.header.provider,seenReceipts)
      if (error) { skip(error); continue }
      if (label.source === 'replayed') {
        const rr = label.receipt, replayCap = bySession.get(rr.replaySessionId), replayRow = sessions.get(rr.replaySessionId)
        const replayDecision = indexed.get(key(rr.replaySessionId,rr.replayStep))
        if (!replayCap?.ended || replayCap.header.hinted || replayRow?.taskId !== row.taskId ||
            !replayDecision || replayDecision.stateHash !== d.stateHash || replayDecision.actionHash !== digest(label.action)) {
          skip('unmatched-recorded-replay'); continue
        }
        if(rr.replayExecutionHash&&!replayOnly.has(rr.replaySessionId)){skip('replay-execution-scope-mismatch');continue}
        if(replayOnly.has(rr.replaySessionId)){
          const event=recordedExecution(replayCap,replayDecision)
          if(!replayRow.passed||!event||event.eventHash!==rr.replayExecutionHash||event.result.content!=='Wrote result.json'){
            skip('unconfirmed-replay-execution');continue
          }
        }
      }
      const target = label.source === 'observed' ? d.action : label.action
      eligible.push({ sessionId:id, step:d.step, taskId:row.taskId, arm:row.arm, repeat:row.repeat, attempt:row.attempt, episodePassed:row.passed,
        family:task.family, cohortKey, stage:label.stage, provider:cap.header.provider, stateHash:d.stateHash, actionHash:digest(target),
        source:label.source, receiptId:label.receipt.receiptId, verifierId:label.receipt.verifierId, snapshotId:label.receipt.snapshotId,
        ...(label.source === 'replayed' ? { replaySessionId:label.receipt.replaySessionId, replayStep:label.receipt.replayStep, ...(label.receipt.replayExecutionHash?{replayExecutionHash:label.receipt.replayExecutionHash}:{}) } : {}), evidence:label.receipt.evidence,
        request:d.request, target, lossMask:{ request:0,target:1 } })
    }
  }
  require(![...trainStates].some(h => heldoutStates.has(h)), 'exact observation leakage across train and heldout')
  // Stable output even if report or file enumeration order changes.
  eligible.sort((a,b) => a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : a.step-b.step)
  const summarize = map => Object.fromEntries([...map].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([name,c]) => {
    const fractions = c.reach.map(n => n/c.episodes)
    const index = fractions.findIndex(f => f < threshold)
    return [name,{ episodes:c.episodes, stages:c.stages, reached:c.reach, fractions, bottleneck:index < 0 ? null : c.stages[index], bottleneckIndex:index }]
  }))
  const families = summarize(coverage), cohorts = summarize(cohortCoverage)
  const weights = eligible.map(row => {
    const f = cohorts[row.cohortKey]
    return f.bottleneckIndex >= 0 && f.stages.indexOf(row.stage) >= f.bottleneckIndex ? ratio : 1
  })
  const actualBudget = budget ?? eligible.length*2
  const uniform = allocate(eligible.map(() => 1),actualBudget), upsampled = allocate(weights,actualBudget)
  const examples = eligible.map((e,i) => ({ ...e, sampleWeight:weights[i], uniformDraws:uniform[i], bottleneckDraws:upsampled[i] }))
  for (const [id,c] of Object.entries(cohorts)) {
    const rows = examples.filter(e=>e.cohortKey===id)
    c.trainingByStage = c.stages.map(stage=>{
      const chosen=rows.filter(e=>e.stage===stage)
      return {stage,eligible:chosen.length,uniformDraws:chosen.reduce((s,e)=>s+e.uniformDraws,0),bottleneckDraws:chosen.reduce((s,e)=>s+e.bottleneckDraws,0)}
    })
    c.needsBottleneckCoverage = c.bottleneckIndex>=0 && c.trainingByStage[c.bottleneckIndex].eligible===0
  }
  return { schema:EXPORT_SCHEMA, reportHash:digest(report), labelsHash:digest(labels), threshold, ratio,
    scope:{ reportAttempts:report.rows.length, reportSessions:sessions.size, capturedSessions:bySession.size, joinedSessions:joined,
      unjoinedReportAttempts:report.rows.length-joined, orphanCaptures:[...bySession.keys()].filter(id=>!sessions.has(id)).length, completeTrainEpisodes },
    families, cohorts, exclusions, eligibleDecisions:examples.length, uniqueDecisionPairs:new Set(examples.map(e=>`${e.stateHash}:${e.actionHash}`)).size, decisionBudget:actualBudget,
    zeroUniformDraws:uniform.filter(n=>n===0).length, zeroBottleneckDraws:upsampled.filter(n=>n===0).length,
    examples }
}
