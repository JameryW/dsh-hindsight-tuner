/** Trusted adapters, separate witness RPC. No network transaction spanning
 * DBs: a prior checkpoint is read, authority proves its ancestry, witness
 * CAS must succeed before exposing a value. Failed CAS requires a fresh read. */
import {digest} from './trajectory.mjs'
import {exact,str} from './trajectory-remote-wire.mjs'
import {groupCheckpoint,fromGroupBinding,extendsCheckpoint} from './trajectory-group-witness-wire.mjs'
import {readVerifiedGroup} from './trajectory-group-reader.mjs'
const blocked=reason=>({status:'blocked',reason})
async function pinnedHead(witness,pin){
 const h=await witness.head()
 if(!exact(pin,['id','namespace'])||!str(pin.id)||!str(pin.namespace)||!exact(h,['id','namespace','checkpoint'])||h.id!==pin.id||h.namespace!==pin.namespace||!(h.checkpoint===null||groupCheckpoint(h.checkpoint)&&h.checkpoint.namespace===pin.namespace))throw Error('wrong witness')
 return h.checkpoint
}
async function record(witness,prior,cp,pin){
 if(cp.namespace!==pin.namespace||!extendsCheckpoint(prior,cp))return blocked('witness-regression')
 let r
 try{r=await witness.record(prior,cp)}catch{return blocked('witness-unavailable')}
 if(!['recorded','idempotent'].includes(r?.status)||!groupCheckpoint(r.checkpoint)||digest(r.checkpoint)!==digest(cp))return blocked('witness-refused')
 return {status:'witnessed',checkpoint:cp}
}
export async function witnessGroupCheckpoint(authority,witness,pin){
 let prior,r
 try{prior=await pinnedHead(witness,pin)}catch{return blocked('witness-unavailable')}
 try{r=await authority.observeGroupCheckpoint(prior)}catch{return blocked('authority-unavailable')}
 if(r?.status!=='observed'||!groupCheckpoint(r.checkpoint))return blocked('authority-refused')
 return record(witness,prior,r.checkpoint,pin)
}
export async function readWitnessedGroup(authority,witness,pin,options){
 let prior
 try{prior=await pinnedHead(witness,pin)}catch{return blocked('witness-unavailable')}
 const v=await readVerifiedGroup({validateGroupRead:(challenge,proof)=>authority.validateGroupRead(challenge,proof,{prior})},options)
 if(v.status!=='verified')return v
 const cp=fromGroupBinding(v.binding),r=await record(witness,prior,cp,pin)
 if(r.status!=='witnessed')return r
 return {...v,scope:'witnessed-authority-observation',checkpointHash:digest(cp)}
}
