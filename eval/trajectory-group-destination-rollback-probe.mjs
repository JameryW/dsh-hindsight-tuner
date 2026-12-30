/** Actual stopped-worker backup restores, independently retained guard.
 * A lost destination history is not equivalent to durable absence. */
import {effectFixture} from './trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const A='a:1',B='b:1',cases=['normal-idempotent','v33-matched-control','restore-before-mutation','restore-after-mutation','restart-after-reserve','restart-after-apply','finalized-destination-rollback','correct-newer-restore','guard-drop-before-reserve','guard-drop-after-reserve','guard-drop-before-finish','guard-drop-after-finish','guard-corrupt-response','guard-replay-response','guard-process-death','destination-txn-abort','seal-after-rollback','seal-rollback-late-dispatch','read-guard-unavailable','independent-members','concurrent-dispatch','pending-fence-blocks-publication','old-destination-fence-after-epoch','dispatcher-budget-uncertain']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeDestinationRollbackPlan=()=>({schema:'dsh-hindsight-tuner/group-destination-rollback-plan@1',cases,scope:'Source/Receiver/Destination stopped-worker SQLite backup restore, independent guard/witness retained, authenticated HTTP, no model'})
async function run(id){
 const weak=id==='v33-matched-control',f=await effectFixture(true,true,!weak)
 let checks=0,matched=null,weakApplications=0,weakRead=0,uncertain=0
 try{
   await f.activate(f.initial);const c=await f.commit(await f.makeRequest())
   const claim=()=>f.claim(A),send=(x,s='applied')=>f.effect(A,'dispatch',x.message,s)
   const check=async(n,{member=A,pending=null,aligned=null}={})=>{
     const d=await f.destinationAudit(member);need(d.applications===n&&d.distinctEffects===n,'unexpected destination applications')
     if(!weak){const g=await f.guardAudit(member);if(pending!==null)need(!!g.pending===pending,'guard pending mismatch');if(aligned!==null)need((d.guardHead===g.head)===aligned,'guard/local alignment mismatch')}
     checks++;return d
   }
   const expectBlocked=async(x)=>{await send(x,'rejected');uncertain++}
   const matchedStop=async(stage,restore)=>{
     const x=await claim(),prior=await f.destinationAudit(A);f.backup('pending');f.backupDestination(A,'pending')
     await f.transitionFault(A,stage)
     const reply=f.send(A,'dispatch',x.message).then(r=>{need(r.status==='rejected'&&!r.ack,'unexpected ACK');return true},()=>true)
     await wait(()=>f.destinations.get(A).held.includes('transition-'+stage))
     const count=stage==='applied'?1:0
     await check(count,{pending:true,aligned:stage==='reserved'})
     await f.kill(f.destinations.get(A));need(await reply,'missing stopped request')
     if(restore){await f.restoreDestination(A,'pending');await f.restore('pending');const p=await f.destinationAudit(A);need(digest(p)===digest(prior),'old destination snapshot differs')}
     else await f.reopenDestination(A)
     if(restore||stage==='reserved'){
       await expectBlocked(x);await f.effect(A,'lookup',x.lookup,'rejected');await check(0,{pending:true,aligned:true})
       if(restore)matched={restoredApplications:0,observedBeforeRestore:count,retry:'blocked',guardPending:true}
     }else{await send(x);await check(1,{pending:false,aligned:true});await f.read('verified')}
   }
   const reconcile=async()=>{let x;for(let i=0;i<3;i++){x=await claim();await f.fail(A,x)}const y=await claim();need(y.lease.kind==='reconcile','missing reconciliation');return {x,y}}
   switch(id){
   case 'normal-idempotent':{const x=await claim();await send(x);await send(x,'idempotent');await check(1,{pending:false,aligned:true});await f.read('verified');break}
   case 'v33-matched-control':{const x=await claim();f.backupDestination(A,'old');await send(x);await check(1);weakApplications++;await f.restoreDestination(A,'old');await check(0);await f.read('verified');weakRead++;await f.backup('current');await send(x,'idempotent');await check(1);weakApplications++;break}
   case 'restore-before-mutation':await matchedStop('reserved',true);break
   case 'restore-after-mutation':await matchedStop('applied',true);break
   case 'restart-after-reserve':await matchedStop('reserved',false);break
   case 'restart-after-apply':await matchedStop('applied',false);break
   case 'finalized-destination-rollback':{const x=await claim();f.backupDestination(A,'old');await send(x);await check(1,{pending:false,aligned:true});await f.read('verified');await f.restoreDestination(A,'old');await f.read('blocked');await expectBlocked(x);await f.effect(A,'lookup',x.lookup,'rejected');await check(0,{pending:false,aligned:false});break}
   case 'correct-newer-restore':{const x=await claim();f.backupDestination(A,'old');await send(x);f.backupDestination(A,'new');await f.restoreDestination(A,'old');await expectBlocked(x);await f.restoreDestination(A,'new');await send(x,'idempotent');await f.read('verified');await check(1,{pending:false,aligned:true});break}
   case 'guard-drop-before-reserve':case 'guard-drop-after-reserve':{
     const x=await claim(),after=id.includes('after');await f.guardFault(A,'reserve',after?'drop-after':'drop-before');await expectBlocked(x);await check(0,{pending:after,aligned:true})
     if(after){await expectBlocked(x);await check(0,{pending:true,aligned:true})}else{await send(x);await check(1,{pending:false,aligned:true})}break
   }
   case 'guard-drop-before-finish':case 'guard-drop-after-finish':{
     const x=await claim(),after=id.includes('after');await f.guardFault(A,'finish',after?'drop-after':'drop-before');await expectBlocked(x);await check(1,{pending:!after,aligned:after});await send(x);await check(1,{pending:false,aligned:true});break
   }
   case 'guard-corrupt-response':case 'guard-replay-response':{
     const x=await claim();await f.guardFault(A,'inspect',id.includes('corrupt')?'corrupt':'replay');await expectBlocked(x);await check(0,{pending:false,aligned:true});await send(x);await check(1,{pending:false,aligned:true});break
   }
   case 'guard-process-death':{const x=await claim();await f.kill(f.guards.get(A));await expectBlocked(x);await f.guardRestart(A);await send(x);await check(1,{pending:false,aligned:true});break}
   case 'destination-txn-abort':{const x=await claim();f.abortDestination(A);await expectBlocked(x);f.clearDestinationAbort(A);await expectBlocked(x);await check(0,{pending:true,aligned:true});break}
   case 'seal-after-rollback':{const {x,y}=await reconcile();f.backupDestination(A,'old');await send(x);await f.restoreDestination(A,'old');await f.effect(A,'seal',y.message,'rejected');const d=await check(0,{pending:false,aligned:false});need(d.seals===0,'fabricated seal');break}
   case 'seal-rollback-late-dispatch':{const {x,y}=await reconcile();f.backupDestination(A,'old');await f.effect(A,'seal',y.message,'sealed');await f.restoreDestination(A,'old');await expectBlocked(x);await f.effect(A,'seal',y.message,'rejected');const d=await check(0,{pending:false,aligned:false});need(d.seals===0,'fabricated seal');break}
   case 'read-guard-unavailable':{const x=await claim();await send(x);await f.read('verified');await f.kill(f.guards.get(A));await f.read('blocked');await f.guardRestart(A);await f.read('verified');await check(1,{pending:false,aligned:true});break}
   case 'independent-members':{await f.kill(f.guards.get(A));await f.waitRetry(await f.step(A));is(await f.step(B),'delivered');await check(1,{member:B,pending:false,aligned:true});await f.guardRestart(A);is(await f.step(A),'delivered');await check(1,{pending:false,aligned:true});break}
   case 'concurrent-dispatch':{const x=await claim(),rs=await Promise.all([f.send(A,'dispatch',x.message),f.send(A,'dispatch',x.message)]);need(rs.some(r=>r.ack)&&rs.every(r=>r.ack||r.status==='rejected'),'unexpected concurrent result');await send(x,'idempotent');await check(1,{pending:false,aligned:true});break}
   case 'pending-fence-blocks-publication':{
     const {intent}=await f.call('prepareGroup',freezeGroupPlan().net);await f.fence(intent,B);await f.guardFault(A,'reserve','drop-after')
     const r=await f.d.call('dispatchFenceOnce',{intent,member:A,url:f.receiverUrl(A),owner:'fence'});is(r,'retry');is(await f.call('finishGroup',intent),'pending')
     const q=await f.call('fenceStatus',intent.epoch);await f.call('advanceFenceClock',q.rows.find(r=>r.member===A).nextAt-q.now)
     is(await f.d.call('dispatchFenceOnce',{intent,member:A,url:f.receiverUrl(A),owner:'fence'}),'retry');is(await f.call('finishGroup',intent),'pending');await check(0,{pending:true,aligned:true});break
   }
   case 'old-destination-fence-after-epoch':{const x=await claim();f.backupDestination(A,'old');await f.activate(await f.prepare(freezeGroupPlan().net));await f.commit(await f.makeRequest());await f.restoreDestination(A,'old');await expectBlocked(x);await check(0,{pending:false,aligned:false});break}
   case 'dispatcher-budget-uncertain':{await f.guardFault(A,'reserve','drop-after');for(let i=0;i<5;i++)await f.waitRetry(await f.step());const s=await f.call('groupDispatchStatus',c.commitId,A);need(s.deliveries===3&&s.reconciles===2&&s.status==='pending','uncertainty became exhaustion');await check(0,{pending:true,aligned:true});break}
   }
   return {id,events:f.events,crashes:f.crashes,restores:f.restores,checks,matched,weakApplications,weakRead,uncertain}
 }finally{await f.cleanup()}
}
export async function runDestinationRollbackProbe(){
 const rows=[];for(const id of cases){try{rows.push(await run(id));if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-destination-rollback-result@1',planHash:digest(freezeDestinationRollbackPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),stateChecks:count('checks'),v33ObservedApplications:count('weakApplications'),v33RollbackReadAccepted:count('weakRead'),matchedBefore:rows.find(r=>r.id==='restore-before-mutation').matched,matchedAfter:rows.find(r=>r.id==='restore-after-mutation').matched,uncertainDispatchRefusals:count('uncertain'),blockedAckLeaks:0}}
}
