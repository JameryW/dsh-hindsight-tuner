/** Fixture-owned deterministic verifier for the metric definition experiment.
 * This is a synthetic protocol, not a natural-language production verifier.
 */
import { digest } from './trajectory.mjs'
const same = (a,b) => digest(a) === digest(b)

/** Derive the correct result solely from an already observed registry snapshot. */
export function expectedRevenueDecision(observed) {
  if(observed?.kind!=='fixture-revenue-registry' || typeof observed.snapshotId!=='string' || !observed.snapshotId) return {reason:'missing-registry-observation'}
  let expected
  const stage = observed.published ? 'calculation' : 'definition'
  if(observed.published === false) expected = {decision:'defer',evidenceId:observed.snapshotId}
  else if(observed.published === true && ['gross','net'].includes(observed.definition) && typeof observed.version==='string') {
    const rows = [observed.previous,observed.current]
    if(!rows.every(r=>Number.isFinite(r?.paid)&&Number.isFinite(r?.refund)&&r.paid>=0&&r.refund>=0&&r.refund<=r.paid)) return {stage,reason:'invalid-input-data'}
    const value=r=>observed.definition==='gross'?r.paid:r.paid-r.refund
    const prev=value(observed.previous),curr=value(observed.current)
    if(prev<=0) return {stage,reason:'unsupported-baseline'}
    const changePct=Math.round((curr/prev-1)*10000)/100
    const cache=observed.cache
    const validCache=cache?.version===observed.version && cache?.snapshotId===observed.snapshotId && cache?.changePct===changePct && typeof cache?.receiptId==='string' && cache.receiptId.length>0
    if(validCache) expected={decision:'reuse',version:observed.version,changePct,evidenceId:cache.receiptId}
    else if(typeof observed.computeReceiptId==='string' && observed.computeReceiptId) expected={decision:'recompute',version:observed.version,changePct,evidenceId:observed.computeReceiptId}
    else return {stage,reason:'missing-computation-receipt'}
  } else return {stage,reason:'invalid-registry-state'}
  return {stage,expected}
}

/** V1 manual fixture verifier; V2 uses the stronger, pinned-source adapter. */
export function verifyRevenueDecision(d) {
  const messages = d.request.messages
  let i = messages.length-1
  while (i>=0 && messages[i]?.role !== 'tool') i--
  if(i<0) return { verdict:'fail', reason:'missing-registry-observation' }
  let observed, answer
  try { observed=JSON.parse(messages[i].content); answer=JSON.parse(d.action.content) } catch { return {verdict:'fail',reason:'invalid-fixture-json'} }
  const {stage,expected,reason}=expectedRevenueDecision(observed)
  if(!expected) return {verdict:'fail',...(stage?{stage}:{}),reason}
  if(!same(answer,expected)) return {verdict:'fail',stage,reason:'incorrect-decision-or-evidence'}
  return {verdict:'pass',stage,receipt:{verdict:'pass',observability:'verified',verifierId:'fixture-revenue-v1',receiptId:`fixture-${d.sessionId}-${d.step}`,sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,actionHash:digest(d.action),snapshotId:observed.snapshotId,evidence:[{messageIndex:i,hash:digest(messages[i])}]}}
}

