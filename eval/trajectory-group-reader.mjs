/** V28 trusted-reader orchestration. Fresh nonce per call; receiver is sampled
 * first, then authority validates the exact result under one transaction.
 * No clock synchronization, no caching of proofs, no write or ACK settlement.
 * The authority adapter is trusted and must supply a bounded RPC independently
 * of the receiver HTTP timeout. A success is historical at the validation
 * instant, never a promise about state after return. */
import {randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
import {identity,binding,groupReadProof} from './trajectory-group-wire.mjs'
import {exact,need} from './trajectory-remote-wire.mjs'
const blocked=reason=>({status:'blocked',reason})
export async function readVerifiedGroup(authority,{member,url,timeout=5000,fault=null}){
 need(identity(member)&&typeof authority?.validateGroupRead==='function','trusted group reader configuration required')
 const challenge={member,nonce:randomUUID()}
 let observed
 try{observed=await remoteHttp(url,'readCurrent',challenge,{timeout,fault})}catch{return blocked('receiver-unavailable')}
 if(observed?.status!=='observed')return blocked('no-receiver-proof')
 const proof=observed.proof
 if(!groupReadProof(proof?.body)||proof.body.nonce!==challenge.nonce||proof.body.delivery.member!==member)return blocked('invalid-receiver-proof')
 let validated
 try{validated=await authority.validateGroupRead(challenge,proof)}catch{return blocked('authority-unavailable')}
 if(validated?.status!=='verified')return blocked('authority-refused')
 try{if(!exact(validated,['status','scope','nonce','binding','result','proofHash'])||validated.scope!=='authority-observation'||validated.nonce!==challenge.nonce||digest(validated.binding)!==digest(binding(proof.body.delivery))||digest(validated.result)!==proof.body.delivery.resultHash||validated.proofHash!==digest(proof))return blocked('invalid-authority-response')}catch{return blocked('invalid-authority-response')}
 return validated
}
