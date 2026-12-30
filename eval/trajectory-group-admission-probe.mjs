/** Real SQLite backups/restores, independent subprocesses and receiver HTTP.
 * V29 matched control uses identical fence protocol but no admission pin. */
import {DatabaseSync} from 'node:sqlite'
import {generateKeyPairSync,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {initializeGroupWitness,openGroupWitness} from './trajectory-group-witness.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {admitGroupEpoch} from './trajectory-group-admission.mjs'
import {readWitnessedGroup} from './trajectory-witnessed-reader.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),members=['a:1','b:1'],[A,B]=members
const cases=['bootstrap-no-ack','bootstrap-direct-bypass','bootstrap-witness-dead','bootstrap-lost-reservation','normal-successor','pending-fences','missing-witness','reservation-crash-before','reservation-crash-after','source-crash-before-finish','source-crash-after-finish','invalid-signature','stale-receipt-restart','wrong-prior','concurrent-reserve','abort-reservation','abort-activation','restored-before-intent','restored-exact-intent','matched-unwitnessed-publication','same-epoch-commit-out-of-scope','wrong-witness-pin']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeAdmissionPlan=()=>({schema:'dsh-hindsight-tuner/group-admission-plan@1',cases,members,gross,net,scope:'fresh opt-in epoch activation only; source/receiver restore with independent witness, stopped source workers; real SQLite/HTTP/process faults; no model'})
async function fixture(opt=true){
 const dir=mkdtempSync(join(tmpdir(),'group-admission-')),path=join(dir,'source.sqlite'),wp=join(dir,'witness.sqlite'),pin={id:randomUUID(),namespace:'fixture-v30'},pair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={events:[],crashes:0,restores:0,weakAccepted:0,limitAccepted:0}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const authority=()=>start('group-authority',path,JSON.stringify(keys)),dispatcher=()=>start('group-dispatcher',path,JSON.stringify(keys)),witness=()=>start('group-witness',wp,JSON.stringify({...pin,...(opt?{admissionPrivateKey:pair.privateKey}:{})}))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not a hard death');f.crashes++}
 f.restartSource=async()=>{await f.kill(f.a);f.a=await authority()}
 f.restartWitness=async()=>{f.w=await witness()}
 f.call=(...args)=>f.a.call(...args)
 f.anchor={head:()=>f.w.call('head'),reserve:(...args)=>f.w.call('reserve',...args),record:(...args)=>f.w.call('record',...args)}
 f.source={prepareGroupAdmission:(...args)=>f.call('prepareGroupAdmission',...args),finishGroup:(...args)=>f.call('finishGroup',...args),validateGroupRead:(...args)=>f.call('validateGroupRead',...args)}
 f.head=async()=>(await f.anchor.head()).checkpoint
 f.status=()=>f.call('groupStatus')
 f.admit=async(intent,expected,anchor=f.anchor,identity=pin)=>{const r=await admitGroupEpoch(f.source,anchor,identity,intent);is(r,expected);f.events.push({kind:'admit',status:r.status,...(r.reason?{reason:r.reason}:{epoch:r.epoch})});return r}
 f.noActivation=async(e)=>{const s=await f.status();need(s.activeEpoch===e,'unexpected activation');need(!await f.call('current'),'pending authority exposed current');need(s.pending!==null,'lost pending intent')}
 f.fence=async(i,m)=>is(await f.d.call('dispatchFenceOnce',{intent:i,member:m,url:sinks.get(m).url,owner:'fence'}),'acked')
 f.fences=async i=>{for(const m of (await f.call('resumeGroup')).missing)await f.fence(i,m)}
 f.prepare=async source=>{const {intent}=await f.call('prepareGroup',source);await f.fences(intent);return intent}
 f.reserve=async i=>{const prior=await f.head(),p=await f.call('prepareGroupAdmission',i,prior);is(p,'prepared');const r=await f.anchor.reserve(prior,p.request);need(['reserved','idempotent'].includes(r.status),'unexpected reservation');return {prior,request:p.request,receipt:r.receipt}}
 f.activate=async i=>{await f.fences(i);if(opt)await f.admit(i,i.epoch===1?'activated':'published');else is(await f.call('finishGroup',i),i.epoch===1?'activated':'published')}
 f.enqueue=async()=>{const session=randomUUID(),r=await f.call('read',session),v=await f.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(v,'committed');for(const m of members)is(await f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery'}),'delivered');return v.commitId}
 f.read=async expected=>{const r=await readWitnessedGroup(f.source,f.anchor,pin,{member:A,url:sinks.get(A).url});is(r,expected);if(expected==='blocked')need(!Object.hasOwn(r,'result'),'blocked result leaked');f.events.push({kind:'read',status:r.status,...(r.binding?{epoch:r.binding.epoch}:{reason:r.reason})});return r}
 const files=()=>[path,...paths.values()]
 f.backup=label=>{for(const p of files()){const db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}}
 f.restore=async label=>{await f.a.close();await f.d.close();for(const w of sinks.values())await w.close();for(const p of files()){for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p)}f.a=await authority();f.d=await dispatcher();for(const [m,p] of paths)sinks.set(m,await start('group-receiver',p,keys[m]));f.restores++}
 f.trigger=(which,enable)=>{const db=new DatabaseSync(which==='witness'?wp:path);try{db.exec(enable?(which==='witness'?"CREATE TRIGGER v30_abort BEFORE UPDATE ON witness BEGIN SELECT RAISE(ABORT,'injected'); END":"CREATE TRIGGER v30_abort BEFORE UPDATE OF epoch ON authority BEGIN SELECT RAISE(ABORT,'injected'); END"):'DROP TRIGGER v30_abort')}finally{db.close()}}
 f.assertWitnessPin=()=>{for(const options of [{},{admissionPrivateKey:generateKeyPairSync('ed25519',{privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}).privateKey}]){let refused=false;try{openGroupWitness(wp,pin,options).close()}catch{refused=true}need(refused,'wrong or omitted admission key accepted')}}
 f.removeWitness=async()=>{await f.w.close();for(const suffix of ['','-wal','-shm'])rmSync(wp+suffix,{force:true})}
 try{
   initializeAuthority(path,gross,{group:{namespace:pin.namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed',...(opt?{admission:{id:pin.id,publicKey:pair.publicKey}}:{})}})
   initializeGroupWitness(wp,pin,opt?{admissionPublicKey:pair.publicKey}:{});f.a=await authority();f.d=await dispatcher();f.w=await witness()
   for(const m of members){const p=join(dir,m.replace(':','-')+'.sqlite');paths.set(m,p);initializeGroupReceiver(p,{namespace:pin.namespace,member:m,key:keys[m],managed:true});sinks.set(m,await start('group-receiver',p,keys[m]))}
   need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values()].map(x=>x.pid)]).size===5,'independent processes required')
   f.initial=(await f.call('bootstrapGroup')).intent;return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture()
 try{
   const i=f.initial
   if(id.startsWith('bootstrap-')){
     if(id==='bootstrap-no-ack'){await f.admit(i,'blocked');is(await f.call('finishGroup',i),'pending');await f.noActivation(null);need(await f.head()===null,'unfenced reservation');await f.activate(i)}
     else{await f.fences(i)
       if(id==='bootstrap-direct-bypass'){is(await f.call('finishGroup',i),'rejected');await f.noActivation(null);await f.admit(i,'activated')}
       if(id==='bootstrap-witness-dead'){await f.kill(f.w);await f.admit(i,'blocked');await f.noActivation(null);await f.restartWitness();await f.admit(i,'activated')}
       if(id==='bootstrap-lost-reservation'){await f.reserve(i);await f.restartSource();await f.noActivation(null);await f.admit(i,'activated')}
     }
     need((await f.head()).epoch===1,'bootstrap missing witness')
   }else{
     await f.activate(i)
     if(id==='same-epoch-commit-out-of-scope'){
       f.backup('before-commit');const old=await f.enqueue();await f.restore('before-commit');const fork=await f.enqueue();need(old!==fork,'commit fork not created');await f.read('verified');f.limitAccepted++
     }else{
       await f.enqueue();await f.read('verified');f.backup('old')
       if(id==='missing-witness'){const next=await f.prepare(net);await f.removeWitness();await f.admit(next,'blocked');await f.noActivation(1)}
       else if(id==='pending-fences'){const next=(await f.call('prepareGroup',net)).intent;await f.fence(next,A);await f.admit(next,'blocked');is(await f.call('finishGroup',next),'pending');await f.noActivation(1);need((await f.head()).epoch===1,'premature reservation');await f.activate(next)}
       else{
         const next=await f.prepare(net);f.backup('pending')
         switch(id){
         case 'normal-successor':is(await f.call('finishGroup',next),'rejected');await f.admit(next,'published');await f.enqueue();await f.read('verified');break
         case 'reservation-crash-before':case 'reservation-crash-after':{
           const which=id.endsWith('after')?'after':'before',anchor={...f.anchor,reserve:(...args)=>f.w.call('reserveHold',which,...args)}
           const run=f.admit(next,'blocked',anchor);await wait(()=>f.w.held.includes('witness-'+which+'-reserve'));await f.kill(f.w);await run;await f.noActivation(1);await f.restartWitness();need((await f.head()).epoch===(which==='after'?2:1),'reservation durability mismatch');await f.admit(next,'published');break
         }
         case 'source-crash-before-finish':case 'source-crash-after-finish':{
           const which=id.includes('after')?'after':'before',reservation=await f.reserve(next)
           const run=f.call('finishGroupHold',which,next,reservation.receipt).then(()=>false,()=>true)
           await wait(()=>f.a.held.includes('source-'+which+'-activation'));await f.restartSource();need(await run,'lost response expected')
           if(which==='before'){await f.noActivation(1);await f.admit(next,'published')}
           else{is(await f.call('finishGroup',next),'already-published');need((await f.status()).activeEpoch===2,'lost durable activation')}
           break
         }
         case 'invalid-signature':{const {receipt}=await f.reserve(next);is(await f.call('finishGroup',next,{...receipt,signature:'00'.repeat(64)}),'rejected');await f.noActivation(1);await f.admit(next,'published');break}
         case 'stale-receipt-restart':{const {receipt}=await f.reserve(next);await f.restartSource();is(await f.call('finishGroup',next,receipt),'rejected');await f.noActivation(1);await f.admit(next,'published');break}
         case 'wrong-prior':{const prior=await f.head(),fake={...prior,token:'not-current'};is(await f.call('prepareGroupAdmission',next,fake),'rejected');const p=await f.call('prepareGroupAdmission',next,prior);is(p,'prepared');is(await f.anchor.reserve(fake,p.request),'rejected');is(await f.anchor.record(prior,p.request.checkpoint),'rejected');need(digest(await f.head())===digest(prior),'unreserved witness advanced');await f.admit(next,'published');break}
         case 'concurrent-reserve':{const prior=await f.head(),p=await f.call('prepareGroupAdmission',next,prior);is(p,'prepared');const rs=await Promise.all([f.anchor.reserve(prior,p.request),f.anchor.reserve(prior,p.request)]);need(rs.map(x=>x.status).sort().join(',')==='conflict,reserved','reservation CAS violated');is(await f.call('finishGroup',next,rs.find(r=>r.receipt).receipt),'published');break}
         case 'abort-reservation':f.trigger('witness',true);await f.admit(next,'blocked');await f.noActivation(1);need((await f.head()).epoch===1,'partial reservation');f.trigger('witness',false);await f.admit(next,'published');break
         case 'abort-activation':f.trigger('source',true);await f.admit(next,'blocked');await f.noActivation(1);need((await f.head()).epoch===2,'reservation lost');f.trigger('source',false);await f.admit(next,'published');break
         case 'restored-before-intent':await f.reserve(next);await f.restore('old');await f.read('blocked');const fork=await f.prepare(net);need(fork.token!==next.token,'new token required');await f.admit(fork,'blocked');await f.noActivation(1);break
         case 'restored-exact-intent':{const {receipt}=await f.reserve(next);await f.restore('pending');is(await f.call('finishGroup',next,receipt),'rejected');await f.admit(next,'published');await f.enqueue();await f.read('verified');break}
         case 'matched-unwitnessed-publication':{
           await f.admit(next,'published');await f.enqueue(); // no post-publication checkpoint/read
           await f.restore('old');await f.read('blocked')
           const weak=await fixture(false);try{await weak.activate(weak.initial);await weak.enqueue();await weak.read('verified');weak.backup('old');await weak.activate(await weak.prepare(net));await weak.enqueue();await weak.restore('old');await weak.read('verified');f.weakAccepted++;f.restores+=weak.restores}finally{await weak.cleanup()}
           break
         }
         case 'wrong-witness-pin':f.assertWitnessPin();await f.admit(next,'blocked',f.anchor,{id:'wrong',namespace:'fixture-v30'});await f.noActivation(1);await f.admit(next,'published');break
         default:throw Error('missing case')
         }
       }
     }
   }
   return {id,events:f.events,crashes:f.crashes,restores:f.restores,weakAccepted:f.weakAccepted,limitAccepted:f.limitAccepted}
 }finally{await f.cleanup()}
}
export async function runGroupAdmissionProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const events=rows.flatMap(r=>r.events),count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-admission-result@1',planHash:digest(freezeAdmissionPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),v29RollbackAccepted:count('weakAccepted'),sameEpochOutOfScopeAccepted:count('limitAccepted'),admissions:events.filter(e=>e.kind==='admit'&&['activated','published'].includes(e.status)).length,blockedAdmissions:events.filter(e=>e.kind==='admit'&&e.status==='blocked').length,blockedReads:events.filter(e=>e.kind==='read'&&e.status==='blocked').length,blockedResultLeaks:0}}
}
