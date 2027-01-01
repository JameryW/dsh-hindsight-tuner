/** V34 independent monotonic destination transition guard.
 * The guard does not own the mutation; a reservation without the durable
 * local successor is ambiguous, never permission to retry the mutation. */
import {createPublicKey,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {exact,hash,need,str} from './trajectory-remote-wire.mjs'
import {identity} from './trajectory-group-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
import {openGuardPrefixIndex,tipShape,nextTip} from './trajectory-guard-prefix-index.mjs'
import {openGuardRepairCertificates} from './trajectory-guard-repair-certificates.mjs'
import {sig,valid,signed,signedValid,quorumGuardPin,GUARD_REPAIR_PAGE_ROWS,pageTargetPin as pinnedPageTarget,verifyGuardPage,fixedPageGoal} from './trajectory-guard-repair-wire.mjs'
import {syncGuardRepairWitness,prepareGuardRepairWitness,retrieveGuardRepairIntent,repairWitnessCall} from './trajectory-guard-repair-witness.mjs'
export {GUARD_REPAIR_PAGE_ROWS,quorumGuardPin}
// Fixed four distinct identities. A three-vote quorum intersects another
// in at least two replicas, one of which retains history under the fault model.
export const destinationGuardPin=p=>admissionPin(p)||quorumGuardPin(p)
export const destinationGenesis=(namespace,member,destinationPin,guardPin)=>digest({kind:'group-destination-genesis',namespace,member,destinationId:destinationPin.id,guardId:guardPin.id,...(quorumGuardPin(guardPin)?{replicasHash:digest(guardPin.replicas)}:{})})

const requestShape=q=>exact(q,['id','destinationId','nonce','op','prior','next'])&&str(q.id)&&str(q.destinationId)&&str(q.nonce)&&['inspect','reserve','finish'].includes(q.op)&&(q.op==='inspect'?q.prior===null&&q.next===null:hash(q.prior)&&hash(q.next)&&q.prior!==q.next)
export async function destinationGuardCall(url,guardPin,destinationPin,key,op,prior=null,next=null){
 const request={id:guardPin.id,destinationId:destinationPin.id,nonce:randomUUID(),op,prior,next},body={request,signature:sig(key,'destination-guard-request',request)}
 try{
   const r=await remoteHttp(url,'destinationGuard',body)
   if(!exact(r,['requestHash','status','head','pending','signature'])||r.requestHash!==digest(body)||!['current','reserved','finished','refused'].includes(r.status)||!hash(r.head)||!(r.pending===null||exact(r.pending,['prior','next'])&&r.pending.prior===r.head&&hash(r.pending.next)&&r.pending.next!==r.head))return null
   const {signature,...response}=r
   return valid(guardPin,signature,'destination-guard-response',response)?response:null
 }catch{return null}
}
// Each response is authenticated against the corresponding pinned key and
// its own fresh request nonce. Never count duplicates or mismatched states.
export async function quorumDestinationGuardCall(urls,group,destinationPin,key,op,prior=null,next=null){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return null
 const results=await Promise.all(group.replicas.map((pin,i)=>destinationGuardCall(urls[i],pin,destinationPin,key,op,prior,next)))
 const votes=new Map()
 for(const r of results){
   if(!r)continue
   const v={status:r.status,head:r.head,pending:r.pending},k=digest(v),entry=votes.get(k)??{value:v,count:0}
   entry.count++;votes.set(k,entry)
 }
 const agreed=[...votes.values()].filter(x=>x.count>=3)
 return agreed.length===1?{...agreed[0].value,quorum:agreed[0].count}:null
}
// V36: bounded, explicit repair of one lagging member. The target is never
// a voter in its own repair. Signed snapshots are bound to a live target
// challenge; repair does not authorize any destination mutation.
const MAX_REPAIR_ROWS=48
const same=(a,b)=>digest(a)===digest(b)
function chainValid(genesis,head,rows){
 if(!Array.isArray(rows)||rows.length>MAX_REPAIR_ROWS)return false
 let h=genesis;const seen=new Set([h])
 for(const r of rows){if(!exact(r,['prior','next'])||r.prior!==h||!hash(r.next)||seen.has(r.next))return false;h=r.next;seen.add(h)}
 return h===head
}
const challengeShape=c=>exact(c,['groupHash','genesis','destinationId','targetId','nonce','stateHash'])&&hash(c.groupHash)&&hash(c.genesis)&&str(c.destinationId)&&str(c.targetId)&&str(c.nonce)&&hash(c.stateHash)
const repairRequestShape=q=>exact(q,['id','destinationId','nonce','op','challenge','certificate'])&&str(q.id)&&str(q.destinationId)&&str(q.nonce)&&['repair-challenge','repair-vote','repair-apply','repair-page-challenge','repair-page-challenge-fixed','repair-page-preview-fixed','repair-page-apply-ticket','repair-page-vote','repair-page-apply','repair-page-recover','repair-page-status','repair-page-ticket','repair-page-recover-exact'].includes(q.op)
export async function repairGuardCall(url,pin,destinationPin,key,op,challenge=null,certificate=null){
 const request={id:pin.id,destinationId:destinationPin.id,nonce:randomUUID(),op,challenge,certificate},body={request,signature:sig(key,'destination-guard-repair-request',request)}
 try{
   const r=await remoteHttp(url,'destinationGuard',body,['repair-page-ticket','repair-page-preview-fixed','repair-page-apply-ticket','repair-page-recover-exact'].includes(op)?{maxResponseBytes:4096}:{})
   return signedValid(pin,'destination-guard-repair-response',r)&&r.value.requestHash===digest(body)?r.value:null
 }catch{return null}
}
export async function collectGuardRepair(urls,group,destinationPin,key,target,challenge){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return []
 const results=await Promise.all(group.replicas.map((pin,i)=>i===target?null:repairGuardCall(urls[i],pin,destinationPin,key,'repair-vote',challenge)))
 return results.filter(r=>r?.status==='voted').map(r=>r.vote)
}
export async function repairDestinationGuard(urls,group,destinationPin,key,target){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return null
 const r=await repairGuardCall(urls[target],group.replicas[target],destinationPin,key,'repair-challenge')
 if(r?.status!=='challenged')return null
 const certificate=await collectGuardRepair(urls,group,destinationPin,key,target,r.challenge)
 if(certificate.length!==3)return null
 return repairGuardCall(urls[target],group.replicas[target],destinationPin,key,'repair-apply',r.challenge,certificate)
}
// V37: page payload bounded independently of total history. Each freshly
// challenged page is certified by all three other pins. A durable tip anchor
// prevents the next page silently switching to a shorter or divergent lineage.
export async function collectGuardRepairPage(urls,group,destinationPin,key,target,challenge){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return []
 const results=await Promise.all(group.replicas.map((pin,i)=>i===target?null:repairGuardCall(urls[i],pin,destinationPin,key,'repair-page-vote',challenge)))
 return results.filter(r=>r?.status==='voted').map(r=>r.vote)
}
export async function repairDestinationGuardPage(urls,group,destinationPin,key,target){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length)return null
 const r=await repairGuardCall(urls[target],group.replicas[target],destinationPin,key,'repair-page-challenge')
 if(r?.status!=='challenged')return null
 const certificate=await collectGuardRepairPage(urls,group,destinationPin,key,target,r.challenge)
 if(certificate.length!==3)return null
 return repairGuardCall(urls[target],group.replicas[target],destinationPin,key,'repair-page-apply',r.challenge,certificate)
}
// V46: explicitly continue one already-witnessed partial page chain.
// The caller supplies the prior exact manifest hash and original goal tip;
// never automatically refresh either identity or initiate further pages.
const fixedGoalShape=g=>exact(g,['manifestHash','anchor'])&&hash(g.manifestHash)&&tipShape(g.anchor)
export async function continueDestinationGuardPageFixed(urls,group,destinationPin,key,target,goal){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length||!fixedGoalShape(goal))return null
 const p=group.replicas[target],r=await repairGuardCall(urls[target],p,destinationPin,key,'repair-page-challenge-fixed',goal)
 if(r?.status!=='challenged'||r.challenge?.value?.fixedManifest!==goal.manifestHash||!same(r.challenge.value.anchor,goal.anchor))return null
 const certificate=await collectGuardRepairPage(urls,group,destinationPin,key,target,r.challenge)
 if(certificate.length!==3)return null
 return repairGuardCall(urls[target],p,destinationPin,key,'repair-page-apply',r.challenge,certificate)
}
export async function recoverDestinationGuardPage(url,group,destinationPin,key,target){
 if(!quorumGuardPin(group)||!Number.isInteger(target)||target<0||target>=4)return null
 return repairGuardCall(url,group.replicas[target],destinationPin,key,'repair-page-recover')
}
// V44: a durable recovery job names the *one* already-prepared successor.
// The ticket is a target-signed identity, not a permit or a repair certificate.
const RECOVERY_TICKET='destination-guard-recovery-ticket'
export function recoveryTicketTarget(group,destinationPin,ticket){
 if(!quorumGuardPin(group)||!admissionPin(destinationPin))return null
 const v=ticket?.value,p=group.replicas.find(x=>x.id===v?.targetId)
 return p&&exact(v,['groupHash','destinationId','targetId','predecessor','successor'])&&v.groupHash===digest(group)&&v.destinationId===destinationPin.id&&hash(v.predecessor)&&hash(v.successor)&&v.predecessor!==v.successor&&signedValid(p,RECOVERY_TICKET,ticket)?p:null
}
// V47: obtain the exact target-signed successor before any Witness prepare.
export async function previewFixedGuardIntent(urls,group,destinationPin,key,target,goal){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||!Number.isInteger(target)||target<0||target>=4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length||!fixedGoalShape(goal))return null
 const p=group.replicas[target],r=await repairGuardCall(urls[target],p,destinationPin,key,'repair-page-challenge-fixed',goal)
 if(r?.status!=='challenged'||r.challenge?.value?.fixedManifest!==goal.manifestHash||!same(r.challenge.value.anchor,goal.anchor))return null
 const votes=await collectGuardRepairPage(urls,group,destinationPin,key,target,r.challenge)
 if(votes.length!==3)return null
 const result=await repairGuardCall(urls[target],p,destinationPin,key,'repair-page-preview-fixed',r.challenge,votes)
 const intent={ticket:result?.ticket,challenge:r.challenge,votes}
 return result?.status==='ticket'&&fixedIntentTarget(group,destinationPin,intent)?.id===p.id?intent:null
}
export function fixedIntentTarget(group,destinationPin,intent){
 if(!exact(intent,['ticket','challenge','votes']))return null
 const p=recoveryTicketTarget(group,destinationPin,intent.ticket),c=intent.challenge?.value
 return p&&c&&c.fixedManifest===intent.ticket.value.predecessor&&verifyGuardPage(group,c.genesis,destinationPin.id,p.id,intent.challenge,intent.votes)?p:null
}
export async function applyFixedGuardIntent(url,group,destinationPin,key,intent){
 const p=fixedIntentTarget(group,destinationPin,intent)
 if(!p)return null
 const r=await repairGuardCall(url,p,destinationPin,key,'repair-page-apply-ticket',intent.challenge,{ticket:intent.ticket,votes:intent.votes})
 return r?.status==='confirmed'&&r.manifestHash===intent.ticket.value.successor?r:null
}
export async function requestGuardRecoveryTicket(url,group,destinationPin,key,target){
 if(!quorumGuardPin(group)||!Number.isInteger(target)||target<0||target>=4)return null
 const p=group.replicas[target],r=await repairGuardCall(url,p,destinationPin,key,'repair-page-ticket')
 return r?.status==='ticket'&&recoveryTicketTarget(group,destinationPin,r.ticket)?.id===p.id?r.ticket:null
}
export async function recoverExactGuardTicket(url,group,destinationPin,key,ticket){
 const p=recoveryTicketTarget(group,destinationPin,ticket)
 if(!p)return null
 const r=await repairGuardCall(url,p,destinationPin,key,'repair-page-recover-exact',ticket)
 return exact(r,['requestHash','status','manifestHash','applied'])&&r.status==='confirmed'&&r.manifestHash===ticket.value.successor&&typeof r.applied==='boolean'?r:null
}
// V43: fresh signed, read-only observation. A settled certificate is not
// evidence of a ready replica, and local eligibility is not group alignment.
// The result is diagnostic only: never substitute it for a live effect vote.
const STATUS_DOMAIN='destination-guard-repair-status-response'
// V50 retains the authenticated request and response for historical audit.
// The caller binds the nonce to its durable read-only attempt identity.
export function verifiedGuardRepairStatusReceipt(group,destinationPin,target,receipt,nonce){
 if(!quorumGuardPin(group)||!admissionPin(destinationPin)||!Number.isInteger(target)||target<0||target>=4||!str(nonce)||!exact(receipt,['request','response']))return null
 const p=group.replicas[target],body=receipt.request,r=receipt.response,v=r?.value,q=body?.request
 if(!exact(body,['request','signature'])||!repairRequestShape(q)||q.id!==p.id||q.destinationId!==destinationPin.id||q.nonce!==nonce||q.op!=='repair-page-status'||q.challenge!==null||q.certificate!==null||!valid(destinationPin,body.signature,'destination-guard-repair-request',q))return null
 if(!exact(v,['requestHash','groupHash','targetId','destinationId','status','tip','anchor','pending','manifestHash'])||
   v.requestHash!==digest(body)||v.groupHash!==digest(group)||v.targetId!==p.id||v.destinationId!==destinationPin.id||!signedValid(p,STATUS_DOMAIN,r))return null
 if(v.status==='unconfirmed')return v.tip===null&&v.anchor===null&&v.pending===null&&v.manifestHash===null?v:null
 if(!tipShape(v.tip)||!(v.anchor===null||tipShape(v.anchor))||typeof v.pending!=='boolean'||!hash(v.manifestHash))return null
 if(v.anchor&&v.tip.count===v.anchor.count&&!same(v.tip,v.anchor))return null
 const expected=v.anchor&&v.tip.count<v.anchor.count?'partial':v.pending?'pending':'eligible'
 return v.status===expected?v:null
}
export async function guardRepairStatusReceipt(url,group,destinationPin,key,target,nonce=randomUUID()){
 if(!quorumGuardPin(group)||!admissionPin(destinationPin)||!Number.isInteger(target)||target<0||target>=4||!str(nonce))return null
 const pin=group.replicas[target],request={id:pin.id,destinationId:destinationPin.id,nonce,op:'repair-page-status',challenge:null,certificate:null}
 const body={request,signature:sig(key,'destination-guard-repair-request',request)}
 try{
   const receipt={request:body,response:await remoteHttp(url,'destinationGuard',body,{maxResponseBytes:4096})}
   return verifiedGuardRepairStatusReceipt(group,destinationPin,target,receipt,nonce)?receipt:null
 }catch{return null}
}
export async function guardRepairStatus(url,group,destinationPin,key,target){
 return (await guardRepairStatusReceipt(url,group,destinationPin,key,target))?.response.value??null
}
export async function checkGuardRepairReadiness(urls,group,destinationPin,key,target,expectedManifest=null){
 if(!quorumGuardPin(group)||!Array.isArray(urls)||urls.length!==4||new Set(urls.filter(Boolean)).size!==urls.filter(Boolean).length||!Number.isInteger(target)||target<0||target>=4||expectedManifest!==null&&!hash(expectedManifest))return {status:'invalid'}
 const observations=await Promise.all(group.replicas.map((_,i)=>guardRepairStatus(urls[i],group,destinationPin,key,i)))
 const own=observations[target],peers=observations.filter((_,i)=>i!==target)
 if(!own||own.status==='unconfirmed')return {status:'target-unconfirmed'}
 if(expectedManifest!==null&&own.manifestHash!==expectedManifest)return {status:'target-superseded'}
 if(own.status!=='eligible')return {status:'target-'+own.status}
 if(peers.some(p=>p?.status!=='eligible'))return {status:'peers-unready'}
 if(peers.some(p=>!same(p.tip,peers[0].tip)))return {status:'peers-diverged'}
 if(!same(own.tip,peers[0].tip))return {status:'target-diverged'}
 return {status:'aligned',tip:own.tip,observations:4}
}
export function initializeDestinationGuard(path,{namespace,member,destinationPin,guardPin,guardGroup=null}){
 need(str(namespace)&&identity(member)&&admissionPin(destinationPin)&&admissionPin(guardPin),'invalid guard identity')
 need(guardGroup===null||quorumGuardPin(guardGroup)&&guardGroup.replicas.some(p=>digest(p)===digest(guardPin)),'guard not a member of fixed group')
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE guard_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),destination_pin TEXT NOT NULL,guard_pin TEXT NOT NULL,head TEXT NOT NULL,pending TEXT); CREATE TABLE guard_journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,prior TEXT NOT NULL UNIQUE,next TEXT NOT NULL UNIQUE,status TEXT NOT NULL CHECK(status IN (\'reserved\',\'finished\')))')
   const genesis=destinationGenesis(namespace,member,destinationPin,guardGroup??guardPin)
   db.prepare('INSERT INTO guard_state VALUES(1,?,?,?,NULL)').run(JSON.stringify(destinationPin),JSON.stringify(guardPin),genesis)
   if(guardGroup){
     db.exec('CREATE TABLE guard_membership(singleton INTEGER PRIMARY KEY CHECK(singleton=1),group_pin TEXT NOT NULL,genesis TEXT NOT NULL)')
     db.prepare('INSERT INTO guard_membership VALUES(1,?,?)').run(JSON.stringify(guardGroup),genesis)
   }
 }finally{db.close()}
}
/** Explicit offline enrollment after the independent witness is seeded.
 * No automatic opt-in, re-enrollment, reset, or fallback. */
