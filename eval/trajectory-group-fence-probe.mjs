/** V26 actual independent source/receiver/coordinator process fault schedules. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
const {gross,net,aba}=freezeGroupPlan(),members=['a:1','b:1','c:1'],[A,B,C]=members,D='d:1',C2='c:2'
const cases=['normal','competing-claims','lost-ack-after','drop-before','persistent-partition','timeout-after','source-restart','receiver-restart','crash-after-claim','crash-after-receipt','expiry-owner','wrong-ack','stale-intent','conflicting-intent','atomic-queue-abort','atomic-claim-abort','atomic-settle-abort','retire-partition','join-and-generation','same-number-new-epoch','legacy-bypass','wall-independent-loops','wall-recovery','wall-empty-resume','finish-replay','delivery-exhaustion-not-fence','missing-bootstrap']
const is=(r,...xs)=>need(xs.includes(r.status),'unexpected '+JSON.stringify(r))
async function fails(p,match){try{await p}catch(e){need(!match||e.message.includes(match),e.message);return}throw Error('expected failure')}
async function until(fn){const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeFencePlan=()=>({schema:'dsh-hindsight-tuner/group-fence-plan@1',cases:[...cases],members,gross,net,aba,scope:'actual separate SQLite files, process deaths, HTTP; no model'})
async function fixture(id){
 const wall=id.startsWith('wall-'),dir=mkdtempSync(join(tmpdir(),'group-fence-')),path=join(dir,'source.sqlite'),namespace='fixture-v26',keys=Object.fromEntries([...members,D,C2].map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={crashes:0,events:[],stale:0,duplicates:0,path,keys}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const source=()=>start('group-authority',path,JSON.stringify(keys)),driver=()=>start('group-dispatcher',path,JSON.stringify(keys))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not hard death');f.crashes++}
 f.add=async m=>{const p=join(dir,m.replace(':','-')+'.sqlite');initializeGroupReceiver(p,{namespace,member:m,key:keys[m],managed:true});paths.set(m,p);sinks.set(m,await start('group-receiver',p,keys[m]))}
 f.restart=async m=>{if(m==='source'){await f.kill(f.a);f.a=await source()}else if(m==='driver'){await f.kill(f.d);f.d=await driver()}else{await f.kill(sinks.get(m));sinks.set(m,await start('group-receiver',paths.get(m),keys[m]))}}
 f.call=(...args)=>f.a.call(...args)
 f.send=(m,op,msg,opts)=>remoteHttp(sinks.get(m).url,op,msg,opts)
 f.audit=m=>f.send(m,'audit')
 f.prepare=async(s=net,next=null)=>{const r=await f.call('prepareGroup',s,next);f.intent=r.intent;return r}
 f.opts=(m,extra={})=>({intent:f.intent,member:m,owner:'driver',url:sinks.get(m).url,timeout:2000,...extra})
 f.step=(m,extra={},w=f.d)=>w.call('dispatchFenceOnce',f.opts(m,extra))
 f.claim=(m,owner='owner',intent=f.intent)=>f.call('claimFence',intent,m,owner)
 f.settle=(m,l,ack,owner=l.owner,intent=f.intent)=>f.call('settleFence',intent,m,owner,l.id,ack)
 f.fail=(m,l)=>f.call('failFence',f.intent,m,l.owner,l.id)
 f.status=async(m,e=f.intent.epoch)=>(await f.call('fenceStatus',e)).rows.find(r=>r.member===m)
 f.ready=async m=>{const s=await f.call('fenceStatus',f.intent.epoch),q=s.rows.find(r=>r.member===m);await f.call('advanceFenceClock',Math.max(0,(q.lease?q.lease.expiresAt+800:q.nextAt)-s.now))}
 f.finish=(expected=f.intent)=>f.call('finishGroup',expected)
 f.ack=async(...ids)=>{for(const m of ids)is(await f.step(m),'acked')}
 f.enqueue=async()=>{const session=randomUUID(),r=await f.call('read',session),v=await f.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(v,'committed');f.commitId=v.commitId}
 f.deliver=async m=>is(await f.d.call('dispatchGroupOnce',{member:m,owner:'delivery',url:sinks.get(m).url}),'delivered')
 f.check=async(label,epoch,missing=null)=>{
   const s=await f.call('groupStatus');need(s.epoch===epoch,label+' unexpected epoch')
   if(missing){need(s.pending&&s.pending.required-s.pending.acked===missing.length,'pending count');need(digest((await f.call('resumeGroup')).missing)===digest(missing),'pending members');need(!await f.call('current'),'current source exposed pending')}
   else need(!s.pending,'unexpected pending')
   const views={}
   for(const m of [...sinks.keys()].sort()){
     const r=await f.audit(m),stale=!!r.current&&(r.current.epoch!==s.epoch||!s.members.includes(m));f.stale+=Number(stale);f.duplicates+=r.duplicateEffects
     need(!stale&&!r.duplicateEffects,'stale or duplicate committed effect')
     views[m]={epoch:r.epoch,phase:r.phase,current:!!r.current,effects:r.effects,seals:r.seals}
   }
   if(f.intent){const q=await f.call('fenceStatus',f.intent.epoch);for(const r of q.rows)need(r.claims===r.attempts.length&&r.attempts.filter(x=>x.outcome==='active').length===Number(!!r.lease)&&r.attempts.filter(x=>x.outcome==='acked').length===Number(r.acked)&&(!r.acked||!r.lease),'bad fence journal')}
   f.events.push({label,epoch,pending:s.pending,views})
   return views
 }
 f.sql=sql=>{const db=new DatabaseSync(path);try{db.exec(sql)}finally{db.close()}}
 try{
   initializeAuthority(path,gross,{group:{namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:wall?'wall':'manual',leaseMs:wall?10000:1000}}})
   f.a=await source();f.d=await driver();f.d2=await driver()
   for(const m of members)await f.add(m)
   for(const msg of await f.call('bootstrapGroup'))if(id!=='missing-bootstrap'||msg.body.member!==C)is(await f.send(msg.body.member,'fence',msg),'fenced')
   need(new Set([f.a.pid,f.d.pid,f.d2.pid,...[...sinks.values()].map(w=>w.pid)]).size===6,'process separation')
   await f.enqueue();await f.deliver(A);await f.deliver(B);if(!['missing-bootstrap','delivery-exhaustion-not-fence'].includes(id))await f.deliver(C)
   return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture(id)
 try{
   if(id==='atomic-queue-abort'){
     f.sql("CREATE TRIGGER abort_q BEFORE INSERT ON group_fence_queue WHEN NEW.member='b:1' BEGIN SELECT RAISE(ABORT,'injected queue'); END")
     await fails(f.prepare(),'injected queue');need(!((await f.call('groupStatus')).pending)&&await f.call('current'),'partial intent')
     need((await f.call('fenceStatus',2)).rows.length===0,'partial requirements');f.sql('DROP TRIGGER abort_q')
   }
   if(id==='delivery-exhaustion-not-fence'){
     for(let n=0;n<3;n++){const v=await f.call('claimGroup',C,'delivery');is(v,'claimed');const r=await f.call('failGroup',C,'delivery',v.lease.id);is(r,'retry');const q=await f.call('groupDispatchStatus',f.commitId,C);await f.call('advanceGroupClock',q.nextAt-q.now)}
     is(await f.d.call('dispatchGroupOnce',{member:C,owner:'delivery',url:f.opts(C).url}),'exhausted')
   }
   if(id==='join-and-generation')await f.add(D)
   await f.prepare(id==='same-number-new-epoch'?aba:net,['retire-partition','delivery-exhaustion-not-fence'].includes(id)?[A,B]:id==='join-and-generation'?[A,B,D]:null)
   let completed=false
   switch(id){
     case 'competing-claims':{
       const [a,b,c]=await Promise.all([f.d.call('claimFence',f.intent,A,'a'),f.d2.call('claimFence',f.intent,A,'b'),f.d2.call('claimFence',f.intent,B,'b')]);need([a.status,b.status].sort().join(',')==='busy,claimed','same member competition');is(c,'claimed')
       for(const [m,x] of [[A,a.status==='claimed'?a:b],[B,c]]){const r=await f.send(m,'fence',x.message);is(await f.settle(m,x.lease,r.ack),'acked')}break
     }
     case 'lost-ack-after':case 'drop-before':case 'persistent-partition':case 'timeout-after':case 'receiver-restart':case 'source-restart':{
       const before=['drop-before','persistent-partition'].includes(id),fault=before?'drop-before':id==='timeout-after'?'hold-after':'drop-after'
       is(await f.step(C,{fault,timeout:id==='timeout-after'?1000:2000}),'retry');await f.ack(A,B)
       const views=await f.check('same-pending-different-receiver',1,[C]);need(views[C].current===before,'matched lost-response read state')
       is(await f.finish(),'pending')
       if(id==='receiver-restart')await f.restart(C)
       if(id==='source-restart')await f.restart('source')
       if(id==='lost-ack-after'||id==='drop-before')await f.restart('driver')
       if(id==='persistent-partition'){for(let n=0;n<5;n++){await f.ready(C);is(await f.step(C,{fault:'drop-before'}),'retry')}need((await f.status(C)).claims===6&&!(await f.status(C)).acked,'false exhaustion')}
       await f.ready(C);const v=await f.step(C);is(v,'acked');need(v.receiver===(before?'fenced':'idempotent'),'wrong retry path');need((await f.status(A)).claims===1&&(await f.status(B)).claims===1,'replayed acked member');break
     }
     case 'crash-after-claim':case 'crash-after-receipt':{
       const receipt=id==='crash-after-receipt',p=f.step(C,{holdAt:receipt?'receipt':'claimed'}).catch(e=>e.message);await until(()=>f.d.held.includes(receipt?'receipt':'claimed'));await f.restart('driver');need((await p).includes('exited'),'not interrupted')
       await f.ack(A,B);await f.check('driver-dead',1,[C]);await f.ready(C);const r=await f.step(C);is(r,'acked');need(r.receiver===(receipt?'idempotent':'fenced'),'recovery mismatch');break
     }
     case 'expiry-owner':case 'wrong-ack':case 'legacy-bypass':case 'atomic-settle-abort':{
       const a=await f.claim(A),b=await f.claim(B);is(a,'claimed');is(b,'claimed');const ar=await f.send(A,'fence',a.message),br=await f.send(B,'fence',b.message)
       if(id==='expiry-owner'){is(await f.settle(A,a.lease,ar.ack,'wrong'),'rejected');await f.ready(A);is(await f.settle(A,a.lease,ar.ack),'rejected');is(await f.settle(B,b.lease,br.ack),'rejected');is(await f.step(A),'acked');is(await f.step(B),'acked')}
       else{
         if(id==='wrong-ack'){is(await f.settle(A,a.lease,br.ack),'rejected');const forged=sign(f.keys[A],'group-fence-ack',{...ar.ack.body,sourceHash:'0'.repeat(64)});is(await f.settle(A,a.lease,forged),'rejected')}
         if(id==='legacy-bypass'){await fails(f.call('ackGroupFence',ar.ack),'requires lease');is(await f.call('finishGroup'),'rejected');need((await f.call('resumeGroup')).missing.length===3,'direct fence bypass')}
         if(id==='atomic-settle-abort'){f.sql("CREATE TRIGGER abort_settle BEFORE UPDATE ON group_fence_attempts WHEN NEW.outcome='acked' BEGIN SELECT RAISE(ABORT,'injected settle'); END");await fails(f.settle(A,a.lease,ar.ack),'injected settle');need(!(await f.status(A)).acked&&(await f.status(A)).lease,'partial ACK');f.sql('DROP TRIGGER abort_settle')}
         is(await f.settle(A,a.lease,ar.ack),'acked');is(await f.settle(B,b.lease,br.ack),'acked')
       }break
     }
     case 'atomic-claim-abort':{
       f.sql("CREATE TRIGGER abort_claim BEFORE UPDATE ON group_fence_queue WHEN NEW.claims>OLD.claims BEGIN SELECT RAISE(ABORT,'injected claim'); END")
       await fails(f.claim(A),'injected claim');need((await f.status(A)).claims===0&&(await f.status(A)).attempts.length===0,'partial claim');f.sql('DROP TRIGGER abort_claim');break
     }
     case 'stale-intent':case 'finish-replay':{
       const old=f.intent,a=await f.claim(A),r=await f.send(A,'fence',a.message);is(await f.settle(A,a.lease,r.ack),'acked');await f.ack(B,C);is(await f.finish(),'published');await f.prepare(gross)
       is(await f.finish(old),'already-published');is(await f.claim(A,'owner',old),'rejected');is(await f.settle(A,a.lease,r.ack,a.lease.owner,old),'rejected');await f.check('new intent cannot be finished by old driver',2,[A,B,C]);await f.ack(A,B,C);is(await f.finish(),'published');await f.check('second publication',3);completed=true;break
     }
     case 'conflicting-intent':{await fails(f.call('prepareGroup',gross),'different group publication');const again=await f.call('prepareGroup',net);need(digest(again.intent)===digest(f.intent),'intent replaced');break}
     case 'retire-partition':case 'delivery-exhaustion-not-fence':{
       await f.ack(A,B);is(await f.step(C,{fault:'drop-before'}),'retry');is(await f.finish(),'pending');await f.check('retirement still requires ACK',1,[C]);await f.ready(C);is(await f.step(C),'acked');need((await f.audit(C)).phase==='retired','not durably retired');break
     }
     case 'join-and-generation':{
       await f.ack(A,B,C,D);need((await f.audit(D)).phase==='prepared'&&!(await f.audit(D)).current,'join serves early');is(await f.finish(),'published');await f.check('retired and joined',2)
       await fails(f.call('prepareGroup',gross,[A,C,D]),'retired identity');await f.add(C2);await f.prepare(gross,[A,B,C2]);await f.ack(A,B,C2,D);is(await f.finish(),'published');await f.check('new generation',3);completed=true;break
     }
     case 'wall-empty-resume':{
       await f.ack(A,B,C);need((await f.call('resumeGroup')).missing.length===0,'ACKs not durable')
       await f.restart('source');const p=await f.d.call('dispatchFenceLoop',f.intent,[],{maxSteps:1,maxBackoffWaitMs:0});is(p.publication,'published');need(p.results.length===0,'empty resume sent work');await f.check('auto finish from durable ACKs',2);completed=true;break
     }
     case 'wall-independent-loops':case 'wall-recovery':{
       const targets=members.map(m=>f.opts(m,m===C?{fault:'drop-before'}:{}))
       const r=await f.d.call('dispatchFenceLoop',f.intent,targets,{maxSteps:2,maxBackoffWaitMs:300});is(r.publication,'pending');need(r.results.find(x=>x.member===A).status==='acked'&&r.results.find(x=>x.member===B).status==='acked','healthy member blocked');await f.check('bounded partition invocation',1,[C])
       if(id==='wall-recovery'){const q=await f.d2.call('dispatchFenceLoop',f.intent,[f.opts(C)],{maxSteps:5,maxBackoffWaitMs:2000});is(q.publication,'published');await f.check('automatic finish',2);completed=true}
       else{completed=true}break
     }
     case 'missing-bootstrap':{await f.ack(A,B);is(await f.step(C),'retry');is(await f.finish(),'pending');await f.check('unbootstrapped member blocks',1,[C]);for(const msg of await f.call('bootstrapGroup'))if(msg.body.member===C)is(await f.send(C,'fence',msg),'fenced');await f.ready(C);await f.ack(C);break}
   }
   if(!completed){const pending=await f.call('resumeGroup');await f.ack(...pending.missing);is(await f.finish(),'published');await f.check('published',2)}
   const rows=(await f.call('fenceStatus',f.intent.epoch)).rows.map(r=>({member:r.member,action:r.action,acked:r.acked,claims:r.claims,outcomes:r.attempts.map(x=>x.outcome)}))
   return {id,crashes:f.crashes,stale:f.stale,duplicates:f.duplicates,events:f.events,rows}
 }finally{await f.cleanup()}
}
export async function runFenceProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const sum=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-fence-result@1',planHash:digest(freezeFencePlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:sum('crashes'),staleObservations:sum('stale'),duplicateEffects:sum('duplicates')}}
}
