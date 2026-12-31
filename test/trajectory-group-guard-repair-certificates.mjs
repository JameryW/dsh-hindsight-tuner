import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {effectFixture} from '../eval/trajectory-group-effect-probe.mjs'
import {digest} from '../eval/trajectory.mjs'
import {openGuardPrefixIndex,nextTip} from '../eval/trajectory-guard-prefix-index.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const A='a:1',B='b:1'
const cases=['multi-page-restart','lost-ack-restart','pending-bound','row-abort','manifest-abort','missing-record','mutated-vote','foreign-certificate','manifest-tamper','signed-manifest-rewind','consistent-journal-fork','missing-table','missing-membership','missing-manifest-column','partial-anchor-tamper','legacy-partial-migration','complete-restore-boundary','real-delivery-after-restart','empty-page']
const plan={schema:'dsh-hindsight-tuner/group-guard-repair-certificates-plan@1',cases,scope:'real separate HTTP/SQLite workers; actual signed guard page repairs; stopped-file corruption controls; coherent rollback explicit non-guarantee; no model'}
const rows=[]
for(const id of cases){
 const f=await effectFixture(true,true,true,true);let verified=0,refusals=0,atomicAborts=0,corruptOpen=0,legacy=0,rollbackBoundary=0,actualEffects=0,v38ProjectionAccepted=0
 try{
  await f.activate(f.initial);await f.commit(await f.makeRequest())
  const db=(fn,i=3,m=A)=>f.certificateDb(m,i,fn)
  const snapshot=(i=3,m=A)=>db(d=>({manifest:JSON.parse(d.prepare('SELECT repair_certificate_manifest AS m FROM guard_membership').get().m),records:d.prepare('SELECT idx,record FROM guard_repair_certificates ORDER BY idx').all().map(r=>({idx:r.idx,record:JSON.parse(r.record)})),anchor:d.prepare('SELECT * FROM guard_repair_anchor').get()??null}),i,m)
  const v38Control=()=>db(d=>{const genesis=d.prepare('SELECT genesis FROM guard_membership').get().genesis;openGuardPrefixIndex(d,genesis,()=>d.prepare('SELECT * FROM guard_state').get());v38ProjectionAccepted++})
  const stopped=async()=>f.kill(f.replicas.get(A)[3])
  const audit=(n)=>{const a=f.certificateAudit(A,3);assert.equal(a.count,n);assert.equal(a.root,snapshot().manifest.value.root);verified++;return a}
  const accept=async(n,remaining)=>{const r=await f.repairPage(A,3);assert.equal(r?.status,'repaired');assert.equal(r.appended,n);assert.equal(r.remaining,remaining);return r}
  const advance=async(n,indices=[0,1,2],m=A)=>{
    let h=(await f.replicaAudit(m))[indices[0]].head
    for(let j=0;j<n;j++){
      const next=digest({m,j,h});const rs=await Promise.all(indices.map(i=>f.guardManual(m,i,'reserve',h,next)));rs.forEach(r=>assert.equal(r.status,'reserved'))
      const fs=await Promise.all(indices.map(i=>f.guardManual(m,i,'finish',h,next)));fs.forEach(r=>assert.equal(r.status,'finished'));h=next
    }return h
  }
  const rejectOpen=async pattern=>{const err=f.prefixOpenError(A,3);assert.match(err,pattern);corruptOpen++}
  const before=snapshot();assert.equal(before.records.length,0)
  if(id==='multi-page-restart'||id==='legacy-partial-migration'||id==='partial-anchor-tamper'){
   const head=await advance(35);await accept(32,3);const first=snapshot();assert.equal(first.records.length,1);assert.equal(first.records[0].record.votes.length,3);assert.equal((await f.guardManual(A,3,'inspect')).status,'refused')
   await stopped()
   if(id==='partial-anchor-tamper'){
     // An internally shape-consistent, not-yet-reached anchor with an altered
     // root passes V38's prefix check; V39 compares the signed certificate.
     f.backupGuard(A,3,'good');db(d=>{const a=JSON.parse(d.prepare('SELECT tip FROM guard_repair_anchor').get().tip);a.root=digest('forged-future-root');d.prepare('UPDATE guard_repair_anchor SET tip=?').run(JSON.stringify(a))})
     v38Control();await rejectOpen(/guard repair certificate log mismatch/);await f.restoreGuard(A,3,'good');assert.deepEqual(snapshot(),first)
   }else if(id==='legacy-partial-migration'){
     // Simulate an actual pre-V39 schema: no manifest/log at all, same
     // V38 journal/index/anchor. Do not pretend the old vote was retained.
     db(d=>d.exec('DROP TABLE guard_repair_certificates; ALTER TABLE guard_membership DROP COLUMN repair_certificate_manifest'))
     const a=audit(0);assert.deepEqual(a.legacyAnchor,JSON.parse(first.anchor.tip));legacy++;await f.restartReplica(A,3)
   }else{audit(1);await f.restartReplica(A,3);assert.deepEqual(snapshot(),first)}
   assert.equal((await f.guardManual(A,3,'inspect')).status,'refused');await accept(3,0);await stopped();audit(id==='legacy-partial-migration'?1:2);await f.restartReplica(A,3);assert.equal((await f.guardManual(A,3,'inspect')).head,head)
  }else if(id==='lost-ack-restart'){
   await advance(3);const c=(await f.repairCall(A,3,'repair-page-challenge')).challenge,v=await f.repairPageCollect(A,3,c)
   await f.replicaFault(A,3,'repair-page-apply','drop-after');assert.equal(await f.repairCall(A,3,'repair-page-apply',c,v),null);refusals++
   const saved=snapshot();assert.equal(saved.records.length,1);assert.deepEqual(saved.records[0].record.challenge,c);assert.deepEqual(saved.records[0].record.votes,v)
   await stopped();audit(1);await f.restartReplica(A,3);assert.deepEqual(snapshot(),saved)
   assert.equal((await f.repairCall(A,3,'repair-page-apply',c,v)).status,'refused');refusals++;assert.deepEqual(snapshot(),saved)
  }else if(id==='pending-bound'){
   await advance(2);const peer=f.prefixSnapshot(A,0),target=await f.replicaAudit(A),p={prior:target[3].head,next:peer[target[3].finished+1].head}
   assert.equal((await f.guardManual(A,3,'reserve',p.prior,p.next)).status,'reserved');await accept(2,0);assert.deepEqual(snapshot().records[0].record.pending,p);await stopped();audit(1);await f.restartReplica(A,3)
  }else if(id==='row-abort'||id==='manifest-abort'){
   await advance(2);const old=f.prefixSnapshot(A,3),g=(await f.replicaAudit(A))[3]
   db(d=>d.exec(id==='row-abort'?"CREATE TRIGGER cert_abort BEFORE INSERT ON guard_repair_certificates BEGIN SELECT RAISE(ABORT,'injected'); END":"CREATE TRIGGER cert_abort BEFORE UPDATE OF repair_certificate_manifest ON guard_membership BEGIN SELECT RAISE(ABORT,'injected'); END"))
   assert.equal(await f.repairPage(A,3),null);refusals++;atomicAborts++;assert.deepEqual(snapshot(),before);assert.deepEqual(f.prefixSnapshot(A,3),old);assert.deepEqual((await f.replicaAudit(A))[3],g)
   db(d=>d.exec('DROP TRIGGER cert_abort'));await accept(2,0);await stopped();audit(1);await f.restartReplica(A,3)
  }else if(id==='complete-restore-boundary'){
   f.backupGuard(A,3,'old');await advance(2);await accept(2,0);await stopped();audit(1);await f.restoreGuard(A,3,'old');assert.deepEqual(snapshot(),before);rollbackBoundary++
   // Local signed manifest does not independently witness the prior log.
   await accept(2,0);await stopped();audit(1);await f.restartReplica(A,3)
  }else if(id==='real-delivery-after-restart'){
   const x=await f.claim(A);f.backupGuard(A,3,'old');await f.effect(A,'dispatch',x.message,'applied');await f.restoreGuard(A,3,'old')
   await accept(1,0);await stopped();audit(1);await f.restartReplica(A,3)
   await f.effect(A,'dispatch',x.message,'idempotent');await f.read('verified');actualEffects=(await f.destinationAudit(A)).applications;assert.equal(actualEffects,1)
  }else if(id==='empty-page'){
   await accept(0,0);await accept(0,0);const saved=snapshot();assert.equal(saved.records.length,2);assert.notEqual(saved.records[0].record.challenge.value.nonce,saved.records[1].record.challenge.value.nonce)
   await stopped();audit(2);await f.restartReplica(A,3)
  }else{
   await advance(2);await accept(2,0);let foreign=null
   if(id==='foreign-certificate'){await advance(2,[0,1,2],B);assert.equal((await f.repairPage(B,3)).status,'repaired');foreign=snapshot(3,B).records[0].record}
   await stopped();f.backupGuard(A,3,'good');const good=snapshot()
   db(d=>{
    if(id==='missing-record')d.exec('DELETE FROM guard_repair_certificates')
    if(id==='mutated-vote'||id==='foreign-certificate'){const r=structuredClone(good.records[0].record);if(foreign)r.votes=foreign.votes;else r.votes[0].signature='0'.repeat(128);d.prepare('UPDATE guard_repair_certificates SET record=?').run(JSON.stringify(r))}
    if(id==='manifest-tamper'){const m=structuredClone(good.manifest);m.value.count=0;d.prepare('UPDATE guard_membership SET repair_certificate_manifest=?').run(JSON.stringify(m))}
    if(id==='signed-manifest-rewind')d.prepare('UPDATE guard_membership SET repair_certificate_manifest=?').run(JSON.stringify(before.manifest))
    if(id==='consistent-journal-fork'){
     // Recompute locally consistent journal, state, prefix and completed
     // anchor, without any of the three peer signatures for the new fork.
     const old=d.prepare('SELECT idx AS count,head,root FROM guard_prefix ORDER BY idx DESC LIMIT 1').get()
     const prior=d.prepare('SELECT idx AS count,head,root FROM guard_prefix WHERE idx=?').get(old.count-1)
     const fork=nextTip(prior,{prior:prior.head,next:digest('coherent-fork')})
     d.exec('BEGIN IMMEDIATE')
     d.prepare('UPDATE guard_journal SET next=? WHERE next=?').run(fork.head,old.head)
     d.prepare('UPDATE guard_prefix SET head=?,root=? WHERE idx=?').run(fork.head,fork.root,fork.count)
     d.prepare('UPDATE guard_state SET head=?').run(fork.head)
     d.prepare('UPDATE guard_repair_anchor SET tip=?').run(JSON.stringify(fork))
     d.exec('COMMIT')
    }
    if(id==='missing-table')d.exec('DROP TABLE guard_repair_certificates')
    if(id==='missing-membership')d.exec('DROP TABLE guard_membership')
    if(id==='missing-manifest-column')d.exec('ALTER TABLE guard_membership DROP COLUMN repair_certificate_manifest')
   })
   if(id==='consistent-journal-fork'||id==='signed-manifest-rewind')v38Control()
   await rejectOpen(/guard repair (certificate|page certificate|membership)/)
   await f.restoreGuard(A,3,'good');assert.deepEqual(snapshot(),good);assert.equal((await f.guardManual(A,3,'inspect')).status,'current')
  }
  rows.push({id,verified,refusals,atomicAborts,corruptOpen,legacy,rollbackBoundary,actualEffects,v38ProjectionAccepted,hardCrashes:f.crashes,restores:f.restores})
  if(process.env.GROUP_DESTINATION_PROGRESS==='1')console.error('passed '+id)
 }catch(e){throw Error(id+': '+e.message,{cause:e})}finally{await f.cleanup()}
}
const count=k=>rows.reduce((n,r)=>n+r[k],0),summary={passed:rows.length,total:cases.length,verified:count('verified'),refusals:count('refusals'),atomicAborts:count('atomicAborts'),corruptOpen:count('corruptOpen'),legacy:count('legacy'),rollbackBoundary:count('rollbackBoundary'),actualEffects:count('actualEffects'),v38ProjectionAccepted:count('v38ProjectionAccepted'),hardCrashes:count('hardCrashes'),restores:count('restores')}
assert.equal(summary.passed,19);assert.equal(summary.atomicAborts,2);assert.equal(summary.corruptOpen,10);assert.equal(summary.legacy,1);assert.equal(summary.rollbackBoundary,1);assert.equal(summary.actualEffects,1);assert.equal(summary.v38ProjectionAccepted,3)
if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),plan);atomicJson(join(process.argv[3],'fault-result.json'),{schema:'dsh-hindsight-tuner/group-guard-repair-certificates-result@1',planHash:digest(plan),rows,summary})}
console.log('group guard repair certificates: '+JSON.stringify(summary)+'; no model')
