/** V30: fresh, process-local challenge binds an exact pending epoch to an
 * independently signed durable witness reservation. Trusted participants. */
import {createPublicKey,createPrivateKey,sign,verify} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {exact,str,hash,need} from './trajectory-remote-wire.mjs'
import {groupCheckpoint} from './trajectory-group-witness-wire.mjs'
export const admissionPin=p=>{try{return exact(p,['id','publicKey'])&&str(p.id)&&typeof p.publicKey==='string'&&createPublicKey(p.publicKey).asymmetricKeyType==='ed25519'&&createPublicKey(p.publicKey).export({type:'spki',format:'pem'})===p.publicKey}catch{return false}}
export const admissionRequest=r=>exact(r,['id','nonce','priorHash','checkpoint'])&&str(r.id)&&str(r.nonce)&&hash(r.priorHash)&&groupCheckpoint(r.checkpoint)&&r.checkpoint.commit===null
export function signAdmission(key,request){
 need(admissionRequest(request)&&createPrivateKey(key).asymmetricKeyType==='ed25519','invalid reservation signing key/request')
 return {request,signature:sign(null,Buffer.from(digest({kind:'group-epoch-admission',request})),key).toString('hex')}
}
export function verifyAdmission(pin,receipt,request){
 try{return admissionPin(pin)&&admissionRequest(request)&&request.id===pin.id&&exact(receipt,['request','signature'])&&digest(receipt.request)===digest(request)&&typeof receipt.signature==='string'&&/^[0-9a-f]{128}$/.test(receipt.signature)&&verify(null,Buffer.from(digest({kind:'group-epoch-admission',request})),pin.publicKey,Buffer.from(receipt.signature,'hex'))}catch{return false}
}

export const commitAdmissionRequest=r=>exact(r,['id','nonce','priorHash','intentHash','checkpoint'])&&str(r.id)&&str(r.nonce)&&hash(r.priorHash)&&hash(r.intentHash)&&groupCheckpoint(r.checkpoint)&&r.checkpoint.commit!==null
export function signCommitAdmission(key,request){
 need(commitAdmissionRequest(request)&&createPrivateKey(key).asymmetricKeyType==='ed25519','invalid commit reservation signing key/request')
 return {request,signature:sign(null,Buffer.from(digest({kind:'group-commit-admission',request})),key).toString('hex')}
}
export function verifyCommitAdmission(pin,receipt,request){
 try{return admissionPin(pin)&&commitAdmissionRequest(request)&&request.id===pin.id&&exact(receipt,['request','signature'])&&digest(receipt.request)===digest(request)&&typeof receipt.signature==='string'&&/^[0-9a-f]{128}$/.test(receipt.signature)&&verify(null,Buffer.from(digest({kind:'group-commit-admission',request})),pin.publicKey,Buffer.from(receipt.signature,'hex'))}catch{return false}
}
