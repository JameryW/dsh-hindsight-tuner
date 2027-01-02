/** V54 opt-in remote witness routing probe. Existing fixture supplies actual
 * independently running Source, Witness, Receiver, Destination and Guard
 * processes. V54 keeps raw proposals; V55 numeric mode adds a separately
 * scoped deterministic derivation. V56 adds a separate canonical pending
 * response, still through the same gate. No model-generated authority. */
import {effectFixture} from './trajectory-group-effect-probe.mjs'
import {evidenceReasons,selectRoute,ARMS} from './trajectory-evidence-routing.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {digest} from './trajectory.mjs'
import {numericRoute,NUMERIC_ARMS} from './trajectory-numeric-routing.mjs'
import {pendingRoute,PENDING_ARMS} from './trajectory-pending-routing.mjs'
const members=['a:1','b:1']
const need=(x,m)=>{if(!x)throw Error(m)}
const historyFor=c=>c.history??{authorized:true,failedAttempts:0,planSnapshot:c.observation.snapshotId}
export const REPLAY_ARMS=Object.freeze(['first','alternate','evidence-only'])
export function replayRoute(arm,view){
 need(REPLAY_ARMS.includes(arm),'invalid replay arm')
 const reasons=arm==='evidence-only'?evidenceReasons(view):[]
 return {path:arm==='alternate'||reasons.length?'alternate':'first',reasons,confidence:null}
}
export async function runWitnessRouting(cases,{mode='scripted',quorum=true,onRow=()=>{},onReview=null}={}){
 const arms=mode==='scripted'?ARMS:mode==='numeric'?NUMERIC_ARMS:mode==='pending'?PENDING_ARMS:REPLAY_ARMS,rows=[]
 need(['scripted','recorded','numeric','pending'].includes(mode)&&cases.length>0&&new Set(cases.map(c=>c.id)).size===cases.length,'invalid scenario cohort')
 for(const arm of arms){
  // One reset-to-finish *independent fixture per arm*, fresh witnessed epoch
  // for each case, so no effects are reused as current from preceding cases.
  const f=await effectFixture(true,true,quorum,quorum)
  try{
   await f.activate(f.initial)
   for(const c of cases){
    await f.activate(await f.prepare(c.observation))
    const session='routing-'+c.id,r=await f.call('read',session),history=historyFor(c)
    need(digest(r.observed)===digest(c.observation),'read differs from frozen case')
    const view=mode==='scripted'?{observation:r.observed,fast:c.fast,history,slowBudget:c.slowBudget}:{observation:r.observed,result:c.first,history}
    const numeric=mode==='numeric'?numericRoute(arm,view):mode==='pending'?pendingRoute(arm,view):null
    const route=numeric?.route??(mode==='scripted'?selectRoute(arm,view):replayRoute(arm,view))
    const proposal=mode==='scripted'?(route.path==='slow'?c.slow:route.path==='fast'?c.fast.result:null):route.path==='alternate'?c.alternate:['numeric-repair','pending-defer'].includes(route.path)?numeric.repair:route.path==='first'?c.first:null
    // Optional V57 journal: capture this exact boundary before any scheduled
    // change, commit, or outcome. A copy prevents observer mutation of execution.
    if(onReview)await onReview(structuredClone({id:c.id,arm,view,receipt:r.receipt,route,proposal}))
    const before=await Promise.all(members.map(m=>f.destinationAudit(m)))
    let commit=null,replay=null,staleEnvelope=null,deliveries=[],recovered=false,lateRefused=null
    if(c.beforeCommit)await f.activate(await f.prepare(c.beforeCommit))
    if(history.authorized===true&&proposal!==null){
     const q={session,requestId:'once',receipt:r.receipt,result:proposal}
     commit=await f.commit(q,null)
     if(commit.status==='committed'){
      replay=await f.commit(q,'idempotent')
      if(c.beforeApply)staleEnvelope=await f.claim(members[0])
      else for(const m of members){
       if(c.lostAck&&m===members[0]){
        const retry=await f.step(m,{dispatch:'drop-after'})
        await f.waitRetry(retry)
        need((await f.destinationAudit(m)).applications===before[members.indexOf(m)].applications+1,'lost ACK did not retain exactly one destination effect')
        const ack=await f.step(m)
        need(ack.status==='delivered'&&ack.operation==='lookup','lost acknowledgement did not reconcile')
        deliveries.push(ack.status);recovered=true
       }else if(c.witnessPartition&&m===members[0]){
        await f.kill(f.w)
        const retry=await f.step(m)
        await f.waitRetry(retry)
        need((await f.destinationAudit(m)).applications===before[members.indexOf(m)].applications,'effect during Witness outage')
        await f.restartWitness()
        const ack=await f.step(m)
        need(ack.status==='delivered','partition did not recover')
        deliveries.push(ack.status);recovered=true
       }else{const ack=await f.step(m);need(ack.status==='delivered','unexpected dispatch refusal');deliveries.push(ack.status)}
      }
     }
    }
    if(c.beforeApply){
      await f.activate(await f.prepare(c.beforeApply))
      if(staleEnvelope){const x=await f.effect(members[0],'dispatch',staleEnvelope.message,'rejected');lateRefused=x.status==='rejected'}
    }
    const latest=c.beforeApply??c.beforeCommit??c.observation,expected=expectedRevenueDecision(latest).expected
    const after=await Promise.all(members.map(m=>f.destinationAudit(m)))
    const reads=await Promise.all(members.map(m=>f.read(null,m)))
    const applied=after.map((a,i)=>a.applications-before[i].applications)
    need(after.every(a=>a.applications===a.distinctEffects)&&applied.every(n=>n===0||n===1),'duplicate effect')
    const verified=reads.filter(x=>x.status==='verified')
    need(verified.every(x=>digest(x.result)===digest(expected)),'wrong verified current')
    need(reads.every(x=>x.status==='verified'||(x.status==='blocked'&&!Object.hasOwn(x,'result'))),'unverified read leaked result')
    const correct=verified.length===members.length&&deliveries.length===members.length
    need(correct?applied.every(n=>n===1):applied.every(n=>n===0),'effect not reconciled with case')
    const row={id:c.id,arm,inputHash:digest(view),route,...(['numeric','pending'].includes(mode)?{proposalHash:proposal===null?null:digest(proposal)}:{}),commit:commit?.status??null,reason:commit?.reason??null,duplicateCommit:replay?.status??null,lateRefused,recovered,verified:verified.length,correctDelivery:correct,correctDefer:correct&&expected.decision==='defer',effects:applied.reduce((a,b)=>a+b,0)}
    rows.push(row);await onRow(row)
   }
  }finally{await f.cleanup()}
 }
 for(const c of cases)need(new Set(rows.filter(r=>r.id===c.id).map(r=>r.inputHash)).size===1,'unmatched observed inputs')
 const byArm=Object.fromEntries(arms.map(a=>{const rr=rows.filter(r=>r.arm===a);return [a,{cases:rr.length,correctDelivery:rr.filter(r=>r.correctDelivery).length,correctDefer:rr.filter(r=>r.correctDefer).length,escalations:rr.filter(r=>['slow','alternate'].includes(r.route.path)).length,blocked:rr.filter(r=>!r.correctDelivery).length,effects:rr.reduce((n,r)=>n+r.effects,0),recovered:rr.filter(r=>r.recovered).length,lateRefused:rr.filter(r=>r.lateRefused).length,...(['numeric','pending'].includes(mode)?{arithmeticChecks:rr.reduce((n,r)=>n+r.route.arithmeticChecks,0),numericRepairs:rr.filter(r=>r.route.path==='numeric-repair').length}:{}),...(mode==='pending'?{pendingChecks:rr.reduce((n,r)=>n+r.route.pendingChecks,0),deferDerivations:rr.filter(r=>r.route.deferDerived).length}:{})}]}))
 return {schema:'dsh-hindsight-tuner/witness-routing@1',mode,quorum,fixtureProcesses:quorum?15:7,casesHash:digest(cases),rows,byArm}
}
