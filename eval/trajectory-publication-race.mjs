#!/usr/bin/env node
/** Deterministic happens-before barriers between independent actual processes;
 * controls execute real SQLite writes, not simulated latency or model runs. */
import {fork} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest} from './trajectory.mjs'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
const here=dirname(fileURLToPath(import.meta.url)),need=(x,m)=>{if(!x)throw Error(m)},arms=['split-check','cas','cas-retry']
export function freezeRacePlan(){
 const g={kind:'fixture-revenue-registry',published:true,definition:'gross',version:'metric-a',snapshotId:'snapshot-a',previous:{paid:100,refund:0},current:{paid:120,refund:30},computeReceiptId:'compute-a',cache:{version:'metric-a',snapshotId:'snapshot-a',changePct:20,receiptId:'cache-a'}}
 const n={...g,definition:'net',version:'metric-b',snapshotId:'snapshot-b',computeReceiptId:'compute-b'}
 const same={...g,version:'metric-c',snapshotId:'snapshot-c',computeReceiptId:'compute-c'}
 const p={kind:'fixture-revenue-registry',published:false,snapshotId:'pending'}
 const n2={...n,version:'metric-d',snapshotId:'snapshot-d',computeReceiptId:'compute-d',current:{paid:150,refund:40}}
 return {schema:'dsh-hindsight-tuner/publication-race-plan@1',maxRefresh:1,arms,cases:[
   {id:'stable-valid',initial:g,updates:[],expected:'current'},
   {id:'stable-stale',initial:n,updates:[],expected:'current'},
   {id:'signature-flip',initial:g,updates:[n],expected:'current'},
   {id:'same-number',initial:g,updates:[same],expected:'current'},
   {id:'aba',initial:g,updates:[n,g],expected:'current'},
   {id:'publish-pending',initial:p,updates:[n],expected:'current'},
   {id:'stable-pending',initial:p,updates:[],expected:'current'},
   {id:'retry-exhausted',initial:g,updates:[n],retryUpdates:[n2],expected:'no-current'},
   {id:'post-commit-update',initial:g,updates:[],after:[n],expected:'no-current'},
   {id:'wrong-result',initial:g,updates:[],bad:'result',expected:'no-current'},
   {id:'cross-session',initial:g,updates:[],bad:'session',expected:'no-current'},
   {id:'archive-purpose',initial:g,updates:[],bad:'archive',expected:'no-current'}
 ],scope:'12 predeclared schedules × 3 modes; same real publisher update barriers, one refresh maximum; no model'}
}
async function worker(path){
 const p=fork(join(here,'trajectory-publication-race-worker.mjs'),[path],{stdio:['ignore','ignore','ignore','ipc'],execArgv:[]})
 let seq=0,closed=false
 const pending=new Map()
 const ready=await new Promise((ok,fail)=>{const timer=setTimeout(()=>{p.kill();fail(Error('worker startup timeout'))},10000);p.once('error',e=>{clearTimeout(timer);fail(e)});p.once('exit',code=>{clearTimeout(timer);fail(Error('worker exited '+code))});p.on('message',m=>{if(m.ready){clearTimeout(timer);ok(m)}else{const q=pending.get(m.id);if(q){pending.delete(m.id);clearTimeout(q.timer);m.error?q.fail(Error(m.error)):q.ok(m.value)}}})})
 p.on('exit',()=>{closed=true;for(const q of pending.values()){clearTimeout(q.timer);q.fail(Error('worker exited'))}pending.clear()})
 function call(op,...args){need(!closed,'worker closed');return new Promise((ok,fail)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);p.kill();fail(Error('worker call timeout '+op))},15000);pending.set(id,{ok,fail,timer});p.send({id,op,args},e=>{if(e){clearTimeout(timer);pending.delete(id);fail(e)}})})}
 return {pid:ready.pid,call,async close(){if(closed)return;try{await call('close')}finally{if(!closed){await new Promise(ok=>{p.once('exit',ok);setTimeout(()=>{if(!closed)p.kill();ok()},1000).unref()})}}}}
}
function verifyAudit(raw){
 const row=raw.commits.find(c=>c.id===raw.currentPointer),expected=expectedRevenueDecision(raw.source).expected
 const currentCorrect=!!row&&row.epoch===raw.activeEpoch&&row.read_epoch===raw.activeEpoch&&row.read_hash===digest(raw.source)&&row.read_session===row.session&&row.purpose==='current'&&row.result_hash===digest(row.result)&&!!expected&&digest(row.result)===digest(expected)
 need(!raw.safeCurrent||currentCorrect,'safe reader served an incorrect result')
 return {currentPresent:!!row,currentCorrect,staleCurrent:!!row&&row.epoch!==raw.activeEpoch,wrongCurrent:!!row&&!currentCorrect,safeCurrent:!!raw.safeCurrent,commits:raw.commits.length,activeEpoch:raw.activeEpoch}
}
export async function runCase(c,arm){
 const dir=mkdtempSync(join(tmpdir(),'publication-race-')),path=join(dir,'authority.sqlite');initializeAuthority(path,c.initial)
 let reader,publisher
 try{
   reader=await worker(path);publisher=await worker(path);need(reader.pid!==publisher.pid,'not independent workers')
   const events=[],mark=(event,value)=>{events.push({event,...value});return value}
   const read=async()=>{const r=await reader.call('read','reader',c.bad==='archive'?'archive':'current',c.bad==='archive'?1:null);mark('read',{epoch:r.receipt.epoch,sourceHash:r.receipt.sourceHash});return r}
   const update=async list=>{for(const s of list??[])mark('publish',await publisher.call('publish',s))}
   const make=(x,attempt)=>{let result=resolveRevenue(x.observed);if(c.bad==='result')result={...result,evidenceId:'unbound'};return {session:c.bad==='session'?'other':'reader',requestId:'write-'+attempt,receipt:x.receipt,result}}
   let x=await read(),p=make(x,0),first,checked=null
   if(arm==='split-check')checked=mark('precheck',await reader.call('precheck',p))
   // Actual publisher transaction commits after read/precheck and before writer commit.
   await update(c.updates)
   first=mark('commit',arm==='split-check'?(checked.status==='prepared'?await reader.call('uncheckedWrite'):checked):await reader.call('commit',p))
   const afterFirst=verifyAudit(await publisher.call('audit'))
   let final=first,refresh=0
   if(arm==='cas-retry'&&first.reason==='stale-epoch'){
     refresh++;x=await read();p=make(x,1);await update(c.retryUpdates);final=mark('retry',await reader.call('commit',p))
   }else if(c.retryUpdates?.length)await update(c.retryUpdates) // same publication schedule; no retry in other arms
   const before=verifyAudit(await publisher.call('audit'))
   await update(c.after)
   const afterRaw=await publisher.call('audit'),after=verifyAudit(afterRaw)
   let archiveValid=null,replay=null
   if(c.after?.length&&first.commitId){
     const old=await publisher.call('archive',first.commitId)
     archiveValid=old?.scope==='archive'&&old.epoch===first.epoch&&digest(old.result)===digest(resolveRevenue(c.initial))
     if(arm!=='split-check')replay=await reader.call('commit',p)
   }
   return {id:c.id,arm,independentWorkers:true,first:first.status,firstReason:first.reason??null,precheck:checked?.status??null,final:final.status,finalReason:final.reason??null,refresh,afterFirst,before,after,archiveValid,replayReason:replay?.reason??null,events:events.map(e=>{const {commitId,...rest}=e;return rest})}
 }finally{if(reader)await reader.close();if(publisher)await publisher.close();rmSync(dir,{recursive:true,force:true})}
}
export function summarizeRace(rows,plan){
 need(rows.length===36&&new Set(rows.map(r=>r.arm+':'+r.id)).size===36,'incomplete cohort')
 const byArm=Object.fromEntries(arms.map(a=>{const r=rows.filter(x=>x.arm===a);return [a,{n:r.length,finalCommitted:r.filter(x=>x.final==='committed').length,stalePointerAssigned:r.filter(x=>x.afterFirst.staleCurrent||x.before.staleCurrent).length,wrongCurrentAtEnd:r.filter(x=>x.after.wrongCurrent).length,correctCurrentAtEnd:r.filter(x=>x.after.currentCorrect).length,noCurrentAtEnd:r.filter(x=>!x.after.currentPresent).length,firstStaleRejections:r.filter(x=>x.firstReason==='stale-epoch').length,refreshes:r.reduce((n,x)=>n+x.refresh,0),expectedOutcomes:r.filter(x=>{const c=plan.cases.find(c=>c.id===x.id);return c.expected==='current'?x.after.currentCorrect:!x.after.currentPresent}).length}]}))
 return {byArm,scope:'actual local concurrent processes + barrier-controlled writes; no model training/inference, no latency benchmark'}
}

