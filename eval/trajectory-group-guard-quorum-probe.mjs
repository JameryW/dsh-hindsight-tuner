/** Fixed four independent SQLite guard replicas; one retained-history fault
 * budget. No automatic repair/election, no majority fallback. */
import {effectFixture} from './trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const A='a:1',B='b:1'
const cases=['normal','single-guard-v34-control','one-down-progress','two-down-block','single-rollback-current','single-rollback-destination','two-stale-two-current','two-rollback-limit','one-corrupt-inspect','one-replayed-inspect','two-corrupt-inspect','partial-reserve-split','lost-reserve-quorum','lost-finish-quorum','partial-finish-split','one-missing-finish','read-with-one-down','read-no-quorum','seal-with-one-down','seal-rollback-stale-two','fence-with-one-down','fence-no-quorum','independent-members','concurrent-dispatch']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeGuardQuorumPlan=()=>({schema:'dsh-hindsight-tuner/group-guard-quorum-plan@1',cases,replicas:4,quorum:3,scope:'fixed identities, cooperative stopped-worker restore; at most one guard history lost, witness retained; real SQLite HTTP subprocess; no model'})
async function run(id){
 const weak=id==='single-guard-v34-control',f=await effectFixture(true,true,true,!weak)
 let checks=0,blocked=0,weakApplications=0,limitApplications=0,split=null,oneDownProgress=0
 try{
   await f.activate(f.initial);const c=await f.commit(await f.makeRequest())
   const claim=()=>f.claim(A),send=(x,s='applied')=>f.effect(A,'dispatch',x.message,s)
   const refuse=async x=>{await send(x,'rejected');blocked++}
   const kill=async(i,m=A)=>f.kill(f.replicas.get(m)[i])
   const restart=async(i,m=A)=>f.restartReplica(m,i)
   const check=async(n,{member=A,aligned=null,pending=null}={})=>{
     const d=await f.destinationAudit(member);need(d.applications===n&&d.distinctEffects===n,'unexpected local mutation count')
     const rs=weak?[await f.guardAudit(member)]:await f.replicaAudit(member)
     if(aligned!==null)need(rs.filter(g=>g&&!g.pending&&g.head===d.guardHead).length===aligned,'unexpected aligned guard count')
     if(pending!==null)need(rs.filter(g=>g?.pending).length===pending,'unexpected pending guard count')
     checks++;return {d,rs}
   }
   const before=()=>{f.backup('old');f.backupDestination(A,'old');for(let i=0;i<(weak?1:4);i++)f.backupGuard(A,i,'old')}
   const restoreOld=async()=>{await f.restoreDestination(A,'old');await f.restore('old')}
   const reconcile=async()=>{let x;for(let i=0;i<3;i++){x=await claim();await f.fail(A,x)}const y=await claim();need(y.lease.kind==='reconcile','missing reconcile');return {x,y}}
   switch(id){
   case 'normal':{const x=await claim();await send(x);await send(x,'idempotent');await check(1,{aligned:4});await f.read('verified');break}
   case 'single-guard-v34-control':{const x=await claim();before();await send(x);await check(1,{aligned:1});weakApplications++;await f.restoreGuard(A,0,'old');await restoreOld();await check(0,{aligned:1});await send(x);await check(1,{aligned:1});weakApplications++;break}
   case 'one-down-progress':{const x=await claim();await kill(3);await send(x);await check(1,{aligned:3});await f.read('verified');oneDownProgress++;await restart(3);await send(x,'idempotent');await check(1,{aligned:3});break}
   case 'two-down-block':{const x=await claim();await kill(2);await kill(3);await refuse(x);await check(0,{aligned:2});await restart(2);await send(x);await check(1,{aligned:3});break}
   case 'single-rollback-current':{const x=await claim();before();await send(x);await f.restoreGuard(A,0,'old');await send(x,'idempotent');await f.read('verified');await check(1,{aligned:3});break}
   case 'single-rollback-destination':{const x=await claim();before();await send(x);await f.restoreGuard(A,0,'old');await f.restoreDestination(A,'old');await f.read('blocked');await f.restore('old');await refuse(x);await f.effect(A,'lookup',x.lookup,'rejected');await check(0,{aligned:1});break}
   case 'two-stale-two-current':case 'two-rollback-limit':{
     const x=await claim();before();await kill(3);await send(x);await check(1,{aligned:3});if(id==='two-rollback-limit')limitApplications++
     await f.restoreGuard(A,0,'old')
     if(id==='two-rollback-limit')await f.restoreGuard(A,1,'old')
     await restart(3);await restoreOld()
     const expected=id==='two-rollback-limit'?3:2;await check(0,{aligned:expected})
     if(id==='two-rollback-limit'){await send(x);await check(1,{aligned:3});limitApplications++}
     else{await refuse(x);await f.effect(A,'lookup',x.lookup,'rejected');await check(0,{aligned:2});split={oldVotes:2,newVotes:2,retry:'blocked'}}
     break
   }
   case 'one-corrupt-inspect':case 'one-replayed-inspect':{const x=await claim();await f.replicaFault(A,0,'inspect',id.includes('corrupt')?'corrupt':'replay');await send(x);await check(1,{aligned:4});break}
   case 'two-corrupt-inspect':{const x=await claim();for(const i of [0,1])await f.replicaFault(A,i,'inspect','corrupt');await refuse(x);await check(0,{aligned:4,pending:0});await send(x);await check(1,{aligned:4});break}
   case 'partial-reserve-split':{const x=await claim();for(const i of [2,3])await f.replicaFault(A,i,'reserve','drop-before');await refuse(x);await check(0,{aligned:2,pending:2});await refuse(x);await check(0,{aligned:2,pending:2});break}
   case 'lost-reserve-quorum':{const x=await claim();for(const i of [2,3])await f.replicaFault(A,i,'reserve','drop-after');await refuse(x);await check(0,{aligned:0,pending:4});await refuse(x);await check(0,{aligned:0,pending:4});break}
   case 'lost-finish-quorum':{const x=await claim();for(const i of [2,3])await f.replicaFault(A,i,'finish','drop-after');await refuse(x);await check(1,{aligned:4,pending:0});await send(x);await check(1,{aligned:4});break}
   case 'partial-finish-split':{const x=await claim();for(const i of [2,3])await f.replicaFault(A,i,'finish','drop-before');await refuse(x);await check(1,{aligned:2,pending:2});await refuse(x);await check(1,{aligned:2,pending:2});break}
   case 'one-missing-finish':{const x=await claim();await f.replicaFault(A,3,'finish','drop-before');await send(x);await check(1,{aligned:3,pending:1});await send(x,'idempotent');await check(1,{aligned:3});break}
   case 'read-with-one-down':{const x=await claim();await send(x);await kill(3);await f.read('verified');await check(1,{aligned:3});break}
   case 'read-no-quorum':{const x=await claim();await send(x);await kill(2);await kill(3);await f.read('blocked');await restart(2);await f.read('verified');await check(1,{aligned:3});break}
   case 'seal-with-one-down':{const {x,y}=await reconcile();await kill(3);await f.effect(A,'seal',y.message,'sealed');await refuse(x);const v=await check(0,{aligned:3});need(v.d.seals===1,'missing seal');break}
   case 'seal-rollback-stale-two':{const {x,y}=await reconcile();before();await kill(3);await f.effect(A,'seal',y.message,'sealed');await f.restoreGuard(A,0,'old');await restart(3);await restoreOld();await refuse(x);await f.effect(A,'seal',y.message,'rejected');const v=await check(0,{aligned:2});need(v.d.seals===0,'wrong seal projection');break}
   case 'fence-with-one-down':{await kill(3);await f.activate(await f.prepare(freezeGroupPlan().net));await f.commit(await f.makeRequest());is(await f.step(),'delivered');await check(1,{aligned:3});break}
   case 'fence-no-quorum':{await kill(2);await kill(3);const {intent}=await f.call('prepareGroup',freezeGroupPlan().net);await f.fence(intent,B);is(await f.d.call('dispatchFenceOnce',{intent,member:A,url:f.receiverUrl(A),owner:'fence',timeout:9000}),'retry');is(await f.call('finishGroup',intent),'pending');await check(0,{aligned:2});break}
   case 'independent-members':{await kill(2);await kill(3);await f.waitRetry(await f.step(A));is(await f.step(B),'delivered');await check(1,{member:B,aligned:4});await restart(2);is(await f.step(A),'delivered');await check(1,{aligned:3});break}
   case 'concurrent-dispatch':{const x=await claim();await f.transitionFault(A,'reserved');const first=send(x);await wait(()=>f.destinations.get(A).held.includes('transition-reserved'));await refuse(x);await f.releaseTransition(A);await first;await send(x,'idempotent');await check(1,{aligned:4});break}
   }
   return {id,events:f.events,crashes:f.crashes,restores:f.restores,checks,blocked,weakApplications,limitApplications,split,oneDownProgress}
 }finally{await f.cleanup()}
}
export async function runGuardQuorumProbe(){
 const rows=[];for(const id of cases){try{rows.push(await run(id));if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-guard-quorum-result@1',planHash:digest(freezeGuardQuorumPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),stateChecks:count('checks'),v34ObservedApplications:count('weakApplications'),twoRollbackLimitApplications:count('limitApplications'),blockedDispatches:count('blocked'),oneDownProgress:count('oneDownProgress'),split:rows.find(r=>r.split).split,blockedAckLeaks:0}}
}
