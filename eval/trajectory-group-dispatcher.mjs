/** Destination-local scheduler. Independent loops never await another member's
 * retry/backoff before making progress. One source txn per state transition. */
import {remoteHttp} from './trajectory-remote-http.mjs'
import {verify,need} from './trajectory-remote-wire.mjs'
import {identity,binding} from './trajectory-group-wire.mjs'
import {digest} from './trajectory.mjs'
export async function dispatchGroupOnce(authority,{member,url,owner,key,timeout=3000,faults={},onClaim=()=>{},onReceipt=()=>{}}){
 const c=await authority.claimGroup(member,owner);if(c.status!=='claimed')return c
 const l=c.lease
 await onClaim(c)
 let response=null,operation=null
 const send=async(op,msg)=>{operation=op;return remoteHttp(url,op,msg,{fault:faults[op],timeout})}
 const failed=async reason=>{const r=await authority.failGroup(member,owner,l.id);return {status:r.status,reason,nextAt:r.nextAt??null,member,kind:l.kind,ordinal:l.ordinal,operation}}
 try{
   if(l.kind==='delivery'&&l.ordinal>1){
     response=await send('lookup',c.lookup)
     if(response.status==='absent'){
       if(!verify(key,response.ack,'group-dispatch-absent')||digest(response.ack.body)!==digest(binding(c.message.body.delivery)))throw Error('unbound absence')
       response=null
     }
   }
   if(!response)response=await send(l.kind==='delivery'?'dispatch':'seal',c.message)
 }catch{return failed('transport-unknown')}
 if(!response?.ack||!['applied','idempotent','existing','sealed'].includes(response.status))return failed('receiver-refused')
 await onReceipt(response,c)
 const result=await authority.settleGroup(member,owner,l.id,response.ack)
 if(result.status==='rejected')return {...await failed(result.reason),receiver:response.status}
 return {...result,member,kind:l.kind,ordinal:l.ordinal,operation,receiver:response.status}
}
export async function runGroupDispatch(authority,targets,{maxSteps=8,maxWaitMs=15000}={}){
 need(Array.isArray(targets)&&targets.length>=1&&targets.length<=32&&targets.every(t=>identity(t.member))&&new Set(targets.map(t=>t.member)).size===targets.length,'invalid group dispatcher targets')
 need(Number.isSafeInteger(maxSteps)&&maxSteps>=1&&maxSteps<=100&&Number.isSafeInteger(maxWaitMs)&&maxWaitMs>=0&&maxWaitMs<=120000,'invalid dispatcher bounds')
 need((await authority.groupDispatchClock()).mode==='wall','automatic wait requires wall clock')
 const worker=async options=>{
   const deadline=performance.now()+maxWaitMs,steps=[]
   for(let i=0;i<maxSteps;i++){
     const step=await dispatchGroupOnce(authority,options);steps.push(step)
     if(!['retry','busy','backoff'].includes(step.status)||step.nextAt==null)return {member:options.member,status:step.status,steps}
     if(i+1===maxSteps)break
     const delay=Math.max(0,step.nextAt-(await authority.groupDispatchClock()).now)
     if(performance.now()+delay>deadline)break
     await new Promise(ok=>setTimeout(ok,delay))
     if(performance.now()>deadline)break
   }
   return {member:options.member,status:'deferred',steps,nextAt:steps.at(-1)?.nextAt??null}
 }
 // A bad destination/key is isolated as an explicit error, never reports
 // delivered/exhausted, and does not cancel other destination loops.
 return Promise.all(targets.map(t=>worker(t).catch(e=>({member:t.member,status:'error',reason:e.message}))))
}
