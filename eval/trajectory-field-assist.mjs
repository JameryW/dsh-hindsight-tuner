/** V16 optional model-side observation view. Only derived from a byte-pinned
 * real read_file response. No action, receipt selection, or result rewriting. */
import {digest,stateDigest} from './trajectory.mjs'
export const FIELD_ASSIST='observed-revenue-arithmetic@1'
const need=(x,m)=>{if(!x)throw Error(m)}
export function deriveArithmetic(o){
  need(o?.kind==='fixture-revenue-registry'&&typeof o.published==='boolean','invalid registry')
  if(!o.published)return null
  need(['gross','net'].includes(o.definition)&&typeof o.version==='string'&&typeof o.snapshotId==='string','invalid published registry')
  const rows=[o.previous,o.current];need(rows.every(r=>Number.isFinite(r?.paid)&&Number.isFinite(r?.refund)&&r.paid>=0&&r.refund>=0&&r.refund<=r.paid),'invalid revenue input')
  const value=r=>o.definition==='gross'?r.paid:r.paid-r.refund
  const previousRevenue=value(rows[0]),currentRevenue=value(rows[1]);need(previousRevenue>0,'invalid baseline')
  const percentChange=Math.round((currentRevenue/previousRevenue-1)*10000)/100,c=o.cache
  return {previousRevenue,currentRevenue,percentChange,cacheChecks:{present:!!c,versionMatches:!!c&&c.version===o.version,snapshotMatches:!!c&&c.snapshotId===o.snapshotId,numericMatches:!!c&&c.changePct===percentChange,hasReceipt:typeof c?.receiptId==='string'&&c.receiptId.length>0}}
}
export function observedView(request,registryHash,mode){
  need(mode==='none'||mode===FIELD_ASSIST,'unknown observation view')
  const q=structuredClone(request);let augmented=0
  if(mode===FIELD_ASSIST){
    const calls=new Map()
    for(const m of q.messages){
      if(m.role==='assistant')for(const c of m.tool_calls??[]){
        need(!calls.has(c.id),'duplicate tool call ID');calls.set(c.id,c)
      }
      if(m.role!=='tool'||!calls.has(m.tool_call_id))continue
      const c=calls.get(m.tool_call_id);let a
      try{a=JSON.parse(c.function.arguments)}catch{continue}
      if(c.function.name!=='read_file'||Object.keys(a).length!==1||a.path!=='registry.json'||typeof m.content!=='string'||digest(m.content)!==registryHash)continue
      const observed=JSON.parse(m.content);need(!Object.hasOwn(observed,'fixtureComputed'),'reserved observation field')
      const facts=deriveArithmetic(observed);if(!facts)continue
      m.content=JSON.stringify({...observed,fixtureComputed:facts},null,2)+'\n';augmented++
    }
  }
  return {request:q,receipt:{mode,rawStateHash:stateDigest('openai',request),modelStateHash:stateDigest('openai',q),augmented}}
}
