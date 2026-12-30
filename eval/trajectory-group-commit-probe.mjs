/** Real SQLite backups/restores, independent subprocesses and receiver HTTP.
 * V29 matched control uses identical fence protocol but no admission pin. */
import {DatabaseSync} from 'node:sqlite'
import {generateKeyPairSync,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {initializeGroupWitness} from './trajectory-group-witness.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {admitGroupCommit} from './trajectory-group-commit-admission.mjs'
import {admitGroupEpoch} from './trajectory-group-admission.mjs'
import {readWitnessedGroup} from './trajectory-witnessed-reader.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),members=['a:1','b:1'],[A,B]=members

const cases=['direct-bypass','valid-commit','invalid-result','wrong-read','pending-epoch','different-intent','competing-commit-intents','concurrent-reservation','record-bypass','missing-witness','witness-crash-before','witness-crash-after','source-crash-before','source-crash-after','stale-receipt','forged-signature','witness-abort','source-abort','exact-intent-restore','before-intent-restore','matched-unwitnessed-commit','successor-epoch']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeCommitPlan=()=>({schema:'dsh-hindsight-tuner/group-commit-admission-plan@1',cases,members,gross,net,scope:'fresh opt-in commit reservation, independent witness outside stopped source/receiver backup restore; actual SQLite HTTP processes; no model'})
async function fixture(opt=true){
 const dir=mkdtempSync(join(tmpdir(),'group-admission-')),path=join(dir,'source.sqlite'),wp=join(dir,'witness.sqlite'),pin={id:randomUUID(),namespace:'fixture-v30'},pair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={events:[],crashes:0,restores:0,weakAccepted:0,preCommitChecks:0}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const authority=()=>start('group-authority',path,JSON.stringify(keys)),dispatcher=()=>start('group-dispatcher',path,JSON.stringify(keys)),witness=()=>start('group-witness',wp,JSON.stringify({...pin,admissionPrivateKey:pair.privateKey}))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not a hard death');f.crashes++}
 f.otherAuthority=authority
 f.restartSource=async()=>{await f.kill(f.a);f.a=await authority()}
 f.restartWitness=async()=>{f.w=await witness()}
 f.call=(...args)=>f.a.call(...args)
 f.anchor={head:()=>f.w.call('head'),reserve:(...args)=>f.w.call('reserve',...args),record:(...args)=>f.w.call('record',...args)}
 f.source={prepareGroupAdmission:(...args)=>f.call('prepareGroupAdmission',...args),finishGroup:(...args)=>f.call('finishGroup',...args),validateGroupRead:(...args)=>f.call('validateGroupRead',...args)}
 f.head=async()=>(await f.anchor.head()).checkpoint
 f.status=()=>f.call('groupStatus')
 f.admit=async(intent,expected,anchor=f.anchor,identity=pin)=>{const r=await admitGroupEpoch(f.source,anchor,identity,intent);is(r,expected);f.events.push({kind:'admit',status:r.status,...(r.reason?{reason:r.reason}:{epoch:r.epoch})});return r}
 f.fence=async(i,m)=>is(await f.d.call('dispatchFenceOnce',{intent:i,member:m,url:sinks.get(m).url,owner:'fence'}),'acked')
 f.fences=async i=>{for(const m of (await f.call('resumeGroup')).missing)await f.fence(i,m)}
 f.prepare=async source=>{const {intent}=await f.call('prepareGroup',source);await f.fences(intent);return intent}
 f.activate=async i=>{await f.fences(i);await f.admit(i,i.epoch===1?'activated':'published')}
 f.makeRequest=async()=>{const session=randomUUID(),r=await f.call('read',session);return {session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)}}
 f.commitAuthority={prepareGroupCommit:(...args)=>f.call('prepareGroupCommit',...args),finishGroupCommit:(...args)=>f.call('finishGroupCommit',...args)}
 f.anchor.reserveCommit=(...args)=>f.w.call('reserveCommit',...args)
 f.commit=async(q,expected='committed',anchor=f.anchor)=>{const r=opt?await admitGroupCommit(f.commitAuthority,anchor,pin,q):await f.call('commit',q);is(r,expected);if(opt&&['committed','idempotent'].includes(r.status)){const proof=await f.call('inspectGroupCommitAdmission',r.commitId);need(proof?.commitId===r.commitId&&proof.epoch===r.epoch,'missing durable admission receipt')}f.events.push({kind:'commit',status:r.status,...(r.reason?{reason:r.reason}:{epoch:r.epoch})});return r}
 f.reserveC=async q=>{const prior=await f.head(),p=await f.call('prepareGroupCommit',q,prior);is(p,'prepared');const r=await f.anchor.reserveCommit(prior,p.request);need(['reserved','idempotent'].includes(r.status),'unexpected reservation');return {prior,request:p.request,receipt:r.receipt}}
 f.deliver=async()=>{for(const m of members)is(await f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery'}),'delivered')}
 f.noCommit=async()=>{const p=await f.call('resumeGroupCommit');if(p)need(await f.call('inspectGroupCommitAdmission',p.commitId)===null,'premature admission journal');need(!await f.call('current')&&(await f.status()).outbox.length===0,'premature commit/outbox');for(const m of members)need((await remoteHttp(sinks.get(m).url,'audit')).effects===0,'premature effect');f.preCommitChecks++}
 f.noAdvance=async()=>{let refused=false;try{await f.call('prepareGroup',net)}catch{refused=true}need(refused,'pending commit allowed epoch advance')}
 f.read=async expected=>{const r=await readWitnessedGroup(f.source,f.anchor,pin,{member:A,url:sinks.get(A).url});is(r,expected);if(expected==='blocked')need(!Object.hasOwn(r,'result'),'blocked result leaked');f.events.push({kind:'read',status:r.status,...(r.binding?{epoch:r.binding.epoch}:{reason:r.reason})});return r}
 const files=()=>[path,...paths.values()]
 f.backup=label=>{for(const p of files()){const db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}}
 f.restore=async label=>{await f.a.close();await f.d.close();for(const w of sinks.values())await w.close();for(const p of files()){for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p)}f.a=await authority();f.d=await dispatcher();for(const [m,p] of paths)sinks.set(m,await start('group-receiver',p,keys[m]));f.restores++}
 f.trigger=(which,enable)=>{const db=new DatabaseSync(which==='witness'?wp:path);try{db.exec(enable?(which==='witness'?"CREATE TRIGGER v30_abort BEFORE UPDATE ON witness BEGIN SELECT RAISE(ABORT,'injected'); END":"CREATE TRIGGER v30_abort BEFORE UPDATE OF current_commit ON authority BEGIN SELECT RAISE(ABORT,'injected'); END"):'DROP TRIGGER v30_abort')}finally{db.close()}}
 f.removeWitness=async()=>{await f.w.close();for(const suffix of ['','-wal','-shm'])rmSync(wp+suffix,{force:true})}
 try{
   initializeAuthority(path,gross,{group:{namespace:pin.namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed',admission:{id:pin.id,publicKey:pair.publicKey},...(opt?{commitAdmission:true}:{})}})
   initializeGroupWitness(wp,pin,{admissionPublicKey:pair.publicKey,commitAdmission:opt});f.a=await authority();f.d=await dispatcher();f.w=await witness()
   for(const m of members){const p=join(dir,m.replace(':','-')+'.sqlite');paths.set(m,p);initializeGroupReceiver(p,{namespace:pin.namespace,member:m,key:keys[m],managed:true});sinks.set(m,await start('group-receiver',p,keys[m]))}
   need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values()].map(x=>x.pid)]).size===5,'independent processes required')
   f.initial=(await f.call('bootstrapGroup')).intent;return f
 }catch(e){await f.cleanup();throw e}
}

