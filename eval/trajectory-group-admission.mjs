/** Trusted coordinator: no cross-database transaction. A durable witness may
 * be ahead of source; only the matching pending intent can resume. */
import {digest} from './trajectory.mjs'
import {exact,str} from './trajectory-remote-wire.mjs'
import {admissionRequest} from './trajectory-group-admission-wire.mjs'
import {groupCheckpoint} from './trajectory-group-witness-wire.mjs'
const blocked=reason=>({status:'blocked',reason})
export async function admitGroupEpoch(authority,witness,pin,intent){
 let h,p,r
 try{h=await witness.head();if(!exact(h,['id','namespace','checkpoint'])||!exact(pin,['id','namespace'])||!str(pin.id)||!str(pin.namespace)||h.id!==pin.id||h.namespace!==pin.namespace||!(h.checkpoint===null||groupCheckpoint(h.checkpoint)&&h.checkpoint.namespace===pin.namespace))return blocked('wrong-witness')}catch{return blocked('witness-unavailable')}
 try{p=await authority.prepareGroupAdmission(intent,h.checkpoint)}catch{return blocked('authority-unavailable')}
 if(p?.status!=='prepared'||!admissionRequest(p.request)||p.request.id!==pin.id||p.request.priorHash!==digest(h.checkpoint))return blocked('authority-refused')
 try{r=await witness.reserve(h.checkpoint,p.request)}catch{return blocked('witness-unavailable')}
 if(!['reserved','idempotent'].includes(r?.status)||!r.receipt)return blocked('witness-refused')
 try{return await authority.finishGroup(intent,r.receipt)}catch{return blocked('authority-unavailable')}
}
