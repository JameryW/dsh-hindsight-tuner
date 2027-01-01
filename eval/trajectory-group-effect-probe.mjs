/** Real SQLite backups/restores, independent subprocesses and receiver HTTP.
 * V29 matched control uses identical fence protocol but no admission pin. */
import {DatabaseSync} from 'node:sqlite'
import {generateKeyPairSync,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeAuthority} from './trajectory-publication-cas.mjs'
import {initializeDestinationGuard,openDestinationGuard,bindGuardRepairWitness,repairGuardCall,collectGuardRepair,repairDestinationGuard,destinationGuardCall,collectGuardRepairPage,repairDestinationGuardPage,guardRepairStatus,checkGuardRepairReadiness,requestGuardRecoveryTicket,recoverExactGuardTicket,continueDestinationGuardPageFixed,previewFixedGuardIntent,applyFixedGuardIntent,guardRepairStatusReceipt} from './trajectory-group-destination-guard.mjs'
import {initializeGuardRepairWitness,repairWitnessCall,retrieveGuardRepairIntent} from './trajectory-guard-repair-witness.mjs'
import {signed,MANIFEST_KIND,recordHash} from './trajectory-guard-repair-wire.mjs'
import {campaignReadinessCall,campaignReadinessRequest,verifiedCampaignReadiness,READINESS_RESPONSE} from './trajectory-campaign-readiness.mjs'
import {initializeGuardRecoveryJobs} from './trajectory-guard-recovery-jobs.mjs'
import {initializeGroupDestination,openGroupDestination,enrollDestinationReadiness} from './trajectory-group-destination.mjs'
import {openFixedGuardIntents,enrollFixedReadinessPin} from './trajectory-guard-fixed-intents.mjs'
import {initializeGroupReceiver} from './trajectory-group-receiver.mjs'
import {initializeGroupWitness} from './trajectory-group-witness.mjs'
import {remoteWorker,remoteHttp} from './trajectory-remote-probe.mjs'
import {freezeGroupPlan} from './trajectory-group-probe.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {admitGroupCommit} from './trajectory-group-commit-admission.mjs'
import {admitGroupEpoch} from './trajectory-group-admission.mjs'
import {readWitnessedGroup} from './trajectory-witnessed-reader.mjs'
import {digest} from './trajectory.mjs'
import {need} from './trajectory-remote-wire.mjs'
const {gross,net}=freezeGroupPlan(),members=['a:1','b:1'],[A,B]=members


