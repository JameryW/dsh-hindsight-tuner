/** Test-only loopback server/subprocess. Fault actions deliberately available
 * only here, not through a production endpoint. */
import {createServer} from 'node:http'
import {openRemoteReceiver} from './trajectory-remote-receiver.mjs'
import {openAuthority} from './trajectory-publication-cas.mjs'
const [role,path,key]=process.argv.slice(2)
if(role==='receiver'){
 const receiver=openRemoteReceiver(path,key)
 const server=createServer(async(req,res)=>{
   try{
     if(req.method==='GET'&&req.url==='/audit'){res.end(JSON.stringify(receiver.audit()));return}
     if(req.method!=='POST'||!['/fence','/deliver'].includes(req.url)){res.writeHead(404).end();return}
     let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32768){res.writeHead(413).end();return}}
     const fault=req.headers['x-test-fault']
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
}else if(role==='authority'){
 const authority=openAuthority(path,{remoteKey:key})
 process.on('message',async m=>{
   try{
     if(m.op==='close'){authority.close();process.exit(0)}
     const allowed=['read','publish','commit','current','archive','prepareRemote','resumeRemote','finishRemote','remoteEnvelope','ackRemote','inspectRemote','remoteStatus']
     if(!allowed.includes(m.op))throw Error('unsupported operation')
     process.send({id:m.id,value:authority[m.op](...m.args)})
   }catch(e){process.send({id:m.id,error:e.message})}
 })
 process.send({ready:true,pid:process.pid})
}else throw Error('unsupported worker role')
