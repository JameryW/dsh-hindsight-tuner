// V51: a goal observation is historical; independently check the actual
// Destination and all four Guards twice. This is never an effect permit.
import {randomUUID,createPublicKey,createPrivateKey} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {exact,hash,str,need} from './trajectory-remote-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {sig,valid,signed,signedValid,quorumGuardPin} from './trajectory-guard-repair-wire.mjs'
import {fixedIntentTarget,guardRepairStatusReceipt,verifiedGuardRepairStatusReceipt} from './trajectory-group-destination-guard.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
export const READINESS_REQUEST='campaign-goal-readiness-request-v2',READINESS_RESPONSE='campaign-goal-readiness-response-v2'
const REQUEST=READINESS_REQUEST,RESPONSE=READINESS_RESPONSE
const same=(a,b)=>digest(a)===digest(b)
const nonceFor=(requestHash,round,target)=>digest({requestHash,round,target})
// Explicit offline public trust root; no network-derived identity.
export function readinessIdentity(group,pin,signer,witness=null){
 return quorumGuardPin(group)&&admissionPin(pin)&&admissionPin(signer)&&signer.id!==group.id&&[pin,...group.replicas,...(witness?[witness]:[])].every(p=>p.id!==signer.id&&p.publicKey!==signer.publicKey)
}
export function readinessKeyMatches(signer,key){
 try{return admissionPin(signer)&&createPublicKey(createPrivateKey(key)).export({type:'spki',format:'pem'})===signer.publicKey}catch{return false}
}
const readinessBinding=(group,pin,signer)=>digest({kind:'campaign-readiness-binding-v2',group,pin,signer})
export function installReadinessPin(db,group,pin,signer,witness=null){
 need(readinessIdentity(group,pin,signer,witness),'invalid distinct readiness identity')
 db.exec('CREATE TABLE IF NOT EXISTS campaign_readiness_pin(singleton INTEGER PRIMARY KEY CHECK(singleton=1),binding TEXT NOT NULL,pin TEXT NOT NULL)')
 db.prepare('INSERT OR IGNORE INTO campaign_readiness_pin VALUES(1,?,?)').run(readinessBinding(group,pin,signer),JSON.stringify(signer))
 need(retainedReadinessPin(db,group,pin,signer),'readiness pin mismatch')
}
export function retainedReadinessPin(db,group,pin,signer){
 if(!readinessIdentity(group,pin,signer))return false
 try{const r=db.prepare('SELECT binding,pin FROM campaign_readiness_pin WHERE singleton=1').get()
 return Boolean(r&&r.binding===readinessBinding(group,pin,signer)&&same(JSON.parse(r.pin),signer))}catch{return false}
}
export function verifiedCampaignGoal(group,pin,proof){
 if(!quorumGuardPin(group)||!admissionPin(pin)||!exact(proof,['campaign','originalHash','intent','evidence'])||!hash(proof.campaign)||!hash(proof.originalHash))return null
 const targetPin=fixedIntentTarget(group,pin,proof.intent)
 if(!targetPin)return null
 const target=group.replicas.findIndex(p=>p.id===targetPin.id),anchor=proof.intent.challenge.value.anchor,end=proof.intent.votes[0].value.pageEnd
 const nonce=proof.evidence?.request?.request?.nonce,v=verifiedGuardRepairStatusReceipt(group,pin,target,proof.evidence,nonce)
 if(!v||!same(end,anchor)||v.manifestHash!==proof.intent.ticket.value.successor||!same(v.tip,anchor)||!same(v.anchor,anchor)||!['eligible','pending'].includes(v.status))return null
 return {target,anchor,successor:v.manifestHash}
}
export function campaignReadinessRequest(group,pin,signer,key,proof,nonce=randomUUID()){
 if(!readinessIdentity(group,pin,signer)||!verifiedCampaignGoal(group,pin,proof)||!str(nonce))return null
 const request={destinationId:pin.id,groupHash:digest(group),signerHash:digest(signer),nonce,proof}
 return {request,signature:sig(key,REQUEST,request)}
}
function requestGoal(group,pin,signer,body){
 if(!readinessIdentity(group,pin,signer))return null
 const q=body?.request
 return exact(body,['request','signature'])&&exact(q,['destinationId','groupHash','signerHash','nonce','proof'])&&q.destinationId===pin.id&&q.groupHash===digest(group)&&q.signerHash===digest(signer)&&str(q.nonce)&&valid(pin,body.signature,REQUEST,q)?verifiedCampaignGoal(group,pin,q.proof):null
}
function roundValues(group,pin,requestHash,round,receipts,goal){
 if(!Array.isArray(receipts)||receipts.length!==4)return null
 const values=receipts.map((r,i)=>verifiedGuardRepairStatusReceipt(group,pin,i,r,nonceFor(requestHash,round,i)))
 if(values.some(v=>v?.status!=='eligible'||v.pending!==false||!same(v.tip,goal.anchor)))return null
 const own=values[goal.target]
 if(own.manifestHash!==goal.successor||!same(own.anchor,goal.anchor))return null
 return values.map(v=>({status:v.status,tip:v.tip,manifestHash:v.manifestHash,anchor:v.anchor,pending:v.pending}))
}
const snapshotShape=(s,group,goal)=>exact(s,['head','groupHash'])&&s.head===goal.anchor.head&&s.groupHash===digest(group)
const refusalReasons=['destination-diverged','guards-unready','observations-changed','destination-changed']
export function verifiedCampaignReadiness(group,pin,signer,body,response){
 const goal=requestGoal(group,pin,signer,body),v=response?.value
 if(!goal||!v||!signedValid(signer,RESPONSE,response))return null
 const requestHash=digest(body)
 if(v.requestHash!==requestHash)return null
 if(v.status==='not-ready')return exact(v,['requestHash','status','reason'])&&refusalReasons.includes(v.reason)?v:null
 if(!exact(v,['requestHash','status','before','after','rounds'])||v.status!=='ready-at-check'||!snapshotShape(v.before,group,goal)||!snapshotShape(v.after,group,goal)||!same(v.before,v.after)||!Array.isArray(v.rounds)||v.rounds.length!==2)return null
 const a=roundValues(group,pin,requestHash,1,v.rounds[0],goal),b=roundValues(group,pin,requestHash,2,v.rounds[1],goal)
 return a&&b&&same(a,b)?v:null
}
// Called exclusively by the Destination process; its signing key attests
// that actual retained head was read on both sides of the Guard probes.
export async function observeCampaignReadiness(urls,group,pin,signer,key,readinessKey,body,readHead){
 if(!readinessKeyMatches(signer,readinessKey)||!Array.isArray(urls)||urls.length!==4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return null
 const goal=requestGoal(group,pin,signer,body)
 if(!goal)return null
 const requestHash=digest(body),reply=v=>signed(readinessKey,RESPONSE,{requestHash,...v}),refuse=reason=>reply({status:'not-ready',reason})
 const before=readHead()
 if(!snapshotShape(before,group,goal))return refuse('destination-diverged')
 const probe=round=>Promise.all(group.replicas.map((_,i)=>guardRepairStatusReceipt(urls[i],group,pin,key,i,nonceFor(requestHash,round,i))))
 const first=await probe(1),a=roundValues(group,pin,requestHash,1,first,goal)
 if(!a)return refuse('guards-unready')
 const second=await probe(2),b=roundValues(group,pin,requestHash,2,second,goal)
 if(!b||!same(a,b))return refuse('observations-changed')
 const after=readHead()
 if(!snapshotShape(after,group,goal)||!same(before,after))return refuse('destination-changed')
 return reply({status:'ready-at-check',before,after,rounds:[first,second]})
}
export async function campaignReadinessCall(url,group,pin,signer,key,proof){
 const body=campaignReadinessRequest(group,pin,signer,key,proof)
 if(!body)return {status:'ineligible'}
 try{
   const response=await remoteHttp(url,'destinationCampaignReadiness',body,{timeout:15000,maxResponseBytes:32768})
   const v=verifiedCampaignReadiness(group,pin,signer,body,response)
   return v?{status:v.status,...(v.reason?{reason:v.reason}:{}),receipt:{request:body,response}}:{status:'unconfirmed'}
 }catch{return {status:'unconfirmed'}}
}
