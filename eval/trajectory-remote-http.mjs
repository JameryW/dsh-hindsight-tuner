import {request} from 'node:http'
import {need} from './trajectory-remote-wire.mjs'
export function remoteHttp(url,op,body,{fault=null,timeout=5000,maxResponseBytes=null}={}){
 const base=new URL(url);need(base.protocol==='http:'&&base.hostname==='127.0.0.1'&&!base.username&&!base.password&&base.pathname==='/'&&!base.search&&!base.hash&&base.port,'fixture transport requires loopback HTTP')
 need(['fence','deliver','audit','dispatch','lookup','seal','readCurrent','witnessHead','witnessReserveCommit','authorizeEffect','destinationExecute','destinationCampaignReadiness','destinationGuard','repairWitness'].includes(op)&&Number.isSafeInteger(timeout)&&timeout>=1&&timeout<=60000,'invalid fixture request')
 return new Promise((ok,fail)=>{
   const payload=body===undefined?null:JSON.stringify(body),headers=payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{}
   if(fault)headers['x-test-fault']=fault
   const q=request(url+'/'+op,{method:payload?'POST':'GET',headers,agent:false},r=>{
     let data='',bytes=0;r.on('data',b=>{bytes+=b.length;if(maxResponseBytes!==null&&bytes>maxResponseBytes){r.destroy(Error('HTTP response exceeds bound'));return}data+=b});r.on('error',fail);r.on('end',()=>{try{need(r.statusCode===200,'HTTP '+r.statusCode);ok(JSON.parse(data))}catch(e){fail(e)}})
   })
   const timer=setTimeout(()=>q.destroy(Error('HTTP deadline')),timeout)
   q.on('error',fail);q.on('close',()=>clearTimeout(timer));q.end(payload??undefined)
 })
}
