/** V22 experimental authenticated messages. Shared fixture secret, not a
 * production authentication or key-management system. */
import {createHmac,timingSafeEqual} from 'node:crypto'
import {digest} from './trajectory.mjs'
export const hash=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x)
export const epoch=x=>Number.isSafeInteger(x)&&x>=1
export const str=x=>typeof x==='string'&&x.length>0&&x.length<=128
export const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
export const need=(x,m)=>{if(!x)throw Error(m)}
export function sign(key,kind,body){
 need(typeof key==='string'&&key.length>=32,'remote fixture key required')
 return {kind,body,mac:createHmac('sha256',key).update(digest({kind,body})).digest('hex')}
}
export function verify(key,msg,kind){
 if(!exact(msg,['kind','body','mac'])||msg.kind!==kind||!hash(msg.mac))return false
 try{return timingSafeEqual(Buffer.from(msg.mac,'hex'),Buffer.from(sign(key,kind,msg.body).mac,'hex'))}catch{return false}
}
export const fenceBody=b=>exact(b,['namespace','epoch','token','sourceHash'])&&str(b.namespace)&&epoch(b.epoch)&&str(b.token)&&hash(b.sourceHash)
export const deliveryBody=b=>exact(b,['namespace','epoch','token','sourceHash','commitId','readId','session','resultHash','result'])&&fenceBody({namespace:b.namespace,epoch:b.epoch,token:b.token,sourceHash:b.sourceHash})&&str(b.commitId)&&str(b.readId)&&str(b.session)&&hash(b.resultHash)&&digest(b.result)===b.resultHash
export const receiptBody=b=>({namespace:b.namespace,epoch:b.epoch,token:b.token,sourceHash:b.sourceHash,commitId:b.commitId,readId:b.readId,session:b.session,resultHash:b.resultHash})

export const bindingBody=b=>exact(b,['namespace','epoch','token','sourceHash','commitId','readId','session','resultHash'])&&fenceBody({namespace:b.namespace,epoch:b.epoch,token:b.token,sourceHash:b.sourceHash})&&str(b.commitId)&&str(b.readId)&&str(b.session)&&hash(b.resultHash)
