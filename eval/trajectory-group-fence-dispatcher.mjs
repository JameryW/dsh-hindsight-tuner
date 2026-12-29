/** V26 independent bounded fence attempts and exact-intent publication.
 * maxBackoffWaitMs bounds retry waiting, not in-flight I/O or SQLite waits. */
import {remoteHttp} from './trajectory-remote-http.mjs'
import {identity} from './trajectory-group-wire.mjs'
import {need} from './trajectory-remote-wire.mjs'
export async function dispatchFenceOnce(authority,{intent,member,url,owner,timeout=3000,fault=null,onClaim=()=>{},onReceipt=()=>{}}){
 const c=await authority.claimFence(intent,member,owner);if(c.status!=='claimed')return c
 const l=c.lease;await onClaim(c)
 const fail=async reason=>({...await authority.failFence(intent,member,owner,l.id),reason,member,ordinal:l.ordinal})
 let response
 try{response=await remoteHttp(url,'fence',c.message,{fault,timeout})}catch{return fail('transport-unknown')}
 if(!response?.ack||!['fenced','idempotent'].includes(response.status))return fail('receiver-refused')
 await onReceipt(response,c)
 const r=await authority.settleFence(intent,member,owner,l.id,response.ack)
 if(r.status==='rejected')return {...await fail(r.reason),receiver:response.status}
 return {...r,member,ordinal:l.ordinal,receiver:response.status}
}
export async function runFenceDispatch(authority,intent,targets,{maxSteps=8,maxBackoffWaitMs=15000}={}){
 need(Array.isArray(targets)&&targets.length<=64&&targets.every(t=>identity(t.member))&&new Set(targets.map(t=>t.member)).size===targets.length,'invalid fence targets')
 need(Number.isSafeInteger(maxSteps)&&maxSteps>=1&&maxSteps<=100&&Number.isSafeInteger(maxBackoffWaitMs)&&maxBackoffWaitMs>=0&&maxBackoffWaitMs<=120000,'invalid fence bounds')
 need((await authority.fenceClock()).mode==='wall','automatic wait requires wall clock')
 const worker=async options=>{
   const deadline=performance.now()+maxBackoffWaitMs,steps=[]
   for(let i=0;i<maxSteps;i++){
     const step=await dispatchFenceOnce(authority,{...options,intent});steps.push(step)
     if(!['retry','busy','backoff'].includes(step.status)||step.nextAt==null)return {member:options.member,status:step.status,steps}
     if(i+1===maxSteps)break
     const delay=Math.max(0,step.nextAt-(await authority.fenceClock()).now)
     if(performance.now()+delay>deadline)break
     await new Promise(ok=>setTimeout(ok,delay))
     if(performance.now()>deadline)break
   }
   return {member:options.member,status:'deferred',steps}
 }
 const results=await Promise.all(targets.map(t=>worker(t).catch(e=>({member:t.member,status:'error',reason:e.message}))))
 // Never finish whatever happens to be pending now: bind the original intent.
 const publication=await authority.finishGroup(intent)
 return {results,publication}
}
