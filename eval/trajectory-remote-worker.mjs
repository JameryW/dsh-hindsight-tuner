/** Test-only loopback server/subprocess. Fault actions deliberately available
 * only here, not through a production endpoint. */
import {createServer} from 'node:http'
import {openGroupWitness} from './trajectory-group-witness.mjs'
import {openGuardRepairWitness} from './trajectory-guard-repair-witness.mjs'
import {openDestinationGuard} from './trajectory-group-destination-guard.mjs'
import {openGroupDestination} from './trajectory-group-destination.mjs'
import {openGroupReceiver} from './trajectory-group-receiver.mjs'
import {openRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {dispatchFenceOnce,runFenceDispatch} from './trajectory-group-fence-dispatcher.mjs'
import {dispatchGroupOnce,runGroupDispatch} from './trajectory-group-dispatcher.mjs'
import {dispatchRemoteOnce,runRemoteDispatch} from './trajectory-remote-dispatcher.mjs'
const [role,path,key]=process.argv.slice(2)
if(role==='fixed-intent-client'){
 const {urls,group,pin,key:privateKey,options}=JSON.parse(key)
 const {openFixedGuardIntents}=await import('./trajectory-guard-fixed-intents.mjs')
 const ledger=openFixedGuardIntents(path,group,pin,options)
 process.send({ready:true,pid:process.pid})
 process.on('message',async m=>{
   if(m.op==='close'){ledger.close();process.exit(0)}
   try{
     const value=m.op==='run'?await ledger.run(m.args[0],urls,privateKey):m.op==='enqueue'?ledger.enqueue(m.args[0]):m.op==='audit'?ledger.audit(m.args[0]):m.op==='enrollCampaign'?await ledger.enrollCampaign(urls,privateKey,...m.args):m.op==='runCampaign'?await ledger.runCampaign(m.args[0],urls,privateKey):m.op==='auditCampaign'?ledger.auditCampaign(m.args[0]):m.op==='auditLease'?ledger.auditLease(m.args[0]):m.op==='advanceClock'?ledger.advanceClock(m.args[0]):m.op==='enrollCampaignReconcile'?ledger.enrollCampaignReconcile(m.args[0]):m.op==='runCampaignReconcile'?await ledger.runCampaignReconcile(m.args[0],urls,privateKey):m.op==='auditCampaignReconcile'?ledger.auditCampaignReconcile(m.args[0]):m.op==='campaignGoalProof'?ledger.campaignGoalProof(m.args[0]):m.op==='checkCampaignReadiness'?await ledger.checkCampaignReadiness(m.args[0],m.args[1],privateKey):null
     process.send({id:m.id,value})
   }catch(e){process.send({id:m.id,error:e.message})}
 })
}else if(role==='destination-guard'){
 const cfg=JSON.parse(key),guard=openDestinationGuard(path,cfg.privateKey,{repairWitness:cfg.repairWitness??null})
 let fault=null,last=null,releaseReply=null
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(guard.audit()));return}
     if(req.method!=='POST'||req.url!=='/destinationGuard'){res.writeHead(404).end();return}
     let raw='';for await(const b of req){raw+=b;if(raw.length>32768){res.writeHead(413).end();return}}
     const q=JSON.parse(raw),f=fault?.op===q.request?.op?fault.kind:null;if(f)fault=null
     if(f==='drop-before'){req.socket.destroy();return}
     const r=await guard.execute(q)
     if(f==='drop-after'){req.socket.destroy();return}
     if(f==='pause-reply'){process.send({held:'guard-reply'});await new Promise(ok=>{releaseReply=()=>{const live=!res.destroyed;ok();return live}})}
     if(f==='replay'&&last){res.end(JSON.stringify(last));return}
     if(f==='corrupt'&&r.signature)r.signature='00'.repeat(64)
     last=r;res.end(JSON.stringify(r))
   }catch{res.writeHead(400).end()}
 })
 server.listen(0,'127.0.0.1',()=>process.send({ready:true,pid:process.pid,url:'http://127.0.0.1:'+server.address().port}))
 process.on('message',m=>{
   if(m.op==='close'){server.closeAllConnections?.();server.close(()=>{guard.close();process.exit(0)});return}
   if(m.op==='guardFault'){fault=m.args[0];process.send({id:m.id,value:true});return}
   if(m.op==='releaseGuardReply'){const live=releaseReply?.()??false;releaseReply=null;process.send({id:m.id,value:live});return}
 })
}else if(role==='guard-repair-witness'){
 const witness=openGuardRepairWitness(path,key)
 let fault=null,last=null
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(witness.audit()));return}
     if(req.method!=='POST'||req.url!=='/repairWitness'){res.writeHead(404).end();return}
     let raw='';for await(const b of req){raw+=b;if(raw.length>32768){res.writeHead(413).end();return}}
     const q=JSON.parse(raw),kind=fault?.op===q.value?.op&&(!fault.targetId||fault.targetId===q.value?.targetId)?fault.kind:null
     if(kind)fault=null
     if(kind==='drop-before'){req.socket.destroy();return}
     if(kind==='hold-before'){process.send({held:'repair-witness-before'});return}
     const result=witness.execute(q)
     if(kind==='drop-after'){req.socket.destroy();return}
     if(kind==='hold-after'){process.send({held:'repair-witness-after'});return}
     if(kind==='replay'&&last){res.end(JSON.stringify(last));return}
     if(kind==='corrupt'&&result.signature)result.signature='00'.repeat(64)
     last=result;res.end(JSON.stringify(result))
   }catch{res.writeHead(400).end()}
 })
 server.listen(0,'127.0.0.1',()=>process.send({ready:true,pid:process.pid,url:'http://127.0.0.1:'+server.address().port}))
 process.on('message',m=>{
   if(m.op==='close'){server.closeAllConnections?.();server.close(()=>{witness.close();process.exit(0)});return}
   if(m.op==='repairWitnessFault'){fault=m.args[0];process.send({id:m.id,value:true});return}
 })
}else if(role==='group-destination'){
 const cfg=JSON.parse(key)
 let fault=null,release=null,last=null,transitionFault=null,transitionRelease=null,recoveryFault=null,recoveryRelease=null
 const destination=openGroupDestination(path,cfg.memberKey,cfg.privateKey,{guardUrl:cfg.guardUrl??null,readinessPin:cfg.readinessPin??null,readinessKey:cfg.readinessKey??null,recoveryJobPath:cfg.recoveryJobPath??null,onRecoveryJob:async stage=>{if(recoveryFault===stage){recoveryFault=null;process.send({held:'recovery-'+stage});await new Promise(ok=>{recoveryRelease=ok})}},onTransition:async stage=>{
   if(transitionFault===stage){transitionFault=null;process.send({held:'transition-'+stage});await new Promise(ok=>{transitionRelease=ok})}
 }})
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(destination.audit()));return}
     if(req.method!=='POST'||!['/destinationExecute','/destinationCampaignReadiness'].includes(req.url)){res.writeHead(404).end();return}
     let raw='';for await(const b of req){raw+=b;if(raw.length>65536){res.writeHead(413).end();return}}
     const f=fault;fault=null
     if(f==='drop-before'){req.socket.destroy();return}
     if(f==='hold-before'){process.send({held:'destination-before'});await new Promise(ok=>{release=ok})}
     const result=await (req.url==='/destinationCampaignReadiness'?destination.campaignReadiness(JSON.parse(raw)):destination.execute(JSON.parse(raw)))
     if(f==='drop-after'){req.socket.destroy();return}
     if(f==='hold-after'){process.send({held:'destination-after'});await new Promise(ok=>{release=ok})}
     if(f==='replay'&&last){res.end(JSON.stringify(last));return}
     if(f==='corrupt'&&result?.signature)result.signature='00'.repeat(64)
     last=result;res.end(JSON.stringify(result))
   }catch{res.writeHead(400).end()}
 })
 server.listen(0,'127.0.0.1',()=>process.send({ready:true,pid:process.pid,url:'http://127.0.0.1:'+server.address().port}))
 process.on('message',m=>{
   if(m.op==='close'){server.closeAllConnections?.();server.close(()=>{destination.close();process.exit(0)});return}
   if(m.op==='transitionFault'){transitionFault=m.args[0];process.send({id:m.id,value:true});return}
   if(m.op==='releaseTransition'){transitionRelease?.();transitionRelease=null;process.send({id:m.id,value:true});return}
   if(m.op==='recoveryJobFault'){recoveryFault=m.args[0];process.send({id:m.id,value:true});return}
   if(m.op==='releaseRecoveryJob'){recoveryRelease?.();recoveryRelease=null;process.send({id:m.id,value:true});return}
   if(['enqueueRepairJob','runRepairJobOnce','reconcileRepairJobOnce','recoveryReconcileAudit','recoveryJobAudit','advanceRecoveryClock'].includes(m.op)){
     Promise.resolve().then(()=>destination[m.op](...m.args)).then(value=>process.send({id:m.id,value}),e=>process.send({id:m.id,error:e.message}));return
   }
   if(m.op==='destinationRepairReadiness'){destination.repairReadiness(m.args[0]).then(value=>process.send({id:m.id,value}),e=>process.send({id:m.id,error:e.message}));return}
   if(m.op==='destinationFault'){fault=m.args[0];process.send({id:m.id,value:true});return}
   if(m.op==='releaseDestination'){release?.();release=null;process.send({id:m.id,value:true});return}
 })
}else if(role==='group-witness'){
 const configuration=JSON.parse(key),{admissionPrivateKey,...pin}=configuration,witness=openGroupWitness(path,pin,{admissionPrivateKey})
 let effectFault=null,releaseEffect=null,lastEffect=null
 const witnessServer=createServer(async(req,res)=>{
   try{
     if(req.method!=='POST'||req.url!=='/authorizeEffect'){res.writeHead(404).end();return}
     let raw='';for await(const b of req){raw+=b;if(raw.length>32768){res.writeHead(413).end();return}}
     const fault=effectFault;effectFault=null
     if(fault==='drop-before'){req.socket.destroy();return}
     const response=witness.authorizeEffect(JSON.parse(raw))
     if(fault==='drop-after'){req.socket.destroy();return}
     if(fault==='hold-after'){process.send({held:'effect-authorized'});await new Promise(ok=>{releaseEffect=ok})}
     if(fault==='replay'&&lastEffect){res.end(JSON.stringify(lastEffect));return}
     if(fault==='corrupt'&&response.receipt)response.receipt.signature='00'.repeat(64)
     lastEffect=response;res.end(JSON.stringify(response))
   }catch{res.writeHead(400).end()}
 })
 witnessServer.listen(0,'127.0.0.1',()=>process.send({ready:true,pid:process.pid,url:'http://127.0.0.1:'+witnessServer.address().port}))
 process.on('message',m=>{try{if(m.op==='close'){witnessServer.closeAllConnections?.();witnessServer.close(()=>{witness.close();process.exit(0)});return}if(m.op==='effectFault'){effectFault=m.args[0];process.send({id:m.id,value:true});return}if(m.op==='releaseEffect'){releaseEffect?.();releaseEffect=null;process.send({id:m.id,value:true});return}if(m.op==='recordHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-record'});return}if(when==='after'){witness.record(...args);process.send({held:'witness-after-record'});return}throw Error('invalid hold')}if(m.op==='reserveHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-reserve'});return}if(when==='after'){witness.reserve(...args);process.send({held:'witness-after-reserve'});return}throw Error('invalid hold')}if(m.op==='commitReserveHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-commit'});return}if(when==='after'){const r=witness.reserveCommit(...args);if(!r.receipt)throw Error('commit reservation refused');process.send({held:'witness-after-commit'});return}throw Error('invalid hold')}if(!['head','record','reserve','reserveCommit','authorizeEffect'].includes(m.op))throw Error('unsupported witness operation');process.send({id:m.id,value:witness[m.op](...m.args)})}catch(e){process.send({id:m.id,error:e.message})}})
}else if(role==='receiver'||role==='group-receiver'){
 const cfg=role==='group-receiver'&&key.startsWith('{')?JSON.parse(key):{memberKey:key}
 const receiver=role==='group-receiver'?openGroupReceiver(path,cfg.memberKey,{witnessUrl:cfg.witnessUrl??null,destinationUrl:cfg.destinationUrl??null,destinationTimeout:cfg.destinationTimeout??5000}):openRemoteReceiver(path,key)
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(receiver.audit()));return}
     if(req.method!=='POST'||!['/fence','/deliver','/dispatch','/lookup','/seal','/readCurrent'].includes(req.url)){res.writeHead(404).end();return}
     let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32768){res.writeHead(413).end();return}}
     const fault=req.headers['x-test-fault']
     if(typeof receiver[req.url.slice(1)]!=='function'){res.writeHead(404).end();return}
     if(fault==='drop-before'){req.socket.destroy();return}
     const result=await receiver[req.url.slice(1)](JSON.parse(raw))
     // Result is already persisted before losing the reply.
     if(fault==='drop-after'){req.socket.destroy();return}
     if(fault==='hold-after'){process.send?.({held:req.url});return}
     res.setHeader('content-type','application/json');res.end(JSON.stringify(result))
   }catch{res.writeHead(400).end()}
 })
 server.listen(0,'127.0.0.1',()=>process.send({ready:true,pid:process.pid,url:'http://127.0.0.1:'+server.address().port}))
 process.on('message',m=>{if(m.op==='close'){server.closeAllConnections?.();server.close(()=>{receiver.close();process.exit(0)})}})
}else if(role==='authority'||role==='dispatcher'||role==='group-authority'||role==='group-dispatcher'){
 const authority=openAuthority(path,role.startsWith('group-')?{groupKeys:JSON.parse(key)}:{remoteKey:key})
 process.on('message',async m=>{
   try{
     if(m.op==='close'){authority.close();process.exit(0)}
     const allowed=['read','publish','commit','current','archive','prepareRemote','resumeRemote','finishRemote','remoteEnvelope','ackRemote','inspectRemote','remoteStatus','claimRemote','failRemote','settleRemote','dispatchStatus','dispatchClock','advanceDispatchClock']
     if(role==='dispatcher'&&m.op==='dispatchLoop'){
       const [opts,bounds]=m.args;const value=await runRemoteDispatch(authority,{...opts,key},bounds);process.send({id:m.id,value});return
     }
     if(role==='dispatcher'&&m.op==='dispatchOnce'){
       const opts=m.args[0],hold=async(stage)=>{if(opts.holdAt===stage){process.send({held:stage});await new Promise(()=>{})}}
       const value=await dispatchRemoteOnce(authority,{...opts,key,onClaim:()=>hold('claimed'),onReceipt:()=>hold('receipt')})
       process.send({id:m.id,value});return
     }
     if(role==='group-dispatcher'&&m.op==='dispatchGroupOnce'){
       const opts=m.args[0],hold=async(stage)=>{if(opts.holdAt===stage){process.send({held:stage});await new Promise(()=>{})}}
       const value=await dispatchGroupOnce(authority,{...opts,key:JSON.parse(key)[opts.member],onClaim:()=>hold('claimed'),onReceipt:()=>hold('receipt')});process.send({id:m.id,value});return
     }
     if(role==='group-dispatcher'&&m.op==='dispatchGroupLoop'){
       const [targets,bounds]=m.args,keys=JSON.parse(key),value=await runGroupDispatch(authority,targets.map(t=>({...t,key:keys[t.member]})),bounds);process.send({id:m.id,value});return
     }
     if(role==='group-dispatcher'&&m.op==='dispatchFenceOnce'){
       const opts=m.args[0],hold=async(stage)=>{if(opts.holdAt===stage){process.send({held:stage});await new Promise(()=>{})}}
       const value=await dispatchFenceOnce(authority,{...opts,onClaim:()=>hold('claimed'),onReceipt:()=>hold('receipt')});process.send({id:m.id,value});return
     }
     if(role==='group-dispatcher'&&m.op==='dispatchFenceLoop'){
       const value=await runFenceDispatch(authority,...m.args);process.send({id:m.id,value});return
     }
     if(role.startsWith('group-'))allowed.push('bootstrapGroup','prepareGroup','resumeGroup','ackGroupFence','finishGroup','groupEnvelope','ackGroupDelivery','groupStatus','inspectGroup','claimGroup','failGroup','settleGroup','groupDispatchClock','advanceGroupClock','groupDispatchStatus','claimFence','failFence','settleFence','fenceClock','advanceFenceClock','fenceStatus','validateGroupRead','observeGroupCheckpoint','prepareGroupAdmission','prepareGroupCommit','resumeGroupCommit','finishGroupCommit','commitAdmissionPin','inspectGroupCommitAdmission')
     if(role==='group-authority'&&m.op==='finishGroupHold'){
       const [when,...args]=m.args
       if(when==='before'){process.send({held:'source-before-activation'});return}
       if(when==='after'){const r=authority.finishGroup(...args);if(!['activated','published'].includes(r.status))throw Error('activation not committed');process.send({held:'source-after-activation'});return}
       throw Error('invalid hold')
     }
     if(role==='group-authority'&&m.op==='finishCommitHold'){
       const [when,...args]=m.args
       if(when==='before'){process.send({held:'source-before-commit'});return}
       if(when==='after'){const r=authority.finishGroupCommit(...args);if(r.status!=='committed')throw Error('commit not persisted');process.send({held:'source-after-commit'});return}
       throw Error('invalid hold')
     }
     if(!allowed.includes(m.op))throw Error('unsupported operation')
     process.send({id:m.id,value:authority[m.op](...m.args)})
   }catch(e){process.send({id:m.id,error:e.message})}
 })
 process.send({ready:true,pid:process.pid})
}else throw Error('unsupported worker role')
