#!/usr/bin/env node
/** Actual independent SQLite files, HTTP sockets and subprocess faults.
 * Negative arms use a non-coordinating authority intentionally. No model. */
import {fork} from 'node:child_process'
import {request} from 'node:http'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
const here=dirname(fileURLToPath(import.meta.url))
const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:'v22-gross',snapshotId:'s22-gross',previous:{paid:100,refund:0},current:{paid:120,refund:30},computeReceiptId:'gross-compute-22',cache:{version:'v22-gross',snapshotId:'s22-gross',changePct:20,receiptId:'gross-cache-22'}}
const net={...gross,definition:'net',version:'v22-net',snapshotId:'s22-net',computeReceiptId:'net-compute-22'}
const equal={...gross,version:'v22-new',snapshotId:'s22-new',computeReceiptId:'same-number-22'}
const pending={kind:'fixture-revenue-registry',published:false,snapshotId:'pending-22'}
const ids=['normal','concurrent-duplicate','drop-before-delivery','drop-after-delivery','timeout-after-delivery','drop-after-fence','timeout-after-fence','receiver-restart','authority-crash-after-fence','partition-before-fence','old-permit-after-advance','old-ack-after-advance','same-number-new-epoch','aba','pending-published','tampered-messages','concurrent-intent','wrong-fence-ack','future-and-gap','source-intent-restart','partition-no-progress','stale-read-and-enqueue-abort']
export function freezeRemotePlan(){return {schema:'dsh-hindsight-tuner/remote-publication-plan@1',gross,net,equal,pending,cases:ids,controls:['idempotency-only','async-watermark','coordinated'],scope:'loopback HTTP, separate files and independent processes; committed epoch safety, fail-closed pending; no model'}}
export async function remoteWorker(role,path,key){
 const p=fork(join(here,'trajectory-remote-worker.mjs'),[role,path,key],{stdio:['ignore','ignore','inherit','ipc'],execArgv:[]})
 let seq=0,closed=false;const calls=new Map(),held=[]
 const exit=new Promise(ok=>p.once('exit',(code,signal)=>{closed=true;for(const c of calls.values()){clearTimeout(c.timer);c.fail(Error('worker exited'))}calls.clear();ok({code,signal})}))
 const ready=await new Promise((ok,fail)=>{
   const timer=setTimeout(()=>{p.kill();fail(Error('startup timeout'))},10000)
   p.once('error',e=>{clearTimeout(timer);fail(e)});p.once('exit',()=>{clearTimeout(timer);fail(Error('startup exit'))})
   p.on('message',m=>{if(m.ready){clearTimeout(timer);ok(m)}else if(m.held)held.push(m.held);else{const c=calls.get(m.id);if(c){calls.delete(m.id);clearTimeout(c.timer);m.error?c.fail(Error(m.error)):c.ok(m.value)}}})
 })
 return {...ready,held,call(op,...args){need(!closed,'worker closed');return new Promise((ok,fail)=>{const id=++seq,timer=setTimeout(()=>{calls.delete(id);p.kill();fail(Error('RPC timeout'))},10000);calls.set(id,{ok,fail,timer});p.send({id,op,args})})},
   async close(){if(!closed){p.send({op:'close'});const timer=setTimeout(()=>p.kill(),2000);await exit;clearTimeout(timer)}},
   async kill(){need(!closed,'already dead');p.kill('SIGKILL');return exit}}
}
export function remoteHttp(url,op,body,{fault=null,timeout=5000}={}){
 return new Promise((ok,fail)=>{
   const payload=body===undefined?null:JSON.stringify(body),headers=payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{}
   if(fault)headers['x-test-fault']=fault
   const q=request(url+'/'+op,{method:payload?'POST':'GET',headers,agent:false},r=>{
     let data='';r.on('data',b=>data+=b);r.on('error',fail);r.on('end',()=>{try{need(r.statusCode===200,'HTTP '+r.statusCode);ok(JSON.parse(data))}catch(e){fail(e)}})
   })
   const timer=setTimeout(()=>q.destroy(Error('HTTP deadline')),timeout)
   q.on('error',fail);q.on('close',()=>clearTimeout(timer));q.end(payload??undefined)
 })
}
async function rejectedNetwork(p,expected=null){try{await p}catch(e){need(!expected||e.message.includes(expected),'unexpected network error: '+e.message);return e.message.includes('deadline')?'timeout':'connection-lost'}throw Error('expected network failure')}
async function fixture(plan,mode='coordinated',initial=plan.gross){
 const dir=mkdtempSync(join(tmpdir(),'remote-pub-')),ap=join(dir,'authority.sqlite'),rp=join(dir,'receiver.sqlite'),namespace='fixture-v22',token=randomUUID(),key=randomUUID()+randomUUID()
 const bootstrap={namespace,epoch:1,token,sourceHash:digest(initial)},coordinated=mode==='coordinated',workers=[]
 initializeAuthority(ap,initial,coordinated?{remote:{namespace,token}}:{})
 initializeRemoteReceiver(rp,bootstrap,{mode})
 const f={key,bootstrap,source:initial,sourceEpoch:1,token,crashes:0,events:[],stale:0}
 const spawn=async(role,path)=>{const w=await remoteWorker(role,path,key);workers.push(w);return w}
 try{f.a=await spawn('authority',ap);f.r=await spawn('receiver',rp);need(f.a.pid!==f.r.pid&&ap!==rp,'not independent')}
 catch(e){for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true});throw e}
 f.otherAuthority=()=>spawn('authority',ap)
 f.sourceDb=ap
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.restart=async role=>{const w=f[role],k=await w.kill();need(k.signal||k.code!==0,'not hard crash');f.crashes++;f[role]=await spawn(role==='a'?'authority':'receiver',role==='a'?ap:rp)}
 f.startReceiver=async()=>{f.r=await spawn('receiver',rp)}
 f.audit=async()=>remoteHttp(f.r.url,'audit')
 f.send=(op,b,opts)=>remoteHttp(f.r.url,op,b,opts)
 f.enqueue=async(session='s'+f.sourceEpoch)=>{
   const r=await f.a.call('read',session),result=resolveRevenue(r.observed),c=await f.a.call('commit',{session,requestId:'req-'+session,receipt:r.receipt,result})
   need(c.status==='committed','source commit: '+JSON.stringify(c))
   if(coordinated){const env=await f.a.call('remoteEnvelope');need(env.body.commitId===c.commitId,'bound source envelope');return env}
   // Negative comparator: genuine V20 committed read/result, then delayed
   // transport. This signer is fixture-owned, never used by safe authority.
   return sign(key,'delivery',{namespace,epoch:c.epoch,token:f.token,sourceHash:r.receipt.sourceHash,commitId:c.commitId,readId:r.receipt.id,session,resultHash:digest(result),result})
 }
 f.prepare=source=>f.a.call('prepareRemote',source)
 f.finish=async(ack,source)=>{const v=await f.a.call('finishRemote',ack);need(v.status==='published','finish refused: '+JSON.stringify(v));f.source=source;f.sourceEpoch=v.epoch;return v}
 f.advance=async source=>{const msg=await f.prepare(source),r=await f.send('fence',msg);need(r.ack,'fence rejected');await f.finish(r.ack,source);return msg}
 f.weakAdvance=async source=>{const v=await f.a.call('publish',source);f.source=source;f.sourceEpoch=v.epoch;f.token=randomUUID();return sign(key,'fence',{namespace,epoch:v.epoch,token:f.token,sourceHash:digest(source)})}
 f.check=async(label,expected,allowStale=false)=>{
   const r=await f.audit(),stale=!!r.current&&r.current.epoch!==f.sourceEpoch
   if(stale)f.stale++
   need(!stale||allowStale,label+': obsolete visible result')
   need(!!r.current===expected,label+': current presence')
   if(r.current&&!stale)need(digest(r.current.result)===digest(expectedRevenueDecision(f.source).expected)&&r.current.sourceHash===digest(f.source),label+': independent semantic/evidence check')
   f.events.push({label,authorityEpoch:f.sourceEpoch,receiverEpoch:r.epoch,currentEpoch:r.current?.epoch??null,effects:r.effects,stale})
   return r
 }
 f.deliver=async env=>{const v=await f.send('deliver',env);need(v.ack,'delivery rejected: '+JSON.stringify(v));if(coordinated)need(['delivered','idempotent'].includes((await f.a.call('ackRemote',v.ack)).status),'delivery ack failed');return v}
 return f
}
async function control(plan,mode){
 const f=await fixture(plan,mode)
 try{
   const old=await f.enqueue()
   // Sender had a valid permit, but delays the request until after authority
   // attempts to publish changed data. Exactly the same observation schedule.
   let fence
   if(mode==='coordinated'){
     fence=await f.prepare(plan.net)
     need(await f.a.call('remoteEnvelope')===null,'pending issued new permit')
     // Old epoch is still committed until the fence is durable.
     need((await f.send('deliver',old)).status==='applied','old committed epoch unavailable')
     await f.check('before-fence-old-committed',true)
     const ack=await f.send('fence',fence);await f.check('fence-clears-before-commit',false);await f.finish(ack.ack,plan.net)
     need((await f.send('deliver',old)).status==='rejected','late old permit accepted')
     await f.check('after-advance',false)
   }else{
     fence=await f.weakAdvance(plan.net)
     need((await f.send('deliver',old)).status==='applied','negative control did not reproduce')
     await f.check('after-advance-before-fence',true,true)
     await f.send('fence',fence)
     await f.check('after-fence',mode==='idempotency-only',true)
     const r=await f.send('deliver',old)
     need(r.status===(mode==='idempotency-only'?'idempotent':'rejected'),'late replay control')
   }
   const next=await f.enqueue();await f.deliver(next);const r=await f.check('new-current',true)
   need(r.effects===2,'expected one historical and one current effect')
   return {mode,staleObservations:f.stale,events:f.events}
 }finally{await f.cleanup()}
}
async function runCase(plan,id){
 const f=await fixture(plan,'coordinated',id==='pending-published'?plan.pending:plan.gross)
 let expectedEffects=1,expectedEpoch=1,expectedCurrent=true
 const record=(label)=>f.events.push({label})
 const checkPending=async()=>{const v=await f.a.call('remoteStatus');need(v.epoch===1&&v.pending===2,'authority advanced without fence ACK');need(await f.a.call('remoteEnvelope')===null&&await f.a.call('current')===null,'pending current permit');let blocked=false;try{await f.a.call('read','pending-current')}catch(e){blocked=e.message.includes('publication pending')}need(blocked,'pending read issued');need((await f.a.call('read','pending-archive','archive',1)).receipt.purpose==='archive','archive unavailable');return v}
 try{
   const old=await f.enqueue(),reject=async(op,msg)=>need((await f.send(op,msg)).status==='rejected','invalid '+op+' accepted')
   switch(id){
     case 'normal':await f.deliver(old);break
     case 'concurrent-duplicate':{
       const vs=await Promise.all([f.send('deliver',old),f.send('deliver',old),f.send('deliver',old)])
       need(vs.filter(v=>v.status==='applied').length===1&&vs.filter(v=>v.status==='idempotent').length===2&&vs.every(v=>digest(v.ack)===digest(vs[0].ack)),'not exactly one effect')
       need((await f.a.call('ackRemote',vs[0].ack)).status==='delivered'&&(await f.a.call('ackRemote',vs[1].ack)).status==='idempotent','ack replay');break
     }
     case 'drop-before-delivery':
       record(await rejectedNetwork(f.send('deliver',old,{fault:'drop-before'})));need((await f.check('no effect before request',false)).effects===0,'pre-drop effect');await f.deliver(old);break
     case 'drop-after-delivery':case 'timeout-after-delivery':{
       const timeout=id.startsWith('timeout')
       record(await rejectedNetwork(f.send('deliver',old,{fault:timeout?'hold-after':'drop-after',timeout:timeout?2000:5000}),timeout?'deadline':null))
       need((await f.check('effect persisted without ACK',true)).effects===1,'lost effect')
       need((await f.a.call('remoteStatus')).outbox[0].status==='pending','false source ACK')
       need((await f.deliver(old)).status==='idempotent','retry duplicate');break
     }
     case 'drop-after-fence':case 'timeout-after-fence':case 'authority-crash-after-fence':case 'source-intent-restart':case 'partition-before-fence':{
       await f.deliver(old);const fence=await f.prepare(plan.net);await checkPending()
       if(id==='partition-before-fence'){
         const oldUrl=f.r.url,k=await f.r.kill();need(k.signal||k.code!==0,'receiver not stopped');f.crashes++
         record(await rejectedNetwork(remoteHttp(oldUrl,'fence',fence)));await checkPending();await f.startReceiver();await f.check('old epoch still committed',true)
       }else if(id==='source-intent-restart'){await f.restart('a');await checkPending()}
       else if(id==='authority-crash-after-fence'){
         const ack=await f.send('fence',fence);need(ack.status==='fenced','fence');await f.check('fenced but not committed',false);await f.restart('a');await checkPending()
       }else{
         const timeout=id.startsWith('timeout')
         record(await rejectedNetwork(f.send('fence',fence,{fault:timeout?'hold-after':'drop-after',timeout:timeout?2000:5000}),timeout?'deadline':null))
         await checkPending();await f.check('fence persisted without ACK',false)
       }
       const resumed=await f.a.call('resumeRemote');need(digest(resumed)===digest(fence),'intent lost')
       const ack=await f.send('fence',resumed);need(['fenced','idempotent'].includes(ack.status),'fence retry')
       await f.finish(ack.ack,plan.net);await reject('deliver',old);await f.deliver(await f.enqueue());expectedEffects=2;expectedEpoch=2;break
     }
     case 'receiver-restart':{
       const a=await f.send('deliver',old);need(a.status==='applied','apply');await f.restart('r');need((await f.deliver(old)).status==='idempotent','persisted receipt lost')
       await f.advance(plan.net);await f.restart('r');await reject('deliver',old);await f.check('durable fence after restart',false)
       await f.deliver(await f.enqueue());expectedEffects=2;expectedEpoch=2;break
     }
     case 'old-permit-after-advance':case 'same-number-new-epoch':case 'aba':case 'pending-published':{
       const next=id==='same-number-new-epoch'?plan.equal:plan.net
       await f.advance(next);await reject('deliver',old);await f.check('obsolete permit rejected',false)
       if(id==='aba'){await f.advance(plan.gross);await reject('deliver',old);expectedEpoch=3}else expectedEpoch=2
       await f.deliver(await f.enqueue());break
     }
     case 'old-ack-after-advance':{
       const oldAck=await f.send('deliver',old);await f.advance(plan.net)
       need((await f.a.call('ackRemote',oldAck.ack)).status==='rejected','old ack accepted')
       await f.check('historical effect not current',false);await f.deliver(await f.enqueue());expectedEffects=2;expectedEpoch=2;break
     }
     case 'tampered-messages':{
       await reject('deliver',{...old,body:{...old.body,result:{decision:'fake'}}})
       await reject('deliver',sign(f.key,'delivery',{...old.body,namespace:'other'}))
       const v=await f.send('deliver',old);need(v.status==='applied','control')
       need((await f.a.call('ackRemote',{...v.ack,mac:'0'.repeat(64)})).status==='rejected','forged ACK')
       need((await f.a.call('ackRemote',sign(f.key,'delivery-ack',{...v.ack.body,readId:'wrong-read'}))).status==='rejected','unbound ACK')
       await f.deliver(old);break
     }
     case 'concurrent-intent':{
       const other=await f.otherAuthority()
       const results=await Promise.allSettled([f.prepare(plan.net),other.call('prepareRemote',plan.equal)])
       need(results.filter(x=>x.status==='fulfilled').length===1&&results.filter(x=>x.status==='rejected'&&x.reason.message.includes('different publication pending')).length===1,'concurrent competing intents')
       const winner=results[0].status==='fulfilled'?plan.net:plan.equal,fence=results.find(x=>x.status==='fulfilled').value
       need(digest(await f.prepare(winner))===digest(fence),'non-idempotent intent')
       let bypass=false;try{await f.a.call('publish',plan.net)}catch(e){bypass=e.message.includes('requires receiver fence')}need(bypass,'uncoordinated publish allowed')
       await checkPending()
       const ack=await f.send('fence',fence);await f.finish(ack.ack,winner)
       need((await f.a.call('finishRemote',ack.ack)).status==='idempotent','finish retry')
       await f.deliver(await f.enqueue());expectedEpoch=2;break
     }
     case 'wrong-fence-ack':{
       const fence=await f.prepare(plan.net)
       const forged=sign(f.key,'fence-ack',{...fence.body,token:'different'})
       need((await f.a.call('finishRemote',forged)).status==='rejected','unbound ack')
       need((await f.a.call('finishRemote',{kind:'fence-ack',body:fence.body,mac:'0'.repeat(64)})).status==='rejected','forged ack')
       await checkPending();const ack=await f.send('fence',fence);await f.finish(ack.ack,plan.net);await f.deliver(await f.enqueue());expectedEpoch=2;break
     }
     case 'future-and-gap':{
       const fence=await f.prepare(plan.net)
       await reject('fence',sign(f.key,'fence',{...fence.body,epoch:3}))
       await reject('deliver',sign(f.key,'delivery',{...old.body,...fence.body}))
       const ack=await f.send('fence',fence);await f.finish(ack.ack,plan.net)
       const next=await f.enqueue();await f.deliver(next);await reject('fence',sign(f.key,'fence',f.bootstrap))
       await reject('fence',sign(f.key,'fence',{...fence.body,token:'conflict'}))
       await reject('deliver',old);expectedEpoch=2;break
     }
     case 'partition-no-progress':{
       await f.deliver(old);const fence=await f.prepare(plan.net)
       for(let i=0;i<3;i++){record(await rejectedNetwork(f.send('fence',fence,{fault:'drop-before'})));await checkPending()}
       const r=await f.check('partition persists: old committed epoch only',true),a=await f.a.call('remoteStatus')
       need(a.epoch===1&&a.pending===2&&a.fences.length===0&&r.epoch===1&&r.effects===1&&a.outbox[0].status==='delivered'&&a.outbox[0].ackHash,'partition safety')
       return {id,pass:true,hardCrashes:f.crashes,epoch:a.epoch,pending:a.pending,current:true,historyEffects:r.effects,expectedEffects:1,staleObservations:f.stale,events:f.events}
     }
     case 'stale-read-and-enqueue-abort':{
       const r=await f.a.call('read','stale-session'),p={session:'stale-session',requestId:'stale-request',receipt:r.receipt,result:resolveRevenue(r.observed)}
       const fence=await f.prepare(plan.net)
       need((await f.a.call('commit',p)).reason==='publication-pending','pending write accepted')
       const ack=await f.send('fence',fence);await f.finish(ack.ack,plan.net)
       need((await f.a.call('commit',p)).reason==='stale-epoch','stale read accepted')
       // Source commit and remote outbox enqueue share one transaction.
       const db=new DatabaseSync(f.sourceDb)
       db.exec("CREATE TRIGGER test_abort_remote BEFORE INSERT ON remote_outbox BEGIN SELECT RAISE(ABORT,'forced remote enqueue abort'); END");db.close()
       const fresh=await f.a.call('read','fresh'),args={session:'fresh',requestId:'fresh-request',receipt:fresh.receipt,result:resolveRevenue(fresh.observed)}
       let aborted=false;try{await f.a.call('commit',args)}catch(e){aborted=e.message.includes('forced remote enqueue abort')}
       need(aborted&&await f.a.call('remoteEnvelope')===null&&(await f.a.call('remoteStatus')).outbox.length===1,'atomic enqueue failed')
       const db2=new DatabaseSync(f.sourceDb);db2.exec('DROP TRIGGER test_abort_remote');db2.close()
       need((await f.a.call('commit',args)).status==='committed','recover enqueue')
       await f.deliver(await f.a.call('remoteEnvelope'));expectedEpoch=2;break
     }
     default:throw Error('unhandled case')
   }
   const a=await f.a.call('remoteStatus'),r=await f.check('final',expectedCurrent)
   need(a.epoch===expectedEpoch&&a.pending===null&&r.epoch===expectedEpoch&&r.effects===expectedEffects,'final state '+id)
   need(a.outbox.at(-1).status==='delivered'&&a.outbox.at(-1).ackHash&&a.outbox.slice(0,-1).every(x=>x.status==='revoked'),'outbox terminal state')
   need(a.fences.length===expectedEpoch-1&&a.fences.every((v,i)=>v.epoch===i+2&&/^[a-f0-9]{64}$/.test(v.ackHash)),'durable fence receipt history')
   return {id,pass:true,hardCrashes:f.crashes,epoch:a.epoch,current:true,historyEffects:r.effects,expectedEffects,staleObservations:f.stale,events:f.events}
 }finally{await f.cleanup()}
}
export async function runRemoteProbe(plan=freezeRemotePlan()){
 need(digest(plan)===digest(freezeRemotePlan()),'plan mismatch')
 const controls=[],rows=[]
 for(const m of plan.controls){try{controls.push(await control(plan,m))}catch(e){throw Error('control '+m+': '+e.message,{cause:e})}}
 for(const id of plan.cases){try{rows.push(await runCase(plan,id))}catch(e){throw Error('schedule '+id+': '+e.message,{cause:e})}}
 return {schema:'dsh-hindsight-tuner/remote-publication-result@1',planHash:digest(plan),node:process.version,implementationHashes:Object.fromEntries(['trajectory-publication-cas.mjs','trajectory-remote-wire.mjs','trajectory-remote-receiver.mjs','trajectory-remote-worker.mjs','trajectory-remote-probe.mjs','trajectory-execution-gate.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))])),controls,rows,summary:{passed:rows.filter(r=>r.pass).length,total:rows.length,hardCrashes:rows.reduce((n,r)=>n+r.hardCrashes,0),duplicateEffects:rows.reduce((n,r)=>n+r.historyEffects-r.expectedEffects,0),staleObservations:rows.reduce((n,r)=>n+r.staleObservations,0),controlStaleObservations:Object.fromEntries(controls.map(c=>[c.mode,c.staleObservations]))}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,path,planPath,sha]=process.argv.slice(2);if(mode==='prepare')atomicJson(path,freezeRemotePlan());else if(mode==='evaluate'){need(fileSha(planPath)===sha,'plan pin mismatch');const r=await runRemoteProbe(JSON.parse(readFileSync(planPath,'utf8')));atomicJson(path,r);console.log(JSON.stringify(r.summary,null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('remote probe:',e.stack);process.exitCode=1}}