async function runCase(id){
 const f=await fixture()
 try{
   await f.activate(f.initial)
   const q=await f.makeRequest()
   switch(id){
   case 'direct-bypass':is(await f.call('commit',q),'rejected');await f.noCommit();await f.commit(q);break
   case 'valid-commit':{const r=await f.commit(q);need((await f.head()).commit.commitId===r.commitId,'commit not anchored');await f.deliver();await f.read('verified');is(await f.commit(q,'idempotent'),'idempotent');break}
   case 'invalid-result':await f.commit({...q,result:{...q.result,changePct:999}},'blocked');await f.noCommit();need(await f.call('resumeGroupCommit')===null,'invalid intent persisted');await f.commit(q);break
   case 'wrong-read':await f.commit({...q,receipt:{...q.receipt,id:'wrong'}},'blocked');await f.noCommit();await f.commit(q);break
   case 'pending-epoch':{const p=(await f.call('prepareGroup',net)).intent;await f.commit(q,'blocked');await f.activate(p);await f.commit(await f.makeRequest());break}
   case 'different-intent':{const p=await f.call('prepareGroupCommit',q,await f.head());is(p,'prepared');await f.commit(await f.makeRequest(),'blocked');await f.noAdvance();await f.noCommit();await f.commit(q);break}
   case 'competing-commit-intents':{
     const second=await f.makeRequest(),other=await f.otherAuthority(),prior=await f.head()
     const rs=await Promise.all([f.call('prepareGroupCommit',q,prior),other.call('prepareGroupCommit',second,prior)])
     need(rs.map(r=>r.status).sort().join(',')==='prepared,rejected','multiple durable source intents')
     const winner=await f.call('resumeGroupCommit');need(winner.commitId===rs.find(r=>r.status==='prepared').request.checkpoint.commit.commitId,'wrong winner')
     await other.close();await f.noCommit();await f.commit(winner.request);break
   }
   case 'concurrent-reservation':{const prior=await f.head(),p=await f.call('prepareGroupCommit',q,prior);is(p,'prepared');const rs=await Promise.all([f.anchor.reserveCommit(prior,p.request),f.anchor.reserveCommit(prior,p.request)]);need(rs.map(x=>x.status).sort().join(',')==='conflict,reserved','CAS mismatch');is(await f.call('finishGroupCommit',rs.find(x=>x.receipt).receipt),'committed');break}
   case 'record-bypass':{const prior=await f.head(),p=await f.call('prepareGroupCommit',q,prior);is(p,'prepared');is(await f.anchor.record(prior,p.request.checkpoint),'rejected');need(digest(await f.head())===digest(prior),'observation advanced commit');await f.commit(q);break}
   case 'missing-witness':await f.removeWitness();await f.commit(q,'blocked');await f.noCommit();break
   case 'witness-crash-before':case 'witness-crash-after':{
     const when=id.endsWith('after')?'after':'before',anchor={...f.anchor,reserveCommit:(...args)=>f.w.call('commitReserveHold',when,...args)}
     const run=f.commit(q,'blocked',anchor);await wait(()=>f.w.held.includes('witness-'+when+'-commit'));await f.kill(f.w);await run;await f.noCommit();await f.noAdvance();await f.restartWitness();need(Boolean((await f.head()).commit)===(when==='after'),'wrong durability point');const pending=await f.call('resumeGroupCommit');const r=await f.commit(pending.request);need(r.commitId===pending.commitId,'changed reserved ID');break
   }
   case 'source-crash-before':case 'source-crash-after':{
     const when=id.endsWith('after')?'after':'before',r=await f.reserveC(q),run=f.call('finishCommitHold',when,r.receipt).then(()=>false,()=>true);await wait(()=>f.a.held.includes('source-'+when+'-commit'));await f.restartSource();need(await run,'response survived death')
     if(when==='before'){await f.noCommit();await f.noAdvance();const p=await f.call('resumeGroupCommit');need((await f.commit(p.request)).commitId===p.commitId,'resume mismatch')}else{const p=await f.commit(q,'idempotent');need(p.commitId===r.request.checkpoint.commit.commitId,'lost committed ID');await f.deliver();await f.read('verified')}break
   }
   case 'stale-receipt':{const r=await f.reserveC(q);await f.restartSource();is(await f.call('finishGroupCommit',r.receipt),'rejected');await f.noCommit();await f.commit(q);break}
   case 'forged-signature':{const r=await f.reserveC(q);is(await f.call('finishGroupCommit',{...r.receipt,signature:'00'.repeat(64)}),'rejected');await f.noCommit();await f.commit(q);break}
   case 'witness-abort':f.trigger('witness',true);await f.commit(q,'blocked');await f.noCommit();need((await f.head()).commit===null,'partial witness transaction');f.trigger('witness',false);await f.commit(q);break
   case 'source-abort':f.trigger('source',true);await f.commit(q,'blocked');await f.noCommit();await f.noAdvance();need((await f.head()).commit!==null,'missing reserved commit');f.trigger('source',false);await f.commit(q);break
   case 'exact-intent-restore':{const prior=await f.head(),p=await f.call('prepareGroupCommit',q,prior);is(p,'prepared');f.backup('pending');const r=await f.reserveC(q);await f.restore('pending');is(await f.call('finishGroupCommit',r.receipt),'rejected');const restored=await f.call('resumeGroupCommit');need(restored.commitId===p.request.checkpoint.commit.commitId,'pending ID changed');need((await f.commit(restored.request)).commitId===restored.commitId,'restore changed commit');break}
   case 'before-intent-restore':f.backup('old');await f.reserveC(q);await f.restore('old');await f.commit(q,'blocked');await f.commit(await f.makeRequest(),'blocked');await f.noCommit();break
   case 'matched-unwitnessed-commit':{
     f.backup('old');await f.commit(q);await f.deliver();await f.restore('old');await f.commit(await f.makeRequest(),'blocked');await f.noCommit()
     const weak=await fixture(false);try{await weak.activate(weak.initial);const wq=await weak.makeRequest();weak.backup('old');const a=await weak.commit(wq);await weak.deliver();await weak.restore('old');const b=await weak.commit(await weak.makeRequest());need(a.commitId!==b.commitId,'control no fork');await weak.deliver();await weak.read('verified');f.weakAccepted++;f.restores+=weak.restores}finally{await weak.cleanup()}
     break
   }
   case 'successor-epoch':await f.commit(q);await f.deliver();const p=await f.prepare(net);await f.activate(p);const next=await f.commit(await f.makeRequest());need(next.epoch===2,'legitimate successor blocked');await f.deliver();await f.read('verified');break
   }
   return {id,events:f.events,crashes:f.crashes,restores:f.restores,weakAccepted:f.weakAccepted,preCommitChecks:f.preCommitChecks}
 }finally{await f.cleanup()}
}
export async function runGroupCommitProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const events=rows.flatMap(r=>r.events),count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-commit-admission-result@1',planHash:digest(freezeCommitPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),v30ForkAccepted:count('weakAccepted'),committed:events.filter(e=>e.kind==='commit'&&e.status==='committed').length,blockedCommits:events.filter(e=>e.kind==='commit'&&e.status==='blocked').length,idempotentCommits:events.filter(e=>e.kind==='commit'&&e.status==='idempotent').length,preCommitChecks:count('preCommitChecks'),prematureEffects:0}}
}
