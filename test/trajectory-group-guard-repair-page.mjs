import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {GUARD_REPAIR_PAGE_ROWS} from '../eval/trajectory-group-destination-guard.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1',N=GUARD_REPAIR_PAGE_ROWS
const cases=['long-history','restart-between-pages','lost-partial-page-reply','lost-page-reply','atomic-page-abort','shorter-tip-after-page','forked-tip-after-page','advancing-tip','split-tip-votes','missing-voter','duplicate-vote','tampered-page','replayed-page','cross-group','changed-target','pending-match','pending-conflict','legacy-bypass','partial-target-cannot-vote','real-delivery-recovery']
const plan={schema:'dsh-hindsight-tuner/group-guard-repair-page-plan@1',cases,pageRows:N,scope:'fixed membership and independent SQLite HTTP processes; direct signed guard transitions for long chains, real authority/receiver/destination delivery for matched recovery; three other matching votes and durable tip anchor; no model'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true);let repairs=0,refusals=0,appended=0,checks=0,priorBlocked=0,afterVerified=0,maxPage=0,anchorRefusals=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const replica=async(i,m=A)=>(await f.replicaAudit(m))[i]
  const begin=async(i=3,m=A)=>{const r=await f.repairCall(m,i,'repair-page-challenge');assert.equal(r.status,'challenged');return r.challenge}
  const votes=(c,i=3,m=A)=>f.repairPageCollect(m,i,c)
  const apply=(c,v,i=3,m=A)=>f.repairCall(m,i,'repair-page-apply',c,v)
  const cert=async(i=3,m=A)=>{const c=await begin(i,m),v=await votes(c,i,m);assert.equal(v.length,3);return {c,v}}
  const accept=async(r,n,remaining)=>{assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);assert.equal(r.complete,remaining===0);assert.ok(n<=N);repairs++;appended+=n;maxPage=Math.max(maxPage,n)}
  const reject=async r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refusals++}
  const check=async(count,head=null)=>{const g=await replica(3);assert.equal(g.finished,count);assert.equal(g.pending,null);if(head!==null)assert.equal(g.head,head);checks++;return g}
  const advance=async(n,start=0,indices=[0,1,2],tag='original')=>{
   let h=(await replica(indices[0])).head
   for(let j=start;j<start+n;j++){
     const next=digest({tag,j})
     const rs=await Promise.all(indices.map(i=>f.guardManual(A,i,'reserve',h,next)));rs.forEach(r=>assert.equal(r.status,'reserved'))
     const fs=await Promise.all(indices.map(i=>f.guardManual(A,i,'finish',h,next)));fs.forEach(r=>assert.equal(r.status,'finished'));h=next
   }
   return h
  }
  const backup=label=>{for(const i of [0,1,2])f.backupGuard(A,i,label)}
  const restore=async label=>{for(const i of [0,1,2])await f.restoreGuard(A,i,label)}
  const initial=await replica(3),base=initial.finished
  if(id==='real-delivery-recovery'){
   const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old');await f.kill(f.replicas.get(A)[2]);await f.read('blocked');priorBlocked++;await f.restartReplica(A,2)
   await accept(await f.repairPage(A,3),1,0);await check(base+1,(await replica(0)).head);await f.kill(f.replicas.get(A)[2]);await f.read('verified');afterVerified++;await f.effect(A,'dispatch',x.message,'idempotent');assert.equal((await f.destinationAudit(A)).applications,1)
  }else if(['long-history','restart-between-pages','lost-partial-page-reply','shorter-tip-after-page','forked-tip-after-page','advancing-tip','legacy-bypass','partial-target-cannot-vote'].includes(id)){
   if(id==='partial-target-cannot-vote')f.backupGuard(A,2,'pre');await advance(40);if(['shorter-tip-after-page','forked-tip-after-page'].includes(id))backup('mid')
   let head=await advance(30,40)
   if(id==='long-history')await reject(await f.repair(A,3)) // V36 bound
   if(id==='partial-target-cannot-vote')f.backupGuard(A,2,'tip')
   if(id==='lost-partial-page-reply'){
    const {c,v}=await cert();await f.replicaFault(A,3,'repair-page-apply','drop-after');await reject(await apply(c,v));await check(base+N);await reject(await apply(c,v));await f.restartReplica(A,3)
   }else await accept(await f.repairPage(A,3),N,70-N)
   const partial=await check(base+N)
   assert.equal((await f.guardManual(A,3,'inspect')).status,'refused')
   assert.equal((await f.guardManual(A,3,'reserve',partial.head,digest('partial-untrusted'))).status,'refused')
   assert.deepEqual(await replica(3),partial)
   if(id==='restart-between-pages'){await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await check(base+N)}
   if(id==='shorter-tip-after-page'||id==='forked-tip-after-page'){
    await f.kill(f.replicas.get(A)[3]);await f.restartReplica(A,3);await restore('mid')
    if(id==='forked-tip-after-page')await advance(30,40,[0,1,2],'fork')
    const before=await replica(3);await reject(await f.repairPage(A,3));anchorRefusals++;assert.deepEqual(await replica(3),before)
   }else{
    let total=70
    if(id==='advancing-tip'){head=await advance(9,70);total=79}
    if(id==='legacy-bypass'){await reject(await f.repairCall(A,3,'repair-challenge'));await reject(await f.repair(A,3))}
    if(id==='partial-target-cannot-vote'){await f.restoreGuard(A,2,'pre');const c=await begin(2);const r=await f.repairCall(A,3,'repair-page-vote',c);await reject(r);await f.restoreGuard(A,2,'tip')}
    await accept(await f.repairPage(A,3),N,total-2*N);await check(base+2*N)
    await accept(await f.repairPage(A,3),total-2*N,0);await check(base+total,head);assert.equal((await f.guardManual(A,3,'inspect')).status,'current')
    await accept(await f.repairPage(A,3),0,0);await check(base+total,head)
   }
  }else{
   const head=await advance(4)
   if(id==='pending-match'||id==='pending-conflict'){
    const next=id==='pending-match'?digest({tag:'original',j:0}):digest('fork');assert.equal((await f.guardManual(A,3,'reserve',initial.head,next)).status,'reserved')
    if(id==='pending-match'){await accept(await f.repairPage(A,3),4,0);await check(base+4,head)}
    else{const before=await replica(3);await reject(await f.repairPage(A,3));assert.deepEqual(await replica(3),before)}
   }else if(id==='split-tip-votes'){
    await advance(36,4);await advance(1,40,[0]);const before=await replica(3),{c,v}=await cert();assert.deepEqual(v[0].value.page,v[1].value.page);assert.deepEqual(v[1].value.page,v[2].value.page);assert.notDeepEqual(v[0].value.tip,v[1].value.tip);await reject(await apply(c,v));assert.deepEqual(await replica(3),before)
   }else if(id==='missing-voter'){
    await f.kill(f.replicas.get(A)[2]);await reject(await f.repairPage(A,3));await check(base,initial.head)
   }else{
    const {c,v}=await cert(),before=await replica(3)
    if(id==='lost-page-reply'){
     await f.replicaFault(A,3,'repair-page-apply','drop-after');await reject(await apply(c,v));await check(base+4,head);await reject(await apply(c,v));await accept(await f.repairPage(A,3),0,0)
    }else if(id==='atomic-page-abort'){
     f.repairAnchorAbort(A,3,true);await reject(await apply(c,v));assert.deepEqual(await replica(3),before);f.repairAnchorAbort(A,3,false);assert.equal((await begin()).value.anchor,null);await accept(await f.repairPage(A,3),4,0);await check(base+4,head)
    }else{
     if(id==='duplicate-vote')await reject(await apply(c,[v[0],v[0],v[2]]))
     if(id==='tampered-page'){const bad=structuredClone(v[0]);bad.value.page[0].next=digest('wrong');await reject(await apply(c,[bad,v[1],v[2]]))}
     if(id==='replayed-page'){await begin();await reject(await apply(c,v))}
     if(id==='cross-group'){const b=await cert(3,B);await reject(await apply(c,b.v))}
     if(id==='changed-target'){assert.equal((await f.guardManual(A,3,'reserve',initial.head,digest('changed'))).status,'reserved');const changed=await replica(3);await reject(await apply(c,v));assert.deepEqual(await replica(3),changed);rows.push({id,repairs,refusals,appended,checks,priorBlocked,afterVerified,maxPage,anchorRefusals,crashes:f.crashes,restores:f.restores});continue}
     await check(base,initial.head);await accept(await f.repairPage(A,3),4,0);await check(base+4,head)
    }
   }
  }
  rows.push({id,repairs,refusals,appended,checks,priorBlocked,afterVerified,maxPage,anchorRefusals,crashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,repairs:count('repairs'),refusals:count('refusals'),appended:count('appended'),checks:count('checks'),priorBlocked:count('priorBlocked'),afterVerified:count('afterVerified'),maxPage:Math.max(...rows.map(r=>r.maxPage)),anchorRefusals:count('anchorRefusals'),hardCrashes:count('crashes'),restores:count('restores')}
assert.equal(summary.passed,20);assert.equal(summary.maxPage,N);assert.equal(summary.anchorRefusals,2);assert.equal(summary.afterVerified,1)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/group-guard-repair-page-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair page: '+JSON.stringify(summary)+'; no model')
