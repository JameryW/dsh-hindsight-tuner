import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority,openAuthority} from '../eval/trajectory-publication-cas.mjs'
import {freezeRacePlan,runRace} from '../eval/trajectory-publication-race.mjs'
import {resolveRevenue} from '../eval/trajectory-execution-gate.mjs'
const plan=freezeRacePlan(),root=mkdtempSync(join(tmpdir(),'cas-direct-')),path=join(root,'a.sqlite'),old=plan.cases[0].initial,next=plan.cases[2].updates[0]
initializeAuthority(path,old)
const a=openAuthority(path),b=openAuthority(path)
try{
 const r=a.read('s'),result=resolveRevenue(r.observed),base={session:'s',requestId:'op',receipt:r.receipt,result}
 assert.equal(a.commit({...base,receipt:{...r.receipt,sourceHash:'0'.repeat(64)}}).reason,'unbound-read')
 assert.equal(a.commit({...base,receipt:{...r.receipt,id:'unknown'}}).reason,'unbound-read')
 assert.equal(a.commit({...base,session:'other'}).reason,'unbound-read')
 assert.equal(a.commit({...base,result:{...result,evidenceId:'wrong'}}).reason,'incorrect-result')
 assert.equal(a.current(),null)
 const committed=a.commit(base);assert.equal(committed.status,'committed')
 assert.equal(b.commit(base).status,'idempotent')
 assert.equal(a.current().epoch,1);assert.equal(a.current().scope,'current')
 b.publish(next);b.publish(old)
 assert.equal(a.current(),null)
 assert.equal(a.commit(base).reason,'stale-epoch') // ABA: same bytes, different epoch
 assert.equal(a.archive(committed.commitId).scope,'archive')
 const archived=a.read('s','archive',1)
 assert.equal(a.commit({...base,requestId:'archive',receipt:archived.receipt}).reason,'archive-not-current')
 const fresh=a.read('s');assert.equal(fresh.receipt.epoch,3)
 assert.equal(fresh.receipt.sourceHash,r.receipt.sourceHash)
 assert.equal(a.commit({...base,receipt:fresh.receipt}).reason,'idempotency-conflict')
 assert.equal(a.commit({...base,requestId:'fresh',receipt:fresh.receipt}).status,'committed')
 assert.equal(a.current().epoch,3)
}finally{a.close();b.close();rmSync(root,{recursive:true,force:true})}
const s=await runRace(plan),barm=s.byArm['split-check'],cas=s.byArm.cas,retry=s.byArm['cas-retry']
assert.equal(s.rows.length,36)
assert(s.rows.every(r=>r.independentWorkers))
assert.equal(barm.stalePointerAssigned,5);assert.equal(barm.wrongCurrentAtEnd,4);assert.equal(barm.correctCurrentAtEnd,3)
assert.equal(cas.stalePointerAssigned,0);assert.equal(cas.firstStaleRejections,5);assert.equal(cas.correctCurrentAtEnd,3)
assert.equal(retry.stalePointerAssigned,0);assert.equal(retry.correctCurrentAtEnd,7);assert.equal(retry.expectedOutcomes,12);assert.equal(retry.refreshes,5)
const row=(id,arm)=>s.rows.find(r=>r.id===id&&r.arm===arm)
for(const id of ['signature-flip','same-number','aba','publish-pending']){assert.equal(row(id,'split-check').afterFirst.staleCurrent,true);assert.equal(row(id,'split-check').afterFirst.safeCurrent,false);assert.equal(row(id,'cas-retry').after.currentCorrect,true)}
assert.equal(row('retry-exhausted','cas-retry').finalReason,'stale-epoch');assert.equal(row('retry-exhausted','cas-retry').refresh,1);assert.equal(row('retry-exhausted','cas-retry').after.currentPresent,false)
for(const arm of plan.arms){const p=row('post-commit-update',arm);assert.equal(p.before.currentCorrect,true);assert.equal(p.after.currentPresent,false);assert.equal(p.archiveValid,true);for(const id of ['wrong-result','cross-session','archive-purpose'])assert.equal(row(id,arm).after.currentPresent,false)}
assert.equal(s.concurrentControls.competing.oneWinner,true);assert.equal(s.concurrentControls.idempotent.duplicateIdempotent,true);assert.equal(s.concurrentControls.publishRace.noStaleCurrent,true)
console.log('publication CAS: 36 actual two-process schedules, ABA/current-vs-archive, bounded re-read, competing writer/idempotency and concurrent publish controls; no model')
