/** Test-only loopback server/subprocess. Fault actions deliberately available
 * only here, not through a production endpoint. */
import {createServer} from 'node:http'
import {openGroupWitness} from './trajectory-group-witness.mjs'
import {openGroupReceiver} from './trajectory-group-receiver.mjs'
import {openRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {dispatchFenceOnce,runFenceDispatch} from './trajectory-group-fence-dispatcher.mjs'
import {dispatchGroupOnce,runGroupDispatch} from './trajectory-group-dispatcher.mjs'
import {dispatchRemoteOnce,runRemoteDispatch} from './trajectory-remote-dispatcher.mjs'
const [role,path,key]=process.argv.slice(2)
if(role==='group-witness'){
 const configuration=JSON.parse(key),{admissionPrivateKey,...pin}=configuration,witness=openGroupWitness(path,pin,{admissionPrivateKey})
 process.on('message',m=>{try{if(m.op==='close'){witness.close();process.exit(0)}if(m.op==='recordHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-record'});return}if(when==='after'){witness.record(...args);process.send({held:'witness-after-record'});return}throw Error('invalid hold')}if(m.op==='reserveHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-reserve'});return}if(when==='after'){witness.reserve(...args);process.send({held:'witness-after-reserve'});return}throw Error('invalid hold')}if(m.op==='commitReserveHold'){const [when,...args]=m.args;if(when==='before'){process.send({held:'witness-before-commit'});return}if(when==='after'){const r=witness.reserveCommit(...args);if(!r.receipt)throw Error('commit reservation refused');process.send({held:'witness-after-commit'});return}throw Error('invalid hold')}if(!['head','record','reserve','reserveCommit'].includes(m.op))throw Error('unsupported witness operation');process.send({id:m.id,value:witness[m.op](...m.args)})}catch(e){process.send({id:m.id,error:e.message})}})
 process.send({ready:true,pid:process.pid})
}else if(role==='receiver'||role==='group-receiver'){
 const receiver=role==='group-receiver'?openGroupReceiver(path,key):openRemoteReceiver(path,key)
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(receiver.audit()));return}
     if(req.method!=='POST'||!['/fence','/deliver','/dispatch','/lookup','/seal','/readCurrent'].includes(req.url)){res.writeHead(404).end();return}
     let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32768){res.writeHead(413).end();return}}
     const fault=req.headers['x-test-fault']
     if(typeof receiver[req.url.slice(1)]!=='function'){res.writeHead(404).end();return}
     if(fault==='drop-before'){req.socket.destroy();return}
     const result=receiver[req.url.slice(1)](JSON.parse(raw))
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
