/** V34 independent monotonic destination transition guard.
 * The guard does not own the mutation; a reservation without the durable
 * local successor is ambiguous, never permission to retry the mutation. */
import {sign,verify,createPublicKey,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {exact,hash,need,str} from './trajectory-remote-wire.mjs'
import {identity} from './trajectory-group-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'
const bytes=(kind,x)=>Buffer.from(digest({kind,...x}))
const sig=(key,kind,x)=>sign(null,bytes(kind,x),key).toString('hex')
const valid=(pin,signature,kind,x)=>{try{return admissionPin(pin)&&/^[0-9a-f]{128}$/.test(signature)&&verify(null,bytes(kind,x),pin.publicKey,Buffer.from(signature,'hex'))}catch{return false}}
// Fixed four distinct identities. A three-vote quorum intersects another
// in at least two replicas, one of which retains history under the fault model.
export const quorumGuardPin=p=>exact(p,['id','replicas'])&&str(p.id)&&Array.isArray(p.replicas)&&p.replicas.length===4&&p.replicas.every(admissionPin)&&new Set(p.replicas.map(x=>x.id)).size===4&&new Set(p.replicas.map(x=>x.publicKey)).size===4&&!p.replicas.some(x=>x.id===p.id)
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
const signed=(key,kind,value)=>({value,signature:sig(key,kind,value)})
const signedValid=(pin,kind,proof)=>exact(proof,['value','signature'])&&valid(pin,proof.signature,kind,proof.value)
const same=(a,b)=>digest(a)===digest(b)
function chainValid(genesis,head,rows){
 if(!Array.isArray(rows)||rows.length>MAX_REPAIR_ROWS)return false
 let h=genesis;const seen=new Set([h])
 for(const r of rows){if(!exact(r,['prior','next'])||r.prior!==h||!hash(r.next)||seen.has(r.next))return false;h=r.next;seen.add(h)}
 return h===head
}
const challengeShape=c=>exact(c,['groupHash','genesis','destinationId','targetId','nonce','stateHash'])&&hash(c.groupHash)&&hash(c.genesis)&&str(c.destinationId)&&str(c.targetId)&&str(c.nonce)&&hash(c.stateHash)
const repairRequestShape=q=>exact(q,['id','destinationId','nonce','op','challenge','certificate'])&&str(q.id)&&str(q.destinationId)&&str(q.nonce)&&['repair-challenge','repair-vote','repair-apply'].includes(q.op)
export async function repairGuardCall(url,pin,destinationPin,key,op,challenge=null,certificate=null){
 const request={id:pin.id,destinationId:destinationPin.id,nonce:randomUUID(),op,challenge,certificate},body={request,signature:sig(key,'destination-guard-repair-request',request)}
 try{
   const r=await remoteHttp(url,'destinationGuard',body)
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
export function openDestinationGuard(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
 const read=()=>db.prepare('SELECT * FROM guard_state').get()
 let destinationPin,pin,group=null,genesis=null,activeChallenge=null
 try{const s=read();destinationPin=JSON.parse(s.destination_pin);pin=JSON.parse(s.guard_pin);need(createPublicKey(key).export({type:'spki',format:'pem'})===pin.publicKey,'guard signing key mismatch')
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_membership'").get()){
     const m=db.prepare('SELECT * FROM guard_membership').get();group=JSON.parse(m.group_pin);genesis=m.genesis
     need(quorumGuardPin(group)&&group.replicas.some(p=>same(p,pin))&&hash(genesis),'invalid repair membership')
   }}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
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
     if(!state)return refused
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
     }
     db.prepare('UPDATE guard_state SET head=?,pending=NULL').run(agreed.head)
     return {status:'repaired',head:agreed.head,appended:suffix.length}
   })
   return signed(key,'destination-guard-repair-response',{requestHash:digest(body),...result})
 }
 function execute(body){
   const q=body?.request
   if(q?.op?.startsWith?.('repair-'))return repair(body)
   if(!exact(body,['request','signature'])||!requestShape(q)||q.id!==pin.id||q.destinationId!==destinationPin.id||!valid(destinationPin,body.signature,'destination-guard-request',q))return {status:'invalid'}
   const response=tx(()=>{
     const s=read(),p=s.pending?JSON.parse(s.pending):null
     let status='refused'
     if(q.op==='inspect')status='current'
     if(q.op==='reserve'&&!p&&s.head===q.prior&&!db.prepare('SELECT 1 FROM guard_journal WHERE next=? OR prior=?').get(q.next,q.next)){
       db.prepare("INSERT INTO guard_journal(prior,next,status) VALUES(?,?,'reserved')").run(q.prior,q.next)
       db.prepare('UPDATE guard_state SET pending=?').run(JSON.stringify({prior:q.prior,next:q.next}));status='reserved'
     }
     if(q.op==='finish'){
       if(p&&p.prior===q.prior&&p.next===q.next&&s.head===q.prior){
         need(db.prepare("UPDATE guard_journal SET status='finished' WHERE prior=? AND next=? AND status='reserved'").run(q.prior,q.next).changes===1,'missing pending journal')
         db.prepare('UPDATE guard_state SET head=?,pending=NULL').run(q.next);status='finished'
       }else if(!p&&s.head===q.next&&db.prepare("SELECT 1 FROM guard_journal WHERE prior=? AND next=? AND status='finished'").get(q.prior,q.next))status='finished'
     }
     const now=read()
     return {requestHash:digest(body),status,head:now.head,pending:now.pending?JSON.parse(now.pending):null}
   })
   return {...response,signature:sig(key,'destination-guard-response',response)}
 }
 const audit=()=>tx(()=>{const s=read();return {head:s.head,pending:s.pending?JSON.parse(s.pending):null,finished:db.prepare("SELECT count(*) AS n FROM guard_journal WHERE status='finished'").get().n,reserved:db.prepare("SELECT count(*) AS n FROM guard_journal WHERE status='reserved'").get().n}})
 return {execute,audit,close:()=>db.close()}
}