const cases=['valid-dispatch','same-permit-idempotent','wrong-member','wrong-witness','witness-unconfigured','witness-death','witness-drop-before','witness-drop-after','bad-signature','replayed-signature','receiver-lost-ack','receiver-restart','receiver-death-after-authorization','atomic-effect-abort','bounded-witness-partition','seal-current','old-lookup-seal','late-authorized-fence','paired-rollback-matched','reserved-epoch-rollback','source-only-rollback','correct-newer-restore','same-epoch-rollback-limit']
const is=(r,s)=>need(r?.status===s,'unexpected '+JSON.stringify(r))
const wait=async fn=>{const end=Date.now()+5000;while(Date.now()<end){if(fn())return;await new Promise(ok=>setTimeout(ok,10))}throw Error('hold timeout')}
export const freezeEffectPlan=()=>({schema:'dsh-hindsight-tuner/group-effect-admission-plan@1',cases,members,gross,net,scope:'fresh receiver effect admission; independent live witness outside stopped-worker restore; actual SQLite HTTP subprocess; no model'})
export async function effectFixture(opt=true,withDestination=false,withGuard=false,withQuorum=false,withRepairWitness=false,withPreparedRepair=false,withRecoveryJobs=false,withCampaignReadiness=false){
 const dir=mkdtempSync(join(tmpdir(),'group-admission-')),path=join(dir,'source.sqlite'),wp=join(dir,'witness.sqlite'),pin={id:randomUUID(),namespace:'fixture-v30'},pair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),keys=Object.fromEntries(members.map(m=>[m,randomUUID()+randomUUID()])),workers=[],sinks=new Map(),paths=new Map(),f={events:[],crashes:0,restores:0,weakAccepted:0,limitAccepted:0,checks:0}
 const destinations=new Map(),destPaths=new Map(),destConfig=new Map(),guards=new Map(),guardPaths=new Map(),guardConfigs=new Map(),replicas=new Map(),replicaPaths=new Map(),replicaConfigs=new Map()
 const repairPins=new Map(),repairWitnesses=new Map(),repairWitnessPaths=new Map(),repairWitnessConfigs=new Map()
 need(!withRepairWitness||withQuorum,'repair witness requires a pinned quorum')
 need(!withPreparedRepair||withRepairWitness,'prepared repair requires repair witness')
 need(!withRecoveryJobs||withPreparedRepair,'recovery jobs require prepared repair')
 need(!withCampaignReadiness||withPreparedRepair,'readiness requires prepared repair')
 f.destinations=destinations;f.guards=guards;f.replicas=replicas;f.repairWitnesses=repairWitnesses
 const start=async(role,p,k)=>{const w=await remoteWorker(role,p,k);workers.push(w);return w}
 const authority=()=>start('group-authority',path,JSON.stringify(keys)),dispatcher=()=>start('group-dispatcher',path,JSON.stringify(keys)),witness=()=>start('group-witness',wp,JSON.stringify({...pin,admissionPrivateKey:pair.privateKey}))
 f.abortEffect=()=>{const db=new DatabaseSync(paths.get(A));try{db.exec("CREATE TRIGGER reject_effect BEFORE INSERT ON effect_receipts BEGIN SELECT RAISE(ABORT,'injected'); END")}finally{db.close()}}
 f.clearAbort=()=>{const db=new DatabaseSync(paths.get(A));try{db.exec('DROP TRIGGER reject_effect')}finally{db.close()}}
 f.cleanup=async()=>{for(const w of workers)await w.close();rmSync(dir,{recursive:true,force:true})}
 f.kill=async w=>{const d=await w.kill();need(d.signal||d.code!==0,'not a hard death');f.crashes++}
 f.restartSource=async()=>{await f.kill(f.a);f.a=await authority()}
 const receiver=(m,p,url=f.w.url,destUrl=destinations.get(m)?.url)=>start('group-receiver',p,opt?JSON.stringify({memberKey:keys[m],witnessUrl:url,destinationUrl:destUrl,...(withQuorum?{destinationTimeout:8000}:{})}):keys[m])
 f.abortDestination=m=>{const db=new DatabaseSync(destPaths.get(m));try{db.exec("CREATE TRIGGER reject_outcome BEFORE INSERT ON outcomes BEGIN SELECT RAISE(ABORT,'injected'); END")}finally{db.close()}}
 f.clearDestinationAbort=m=>{const db=new DatabaseSync(destPaths.get(m));try{db.exec('DROP TRIGGER reject_outcome')}finally{db.close()}}
 f.destinationAudit=m=>remoteHttp(destinations.get(m).url,'audit')
 f.destinationFault=(m,fault)=>destinations.get(m).call('destinationFault',fault)
 const startDestination=m=>{const {readinessPin,readinessKey,readinessDeferred,...cfg}=destConfig.get(m);return start('group-destination',destPaths.get(m),JSON.stringify({...cfg,...(readinessPin&&!readinessDeferred?{readinessPin,readinessKey}:{}),...(withGuard?{guardUrl:withQuorum?replicas.get(m).map(w=>w.url):guards.get(m).url}:{})}))}
 f.reopenDestination=async m=>{const old=destinations.get(m);await old.close();destinations.set(m,await startDestination(m));await f.reopen(m)}
 f.replicaAudit=async m=>Promise.all(replicas.get(m).map(async w=>{try{return await remoteHttp(w.url,'audit')}catch{return null}}))
 const repairArgs=m=>[replicas.get(m).map(w=>w.url),repairPins.get(m).group,repairPins.get(m).destinationPin,destConfig.get(m).privateKey]
 f.repair=(m,i)=>repairDestinationGuard(...repairArgs(m),i)
 f.repairPage=(m,i)=>repairDestinationGuardPage(...repairArgs(m),i)
 f.continueFixed=(m,i,goal)=>continueDestinationGuardPageFixed(...repairArgs(m),i,goal)
 f.previewFixed=(m,i,goal)=>previewFixedGuardIntent(...repairArgs(m),i,goal)
 f.applyFixed=(m,i,intent)=>{const [urls,group,pin,key]=repairArgs(m);return applyFixedGuardIntent(urls[i],group,pin,key,intent)}
 f.fixedClientDb=(label,fn)=>{const db=new DatabaseSync(join(dir,'fixed-'+label+'.sqlite'));try{return fn(db)}finally{db.close()}}
 f.fixedClient=async(m,label='intent',options)=>{const [urls,group,pin,key]=repairArgs(m);return start('fixed-intent-client',join(dir,'fixed-'+label+'.sqlite'),JSON.stringify({urls,group,pin,key,options}))}

 // Only the Destination worker receives the private readiness key.
 f.readinessPin=m=>destConfig.get(m).readinessPin??null
 f.enrollFixedReadiness=(m,label='intent',override=f.readinessPin(m))=>{const [,group,pin]=repairArgs(m);return enrollFixedReadinessPin(join(dir,'fixed-'+label+'.sqlite'),group,pin,override)}
 f.fixedReadinessOpenError=(m,label,options)=>{const [,group,pin]=repairArgs(m);try{const l=openFixedGuardIntents(join(dir,'fixed-'+label+'.sqlite'),group,pin,options);l.close();return null}catch(e){return e.message}}
 f.destinationReadinessOpenError=(m,options)=>{const cfg=destConfig.get(m);try{const d=openGroupDestination(destPaths.get(m),cfg.memberKey,cfg.privateKey,options);d.close();return null}catch(e){return e.message}}
 f.enrollDestinationReadiness=(m,override=f.readinessPin(m),groupOverride=null)=>{const [,group,pin]=repairArgs(m);return enrollDestinationReadiness(destPaths.get(m),groupOverride??group,pin,override)}
 f.destinationReadinessDb=(m,fn)=>{const db=new DatabaseSync(destPaths.get(m));try{return fn(db)}finally{db.close()}}
 f.activateReadinessForTest=async m=>{destConfig.get(m).readinessDeferred=false;await f.reopenDestination(m)}
 f.destinationReadinessKeyForTest=m=>destConfig.get(m).readinessKey
 f.requestIdentityForTest=m=>repairPins.get(m).destinationPin
 f.guardIdentityForTest=(m,i)=>repairPins.get(m).group.replicas[i]
 f.campaignReadinessDirect=(m,proof,url=null,signer=f.readinessPin(m))=>{const [,group,pin,key]=repairArgs(m);return campaignReadinessCall(url??destinations.get(m).url,group,pin,signer,key,proof)}
 f.campaignReadinessVerify=(m,receipt,signer=f.readinessPin(m))=>{const [,group,pin]=repairArgs(m);return verifiedCampaignReadiness(group,pin,signer,receipt.request,receipt.response)}
 f.signCampaignReadinessForTest=(m,value,requestKey=false,domain=READINESS_RESPONSE)=>signed(destConfig.get(m)[requestKey?'privateKey':'readinessKey'],domain,value)
 f.testDestinationHead=(m,head)=>{const db=new DatabaseSync(destPaths.get(m));try{db.prepare('UPDATE destination_guard SET head=? WHERE singleton=1').run(head)}finally{db.close()}}
 f.campaignReadinessRequest=(m,proof,nonce,signer=f.readinessPin(m))=>{const [,group,pin,key]=repairArgs(m);return campaignReadinessRequest(group,pin,signer,key,proof,nonce)}
 f.campaignReadinessLegacyRequest=(m,proof,nonce)=>{const [,group,pin,key]=repairArgs(m);const request={destinationId:pin.id,groupHash:digest(group),nonce,proof};const s=signed(key,'campaign-goal-readiness-request',request);return {request,signature:s.signature}}
 f.campaignReadinessRaw=(m,body)=>remoteHttp(destinations.get(m).url,'destinationCampaignReadiness',body)
 f.forgedReadinessForTest=async(m,proof)=>{
   const [urls,group,pin,key]=repairArgs(m),request=f.campaignReadinessRequest(m,proof,'caller-forged-fresh'),requestHash=digest(request)
   const rounds=await Promise.all([1,2].map(round=>Promise.all(urls.map((url,target)=>guardRepairStatusReceipt(url,group,pin,key,target,digest({requestHash,round,target}))))))
   const before={head:proof.intent.challenge.value.anchor.head,groupHash:digest(group)}
   return {request,response:f.signCampaignReadinessForTest(m,{requestHash,status:'ready-at-check',before,after:before,rounds},true)}
 }
 f.repairPageCollect=(m,i,c)=>collectGuardRepairPage(...repairArgs(m),i,c)
 f.repairCall=(m,i,op,challenge=null,certificate=null)=>{const [urls,group,pin,key]=repairArgs(m);return repairGuardCall(urls[i],group.replicas[i],pin,key,op,challenge,certificate)}
 f.repairCollect=(m,i,c)=>collectGuardRepair(...repairArgs(m),i,c)
 f.guardManual=(m,i,op,prior=null,next=null)=>{const [urls,group,pin,key]=repairArgs(m);return destinationGuardCall(urls[i],group.replicas[i],pin,key,op,prior,next)}
 // V38 test-only projection inspection and injected SQLite faults.
 // V39 fault injection is confined to disposable fixture guard files.
 // Test-only access to the disposable local recovery ledger for schema migration.
 f.recoveryJobDb=(m,fn)=>{const db=new DatabaseSync(destConfig.get(m).recoveryJobPath);try{return fn(db)}finally{db.close()}}
 f.certificateDb=(m,i,fn)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{return fn(db)}finally{db.close()}}
 const openReplica=(m,i,override=undefined)=>{const cfg=JSON.parse(replicaConfigs.get(m)[i]);return openDestinationGuard(replicaPaths.get(m)[i],cfg.privateKey,{repairWitness:override===undefined?cfg.repairWitness??null:override})}
 f.certificateAudit=(m,i)=>{const g=openReplica(m,i);try{return g.repairCertificateAudit()}finally{g.close()}}
 f.certificateProof=(m,i)=>{const g=openReplica(m,i);try{return g.repairCertificateProof()}finally{g.close()}}
 f.repairWitnessOpenError=(m,i,override)=>{try{const g=openReplica(m,i,override);g.close();return null}catch(e){return e.message}}
 f.repairWitnessAudit=async(m,i)=>{const a=await remoteHttp(repairWitnesses.get(m).url,'audit');return a.find(x=>x.target===repairPins.get(m).group.replicas[i].id)}
 f.repairWitnessFault=(m,i,op,kind)=>repairWitnesses.get(m).call('repairWitnessFault',{op,kind,targetId:repairPins.get(m).group.replicas[i].id})
 f.retrieveRepairIntent=(m,i,manifest,overrideTarget=null)=>{const cfg=JSON.parse(replicaConfigs.get(m)[i]);return retrieveGuardRepairIntent(cfg.repairWitness,overrideTarget??repairPins.get(m).group.replicas[i],cfg.privateKey,manifest)}
 f.recoverRepair=(m,i)=>f.repairCall(m,i,'repair-page-recover')
 f.recoveryTicket=(m,i)=>{const [urls,group,pin,key]=repairArgs(m);return requestGuardRecoveryTicket(urls[i],group,pin,key,i)}
 f.recoverExact=(m,i,ticket)=>{const [urls,group,pin,key]=repairArgs(m);return recoverExactGuardTicket(urls[i],group,pin,key,ticket)}
 f.repairStatus=(m,i,urlOverride=null,groupOverride=null)=>{const [urls,group,pin,key]=repairArgs(m);return guardRepairStatus(urlOverride??urls[i],groupOverride??group,pin,key,i)}
 f.repairReadiness=(m,i)=>checkGuardRepairReadiness(...repairArgs(m),i)
 f.destinationRepairReadiness=(m,i)=>destinations.get(m).call('destinationRepairReadiness',i)
 f.repairStatusWrongGroup=(m,i)=>{const [urls,group,pin,key]=repairArgs(m);return guardRepairStatus(urls[i],{...group,id:randomUUID()},pin,key,i)}
 f.repairReadinessDuplicate=(m,i)=>{const [urls,group,pin,key]=repairArgs(m);return checkGuardRepairReadiness([urls[0],urls[0],urls[2],urls[3]],group,pin,key,i)}
 // Test-only: bypass the target's application checks using the disposable
 // fixture signing key, so the independent Witness rejection is exercised.
 f.testSignFixedChallenge=(m,i,value)=>signed(JSON.parse(replicaConfigs.get(m)[i]).privateKey,'destination-guard-page-challenge',value)
 f.testSignRepairSuccessor=(m,i,challenge,votes,tip)=>{
   const cfg=JSON.parse(replicaConfigs.get(m)[i]),prior=f.certificateProof(m,i).manifest.value,record={challenge,votes,pending:null}
   return {record,manifest:signed(cfg.privateKey,MANIFEST_KIND,{...prior,count:prior.count+1,root:recordHash(prior.root,record),anchor:tip})}
 }
 f.repairWitnessManual=(m,i,op,manifest,record=null,overridePin=null)=>{const cfg=JSON.parse(replicaConfigs.get(m)[i]);return repairWitnessCall(cfg.repairWitness.url,overridePin??cfg.repairWitness.pin,repairPins.get(m).group.replicas[i],cfg.privateKey,op,manifest,record,Boolean(cfg.repairWitness.prepared))}
 f.backupRepairWitness=(m,label)=>{const p=repairWitnessPaths.get(m),db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}
 f.restartRepairWitness=async(m,label=null)=>{
   await repairWitnesses.get(m).close()
   const p=repairWitnessPaths.get(m),cfg=repairWitnessConfigs.get(m)
   if(label!==null){for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p);f.restores++}
   const w=await start('guard-repair-witness',p,cfg.privateKey);repairWitnesses.set(m,w)
   const ws=replicas.get(m),configs=replicaConfigs.get(m),paths=replicaPaths.get(m)
   for(let i=0;i<4;i++){await ws[i].close();const c=JSON.parse(configs[i]);c.repairWitness.url=w.url;configs[i]=JSON.stringify(c);ws[i]=await start('destination-guard',paths[i],configs[i])}
   await f.reopenDestination(m)
 }

 f.prefixSnapshot=(m,i)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{return db.prepare('SELECT idx AS count,head,root FROM guard_prefix ORDER BY idx').all()}finally{db.close()}}
 f.prefixAbort=(m,i,enabled)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{db.exec(enabled?"CREATE TRIGGER prefix_abort BEFORE INSERT ON guard_prefix BEGIN SELECT RAISE(ABORT,'injected'); END":"DROP TRIGGER prefix_abort")}finally{db.close()}}
 f.prefixAlter=(m,i,kind)=>{
   const db=new DatabaseSync(replicaPaths.get(m)[i]);try{
     if(kind==='drop')db.exec('DROP TABLE guard_prefix')
     else if(kind==='corrupt')db.prepare('UPDATE guard_prefix SET root=? WHERE idx=1').run(digest('wrong-root'))
     else if(kind==='missing')db.exec('DELETE FROM guard_prefix WHERE idx=1')
     else if(kind==='extra'){const t=db.prepare('SELECT idx FROM guard_prefix ORDER BY idx DESC LIMIT 1').get();db.prepare('INSERT INTO guard_prefix VALUES(?,?,?)').run(t.idx+1,digest('extra-head'),digest('extra-root'))}
     else if(kind==='old-write'){const s=db.prepare('SELECT head FROM guard_state').get(),next=digest('legacy-write');db.exec('BEGIN IMMEDIATE');db.prepare("INSERT INTO guard_journal(prior,next,status) VALUES(?,?,'finished')").run(s.head,next);db.prepare('UPDATE guard_state SET head=?').run(next);db.exec('COMMIT')}
     else throw Error('unknown projection fault')
   }finally{db.close()}
 }
 f.prefixOpenError=(m,i)=>{try{const g=openReplica(m,i);g.close();return null}catch(e){return e.message}}
 f.prefixQueryPlan=(m,i)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{return db.prepare('EXPLAIN QUERY PLAN SELECT idx AS count,head,root FROM guard_prefix WHERE idx>? ORDER BY idx LIMIT ?').all(1,32).map(x=>x.detail)}finally{db.close()}}
 f.repairAnchorAbort=(m,i,enabled)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{db.exec(enabled?"CREATE TRIGGER repair_anchor_abort BEFORE INSERT ON guard_repair_anchor BEGIN SELECT RAISE(ABORT,'injected'); END":"DROP TRIGGER repair_anchor_abort")}finally{db.close()}}
 f.repairAbort=(m,i,enabled)=>{const db=new DatabaseSync(replicaPaths.get(m)[i]);try{db.exec(enabled?"CREATE TRIGGER repair_abort BEFORE UPDATE OF head ON guard_state BEGIN SELECT RAISE(ABORT,'injected'); END":"DROP TRIGGER repair_abort")}finally{db.close()}}
 f.replicaFault=(m,i,op,kind)=>replicas.get(m)[i].call('guardFault',{op,kind})
 f.backupGuard=(m,i,label)=>{const p=withQuorum?replicaPaths.get(m)[i]:guardPaths.get(m),db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}
 f.restartReplica=async(m,i)=>{
   const ws=replicas.get(m);await ws[i].close();ws[i]=await start('destination-guard',replicaPaths.get(m)[i],replicaConfigs.get(m)[i]);await f.reopenDestination(m)
 }
 f.restoreGuard=async(m,i,label)=>{
   const ws=withQuorum?replicas.get(m):[guards.get(m)],p=withQuorum?replicaPaths.get(m)[i]:guardPaths.get(m)
   await ws[i].close();for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p)
   ws[i]=await start('destination-guard',p,withQuorum?replicaConfigs.get(m)[i]:guardConfigs.get(m))
   if(!withQuorum)guards.set(m,ws[i])
   await f.reopenDestination(m);f.restores++
 }
 f.guardAudit=m=>remoteHttp(guards.get(m).url,'audit')
 f.guardFault=(m,op,kind)=>guards.get(m).call('guardFault',{op,kind})
 f.guardRestart=async m=>{await guards.get(m).close();guards.set(m,await start('destination-guard',guardPaths.get(m),guardConfigs.get(m)));await f.reopenDestination(m)}
 f.transitionFault=(m,stage)=>destinations.get(m).call('transitionFault',stage)
 f.releaseTransition=m=>destinations.get(m).call('releaseTransition')
 f.backupDestination=(m,label)=>{const p=destPaths.get(m),db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}
 f.restoreDestination=async(m,label)=>{await destinations.get(m).close();const p=destPaths.get(m);for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p);destinations.set(m,await startDestination(m));await f.reopen(m);f.restores++}
 f.reopenWithDestination=async(m,url)=>{await sinks.get(m).close();sinks.set(m,await receiver(m,paths.get(m),f.w.url,url))}
 f.receiverHeld=m=>sinks.get(m).held
 f.receiverUrl=m=>sinks.get(m).url
 f.reopen=async(m,url=f.w.url)=>{await sinks.get(m).close();sinks.set(m,await receiver(m,paths.get(m),url))}
 f.restartWitness=async()=>{f.w=await witness();for(const m of members)await f.reopen(m)}
 f.send=(m,op,msg,opts)=>remoteHttp(sinks.get(m).url,op,msg,withQuorum?{timeout:9000,...opts}:opts)
 f.audit=m=>f.send(m,'audit')
 f.claim=async(m=A)=>{const r=await f.call('claimGroup',m,'effect');is(r,'claimed');return r}
 f.step=(m=A,faults={})=>f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery',faults,...(withQuorum?{timeout:9000}:{})})
 f.fail=async(m,c)=>{const r=await f.call('failGroup',m,'effect',c.lease.id);is(r,'retry');const t=(await f.call('groupDispatchClock')).now;await f.call('advanceGroupClock',r.nextAt-t)}
 f.waitRetry=async r=>{is(r,'retry');const t=(await f.call('groupDispatchClock')).now;await f.call('advanceGroupClock',r.nextAt-t)}
 f.check=async(m,n)=>{const a=await f.audit(m);need(a.effects===n&&a.duplicateEffects===0&&(!opt||a.effectReceipts===n),'unexpected effect/receipt count');f.checks++}
 f.receiverKill=async m=>{await f.kill(sinks.get(m));sinks.set(m,await receiver(m,paths.get(m)))}
 f.fault=async name=>f.w.call('effectFault',name)
 f.release=()=>f.w.call('releaseEffect')
 f.held=()=>f.w.held.includes('effect-authorized')
 f.effect=async(m,op,msg,expected)=>{const r=await f.send(m,op,msg);is(r,expected);if(expected==='rejected')need(!r.ack,'blocked operation returned ACK');f.events.push({kind:op,status:r.status,...(r.reason?{reason:r.reason}:{})});return r}
 f.call=(...args)=>f.a.call(...args)
 f.anchor={head:()=>f.w.call('head'),reserve:(...args)=>f.w.call('reserve',...args),record:(...args)=>f.w.call('record',...args)}
 f.source={prepareGroupAdmission:(...args)=>f.call('prepareGroupAdmission',...args),finishGroup:(...args)=>f.call('finishGroup',...args),validateGroupRead:(...args)=>f.call('validateGroupRead',...args)}
 f.head=async()=>(await f.anchor.head()).checkpoint
 f.status=()=>f.call('groupStatus')
 f.admit=async(intent,expected,anchor=f.anchor,identity=pin)=>{const r=await admitGroupEpoch(f.source,anchor,identity,intent);is(r,expected);f.events.push({kind:'admit',status:r.status,...(r.reason?{reason:r.reason}:{epoch:r.epoch})});return r}
 f.fence=async(i,m)=>is(await f.d.call('dispatchFenceOnce',{intent:i,member:m,url:sinks.get(m).url,owner:'fence',...(withQuorum?{timeout:9000}:{})}),'acked')
 f.fences=async i=>{for(const m of (await f.call('resumeGroup')).missing)await f.fence(i,m)}
 f.prepare=async source=>{const {intent}=await f.call('prepareGroup',source);await f.fences(intent);return intent}
 f.activate=async i=>{await f.fences(i);await f.admit(i,i.epoch===1?'activated':'published')}
 f.makeRequest=async()=>{const session=randomUUID(),r=await f.call('read',session);return {session,requestId:session,receipt:r.receipt,result:resolveRevenue(r.observed)}}
 f.commitAuthority={prepareGroupCommit:(...args)=>f.call('prepareGroupCommit',...args),finishGroupCommit:(...args)=>f.call('finishGroupCommit',...args)}
 f.anchor.reserveCommit=(...args)=>f.w.call('reserveCommit',...args)
 f.commit=async(q,expected='committed',anchor=f.anchor)=>{const r=await admitGroupCommit(f.commitAuthority,anchor,pin,q);if(expected!==null)is(r,expected);if(['committed','idempotent'].includes(r.status)){const proof=await f.call('inspectGroupCommitAdmission',r.commitId);need(proof?.commitId===r.commitId&&proof.epoch===r.epoch,'missing durable admission receipt')}f.events.push({kind:'commit',status:r.status,...(r.reason?{reason:r.reason}:{epoch:r.epoch})});return r}
 f.deliver=async()=>{for(const m of members)is(await f.d.call('dispatchGroupOnce',{member:m,url:sinks.get(m).url,owner:'delivery'}),'delivered')}
 f.read=async(expected,member=A)=>{const r=await readWitnessedGroup(f.source,f.anchor,pin,{member,url:sinks.get(member).url,...(withQuorum?{timeout:9000}:{})});if(expected!==null)is(r,expected);if(r.status==='blocked')need(!Object.hasOwn(r,'result'),'blocked result leaked');f.events.push({kind:'read',status:r.status,...(r.binding?{epoch:r.binding.epoch}:{reason:r.reason})});return r}
 const files=()=>[path,...paths.values()]
 f.backup=label=>{for(const p of files()){const db=new DatabaseSync(p);try{db.exec("VACUUM INTO '"+(p+'.'+label).replaceAll("'","''")+"'")}finally{db.close()}}}
 f.restore=async(label,{sourceOnly=false}={})=>{await f.a.close();await f.d.close();if(!sourceOnly)for(const w of sinks.values())await w.close();for(const p of sourceOnly?[path]:files()){for(const suffix of ['-wal','-shm'])rmSync(p+suffix,{force:true});copyFileSync(p+'.'+label,p)}f.a=await authority();f.d=await dispatcher();if(!sourceOnly)for(const [m,p] of paths)sinks.set(m,await receiver(m,p));f.restores++}
 try{
   initializeAuthority(path,gross,{group:{namespace:pin.namespace,token:randomUUID(),members,keys,dispatch:{clock:'manual'},fenceDispatch:{clock:'manual'},bootstrap:'managed',admission:{id:pin.id,publicKey:pair.publicKey},commitAdmission:true}})
   initializeGroupWitness(wp,pin,{admissionPublicKey:pair.publicKey,commitAdmission:true});f.a=await authority();f.d=await dispatcher();f.w=await witness()
   for(const m of members){
     const p=join(dir,m.replace(':','-')+'.sqlite');paths.set(m,p)
     let destinationPin=null
     if(withDestination){
       need(opt,'destination requires effect admission')
       const dPair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),dp=p+'.destination'
       destinationPin={id:randomUUID(),publicKey:dPair.publicKey};destPaths.set(m,dp);destConfig.set(m,{memberKey:keys[m],privateKey:dPair.privateKey})
       let guardPin=null
       if(withQuorum){
         need(withGuard,'quorum requires guarded destination')
         const ps=Array.from({length:4},()=>generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}))
         guardPin={id:randomUUID(),replicas:ps.map(p=>({id:randomUUID(),publicKey:p.publicKey}))};repairPins.set(m,{group:guardPin,destinationPin})
         const paths=ps.map((_,i)=>dp+'.guard-'+i),configs=ps.map(p=>JSON.stringify({privateKey:p.privateKey})),ws=[]
         replicaPaths.set(m,paths);replicaConfigs.set(m,configs);replicas.set(m,ws)
         for(let i=0;i<4;i++)initializeDestinationGuard(paths[i],{namespace:pin.namespace,member:m,destinationPin,guardPin:guardPin.replicas[i],guardGroup:guardPin})
         if(withRepairWitness){
           const pair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),witnessPin={id:randomUUID(),publicKey:pair.publicKey},wpath=dp+'.repair-witness'
           const initial=paths.map((p,i)=>{const g=openDestinationGuard(p,ps[i].privateKey);try{return g.repairCertificateProof()}finally{g.close()}})
           initializeGuardRepairWitness(wpath,{pin:witnessPin,group:guardPin,genesis:initial[0].manifest.value.genesis,destinationId:destinationPin.id,...(withPreparedRepair?{prepared:true}:{})},initial)
           const w=await start('guard-repair-witness',wpath,pair.privateKey)
           repairWitnesses.set(m,w);repairWitnessPaths.set(m,wpath);repairWitnessConfigs.set(m,pair)
           for(let i=0;i<4;i++){bindGuardRepairWitness(paths[i],witnessPin,{prepared:withPreparedRepair});configs[i]=JSON.stringify({privateKey:ps[i].privateKey,repairWitness:{pin:witnessPin,url:w.url,...(withPreparedRepair?{prepared:true}:{})}})}
         }
         for(let i=0;i<4;i++)ws.push(await start('destination-guard',paths[i],configs[i]))
       }else if(withGuard){
         const gp=dp+'.guard',gPair=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}})
         guardPin={id:randomUUID(),publicKey:gPair.publicKey};guardPaths.set(m,gp);guardConfigs.set(m,JSON.stringify({privateKey:gPair.privateKey}))
         initializeDestinationGuard(gp,{namespace:pin.namespace,member:m,destinationPin,guardPin});guards.set(m,await start('destination-guard',gp,guardConfigs.get(m)))
       }
       if(withRecoveryJobs){const jp=dp+'.recovery-jobs';initializeGuardRecoveryJobs(jp,guardPin,destinationPin,{clock:'manual'});destConfig.get(m).recoveryJobPath=jp}
       if(withCampaignReadiness){
         const r=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}})
         Object.assign(destConfig.get(m),{readinessPin:{id:randomUUID(),publicKey:r.publicKey},readinessKey:r.privateKey,readinessDeferred:withCampaignReadiness==='deferred'})
       }
       initializeGroupDestination(dp,{namespace:pin.namespace,member:m,key:keys[m],witnessPin:{id:pin.id,publicKey:pair.publicKey},destinationPin,guardPin,readinessPin:destConfig.get(m).readinessDeferred?null:destConfig.get(m).readinessPin??null})
       destinations.set(m,await startDestination(m))
     }
     initializeGroupReceiver(p,{namespace:pin.namespace,member:m,key:keys[m],managed:true,...(opt?{effectAdmission:{id:pin.id,publicKey:pair.publicKey}}:{}),destinationPin,destinationGuarded:withGuard});sinks.set(m,await receiver(m,p))
   }
   need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values()].map(x=>x.pid)]).size===5,'independent processes required')
   if(withDestination)need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values(),...destinations.values()].map(x=>x.pid)]).size===7,'independent destination processes required')
   if(withQuorum)need(withDestination&&new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values(),...destinations.values(),...[...replicas.values()].flat()].map(x=>x.pid)]).size===15,'independent quorum guard processes required')
   else if(withGuard)need(withDestination&&new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values(),...destinations.values(),...guards.values()].map(x=>x.pid)]).size===9,'independent guard processes required')
   if(withRepairWitness)need(new Set([f.a.pid,f.d.pid,f.w.pid,...[...sinks.values(),...destinations.values(),...[...replicas.values()].flat(),...repairWitnesses.values()].map(x=>x.pid)]).size===17,'independent repair witness processes required')
   f.initial=(await f.call('bootstrapGroup')).intent;return f
 }catch(e){await f.cleanup();throw e}
}


