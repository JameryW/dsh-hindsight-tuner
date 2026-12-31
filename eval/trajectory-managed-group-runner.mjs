/** V25 real gate path with scripted policy, managed destination delivery.
 * Frozen captures are verified again after all dispatch/fence operations. */
import {mkdirSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomUUID,generateKeyPairSync} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
import {episode} from './trajectory-prompt-diagnostic.mjs'
import {freezeOutboxRunnerPlan,verifyEnqueued,checker} from './trajectory-outbox-runner.mjs'
import {initializeGuardRepairWitness} from './trajectory-guard-repair-witness.mjs'
import {initializeDestinationGuard,openDestinationGuard,bindGuardRepairWitness,repairDestinationGuardPage,recoverDestinationGuardPage} from './trajectory-group-destination-guard.mjs'
import {initializeGuardRecoveryJobs} from './trajectory-guard-recovery-jobs.mjs'
import {initializeGroupDestination} from './trajectory-group-destination.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST} from './trajectory-field-assist.mjs'
import {need} from './trajectory-remote-wire.mjs'
import {readVerifiedGroup} from './trajectory-group-reader.mjs'
import {initializeGroupWitness} from './trajectory-group-witness.mjs'
import {readWitnessedGroup,witnessGroupCheckpoint} from './trajectory-witnessed-reader.mjs'
import {admitGroupEpoch} from './trajectory-group-admission.mjs'
const here=dirname(fileURLToPath(import.meta.url)),members=['a:1','b:1','c:1'],[A,B,C]=members
const is=(r,...xs)=>need(xs.includes(r.status),'unexpected managed runner status '+JSON.stringify(r))
export async function evaluateManagedGroupRunner({out,endpoint,identity,timeout=600000,requestTimeout=300000,decode=96,managedFence=false,managedBootstrap=false,verifiedReads=false,witnessedReads=false,witnessAdmission=false,commitAdmission=false,effectAdmission=false,destinationEffects=false,destinationGuarded=false,guardQuorum=false,repairWitnessed=false,repairPrepared=false,repairRecovered=false,repairReadiness=false,repairJobs=false,repairReconcile=false}){
 need(!managedBootstrap||managedFence,'managed bootstrap requires managed fence')
 need(!verifiedReads||managedBootstrap,'verified-read runner requires managed bootstrap')
 need(!witnessedReads||verifiedReads,'witnessed-read runner requires verified reads')
 need(!repairWitnessed||guardQuorum&&managedBootstrap,'repair witness runner requires managed bootstrap and quorum')
 need(!repairPrepared||repairWitnessed,'prepared repair requires repair witness')
 need(!repairRecovered||repairPrepared,'caller-lost recovery requires prepared repair')
 need(!repairReadiness||repairRecovered,'repair readiness requires caller-lost recovery')
 need(!repairJobs||repairReadiness,'recovery jobs require repair readiness')
 need(!repairReconcile||repairJobs,'reconciliation requires recovery jobs')
 need(!guardQuorum||destinationGuarded,'quorum requires guarded destination')
 need(!destinationGuarded||destinationEffects,'guarded destination requires destination effects')
 need(!destinationEffects||effectAdmission,'destination effects require effect admission')
 need(!effectAdmission||commitAdmission,'effect admission requires commit admission')
 need(!commitAdmission||witnessAdmission,'commit admission requires epoch admission')
 need(!witnessAdmission||witnessedReads,'admission runner requires witnessed reads')
 const plan=freezeOutboxRunnerPlan(),spec={schema:'dsh-hindsight-tuner/managed-group-runner@1',planHash:digest(plan),members,identity,timeout,requestTimeout,decode,maxSteps:4,observationView:FIELD_ASSIST,executionGate:'outbox-delegate',groupPublication:true,managedGroup:true,...(managedFence?{managedFence:true}:{}),...(managedBootstrap?{managedBootstrap:true}:{}),...(verifiedReads?{verifiedReads:true}:{}),...(witnessedReads?{witnessedReads:true}:{}),...(witnessAdmission?{witnessAdmission:true}:{}),...(commitAdmission?{commitAdmission:true}:{}),...(effectAdmission?{effectAdmission:true}:{}),...(destinationEffects?{destinationEffects:true}:{}),...(destinationGuarded?{destinationGuarded:true}:{}),...(guardQuorum?{guardQuorum:true}:{}),...(repairWitnessed?{repairWitnessed:true}:{}),...(repairPrepared?{repairPrepared:true}:{}),...(repairRecovered?{repairRecovered:true}:{}),...(repairReadiness?{repairReadiness:true}:{}),...(repairJobs?{repairJobs:true}:{}),...(repairReconcile?{repairReconcile:true}:{}),actor:'harness',faults:{'stable-gross':'lost-ack-a','stable-net':'drop-before-c','stable-fresh-version':'three-failed-c-then-seal'},implementationHashes:Object.fromEntries(['trajectory-managed-group-runner.mjs',...(destinationEffects?['trajectory-group-destination.mjs']:[]),...(destinationGuarded?['trajectory-group-destination-guard.mjs','trajectory-guard-repair-wire.mjs','trajectory-guard-prefix-index.mjs','trajectory-guard-repair-certificates.mjs']:[]),...(repairWitnessed?['trajectory-guard-repair-witness.mjs']:[]),...(repairJobs?['trajectory-guard-recovery-jobs.mjs']:[]),...(effectAdmission?['trajectory-group-effect-wire.mjs']:[]),...(commitAdmission?['trajectory-group-commit-admission.mjs']:[]),...(witnessAdmission?['trajectory-group-admission.mjs','trajectory-group-admission-wire.mjs']:[]),...(verifiedReads?['trajectory-group-reader.mjs']:[]),...(witnessedReads?['trajectory-group-witness.mjs','trajectory-group-witness-wire.mjs','trajectory-witnessed-reader.mjs']:[]),...(managedFence?['trajectory-group-fence-dispatcher.mjs','trajectory-group-fence-state.mjs']:[]),'trajectory-group-dispatcher.mjs','trajectory-group-dispatch-state.mjs','trajectory-group-state.mjs','trajectory-group-wire.mjs','trajectory-group-receiver.mjs','trajectory-remote-probe.mjs','trajectory-remote-worker.mjs','trajectory-remote-wire.mjs','trajectory-remote-http.mjs','trajectory-publication-cas.mjs','trajectory-outbox-runner.mjs','trajectory-execution-gate.mjs','trajectory-prompt-diagnostic.mjs','trajectory-row-journal.mjs','trajectory.mjs','agents/openai-compatible.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs'].map(f=>[f,fileSha(join(here,f))]))}
 need(!existsSync(out),'choose fresh managed group run directory');mkdirSync(out,{mode:0o700});atomicJson(join(out,'run.json'),spec)
 const rows=[]
 for(const c of plan.cases){
   const p=join(out,'revenue-'+c.id),keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),groupAuthority={namespace:c.id,token:randomUUID(),members,keys,dispatch:{clock:'manual'},...(managedFence?{fenceDispatch:{clock:'manual'}}:{}),...(managedBootstrap?{bootstrap:'managed'}:{})}
   const pin={id:randomUUID(),namespace:c.id},wp=join(p,'read-witness.sqlite')
   const pair=witnessAdmission?generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}):null
   if(witnessAdmission)groupAuthority.admission={id:pin.id,publicKey:pair.publicKey}
   if(commitAdmission)groupAuthority.commitAdmission=true
   const destPaths=new Map(),destPins=new Map(),destConfigs=new Map(),guardPaths=new Map(),guardPins=new Map(),guardConfigs=new Map()
   if(destinationEffects)for(const member of members){
     const dPair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}})
     destPaths.set(member,join(p,'destination-'+member.replace(':','-')+'.sqlite'));destPins.set(member,{id:randomUUID(),publicKey:dPair.publicKey});destConfigs.set(member,{memberKey:keys[member],privateKey:dPair.privateKey})
     if(guardQuorum){
       const ps=Array.from({length:4},()=>generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}))
       guardPaths.set(member,ps.map((_,i)=>destPaths.get(member)+'.guard-'+i));guardPins.set(member,{id:randomUUID(),replicas:ps.map(p=>({id:randomUUID(),publicKey:p.publicKey}))});guardConfigs.set(member,ps.map(p=>JSON.stringify({privateKey:p.privateKey})))
     }else if(destinationGuarded){
       const gPair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}})
       guardPaths.set(member,destPaths.get(member)+'.guard');guardPins.set(member,{id:randomUUID(),publicKey:gPair.publicKey});guardConfigs.set(member,JSON.stringify({privateKey:gPair.privateKey}))
     }
   }
   const repairWitnessConfigs=new Map(),repairWitnessWorkers=new Map()
   const closeRepairWitnesses=async()=>{for(const worker of repairWitnessWorkers.values())await worker.close();repairWitnessWorkers.clear()}
   const openGuard=async(member,initialize=false)=>{
     const path=guardPaths.get(member)
     if(guardQuorum){
       const ws=[],group=guardPins.get(member)
       try{
         if(initialize)for(let i=0;i<4;i++)initializeDestinationGuard(path[i],{namespace:c.id,member,destinationPin:destPins.get(member),guardPin:group.replicas[i],guardGroup:group})
         if(repairWitnessed){
           const configs=guardConfigs.get(member)
           if(initialize){
             const pair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),pin={id:randomUUID(),publicKey:pair.publicKey},wp=destPaths.get(member)+'.repair-witness'
             const initial=path.map((p,i)=>{const g=openDestinationGuard(p,JSON.parse(configs[i]).privateKey);try{return g.repairCertificateProof()}finally{g.close()}})
             initializeGuardRepairWitness(wp,{pin,group,genesis:initial[0].manifest.value.genesis,destinationId:destPins.get(member).id,...(repairPrepared?{prepared:true}:{})},initial)
             for(const p of path)bindGuardRepairWitness(p,pin,{prepared:repairPrepared})
             repairWitnessConfigs.set(member,{pin,path:wp,privateKey:pair.privateKey})
           }
           const cfg=repairWitnessConfigs.get(member),w=await remoteWorker('guard-repair-witness',cfg.path,cfg.privateKey)
           repairWitnessWorkers.set(member,w)
           for(let i=0;i<4;i++){const g=JSON.parse(configs[i]);g.repairWitness={pin:cfg.pin,url:w.url,...(repairPrepared?{prepared:true}:{})};configs[i]=JSON.stringify(g)}
         }
         for(let i=0;i<4;i++)ws.push(await remoteWorker('destination-guard',path[i],guardConfigs.get(member)[i]))
         return ws
       }catch(e){for(const w of ws)await w.close();const rw=repairWitnessWorkers.get(member);if(rw){await rw.close();repairWitnessWorkers.delete(member)}throw e}
     }
     if(initialize)initializeDestinationGuard(path,{namespace:c.id,member,destinationPin:destPins.get(member),guardPin:guardPins.get(member)})
     return remoteWorker('destination-guard',path,guardConfigs.get(member))
   }
   const openDestination=async(member,initialize=false,guardUrl=null)=>{
     const path=destPaths.get(member)
     if(initialize)initializeGroupDestination(path,{namespace:c.id,member,key:keys[member],witnessPin:{id:pin.id,publicKey:pair.publicKey},destinationPin:destPins.get(member),...(destinationGuarded?{guardPin:guardPins.get(member)}:{})})
     const recoveryJobPath=repairJobs?path+'.recovery-jobs':null
     if(repairJobs&&initialize)initializeGuardRecoveryJobs(recoveryJobPath,guardPins.get(member),destPins.get(member),{clock:'manual'})
     return remoteWorker('group-destination',path,JSON.stringify({...destConfigs.get(member),guardUrl,...(repairJobs?{recoveryJobPath}:{})}))
   }
   let commitW=null
   const witnessConfig=JSON.stringify({...pin,...(pair?{admissionPrivateKey:pair.privateKey}:{})})
   const admit=async(a,w,intent)=>admitGroupEpoch({prepareGroupAdmission:(...args)=>a.call('prepareGroupAdmission',...args),finishGroup:(...args)=>a.call('finishGroup',...args)},{head:()=>w.call('head'),reserve:(...args)=>w.call('reserve',...args)},pin,intent)
   let admissionCount=0,bootstrapClaims=0,bootstrapRecoveries=0,repairPages=0,recoveredRepairPages=0,readinessBlocked=0,readinessAligned=0,recoveryJobReady=0,recoveryJobClaims=0,recoveryReconcileReady=0,recoveryReconcileClaims=0
   const activateGroup=managedBootstrap?async db=>{
     let a,d,w;const sinks=new Map(),destinations=new Map(),guards=new Map()
     try{
       a=await remoteWorker('group-authority',db,JSON.stringify(keys));d=await remoteWorker('group-dispatcher',db,JSON.stringify(keys))
       for(const member of members){
         const path=join(p,'receiver-'+member.replace(':','-')+'.sqlite')
         if(destinationGuarded)guards.set(member,await openGuard(member,true))
         if(destinationEffects)destinations.set(member,await openDestination(member,true,(guardQuorum?guards.get(member)?.map(w=>w.url):guards.get(member)?.url)))
         initializeGroupReceiver(path,{namespace:c.id,member,key:keys[member],managed:true,...(effectAdmission?{effectAdmission:{id:pin.id,publicKey:pair.publicKey}}:{}),...(destinationEffects?{destinationPin:destPins.get(member)}:{}),destinationGuarded})
         sinks.set(member,await remoteWorker('group-receiver',path,destinationEffects?JSON.stringify({memberKey:keys[member],destinationUrl:destinations.get(member).url,...(guardQuorum?{destinationTimeout:8000}:{})}):keys[member]))
       }
       const call=(...args)=>a.call(...args),pending=await call('bootstrapGroup'),opts=member=>({intent:pending.intent,member,url:sinks.get(member).url,owner:'bootstrap-runner',...(guardQuorum?{timeout:9000}:{})})
       const fault=c.mode==='stable'?'drop-before':'drop-after'
       is(await d.call('dispatchFenceOnce',{...opts(C),fault}),'retry')
       for(const member of [A,B])is(await d.call('dispatchFenceOnce',opts(member)),'acked')
       is(await call('finishGroup',pending.intent),'pending')
       const status=await call('groupStatus');need(status.activeEpoch===null&&status.aggregate==='bootstrapping'&&status.outbox.length===0&&!await call('current'),'premature bootstrap visibility')
       const q=await call('fenceStatus',1);await call('advanceFenceClock',q.rows.find(r=>r.member===C).nextAt-q.now)
       const v=await d.call('dispatchFenceOnce',opts(C));is(v,'acked');need(v.receiver===(fault==='drop-after'?'idempotent':'fenced'),'bootstrap replay mismatch')
       const done=await call('fenceStatus',1);need(done.rows.every(r=>r.acked&&!r.lease),'missing bootstrap ACK')
       bootstrapClaims=done.rows.reduce((n,r)=>n+r.claims,0);bootstrapRecoveries++
       if(repairWitnessed)for(const member of members){
         const group=guardPins.get(member),dp=destPins.get(member),key=destConfigs.get(member).privateKey,ws=guards.get(member)
         const reopenRepairDestination=async()=>{
           await sinks.get(member).close();await destinations.get(member).close()
           destinations.set(member,await openDestination(member,false,ws.map(w=>w.url)))
           const receiverPath=join(p,'receiver-'+member.replace(':','-')+'.sqlite')
           sinks.set(member,await remoteWorker('group-receiver',receiverPath,JSON.stringify({memberKey:keys[member],destinationUrl:destinations.get(member).url,destinationTimeout:8000})))
         }
         if(repairRecovered)await repairWitnessWorkers.get(member).call('repairWitnessFault',{op:'prepare',kind:'drop-after',targetId:group.replicas[3].id})
         let r=await repairDestinationGuardPage(ws.map(w=>w.url),group,dp,key,3),job=null
         if(repairRecovered){
           need(r===null,'lost prepare ACK must not return repaired')
           if(repairReadiness){
             const status=await destinations.get(member).call('destinationRepairReadiness',3)
             need(status.status==='target-unconfirmed','pending intent presented as ready');readinessBlocked++
           }
           if(repairJobs){
             job=await destinations.get(member).call('enqueueRepairJob',3)
             need(job.status==='enqueued','prepared job not enrolled')
           }
           // Caller votes disappeared; target dies, independent witness and
           // (V44) Destination job ledger retain the exact prepared intent.
           const dead=await ws[3].kill();need(dead.signal||dead.code!==0,'target hard death required')
           ws[3]=await remoteWorker('destination-guard',guardPaths.get(member)[3],guardConfigs.get(member)[3])
           if(repairJobs){
             await reopenRepairDestination()
             const dest=destinations.get(member),prior=await dest.call('recoveryJobAudit',job.id)
             need(prior.status==='pending'&&prior.claims===0,'job lost on Destination restart')
             if(repairReconcile){
               for(let i=0;i<3;i++){
                 await ws[3].call('guardFault',{op:'repair-page-recover-exact',kind:i<2?'drop-before':'drop-after'})
                 const attempt=await dest.call('runRepairJobOnce',job.id,'gate')
                 const audit=await dest.call('recoveryJobAudit',job.id)
                 need(audit.claims===i+1&&audit.evidence===null,'uncertain recovery leaked evidence')
                 need(attempt.status===(i<2?'retry':'budget-unknown'),'incorrect recovery budget')
                 if(i<2)await dest.call('advanceRecoveryClock',attempt.nextAt-audit.now)
               }
               await reopenRepairDestination()
               const observer=destinations.get(member),out=await observer.call('reconcileRepairJobOnce',job.id,'gate')
               const audit=await observer.call('recoveryJobAudit',job.id),reconciled=await observer.call('recoveryReconcileAudit',job.id)
               need(out.status==='ready-after-reconcile'&&reconciled.status==='ready-after-reconcile'&&reconciled.claims===1&&reconciled.evidence?.readiness==='ready','exact read-only reconciliation not ready')
               need(audit.status==='budget-unknown'&&audit.claims===3&&audit.evidence===null,'original recovery history changed')
               recoveryReconcileReady++;recoveryReconcileClaims+=reconciled.claims;recoveryJobClaims+=audit.claims
             }else{
               await ws[3].call('guardFault',{op:'repair-page-recover-exact',kind:'drop-after'})
               const first=await dest.call('runRepairJobOnce',job.id,'gate')
               need(first.status==='retry','lost exact response falsely settled job')
               const pending=await dest.call('recoveryJobAudit',job.id)
               need(pending.claims===1&&pending.evidence===null,'uncertain job leaked evidence')
               await dest.call('advanceRecoveryClock',first.nextAt-pending.now)
               const done=await dest.call('runRepairJobOnce',job.id,'gate')
               const audit=await dest.call('recoveryJobAudit',job.id)
               need(done.status==='ready-at-check'&&audit.status==='ready-at-check'&&audit.claims===2&&audit.evidence?.readiness==='ready','exact recovery job not ready')
               recoveryJobReady++;recoveryJobClaims+=audit.claims
             }
             recoveredRepairPages++;repairPages++;readinessAligned++
           }else{
             r=await recoverDestinationGuardPage(ws[3].url,group,dp,key,3)
             need(r?.status==='repaired','caller-lost page recovery failed');recoveredRepairPages++
           }
         }
         if(!repairJobs){
           need(r?.status==='repaired'&&r.appended===0&&r.complete,'bootstrap repair checkpoint not witnessed');repairPages++
           if(repairReadiness){
             await reopenRepairDestination()
             const status=await destinations.get(member).call('destinationRepairReadiness',3)
             need(status.status==='ready'&&status.observations===4&&status.tip.head===r.head,'recovered target not aligned with Destination and three peers');readinessAligned++
           }
         }
       }
       if(witnessAdmission){
         initializeGroupWitness(wp,pin,{admissionPublicKey:pair.publicKey,commitAdmission});w=await remoteWorker('group-witness',wp,witnessConfig)
         is(await call('finishGroup',pending.intent),'rejected')
         is(await admit(a,w,pending.intent),'activated');admissionCount++;if(commitAdmission){commitW=w;w=null}
       }else is(await call('finishGroup',pending.intent),'activated')
       need((await call('groupStatus')).activeEpoch===1,'missing activation')
     }finally{if(a)await a.close();if(d)await d.close();if(w)await w.close();for(const w of sinks.values())await w.close();for(const w of destinations.values())await w.close();for(const w of [...guards.values()].flat())await w.close();await closeRepairWitnesses()}
   }:null
   try{await episode({p,c,spec,endpoint:localEndpoint(endpoint),groupAuthority,activateGroup,...(commitAdmission?{commitWitness:{head:()=>commitW.call('head'),reserveCommit:(...args)=>commitW.call('reserveCommit',...args)}}:{})})}
   finally{if(commitW)await commitW.close()}
   const {m,x,db,state}=verifyEnqueued(p,c,spec,null,keys)
   need(state.destinations.length===3&&state.destinations.every(r=>r.status==='pending'&&!r.ackHash),'not atomic managed enqueue')
   let a,d,w;const sinks=new Map(),destinations=new Map(),guards=new Map(),paths=[]
   try{
     a=await remoteWorker('group-authority',db,JSON.stringify(keys));d=await remoteWorker('group-dispatcher',db,JSON.stringify(keys))
     if(effectAdmission)w=await remoteWorker('group-witness',wp,witnessConfig)
     for(const id of members){
       const path=join(p,'receiver-'+id.replace(':','-')+'.sqlite');paths.push(path);if(destinationGuarded)guards.set(id,await openGuard(id));if(destinationEffects)destinations.set(id,await openDestination(id,false,(guardQuorum?guards.get(id)?.map(w=>w.url):guards.get(id)?.url)));if(!managedBootstrap)initializeGroupReceiver(path,{namespace:c.id,member:id,key:keys[id],managed:true});sinks.set(id,await remoteWorker('group-receiver',path,effectAdmission?JSON.stringify({memberKey:keys[id],witnessUrl:w.url,...(destinationEffects?{destinationUrl:destinations.get(id).url,...(guardQuorum?{destinationTimeout:8000}:{})}:{})}):keys[id]))
     }
     need(new Set([a.pid,d.pid,...[...sinks.values()].map(w=>w.pid)]).size===5&&new Set([db,...paths]).size===4,'independent domains required')
     const call=(...args)=>a.call(...args),send=(id,op,b,options)=>remoteHttp(sinks.get(id).url,op,b,guardQuorum?{timeout:9000,...options}:options),q=id=>call('groupDispatchStatus',m.commitId,id),step=(id,faults={})=>d.call('dispatchGroupOnce',{member:id,url:sinks.get(id).url,owner:'runner',faults,...(guardQuorum?{timeout:9000}:{})})
     if(managedBootstrap)need((await call('groupStatus')).bootstrap==='active'&&await call('bootstrapGroup')===null,'unactivated gate enqueue')
     else for(const f of await call('bootstrapGroup'))is(await send(f.body.member,'fence',f),'fenced')
     for(const id of members){const s=await q(id);need(s.deliveries===0&&s.reconciles===0&&(await send(id,'audit')).effects===0,'pre-dispatch effects')}
     let fenceClaims=0,fenceRecoveries=0
     const readCounts={beforeDispatchBlocked:0,pendingBlocked:0,finalVerified:0,finalBlocked:0}
     const witnessCounts={checkpoints:0,pendingCheckpointBlocked:0}
     const authority={validateGroupRead:(...args)=>call('validateGroupRead',...args),observeGroupCheckpoint:(...args)=>call('observeGroupCheckpoint',...args)},anchor={head:()=>w.call('head'),record:(...args)=>w.call('record',...args)}
     if(witnessedReads){if(!witnessAdmission)initializeGroupWitness(wp,pin);if(!w)w=await remoteWorker('group-witness',wp,witnessConfig);need(new Set([a.pid,d.pid,w.pid,...[...sinks.values()].map(x=>x.pid)]).size===6,'witness process separation')}
     const checkpoint=async expected=>{
       if(!witnessedReads)return
       const v=await witnessGroupCheckpoint(authority,anchor,pin);is(v,expected)
       if(expected==='witnessed'){const status=await call('groupStatus');need(v.checkpoint.epoch===status.activeEpoch,'wrong witnessed epoch');witnessCounts.checkpoints++}
       else witnessCounts.pendingCheckpointBlocked++
     }
     if(commitAdmission){const h=(await anchor.head()).checkpoint;const proof=await call('inspectGroupCommitAdmission',m.commitId);need(h?.commit?.commitId===m.commitId&&h.commit.readId===state.readId&&proof?.checkpointHash===digest(h),'gate commit not reserved before delivery')}
     await checkpoint('witnessed')
     const verified=async(id,phase,expected)=>{
       const opts={member:id,url:sinks.get(id).url,...(guardQuorum?{timeout:9000}:{})},v=witnessedReads?await readWitnessedGroup(authority,anchor,pin,opts):await readVerifiedGroup(authority,opts)
       is(v,expected)
       if(expected==='verified'){need(v.binding.member===id&&v.binding.commitId===m.commitId&&v.binding.epoch===state.epoch&&checker(state.source,v.result),'wrong read proof');readCounts.finalVerified++}
       else{need(!Object.hasOwn(v,'result')&&!Object.hasOwn(v,'binding'),'blocked proof leaked result');readCounts[phase==='before'?'beforeDispatchBlocked':phase==='pending'?'pendingBlocked':'finalBlocked']++}
     }
     if(verifiedReads)for(const id of members)await verified(id,'before','blocked')
     const update=async()=>{for(const source of c.updates??[]){
       const msgs=await call('prepareGroup',source)
       if(verifiedReads)for(const id of members)await verified(id,'pending','blocked')
       await checkpoint('blocked')
       if(managedFence){
         const opts=id=>({intent:msgs.intent,member:id,url:sinks.get(id).url,owner:'runner-fence',...(guardQuorum?{timeout:9000}:{})})
         const fault=c.mode==='before-ack'?'drop-after':'drop-before'
         is(await d.call('dispatchFenceOnce',{...opts(C),fault}),'retry')
         for(const id of [A,B])is(await d.call('dispatchFenceOnce',opts(id)),'acked')
         const pending=await call('finishGroup',msgs.intent);is(pending,'pending');need(digest(pending.missing)===digest([C])&&!await call('current'),'premature publication')
         const q=await call('fenceStatus',msgs.intent.epoch);await call('advanceFenceClock',q.rows.find(r=>r.member===C).nextAt-q.now)
         const retry=await d.call('dispatchFenceOnce',opts(C));is(retry,'acked');need(retry.receiver===(fault==='drop-after'?'idempotent':'fenced'),'fence replay mismatch')
         const done=await call('fenceStatus',msgs.intent.epoch);need(done.rows.every(r=>r.acked&&!r.lease),'missing durable fence ACK')
         fenceClaims+=done.rows.reduce((n,r)=>n+r.claims,0);fenceRecoveries++
         if(witnessAdmission){is(await call('finishGroup',msgs.intent),'rejected');is(await admit(a,w,msgs.intent),'published');admissionCount++}
         else is(await call('finishGroup',msgs.intent),'published')
       }else{
         for(const f of msgs){const r=await send(f.body.member,'fence',f);is(r,'fenced');is(await call('ackGroupFence',r.ack),'recorded')}
         is(await call('finishGroup'),'published')
       }
       await checkpoint('witnessed')
     }}
     const advance=async id=>{const s=await q(id);await call('advanceGroupClock',Math.max(0,s.nextAt-s.now))}
     let partial=false,recovery=null
     if(c.mode==='stable'){
       if(c.regime==='stable-gross'){
         is(await step(A,{dispatch:'drop-after'}),'retry');is(await step(B),'delivered');is(await step(C),'delivered')
         need((await call('groupStatus')).aggregate==='partial','lost ACK aggregate');partial=true
         await advance(A);const v=await step(A);is(v,'delivered');need(v.operation==='lookup'&&v.receiver==='existing','missing receipt recovery');recovery='lookup'
       }else if(c.regime==='stable-net'){
         is(await step(C,{dispatch:'drop-before'}),'retry');is(await step(A),'delivered');is(await step(B),'delivered')
         need((await call('groupStatus')).aggregate==='partial','partial');partial=true
         await advance(C);const v=await step(C);is(v,'delivered');need(v.operation==='dispatch','no retry delivery');recovery='retry'
       }else if(c.regime==='stable-fresh-version'){
         is(await step(A),'delivered');is(await step(B),'delivered')
         need((await call('groupStatus')).aggregate==='partial','partial');partial=true
         for(let j=0;j<3;j++){is(await step(C,{dispatch:'drop-before'}),'retry');await advance(C)}
         const v=await step(C);is(v,'exhausted');need(v.operation==='seal'&&(await call('groupStatus')).aggregate==='mixed-terminal','unproven terminal')
       }else{is(await step(A),'delivered');need((await call('groupStatus')).aggregate==='partial','partial');partial=true;is(await step(B),'delivered');is(await step(C),'delivered')}
     }else if(c.mode==='before-claim'){
       await update();for(const id of members)is(await step(id),'idle')
     }else{
       const claims=Object.fromEntries(await Promise.all(members.map(async id=>[id,await call('claimGroup',id,'runner')])))
       for(const cl of Object.values(claims))is(cl,'claimed')
       let applied
       if(c.mode==='before-ack'){applied=await send(A,'dispatch',claims[A].message);is(applied,'applied')}
       await update()
       for(const id of members)is(await send(id,'dispatch',claims[id].message),'rejected')
       if(applied)is(await call('settleGroup',A,'runner',claims[A].lease.id,applied.ack),'rejected')
     }
     const last=await call('inspectGroup',m.commitId),audits=await Promise.all(members.map(id=>send(id,'audit'))),states=await Promise.all(members.map(q))
     const delivered=audits.filter(r=>r.current&&r.current.epoch===last.activeEpoch&&checker(last.source,r.current.result)).length,exhausted=last.destinations.filter(r=>r.status==='exhausted').length,revoked=last.destinations.filter(r=>r.status==='revoked').length
     const expected=c.mode!=='stable'?0:c.regime==='stable-fresh-version'?2:3
     if(verifiedReads)for(const [i,id] of members.entries())await verified(id,'final',audits[i].current?'verified':'blocked')
     need(delivered===expected&&audits.every(r=>!r.current||r.current.epoch===last.activeEpoch&&checker(last.source,r.current.result)), 'stale or wrong managed delivery')
     need(c.mode==='stable'?last.destinations.filter(r=>r.status==='delivered'&&r.ackHash).length===expected&&exhausted===3-expected:revoked===3&&audits.every(r=>!r.current),'source status mismatch')
     need(states.every(s=>s.deliveries<=3&&!s.lease)&&audits.every(r=>r.duplicateEffects===0),'budget or duplicate effect')
     if(effectAdmission)need(audits.every(r=>r.effectReceipts===r.effects),'receiver admission receipt mismatch')
     const historical=audits.reduce((n,r)=>n+r.effects,0),seals=audits.reduce((n,r)=>n+r.seals,0)
     need(historical===(c.mode==='stable'?expected:c.mode==='before-ack'?1:0)&&seals===exhausted,'effect/seal mismatch')
     let lifetimeApplications=0,guardTransitions=0,guardAligned=0,guardReplicaTransitions=0,guardReplicaAligned=0,repairWitnessAligned=0
     if(destinationEffects){
       need(new Set([a.pid,d.pid,w.pid,...[...sinks.values(),...destinations.values()].map(x=>x.pid)]).size===9,'destination process separation')
       const dst=await Promise.all(members.map(id=>remoteHttp(destinations.get(id).url,'audit')))
       if(destinationGuarded){
         need(new Set([a.pid,d.pid,w.pid,...[...sinks.values(),...destinations.values(),...[...guards.values()].flat()].map(x=>x.pid)]).size===(guardQuorum?21:12),'guard process separation')
         const gs=await Promise.all(members.map(async id=>guardQuorum?Promise.all(guards.get(id).map(r=>remoteHttp(r.url,'audit'))):[await remoteHttp(guards.get(id).url,'audit')]))
         need(gs.every((rs,i)=>rs.every(g=>!g.pending&&g.reserved===0&&g.head===dst[i].guardHead&&g.finished===rs[0].finished)),'guard/destination history mismatch')
         guardTransitions=gs.reduce((n,rs)=>n+rs[0].finished,0);guardAligned=gs.length
         guardReplicaTransitions=gs.flat().reduce((n,g)=>n+g.finished,0);guardReplicaAligned=gs.flat().length
         if(repairWitnessed){
           need(new Set([a.pid,d.pid,w.pid,...[...sinks.values(),...destinations.values(),...[...guards.values()].flat(),...repairWitnessWorkers.values()].map(x=>x.pid)]).size===24,'repair witness process separation')
           for(const id of members){
             const witnessed=await remoteHttp(repairWitnessWorkers.get(id).url,'audit')
             for(let i=0;i<4;i++){
               const cfg=JSON.parse(guardConfigs.get(id)[i]),g=openDestinationGuard(guardPaths.get(id)[i],cfg.privateKey,{repairWitness:cfg.repairWitness})
               try{
                 const local=g.repairCertificateAudit(),r=witnessed.find(x=>x.target===guardPins.get(id).replicas[i].id)
                 need(r?.count===local.count&&r.root===local.root&&local.count===(i===3?1:0)&&(!repairPrepared||r.prepared===null),'repair witness terminal checkpoint mismatch');repairWitnessAligned++
               }finally{g.close()}
             }
           }
         }
       }
       lifetimeApplications=dst.reduce((n,r)=>n+r.applications,0)
       need(lifetimeApplications===historical&&dst.every((r,i)=>r.applications===r.distinctEffects&&r.applications===audits[i].destinationReceipts&&r.seals===audits[i].seals),'destination lifetime or seal mismatch')
     }
     const again=verifyEnqueued(p,c,spec,null,keys);need(again.x.commitHash===x.commitHash,'sealed runner row changed')
     rows.push({id:c.id,...(repairWitnessed?{repairPages,repairWitnessAligned}:{}),...(repairRecovered?{recoveredRepairPages}:{}),...(repairReadiness?{readinessBlocked,readinessAligned}:{}),...(repairJobs?{recoveryJobReady,recoveryJobClaims}:{}),...(repairReconcile?{recoveryReconcileReady,recoveryReconcileClaims}:{}),...(guardQuorum?{guardReplicaTransitions,guardReplicaAligned}:{}),...(destinationGuarded?{guardTransitions,guardAligned}:{}),...(destinationEffects?{lifetimeApplications}:{}),...(effectAdmission?{effectReceipts:audits.reduce((n,r)=>n+r.effectReceipts,0)}:{}),...(commitAdmission?{commitAdmissions:1}:{}),...(witnessAdmission?{admissionCount}:{}),...(witnessedReads?{witnessCounts}:{}),...(verifiedReads?{readCounts}:{}),...(managedBootstrap?{bootstrapClaims,bootstrapRecoveries}:{}),...(managedFence?{fenceClaims,fenceRecoveries}:{}),mode:c.mode,epoch:last.epoch,activeEpoch:last.activeEpoch,delivered,exhausted,revoked,historical,seals,partial,recovery,claims:states.map(s=>({member:s.member,delivery:s.deliveries,reconcile:s.reconciles})),rawModelResult:false,rowCommitHash:x.commitHash,commitIdHash:digest(m.commitId)})
   }finally{if(a)await a.close();if(d)await d.close();if(w)await w.close();for(const r of sinks.values())await r.close();for(const r of destinations.values())await r.close();for(const r of [...guards.values()].flat())await r.close();await closeRepairWitnesses()}
 }
 const sum=k=>rows.reduce((n,r)=>n+r[k],0)
 const readTotals=verifiedReads?Object.fromEntries(['beforeDispatchBlocked','pendingBlocked','finalVerified','finalBlocked'].map(k=>[k,rows.reduce((n,r)=>n+r.readCounts[k],0)])):{}
 const witnessTotals=witnessedReads?Object.fromEntries(['checkpoints','pendingCheckpointBlocked'].map(k=>[k,rows.reduce((n,r)=>n+r.witnessCounts[k],0)])):{}
 const s={schema:'dsh-hindsight-tuner/managed-group-runner-summary@1',runHash:digest(spec),planHash:digest(plan),rows,summary:{...(repairWitnessed?{repairPages:sum('repairPages'),repairWitnessAligned:sum('repairWitnessAligned')}:{}),...(repairRecovered?{recoveredRepairPages:sum('recoveredRepairPages')}:{}),...(repairReadiness?{readinessBlocked:sum('readinessBlocked'),readinessAligned:sum('readinessAligned')}:{}),...(repairJobs?{recoveryJobReady:sum('recoveryJobReady'),recoveryJobClaims:sum('recoveryJobClaims')}:{}),...(repairReconcile?{recoveryReconcileReady:sum('recoveryReconcileReady'),recoveryReconcileClaims:sum('recoveryReconcileClaims')}:{}),...(guardQuorum?{guardReplicaTransitions:sum('guardReplicaTransitions'),guardReplicaAligned:sum('guardReplicaAligned')}:{}),...(destinationGuarded?{guardTransitions:sum('guardTransitions'),guardAligned:sum('guardAligned')}:{}),...(destinationEffects?{lifetimeApplications:sum('lifetimeApplications')}:{}),...(effectAdmission?{effectReceipts:sum('effectReceipts')}:{}),...(commitAdmission?{commitAdmissions:sum('commitAdmissions')}:{}),...(witnessAdmission?{admissionCount:sum('admissionCount')}:{}),...witnessTotals,...readTotals,enqueued:rows.length,destinations:rows.length*3,fullyDelivered:rows.filter(r=>r.delivered===3).length,mixedTerminal:rows.filter(r=>r.delivered>0&&r.exhausted>0).length,revokedEpisodes:rows.filter(r=>r.revoked===3).length,delivered:sum('delivered'),exhausted:sum('exhausted'),revoked:sum('revoked'),partialEpisodes:rows.filter(r=>r.partial).length,recoveries:rows.filter(r=>r.recovery).length,rawModelResults:0,staleCurrent:0,...(managedBootstrap?{bootstrapClaims:sum('bootstrapClaims'),bootstrapRecoveries:sum('bootstrapRecoveries')}:{}),...(managedFence?{fenceClaims:sum('fenceClaims'),fenceRecoveries:sum('fenceRecoveries')}: {})}}
 atomicJson(join(out,'summary.json'),s);return s
}