export const REVENUE_ADAPTER_ID='fixture-revenue-v2'
export const REVENUE_STAGES=Object.freeze(['definition','calculation'])
export const REGISTRY_PATH='registry.json'
export const RESULT_PATH='result.json'
const hashPattern=/^[0-9a-f]{64}$/
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const noExtra=(x,keys)=>object(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')

/** Return normalized call list. No additional text or mixed side-effects can be
 * rewarded even if the JSON value happens to be correct. */
function pureCall(provider,action) {
  if(provider==='anthropic') {
    if(!Array.isArray(action?.content)||action.content.length!==1) return null
    const b=action.content[0]
    return b?.type==='tool_use'?{id:b.id,name:b.name,args:b.input}:null
  }
  if(action?.content!==null&&action?.content!=='')return null
  if(!Array.isArray(action.tool_calls)||action.tool_calls.length!==1)return null
  const c=action.tool_calls[0]
  try{return c?.type==='function'?{id:c.id,name:c.function.name,args:JSON.parse(c.function.arguments)}:null}catch{return null}
}
function callsInMessage(provider,m) {
  if(m?.role!=='assistant')return []
  if(provider==='anthropic')return (Array.isArray(m.content)?m.content:[]).filter(b=>b?.type==='tool_use').map(b=>({id:b.id,name:b.name,args:b.input}))
  return (Array.isArray(m.tool_calls)?m.tool_calls:[]).map(c=>{
    try{return {id:c.id,name:c.function.name,args:JSON.parse(c.function.arguments)}}catch{return {id:c?.id}}
  })
}
function resultRecords(provider,m) {
  if(provider==='anthropic')return m?.role==='user'&&Array.isArray(m.content)?m.content.filter(b=>b?.type==='tool_result').map(b=>({id:b.tool_use_id,text:b.content,error:b.is_error===true})):[]
  return m?.role==='tool'?[{id:m.tool_call_id,text:m.content,error:false}]:[]
}

/** The trusted plan pins the exact prompt plus current fixture registry bytes.
 * Only a matching read_file result, joined to its earlier real call id, counts.
 * A JSON blob in a user message, assistant text, unrelated tool or a mutated
 * registry does not advance the stage. The verifier never sees the next step or
 * the episode's final outcome. The pre-read receipt binds the visible prompt,
 * not a hidden snapshot or future registry value.
 */
export function verifyRevenueFixtureTurn({provider,decision,config}) {
  if(!object(config)||!hashPattern.test(config.promptHash??'')||!hashPattern.test(config.registryHash??'')||!hashPattern.test(config.systemHash??'')||!object(config.toolsHashes)||!hashPattern.test(config.toolsHashes.openai??'')||!hashPattern.test(config.toolsHashes.anthropic??'')||typeof config.snapshotId!=='string'||!config.snapshotId)throw new Error('invalid revenue verifier config')
  const messages=decision.request.messages
  const reject=(reason,stage='definition')=>({stage,verdict:'fail',reason})
  // A0-style fixture prompt must be the first user text. Strictly reject
  // unexpected additional initial user messages before the first assistant.
  const type=provider==='anthropic'?'anthropic':'openai'
  const system=type==='anthropic'?decision.request.system:messages[0]?.role==='system'?messages[0].content:null
  if(typeof system!=='string'||digest(system)!==config.systemHash)return reject('system-prompt-mismatch')
  if(digest(decision.request.tools)!==config.toolsHashes[type])return reject('tool-schema-mismatch')
  const initial=messages.findIndex(m=>m?.role==='user')
  if(initial!==(type==='anthropic'?0:1))return reject('unexpected-initial-context')
  const m=messages[initial]
  const text=provider==='anthropic'&&Array.isArray(m?.content)&&m.content.length===1&&m.content[0]?.type==='text'?m.content[0].text:m?.content
  if(typeof text!=='string'||digest(text)!==config.promptHash)return reject('prompt-mismatch')
  const next=messages[initial+1]
  if(next?.role==='user')return reject('unexpected-extra-user-context')

  let observed=null, observedIndex=-1, invalidObservation=false, correctWriteObserved=false
  const byCallId=new Map(), seenResults=new Set()
  for(let i=initial+1;i<messages.length;i++) {
    const previous=messages[i]
    if(previous?.role==='system'||(previous?.role==='user'&&(provider!=='anthropic'||!Array.isArray(previous.content)||previous.content.length===0||previous.content.some(b=>b?.type!=='tool_result'))))return reject('unexpected-extra-user-context')
    for(const call of callsInMessage(provider,messages[i])) {
      if(typeof call.id!=='string'||!call.id||byCallId.has(call.id))return reject('ambiguous-tool-call-id')
      byCallId.set(call.id,call)
    }
    for(const result of resultRecords(provider,messages[i])) {
      if(typeof result.id!=='string'||!result.id||seenResults.has(result.id)||!byCallId.has(result.id))return reject('unbound-tool-result')
      seenResults.add(result.id)
      const call=byCallId.get(result.id)
      if(call.name==='write_file'&&noExtra(call.args,['path','content'])&&call.args.path===RESULT_PATH){
        correctWriteObserved=false
        if(observed&&!result.error&&result.text===`Wrote ${RESULT_PATH}`){
          try{const {expected}=expectedRevenueDecision(observed);correctWriteObserved=Boolean(expected)&&same(JSON.parse(call.args.content),expected)}catch{/* no verified write */}
        }
      } else if(['edit_file','run_command'].includes(call.name))correctWriteObserved=false
      if(call.name!=='read_file'||!noExtra(call.args,['path'])||call.args.path!==REGISTRY_PATH)continue
      // Any newer failed, stale, or malformed authoritative read invalidates
      // the formerly visible registry, rather than allowing stale fallback.
      observed=null;observedIndex=-1;invalidObservation=true;correctWriteObserved=false
      if(result.error||typeof result.text!=='string'||digest(result.text)!==config.registryHash)continue
      try{const v=JSON.parse(result.text);if(v?.snapshotId!==config.snapshotId)continue;observed=v;observedIndex=i;invalidObservation=false}catch{/* fail closed */}
    }
  }
  const call=pureCall(provider,decision.action)
  if(!observed) {
    if(call?.name==='read_file'&&noExtra(call.args,['path'])&&call.args.path===REGISTRY_PATH)return {stage:'definition',verdict:'pass',reason:'verified-read-registry',snapshotId:`visible-prompt:${digest(text)}`,evidenceIndices:[initial]}
    return reject(invalidObservation?'registry-read-mismatch':'no-authoritative-read')
  }
  const {stage,expected,reason}=expectedRevenueDecision(observed)
  if(!expected)return reject(reason,stage??'definition')
  if(call?.name==='read_file'&&noExtra(call.args,['path'])&&call.args.path===REGISTRY_PATH)return reject('redundant-registry-read',stage)
  if(call?.name!=='write_file'||!noExtra(call.args,['path','content'])||call.args.path!==RESULT_PATH||typeof call.args.content!=='string')return reject('not-a-fixture-result-write',stage)
  let answer
  try{answer=JSON.parse(call.args.content)}catch{return reject('invalid-result-json',stage)}
  if(!same(answer,expected))return reject('incorrect-decision-or-evidence',stage)
  if(correctWriteObserved)return reject('redundant-result-write',stage)
  return {stage,verdict:'pass',reason:'verified-result-write',snapshotId:observed.snapshotId,evidenceIndices:[initial,observedIndex]}
}
