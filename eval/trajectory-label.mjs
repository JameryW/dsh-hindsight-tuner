/** Trusted offline automatic label production. The adapter receives one current
 * observation/action and a task-specific pinned config, never episode outcomes,
 * future turns, or arbitrary module names from untrusted input. */
import { digest, stateDigest, validAction, receiptError, LABEL_SCHEMA } from './trajectory.mjs'
import { isSafeSessionId } from './trace-capture.mjs'
import { REVENUE_ADAPTER_ID, REVENUE_STAGES, verifyRevenueFixtureTurn } from './trajectory-revenue-fixture.mjs'
export const PLAN_SCHEMA='dsh-hindsight-tuner/label-plan@1'
export const LABEL_AUDIT_SCHEMA='dsh-hindsight-tuner/label-audit@1'
const builtins=Object.freeze({[REVENUE_ADAPTER_ID]:verifyRevenueFixtureTurn})
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const nonempty=x=>typeof x==='string'&&x.trim().length>0
const require=(ok,msg)=>{if(!ok)throw new Error(msg)}
const sort=(a,b)=>a<b?-1:a>b?1:0

/** Adapter extension is an explicit trusted library-call contract, not an
 * executable path/module in the JSON plan. No network/model is invoked here. */
export function produceDecisionLabels({report,captures,plan,verifiers=builtins}) {
  require(Array.isArray(report?.rows),'eval report must contain rows')
  require(plan?.schema===PLAN_SCHEMA&&record(plan.tasks)&&record(plan.families),'invalid label plan')
  require(Array.isArray(captures)&&record(verifiers),'invalid captures/verifier registry')
  const taskIds=Object.keys(plan.tasks).sort(sort)
  for(const id of taskIds) {
    const t=plan.tasks[id]
    require(nonempty(id)&&record(t)&&['train','heldout','ignore'].includes(t.split),'invalid task assignment')
    if(t.split==='ignore')continue
    require(nonempty(t.family)&&Object.hasOwn(plan.families,t.family),'missing task family')
    const stages=plan.families[t.family]
    require(Array.isArray(stages)&&stages.length&&stages.every(nonempty)&&new Set(stages).size===stages.length,'invalid stage ordering')
    if(t.split==='train'){
      require(nonempty(t.verifier)&&Object.hasOwn(verifiers,t.verifier)&&typeof verifiers[t.verifier]==='function'&&record(t.config)&&Array.isArray(t.arms)&&t.arms.length&&t.arms.every(nonempty)&&new Set(t.arms).size===t.arms.length,'missing trusted verifier/config/arms')
      if(t.verifier===REVENUE_ADAPTER_ID)require(digest(stages)===digest(REVENUE_STAGES),'revenue verifier requires definition/calculation stage order')
    }
  }
  const sessions=new Map(), attempts=new Set(), bySession=new Map(), seenReceipts=new Set()
  const scope={reportAttempts:report.rows.length,joinedSessions:0,completeTrainEpisodes:0,heldoutEpisodes:0,ignoredEpisodes:0,orphanCaptures:0,missingCaptures:0,unjoinedAttempts:0,hintedEpisodes:0,incompleteEpisodes:0}
  for(const row of report.rows){
    require(nonempty(row.taskId)&&nonempty(row.arm)&&Number.isInteger(row.repeat)&&Number.isInteger(row.attempt)&&typeof row.passed==='boolean','invalid eval row')
    require(Object.hasOwn(plan.tasks,row.taskId),`unassigned report task: ${row.taskId}`)
    const id=JSON.stringify([row.taskId,row.arm,row.repeat,row.attempt]);require(!attempts.has(id),'duplicate eval attempt');attempts.add(id)
    if(!row.sessionId){scope.unjoinedAttempts++;continue}
    require(isSafeSessionId(row.sessionId)&&!sessions.has(row.sessionId),'invalid or duplicate report session');sessions.set(row.sessionId,row)
  }
  for(const cap of captures){
    const id=cap.header?.sessionId
    require(isSafeSessionId(id)&&!bySession.has(id)&&Array.isArray(cap.decisions)&&typeof cap.header.hinted==='boolean'&&typeof cap.ended==='boolean'&&['openai','deepseek','ollama','anthropic'].includes(cap.header.provider),'invalid or duplicate capture')
    for(const [i,d] of cap.decisions.entries())require(d.sessionId===id&&d.step===i+1&&d.stateHash===stateDigest(cap.header.provider,d.request)&&d.actionHash===digest(d.action),'capture hash or identity mismatch')
    bySession.set(id,cap);if(!sessions.has(id))scope.orphanCaptures++
  }
  const decisions=[],reasons={},trainStates=new Set(),heldoutStates=new Set(),usedVerifiers=new Set()
  const count=key=>{reasons[key]=(reasons[key]??0)+1}
  for(const [id,row] of [...sessions].sort(([a],[b])=>sort(a,b))){
    const cap=bySession.get(id),t=plan.tasks[row.taskId]
    if(!cap){scope.missingCaptures++;scope.unjoinedAttempts++;continue}
    scope.joinedSessions++
    if(t.split==='ignore'){scope.ignoredEpisodes++;continue}
    for(const d of cap.decisions)(t.split==='train'?trainStates:heldoutStates).add(d.stateHash)
    if(t.split==='heldout'){scope.heldoutEpisodes++;continue}
    if(!cap.ended||!cap.decisions.length){scope.incompleteEpisodes++;continue}
    if(cap.header.hinted){scope.hintedEpisodes++;continue}
    require(t.arms.includes(row.arm),`train arm not in trusted plan: ${row.taskId}/${row.arm}`)
    scope.completeTrainEpisodes++;usedVerifiers.add(t.verifier)
    for(const d of cap.decisions){
      // Deliberately do not pass the report (including outcome), neighboring
      // steps, capture object or filesystem paths to the adapter.
      const result=verifiers[t.verifier]({provider:cap.header.provider,decision:structuredClone(d),config:structuredClone(t.config)})
      require(record(result)&&['pass','fail','unknown'].includes(result.verdict)&&plan.families[t.family].includes(result.stage)&&nonempty(result.reason),'invalid verifier result')
      const label={sessionId:id,step:d.step,stateHash:d.stateHash,stage:result.stage,decision:'mask',source:'observed',reason:result.reason,receipt:null}
      if(result.verdict==='pass'){
        if(!validAction(cap.header.provider,d.request,d.action)){label.reason='invalid-action'}
        else{
          require(nonempty(result.snapshotId)&&Array.isArray(result.evidenceIndices)&&result.evidenceIndices.length&&result.evidenceIndices.every(i=>Number.isInteger(i)&&i>=0&&i<d.request.messages.length)&&new Set(result.evidenceIndices).size===result.evidenceIndices.length,'invalid verifier evidence')
          label.receipt={verdict:'pass',observability:'verified',verifierId:t.verifier,receiptId:`auto:${t.verifier}:${id}:${d.step}`,snapshotId:result.snapshotId,sessionId:id,step:d.step,stateHash:d.stateHash,actionHash:d.actionHash,evidence:result.evidenceIndices.map(i=>({messageIndex:i,hash:digest(d.request.messages[i])}))}
          require(!receiptError(d,label,cap.header.provider,seenReceipts),'generated receipt failed existing compiler contract')
          label.decision='accept'
        }
      }
      decisions.push(label);count(`${label.decision}:${label.reason}`)
    }
  }
  require(![...trainStates].some(h=>heldoutStates.has(h)),'exact observation leakage across train and heldout')
  // Strip verifier config (which can know task-specific authority details) from
  // the downstream label manifest; audit only retains hashes, not raw prompts.
  const labels={schema:LABEL_SCHEMA,tasks:Object.fromEntries(taskIds.map(id=>[id,{split:plan.tasks[id].split,family:plan.tasks[id].family??''}])),families:structuredClone(plan.families),decisions}
  return {labels,audit:{schema:LABEL_AUDIT_SCHEMA,planHash:digest(plan),reportHash:digest(report),capturesHash:digest([...captures].sort((a,b)=>sort(a.header.sessionId,b.header.sessionId))),labelsHash:digest(labels),scope,verifiers:[...usedVerifiers].sort(sort),accepted:decisions.filter(d=>d.decision==='accept').length,masked:decisions.filter(d=>d.decision==='mask').length,reasons}}
}