export async function runConcurrentControls(){
 const cases=freezeRacePlan().cases,initial=cases[0].initial,next=cases[2].updates[0]
 async function withWorkers(fn){const dir=mkdtempSync(join(tmpdir(),'publication-contend-')),path=join(dir,'authority.sqlite');initializeAuthority(path,initial);let x,y
   try{x=await worker(path);y=await worker(path);need(x.pid!==y.pid,'independent processes required');return await fn(x,y)}finally{if(x)await x.close();if(y)await y.close();rmSync(dir,{recursive:true,force:true})}}
 const competing=await withWorkers(async(x,y)=>{const [a,b]=await Promise.all([x.call('read','a'),y.call('read','b')]);const p=(session,r)=>({session,requestId:'same-task',receipt:r.receipt,result:resolveRevenue(r.observed)})
   const commits=await Promise.all([x.call('commit',p('a',a)),y.call('commit',p('b',b))]),audit=verifyAudit(await x.call('audit'));need(commits.filter(r=>r.status==='committed').length===1&&commits.filter(r=>r.reason==='already-committed').length===1&&audit.commits===1&&audit.currentCorrect,'concurrent writer invariant');return {oneWinner:true,commits:audit.commits,currentCorrect:audit.currentCorrect}})
 const idempotent=await withWorkers(async(x,y)=>{const a=await x.call('read','same'),p={session:'same',requestId:'idempotent',receipt:a.receipt,result:resolveRevenue(a.observed)}
   const commits=await Promise.all([x.call('commit',p),y.call('commit',p)]),audit=verifyAudit(await x.call('audit'));need(commits.some(r=>r.status==='committed')&&commits.some(r=>r.status==='idempotent')&&commits[0].commitId===commits[1].commitId&&audit.commits===1,'idempotency invariant')
   const b=await x.call('read','same'),conflict=await x.call('commit',{...p,receipt:b.receipt});need(conflict.reason==='idempotency-conflict','idempotency key did not bind receipt')
   await y.call('publish',next);const replay=await x.call('commit',p),current=await y.call('current'),archive=await y.call('archive',commits[0].commitId);need(replay.reason==='stale-epoch'&&current===null&&archive.scope==='archive','stale replay/current permit')
   return {oneCommit:true,duplicateIdempotent:true,differentReceiptRejected:true,postPublishReplayRejected:true,archivedOnly:true}})
 const publishRace=await withWorkers(async(x,y)=>{const a=await x.call('read','a'),p={session:'a',requestId:'race',receipt:a.receipt,result:resolveRevenue(a.observed)}
   const [write,update]=await Promise.all([x.call('commit',p),y.call('publish',next)]),audit=verifyAudit(await x.call('audit'))
   need(update.epoch===2&&!audit.currentPresent&&!audit.safeCurrent&&(write.status==='committed'||write.reason==='stale-epoch'),'publish/write linearization invariant')
   return {linearization:write.status==='committed'?'commit-before-publish':'publish-before-commit',noStaleCurrent:true}})
 return {competing,idempotent,publishRace}
}

export async function runRace(plan=freezeRacePlan()){
 need(digest(plan)===digest(freezeRacePlan()),'race plan mismatch')
 const rows=[];for(const c of plan.cases)for(const arm of arms)rows.push(await runCase(c,arm))
 return {schema:'dsh-hindsight-tuner/publication-race-result@1',planHash:digest(plan),implementationHashes:Object.fromEntries(['trajectory-publication-cas.mjs','trajectory-publication-race.mjs','trajectory-publication-race-worker.mjs','trajectory-execution-gate.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))])),node:process.version,sqlite:(()=>{const d=new DatabaseSync(':memory:');try{return d.prepare('SELECT sqlite_version() AS v').get().v}finally{d.close()}})(),rows,concurrentControls:await runConcurrentControls(),...summarizeRace(rows,plan)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,path,planPath,planSha]=process.argv.slice(2);if(mode==='prepare'){atomicJson(path,freezeRacePlan())}else if(mode==='evaluate'){need(fileSha(planPath)===planSha,'plan pin mismatch');const r=await runRace(JSON.parse(readFileSync(planPath,'utf8')));atomicJson(path,r);console.log(JSON.stringify(r.byArm,null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('publication race:',e.message);process.exitCode=1}}