async function runCase(id){
 const f=await effectFixture()
 try{
  await f.activate(f.initial);const c=await f.commit(await f.makeRequest())
  const advance=async()=>{await f.activate(await f.prepare(net));return f.commit(await f.makeRequest())}
  const claim=()=>f.claim(A),send=(msg,status='applied')=>f.effect(A,'dispatch',msg,status)
  switch(id){
   case 'valid-dispatch':is(await f.step(),'delivered');await f.check(A,1);await f.read('verified');break
   case 'same-permit-idempotent':{const x=await claim();await send(x.message);await send(x.message,'idempotent');await f.check(A,1);break}
   case 'wrong-member':{const x=await claim();await f.effect(B,'dispatch',x.message,'rejected');await f.check(B,0);await send(x.message);break}
   case 'wrong-witness':{const x=await claim(),other=await effectFixture();try{await other.activate(other.initial);await other.commit(await other.makeRequest());await f.reopen(A,other.w.url);await send(x.message,'rejected');await f.check(A,0);await f.reopen(A);await send(x.message)}finally{await other.cleanup()}break}
   case 'witness-unconfigured':{const x=await claim();await f.reopen(A,null);await send(x.message,'rejected');await f.check(A,0);await f.reopen(A);await send(x.message);break}
   case 'witness-death':{const x=await claim();await f.kill(f.w);await send(x.message,'rejected');await f.check(A,0);await f.restartWitness();await send(x.message);break}
   case 'witness-drop-before':case 'witness-drop-after':{const x=await claim();await f.fault(id.endsWith('before')?'drop-before':'drop-after');await send(x.message,'rejected');await f.check(A,0);await send(x.message);await f.check(A,1);break}
   case 'bad-signature':{const x=await claim();await f.fault('corrupt');await send(x.message,'rejected');await f.check(A,0);await send(x.message);break}
   case 'replayed-signature':{const x=await claim();await f.effect(A,'lookup',x.lookup,'absent');await f.fault('replay');await send(x.message,'rejected');await f.check(A,0);await send(x.message);await f.fault('replay');await send(x.message,'rejected');await f.check(A,1);break}
   case 'receiver-lost-ack':{const r=await f.step(A,{dispatch:'drop-after'});await f.waitRetry(r);await f.check(A,1);const retry=await f.step();is(retry,'delivered');need(retry.operation==='lookup'&&retry.receiver==='existing','lost ACK not recovered');await f.check(A,1);break}
   case 'receiver-restart':{const x=await claim();await send(x.message);await f.receiverKill(A);await send(x.message,'idempotent');await f.check(A,1);break}
   case 'receiver-death-after-authorization':{const x=await claim();await f.fault('hold-after');const run=f.send(A,'dispatch',x.message).then(()=>false,()=>true);await wait(f.held);await f.receiverKill(A);await f.release();need(await run,'receiver death not observed');await f.check(A,0);await send(x.message);await f.check(A,1);break}
   case 'atomic-effect-abort':{const x=await claim();f.abortEffect();let refused=false;try{await f.send(A,'dispatch',x.message)}catch{refused=true}need(refused,'injected rollback not observed');await f.check(A,0);f.clearAbort();await send(x.message);await f.check(A,1);break}
   case 'bounded-witness-partition':{await f.kill(f.w);for(let k=0;k<4;k++)await f.waitRetry(await f.step());const s=await f.call('groupDispatchStatus',c.commitId,A);need(s.deliveries===3&&s.reconciles===1&&s.status==='pending','false exhausted or budget overrun');await f.check(A,0);await f.restartWitness();is(await f.step(),'exhausted');need((await f.audit(A)).seals===1,'missing receiver seal');break}
   case 'seal-current':{let x;for(let k=0;k<3;k++){x=await claim();await f.fail(A,x)}const seal=await claim();need(seal.lease.kind==='reconcile','missing reconcile');await f.effect(A,'seal',seal.message,'sealed');await send(x.message,'rejected');await f.check(A,0);break}
   case 'old-lookup-seal':{let x;for(let k=0;k<3;k++){x=await claim();await f.fail(A,x)}const seal=await claim();f.backup('old');await advance();await f.restore('old');await f.effect(A,'lookup',x.lookup,'rejected');await f.effect(A,'seal',seal.message,'rejected');await f.check(A,0);need((await f.audit(A)).seals===0,'stale seal created');break}
   case 'late-authorized-fence':{const x=await claim();await f.fault('hold-after');const run=send(x.message,'rejected');await wait(f.held);await advance();await f.release();await run;await f.check(A,0);is(await f.step(),'delivered');await f.check(A,1);break}
   case 'paired-rollback-matched':{
     const x=await claim();f.backup('old');await advance();await f.restore('old');await send(x.message,'rejected');await f.check(A,0)
     const weak=await effectFixture(false);try{await weak.activate(weak.initial);await weak.commit(await weak.makeRequest());const old=await weak.claim();weak.backup('old');await weak.activate(await weak.prepare(net));await weak.commit(await weak.makeRequest());await weak.restore('old');await weak.effect(A,'dispatch',old.message,'applied');await weak.check(A,1);f.weakAccepted++;f.restores+=weak.restores}finally{await weak.cleanup()}
     break
   }
   case 'reserved-epoch-rollback':{const x=await claim();f.backup('old');const p=await f.prepare(net),prior=await f.head(),r=await f.call('prepareGroupAdmission',p,prior);is(r,'prepared');is(await f.anchor.reserve(prior,r.request),'reserved');need((await f.status()).activeEpoch===1,'source unexpectedly activated');await f.restore('old');await send(x.message,'rejected');await f.check(A,0);break}
   case 'source-only-rollback':{const x=await claim();f.backup('old');await advance();await f.restore('old',{sourceOnly:true});await send(x.message,'rejected');await f.check(A,0);break}
   case 'correct-newer-restore':{const x=await claim();f.backup('old');await advance();f.backup('new');await f.restore('old');await send(x.message,'rejected');await f.restore('new');is(await f.step(),'delivered');await f.check(A,1);break}
   case 'same-epoch-rollback-limit':{const x=await claim();f.backup('old');await send(x.message);await f.check(A,1);await f.restore('old');await f.check(A,0);await send(x.message);await f.check(A,1);f.limitAccepted++;break}
  }
  return {id,events:f.events,crashes:f.crashes,restores:f.restores,weakAccepted:f.weakAccepted,limitAccepted:f.limitAccepted,checks:f.checks}
 }finally{await f.cleanup()}
}
export async function runGroupEffectProbe(){
 const rows=[];for(const id of cases){try{rows.push(await runCase(id))}catch(e){throw Error(id+': '+e.message,{cause:e})}}
 const events=rows.flatMap(r=>r.events),count=k=>rows.reduce((n,r)=>n+r[k],0)
 return {schema:'dsh-hindsight-tuner/group-effect-admission-result@1',planHash:digest(freezeEffectPlan()),rows,summary:{passed:rows.length,total:cases.length,hardCrashes:count('crashes'),restores:count('restores'),v31RollbackAccepted:count('weakAccepted'),sameCommitRollbackLimit:count('limitAccepted'),blockedOperations:events.filter(e=>['dispatch','lookup','seal'].includes(e.kind)&&e.status==='rejected').length,effectChecks:count('checks'),blockedAckLeaks:0}}
}
