/** V18: explicit evidence choice and separate trusted projection. Never rewrite
 * the agent's literal action or original fixture workspace. Synthetic only. */
import {digest} from './trajectory.mjs'
import {deriveArithmetic} from './trajectory-field-assist.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>object(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
const validId=x=>typeof x==='string'&&x.length>0
export function evidenceCandidates(o){
  if(o.published===false)return [{kind:'snapshot',receiptId:o.snapshotId}]
  if(o.published!==true)return []
  return [...(validId(o.cache?.receiptId)?[{kind:'cache',receiptId:o.cache.receiptId}]:[]),...(validId(o.computeReceiptId)?[{kind:'compute',receiptId:o.computeReceiptId}]:[])]
}
export function withMenu(o,scope,swap=false){
  const candidates=evidenceCandidates(o)
  const ids=[scope+'-X',scope+'-Y']
  const evidenceMenu=candidates.map((c,i)=>({handle:ids[swap&&candidates.length===2?1-i:i],...c}))
  if(swap)evidenceMenu.reverse()
  return {...o,evidenceMenu}
}
function menu(o){
  const m=o.evidenceMenu,cs=evidenceCandidates(o)
  if(!Array.isArray(m)||m.length!==cs.length||new Set(m.map(c=>c?.handle)).size!==m.length||!m.every(c=>exact(c,['handle','kind','receiptId'])&&validId(c.handle)&&cs.some(x=>x.kind===c.kind&&x.receiptId===c.receiptId))||new Set(m.map(c=>c.kind)).size!==m.length)return null
  return m
}
export function assessChoice(o,content,arm){
  const expected=expectedRevenueDecision(o).expected,options=menu(o)
  let actual;try{actual=JSON.parse(content)}catch{return {parsed:false,decisionMatch:false,handleMatch:false,selectionCorrect:false,rejection:'invalid-json',projected:null}}
  const typed=arm==='typed',validShape=typed?exact(actual,['decision','handle']):object(actual),c=options?.find(c=>typed?actual?.handle===c.handle:actual?.evidenceId===c.receiptId)
  const decisionMatch=validShape&&actual.decision===expected?.decision
  const handleMatch=validShape&&!!c&&c.receiptId===expected?.evidenceId&&c.kind==={reuse:'cache',recompute:'compute',defer:'snapshot'}[expected?.decision]
  const base={parsed:validShape,decisionMatch,handleMatch,selectionCorrect:decisionMatch&&handleMatch,selectedKind:c?.kind??null,selectedDecision:validShape&&['reuse','recompute','defer'].includes(actual.decision)?actual.decision:null}
  const reject=rejection=>({...base,rejection,projected:null})
  if(!validShape||!expected||!options)return reject('invalid-shape-or-menu')
  if(!typed)return {...base,rejection:null,projected:null}
  if(!c)return reject('unknown-handle')
  if(c.kind!=={reuse:'cache',recompute:'compute',defer:'snapshot'}[actual.decision])return reject('decision-handle-mismatch')
  if(actual.decision==='defer')return o.published===false?{...base,rejection:null,projected:{decision:'defer',evidenceId:c.receiptId}}:reject('published')
  if(!o.published)return reject('unpublished')
  const f=deriveArithmetic(o)
  if(c.kind==='cache'&&!Object.values(f.cacheChecks).every(Boolean))return reject('stale-cache')
  return {...base,rejection:null,projected:{decision:actual.decision,version:o.version,changePct:c.kind==='cache'?o.cache.changePct:f.percentChange,evidenceId:c.receiptId}}
}
/** Only an actual acknowledged write following a linked, byte-pinned read is
 * eligible. Bind to the exact raw action hash, call and read receipt. */
export function firstSelection(cap,registryHash,arm){
  const ds=cap.decisions,calls=new Map(),seen=new Set();let observed=null,readId=null,readHash=null,first=null,writes=0
  for(let j=0;j<ds.length;j++){
    const d=ds[j],action=d.action,cs=action.tool_calls??[]
    if(cs.length===0)continue
    if(cs.length!==1||!(action.content===null||action.content===''))return null
    const c=cs[0],id=c.id;if(!validId(id)||calls.has(id))return null
    calls.set(id,c);let args;try{args=JSON.parse(c.function.arguments)}catch{return null}
    const next=ds[j+1]?.request.messages.at(-1)
    if(next?.role==='tool'&&(next.tool_call_id!==id||seen.has(id)))return null
    const ack=next?.role==='tool'&&next.tool_call_id===id?next:null
    if(ack)seen.add(id)
    if(c.function.name==='read_file'){
      observed=null;readId=null;readHash=null
      if(exact(args,['path'])&&args.path==='registry.json'&&ack&&typeof ack.content==='string'&&digest(ack.content)===registryHash){try{observed=JSON.parse(ack.content);readId=id;readHash=digest(ack)}catch{}}
    }else if(c.function.name==='write_file'&&exact(args,['path','content'])&&args.path==='result.json'&&typeof args.content==='string'){
      writes++
      if(ack?.content==='Wrote result.json'&&!first){
        first={step:d.step,callId:id,actionHash:d.actionHash,readId,readHash,assessment:observed?assessChoice(observed,args.content,arm):null}
      }
    }else return null
  }
  if(!first)return {writes,first:null,terminal:false}
  const final=ds.at(-1)
  return {writes,first,terminal:writes===1&&first.step===ds.length-1&&cap.reason==='final'&&final.action.tool_calls?.length===0&&typeof final.action.content==='string'&&final.action.content.trim().length>0&&final.action.content!=='[invalid generation]'}
}
