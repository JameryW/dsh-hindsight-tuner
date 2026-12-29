/** V29 actual backups/restores, independent SQLite files and subprocesses.
 * Explicitly keep the witness outside the source/receiver restore set. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,copyFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {initializeGroupWitness,openGroupWitness} from './trajectory-group-witness.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {readVerifiedGroup} from './trajectory-group-reader.mjs'
import {readWitnessedGroup,witnessGroupCheckpoint} from './trajectory-witnessed-reader.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),A='a:1',B='b:1',members=[A,B]
const cases=['stable-cross-member','checkpoint-before-commit','rollback-source-only','rollback-source-and-receivers','same-epoch-commit-fork','same-epoch-token-fork','higher-epoch-fork','checkpoint-no-delivery','unwitnessed-publication-control','restored-witness-control','source-restart','witness-restart','witness-dead','witness-absent','wrong-witness-pin','competing-records','delayed-old-read-cas','lost-witness-reply','crash-before-witness-record','pending-checkpoint','legitimate-epoch-jump','no-commit-regression','witness-atomic-abort','post-validation-update']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeWitnessPlan=()=>({schema:'dsh-hindsight-tuner/group-witness-plan@1',cases:[...cases],members,gross,net,scope:'actual SQLite backups and restores, independent witness and authority processes; trusted witness must survive restore; explicit checkpoint or witnessed read; no model'})
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'group-witness-')),path=join(dir,'source.sqlite'),wp=join(dir,'witness.sqlite'),pin={id:randomUUID(),namespace:'fixture-v29'},keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={crashes:0,events:[],weakAccepted:0,limitAccepted:0,restores:0,pin}
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const source=()=>start('group-authority',path,JSON.stringify(keys)),driver=()=>start('group-dispatcher',path,JSON.stringify(keys)),witness=()=>start('group-witness',wp,JSON.stringify(pin))
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not hard death');f.crashes++}
 f.restart=async role=>{if(role==='witness'){await f.kill(f.w);f.w=await witness()}else{await f.kill(f.a);f.a=await source()}}
 f.call=(...args)=>f.a.call(...args)
 f.send=(m,op,msg,opts)=>remoteHttp(sinks.get(m).url,op,msg,opts)
 f.opts=(m=A)=>({member:m,url:sinks.get(m).url,timeout:2000})
 f.authority={validateGroupRead:(...args)=>f.call('validateGroupRead',...args),observeGroupCheckpoint:(...args)=>f.call('observeGroupCheckpoint',...args)}
 f.anchor={head:()=>f.w.call('head'),record:(...args)=>f.w.call('record',...args)}
 f.head=async()=>(await f.anchor.head()).checkpoint
 f.checkpoint=async(label,expected='witnessed',anchor=f.anchor,authority=f.authority)=>{const v=await witnessGroupCheckpoint(authority,anchor,pin);is(v,expected);f.events.push({label,kind:'checkpoint',status:v.status,...(v.checkpoint?{epoch:v.checkpoint.epoch,commit:!!v.checkpoint.commit}:{reason:v.reason})});return v}
 f.read=async(label,{member=A,expected='verified',epoch=null,reason=null,anchor=f.anchor,authority=f.authority,overridePin=pin,weak=false}={})=>{
   const v=weak?await readVerifiedGroup(authority,f.opts(member)):await readWitnessedGroup(authority,anchor,overridePin,f.opts(member))
   is(v,expected)
   if(expected==='verified'){need(v.binding.member===member&&(!epoch||v.binding.epoch===epoch)&&digest(v.result)===v.binding.resultHash&&v.scope===(weak?'authority-observation':'witnessed-authority-observation'),'bad observation')}
   else{need(!Object.hasOwn(v,'result')&&!Object.hasOwn(v,'binding')&&!Object.hasOwn(v,'proof'),'blocked result leaked');if(reason)need(v.reason===reason,'wrong reason '+v.reason)}
   f.events.push({label,kind:weak?'v28':'v29',status:v.status,...(v.binding?{epoch:v.binding.epoch}:{reason:v.reason})});return v
 }
 f.fences=async p=>{for(const m of (await f.call('resumeGroup')).missing)is(await f.d.call('dispatchFenceOnce',{intent:p,member:m,url:sinks.get(m).url,owner:'fence'}),'acked')}
 f.advance=async source=>{const {intent}=await f.call('prepareGroup',source);await f.fences(intent);is(await f.call('finishGroup',intent),'published')}
 f.enqueue=async()=>{const session=randomUUID(),r=await f.call('read',session),v=await f.call('commit',{session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)});is(v,'committed');for(const m of members)is(await f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery'}),'delivered')}
 const files=()=>[path,...members.map(m=>paths.get(m))]
 const back=(p,label)=>{const dest=p+'.'+label+'.backup',db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+dest.replaceAll("'","''")+"'")}finally{db.close()}}
 f.backup=(label,withWitness=false)=>{for(const p of files())back(p,label);if(withWitness)back(wp,label)}
 const restore=(p,label)=>{for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label+'.backup',p)}
 f.restore=async(label,{sourceOnly=false,withWitness=false}={})=>{
   await f.a.close();await f.d.close()
   if(!sourceOnly)for(const w of sinks.values())await w.close()
   if(withWitness)await f.w.close()
   restore(path,label);if(!sourceOnly)for(const p of paths.values())restore(p,label);if(withWitness)restore(wp,label)
   f.a=await source();f.d=await driver()
   if(!sourceOnly)for(const [m,p] of paths)sinks.set(m,await start('group-receiver',p,keys[m]))
   if(withWitness)f.w=await witness()
   f.restores++
 }
 f.recoverWitness=async()=>{f.w=await witness()}
 f.removeWitness=async()=>{await f.w.close();for(const suffix of ['','-wal','-shm'])rmSync(wp+suffix,{force:true});let failed=false;try{openGroupWitness(wp,pin).close()}catch{failed=true}need(failed&&!existsSync(wp),'missing witness auto-created')}
 f.abort=()=>{const db=new DatabaseSync(wp);try{db.exec("CREATE TRIGGER abort_witness BEFORE UPDATE ON witness BEGIN SELECT RAISE(ABORT,'injected witness'); END")}finally{db.close()}}
 f.clearAbort=()=>{const db=new DatabaseSync(wp);try{db.exec('DROP TRIGGER abort_witness')}finally{db.close()}}
 try{
   initializeAuthority(path,gross,{group:{namespace:pin.namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed'}})
   initializeGroupWitness(wp,pin);f.a=await source();f.d=await driver();f.w=await witness()
   for(const m of members){const p=join(dir,m.replace(':','-')+'.sqlite');paths.set(m,p);initializeGroupReceiver(p,{namespace:pin.namespace,member:m,key:keys[m],managed:true});sinks.set(m,await start('group-receiver',p,keys[m]))}
   need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values()].map(w=>w.pid)]).size===5,'independent processes')
   const p=await f.call('bootstrapGroup');await f.fences(p.intent);is(await f.call('finishGroup',p.intent),'activated')
   return f
 }catch(e){await f.cleanup();throw e}
}
async function runCase(id){
 const f=await fixture(),blocked={expected:'blocked'}
 try{
   if(id==='checkpoint-before-commit'||id==='same-epoch-commit-fork'||id==='no-commit-regression'){
     await f.checkpoint('active epoch before any effect');need((await f.head()).commit===null,'checkpoint already committed');f.backup('empty')
   }
   await f.enqueue();await f.read('initial witnessed read',{epoch:1});f.backup('old',id==='restored-witness-control')
   switch(id){
     case 'stable-cross-member':{const before=await f.head();await f.read('same commit other member',{member:B,epoch:1});need(digest(before)===digest(await f.head()),'member-specific checkpoint');break}
     case 'checkpoint-before-commit':need((await f.head()).commit!==null,'commit did not pin');break
     case 'rollback-source-only':await f.advance(net);await f.enqueue();await f.read('higher epoch',{epoch:2});await f.restore('old',{sourceOnly:true});await f.read('source restored, receiver still new',{...blocked,reason:'authority-refused'});break
     case 'rollback-source-and-receivers':await f.advance(net);await f.enqueue();await f.read('higher epoch',{epoch:2});f.backup('new');await f.restore('old');await f.read('V28 accepts valid historical pair',{weak:true,epoch:1});f.weakAccepted++;await f.read('V29 refuses same pair',{...blocked,reason:'authority-refused'});await f.restore('new');await f.read('restore correct checkpoint recovers',{epoch:2});break
     case 'same-epoch-commit-fork':await f.restore('empty');await f.enqueue();await f.read('V28 same epoch fork',{weak:true,epoch:1});f.weakAccepted++;await f.read('pinned commit differs',{...blocked,reason:'authority-refused'});break
     case 'same-epoch-token-fork':case 'higher-epoch-fork':{
       await f.advance(net);await f.enqueue();await f.read('witness original epoch 2',{epoch:2});await f.restore('old');await f.advance(net);await f.enqueue()
       if(id==='higher-epoch-fork'){await f.advance(gross);await f.enqueue()}
       await f.read('V28 accepts rebuilt history',{weak:true,epoch:id==='higher-epoch-fork'?3:2});f.weakAccepted++
       await f.read('ancestry of last witnessed epoch differs',{...blocked,reason:'authority-refused'});break
     }
     case 'checkpoint-no-delivery':await f.advance(net);await f.checkpoint('observe published epoch without commit');need((await f.head()).epoch===2&&(await f.head()).commit===null,'publication not pinned');await f.restore('old');await f.read('V28 exposes old pair',{weak:true,epoch:1});f.weakAccepted++;await f.read('checkpoint blocks old pair',{...blocked,reason:'authority-refused'});break
     case 'unwitnessed-publication-control':await f.advance(net);await f.enqueue();await f.read('new epoch only through V28',{weak:true,epoch:2});await f.restore('old');await f.read('V29 cannot know unwitnessed publication',{epoch:1});f.limitAccepted++;break
     case 'restored-witness-control':await f.advance(net);await f.enqueue();await f.read('higher epoch',{epoch:2});await f.restore('old',{withWitness:true});await f.read('independent anchor also restored: outside guarantee',{epoch:1});f.limitAccepted++;break
     case 'source-restart':await f.restart('source');await f.read('after source hard restart',{epoch:1});break
     case 'witness-restart':await f.restart('witness');await f.read('after witness hard restart',{epoch:1});break
     case 'witness-dead':await f.kill(f.w);await f.read('witness partition',{...blocked,reason:'witness-unavailable'});await f.recoverWitness();await f.read('recover same witness',{epoch:1});break
     case 'witness-absent':await f.removeWitness();await f.read('missing witness no fallback',{...blocked,reason:'witness-unavailable'});break
     case 'wrong-witness-pin':await f.read('wrong witness identity',{...blocked,reason:'witness-unavailable',overridePin:{...f.pin,id:'other'}});break
     case 'competing-records':{
       await f.advance(net);await f.enqueue()
       let arrivals=0,release;const barrier=new Promise(ok=>release=ok)
       const anchor={head:f.anchor.head,record:async(...args)=>{if(++arrivals===2)release();await Promise.race([barrier,new Promise((_,no)=>{const t=setTimeout(()=>no(Error('barrier timeout')),5000);t.unref?.()})]);return f.anchor.record(...args)}}
       const vs=await Promise.all(members.map(member=>readWitnessedGroup(f.authority,anchor,f.pin,f.opts(member))))
       need(vs.map(v=>v.status).sort().join(',')==='blocked,verified','competing CAS not serialized')
       for(const v of vs){need(v.status!=='blocked'||!Object.hasOwn(v,'result'),'conflict leaked result');f.events.push({label:'competing records',kind:'v29',status:v.status,...(v.binding?{epoch:v.binding.epoch}:{reason:v.reason})})}
       await f.read('fresh retry',{epoch:2});break
     }
     case 'delayed-old-read-cas':{
       const anchor={head:f.anchor.head,record:async(...args)=>{await f.advance(net);await f.checkpoint('new active checkpoint');return f.anchor.record(...args)}}
       await f.read('old verified read delayed before witness CAS',{...blocked,reason:'witness-refused',anchor});await f.enqueue();await f.read('new read',{epoch:2});break
     }
     case 'lost-witness-reply':case 'crash-before-witness-record':{
       await f.advance(net);await f.enqueue();const after=id==='lost-witness-reply',which=after?'after':'before'
       const anchor={head:f.anchor.head,record:(...args)=>f.w.call('recordHold',which,...args)}
       const read=f.read('witness writer died around commit',{...blocked,reason:'witness-unavailable',anchor});await wait(()=>f.w.held.includes('witness-'+which+'-record'));await f.kill(f.w);await read;await f.recoverWitness()
       need((await f.head()).epoch===(after?2:1),'durability point mismatch')
       await f.restore('old')
       if(after)await f.read('lost reply still pinned',{...blocked,reason:'authority-refused'})
       else{await f.read('unrecorded advancement is outside guarantee',{epoch:1});f.limitAccepted++}
       break
     }
     case 'pending-checkpoint':await f.call('prepareGroup',net);await f.checkpoint('pending publication cannot anchor','blocked');need((await f.head()).epoch===1,'pending epoch witnessed');await f.read('pending read',{...blocked,reason:'authority-refused'});break
     case 'legitimate-epoch-jump':await f.advance(net);await f.advance(gross);await f.enqueue();await f.read('epoch 3 preserves witnessed ancestry',{epoch:3});break
     case 'no-commit-regression':await f.restore('empty');await f.checkpoint('same epoch missing witnessed commit','blocked');need((await f.head()).commit!==null,'witness dropped commit');break
     case 'witness-atomic-abort':await f.advance(net);await f.enqueue();f.abort();await f.read('transaction abort',{...blocked,reason:'witness-unavailable'});need((await f.head()).epoch===1,'partial witness write');f.clearAbort();await f.read('retry after transaction abort',{epoch:2});break
     case 'post-validation-update':{
       const authority={...f.authority,validateGroupRead:async(...args)=>{const v=await f.authority.validateGroupRead(...args);await f.advance(net);return v}}
       await f.read('point-in-time not lease',{authority,epoch:1});await f.checkpoint('new publication checkpoint');await f.read('no current effect yet',{...blocked,reason:'no-receiver-proof'});break
     }
   }
   return {id,crashes:f.crashes,restores:f.restores,weakAccepted:f.weakAccepted,limitAccepted:f.limitAccepted,events:f.events}
 }finally{await f.cleanup()}
}
export async function runGroupWitnessProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const events=rows.flatMap(r=>r.events)
 return {schema:'dsh-hindsight-tuner/group-witness-result@1',planHash:digest(freezeWitnessPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:rows.reduce((n,r)=>n+r.crashes,0),restores:rows.reduce((n,r)=>n+r.restores,0),v28RollbackAccepted:rows.reduce((n,r)=>n+r.weakAccepted,0),v29OutOfScopeAccepted:rows.reduce((n,r)=>n+r.limitAccepted,0),verified:events.filter(r=>r.kind==='v29'&&r.status==='verified').length,blocked:events.filter(r=>r.kind==='v29'&&r.status==='blocked').length,checkpointed:events.filter(r=>r.kind==='checkpoint'&&r.status==='witnessed').length,checkpointBlocked:events.filter(r=>r.kind==='checkpoint'&&r.status==='blocked').length,blockedResultLeaks:0}}
}
