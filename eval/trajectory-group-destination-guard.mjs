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
export function initializeDestinationGuard(path,{namespace,member,destinationPin,guardPin,guardGroup=null}){
 need(str(namespace)&&identity(member)&&admissionPin(destinationPin)&&admissionPin(guardPin),'invalid guard identity')
 need(guardGroup===null||quorumGuardPin(guardGroup)&&guardGroup.replicas.some(p=>digest(p)===digest(guardPin)),'guard not a member of fixed group')
 const db=new DatabaseSync(path)
 try{
   db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE guard_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),destination_pin TEXT NOT NULL,guard_pin TEXT NOT NULL,head TEXT NOT NULL,pending TEXT); CREATE TABLE guard_journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,prior TEXT NOT NULL UNIQUE,next TEXT NOT NULL UNIQUE,status TEXT NOT NULL CHECK(status IN (\'reserved\',\'finished\')))')
   db.prepare('INSERT INTO guard_state VALUES(1,?,?,?,NULL)').run(JSON.stringify(destinationPin),JSON.stringify(guardPin),destinationGenesis(namespace,member,destinationPin,guardGroup??guardPin))
 }finally{db.close()}
}
export function openDestinationGuard(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
 const read=()=>db.prepare('SELECT * FROM guard_state').get()
 let destinationPin,pin
 try{const s=read();destinationPin=JSON.parse(s.destination_pin);pin=JSON.parse(s.guard_pin);need(createPublicKey(key).export({type:'spki',format:'pem'})===pin.publicKey,'guard signing key mismatch')}catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 function execute(body){
   const q=body?.request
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
