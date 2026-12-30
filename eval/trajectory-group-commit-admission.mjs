/** V31: trusted orchestrator. Source intent durable before independent
 * witness reserves the exact commit. No cross-database transaction. */
import {digest} from './trajectory.mjs'
import {exact} from './trajectory-remote-wire.mjs'
import {groupCheckpoint} from './trajectory-group-witness-wire.mjs'
import {commitAdmissionRequest} from './trajectory-group-admission-wire.mjs'
const blocked=reason=>({status:'blocked',reason})
export async function admitGroupCommit(authority,witness,pin,request){
 let h,p,r
 try{h=await witness.head();if(!exact(h,['id','namespace','checkpoint'])||h.id!==pin.id||h.namespace!==pin.namespace||!groupCheckpoint(h.checkpoint)||h.checkpoint.namespace!==pin.namespace)return blocked('wrong-witness')}catch{return blocked('witness-unavailable')}
 try{p=await authority.prepareGroupCommit(request,h.checkpoint)}catch{return blocked('authority-unavailable')}
 if(p?.status==='idempotent')return p
 if(p?.status!=='prepared'||!commitAdmissionRequest(p.request)||p.request.id!==pin.id||p.request.priorHash!==digest(h.checkpoint)||p.request.intentHash!==digest(request))return blocked('authority-refused')
 try{r=await witness.reserveCommit(h.checkpoint,p.request)}catch{return blocked('witness-unavailable')}
 if(!['reserved','idempotent'].includes(r?.status)||!r.receipt)return blocked('witness-refused')
 try{return await authority.finishGroupCommit(r.receipt)}catch{return blocked('authority-unavailable')}
}
