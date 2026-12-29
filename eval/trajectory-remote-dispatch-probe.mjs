#!/usr/bin/env node
/** Real source SQLite lock contention, separate receiver DB/process, real HTTP.
 * Manual persisted authority clock makes the lease/backoff schedule repeatable. */
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {remoteWorker,freezeRemotePlan} from './trajectory-remote-probe.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {MAX_REMOTE_ATTEMPTS,retryDelay} from './trajectory-remote-dispatch-state.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
const here=dirname(fileURLToPath(import.meta.url)),LEASE_MS=1000
const cases=['normal','competing-dispatchers','crash-after-claim','crash-after-receipt','drop-before-delivery','drop-after-delivery','timeout-after-delivery','lease-survives-source-restart','expired-lease-ack','exhausted-seal-late-packet','last-ack-lost','seal-ack-lost','partition-before-reconcile','late-packet-before-seal','publish-before-send','publish-before-settle','pending-intent','tamper-and-bypass','competing-reconcilers','receiver-restart-seal','aba-old-lease','backoff-boundary','lookup-timeout','seal-race','lookup-absence-race','partition-remains-unknown','concurrent-claims','wall-clock-lease','automatic-wall-loop','crash-after-seal-receipt','queue-enqueue-rollback','claim-rollback']
export function freezeDispatchPlan(){const p=freezeRemotePlan();return {schema:'dsh-hindsight-tuner/remote-dispatch-plan@1',gross:p.gross,net:p.net,equal:p.equal,cases,maxDeliveries:MAX_REMOTE_ATTEMPTS,leaseMs:LEASE_MS,automaticLoopLeaseMs:4000,retryDelays:[1,2,3,4].map(retryDelay),scope:'actual HTTP + independent SQLite files and competing dispatcher processes; manual durable clock except real wall-clock lease and automatic retry loop, wall HTTP deadlines; no model'}}
const sleep=ms=>new Promise(ok=>setTimeout(ok,ms))
async function fixture(plan,clock='manual',leaseMs=LEASE_MS){
 const dir=mkdtempSync(join(tmpdir(),'dispatch-v23-')),ap=join(dir,'authority.sqlite'),rp=join(dir,'receiver.sqlite'),key=randomUUID()+randomUUID(),namespace='managed-fixture',token=randomUUID(),workers=[]
 initializeAuthority(ap,plan.gross,{remote:{namespace,token,dispatch:{clock,leaseMs}}})
 initializeRemoteReceiver(rp,{namespace,token,epoch:1,sourceHash:digest(plan.gross)},{managed:true})
 const f={key,sourceDb:ap,source:plan.gross,epoch:1,crashes:0,events:[]}
 const spawn=async(role,path)=>{const w=await remoteWorker(role,path,key);workers.push(w);return w}
 try{f.a=await spawn('authority',ap);f.r=await spawn('receiver',rp);f.d=await spawn('dispatcher',ap);f.e=await spawn('dispatcher',ap);need(new Set(workers.map(w=>w.pid)).size===4&&ap!==rp,'independent processes/stores')}
 catch(e){for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true});throw e}
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async role=>{const k=await f[role].kill();need(k.signal||k.code!==0,'not hard death');f.crashes++}
 f.restart=async role=>{await f.kill(role);f[role]=await spawn(role==='a'?'authority':role==='r'?'receiver':'dispatcher',role==='r'?rp:ap)}
 f.enqueue=async()=>{const session='s'+f.epoch,r=await f.a.call('read',session),c=await f.a.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});need(c.status==='committed','enqueue failed');return c.commitId}
 f.send=(op,b,opts)=>remoteHttp(f.r.url,op,b,opts)
 f.step=(role='d',opts={})=>f[role].call('dispatchOnce',{url:f.r.url,owner:role,timeout:1500,...opts})
 f.claim=(role='d')=>f[role].call('claimRemote',role)
 f.fail=(role,lease)=>f[role].call('failRemote',role,lease.id)
 f.settle=(role,lease,ack)=>f[role].call('settleRemote',role,lease.id,ack)
 f.status=id=>f.a.call('dispatchStatus',id)
 f.tick=ms=>f.a.call('advanceDispatchClock',ms)
 f.ready=async id=>{const s=await f.status(id);const at=s.lease?s.lease.expiresAt+retryDelay(s.lease.ordinal):s.nextAt;if(at>s.now)await f.tick(at-s.now)}
 f.check=async(id,label,expectedStatus,expectedEffects,expectedSeals,expectedCurrent)=>{
   const a=await f.status(id),r=await f.send('audit')
   need(a.status===expectedStatus&&r.effects===expectedEffects&&r.seals===expectedSeals&&!!r.current===expectedCurrent,label+': state '+JSON.stringify({a:a.status,r:r.effects,seals:r.seals,current:!!r.current}))
   need(a.deliveries<=MAX_REMOTE_ATTEMPTS,'delivery budget exceeded')
   need(!r.current||r.current.epoch===f.epoch&&r.current.sourceHash===digest(f.source)&&digest(r.current.result)===digest(expectedRevenueDecision(f.source).expected),'stale or incorrect current')
   f.events.push({label,status:a.status,deliveries:a.deliveries,reconciles:a.reconciles,effects:r.effects,seals:r.seals,current:!!r.current,epoch:f.epoch})
   return a
 }
 f.advance=async source=>{const m=await f.a.call('prepareRemote',source),x=await f.send('fence',m);need(x.ack&&(await f.a.call('finishRemote',x.ack)).status==='published','advance failed');f.epoch++;f.source=source}
 // A held RPC must not be awaited until process is killed. Return wrapper.
 f.startHold=async(role,stage)=>{
   const w=f[role],call=f.step(role,{holdAt:stage}).then(value=>({value}),error=>({error}))
   for(let i=0;i<500;i++){if(w.held.includes(stage))return {call};await sleep(10)}
   throw Error('dispatcher did not reach '+stage)
 }
 return f
}
const expect=(v,status,label='unexpected status')=>{need(v.status===status,label+': '+JSON.stringify(v));return v}
async function runCase(plan,id){
 const f=await fixture(plan,['wall-clock-lease','automatic-wall-loop'].includes(id)?'wall':'manual',id==='automatic-wall-loop'?4000:LEASE_MS);let expected='delivered',effects=1,seals=0,current=true,oldId,finalId
 try{
   if(id==='queue-enqueue-rollback'){
     const db=new DatabaseSync(f.sourceDb);db.exec("CREATE TRIGGER test_queue_abort BEFORE INSERT ON remote_dispatch_queue BEGIN SELECT RAISE(ABORT,'forced queue failure'); END");db.close()
     let failed=false;try{await f.enqueue()}catch(e){failed=e.message.includes('forced queue failure')}
     need(failed&&await f.a.call('current')===null&&(await f.a.call('remoteStatus')).outbox.length===0,'partial source enqueue')
     const d=new DatabaseSync(f.sourceDb);d.exec('DROP TRIGGER test_queue_abort');d.close()
   }
   oldId=finalId=await f.enqueue()
   const step=async(status,role='d',opts={})=>expect(await f.step(role,opts),status)
   const burn=async(n=3)=>{for(let i=0;i<n;i++){const x=await step('retry','d',{faults:{dispatch:'drop-before'}});need(x.reason==='transport-unknown','not real network failure');await f.ready(oldId)}}
   const claim=async(role='d')=>expect(await f.claim(role),'claimed')
   const packet=async c=>f.send('dispatch',c.message)
   const crashHeld=async(role,stage)=>{const {call}=await f.startHold(role,stage);await f.restart(role);need((await call).error,'held RPC completed before death')}
   switch(id){
     case 'normal':case 'queue-enqueue-rollback':await step('delivered');break
     case 'claim-rollback':{
       const db=new DatabaseSync(f.sourceDb);db.exec("CREATE TRIGGER test_claim_abort BEFORE UPDATE OF lease_id ON remote_dispatch_queue BEGIN SELECT RAISE(ABORT,'forced lease failure'); END");db.close()
       let failed=false;try{await f.claim()}catch(e){failed=e.message.includes('forced lease failure')}
       const q=await f.status(oldId);need(failed&&q.deliveries===0&&q.attempts.length===0&&q.lease===null,'partial claim transaction')
       const d=new DatabaseSync(f.sourceDb);d.exec('DROP TRIGGER test_claim_abort');d.close();await step('delivered');break
     }
     case 'crash-after-seal-receipt':{
       await burn();await crashHeld('d','receipt');await f.check(oldId,'seal persisted before source settlement','pending',0,1,false);await f.restart('r')
       await f.ready(oldId);await step('exhausted','e');expected='exhausted';effects=0;seals=1;current=false;break
     }
     case 'concurrent-claims':{
       const a=await Promise.all([f.claim('d'),f.claim('e')]),winner=a.find(x=>x.status==='claimed')
       need(a.filter(x=>x.status==='claimed').length===1&&a.filter(x=>x.status==='busy').length===1,'concurrent claim not exclusive')
       const x=expect(await packet(winner),'applied');expect(await f.settle(winner.lease.owner,winner.lease,x.ack),'delivered');break
     }
     case 'automatic-wall-loop':{
       // Drop the first delivery ACK. A bounded real-clock driver automatically
       // waits for persistent backoff, claims again and reconciles via lookup.
       const x=await f.d.call('dispatchLoop',{url:f.r.url,owner:'d',timeout:1500,faults:{dispatch:'drop-after'}},{maxSteps:5,maxWaitMs:4000})
       need(x.status==='delivered'&&x.steps[0].status==='retry'&&x.steps.at(-1).operation==='lookup','automatic recovery loop failed');break
     }
     case 'wall-clock-lease':{
       const c=await claim(),x=expect(await packet(c),'applied');let denied=false
       try{await f.tick(1)}catch(e){denied=e.message.includes('not manual')}need(denied,'wall clock manipulable')
       // Real wall expiry (no manual tick). Stop once the persisted source
       // clock observes expiry and backoff, not based on dispatcher clock.
       for(let i=0;i<50;i++){const s=await f.status(oldId);if(s.now>=c.lease.expiresAt+retryDelay(1))break;await sleep(100)}
       expect(await f.settle('d',c.lease,x.ack),'rejected');const v=await step('delivered','e');need(v.operation==='lookup','wall clock recovery');break
     }
     case 'competing-dispatchers':{
       const {call}=await f.startHold('d','claimed');await step('busy','e')
       await f.restart('d');need((await call).error,'claim survived worker death')
       await f.ready(oldId);await step('delivered','e');break
     }
     case 'crash-after-claim':await crashHeld('d','claimed');await f.check(oldId,'crash before request','pending',0,0,false);await f.ready(oldId);await step('delivered','e');break
     case 'crash-after-receipt':{
       await crashHeld('d','receipt');await f.check(oldId,'effect durable source ACK unknown','pending',1,0,true);await f.ready(oldId)
       const x=await step('delivered','e');need(x.operation==='lookup'&&x.receiver==='existing','did not recover receipt');break
     }
     case 'drop-before-delivery':{
       await step('retry','d',{faults:{dispatch:'drop-before'}});await f.check(oldId,'request lost before effect','pending',0,0,false)
       await step('backoff','e');await f.ready(oldId);await step('delivered','e');break
     }
     case 'drop-after-delivery':case 'timeout-after-delivery':{
       await step('retry','d',{faults:{dispatch:id.startsWith('timeout')?'hold-after':'drop-after'},timeout:1500})
       await f.check(oldId,'response lost after effect','pending',1,0,true);await f.ready(oldId)
       const x=await step('delivered','e');need(x.operation==='lookup'&&x.receiver==='existing','ACK recovery via lookup failed');break
     }
     case 'lease-survives-source-restart':{
       const c=await claim();await f.restart('a');await step('busy','e')
       const s=await f.status(oldId);need(s.deliveries===1&&s.lease.owner==='d','lease lost on source reopen')
       const x=expect(await packet(c),'applied');expect(await f.settle('d',c.lease,x.ack),'delivered');break
     }
     case 'expired-lease-ack':{
       const c=await claim(),x=expect(await packet(c),'applied');await f.tick(LEASE_MS)
       expect(await f.settle('d',c.lease,x.ack),'rejected');await step('backoff','e');await f.ready(oldId)
       const next=await claim('e');expect(await f.settle('d',c.lease,x.ack),'rejected')
       const found=expect(await f.send('lookup',next.lookup),'existing');expect(await f.settle('e',next.lease,found.ack),'delivered');break
     }
     case 'exhausted-seal-late-packet':case 'late-packet-before-seal':{
       const old=await claim();expect(await f.fail('d',old.lease),'retry');await f.ready(oldId);await burn(2)
       const c=await claim('e');need(c.lease.kind==='reconcile','budget did not switch to reconcile')
       if(id==='late-packet-before-seal'){
         expect(await packet(old),'applied');const x=expect(await f.send('seal',c.message),'existing')
         expect(await f.settle('e',c.lease,x.ack),'delivered')
       }else{
         const x=expect(await f.send('seal',c.message),'sealed');expect(await f.settle('e',c.lease,x.ack),'exhausted')
         expect(await packet(old),'rejected');await step('exhausted');expected='exhausted';effects=0;seals=1;current=false
       }break
     }
     case 'last-ack-lost':{
       await burn(2);await step('retry','d',{faults:{dispatch:'drop-after'}});await f.ready(oldId)
       const x=await step('delivered','e');need(x.kind==='reconcile'&&x.operation==='seal'&&x.receiver==='existing','last ACK not recovered');break
     }
     case 'seal-ack-lost':case 'receiver-restart-seal':{
       await burn();await step('retry','d',{faults:{seal:'drop-after'}});await f.check(oldId,'seal durable source unresolved','pending',0,1,false)
       if(id==='receiver-restart-seal')await f.restart('r')
       await f.ready(oldId);const x=await step('exhausted','e');need(x.kind==='reconcile','lost seal ACK not recovered')
       expected='exhausted';effects=0;seals=1;current=false;break
     }
     case 'partition-before-reconcile':{
       await burn();await step('retry','e',{faults:{seal:'drop-before'}});await f.check(oldId,'partition unresolved not exhausted','pending',0,0,false)
       await f.ready(oldId);await step('exhausted');expected='exhausted';effects=0;seals=1;current=false;break
     }
     case 'publish-before-send':case 'publish-before-settle':case 'aba-old-lease':{
       const c=await claim();let ack
       if(id==='publish-before-settle'){ack=expect(await packet(c),'applied').ack;effects=2}
       await f.advance(plan.net);if(id==='aba-old-lease')await f.advance(plan.gross)
       expect(await packet(c),'rejected');if(ack)expect(await f.settle('d',c.lease,ack),'rejected')
       const old=await f.status(oldId);need(old.status==='revoked'&&old.lease===null&&old.attempts[0].outcome==='revoked','revocation did not cancel lease')
       await step('idle');finalId=await f.enqueue();await step('delivered','e');break
     }
     case 'pending-intent':{
       const c=await claim(),m=await f.a.call('prepareRemote',plan.net);expect(await f.claim('e'),'idle')
       // Already-issued old delivery may complete before receiver fence, but
       // pending blocks source acceptance of its ACK.
       const x=expect(await packet(c),'applied');expect(await f.settle('d',c.lease,x.ack),'rejected')
       const ack=await f.send('fence',m);need((await f.a.call('finishRemote',ack.ack)).status==='published','finish pending');f.epoch++;f.source=plan.net
       expect(await packet(c),'rejected');finalId=await f.enqueue();await step('delivered','e');effects=2;break
     }
     case 'tamper-and-bypass':{
       const c=await claim();let rejected=false;try{await f.a.call('remoteEnvelope')}catch(e){rejected=e.message.includes('requires lease')}need(rejected,'legacy envelope bypass')
       expect(await f.send('deliver',sign(f.key,'delivery',c.message.body.delivery)),'rejected')
       expect(await f.send('dispatch',{...c.message,mac:'0'.repeat(64)}),'rejected')
       expect(await f.send('dispatch',sign(f.key,'dispatch-delivery',{...c.message.body,ordinal:4})),'rejected')
       const x=expect(await packet(c),'applied')
       rejected=false;try{await f.a.call('ackRemote',x.ack)}catch(e){rejected=e.message.includes('lease settlement')}need(rejected,'legacy ACK bypass')
       expect(await f.settle('e',c.lease,x.ack),'rejected');expect(await f.settle('d',c.lease,{...x.ack,mac:'0'.repeat(64)}),'rejected')
       expect(await f.settle('d',c.lease,sign(f.key,'dispatch-exhausted',x.ack.body)),'rejected')
       expect(await f.settle('d',c.lease,x.ack),'delivered');break
     }
     case 'competing-reconcilers':{
       await burn();const {call}=await f.startHold('d','claimed');await step('busy','e');await f.restart('d');need((await call).error,'reconcile still alive')
       await f.ready(oldId);await step('exhausted','e');expected='exhausted';effects=0;seals=1;current=false;break
     }
     case 'backoff-boundary':{
       await step('retry','d',{faults:{dispatch:'drop-before'}});const s=await f.status(oldId);need(s.nextAt===retryDelay(1),'wrong backoff')
       await f.tick(s.nextAt-1);await step('backoff','e');await f.tick(1);await step('delivered','e');break
     }
     case 'lookup-timeout':{
       await step('retry','d',{faults:{dispatch:'drop-after'}});await f.ready(oldId)
       const x=await step('retry','e',{faults:{lookup:'hold-after'},timeout:1500});need(x.operation==='lookup','lookup fault not exercised')
       await f.check(oldId,'lookup timeout no new effect','pending',1,0,true)
       await f.ready(oldId);const r=await step('delivered');need(r.operation==='lookup','receipt not recovered');break
     }
     case 'lookup-absence-race':{
       const old=await claim();expect(await f.fail('d',old.lease),'retry');await f.ready(oldId);await burn(2)
       const c=await claim('e');expect(await f.send('lookup',c.lookup),'absent')
       await f.check(oldId,'read-only absence is not a seal','pending',0,0,false)
       expect(await packet(old),'applied')
       await f.check(oldId,'late effect after observed absence','pending',1,0,true)
       const x=expect(await f.send('seal',c.message),'existing');expect(await f.settle('e',c.lease,x.ack),'delivered');break
     }
     case 'partition-remains-unknown':{
       await burn();for(let j=0;j<3;j++){await step('retry','e',{faults:{seal:'drop-before'}});await f.ready(oldId)}
       const s=await f.check(oldId,'partition persists, outcome unknown','pending',0,0,false)
       need(s.deliveries===3&&s.reconciles===3&&s.lease===null&&s.ackHash===null,'false terminal result')
       return {id,pass:true,status:'pending',sourceEpoch:f.epoch,hardCrashes:f.crashes,deliveries:s.deliveries,reconciles:s.reconciles,oldDeliveries:s.deliveries,historyEffects:0,seals:0,current:false,attemptOutcomes:s.attempts.map(x=>({kind:x.kind,ordinal:x.ordinal,outcome:x.outcome})),events:f.events}
     }
     case 'seal-race':{
       const old=await claim();expect(await f.fail('d',old.lease),'retry');await f.ready(oldId);await burn(2)
       const c=await claim('e'),[d,s]=await Promise.all([packet(old),f.send('seal',c.message)])
       if(s.status==='existing'){need(d.status==='applied','late delivery winner');expect(await f.settle('e',c.lease,s.ack),'delivered')}
       else{expect(s,'sealed');expect(d,'rejected');expect(await f.settle('e',c.lease,s.ack),'exhausted');expected='exhausted';effects=0;seals=1;current=false}
       break
     }
     default:throw Error('unhandled schedule')
   }
   const s=await f.check(finalId,'final',expected,effects,seals,current)
   need(s.lease===null&&s.ackHash,'terminal receipt/lease missing')
   const old=oldId===finalId?s:await f.status(oldId)
   need(old.deliveries<=MAX_REMOTE_ATTEMPTS&&s.deliveries<=MAX_REMOTE_ATTEMPTS,'budget violation')
   return {id,pass:true,status:expected,sourceEpoch:f.epoch,hardCrashes:f.crashes,deliveries:s.deliveries,reconciles:s.reconciles,oldDeliveries:old.deliveries,historyEffects:effects,seals,current,attemptOutcomes:s.attempts.map(x=>({kind:x.kind,ordinal:x.ordinal,outcome:x.outcome})),events:f.events}
 }finally{await f.cleanup()}
}
export async function runDispatchProbe(plan=freezeDispatchPlan()){
 need(digest(plan)===digest(freezeDispatchPlan()),'plan mismatch');const rows=[]
 for(const id of plan.cases)try{rows.push(await runCase(plan,id))}catch(e){throw Error('schedule '+id+': '+e.message,{cause:e})}
 return {schema:'dsh-hindsight-tuner/remote-dispatch-result@1',node:process.version,planHash:digest(plan),implementationHashes:Object.fromEntries(['trajectory-publication-cas.mjs','trajectory-remote-dispatch-state.mjs','trajectory-remote-dispatcher.mjs','trajectory-remote-dispatch-probe.mjs','trajectory-remote-receiver.mjs','trajectory-remote-worker.mjs','trajectory-remote-wire.mjs','trajectory-remote-http.mjs','trajectory-remote-probe.mjs','trajectory-execution-gate.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))])),rows,summary:{passed:rows.length,total:plan.cases.length,hardCrashes:rows.reduce((n,r)=>n+r.hardCrashes,0),delivered:rows.filter(r=>r.status==='delivered').length,exhausted:rows.filter(r=>r.status==='exhausted').length,unresolved:rows.filter(r=>r.status==='pending').length,duplicateEffects:0,staleCurrent:0,budgetViolations:0}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,path,planPath,sha]=process.argv.slice(2);if(mode==='prepare')atomicJson(path,freezeDispatchPlan());else if(mode==='evaluate'){need(fileSha(planPath)===sha,'plan pin mismatch');const r=await runDispatchProbe(JSON.parse(readFileSync(planPath,'utf8')));atomicJson(path,r);console.log(JSON.stringify(r.summary,null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('dispatch probe:',e.stack);process.exitCode=1}}
