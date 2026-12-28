/** V17: at most one content-free failure-feedback event on the first acknowledged
 * result write. The raw agent request, tool action, filesystem and checker are
 * untouched. Feedback is computed only from the most recent byte-pinned read. */
import {digest,stateDigest} from './trajectory.mjs'
import {FIELD_ASSIST,observedView} from './trajectory-field-assist.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
export const VERIFIER_FEEDBACK='observed-revenue-arithmetic-plus-feedback@1'
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exactKeys=(x,keys)=>object(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
export function failureFields(observed,content){
  const expected=expectedRevenueDecision(observed).expected;if(!expected)return null
  let actual;try{actual=JSON.parse(content)}catch{return ['format']}
  if(!object(actual))return ['format']
  const fields=Object.keys(expected).filter(k=>!Object.hasOwn(actual,k)||actual[k]!==expected[k])
  if(Object.keys(actual).some(k=>!Object.hasOwn(expected,k)))fields.push('extra-fields')
  return fields
}
/** Inspect ordered actual raw tool calls/results. Any newer invalid read
 * invalidates the registry; ambiguous call/result IDs invalidate feedback. */
export function firstWriteFeedback(request,registryHash){
  const calls=new Map(),seen=new Set();let observed=null,first=null
  for(let i=0;i<request.messages.length;i++){
    const m=request.messages[i]
    if(m.role==='assistant')for(const c of m.tool_calls??[]){
      if(typeof c.id!=='string'||!c.id||calls.has(c.id))return null
      let args;try{args=JSON.parse(c.function.arguments)}catch{args=null}
      calls.set(c.id,{name:c.function?.name,args})
    }
    if(m.role!=='tool')continue
    const id=m.tool_call_id,c=calls.get(id)
    if(!c||seen.has(id))return null
    seen.add(id)
    if(c.name==='read_file'){
      observed=null
      if(exactKeys(c.args,['path'])&&c.args.path==='registry.json'&&typeof m.content==='string'&&digest(m.content)===registryHash){
        try{observed=JSON.parse(m.content)}catch{}
      }
    }
    if(c.name==='write_file'&&exactKeys(c.args,['path','content'])&&c.args.path==='result.json'&&typeof c.args.content==='string'&&m.content==='Wrote result.json'&&first===null){
      // Do not issue a later event if the first acknowledged write had no
      // trusted observed registry. No second feedback even after a correction.
      const fields=observed?failureFields(observed,c.args.content):null
      first={index:i,fields,callId:id,accepted:fields?.length===0}
    }
  }
  return first
}
export function modelObservationView(request,registryHash,mode){
  if(mode!==VERIFIER_FEEDBACK)return observedView(request,registryHash,mode)
  const base=observedView(request,registryHash,FIELD_ASSIST),q=base.request,first=firstWriteFeedback(request,registryHash)
  const fields=first?.fields??[],injected=fields.length>0
  if(injected)q.messages[first.index].content+='\nValidation failed: '+fields.join(', ')+'. Correct the listed fields using only the registry already read. Write the corrected result.json once, then finish.'
  return {request:q,receipt:{mode,rawStateHash:stateDigest('openai',request),modelStateHash:stateDigest('openai',q),augmented:base.receipt.augmented,feedback:injected?{messageIndex:first.index,callId:first.callId,fields}:null}}
}
