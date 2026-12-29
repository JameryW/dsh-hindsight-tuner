/** V24 cooperative multi-receiver fixture protocol; no production key management. */
import {digest} from './trajectory.mjs'
import {exact,str,hash,epoch,need} from './trajectory-remote-wire.mjs'
export const identity=x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,64}:[1-9][0-9]{0,14}$/.test(x)
export const memberName=x=>x.split(':')[0]
export const generation=x=>Number(x.split(':')[1])
export function members(xs){
 need(Array.isArray(xs)&&xs.length>=1&&xs.length<=32&&xs.every(identity),'invalid group members')
 need(new Set(xs.map(memberName)).size===xs.length,'duplicate member name')
 return xs.slice().sort()
}
export const membershipHash=xs=>digest(members(xs))
export const keyHash=k=>{need(typeof k==='string'&&k.length>=32,'group fixture key required');return digest(k)}
export const groupFence=b=>exact(b,['namespace','epoch','token','sourceHash','membersHash','member','action'])&&str(b.namespace)&&epoch(b.epoch)&&str(b.token)&&hash(b.sourceHash)&&hash(b.membersHash)&&identity(b.member)&&['join','keep','retire'].includes(b.action)
export const groupBinding=b=>exact(b,['namespace','epoch','token','sourceHash','membersHash','member','commitId','readId','session','resultHash'])&&groupFence({namespace:b.namespace,epoch:b.epoch,token:b.token,sourceHash:b.sourceHash,membersHash:b.membersHash,member:b.member,action:'keep'})&&str(b.commitId)&&str(b.readId)&&str(b.session)&&hash(b.resultHash)
export const binding=b=>{const {result,...rest}=b;return rest}
export const groupDelivery=b=>exact(b,['namespace','epoch','token','sourceHash','membersHash','member','commitId','readId','session','resultHash','result'])&&groupBinding(binding(b))&&digest(b.result)===b.resultHash

// V28 proof is scoped to a single fresh trusted-reader challenge.
export const groupReadChallenge=b=>exact(b,['member','nonce'])&&identity(b.member)&&str(b.nonce)
export const groupReadProof=b=>exact(b,['nonce','delivery'])&&str(b.nonce)&&groupDelivery(b.delivery)
