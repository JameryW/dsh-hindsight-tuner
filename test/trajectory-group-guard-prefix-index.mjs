import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {freezeGroupPlan} from '../eval/trajectory-group-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {GUARD_REPAIR_PAGE_ROWS} from '../eval/trajectory-group-destination-guard.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',N=GUARD_REPAIR_PAGE_ROWS
const cases=['bounded-vote-reads','legacy-migration','partial-anchor-migration','pending-migration','normal-finish-index-abort','legacy-repair-index','page-index-abort','anchor-index-abort','backup-restore-index','corrupt-root','missing-index-row','extra-index-row','stale-old-writer','actual-delivery-after-completion']
const plan={schema:'dsh-hindsight-tuner/group-guard-prefix-index-plan@1',cases,pageRows:N,scope:'actual separate HTTP/SQLite subprocesses; direct signed synthetic transitions for scaling; deterministic returned-row counts, not wall-clock or SQLite page reads; real fixture delivery for post-repair transition'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true);let checks=0,refusals=0,migrations=0,corruptOpen=0,completedPages=0,readComparison=null,actualEffects=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const replica=async i=>(await f.replicaAudit(A))[i]
  const index=i=>f.prefixSnapshot(A,i)
  const check=async i=>{const g=await replica(i),idx=index(i);assert.equal(idx.length,g.finished+1);assert.equal(idx.at(-1).head,g.head);assert.equal(idx.at(-1).count,g.finished);checks++;return {g,idx}}
  const begin=async i=>{const r=await f.repairCall(A,i,'repair-page-challenge');assert.equal(r.status,'challenged');assert.ok(r.projectionReads.prefixRows<=2);assert.ok(r.projectionReads.journalRows<=1);return r.challenge}
  const cert=async(i=3)=>{const c=await begin(i),votes=await Promise.all([0,1,2,3].filter(j=>j!==i).map(j=>f.repairCall(A,j,'repair-page-vote',c)));votes.forEach(r=>assert.equal(r.status,'voted'));return {c,v:votes.map(r=>r.vote),reads:votes.map(r=>r.projectionReads)}}
  const apply=(c,v,i=3)=>f.repairCall(A,i,'repair-page-apply',c,v)
  const accept=async(r,n,remaining)=>{assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);assert.equal(r.complete,remaining===0);assert.ok(r.projectionReads.prefixRows<=2+n&&r.projectionReads.journalRows<=1);completedPages++}
  const reject=async r=>{assert.ok(r===null||r.status==='refused',JSON.stringify(r));refusals++}
  const advance=async(n,start=0,indices=[0,1,2])=>{
   let h=(await replica(indices[0])).head
   for(let j=start;j<start+n;j++){
     const next=digest({j})
     const rs=await Promise.all(indices.map(i=>f.guardManual(A,i,'reserve',h,next)));rs.forEach(r=>assert.equal(r.status,'reserved'))
     const fs=await Promise.all(indices.map(i=>f.guardManual(A,i,'finish',h,next)));fs.forEach(r=>assert.equal(r.status,'finished'));h=next
   }return h
  }
  const migrate=async(i=3)=>{const old=index(i);await f.kill(f.replicas.get(A)[i]);f.prefixAlter(A,i,'drop');await f.restartReplica(A,i);assert.deepEqual(index(i),old);migrations++;await check(i)}
  const base=(await check(3)).g.finished
  if(id==='bounded-vote-reads'){
   await advance(64)
   const short=await cert(),shortTip=short.v[0].value.tip.count
   const head=await advance(192,64)
   const long=await cert(),longTip=long.v[0].value.tip.count
   assert.deepEqual(short.reads,long.reads);assert.ok(long.reads.every(x=>x.prefixRows===34&&x.journalRows===33))
   const explain=f.prefixQueryPlan(A,0);assert.ok(explain.some(s=>/SEARCH.*guard_prefix.*INTEGER PRIMARY KEY/.test(s)),JSON.stringify(explain))
   readComparison={shortHistory:shortTip,longHistory:longTip,shortReads:short.reads[0],longReads:long.reads[0],rangeIndex:true}
   await accept(await apply(long.c,long.v),N,256-N)
   for(let done=N;done<256;done+=N)await accept(await f.repairPage(A,3),N,256-done-N)
   assert.equal((await check(3)).g.head,head);assert.deepEqual(index(3),index(0));await accept(await f.repairPage(A,3),0,0)
  }else if(id==='legacy-migration'||id==='partial-anchor-migration'||id==='pending-migration'){
   if(id==='legacy-migration'){
    await advance(5,0,[0,1,2,3]);await migrate();assert.deepEqual(index(0),index(3));await accept(await f.repairPage(A,3),0,0)
   }else if(id==='partial-anchor-migration'){
    await advance(40);await accept(await f.repairPage(A,3),N,8);await migrate();assert.equal((await f.guardManual(A,3,'inspect')).status,'refused');await accept(await f.repairPage(A,3),8,0);await check(3);assert.deepEqual(index(0),index(3))
   }else{
    const g=await replica(3),next=digest('pending');assert.equal((await f.guardManual(A,3,'reserve',g.head,next)).status,'reserved');await migrate();assert.deepEqual((await replica(3)).pending,{prior:g.head,next});assert.equal((await f.guardManual(A,3,'finish',g.head,next)).status,'finished');await check(3)
   }
  }else if(id==='normal-finish-index-abort'){
   const before=await check(3),next=digest('normal');assert.equal((await f.guardManual(A,3,'reserve',before.g.head,next)).status,'reserved');assert.deepEqual(index(3),before.idx)
   f.prefixAbort(A,3,true);assert.equal(await f.guardManual(A,3,'finish',before.g.head,next),null);refusals++;assert.deepEqual(index(3),before.idx);assert.deepEqual((await replica(3)).pending,{prior:before.g.head,next})
   f.prefixAbort(A,3,false);assert.equal((await f.guardManual(A,3,'finish',before.g.head,next)).status,'finished');const after=await check(3);assert.equal(after.g.finished,base+1);assert.equal((await f.guardManual(A,3,'finish',before.g.head,next)).status,'finished');assert.deepEqual(index(3),after.idx)
  }else if(id==='legacy-repair-index'){
   await advance(4);const r=await f.repair(A,3);assert.equal(r.status,'repaired');assert.equal(r.appended,4);await check(3);assert.deepEqual(index(3),index(0));await accept(await f.repairPage(A,3),0,0)
  }else if(id==='page-index-abort'||id==='anchor-index-abort'){
   await advance(5);const before=await check(3),{c,v}=await cert()
   if(id==='page-index-abort')f.prefixAbort(A,3,true);else f.repairAnchorAbort(A,3,true)
   await reject(await apply(c,v));assert.deepEqual(await check(3),before);assert.equal((await begin(3)).value.anchor,null)
   if(id==='page-index-abort')f.prefixAbort(A,3,false);else f.repairAnchorAbort(A,3,false)
   await accept(await f.repairPage(A,3),5,0);await check(3);assert.deepEqual(index(0),index(3))
  }else if(id==='backup-restore-index'){
   const before=await check(3);f.backupGuard(A,3,'old');await advance(5,0,[0,1,2,3]);await f.restoreGuard(A,3,'old');assert.deepEqual(await check(3),before);await accept(await f.repairPage(A,3),5,0);assert.deepEqual(index(3),index(0));await check(3)
  }else if(['corrupt-root','missing-index-row','extra-index-row','stale-old-writer'].includes(id)){
   await advance(3,0,[0,1,2,3]);const before=await check(3);f.backupGuard(A,3,'clean');await f.kill(f.replicas.get(A)[3]);f.prefixAlter(A,3,{'corrupt-root':'corrupt','missing-index-row':'missing','extra-index-row':'extra','stale-old-writer':'old-write'}[id])
   const invalid=index(3),err=f.prefixOpenError(A,3);assert.match(err,/guard prefix index (mismatch|tail mismatch)/);assert.deepEqual(index(3),invalid);corruptOpen++;await f.restoreGuard(A,3,'clean');assert.deepEqual(await check(3),before)
  }else if(id==='actual-delivery-after-completion'){
   const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old');await accept(await f.repairPage(A,3),1,0);await check(3)
   await f.activate(await f.prepare(freezeGroupPlan().net));await f.commit(await f.makeRequest());const y=await f.claim(A);await f.effect(A,'dispatch',y.message,'applied');await f.read('verified');actualEffects=(await f.destinationAudit(A)).applications;assert.equal(actualEffects,2);await check(3);assert.deepEqual(index(3),index(0))
  }
  rows.push({id,checks,refusals,migrations,corruptOpen,completedPages,readComparison,actualEffects,hardCrashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,checks:count('checks'),refusals:count('refusals'),migrations:count('migrations'),corruptOpen:count('corruptOpen'),completedPages:count('completedPages'),actualEffects:count('actualEffects'),hardCrashes:count('hardCrashes'),restores:count('restores'),readComparison:rows[0].readComparison}
assert.equal(summary.passed,14);assert.equal(summary.corruptOpen,4);assert.equal(summary.migrations,3);assert.equal(summary.actualEffects,2)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/group-guard-prefix-index-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard prefix index: '+JSON.stringify(summary)+'; no model')
