/** Shared V37/V39/V40 evidence validation; no database or transport. */
import {sign,verify} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {exact,hash,str} from './trajectory-remote-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {same,tipShape,nextTip} from './trajectory-guard-prefix-index.mjs'

const bytes=(kind,x)=>Buffer.from(digest({kind,...x}))
export const sig=(key,kind,x)=>sign(null,bytes(kind,x),key).toString('hex')
export const valid=(pin,signature,kind,x)=>{try{return admissionPin(pin)&&/^[0-9a-f]{128}$/.test(signature)&&verify(null,bytes(kind,x),pin.publicKey,Buffer.from(signature,'hex'))}catch{return false}}
export const signed=(key,kind,value)=>({value,signature:sig(key,kind,value)})
export const signedValid=(pin,kind,proof)=>exact(proof,['value','signature'])&&valid(pin,proof.signature,kind,proof.value)
export const quorumGuardPin=p=>exact(p,['id','replicas'])&&str(p.id)&&Array.isArray(p.replicas)&&p.replicas.length===4&&p.replicas.every(admissionPin)&&new Set(p.replicas.map(x=>x.id)).size===4&&new Set(p.replicas.map(x=>x.publicKey)).size===4&&!p.replicas.some(x=>x.id===p.id)
export const GUARD_REPAIR_PAGE_ROWS=32
export const MANIFEST_KIND='destination-guard-repair-manifest'
export const rootOf=baseline=>digest({kind:'guard-repair-certificate-genesis',baseline})
export const recordHash=(previous,record)=>digest({kind:'guard-repair-certificate-step',previous,record})
export const pendingShape=p=>p===null||exact(p,['prior','next'])&&hash(p.prior)&&hash(p.next)&&p.prior!==p.next
const pageChallengeKeys=['groupHash','genesis','destinationId','targetId','nonce','stateHash','prefix','anchor']
export const pageChallengeShape=c=>(exact(c,pageChallengeKeys)||exact(c,[...pageChallengeKeys,'fixedManifest'])&&hash(c.fixedManifest)&&tipShape(c.anchor)&&tipShape(c.prefix)&&c.prefix.count<c.anchor.count)&&hash(c.groupHash)&&hash(c.genesis)&&str(c.destinationId)&&str(c.targetId)&&str(c.nonce)&&hash(c.stateHash)&&tipShape(c.prefix)&&(c.anchor===null||tipShape(c.anchor))
// Optional, signed fixedManifest makes the existing anchor an exact goal,
// not merely a minimum history prefix. Old page records retain their shape.
export const fixedPageGoal=c=>Object.hasOwn(c,'fixedManifest')
export const manifestShape=m=>exact(m,['groupHash','genesis','targetId','destinationId','baseline','count','root','anchor'])&&hash(m.groupHash)&&hash(m.genesis)&&str(m.targetId)&&str(m.destinationId)&&Number.isSafeInteger(m.count)&&m.count>=0&&hash(m.root)&&
 exact(m.baseline,['prefix','anchor'])&&tipShape(m.baseline.prefix)&&(m.baseline.anchor===null||tipShape(m.baseline.anchor))&&(m.anchor===null||tipShape(m.anchor))
export function pageTargetPin(group,genesis,destinationId,proof){
 const c=proof?.value,p=group?.replicas.find(p=>p.id===c?.targetId)
 return p&&pageChallengeShape(c)&&c.groupHash===digest(group)&&c.genesis===genesis&&c.destinationId===destinationId&&signedValid(p,'destination-guard-page-challenge',proof)?p:null
}
export function verifyGuardPage(group,genesis,destinationId,targetId,challenge,votes){
 if(pageTargetPin(group,genesis,destinationId,challenge)?.id!==targetId||!Array.isArray(votes)||votes.length!==3)return null
 const c=challenge.value
 const seen=new Set();let agreed=null
 for(const vote of votes){
   const v=vote?.value,p=group.replicas.find(x=>x.id===v?.voter)
   if(!p||p.id===targetId||seen.has(p.id)||!exact(v,['voter','challengeHash','tip','pageEnd','page'])||v.challengeHash!==digest(challenge)||!tipShape(v.tip)||!tipShape(v.pageEnd)||v.tip.count<c.prefix.count||c.anchor&&v.tip.count<c.anchor.count||!Array.isArray(v.page)||v.page.length!==Math.min(GUARD_REPAIR_PAGE_ROWS,v.tip.count-c.prefix.count)||!signedValid(p,'destination-guard-page-vote',vote))return null
   let end=c.prefix
   for(const r of v.page){
     if(!exact(r,['prior','next'])||r.prior!==end.head||!hash(r.next)||r.next===genesis||r.next===r.prior)return null
     end=nextTip(end,r)
   }
   if(fixedPageGoal(c)&&!same(v.tip,c.anchor)||!same(end,v.pageEnd)||end.count===v.tip.count&&!same(end,v.tip)||c.anchor&&c.anchor.count===v.tip.count&&!same(c.anchor,v.tip))return null
   const current={tip:v.tip,pageEnd:v.pageEnd,page:v.page}
   if(agreed&&!same(agreed,current))return null
   agreed=current;seen.add(p.id)
 }
 let check=c.prefix
 for(const r of agreed.page){check=nextTip(check,r);if(c.anchor&&check.count===c.anchor.count&&!same(check,c.anchor))return null}
 return agreed
}