export function bindGuardRepairWitness(path,witnessPin,{prepared=false}={}){
 need(admissionPin(witnessPin),'invalid repair witness pin')
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
   need(db.prepare('SELECT repair_certificate_manifest FROM guard_membership WHERE singleton=1').get()?.repair_certificate_manifest,'guard must first have an audited certificate manifest')
   db.exec('CREATE TABLE guard_repair_witness_config(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pin TEXT NOT NULL)')
   db.prepare('INSERT INTO guard_repair_witness_config VALUES(1,?)').run(JSON.stringify(witnessPin))
   if(prepared)db.exec('ALTER TABLE guard_repair_witness_config ADD COLUMN prepared INTEGER NOT NULL DEFAULT 1 CHECK(prepared=1)')
   db.exec('COMMIT')
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}finally{db.close()}
}
export function openDestinationGuard(path,key,{repairWitness=null}={}){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
 const read=()=>db.prepare('SELECT * FROM guard_state').get()
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 let destinationPin,pin,group=null,genesis=null,activeChallenge=null,activePageChallenge=null,index=null,certificates=null
 try{const s=read();destinationPin=JSON.parse(s.destination_pin);pin=JSON.parse(s.guard_pin);need(createPublicKey(key).export({type:'spki',format:'pem'})===pin.publicKey,'guard signing key mismatch')
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_membership'").get()){
     const m=db.prepare('SELECT * FROM guard_membership').get();group=JSON.parse(m.group_pin);genesis=m.genesis
     need(quorumGuardPin(group)&&group.replicas.some(p=>same(p,pin))&&hash(genesis),'invalid repair membership')
     // Additive schema for an existing V36 membership-bearing database.
     tx(()=>{
       db.exec('CREATE TABLE IF NOT EXISTS guard_repair_anchor(singleton INTEGER PRIMARY KEY CHECK(singleton=1),tip TEXT NOT NULL,ready INTEGER NOT NULL CHECK(ready IN (0,1)))')
       index=openGuardPrefixIndex(db,genesis,read)
       certificates=openGuardRepairCertificates(db,{index,group,pin,genesis,destinationPin,signManifest:(kind,m)=>signed(key,kind,m),verifyManifest:(kind,proof)=>signedValid(pin,kind,proof),verifyPage})
     })
   }else need(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('guard_repair_certificates','guard_prefix','guard_repair_anchor','guard_repair_witness_config')").get(),'missing guard repair membership')
   const bound=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_repair_witness_config'").get()
   need(Boolean(bound)===Boolean(repairWitness),'repair witness configuration mismatch')
   if(bound){
     const row=db.prepare('SELECT * FROM guard_repair_witness_config WHERE singleton=1').get(),stored=JSON.parse(row.pin)
     const prepared=row.prepared===1
     need(group&&certificates&&admissionPin(stored)&&(prepared?exact(repairWitness,['pin','url','prepared'])&&repairWitness.prepared===true:exact(repairWitness,['pin','url']))&&same(stored,repairWitness.pin)&&typeof repairWitness.url==='string','repair witness pin mismatch')
   }
 }catch(e){db.close();throw e}
 const snapshot=()=>{
   const s=read(),pending=s.pending?JSON.parse(s.pending):null,rows=db.prepare('SELECT prior,next,status FROM guard_journal ORDER BY seq LIMIT 50').all()
   const finished=rows.filter(r=>r.status==='finished').map(({prior,next})=>({prior,next}))
   const reserved=rows.filter(r=>r.status==='reserved')
   if(!chainValid(genesis,s.head,finished)||reserved.length!==(pending?1:0)||pending&&(!same({prior:reserved[0].prior,next:reserved[0].next},pending)||rows.at(-1)?.status!=='reserved'||pending.prior!==s.head||finished.some(r=>r.prior===pending.next||r.next===pending.next)||pending.next===genesis))return null
   return {head:s.head,pending,finished}
 }
 const targetPin=proof=>{
   const c=proof?.value,p=group?.replicas.find(p=>p.id===c?.targetId)
   return p&&challengeShape(c)&&c.groupHash===digest(group)&&c.genesis===genesis&&c.destinationId===destinationPin.id&&signedValid(p,'destination-guard-repair-challenge',proof)?p:null
 }
 function repair(body){
   const q=body?.request
   if(!group||!exact(body,['request','signature'])||!repairRequestShape(q)||q.id!==pin.id||q.destinationId!==destinationPin.id||!valid(destinationPin,body.signature,'destination-guard-repair-request',q))return {status:'invalid'}
   const result=tx(()=>{
     const state=snapshot(),refused={status:'refused'}
     if(!state||db.prepare('SELECT 1 FROM guard_repair_anchor').get())return refused
     if(q.op==='repair-challenge'){
       if(q.challenge!==null||q.certificate!==null)return refused
       const c={groupHash:digest(group),genesis,destinationId:destinationPin.id,targetId:pin.id,nonce:randomUUID(),stateHash:digest(state)}
       activeChallenge=signed(key,'destination-guard-repair-challenge',c)
       return {status:'challenged',challenge:activeChallenge}
     }
     const target=targetPin(q.challenge)
     if(!target)return refused
     if(q.op==='repair-vote'){
       if(target.id===pin.id||q.certificate!==null||state.pending)return refused
       return {status:'voted',vote:signed(key,'destination-guard-repair-vote',{voter:pin.id,challengeHash:digest(q.challenge),head:state.head,finished:state.finished})}
     }
     // Consume the in-memory challenge even on failure. Restart and backup
     // restore invalidate it. Compare the live target journal inside the tx.
     if(!activeChallenge||target.id!==pin.id||!same(activeChallenge,q.challenge))return refused
     activeChallenge=null
     if(q.challenge.value.stateHash!==digest(state)||!Array.isArray(q.certificate)||q.certificate.length!==3)return refused
     const seen=new Set();let agreed=null
     for(const vote of q.certificate){
       const v=vote?.value,p=group.replicas.find(x=>x.id===v?.voter)
       if(!p||p.id===pin.id||seen.has(p.id)||!exact(v,['voter','challengeHash','head','finished'])||v.challengeHash!==digest(q.challenge)||!chainValid(genesis,v.head,v.finished)||!signedValid(p,'destination-guard-repair-vote',vote))return refused
       const current={head:v.head,finished:v.finished}
       if(agreed&&!same(agreed,current))return refused
       agreed=current;seen.add(p.id)
     }
     if(state.finished.length>agreed.finished.length||!state.finished.every((r,i)=>same(r,agreed.finished[i])))return refused
     const suffix=agreed.finished.slice(state.finished.length)
     if(state.pending&&(!suffix.length||!same(state.pending,suffix[0])))return refused
     for(let i=0;i<suffix.length;i++){
       const {prior,next}=suffix[i]
       if(i===0&&state.pending)need(db.prepare("UPDATE guard_journal SET status='finished' WHERE prior=? AND next=? AND status='reserved'").run(prior,next).changes===1,'missing pending journal')
       else db.prepare("INSERT INTO guard_journal(prior,next,status) VALUES(?,?,'finished')").run(prior,next)
       index.append(prior,next)
     }
     db.prepare('UPDATE guard_state SET head=?,pending=NULL').run(agreed.head)
     return {status:'repaired',head:agreed.head,appended:suffix.length}
   })
   return signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
 }
 // V38: indexed point/range reads; preserve V37 challenge and vote wire
 // bodies and rolling root. The projection is checked on startup and updated
 // atomically on every finished transition, including both repair paths.
 const anchorRow=()=>db.prepare('SELECT tip,ready FROM guard_repair_anchor WHERE singleton=1').get()
 function pageState(requested=null){
   const reads={prefixRows:0,journalRows:0},s=read(),pending=s.pending?JSON.parse(s.pending):null,stored=anchorRow(),anchor=stored?JSON.parse(stored.tip):null
   const tip=index.tip(reads)
   if(!index.tailMatches(s,pending,tip,reads)||anchor!==null&&(!tipShape(anchor)||Boolean(stored.ready)!==(tip.count>=anchor.count)||tip.count>=anchor.count&&!same(index.at(anchor.count,reads),anchor)))return null
   let page=[],end=null
   if(requested){
     const prefix=index.at(requested.prefix.count,reads)
     if(!prefix||!same(prefix,requested.prefix)||requested.anchor&&!same(index.at(requested.anchor.count,reads),requested.anchor))return null
     const result=index.page(prefix,GUARD_REPAIR_PAGE_ROWS,reads)
     if(!result||result.page.length!==Math.min(GUARD_REPAIR_PAGE_ROWS,tip.count-prefix.count))return null
     ;({page,end}=result)
   }
   return {state:{tip,pending,anchor},page,end,reads}
 }
 function pageTargetPin(proof){return pinnedPageTarget(group,genesis,destinationPin.id,proof)}
 function verifyPage(challenge,votes){return verifyGuardPage(group,genesis,destinationPin.id,pin.id,challenge,votes)}
 // The candidate is computed from the live prefix/pending/anchor and the
 // exact three signatures before any mutation, then rechecked in the tx.
 function pageCandidate(q){
   const c=q.challenge?.value
   if(pageTargetPin(q.challenge)?.id!==pin.id||fixedPageGoal(c)&&c.fixedManifest!==digest(certificates.proof()))return null
   const scan=pageState()
   if(!scan||digest(scan.state)!==c.stateHash||!same(scan.state.tip,c.prefix)||!same(scan.state.anchor,c.anchor)||!Array.isArray(q.certificate)||q.certificate.length!==3)return null
   const state=scan.state,agreed=verifyPage(q.challenge,q.certificate)
   if(!agreed||state.pending&&(!agreed.page.length||!same(state.pending,agreed.page[0])))return null
   return {scan,state,agreed,proof:certificates.preview(q.challenge,q.certificate,state.pending,agreed)}
 }
 function applyCandidate(q,preparedProof=null){
   const refused={status:'refused'}
   if(!preparedProof&&(!activePageChallenge||pageTargetPin(q.challenge)?.id!==pin.id||!same(activePageChallenge,q.challenge)))return refused
   activePageChallenge=null
   const candidate=pageCandidate(q)
   if(!candidate||preparedProof&&!same(candidate.proof,preparedProof))return refused
   const {scan,state,agreed}=candidate
   for(let i=0;i<agreed.page.length;i++){
     const {prior,next}=agreed.page[i]
     if(i===0&&state.pending)need(db.prepare("UPDATE guard_journal SET status='finished' WHERE prior=? AND next=? AND status='reserved'").run(prior,next).changes===1,'missing pending journal')
     else db.prepare("INSERT INTO guard_journal(prior,next,status) VALUES(?,?,'finished')").run(prior,next)
     index.append(prior,next,scan.reads)
   }
   db.prepare('UPDATE guard_state SET head=?,pending=NULL').run(agreed.pageEnd.head)
   db.prepare('INSERT INTO guard_repair_anchor VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET tip=excluded.tip,ready=excluded.ready').run(JSON.stringify(agreed.tip),Number(agreed.pageEnd.count===agreed.tip.count))
   certificates.append(q.challenge,q.certificate,state.pending,agreed)
   return {status:'repaired',head:agreed.pageEnd.head,appended:agreed.page.length,remaining:agreed.tip.count-agreed.pageEnd.count,complete:agreed.tip.count===agreed.pageEnd.count,projectionReads:scan.reads}
 }
 function repairPage(body,preparedProof=null){
   const q=body?.request
   if(!group||!exact(body,['request','signature'])||!repairRequestShape(q)||q.id!==pin.id||q.destinationId!==destinationPin.id||!valid(destinationPin,body.signature,'destination-guard-repair-request',q))return {status:'invalid'}
   const result=tx(()=>{
     const refused={status:'refused'}
     if(q.op==='repair-page-challenge'){
       const scan=pageState()
       if(!scan||q.challenge!==null||q.certificate!==null)return refused
       const state=scan.state,c={groupHash:digest(group),genesis,destinationId:destinationPin.id,targetId:pin.id,nonce:randomUUID(),stateHash:digest(state),prefix:state.tip,anchor:state.anchor}
       activePageChallenge=signed(key,'destination-guard-page-challenge',c)
       return {status:'challenged',challenge:activePageChallenge,projectionReads:scan.reads}
     }
     const target=pageTargetPin(q.challenge)
     if(!target)return refused
     const c=q.challenge.value
     if(q.op==='repair-page-vote'){
       if(target.id===pin.id||q.certificate!==null)return refused
       const scan=pageState(c)
       if(!scan||scan.state.pending||scan.state.anchor&&scan.state.tip.count<scan.state.anchor.count)return refused
       return {status:'voted',vote:signed(key,'destination-guard-page-vote',{voter:pin.id,challengeHash:digest(q.challenge),tip:scan.state.tip,pageEnd:scan.end,page:scan.page}),projectionReads:scan.reads}
     }
     if(q.op!=='repair-page-apply')return refused
     return applyCandidate(q,preparedProof)
   })
   return signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
 }
 function execute(body){
   const q=body?.request
   if(q?.op?.startsWith?.('repair-page-'))return repairPage(body)
   if(q?.op?.startsWith?.('repair-'))return repair(body)
   if(!exact(body,['request','signature'])||!requestShape(q)||q.id!==pin.id||q.destinationId!==destinationPin.id||!valid(destinationPin,body.signature,'destination-guard-request',q))return {status:'invalid'}
   const response=tx(()=>{
     const s=read(),p=s.pending?JSON.parse(s.pending):null
     let status='refused'
     // A partially repaired guard must not vote at the intermediate head.
     if(group&&(!index.tailMatches(s,p)||anchorRow()?.ready===0))return {requestHash:digest(body),status,head:s.head,pending:p}
     if(q.op==='inspect')status='current'
     if(q.op==='reserve'&&!p&&s.head===q.prior&&!db.prepare('SELECT 1 FROM guard_journal WHERE next=? OR prior=?').get(q.next,q.next)){
       db.prepare("INSERT INTO guard_journal(prior,next,status) VALUES(?,?,'reserved')").run(q.prior,q.next)
       db.prepare('UPDATE guard_state SET pending=?').run(JSON.stringify({prior:q.prior,next:q.next}));status='reserved'
     }
     if(q.op==='finish'){
       if(p&&p.prior===q.prior&&p.next===q.next&&s.head===q.prior){
         need(db.prepare("UPDATE guard_journal SET status='finished' WHERE prior=? AND next=? AND status='reserved'").run(q.prior,q.next).changes===1,'missing pending journal')
         if(group)index.append(q.prior,q.next)
         db.prepare('UPDATE guard_state SET head=?,pending=NULL').run(q.next);status='finished'
       }else if(!p&&s.head===q.next&&db.prepare("SELECT 1 FROM guard_journal WHERE prior=? AND next=? AND status='finished'").get(q.prior,q.next))status='finished'
     }
     const now=read()
     return {requestHash:digest(body),status,head:now.head,pending:now.pending?JSON.parse(now.pending):null}
   })
   return {...response,signature:sig(key,'destination-guard-response',response)}
 }
 const audit=()=>tx(()=>{const s=read();return {head:s.head,pending:s.pending?JSON.parse(s.pending):null,finished:db.prepare("SELECT count(*) AS n FROM guard_journal WHERE status='finished'").get().n,reserved:db.prepare("SELECT count(*) AS n FROM guard_journal WHERE status='reserved'").get().n}})
 // Serialize each configured guard's witness check, local operation and
 // post-commit witness acknowledgement. No SQLite transaction spans I/O.
 let serial=Promise.resolve()
 function witnessedExecute(body){
   const run=async()=>{
     const q=body?.request,isPage=q?.op?.startsWith?.('repair-page-')
     // V36 full repair would change the journal without a V39 page receipt.
     // It is deliberately not available once this mode is configured.
     if(!exact(body,['request','signature'])||!(isPage?repairRequestShape(q):requestShape(q))||q.id!==pin.id||q.destinationId!==destinationPin.id||
       !valid(destinationPin,body.signature,isPage?'destination-guard-repair-request':'destination-guard-request',q))return {status:'invalid'}
     if(q.op==='repair-page-challenge-fixed'){
       if(!repairWitness.prepared||q.certificate!==null||!fixedGoalShape(q.challenge))return {status:'invalid'}
       // No sync or finalize: a pending Witness intent must be resolved
       // separately by the exact recovery protocol before continuing.
       const manifest=certificates.proof(),goal=q.challenge
       if(digest(manifest)!==goal.manifestHash)return {status:'invalid'}
       const confirmation=await repairWitnessCall(repairWitness.url,repairWitness.pin,pin,key,'confirm',manifest,null,true)
       if(confirmation?.status!=='current'||confirmation.count!==manifest.value.count||confirmation.root!==manifest.value.root||confirmation.manifestHash!==goal.manifestHash)return {status:'invalid'}
       const result=tx(()=>{
         const scan=pageState()
         if(!scan||!same(manifest,certificates.proof())||!same(scan.state.anchor,goal.anchor)||scan.state.tip.count>=goal.anchor.count)return {status:'refused'}
         const state=scan.state,c={groupHash:digest(group),genesis,destinationId:destinationPin.id,targetId:pin.id,nonce:randomUUID(),stateHash:digest(state),prefix:state.tip,anchor:state.anchor,fixedManifest:goal.manifestHash}
         activePageChallenge=signed(key,'destination-guard-page-challenge',c)
         return {status:'challenged',challenge:activePageChallenge,projectionReads:scan.reads}
       })
       return signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
     }
     if(q.op==='repair-page-preview-fixed'||q.op==='repair-page-apply-ticket'){
       if(!repairWitness.prepared||!activePageChallenge||!same(activePageChallenge,q.challenge)||!fixedPageGoal(q.challenge.value))return {status:'invalid'}
       const preview=q.op==='repair-page-preview-fixed'
       if(!preview&&!exact(q.certificate,['ticket','votes']))return {status:'invalid'}
       const stored={challenge:q.challenge,certificate:preview?q.certificate:q.certificate.votes}
       const candidate=pageCandidate(stored),manifest=certificates.proof()
       if(!candidate)return {status:'invalid'}
       const predecessor=digest(manifest),successor=digest(candidate.proof.manifest)
       const ticket=signed(key,RECOVERY_TICKET,{groupHash:digest(group),destinationId:destinationPin.id,targetId:pin.id,predecessor,successor})
       if(!preview&&!same(ticket,q.certificate.ticket))return {status:'invalid'}
       const confirmation=await repairWitnessCall(repairWitness.url,repairWitness.pin,pin,key,'confirm',manifest,null,true)
       if(confirmation?.status!=='current'||confirmation.count!==manifest.value.count||confirmation.root!==manifest.value.root||confirmation.manifestHash!==predecessor)return {status:'invalid'}
       const reply=result=>signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
       if(preview)return reply({status:'ticket',ticket})
       activePageChallenge=null
       if(!await prepareGuardRepairWitness(repairWitness,pin,key,candidate.proof,true))return {status:'invalid'}
       const result=tx(()=>applyCandidate(stored,candidate.proof))
       if(result.status!=='repaired'||digest(certificates.proof())!==successor||!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
       return reply({status:'confirmed',manifestHash:successor})
     }
     if(q.op==='repair-page-status'){
       if(!repairWitness.prepared||q.challenge!==null||q.certificate!==null)return {status:'invalid'}
       const manifest=certificates.proof()
       const confirmation=await repairWitnessCall(repairWitness.url,repairWitness.pin,pin,key,'confirm',manifest,null,true)
       const base={requestHash:digest(body),groupHash:digest(group),targetId:pin.id,destinationId:destinationPin.id}
       // Status does not finalize even a durable successor. A pending intent,
       // partition, or old snapshot produces no affirmative local evidence.
       if(confirmation?.status!=='current'||confirmation.count!==manifest.value.count||confirmation.root!==manifest.value.root||confirmation.manifestHash!==digest(manifest))
         return signed(key,STATUS_DOMAIN,{...base,status:'unconfirmed',tip:null,anchor:null,pending:null,manifestHash:null})
       const scan=tx(()=>pageState())
       if(!scan||!same(manifest,certificates.proof()))return {status:'invalid'}
       const {tip,anchor,pending}=scan.state
       return signed(key,STATUS_DOMAIN,{...base,status:anchor&&tip.count<anchor.count?'partial':pending?'pending':'eligible',tip,anchor,pending:Boolean(pending),manifestHash:digest(manifest)})
     }
     if(q.op==='repair-page-ticket'||q.op==='repair-page-recover-exact'){
       if(!repairWitness.prepared||q.certificate!==null)return {status:'invalid'}
       const reply=result=>signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
       const manifest=certificates.proof(),current=digest(manifest)
       if(q.op==='repair-page-ticket'){
         if(q.challenge!==null)return {status:'invalid'}
         const proof=await retrieveGuardRepairIntent(repairWitness,pin,key,manifest)
         if(!proof)return {status:'invalid'}
         const candidate=pageCandidate({challenge:proof.record.challenge,certificate:proof.record.votes})
         if(!candidate||!same(candidate.proof,proof))return {status:'invalid'}
         return reply({status:'ticket',ticket:signed(key,RECOVERY_TICKET,{groupHash:digest(group),destinationId:destinationPin.id,targetId:pin.id,predecessor:current,successor:digest(proof.manifest)})})
       }
       if(recoveryTicketTarget(group,destinationPin,q.challenge)?.id!==pin.id)return {status:'invalid'}
       const ticket=q.challenge.value
       // A retry must never settle another page, even if one is now pending.
       if(current===ticket.successor){
         // confirm only; do not advance some different successor
         if(!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
         return reply({status:'confirmed',manifestHash:current,applied:false})
       }
       if(current!==ticket.predecessor)return {status:'invalid'}
       const proof=await retrieveGuardRepairIntent(repairWitness,pin,key,manifest)
       if(!proof||digest(proof.manifest)!==ticket.successor)return {status:'invalid'}
       const stored={challenge:proof.record.challenge,certificate:proof.record.votes}
       const candidate=pageCandidate(stored)
       if(!candidate||!same(candidate.proof,proof)||!await prepareGuardRepairWitness(repairWitness,pin,key,proof,false))return {status:'invalid'}
       const result=tx(()=>applyCandidate(stored,proof))
       if(result.status!=='repaired'||digest(certificates.proof())!==ticket.successor||!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
       return reply({status:'confirmed',manifestHash:ticket.successor,applied:true})
     }
     if(q.op==='repair-page-recover'){
       if(!repairWitness.prepared||q.challenge!==null||q.certificate!==null)return {status:'invalid'}
       const reply=result=>signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
       // A previously durable successor needs only finalization. No claim
       // of a new repair is made if the manifest is already settled.
       if(await syncGuardRepairWitness(repairWitness,pin,key,certificates))return reply({status:'settled'})
       const proof=await retrieveGuardRepairIntent(repairWitness,pin,key,certificates.proof())
       if(!proof)return {status:'invalid'}
       const stored={challenge:proof.record.challenge,certificate:proof.record.votes}
       const candidate=pageCandidate(stored)
       if(!candidate||!same(candidate.proof,proof))return {status:'invalid'}
       // Retrieval is not a permit: request fresh exact resume (never
       // prepare) and recheck the same pre-state in the local transaction.
       if(!await prepareGuardRepairWitness(repairWitness,pin,key,proof,false))return {status:'invalid'}
       const result=tx(()=>applyCandidate(stored,proof))
       if(result.status==='repaired'&&!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
       return reply(result)
     }
     if(q.op==='repair-page-apply'&&q.challenge?.value&&fixedPageGoal(q.challenge.value)){
       // The fixed challenge is single-use. A lost prepare/commit reply
       // requires a separate exact recovery, never a new goal or reservation.
       if(!repairWitness.prepared||!activePageChallenge||!same(activePageChallenge,q.challenge))return {status:'invalid'}
       activePageChallenge=null
       const candidate=pageCandidate(q),manifest=certificates.proof()
       if(!candidate)return {status:'invalid'}
       const confirmation=await repairWitnessCall(repairWitness.url,repairWitness.pin,pin,key,'confirm',manifest,null,true)
       if(confirmation?.status!=='current'||confirmation.count!==manifest.value.count||confirmation.root!==manifest.value.root||confirmation.manifestHash!==q.challenge.value.fixedManifest)return {status:'invalid'}
       if(!await prepareGuardRepairWitness(repairWitness,pin,key,candidate.proof,true))return {status:'invalid'}
       const result=tx(()=>applyCandidate(q,candidate.proof))
       if(result.status!=='repaired'||!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
       return signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
     }
     if(repairWitness.prepared&&q.op==='repair-page-apply'){
       const candidate=pageCandidate(q)
       if(!candidate)return {status:'invalid'}
       // Only a live target challenge against a confirmed checkpoint may
       // create a reservation. A restart may resume ONLY a stored intent.
       const live=Boolean(activePageChallenge&&same(activePageChallenge,q.challenge))&&await syncGuardRepairWitness(repairWitness,pin,key,certificates)
       if(!await prepareGuardRepairWitness(repairWitness,pin,key,candidate.proof,live))return {status:'invalid'}
       const result=repairPage(body,candidate.proof)
       if(result.value?.status==='repaired'&&!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
       return result
     }
     if(!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
     const result=execute(body)
     if(isPage&&result.value?.status==='repaired'&&!await syncGuardRepairWitness(repairWitness,pin,key,certificates))return {status:'invalid'}
     return result
   }
   const result=serial.then(run);serial=result.catch(()=>{});return result
 }
 return {execute:repairWitness?witnessedExecute:execute,audit,repairCertificateProof:()=>certificates?{manifest:certificates.proof(),record:certificates.lastRecord()}:null,repairCertificateAudit:()=>certificates?.audit()??null,close:()=>db.close()}
}
