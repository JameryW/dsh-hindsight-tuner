#!/usr/bin/env node
/** Actual process death + independently reopened durable DB. No simulated
 * model result and no actual remote network delivery. */
import {fork} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname,resolve} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {initializeAuthority,openAuthority} from './trajectory-publication-cas.mjs'
import {openOutbox,MAX_DISPATCH_ATTEMPTS} from './trajectory-publication-outbox.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
const here=dirname(fileURLToPath(import.meta.url)),need=(x,m)=>{if(!x)throw Error(m)}
export async function outboxWorker(path){
 const p=fork(join(here,'trajectory-outbox-worker.mjs'),[path],{stdio:['ignore','ignore','ignore','ipc'],execArgv:[]})
 let seq=0,closed=false;const pending=new Map()
 const exited=new Promise(ok=>p.once('exit',(code,signal)=>{closed=true;for(const q of pending.values()){clearTimeout(q.timer);q.fail(Error('worker exited'))}pending.clear();ok({code,signal})}))
 const ready=await new Promise((ok,fail)=>{const timer=setTimeout(()=>{p.kill();fail(Error('worker startup timeout'))},10000);p.once('error',e=>{clearTimeout(timer);fail(e)});p.once('exit',code=>{clearTimeout(timer);fail(Error('worker exited '+code))});p.on('message',m=>{if(m.ready){clearTimeout(timer);ok(m)}else{const q=pending.get(m.id);if(q){pending.delete(m.id);clearTimeout(q.timer);m.error?q.fail(Error(m.error)):q.ok(m.value)}}})})
 function call(op,...args){need(!closed,'worker closed');return new Promise((ok,fail)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);p.kill();fail(Error('worker timeout '+op))},15000);pending.set(id,{ok,fail,timer});p.send({id,op,args},e=>{if(e){pending.delete(id);clearTimeout(timer);fail(e)}})})}
 return {pid:ready.pid,call,async close(){if(closed)return;await call('close');await exited},async kill(){need(!closed,'worker closed before fault');p.kill('SIGKILL');return exited}}
}
const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:'v21-gross',snapshotId:'s21-gross',previous:{paid:100,refund:0},current:{paid:120,refund:30},computeReceiptId:'gross-compute-21',cache:{version:'v21-gross',snapshotId:'s21-gross',changePct:20,receiptId:'gross-cache-21'}}
const net={...gross,definition:'net',version:'v21-net',snapshotId:'s21-net',computeReceiptId:'net-compute-21'}
const equal={...gross,version:'v21-new',snapshotId:'s21-new',computeReceiptId:'same-number-21'}
const pending={kind:'fixture-revenue-registry',published:false,snapshotId:'pending-21'}
export function freezeOutboxPlan(){return {schema:'dsh-hindsight-tuner/outbox-fault-plan@1',source:gross,next:net,equal,pending,maxAttempts:MAX_DISPATCH_ATTEMPTS,cases:['normal','crash-uncommitted','crash-enqueued','crash-claimed','crash-applied','crash-acked','publish-before-claim','publish-before-apply','publish-before-ack','publish-aba','same-number-new-epoch','pending-published','concurrent-duplicate','tamper-envelope','forged-ack','retry-exhausted','reconcile-after-budget','enqueue-trigger-abort'],scope:'18 actual local subprocess fault/transaction schedules; separate processes, one local transactional authority/receiver domain; no model'}}
function dbAudit(path,id){
 const db=new DatabaseSync(path)
 try{const q=id?db.prepare('SELECT commit_id,status,attempts FROM outbox WHERE commit_id=?').get(id):null,counts=Object.fromEntries(['commits','outbox','dispatch_attempts','receiver_effects'].map(t=>[t,db.prepare('SELECT count(*) AS n FROM '+t).get().n]));return {row:q??null,counts,current:db.prepare('SELECT * FROM receiver_current').get().commit_id}}finally{db.close()}
}
async function enqueue(w,session='s',op='task'){
 const r=await w.call('read',session),p={session,requestId:op,receipt:r.receipt,result:resolveRevenue(r.observed)},c=await w.call('commit',p);need(c.status==='committed','enqueue failed');return {c,p}
}
async function dispatch(sender,receiver,id){
 const q=await sender.call('claim',id)
 if(q.status==='reconcile')return {claim:q.status,ack:(await sender.call('ack',q.receipt)).status}
 if(q.status!=='claimed')return {claim:q.status,reason:q.reason??null}
 const e=await receiver.call('apply',q.envelope)
 if(!e.receipt)return {claim:q.status,apply:e.status,reason:e.reason}
 return {claim:q.status,apply:e.status,ack:(await sender.call('ack',e.receipt)).status}
}
async function runFault(id,plan){
 const dir=mkdtempSync(join(tmpdir(),'outbox-fault-')),path=join(dir,'authority.sqlite'),source=id==='pending-published'?plan.pending:plan.source
 initializeAuthority(path,source,{enableOutbox:true})
 const workers=[],events=[];let crashes=0
 const spawn=async()=>{const w=await outboxWorker(path);workers.push(w);return w}
 const kill=async w=>{const k=await w.kill();need(k.code!==0||k.signal,'process did not die');crashes++;events.push('hard-process-death')}
 let sender,receiver,publisher,commitId=null,post=null
 const mark=x=>{events.push(x);return x}
 try{
   sender=await spawn();receiver=await spawn();publisher=await spawn();need(new Set(workers.map(w=>w.pid)).size===3,'independent workers required')
   if(id==='crash-uncommitted'){
     const r=await sender.call('read','s'),u=await sender.call('beginUncommitted','s','task',r.receipt,r.observed);need(u.uncommitted,'did not hold transaction');await kill(sender)
     need(dbAudit(path).counts.commits===0&&dbAudit(path).counts.outbox===0,'uncommitted transaction leaked')
     sender=await spawn();const c=await sender.call('commit',{session:'s',requestId:'task',receipt:r.receipt,result:resolveRevenue(r.observed)});need(c.status==='committed','recovery commit');commitId=c.commitId
   }else if(id==='enqueue-trigger-abort'){
     const db=new DatabaseSync(path);db.exec("CREATE TRIGGER forced_enqueue_abort BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'injected enqueue failure'); END");db.close()
     const r=await sender.call('read','s'),p={session:'s',requestId:'task',receipt:r.receipt,result:resolveRevenue(r.observed)}
     let failed=false;try{await sender.call('commit',p)}catch(e){failed=e.message.includes('injected enqueue failure')}
     need(failed&&dbAudit(path).counts.commits===0&&dbAudit(path).counts.outbox===0&&await sender.call('authorityCurrent')===null,'commit/enqueue atomicity failed')
     const db2=new DatabaseSync(path);db2.exec('DROP TRIGGER forced_enqueue_abort');db2.close();const c=await sender.call('commit',p);need(c.status==='committed','recovery after abort');commitId=c.commitId;mark('atomic-rollback')
   }else{const {c}=await enqueue(sender);commitId=c.commitId}
   need(dbAudit(path,commitId).counts.commits===1&&dbAudit(path,commitId).counts.outbox===1,'missing outbox at commit')
   if(id==='crash-enqueued'){await kill(sender);sender=await spawn();post=await dispatch(sender,receiver,commitId)}
   else if(id==='crash-claimed'){const q=await sender.call('claim',commitId);need(q.status==='claimed','claim');await kill(sender);sender=await spawn();post=await dispatch(sender,receiver,commitId)}
   else if(id==='crash-applied'||id==='crash-acked'){
     const q=await sender.call('claim',commitId),e=await receiver.call('apply',q.envelope);need(e.status==='applied','receiver apply')
     if(id==='crash-acked'){need((await sender.call('ack',e.receipt)).status==='acknowledged','ack');await kill(sender);sender=await spawn()}
     else{await kill(receiver);receiver=await spawn();await kill(sender);sender=await spawn()}
     post=await dispatch(sender,receiver,commitId)
   }else if(id==='publish-before-claim'){
     await publisher.call('publish',plan.next);post=await dispatch(sender,receiver,commitId)
   }else if(['publish-before-apply','publish-aba','same-number-new-epoch','pending-published'].includes(id)){
     const q=await sender.call('claim',commitId);need(q.status==='claimed','claim')
     await publisher.call('publish',id==='same-number-new-epoch'?plan.equal:plan.next);if(id==='publish-aba')await publisher.call('publish',plan.source)
     post=await receiver.call('apply',q.envelope);need(post.reason==='stale-or-unknown','receiver did not fence stale envelope')
   }else if(id==='publish-before-ack'){
     const q=await sender.call('claim',commitId),e=await receiver.call('apply',q.envelope);need(e.status==='applied','apply before update')
     await publisher.call('publish',plan.next);post=await sender.call('ack',e.receipt);need(post.reason==='stale-or-unknown','ack of stale effect')
   }else if(id==='concurrent-duplicate'){
     const [q,r]=await Promise.all([sender.call('claim',commitId),publisher.call('claim',commitId)]);need(q.status==='claimed'&&r.status==='claimed','concurrent claims')
     const e=await Promise.all([sender.call('apply',q.envelope),receiver.call('apply',r.envelope)]);need(e.filter(x=>x.status==='applied').length===1&&e.filter(x=>x.status==='idempotent').length===1&&digest(e[0].receipt)===digest(e[1].receipt),'duplicate effect')
     const a=await Promise.all([sender.call('ack',e[0].receipt),publisher.call('ack',e[1].receipt)]);need(a.some(x=>x.status==='acknowledged')&&a.some(x=>x.status==='idempotent'),'ack non-idempotent');post={apply:e.map(x=>x.status).sort(),ack:a.map(x=>x.status).sort()}
   }else if(id==='tamper-envelope'){
     const q=await sender.call('claim',commitId);const bad=await receiver.call('apply',{...q.envelope,result:{...q.envelope.result,evidenceId:'wrong'}})
     need(bad.reason==='unbound-envelope'&&dbAudit(path,commitId).counts.receiver_effects===0,'tampered payload applied')
     const unbound=await receiver.call('apply',{...q.envelope,attemptId:'unknown'});need(unbound.reason==='unbound-envelope','unbound token applied')
     post=await dispatch(sender,receiver,commitId)
   }else if(id==='forged-ack'){
     const q=await sender.call('claim',commitId),e=await receiver.call('apply',q.envelope);need(e.status==='applied','apply')
     const bad=await sender.call('ack',{...e.receipt,receiptId:'forged'});need(bad.reason==='unbound-receiver-receipt'&&dbAudit(path,commitId).row.status==='pending','forged receipt acknowledged')
     post=await dispatch(sender,receiver,commitId)
   }else if(id==='retry-exhausted'||id==='reconcile-after-budget'){
     for(let j=0;j<plan.maxAttempts;j++){const q=await sender.call('claim',commitId);need(q.status==='claimed','bounded claim');if(id==='reconcile-after-budget'&&j===0){need((await receiver.call('apply',q.envelope)).status==='applied','first effect')}await kill(sender);sender=await spawn()}
     post=await dispatch(sender,receiver,commitId)
   }else post=await dispatch(sender,receiver,commitId)
   const state=await publisher.call('inspect',commitId),audit=dbAudit(path,commitId),current=await receiver.call('current')
   const expectedCurrent=!['publish-before-claim','publish-before-apply','publish-before-ack','publish-aba','same-number-new-epoch','pending-published','retry-exhausted'].includes(id)
   const expectedEffects=id==='publish-before-ack'?1:expectedCurrent?1:0
   need(state&&audit.counts.commits===1&&audit.counts.outbox===1&&audit.counts.receiver_effects===expectedEffects,'effect count mismatch '+id)
   need(!!current===expectedCurrent,'current receiver mismatch '+id)
   if(current)need(current.epoch===state.activeEpoch&&digest(current.result)===digest(expectedRevenueDecision(state.source).expected)&&state.status==='delivered','independent current checker failed')
   if(!expectedCurrent)need(state.status===(id==='retry-exhausted'?'exhausted':'revoked'),'terminal status mismatch')
   const details={id,pass:true,hardCrashes:crashes,historyEffects:audit.counts.receiver_effects,current:!!current,status:state.status,attempts:state.attempts,activeEpoch:state.activeEpoch,commitEpoch:state.epoch,expectedCurrent,post,events}
   return details
 }finally{for(const w of workers)await w.close().catch(()=>{});rmSync(dir,{recursive:true,force:true})}
}
export async function runOutboxProbe(plan=freezeOutboxPlan()){
 need(digest(plan)===digest(freezeOutboxPlan()),'plan mismatch');const rows=[]
 for(const id of plan.cases)rows.push(await runFault(id,plan))
 return {schema:'dsh-hindsight-tuner/outbox-fault-result@1',planHash:digest(plan),implementationHashes:Object.fromEntries(['trajectory-publication-cas.mjs','trajectory-publication-outbox.mjs','trajectory-outbox-probe.mjs','trajectory-outbox-worker.mjs','trajectory-execution-gate.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))])),node:process.version,rows,summary:{passed:rows.filter(r=>r.pass).length,total:rows.length,hardCrashes:rows.reduce((n,r)=>n+r.hardCrashes,0),current:rows.filter(r=>r.current).length,correctlyAbsent:rows.filter(r=>!r.current).length,duplicateEffects:0}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,path,planPath,sha]=process.argv.slice(2);if(mode==='prepare')atomicJson(path,freezeOutboxPlan());else if(mode==='evaluate'){need(fileSha(planPath)===sha,'plan pin mismatch');const s=await runOutboxProbe(JSON.parse(readFileSync(planPath,'utf8')));atomicJson(path,s);console.log(JSON.stringify(s.summary,null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('outbox probe:',e.message);process.exitCode=1}}
