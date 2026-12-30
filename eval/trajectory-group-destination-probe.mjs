/** Independent destination log survives actual source/receiver backup restore.
 * Matched stops have the same restored source/receiver state and differ only
 * in whether the destination committed before the lost reply. */
import {effectFixture} from './trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const A='a:1',B='b:1',cases=['normal-repeat','matched-before-mutation','matched-after-mutation','v32-rollback-control','drop-before','drop-after','destination-restart','receiver-projection-abort','destination-atomic-abort','seal-wins-race','apply-wins-race','lookup-restores-result','dispatcher-after-restore','seal-recovers-receipt','seal-survives-rollback','partition-budget','missing-destination','wrong-destination','corrupt-response','replayed-response','late-dispatch-after-fence','destination-fence-unavailable','destination-fence-lost-reply','concurrent-dispatch','receiver-response-loss','independent-members']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeDestinationPlan=()=>({schema:'dsh-hindsight-tuner/group-destination-plan@1',cases,scope:'Independent SQLite destination mutation+receipt, real HTTP/subprocess and stopped source/receiver restore; destination/witness excluded from restore; no model'})
async function run(id){
 const weak=id==='v32-rollback-control',f=await effectFixture(true,!weak)
 let checks=0,weakLocalApplications=0,matchedBefore=null,matchedAfter=null
 try{
   await f.activate(f.initial);const c=await f.commit(await f.makeRequest())
   const check=async(n,m=A)=>{const d=await f.destinationAudit(m);need(d.applications===n&&d.distinctEffects===n,'wrong lifetime mutation count');checks++;return d}
   const local=async n=>{const r=await f.audit(A);need(r.effects===n&&r.duplicateEffects===0&&r.effectReceipts===n&&(weak||r.destinationReceipts===n),'wrong receiver projection');return r}
   const claim=()=>f.claim(A),send=(x,s='applied')=>f.effect(A,'dispatch',x.message,s)
   const reconcile=async()=>{let x;for(let i=0;i<3;i++){x=await claim();await f.fail(A,x)}const y=await claim();need(y.lease.kind==='reconcile','missing seal intent');return {x,y}}
   const advance=async()=>{await f.activate(await f.prepare(freezeGroupPlan().net));return f.commit(await f.makeRequest())}
   switch(id){
   case 'normal-repeat':{const x=await claim();await send(x);await send(x,'idempotent');await check(1);await local(1);await f.read('verified');break}
   case 'matched-before-mutation':case 'matched-after-mutation':{
     const after=id.includes('after'),x=await claim();f.backup('pending');const pendingProjection=await local(0),pendingSource=await f.call('groupDispatchStatus',c.commitId,A)
     await f.destinationFault(A,after?'hold-after':'hold-before')
     const run=f.send(A,'dispatch',x.message).then(r=>{need(r.status==='rejected'&&!r.ack,'blocked operation leaked ACK');return true},()=>true)
     await wait(()=>f.destinations.get(A).held.includes(after?'destination-after':'destination-before'))
     await check(after?1:0);await local(0)
     // Stop both processes, so the before-mutation operation can never resume.
     await f.kill(f.destinations.get(A));await f.receiverKill(A)
     need(await run,'missing stopped request');await f.reopenDestination(A);await f.restore('pending')
     need(digest(await local(0))===digest(pendingProjection)&&digest(await f.call('groupDispatchStatus',c.commitId,A))===digest(pendingSource),'restore did not reproduce pending observation');const before=await check(after?1:0)
     await send(x);await check(1);await local(1)
     const observation={restoredLocalEffects:0,preRetryDestinationApplications:before.applications,finalLifetimeApplications:1}
     if(after)matchedAfter=observation;else matchedBefore=observation
     break
   }
   case 'v32-rollback-control':{const x=await claim();f.backup('pending');await send(x);await local(1);weakLocalApplications++;await f.restore('pending');await local(0);await send(x);await local(1);weakLocalApplications++;break}
   case 'drop-before':case 'drop-after':{const x=await claim();await f.destinationFault(A,id);await send(x,'rejected');await local(0);await check(id.endsWith('after')?1:0);await send(x);await check(1);break}
   case 'destination-restart':{const x=await claim();await send(x);await f.kill(f.destinations.get(A));await send(x,'rejected');await f.reopenDestination(A);await send(x,'idempotent');await check(1);break}
   case 'receiver-projection-abort':{const x=await claim();f.abortEffect();let failed=false;try{await f.send(A,'dispatch',x.message)}catch{failed=true}need(failed,'projection abort did not occur');await local(0);await check(1);f.clearAbort();await send(x);await check(1);break}
   case 'destination-atomic-abort':{const x=await claim();f.abortDestination(A);await send(x,'rejected');await local(0);await check(0);f.clearDestinationAbort(A);await send(x);await check(1);break}
   case 'seal-wins-race':case 'apply-wins-race':{
     const {x,y}=await reconcile(),after=id.startsWith('apply');await f.destinationFault(A,after?'hold-after':'hold-before')
     const run=send(x,after?'idempotent':'rejected')
     await wait(()=>f.destinations.get(A).held.includes(after?'destination-after':'destination-before'))
     await f.effect(A,'seal',y.message,after?'existing':'sealed')
     await f.destinations.get(A).call('releaseDestination');await run
     const d=await check(after?1:0);need(d.seals===(after?0:1),'contradictory terminal outcomes');await local(after?1:0);break
   }
   case 'lookup-restores-result':{const x=await claim();f.backup('pending');await send(x);await f.restore('pending');await local(0);await f.effect(A,'lookup',x.lookup,'existing');await check(1);await local(1);break}
   case 'dispatcher-after-restore':{
     // Restore before the first source claim. The dispatcher issues a new
     // attempt, but the independently retained effect identity is unchanged.
     f.backup('unclaimed');await f.waitRetry(await f.step(A,{dispatch:'drop-after'}));await check(1);await f.restore('unclaimed');await local(0)
     const before=await f.call('groupDispatchStatus',c.commitId,A);need(before.deliveries===0&&before.status==='pending','wrong restored dispatch state')
     const r=await f.step();is(r,'delivered');need(r.operation==='dispatch'&&r.ordinal===1,'restored dispatcher did not claim again')
     const after=await f.call('groupDispatchStatus',c.commitId,A);need(after.status==='delivered'&&after.deliveries===1,'source delivery not settled')
     await check(1);await local(1);break
   }
   case 'seal-recovers-receipt':{const {x,y}=await reconcile();f.backup('pending');await send(x);await f.restore('pending');await f.effect(A,'seal',y.message,'existing');await local(1);const d=await check(1);need(d.seals===0,'applied effect falsely exhausted');break}
   case 'seal-survives-rollback':{const {x,y}=await reconcile();f.backup('pending');await f.effect(A,'seal',y.message,'sealed');await f.restore('pending');await send(x,'rejected');await f.effect(A,'seal',y.message,'sealed');const d=await check(0);need(d.seals===1,'destination seal lost');break}
   case 'partition-budget':{await f.kill(f.destinations.get(A));for(let i=0;i<4;i++)await f.waitRetry(await f.step());const s=await f.call('groupDispatchStatus',c.commitId,A);need(s.deliveries===3&&s.reconciles===1&&s.status==='pending','false exhaustion');await f.reopenDestination(A);is(await f.step(),'exhausted');const d=await check(0);need(d.seals===1,'missing destination seal');break}
   case 'missing-destination':{const x=await claim();await f.reopenWithDestination(A,null);await send(x,'rejected');await check(0);await f.reopen(A);await send(x);await check(1);break}
   case 'wrong-destination':{const x=await claim();await f.reopenWithDestination(A,f.destinations.get(B).url);await send(x,'rejected');await check(0);await check(0,B);await f.reopen(A);await send(x);await check(1);break}
   case 'corrupt-response':{const x=await claim();await f.destinationFault(A,'corrupt');await send(x,'rejected');await local(0);await check(1);await send(x);await check(1);break}
   case 'replayed-response':{const x=await claim();await f.effect(A,'lookup',x.lookup,'absent');await f.destinationFault(A,'replay');await send(x,'rejected');await local(0);await check(1);await send(x);await check(1);break}
   case 'late-dispatch-after-fence':{const x=await claim();await f.destinationFault(A,'hold-before');const run=send(x,'rejected');await wait(()=>f.destinations.get(A).held.includes('destination-before'));await advance();await f.destinations.get(A).call('releaseDestination');await run;await check(0);is(await f.step(),'delivered');await check(1);break}
   case 'destination-fence-unavailable':{await f.kill(f.destinations.get(A));const {intent}=await f.call('prepareGroup',freezeGroupPlan().net);await f.fence(intent,B);const d=await f.d.call('dispatchFenceOnce',{intent,member:A,url:f.receiverUrl(A),owner:'fence'});is(d,'retry');is(await f.call('finishGroup',intent),'pending');await f.reopenDestination(A);const q=await f.call('fenceStatus',intent.epoch);await f.call('advanceFenceClock',q.rows.find(r=>r.member===A).nextAt-q.now);await f.fence(intent,A);await f.admit(intent,'published');await check(0);break}
   case 'destination-fence-lost-reply':{await f.destinationFault(A,'drop-after');const {intent}=await f.call('prepareGroup',freezeGroupPlan().net);await f.fence(intent,B);is(await f.d.call('dispatchFenceOnce',{intent,member:A,url:f.receiverUrl(A),owner:'fence'}),'retry');is(await f.call('finishGroup',intent),'pending');const q=await f.call('fenceStatus',intent.epoch);await f.call('advanceFenceClock',q.rows.find(r=>r.member===A).nextAt-q.now);await f.fence(intent,A);await f.admit(intent,'published');await check(0);break}
   case 'concurrent-dispatch':{const x=await claim();const rs=await Promise.all([f.send(A,'dispatch',x.message),f.send(A,'dispatch',x.message)]);need(rs.map(r=>r.status).sort().join(',')==='applied,idempotent','concurrent projection mismatch');await check(1);break}
   case 'receiver-response-loss':{await f.waitRetry(await f.step(A,{dispatch:'drop-after'}));await check(1);is(await f.step(),'delivered');await check(1);break}
   case 'independent-members':{await f.kill(f.destinations.get(A));await f.waitRetry(await f.step(A));is(await f.step(B),'delivered');await check(1,B);await f.reopenDestination(A);is(await f.step(A),'delivered');await check(1,A);break}
   }
   return {id,events:f.events,crashes:f.crashes,restores:f.restores,checks,weakLocalApplications,matchedBefore,matchedAfter}
 }finally{await f.cleanup()}
}
export async function runGroupDestinationProbe(){
 const rows=[];for(const id of cases){try{rows.push(await run(id));if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-destination-result@1',planHash:digest(freezeDestinationPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),lifetimeChecks:count('checks'),v32LocalApplications:count('weakLocalApplications'),matchedBefore:rows.find(r=>r.matchedBefore).matchedBefore,matchedAfter:rows.find(r=>r.matchedAfter).matchedAfter,blockedAckLeaks:0}}
}
