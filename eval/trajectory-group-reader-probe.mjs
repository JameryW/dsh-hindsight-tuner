/** V28 fixed real independent-process observation schedules. Comparators use
 * unvalidated receiver audit only; authority current is the definition of
 * publishable current, not a claim that old committed values disappeared. */
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {readVerifiedGroup} from './trajectory-group-reader.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),A='a:1',B='b:1',B2='b:2',members=[A,B]
const cases=['stable','before-bootstrap','all-acks-before-activation','no-effect','lost-delivery-ack','read-drop-before','read-drop-after','read-timeout','authority-dead','receiver-dead','source-restart','receiver-restart','pending-before-fence','pending-after-observation','advanced-after-observation','same-value-new-epoch','wrong-member','replayed-nonce','tampered-mac','wrong-signed-binding','retired-generation','sealed-destination','corrupt-authority-reply','later-update-after-validation']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
export const freezeGroupReaderPlan=()=>({schema:'dsh-hindsight-tuner/group-reader-plan@1',cases:[...cases],members,gross,net,scope:'actual independent SQLite/HTTP/process observation schedules; current only at authority validation; no model'})
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'group-reader-')),path=join(dir,'authority.sqlite'),namespace='fixture-v28',keys=Object.fromEntries([...members,B2].map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={crashes:0,reads:[],rawUnsafe:0,keys}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const source=()=>start('group-authority',path,JSON.stringify(keys)),driver=()=>start('group-dispatcher',path,JSON.stringify(keys))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not hard death');f.crashes++}
 f.add=async m=>{const p=join(dir,m.replace(':','-')+'.sqlite');initializeGroupReceiver(p,{namespace,member:m,key:keys[m],managed:true});paths.set(m,p);sinks.set(m,await start('group-receiver',p,keys[m]))}
 f.restart=async m=>{if(m==='source'){await f.kill(f.a);f.a=await source()}else{await f.kill(sinks.get(m));sinks.set(m,await start('group-receiver',paths.get(m),keys[m]))}}
 f.killReceiver=m=>f.kill(sinks.get(m))
 f.call=(...args)=>f.a.call(...args)
 f.send=(m,op,msg,opts)=>remoteHttp(sinks.get(m).url,op,msg,opts)
 f.audit=m=>f.send(m,'audit')
 f.adapter={validateGroupRead:(...args)=>f.call('validateGroupRead',...args)}
 f.proof=async(m,nonce=randomUUID())=>{const challenge={member:m,nonce},r=await f.send(m,'readCurrent',challenge);is(r,'observed');return {challenge,proof:r.proof}}
 f.read=async(label,m=A,{expected='verified',via=m,adapter=f.adapter,fault=null,timeout=2000,reason=null,epoch=1}={})=>{
   const v=await readVerifiedGroup(adapter,{member:m,url:sinks.get(via).url,fault,timeout});is(v,expected)
   if(expected==='verified'){need(v.binding.member===m&&v.binding.epoch===epoch&&v.scope==='authority-observation'&&digest(v.result)===v.binding.resultHash,'bad verified binding')}
   else{need(!Object.hasOwn(v,'result')&&!Object.hasOwn(v,'binding')&&!Object.hasOwn(v,'proof'),'blocked read leaked current');if(reason)need(v.reason===reason,'wrong blocked reason '+v.reason)}
   f.reads.push({label,member:m,status:v.status,...(v.status==='verified'?{epoch:v.binding.epoch}:{reason:v.reason})});return v
 }
 f.fences=async intent=>{for(const m of (await f.call('resumeGroup')).missing){is(await f.d.call('dispatchFenceOnce',{intent,member:m,url:sinks.get(m).url,owner:'fence'}),'acked')}}
 f.activate=async()=>{const p=await f.call('bootstrapGroup');await f.fences(p.intent);is(await f.call('finishGroup',p.intent),'activated')}
 f.enqueue=async()=>{const session=randomUUID(),r=await f.call('read',session),v=await f.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(v,'committed');f.commitId=v.commitId}
 f.step=(m,faults={})=>f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery',faults})
 f.advance=async(source,next=null)=>{const p=await f.call('prepareGroup',source,next);await f.fences(p.intent);is(await f.call('finishGroup',p.intent),'published')}
 f.snapshot=async()=>({authority:await f.call('groupStatus'),a:await f.audit(A),b:await f.audit(B)})
 f.raw=async m=>{const v=await f.audit(m);need(v.current&&!(await f.call('current')),'negative control did not expose raw old result during pending');f.rawUnsafe++}
 try{
   initializeAuthority(path,gross,{group:{namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed'}})
   f.a=await source();f.d=await driver();await f.add(A);await f.add(B);need(new Set([f.a.pid,f.d.pid,...[...sinks.values()].map(w=>w.pid)]).size===4,'process separation')
   return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture()
 try{
   const blocked={expected:'blocked'}
   if(id==='before-bootstrap'||id==='all-acks-before-activation'){
     if(id.startsWith('all-')){const p=await f.call('bootstrapGroup');await f.fences(p.intent)}
     await f.read('not active',A,{...blocked,reason:'no-receiver-proof'})
     need((await f.call('groupStatus')).activeEpoch===null,'premature activation')
     await f.activate();await f.enqueue();is(await f.step(A),'delivered');await f.read('positive after activation')
   }else{
     await f.activate();await f.enqueue()
     if(id==='no-effect'){await f.read('source commit without receiver effect',A,{...blocked,reason:'no-receiver-proof'});is(await f.step(A),'delivered')}
     else if(id==='lost-delivery-ack'){is(await f.step(A,{dispatch:'drop-after'}),'retry');need((await f.call('groupStatus')).outbox.find(r=>r.member===A).status==='pending','lost ACK control');const before=await f.snapshot();await f.read('effect observed despite missing delivery ACK');need(digest(before)===digest(await f.snapshot()),'read settled missing ACK')}
     else if(id==='sealed-destination'){
       for(let n=0;n<3;n++){is(await f.step(A,{dispatch:'drop-before'}),'retry');const q=await f.call('groupDispatchStatus',f.commitId,A);await f.call('advanceGroupClock',q.nextAt-q.now)}
       is(await f.step(A),'exhausted');await f.read('sealed destination',A,{...blocked,reason:'no-receiver-proof'});is(await f.step(B),'delivered');await f.read('healthy peer',B)
       return {id,crashes:f.crashes,reads:f.reads,rawUnsafe:f.rawUnsafe}
     }else is(await f.step(A),'delivered')
     switch(id){
       case 'stable':{const before=await f.snapshot();const [v,w]=await Promise.all([f.read('read one'),f.read('read two')]);need(v.nonce!==w.nonce&&digest(before)===digest(await f.snapshot()),'non-fresh challenge or mutation');break}
       case 'read-drop-before':case 'read-drop-after':case 'read-timeout':await f.read('transport loss',A,{...blocked,reason:'receiver-unavailable',fault:id==='read-drop-before'?'drop-before':id==='read-drop-after'?'drop-after':'hold-after',timeout:id==='read-timeout'?500:2000});await f.read('retry fresh');break
       case 'authority-dead':await f.kill(f.a);await f.read('source unavailable',A,{...blocked,reason:'authority-unavailable'});break
       case 'receiver-dead':await f.killReceiver(A);await f.read('receiver unavailable',A,{...blocked,reason:'receiver-unavailable'});break
       case 'source-restart':await f.restart('source');await f.read('after source restart');break
       case 'receiver-restart':await f.restart(A);await f.read('after receiver restart');break
       case 'pending-before-fence':await f.call('prepareGroup',net);await f.raw(A);await f.read('old effect while authority fencing',A,{...blocked,reason:'authority-refused'});break
       case 'pending-after-observation':case 'advanced-after-observation':case 'same-value-new-epoch':{
         const adapter={validateGroupRead:async(c,p)=>{
           if(id==='pending-after-observation'){await f.call('prepareGroup',net);await f.raw(A)}
           else{await f.advance(id==='same-value-new-epoch'?gross:net);await f.enqueue();is(await f.step(A),'delivered');if(id==='same-value-new-epoch')need(digest((await f.call('current')).result)===p.body.delivery.resultHash,'same-result negative control differs')}
           return f.adapter.validateGroupRead(c,p)
         }}
         await f.read('delayed validation',A,{...blocked,reason:'authority-refused',adapter})
         if(id!=='pending-after-observation')await f.read('new epoch positive',A,{epoch:2})
         break
       }
       case 'wrong-member':await f.read('misrouted request',B,{...blocked,via:A,reason:'no-receiver-proof'});break
       case 'replayed-nonce':case 'tampered-mac':case 'wrong-signed-binding':{
         const {challenge,proof}=await f.proof(A)
         const candidate=id==='replayed-nonce'?proof:id==='tampered-mac'?{...proof,mac:'0'.repeat(64)}:sign(f.keys[A],'group-read-proof',{...proof.body,delivery:{...proof.body.delivery,commitId:'different'}})
         const r=await f.call('validateGroupRead',id==='replayed-nonce'?{...challenge,nonce:randomUUID()}:challenge,candidate)
         is(r,'rejected');need(!r.result&&!r.binding,'rejected proof exposed result');f.reads.push({label:'direct authority negative',member:A,status:'blocked',reason:r.reason})
         await f.read('fresh positive');break
       }
       case 'retired-generation':{
         is(await f.step(B),'delivered');const old=await f.proof(B);await f.advance(net,[A]);await f.add(B2);await f.advance(gross,[A,B2]);await f.enqueue();is(await f.step(B2),'delivered')
         is(await f.call('validateGroupRead',old.challenge,old.proof),'rejected')
         await f.read('retired member',B,{...blocked,reason:'no-receiver-proof'});await f.read('new generation',B2,{epoch:3});break
       }
       case 'corrupt-authority-reply':await f.read('mismatched result hash',A,{...blocked,reason:'invalid-authority-response',adapter:{validateGroupRead:async(...args)=>({...await f.adapter.validateGroupRead(...args),result:{not:'the result'}})}});await f.read('valid response');break
       case 'later-update-after-validation':{
         const adapter={validateGroupRead:async(...args)=>{const v=await f.adapter.validateGroupRead(...args);is(v,'verified');await f.advance(net);return v}}
         await f.read('historical observation only',A,{adapter});need(!await f.call('current'),'update did not occur');await f.read('next read cannot reuse proof',A,{...blocked,reason:'no-receiver-proof'});break
       }
       default: if(id!=='lost-delivery-ack')await f.read('positive current')
     }
   }
   return {id,crashes:f.crashes,reads:f.reads,rawUnsafe:f.rawUnsafe}
 }finally{await f.cleanup()}
}
export async function runGroupReaderProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const reads=rows.flatMap(r=>r.reads)
 return {schema:'dsh-hindsight-tuner/group-reader-result@1',planHash:digest(freezeGroupReaderPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:rows.reduce((n,r)=>n+r.crashes,0),verified:reads.filter(r=>r.status==='verified').length,blocked:reads.filter(r=>r.status==='blocked').length,rawUnsafe:rows.reduce((n,r)=>n+r.rawUnsafe,0),blockedResultLeaks:0}}
}
