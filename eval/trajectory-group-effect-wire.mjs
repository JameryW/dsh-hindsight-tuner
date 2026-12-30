/** V32 witness authorization is an observation, not a lease. The receiver
 * generates a fresh nonce for the exact authenticated operation. */
import {sign,verify} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {exact,str,hash,need} from './trajectory-remote-wire.mjs'
import {identity} from './trajectory-group-wire.mjs'
import {groupCheckpoint} from './trajectory-group-witness-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
export const effectRequest=r=>exact(r,['id','nonce','operation','messageHash','member','checkpoint'])&&str(r.id)&&str(r.nonce)&&['dispatch','lookup','seal'].includes(r.operation)&&hash(r.messageHash)&&identity(r.member)&&groupCheckpoint(r.checkpoint)&&r.checkpoint.commit!==null
export function signEffect(key,request){
 need(effectRequest(request),'invalid effect authorization request')
 return {request,signature:sign(null,Buffer.from(digest({kind:'group-effect-authorization',request})),key).toString('hex')}
}
export function verifyEffect(pin,receipt,request){
 try{return admissionPin(pin)&&effectRequest(request)&&request.id===pin.id&&exact(receipt,['request','signature'])&&digest(receipt.request)===digest(request)&&typeof receipt.signature==='string'&&/^[0-9a-f]{128}$/.test(receipt.signature)&&verify(null,Buffer.from(digest({kind:'group-effect-authorization',request})),pin.publicKey,Buffer.from(receipt.signature,'hex'))}catch{return false}
}
