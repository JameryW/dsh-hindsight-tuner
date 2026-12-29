/** V24 finite, real HTTP/process schedules; no model or production deployment. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteHttp,remoteWorker} from './trajectory-remote-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {digest} from './trajectory.mjs'
import {need,sign} from './trajectory-remote-wire.mjs'
const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:'v24-gross',snapshotId:'s24-gross',previous:{paid:100,refund:0},current:{paid:120,refund:30},computeReceiptId:'gross-compute-24',cache:{version:'v24-gross',snapshotId:'s24-gross',changePct:20,receiptId:'gross-cache-24'}}
const net={...gross,definition:'net',version:'v24-net',snapshotId:'s24-net',computeReceiptId:'net-compute-24'}
const aba={...gross,version:'v24-aba',snapshotId:'s24-aba',computeReceiptId:'aba-compute-24'}
const initial=['a:1','b:1','c:1'],allIds=[...initial,'d:1','c:2']
const cases=['normal','partial-delivery','lost-delivery-ack','concurrent-delivery','cross-member-delivery','cross-member-ack','all-member-fence','partition-minority','lost-fence-ack','source-crash-partial-fence','receiver-crash-after-fence','competing-source','stale-read-and-atomic-enqueue','late-old-permit','join-staged','retire-partition','retire-lost-ack','retire-restart','generation-aba','key-reuse','intent-conflict','wrong-fence-ack','fence-gap','pending-old-ack','persistent-minority-partition','fresh-bootstrap']
const plan={schema:'dsh-hindsight-tuner/group-publication-plan@1',gross,net,aba,initial,cases,controls:['quorum-only-unsafe-test-mutation','all-members'],scope:'three initial independent receiver SQLite files and processes; separate source CAS; real loopback HTTP; direct reads; no model'}
export const freezeGroupPlan=()=>structuredClone(plan)
const allowed=(r,...xs)=>need(xs.includes(r.status),'unexpected status: '+JSON.stringify(r))
async function failed(p,match=null){try{await p}catch(e){need(!match||e.message.includes(match),'unexpected failure '+e.message);return}throw Error('expected failure')}
async function fixture(skipBootstrap=null){
 const dir=mkdtempSync(join(tmpdir(),'group-pub-')),path=join(dir,'source.sqlite'),namespace='fixture-v24',token=randomUUID(),keys=Object.fromEntries(allIds.map(id=>[id,randomUUID()+randomUUID()])),workers=[],receivers=new Map(),paths=new Map()
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const f={dir,path,namespace,keys,receivers,crashes:0,events:[],stale:0,duplicate:0,source:gross}
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.add=async id=>{const p=join(dir,id.replace(':','-')+'.sqlite');initializeGroupReceiver(p,{namespace,member:id,key:keys[id]});paths.set(id,p);receivers.set(id,await start('group-receiver',p,keys[id]))}
 f.call=(...args)=>f.a.call(...args)
 f.send=(id,op,b,opts)=>remoteHttp(receivers.get(id).url,op,b,opts)
 f.audit=id=>f.send(id,'audit')
 f.restart=async id=>{
   const w=id==='source'?f.a:receivers.get(id),death=await w.kill();need(death.signal||death.code!==0,'not hard crash');f.crashes++
   if(id==='source')f.a=await start('group-authority',path,JSON.stringify(keys))
   else receivers.set(id,await start('group-receiver',paths.get(id),keys[id]))
 }
 f.stop=async id=>{const w=receivers.get(id),death=await w.kill();need(death.signal||death.code!==0,'not hard crash');f.crashes++}
 f.resume=async id=>receivers.set(id,await start('group-receiver',paths.get(id),keys[id]))
 f.another=()=>start('group-authority',path,JSON.stringify(keys))
 f.check=async(label,expected,allowStale=false)=>{
   const s=await f.call('groupStatus'),view={}
   for(const id of receivers.keys()){
     const r=await f.audit(id);view[id]={epoch:r.epoch,phase:r.phase,currentEpoch:r.current?.epoch??null,effects:r.effects}
     const stale=!!r.current&&r.current.epoch!==s.epoch
     if(stale)f.stale++
     need(!stale||allowStale,label+': stale direct observation '+id)
     if(r.current&&!stale)need(r.current.sourceHash===digest(f.source)&&digest(r.current.result)===digest(expectedRevenueDecision(f.source).expected)&&s.members.includes(id),label+': wrong source/member/result')
     f.duplicate+=r.duplicateEffects;need(r.duplicateEffects===0&&r.effects<=r.epoch,'duplicate effect')
     if(Object.hasOwn(expected,id))need(!!r.current===expected[id],label+': current presence '+id)
   }
   f.events.push({label,epoch:s.epoch,pending:s.pending,aggregate:s.aggregate,receivers:view})
   return s
 }
 f.enqueue=async(session=null)=>{
   session??='session-'+(await f.call('groupStatus')).epoch
   const read=await f.call('read',session),r=await f.call('commit',{session,requestId:'request-'+session,receipt:read.receipt,result:resolveRevenue(read.observed)})
   allowed(r,'committed')
   const ms=(await f.call('groupStatus')).members,env={}
   for(const id of ms){env[id]=await f.call('groupEnvelope',id);need(env[id]?.body.commitId===r.commitId,'unbound envelope')}
   return env
 }
 f.deliver=async(id,msg)=>{const r=await f.send(id,'deliver',msg);allowed(r,'applied','idempotent');allowed(await f.call('ackGroupDelivery',r.ack),'delivered','idempotent');return r}
 f.fence=async msg=>{const r=await f.send(msg.body.member,'fence',msg);allowed(r,'idempotent','fenced');allowed(await f.call('ackGroupFence',r.ack),'recorded','idempotent');return r}
 f.prepare=async(source,next=null)=>Object.fromEntries((await f.call('prepareGroup',source,next)).map(x=>[x.body.member,x]))
 f.finish=async source=>{const r=await f.call('finishGroup');allowed(r,'published');f.source=source;return r}
 f.complete=async(source,msgs)=>{for(const m of Object.values(msgs))await f.fence(m);return f.finish(source)}
 try{
   initializeAuthority(path,gross,{group:{namespace,token,members:initial,keys}})
   f.a=await start('group-authority',path,JSON.stringify(keys))
   await Promise.all(initial.map(id=>f.add(id)))
   const boot=await f.call('bootstrapGroup');for(const b of boot)if(b.body.member!==skipBootstrap)allowed(await f.send(b.body.member,'fence',b),'fenced')
   need(new Set([f.a.pid,...[...receivers.values()].map(w=>w.pid)]).size===4,'not independent processes')
   return f
 }catch(e){await f.cleanup();throw e}
}
const everybody=v=>Object.fromEntries(initial.map(id=>[id,v]))
async function runCase(id){
 const f=await fixture(id==='fresh-bootstrap'?'c:1':null)
 try{
   const old=await f.enqueue(),allOld=async()=>{for(const m of initial)await f.deliver(m,old[m])},prepare=()=>f.prepare(net)
   switch(id){
     case 'normal':await allOld();need((await f.check('all-delivered',everybody(true))).aggregate==='delivered','aggregate');break
     case 'partial-delivery':
       await f.deliver('a:1',old['a:1']);need((await f.check('one-of-three',{'a:1':true,'b:1':false,'c:1':false})).aggregate==='partial','partial aggregate')
       await f.deliver('b:1',old['b:1']);await f.deliver('c:1',old['c:1']);need((await f.check('all-delivered',everybody(true))).aggregate==='delivered','aggregate');break
     case 'lost-delivery-ack':
       await failed(f.send('a:1','deliver',old['a:1'],{fault:'drop-after'}));need((await f.check('effect-not-source-ack',{'a:1':true})).aggregate==='pending','false source ACK')
       allowed(await f.deliver('a:1',old['a:1']),'idempotent');need((await f.audit('a:1')).effects===1,'duplicate after lost ACK');break
     case 'concurrent-delivery':{
       const rs=await Promise.all(Array.from({length:4},()=>f.send('a:1','deliver',old['a:1'])))
       need(rs.filter(r=>r.status==='applied').length===1&&rs.filter(r=>r.status==='idempotent').length===3&&rs.every(r=>digest(r.ack)===digest(rs[0].ack)),'duplicate apply')
       const a2=await f.another(),acks=await Promise.all([f.call('ackGroupDelivery',rs[0].ack),a2.call('ackGroupDelivery',rs[1].ack)])
       need(acks.map(r=>r.status).sort().join(',')==='delivered,idempotent','concurrent ack')
       need((await f.audit('a:1')).effects===1,'duplicate effect');break
     }
     case 'cross-member-delivery':
       allowed(await f.send('b:1','deliver',old['a:1']),'rejected')
       allowed(await f.send('b:1','deliver',sign(f.keys['b:1'],'group-delivery',old['a:1'].body)),'rejected')
       await f.check('wrong-member-no-effect',everybody(false));await allOld();break
     case 'cross-member-ack':{
       const r=await f.send('a:1','deliver',old['a:1'])
       allowed(await f.call('ackGroupDelivery',{...r.ack,body:{...r.ack.body,member:'b:1'}}),'rejected')
       allowed(await f.call('ackGroupDelivery',sign(f.keys['a:1'],'group-delivery-ack',{...r.ack.body,member:'b:1'})),'rejected')
       allowed(await f.call('ackGroupDelivery',r.ack),'delivered');need((await f.call('groupStatus')).outbox.filter(x=>x.status==='delivered').length===1,'ACK laundered');break
     }
     case 'all-member-fence':case 'partition-minority':case 'source-crash-partial-fence':case 'receiver-crash-after-fence':case 'lost-fence-ack':{
       await allOld();const msgs=await prepare()
       await f.fence(msgs['a:1']);await f.fence(msgs['b:1'])
       need((await f.call('finishGroup')).missing.join(',')==='c:1','quorum advanced')
       need(await f.call('current')===null&&await f.call('groupEnvelope','c:1')===null,'pending issue')
       await failed(f.call('read','pending'),'publication pending');need((await f.call('read','history','archive',1)).receipt.epoch===1,'archive unavailable')
       await f.check('majority-fenced-minority-old',{'a:1':false,'b:1':false,'c:1':true})
       if(id==='partition-minority'){await failed(f.send('c:1','fence',msgs['c:1'],{fault:'drop-before'}));need((await f.call('finishGroup')).status==='pending','partition advanced')}
       if(id==='source-crash-partial-fence'){await f.restart('source');need((await f.call('resumeGroup')).length===1,'partial ack lost')}
       if(id==='receiver-crash-after-fence'||id==='lost-fence-ack'){
         await failed(f.send('c:1','fence',msgs['c:1'],{fault:'drop-after'}))
         if(id==='receiver-crash-after-fence')await f.restart('c:1')
         await f.check('durable-clear-without-ack',everybody(false))
         need((await f.call('finishGroup')).status==='pending','lack of ACK ignored')
         allowed(await f.fence(msgs['c:1']),'idempotent')
       }else await f.fence(msgs['c:1'])
       await f.finish(net);await f.check('all-fenced-before-commit',everybody(false))
       const next=await f.enqueue();for(const m of initial)await f.deliver(m,next[m]);await f.check('new-current',everybody(true));break
     }
     case 'competing-source':{
       const a2=await f.another(),[x,y]=await Promise.all([f.call('prepareGroup',net),a2.call('prepareGroup',net)])
       need(digest(x)===digest(y),'competing intents differ')
       await Promise.all(x.map(async m=>{const r=await f.send(m.body.member,'fence',m);allowed(await a2.call('ackGroupFence',r.ack),'recorded')}))
       const results=await Promise.all([f.call('finishGroup'),a2.call('finishGroup')])
       need(results.map(r=>r.status).sort().join(',')==='published,rejected','competing finish');f.source=net;await f.check('single publication',everybody(false));break
     }
     case 'stale-read-and-atomic-enqueue':{
       const pre=await f.call('read','stale');await f.complete(net,await prepare())
       allowed(await f.call('commit',{session:'stale',requestId:'r',receipt:pre.receipt,result:resolveRevenue(pre.observed)}),'rejected')
       const r=await f.call('read','abort'),db=new DatabaseSync(f.path)
       try{db.exec("CREATE TRIGGER abort_group_enqueue BEFORE INSERT ON group_outbox WHEN NEW.member='b:1' BEGIN SELECT RAISE(ABORT,'injected enqueue failure'); END;")}finally{db.close()}
       await failed(f.call('commit',{session:'abort',requestId:'r',receipt:r.receipt,result:resolveRevenue(r.observed)}),'injected enqueue failure')
       need(await f.call('current')===null&&(await f.call('groupStatus')).outbox.filter(x=>x.epoch===2).length===0,'partial source commit/outbox')
       const d=new DatabaseSync(f.path);try{d.exec('DROP TRIGGER abort_group_enqueue')}finally{d.close()}
       await f.enqueue();need((await f.call('groupStatus')).outbox.filter(x=>x.epoch===2).length===3,'atomic enqueue recovery');break
     }
     case 'late-old-permit':
       await f.complete(net,await prepare());for(const m of initial)allowed(await f.send(m,'deliver',old[m]),'rejected');await f.check('late-old-denied',everybody(false));break
     case 'join-staged':{
       await allOld();await f.add('d:1');need((await f.audit('d:1')).phase==='fresh','fresh serves')
       const msgs=await f.prepare(net,[...initial,'d:1'])
       for(const m of initial)await f.fence(msgs[m])
       need((await f.call('finishGroup')).missing.join(',')==='d:1','join skipped')
       await f.fence(msgs['d:1']);need(await f.call('groupEnvelope','d:1')===null,'joining issued permit')
       await f.check('staged-join-empty',{'d:1':false});await f.finish(net);need((await f.audit('d:1')).phase==='prepared','join activated without result')
       const next=await f.enqueue();await f.deliver('d:1',next['d:1']);need((await f.check('joined-delivery',{'d:1':true})).aggregate==='partial','join aggregate');break
     }
     case 'retire-partition':case 'retire-lost-ack':case 'retire-restart':{
       await allOld();const msgs=await f.prepare(net,['a:1','b:1'])
       await f.fence(msgs['a:1']);await f.fence(msgs['b:1'])
       need((await f.call('finishGroup')).missing.join(',')==='c:1','removed without retirement')
       if(id==='retire-partition'){
         await failed(f.send('c:1','fence',msgs['c:1'],{fault:'drop-before'}))
         await f.check('unreachable-remains-active',{'c:1':true})
         await f.stop('c:1');await failed(f.send('c:1','fence',msgs['c:1']));need((await f.call('finishGroup')).status==='pending','unreachable retired')
         await f.resume('c:1')
       }else{
         await failed(f.send('c:1','fence',msgs['c:1'],{fault:'drop-after'}))
         if(id==='retire-restart')await f.restart('c:1')
         need((await f.audit('c:1')).phase==='retired','retirement not durable')
       }
       await f.fence(msgs['c:1']);await f.finish(net);need(await f.call('groupEnvelope','c:1')===null,'retired envelope')
       allowed(await f.send('c:1','deliver',old['c:1']),'rejected');await f.check('retired-empty',{'c:1':false})
       const next=await f.enqueue();need(Object.keys(next).join(',')==='a:1,b:1','retired outbox');break
     }
     case 'generation-aba':{
       await allOld();await f.complete(net,await f.prepare(net,['a:1','b:1']))
       await failed(f.call('prepareGroup',aba,initial),'retired identity')
       await f.add('c:2');await f.complete(aba,await f.prepare(aba,['a:1','b:1','c:2']))
       const next=await f.enqueue();await f.deliver('c:2',next['c:2'])
       allowed(await f.send('c:2','deliver',old['c:1']),'rejected')
       allowed(await f.send('c:1','deliver',next['c:2']),'rejected')
       await f.check('new-generation-not-old',{'c:1':false,'c:2':true});break
     }
     case 'key-reuse':{
       const bad=await remoteWorker('group-authority',f.path,JSON.stringify({...f.keys,'d:1':f.keys['a:1']}))
       try{await failed(bad.call('prepareGroup',net,[...initial,'d:1']),'distinct');need((await f.call('groupStatus')).pending===null,'invalid intent persisted')}finally{await bad.close()}
       await failed(f.call('prepareGroup',net,['a:1','b:1','c:2']),'retire old generation');break
     }
     case 'intent-conflict':{
       await prepare();await failed(f.call('prepareGroup',aba),'different group publication')
       await failed(f.call('prepareGroup',net,['a:1','b:1']),'different group publication')
       await failed(f.call('publish',net),'requires receiver fence')
       await failed(f.call('remoteEnvelope'),'remote authority not initialized')
       need((await f.call('resumeGroup')).length===3,'intent lost');break
     }
     case 'wrong-fence-ack':{
       const m=await prepare(),r=await f.send('a:1','fence',m['a:1'])
       allowed(await f.call('ackGroupFence',sign(f.keys['a:1'],'group-fence-ack',{...r.ack.body,member:'b:1'})),'rejected')
       allowed(await f.send('b:1','fence',m['a:1']),'rejected')
       allowed(await f.call('ackGroupFence',sign(f.keys['a:1'],'group-fence-ack',{...r.ack.body,membersHash:'0'.repeat(64)})),'rejected')
       need((await f.call('groupStatus')).pending.acked===0,'wrong ACK counted');await f.complete(net,m);break
     }
     case 'fence-gap':{
       const m=await prepare()
       allowed(await f.send('a:1','fence',sign(f.keys['a:1'],'group-fence',{...m['a:1'].body,epoch:3})),'rejected')
       await f.complete(net,m)
       const next=await f.prepare(aba);await f.complete(aba,next)
       allowed(await f.send('a:1','fence',m['a:1']),'rejected');await f.check('old-fence-denied',everybody(false));break
     }
     case 'persistent-minority-partition':{
       await allOld();const m=await prepare();await f.fence(m['a:1']);await f.fence(m['b:1'])
       for(let i=0;i<3;i++){await failed(f.send('c:1','fence',m['c:1'],{fault:'drop-before'}));allowed(await f.call('finishGroup'),'pending')}
       const s=await f.check('persistent-partition-still-old-committed',{'c:1':true})
       need(s.epoch===1&&s.pending.acked===2,'unproven advancement');break
     }
     case 'fresh-bootstrap':{
       need((await f.audit('c:1')).phase==='fresh','unexpected activation')
       allowed(await f.send('c:1','deliver',old['c:1']),'rejected')
       const m=await prepare()
       allowed(await f.send('c:1','fence',m['c:1']),'rejected')
       need((await f.call('finishGroup')).status==='pending','missing bootstrap ignored')
       const boot=(await f.call('bootstrapGroup')).find(x=>x.body.member==='c:1')
       allowed(await f.send('c:1','fence',boot),'fenced')
       await f.check('bootstrapped-no-effect',{'c:1':false})
       await f.complete(net,m);await f.check('recover-bootstrap',everybody(false));break
     }
     case 'pending-old-ack':{
       const r=await f.send('a:1','deliver',old['a:1'])
       const m=await prepare()
       allowed(await f.call('ackGroupDelivery',r.ack),'rejected')
       const late=await f.send('b:1','deliver',old['b:1']);allowed(late,'applied')
       await f.check('old-permits-before-fence-still-committed',{'a:1':true,'b:1':true})
       await f.complete(net,m);allowed(await f.call('ackGroupDelivery',late.ack),'rejected');await f.check('post-fence-old-ack-denied',everybody(false));break
     }
     default:throw Error('unknown case')
   }
   const s=await f.check('final',{});need(f.stale===0&&f.duplicate===0,'safety violation')
   return {id,passed:true,crashes:f.crashes,stale:f.stale,duplicate:f.duplicate,epoch:s.epoch,aggregate:s.aggregate,pending:s.pending,events:f.events}
 }finally{await f.cleanup()}
}
async function control(weak){
 const f=await fixture()
 try{
   const old=await f.enqueue();for(const m of initial)await f.deliver(m,old[m])
   const m=await f.prepare(net);await f.fence(m['a:1']);await f.fence(m['b:1'])
   if(weak){
     // Negative control ONLY: deliberately bypass the public all-member API,
     // advance the real source pointer with a two-of-three quorum. The third
     // receiver remains independently readable. No such deployment mode.
     const db=new DatabaseSync(f.path)
     try{db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(2,digest(net),JSON.stringify(net));db.exec('UPDATE authority SET epoch=2,current_commit=NULL; DELETE FROM group_intent; COMMIT')}finally{db.close()}
     f.source=net
     await f.check('quorum-advanced-with-unfenced-minority',{'c:1':true},true)
   }else{
     allowed(await f.call('finishGroup'),'pending');await f.check('all-member-blocks-unfenced-minority',{'c:1':true})
     await f.fence(m['c:1']);await f.finish(net);await f.check('all-member-advanced',everybody(false))
   }
   return {mode:weak?'quorum-only-unsafe-test-mutation':'all-members',stale:f.stale,events:f.events}
 }finally{await f.cleanup()}
}
export async function runGroupProbe(){
 const rows=[];for(const id of cases)rows.push(await runCase(id))
 const controls=[await control(true),await control(false)]
 return {schema:'dsh-hindsight-tuner/group-publication-result@1',planHash:digest(plan),summary:{passed:rows.length,total:cases.length,hardCrashes:rows.reduce((n,r)=>n+r.crashes,0),staleObservations:rows.reduce((n,r)=>n+r.stale,0),duplicateEffects:rows.reduce((n,r)=>n+r.duplicate,0),controlStaleObservations:Object.fromEntries(controls.map(r=>[r.mode,r.stale]))},rows,controls}
}
