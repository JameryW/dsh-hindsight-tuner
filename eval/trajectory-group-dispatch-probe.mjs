/** Real independent processes, SQLite domains, HTTP sockets and hard deaths.
 * Fixed schedule assertions, not model quality or population statistics. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
import {binding} from './trajectory-group-wire.mjs'
const {gross,net,aba}=freezeGroupPlan(),members=['a:1','b:1','c:1'],A=members[0],B=members[1],C=members[2],ids=[...members,'c:2','d:1']
const cases=['independent-claims','partition-isolation','persistent-partition','lost-delivery-ack','seal-first','late-before-seal','lost-seal-ack','lookup-absence-race','all-exhausted','crash-after-claim','crash-after-receipt','crash-after-seal','source-restart','receiver-restart','expiry-and-owner','cross-member-receipt','legacy-bypass','fence-revokes-leases','pending-retirement','generation-aba','atomic-queue-abort','atomic-claim-abort','wall-concurrent-loops','premature-exhaustion','seal-race','late-lookup-mismatch','timeout-after-delivery','timeout-after-seal','sealed-retirement-generation']
const plan={schema:'dsh-hindsight-tuner/group-dispatch-plan@1',gross,net,aba,members,cases,maxDeliveryClaimsPerDestination:3,manualLeaseMs:1000,scope:'actual source/receiver/dispatcher processes and loopback sockets; no model'}
export const freezeGroupDispatchPlan=()=>structuredClone(plan)
const is=(r,...xs)=>need(xs.includes(r.status),'unexpected status '+JSON.stringify(r))
async function fails(p,match=null){try{await p}catch(e){need(!match||e.message.includes(match),'unexpected fault '+e.message);return}throw Error('expected failure')}
async function until(fn,ms=5000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await new Promise(ok=>setTimeout(ok,20))}throw Error('condition timeout')}
async function fixture(wall=false){
 const dir=mkdtempSync(join(tmpdir(),'group-dispatch-')),path=join(dir,'source.sqlite'),namespace='fixture-v25',keys=Object.fromEntries(ids.map(m=>[m,randomUUID()+randomUUID()])),workers=[],recv=new Map(),paths=new Map(),f={dir,path,keys,recv,crashes:0,events:[],source:gross,stale:0,duplicate:0,budget:0}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const source=()=>start('group-authority',path,JSON.stringify(keys)),dispatcher=()=>start('group-dispatcher',path,JSON.stringify(keys))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.add=async (m,managed=true)=>{const p=join(dir,m.replace(':','-')+'.sqlite');initializeGroupReceiver(p,{namespace,member:m,key:keys[m],managed});paths.set(m,p);recv.set(m,await start('group-receiver',p,keys[m]))}
 f.call=(...args)=>f.a.call(...args)
 f.send=(m,op,body,opts)=>remoteHttp(recv.get(m).url,op,body,opts)
 f.audit=m=>f.send(m,'audit')
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not hard death');f.crashes++}
 f.restart=async m=>{if(m==='source'){await f.kill(f.a);f.a=await source()}else{await f.kill(recv.get(m));recv.set(m,await start('group-receiver',paths.get(m),keys[m]))}}
 f.newDispatcher=dispatcher
 f.status=(m,id=f.commitId)=>f.call('groupDispatchStatus',id,m)
 f.step=(m,faults={},w=f.d,extras={})=>w.call('dispatchGroupOnce',{member:m,url:recv.get(m).url,owner:'worker-'+w.pid,timeout:3000,faults,...extras})
 f.claim=(m,owner='owner')=>f.call('claimGroup',m,owner)
 f.settle=(m,l,ack,owner=l.owner)=>f.call('settleGroup',m,owner,l.id,ack)
 f.fail=(m,l,owner=l.owner)=>f.call('failGroup',m,owner,l.id)
 f.clock=ms=>f.call('advanceGroupClock',ms)
 f.ready=async m=>{const q=await f.status(m),n=q.lease?q.lease.expiresAt+800:q.nextAt;await f.clock(Math.max(0,n-q.now))}
 f.enqueue=async(session='s'+randomUUID())=>{const r=await f.call('read',session),c=await f.call('commit',{session,requestId:'r-'+session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(c,'committed');f.commitId=c.commitId;return c}
 f.prepare=(s,next=null)=>f.call('prepareGroup',s,next)
 f.fence=async msg=>{const r=await f.send(msg.body.member,'fence',msg);is(r,'idempotent','fenced');is(await f.call('ackGroupFence',r.ack),'recorded','idempotent')}
 f.finish=async s=>{is(await f.call('finishGroup'),'published');f.source=s}
 f.update=async(s,next=null)=>{for(const m of await f.prepare(s,next))await f.fence(m);await f.finish(s)}
 f.check=async(label,expected={})=>{
   const s=await f.call('groupStatus'),views={}
   for(const m of [...recv.keys()].sort()){
     const r=await f.audit(m);const stale=!!r.current&&(r.current.epoch!==s.epoch||!s.members.includes(m));f.stale+=Number(stale);f.duplicate+=r.duplicateEffects
     need(!stale&&r.duplicateEffects===0,label+': unsafe current/effect')
     if(r.current)need(r.current.sourceHash===digest(f.source)&&digest(r.current.result)===digest(expectedRevenueDecision(f.source).expected),label+': wrong result')
     if(Object.hasOwn(expected,m))need(!!r.current===expected[m],label+': wrong visibility '+m)
     const q=f.commitId?await f.status(m):null
     if(q){f.budget+=Number(q.deliveries>3);need(q.deliveries<=3&&q.attempts.filter(a=>a.kind==='delivery').length===q.deliveries&&q.attempts.filter(a=>a.kind==='reconcile').length===q.reconciles&&q.attempts.filter(a=>a.outcome==='active').length===(q.lease?1:0),'bad destination journal');if(q.status==='exhausted')need(!r.current&&r.seals>0&&q.ackHash,'false exhaustion')}
     views[m]={epoch:r.epoch,phase:r.phase,currentEpoch:r.current?.epoch??null,effects:r.effects,seals:r.seals??0,status:q?.status??null,deliveries:q?.deliveries??null,reconciles:q?.reconciles??null,liveLease:!!q?.lease}
   }
   f.events.push({label,epoch:s.epoch,aggregate:s.aggregate,pending:s.pending,members:views})
   return s
 }
 f.burn=async m=>{const claims=[];for(let i=0;i<3;i++){const cl=await f.claim(m);is(cl,'claimed');need(cl.lease.ordinal===i+1&&cl.lease.kind==='delivery','wrong delivery ordinal');claims.push(cl);is(await f.fail(m,cl.lease),'retry');await f.ready(m)}return claims}
 f.healthy=async()=>{const result=await Promise.all([f.step(A),f.step(B)]);result.forEach(r=>is(r,'delivered'))}
 try{
   initializeAuthority(path,gross,{group:{namespace,token:randomUUID(),members,keys,dispatch:{clock:wall?'wall':'manual',leaseMs:wall?10000:1000}}})
   f.a=await source();f.d=await dispatcher();f.d2=await dispatcher()
   for(const m of members)await f.add(m)
   for(const b of await f.call('bootstrapGroup'))is(await f.send(b.body.member,'fence',b),'fenced')
   need(new Set([f.a.pid,f.d.pid,f.d2.pid,...[...recv.values()].map(w=>w.pid)]).size===6,'process separation')
   return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture(id==='wall-concurrent-loops')
 try{
   if(id==='atomic-queue-abort'){
     const db=new DatabaseSync(f.path);try{db.exec("CREATE TRIGGER fail_queue BEFORE INSERT ON group_dispatch_queue WHEN NEW.member='b:1' BEGIN SELECT RAISE(ABORT,'injected queue'); END")}finally{db.close()}
     await fails(f.enqueue(),'injected queue');need(!await f.call('current')&&(await f.call('groupStatus')).outbox.length===0,'partial enqueue')
     const d=new DatabaseSync(f.path);try{d.exec('DROP TRIGGER fail_queue')}finally{d.close()}
   }
   await f.enqueue();const firstId=f.commitId
   switch(id){
     case 'independent-claims':{
       const [x,y,z]=await Promise.all([f.d.call('claimGroup',A,'same'),f.d2.call('claimGroup',A,'other'),f.d2.call('claimGroup',B,'other')])
       need([x.status,y.status].sort().join(',')==='busy,claimed'&&z.status==='claimed','cross-member lease contention')
       const a=x.status==='claimed'?x:y
       for(const [m,c] of [[A,a],[B,z]]){const r=await f.send(m,'dispatch',c.message);is(await f.settle(m,c.lease,r.ack),'delivered')}
       await f.check('two-independent-claims',{[A]:true,[B]:true,[C]:false});break
     }
     case 'partition-isolation':case 'persistent-partition':{
       const first=await f.step(C,{dispatch:'drop-before'});is(first,'retry')
       await f.healthy();need((await f.check('healthy-unblocked',{[A]:true,[B]:true,[C]:false})).aggregate==='partial','partial')
       if(id==='persistent-partition'){
         for(let n=1;n<3;n++){await f.ready(C);is(await f.step(C,{dispatch:'drop-before'}),'retry')}
         for(let n=0;n<2;n++){await f.ready(C);is(await f.step(C,{seal:'drop-before'}),'retry')}
         const q=await f.status(C);need(q.status==='pending'&&q.deliveries===3&&q.reconciles===2,'unproven terminal')
       }else{await f.ready(C);is(await f.step(C),'delivered')}
       break
     }
     case 'lost-delivery-ack':case 'timeout-after-delivery':{
       const r0=await f.step(C,{dispatch:id==='timeout-after-delivery'?'hold-after':'drop-after'},f.d,{timeout:2000});is(r0,'retry');need((await f.audit(C)).effects===1,'lost effect')
       await f.healthy();await f.ready(C);const r=await f.step(C);is(r,'delivered');need(r.operation==='lookup'&&r.receiver==='existing'&&(await f.audit(C)).effects===1,'did not reconcile receipt');break
     }
     case 'seal-first':case 'late-before-seal':case 'lost-seal-ack':case 'seal-race':case 'timeout-after-seal':{
       await f.healthy();const old=(await f.burn(C))[0],cl=await f.claim(C);need(cl.lease.kind==='reconcile','no seal permit')
       if(id==='late-before-seal')is(await f.send(C,'dispatch',old.message),'applied')
       if(id==='lost-seal-ack'||id==='timeout-after-seal'){
         await fails(f.send(C,'seal',cl.message,{fault:id==='timeout-after-seal'?'hold-after':'drop-after',timeout:2000}),id==='timeout-after-seal'?'deadline':null);need((await f.audit(C)).seals===1,'seal not durable');if(id==='lost-seal-ack')await f.restart(C);await f.ready(C)
         const r=await f.step(C);is(r,'exhausted');need(r.operation==='seal','not reconciliation')
       }else if(id==='seal-race'){
         const [s,d]=await Promise.all([f.send(C,'seal',cl.message),f.send(C,'dispatch',old.message)])
         need(s.status==='sealed'&&d.status==='rejected'||s.status==='existing'&&d.status==='applied','nonserial seal/delivery')
         is(await f.settle(C,cl.lease,s.ack),s.status==='sealed'?'exhausted':'delivered')
       }else{
         const r=await f.send(C,'seal',cl.message);is(r,id==='seal-first'?'sealed':'existing')
         is(await f.settle(C,cl.lease,r.ack),id==='seal-first'?'exhausted':'delivered')
       }
       const q=await f.status(C);if(q.status==='exhausted'){is(await f.send(C,'dispatch',old.message),'rejected');need((await f.check('mixed-terminal',{[A]:true,[B]:true,[C]:false})).aggregate==='mixed-terminal','mixed terminal aggregate')}
       else need((await f.audit(C)).effects===1,'missing prior result')
       break
     }
     case 'lookup-absence-race':{
       const old=await f.claim(C);is(await f.fail(C,old.lease),'retry');await f.ready(C)
       const cl=await f.claim(C),abs=await f.send(C,'lookup',cl.lookup);is(abs,'absent')
       is(await f.send(C,'dispatch',old.message),'applied');const v=await f.send(C,'dispatch',cl.message);is(v,'idempotent')
       is(await f.settle(C,cl.lease,v.ack),'delivered');need((await f.audit(C)).effects===1,'duplicate');break
     }
     case 'all-exhausted':{
       for(const m of members){await f.burn(m);is(await f.step(m),'exhausted')}
       need((await f.check('all-proven-absent')).aggregate==='exhausted','aggregate');break
     }
     case 'crash-after-claim':case 'crash-after-receipt':case 'crash-after-seal':{
       if(id==='crash-after-seal')await f.burn(C)
       const holdAt=id==='crash-after-claim'?'claimed':'receipt',p=f.step(C,{},f.d,{holdAt}).then(()=>false,()=>true)
       await until(()=>f.d.held.includes(holdAt))
       // Suspended dispatcher keeps its local lease; another process can
       // finish other members before we let it die or expire.
       await Promise.all([f.step(A,{},f.d2),f.step(B,{},f.d2)]).then(rs=>rs.forEach(r=>is(r,'delivered')))
       is(await f.step(C,{},f.d2),'busy')
       await f.kill(f.d);need(await p,'held dispatcher survived')
       await f.ready(C)
       const r=await f.step(C,{},f.d2);is(r,id==='crash-after-seal'?'exhausted':'delivered')
       if(id==='crash-after-receipt')need(r.operation==='lookup'&&r.receiver==='existing','receipt recovery')
       if(id==='crash-after-seal')need((await f.audit(C)).seals===1,'seal recovery')
       break
     }
     case 'source-restart':{
       const cl=await f.claim(C);is(await f.fail(C,cl.lease),'retry');await f.healthy()
       const before=await f.status(C);await f.restart('source');const after=await f.status(C)
       need(digest(before)===digest(after),'lost persisted source queue');await f.ready(C);const lease=await f.claim(C),live=await f.status(C);await f.restart('source');need(digest(live)===digest(await f.status(C)),'live lease lost on source restart');const r=await f.send(C,'dispatch',lease.message);is(await f.settle(C,lease.lease,r.ack),'delivered');break
     }
     case 'receiver-restart':{
       is(await f.step(C,{dispatch:'drop-after'}),'retry');await f.restart(C);await f.ready(C)
       const r=await f.step(C);is(r,'delivered');need(r.operation==='lookup'&&(await f.audit(C)).effects===1,'lost receiver journal');break
     }
     case 'expiry-and-owner':{
       const cl=await f.claim(C),r=await f.send(C,'dispatch',cl.message)
       is(await f.settle(C,cl.lease,r.ack,'wrong'),'rejected');is(await f.fail(A,cl.lease),'rejected')
       await f.clock(1000);is(await f.settle(C,cl.lease,r.ack),'rejected');is(await f.claim(C),'backoff');await f.ready(C)
       const next=await f.claim(C);need(next.lease.ordinal===2,'expired claim refunded')
       is(await f.settle(C,cl.lease,r.ack),'rejected');is(await f.settle(C,next.lease,r.ack),'delivered')
       await fails(f.clock(-1),'invalid clock');break
     }
     case 'cross-member-receipt':{
       const a=await f.claim(A),b=await f.claim(B),r=await f.send(A,'dispatch',a.message)
       is(await f.send(B,'dispatch',a.message),'rejected')
       is(await f.settle(B,b.lease,r.ack),'rejected')
       is(await f.settle(B,b.lease,sign(f.keys[A],'group-delivery-ack',{...r.ack.body,member:B})),'rejected')
       is(await f.settle(A,a.lease,r.ack),'delivered')
       need((await f.status(B)).lease!==null,'cross receipt released lease');break
     }
     case 'legacy-bypass':{
       const cl=await f.claim(C),b=cl.message.body.delivery
       await fails(f.call('groupEnvelope',C),'managed group requires lease')
       await fails(f.call('ackGroupDelivery',sign(f.keys[C],'group-delivery-ack',binding(b))),'managed group requires lease')
       is(await f.send(C,'deliver',sign(f.keys[C],'group-delivery',b)),'rejected')
       await f.add('d:1',false)
       is(await f.send('d:1','dispatch',cl.message),'rejected');break
     }
     case 'fence-revokes-leases':case 'pending-retirement':case 'generation-aba':{
       const a=await f.claim(A),c=await f.claim(C),r=await f.send(A,'dispatch',a.message)
       const next=id==='fence-revokes-leases'?members:[A,B],msgs=await f.prepare(net,next)
       is(await f.claim(B),'idle');is(await f.settle(A,a.lease,r.ack),'rejected')
       if(id==='pending-retirement'){
         for(const m of msgs.filter(x=>x.body.member!==C))await f.fence(m)
         await fails(f.send(C,'fence',msgs.find(x=>x.body.member===C),{fault:'drop-before'}))
         is(await f.call('finishGroup'),'pending');need((await f.call('groupStatus')).epoch===1,'retire advanced')
         await f.fence(msgs.find(x=>x.body.member===C))
       }else for(const m of msgs)await f.fence(m)
       await f.finish(net)
       for(const m of [A,C]){const q=await f.status(m,firstId);need(q.status==='revoked'&&!q.lease&&q.attempts[0].outcome==='revoked','lease revocation not durable')}
       is(await f.send(C,'dispatch',c.message),'rejected');is(await f.settle(A,a.lease,r.ack),'rejected')
       if(id==='generation-aba'){
         await f.add('c:2');await f.update(aba,[A,B,'c:2']);await f.enqueue()
         need(!await f.status(C)&&!!await f.status('c:2'),'generation outbox leak');is(await f.step('c:2'),'delivered')
         is(await f.send('c:2','dispatch',c.message),'rejected');is(await f.claim(C),'idle')
       }
       break
     }
     case 'atomic-queue-abort':need((await f.call('groupStatus')).outbox.length===3,'missing rows');await f.healthy();break
     case 'atomic-claim-abort':{
       const db=new DatabaseSync(f.path);try{db.exec("CREATE TRIGGER fail_claim BEFORE UPDATE ON group_dispatch_queue WHEN NEW.member='c:1' AND NEW.deliveries>OLD.deliveries BEGIN SELECT RAISE(ABORT,'injected claim'); END")}finally{db.close()}
       await fails(f.claim(C),'injected claim');need((await f.status(C)).deliveries===0&&(await f.status(C)).attempts.length===0,'partial claim')
       await f.healthy();const d=new DatabaseSync(f.path);try{d.exec('DROP TRIGGER fail_claim')}finally{d.close()}
       is(await f.step(C),'delivered');break
     }
     case 'wall-concurrent-loops':{
       const targets=members.map(m=>({member:m,url:f.recv.get(m).url,owner:'wall',timeout:1000,...(m===C?{faults:{dispatch:'drop-before'}}:{})}))
       const r=await f.d.call('dispatchGroupLoop',targets,{maxSteps:2,maxWaitMs:2000})
       need(r.find(x=>x.member===A).status==='delivered'&&r.find(x=>x.member===B).status==='delivered'&&r.find(x=>x.member===C).status==='deferred','wall member isolation')
       need((await f.status(C)).status==='pending','wall fake terminal');break
     }
     case 'premature-exhaustion':{
       const c=await f.claim(C),fake=sign(f.keys[C],'group-dispatch-exhausted',binding(c.message.body.delivery))
       is(await f.settle(C,c.lease,fake),'rejected');need((await f.status(C)).lease!==null,'premature receipt settled');break
     }
     case 'sealed-retirement-generation':{
       await f.healthy();await f.burn(C);const seal=await f.claim(C),ack=await f.send(C,'seal',seal.message);is(await f.settle(C,seal.lease,ack.ack),'exhausted')
       const msgs=await f.prepare(net,[A,B]);for(const m of msgs.filter(x=>x.body.member!==C))await f.fence(m)
       is(await f.call('finishGroup'),'pending');need((await f.call('groupStatus')).pending.acked===2,'seal substituted for retirement ACK')
       await f.fence(msgs.find(x=>x.body.member===C));await f.finish(net);is(await f.send(C,'seal',seal.message),'rejected')
       await f.add('c:2');await f.update(aba,[A,B,'c:2']);await f.enqueue()
       is(await f.step('c:2'),'delivered');need((await f.audit('c:2')).seals===0&&(await f.audit(C)).seals===1,'old seal leaked generation');break
     }
     case 'late-lookup-mismatch':{
       const c=await f.claim(C);await f.update(net)
       is(await f.send(C,'lookup',c.lookup),'rejected');is(await f.send(C,'dispatch',c.message),'rejected')
       is(await f.settle(C,c.lease,sign(f.keys[C],'group-delivery-ack',binding(c.message.body.delivery))),'rejected')
       await f.enqueue();is(await f.step(C),'delivered');break
     }
     default:throw Error('unknown case')
   }
   const s=await f.check('final')
   need(f.stale===0&&f.duplicate===0&&f.budget===0,'unsafe schedule')
   return {id,passed:true,crashes:f.crashes,stale:f.stale,duplicate:f.duplicate,budget:f.budget,aggregate:s.aggregate,epoch:s.epoch,events:f.events}
 }finally{await f.cleanup()}
}
export async function runGroupDispatchProbe(){
 const rows=[];for(const id of cases)rows.push(await runCase(id))
 return {schema:'dsh-hindsight-tuner/group-dispatch-result@1',planHash:digest(plan),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:rows.reduce((n,r)=>n+r.crashes,0),staleObservations:rows.reduce((n,r)=>n+r.stale,0),duplicateEffects:rows.reduce((n,r)=>n+r.duplicate,0),budgetViolations:rows.reduce((n,r)=>n+r.budget,0)}}
}
