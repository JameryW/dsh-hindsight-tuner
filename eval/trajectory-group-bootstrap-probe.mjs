/** V27 initial activation: actual independent processes, SQLite, loopback HTTP.
 * Initial epoch allocated is not published until every required ACK is durable. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority,openAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),members=['a:1','b:1','c:1'],[A,B,C]=members
const cases=['normal','before-any-ack','after-all-ack-before-finish','legacy-negative-control','lost-ack-after','drop-before','persistent-partition','timeout-after','source-restart','receiver-restart','crash-after-claim','crash-after-receipt','expiry-owner','concurrent-claims','wrong-ack-and-intent','atomic-init-abort','atomic-claim-abort','atomic-settle-abort','atomic-activation-abort','concurrent-finish','activation-replay-after-restart','old-bootstrap-vs-new-intent','wall-partition-recovery','wall-empty-resume']
const is=(r,...xs)=>need(xs.includes(r.status),'unexpected '+JSON.stringify(r))
async function fails(p,match){try{await p}catch(e){need(!match||e.message.includes(match),e.message);return}throw Error('expected failure')}
async function until(fn){const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeBootstrapPlan=()=>({schema:'dsh-hindsight-tuner/group-bootstrap-plan@1',cases:[...cases],members,gross,net,scope:'actual process and HTTP schedules, atomic initial-intent setup and activation; one explicit legacy-mode negative control; no model'})
async function fixture(id){
 const wall=id.startsWith('wall-'),legacy=id==='legacy-negative-control',dir=mkdtempSync(join(tmpdir(),'group-bootstrap-')),path=join(dir,'source.sqlite'),namespace='fixture-v27',keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={crashes:0,events:[],path,keys}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const source=()=>start('group-authority',path,JSON.stringify(keys)),driver=()=>start('group-dispatcher',path,JSON.stringify(keys))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not hard death');f.crashes++}
 f.restart=async m=>{if(m==='source'){await f.kill(f.a);f.a=await source()}else if(m==='driver'){await f.kill(f.d);f.d=await driver()}else{await f.kill(sinks.get(m));sinks.set(m,await start('group-receiver',paths.get(m),keys[m]))}}
 f.call=(...args)=>f.a.call(...args)
 f.send=(m,op,msg,opts)=>remoteHttp(sinks.get(m).url,op,msg,opts)
 f.audit=m=>f.send(m,'audit')
 f.opts=(m,extra={})=>({intent:f.intent,member:m,owner:'driver',url:sinks.get(m).url,timeout:2000,...extra})
 f.step=(m,extra={},w=f.d)=>w.call('dispatchFenceOnce',f.opts(m,extra))
 f.claim=(m,owner='owner',intent=f.intent)=>f.call('claimFence',intent,m,owner)
 f.settle=(m,l,ack,owner=l.owner,intent=f.intent)=>f.call('settleFence',intent,m,owner,l.id,ack)
 f.status=async m=>(await f.call('fenceStatus',f.intent.epoch)).rows.find(r=>r.member===m)
 f.ready=async m=>{const s=await f.call('fenceStatus',f.intent.epoch),q=s.rows.find(r=>r.member===m);await f.call('advanceFenceClock',Math.max(0,(q.lease?q.lease.expiresAt+800:q.nextAt)-s.now))}
 f.finish=(expected=f.intent)=>f.call('finishGroup',expected)
 f.ack=async(...ids)=>{for(const m of ids)is(await f.step(m),'acked')}
 f.enqueue=async()=>{const session=randomUUID(),r=await f.call('read',session),v=await f.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(v,'committed');f.commitId=v.commitId}
 f.sql=sql=>{const db=new DatabaseSync(path);try{db.exec(sql)}finally{db.close()}}
 f.counts=()=>{const db=new DatabaseSync(path);try{return Object.fromEntries(['reads','commits','group_outbox','group_requirements','group_fence_queue'].map(t=>[t,db.prepare('SELECT count(*) AS n FROM '+t).get().n]))}finally{db.close()}}
 f.blocked=async(label,missing)=>{
   const s=await f.call('groupStatus'),pending=await f.call('resumeGroup')
   need(s.epoch===1&&s.activeEpoch===null&&s.bootstrap==='pending'&&s.aggregate==='bootstrapping'&&s.pending?.required===3&&digest(pending.missing)===digest(missing),'bad pending bootstrap')
   await fails(f.call('read','blocked'),'initial bootstrap pending');await fails(f.call('read','archive','archive',1),'initial bootstrap pending')
   const receipt={id:'not-issued',session:'blocked',purpose:'current',epoch:1,sourceHash:digest(gross)}
   const r=await f.call('commit',{session:'blocked',requestId:'req',receipt,result:resolveRevenue(gross)});need(r.reason==='bootstrap-pending','commit did not block')
   need(!await f.call('current')&&(await f.call('claimGroup',A,'blocked')).status==='idle','permit exposed')
   await fails(f.call('prepareGroup',gross),'initial bootstrap pending');await fails(f.call('prepareGroup',net,[A,B]),'initial bootstrap pending')
   const q=f.counts();need(q.reads===0&&q.commits===0&&q.group_outbox===0&&q.group_requirements===3&&q.group_fence_queue===3,'partial publication rows')
   const views={}
   for(const m of members){const v=await f.audit(m);need(!v.current&&!v.effects&&!v.duplicateEffects,'effect before activation');views[m]={epoch:v.epoch,phase:v.phase,effects:v.effects}}
   f.events.push({label,activeEpoch:null,missing:[...missing],views})
 }
 f.activated=async(label,deliver=true)=>{
   const s=await f.call('groupStatus');need(s.bootstrap==='active'&&s.activeEpoch===1&&s.pending===null&&await f.call('bootstrapGroup')===null,'activation not durable')
   if(deliver){await f.enqueue();for(const m of members)is(await f.d.call('dispatchGroupOnce',{member:m,owner:'delivery',url:sinks.get(m).url}),'delivered')}
   const views={}
   for(const m of members){const v=await f.audit(m);need(v.epoch===1&&!!v.current===deliver&&v.effects===Number(deliver)&&v.duplicateEffects===0,'post-activation control failed');if(v.current)need(digest(v.current.result)===digest(resolveRevenue(gross)),'incorrect result');views[m]={epoch:v.epoch,phase:v.phase,effects:v.effects}}
   f.events.push({label,activeEpoch:1,missing:[],views})
 }
 try{
   const cfg={namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:wall?'wall':'manual',leaseMs:wall?10000:1000},...(legacy?{}:{bootstrap:'managed'})}
   if(id==='atomic-init-abort'){
     const bad={...cfg,keys:{...keys,[B]:keys[A]}}
     await fails(Promise.resolve().then(()=>initializeAuthority(path,gross,{group:bad})),'distinct')
     const db=new DatabaseSync(path);try{need(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type IN ('table','trigger')").get().n===0,'partial initialized schema')}finally{db.close()}
   }
   initializeAuthority(path,gross,{group:cfg})
   f.a=await source();f.d=await driver();f.d2=await driver()
   for(const m of members){const p=join(dir,m.replace(':','-')+'.sqlite');initializeGroupReceiver(p,{namespace,member:m,key:keys[m],managed:true});paths.set(m,p);sinks.set(m,await start('group-receiver',p,keys[m]))}
   need(new Set([f.a.pid,f.d.pid,f.d2.pid,...[...sinks.values()].map(w=>w.pid)]).size===6,'process separation')
   if(!legacy){const p=await f.call('bootstrapGroup');f.intent=p.intent;need(digest(p.missing)===digest(members)&&digest(await f.call('resumeGroup'))===digest(p),'initial intent not persisted');await f.blocked('before-ACK',members)}
   return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture(id)
 try{
   if(id==='legacy-negative-control'){
     // V26 mode really permits enqueue without initial fences. No current receiver effect.
     await f.enqueue();need((await f.call('groupStatus')).outbox.length===3,'negative control did not enqueue')
     for(const m of members)need(!(await f.audit(m)).current,'unexpected effect without fence')
     return {id,legacyEnqueueBeforeActivation:1,crashes:0,events:[],rows:[]}
   }
   let done=false
   switch(id){
     case 'before-any-ack':is(await f.finish(),'pending');break
     case 'after-all-ack-before-finish':await f.ack(...members);await f.blocked('all ACKs but no activation',[]);break
     case 'lost-ack-after':case 'drop-before':case 'persistent-partition':case 'timeout-after':case 'source-restart':case 'receiver-restart':{
       const before=['drop-before','persistent-partition'].includes(id),fault=before?'drop-before':id==='timeout-after'?'hold-after':'drop-after'
       is(await f.step(C,{fault,timeout:id==='timeout-after'?1000:2000}),'retry');await f.ack(A,B);await f.blocked('same pending, different receiver phase',[C])
       need((await f.audit(C)).phase===(before?'fresh':'prepared'),'wrong loss arm')
       if(id==='source-restart')await f.restart('source')
       if(id==='receiver-restart')await f.restart(C)
       if(id==='lost-ack-after'||id==='drop-before')await f.restart('driver')
       if(id==='persistent-partition')for(let n=0;n<5;n++){await f.ready(C);is(await f.step(C,{fault:'drop-before'}),'retry');is(await f.finish(),'pending')}
       await f.ready(C);const v=await f.step(C);is(v,'acked');need(v.receiver===(before?'fenced':'idempotent'),'incorrect replay')
       need((await f.status(A)).claims===1&&(await f.status(B)).claims===1,'replayed ACKed member');break
     }
     case 'crash-after-claim':case 'crash-after-receipt':{
       const receipt=id==='crash-after-receipt',p=f.step(C,{holdAt:receipt?'receipt':'claimed'}).catch(e=>e.message);await until(()=>f.d.held.includes(receipt?'receipt':'claimed'));await f.restart('driver');need((await p).includes('exited'),'not hard failure')
       await f.ack(A,B);await f.blocked('coordinator death',[C]);await f.ready(C);const r=await f.step(C);is(r,'acked');need(r.receiver===(receipt?'idempotent':'fenced'),'replay mismatch');break
     }
     case 'expiry-owner':case 'wrong-ack-and-intent':case 'atomic-settle-abort':{
       const a=await f.claim(A),b=await f.claim(B);is(a,'claimed');is(b,'claimed');const ar=await f.send(A,'fence',a.message),br=await f.send(B,'fence',b.message)
       if(id==='expiry-owner'){is(await f.settle(A,a.lease,ar.ack,'wrong'),'rejected');await f.ready(A);is(await f.settle(A,a.lease,ar.ack),'rejected');is(await f.settle(B,b.lease,br.ack),'rejected');await f.ack(A,B)}
       else{
         if(id==='wrong-ack-and-intent'){
           is(await f.settle(A,a.lease,br.ack),'rejected');is(await f.settle(A,a.lease,sign(f.keys[A],'group-fence-ack',{...ar.ack.body,token:'wrong'})),'rejected');is(await f.finish({...f.intent,token:'wrong'}),'rejected')
           await fails(f.call('ackGroupFence',ar.ack),'requires lease');is(await f.call('finishGroup'),'rejected')
         }
         if(id==='atomic-settle-abort'){f.sql("CREATE TRIGGER abort_settle BEFORE UPDATE ON group_fence_attempts WHEN NEW.outcome='acked' BEGIN SELECT RAISE(ABORT,'injected settle'); END");await fails(f.settle(A,a.lease,ar.ack),'injected settle');need(!(await f.status(A)).acked&&(await f.status(A)).lease,'partial ACK');f.sql('DROP TRIGGER abort_settle')}
         is(await f.settle(A,a.lease,ar.ack),'acked');is(await f.settle(B,b.lease,br.ack),'acked')
       }break
     }
     case 'concurrent-claims':{
       const [a,b,c]=await Promise.all([f.d.call('claimFence',f.intent,A,'a'),f.d2.call('claimFence',f.intent,A,'b'),f.d2.call('claimFence',f.intent,B,'b')]);need([a.status,b.status].sort().join(',')==='busy,claimed','same member competition');is(c,'claimed')
       for(const [m,x] of [[A,a.status==='claimed'?a:b],[B,c]])is(await f.settle(m,x.lease,(await f.send(m,'fence',x.message)).ack),'acked')
       break
     }
     case 'atomic-claim-abort':{
       f.sql("CREATE TRIGGER abort_claim BEFORE UPDATE ON group_fence_queue WHEN NEW.claims>OLD.claims BEGIN SELECT RAISE(ABORT,'injected claim'); END");await fails(f.claim(A),'injected claim');need((await f.status(A)).claims===0&&(await f.status(A)).attempts.length===0,'partial claim');f.sql('DROP TRIGGER abort_claim');break
     }
     case 'atomic-activation-abort':{
       await f.ack(...members);f.sql("CREATE TRIGGER abort_activate BEFORE DELETE ON group_intent BEGIN SELECT RAISE(ABORT,'injected activate'); END")
       await fails(f.finish(),'injected activate');await f.blocked('rolled back activation after marker update',[]);f.sql('DROP TRIGGER abort_activate');break
     }
     case 'concurrent-finish':{
       await f.ack(...members);const [x,y]=await Promise.all([f.d.call('finishGroup',f.intent),f.d2.call('finishGroup',f.intent)]);need([x.status,y.status].sort().join(',')==='activated,already-activated','non-atomic activation');await f.activated('competing finish');done=true;break
     }
     case 'activation-replay-after-restart':{
       await f.ack(...members);is(await f.finish(),'activated');await f.restart('source');is(await f.finish(),'already-activated');await f.activated('restart after activation');done=true;break
     }
     case 'old-bootstrap-vs-new-intent':{
       const old=f.intent;await f.ack(...members);is(await f.finish(),'activated');await f.activated('first activation')
       const p=await f.call('prepareGroup',net);f.intent=p.intent;is(await f.finish(old),'already-activated');is(await f.claim(A,'owner',old),'rejected');need((await f.call('resumeGroup')).intent.epoch===2,'old driver finished new intent')
       await f.ack(...members);is(await f.finish(),'published');need((await f.call('groupStatus')).activeEpoch===2,'new publish lost');for(const m of members)need(!(await f.audit(m)).current,'stale current after publish');done=true;break
     }
     case 'wall-partition-recovery':{
       const r=await f.d.call('dispatchFenceLoop',f.intent,members.map(m=>f.opts(m,m===C?{fault:'drop-before'}:{})),{maxSteps:2,maxBackoffWaitMs:300});is(r.publication,'pending');await f.blocked('wall bounded partition',[C])
       const w=await f.d2.call('dispatchFenceLoop',f.intent,[f.opts(C)],{maxSteps:5,maxBackoffWaitMs:2000});is(w.publication,'activated');await f.activated('wall auto activation');done=true;break
     }
     case 'wall-empty-resume':{
       await f.ack(...members);await f.restart('source');await f.blocked('all ACKs durable, restarted',[])
       const x=await f.d.call('dispatchFenceLoop',f.intent,[],{maxSteps:1,maxBackoffWaitMs:0});is(x.publication,'activated');need(x.results.length===0,'empty resume sent work');await f.activated('empty resume');done=true;break
     }
   }
   if(!done){const p=await f.call('resumeGroup');await f.ack(...p.missing);await f.blocked('pre-activate all ACKs',[]);is(await f.finish(),'activated');await f.activated('positive post-activation delivery')}
   const rows=(await f.call('fenceStatus',1)).rows.map(r=>{need(r.acked&&!r.lease&&r.claims===r.attempts.length&&r.attempts.filter(a=>a.outcome==='acked').length===1,'invalid final journal');return {member:r.member,claims:r.claims,outcomes:r.attempts.map(x=>x.outcome)}})
   return {id,legacyEnqueueBeforeActivation:0,crashes:f.crashes,events:f.events,rows}
 }finally{await f.cleanup()}
}
export async function runBootstrapProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 return {schema:'dsh-hindsight-tuner/group-bootstrap-result@1',planHash:digest(freezeBootstrapPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:rows.reduce((n,r)=>n+r.crashes,0),legacyEarlyEnqueues:rows.reduce((n,r)=>n+r.legacyEnqueueBeforeActivation,0),managedEarlyEnqueues:0,managedPreActivationEffects:0}}
}
