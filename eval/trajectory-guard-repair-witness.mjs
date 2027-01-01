/** V40 optional, independently provisioned repair-log checkpoint witness.
 * A page ACK is not observable until its signed manifest has reached the
 * witness. One locally committed next page may reconcile; an old or
 * divergent manifest cannot advance the independent checkpoint. */
import {DatabaseSync} from 'node:sqlite'
import {createPublicKey,randomUUID} from 'node:crypto'
import {digest} from './trajectory.mjs'
import {exact,hash,str,need} from './trajectory-remote-wire.mjs'
import {admissionPin} from './trajectory-group-admission-wire.mjs'
import {same,tipShape} from './trajectory-guard-prefix-index.mjs'
import {MANIFEST_KIND,manifestShape,rootOf,recordHash,pendingShape,verifyGuardPage,signed,signedValid,quorumGuardPin,fixedPageGoal} from './trajectory-guard-repair-wire.mjs'
import {remoteHttp} from './trajectory-remote-http.mjs'

const REQUEST='guard-repair-witness-request',RESPONSE='guard-repair-witness-response'
const configShape=c=>(exact(c,['pin','group','genesis','destinationId'])||exact(c,['pin','group','genesis','destinationId','prepared'])&&c.prepared===true)&&admissionPin(c.pin)&&quorumGuardPin(c.group)&&hash(c.genesis)&&str(c.destinationId)&&!c.group.replicas.some(p=>p.id===c.pin.id||p.publicKey===c.pin.publicKey)
function manifestFor(c,targetId,proof){
 const p=c.group.replicas.find(x=>x.id===targetId),m=proof?.value
 return p&&manifestShape(m)&&m.targetId===targetId&&m.destinationId===c.destinationId&&m.genesis===c.genesis&&m.groupHash===digest(c.group)&&signedValid(p,MANIFEST_KIND,proof)?m:null
}
function recordFor(config,targetId,record){
 if(!exact(record,['challenge','votes','pending'])||!pendingShape(record.pending))return null
 const agreed=verifyGuardPage(config.group,config.genesis,config.destinationId,targetId,record.challenge,record.votes),c=record.challenge?.value
 if(!agreed||c.stateHash!==digest({tip:c.prefix,pending:record.pending,anchor:c.anchor})||record.pending&&(!agreed.page.length||!same(record.pending,agreed.page[0])))return null
 return {agreed,c}
}
function successor(config,target,priorProof,end,manifest,record){
 const prior=priorProof.value,m=manifestFor(config,target,manifest),r=recordFor(config,target,record)
 return m&&r&&m.count===prior.count+1&&same(prior.baseline,m.baseline)&&
   same(r.c.anchor,prior.anchor)&&(!fixedPageGoal(r.c)||r.c.fixedManifest===digest(priorProof))&&r.c.prefix.count>=end.count&&(r.c.prefix.count!==end.count||same(r.c.prefix,end))&&
   (prior.anchor===null||end.count>=prior.anchor.count||same(r.c.prefix,end))&&
   recordHash(prior.root,record)===m.root&&same(r.agreed.tip,m.anchor)?r:null
}
/** Explicit trusted enrollment. Existing V39 evidence before this snapshot
 * is not independently witnessed. No automatic enrollment on requests. */
export function initializeGuardRepairWitness(path,config,initial){
 need(configShape(config)&&Array.isArray(initial)&&initial.length===4,'invalid repair witness enrollment')
 const db=new DatabaseSync(path)
 try{
   db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE repair_witness_config(singleton INTEGER PRIMARY KEY CHECK(singleton=1),config TEXT NOT NULL); CREATE TABLE repair_witness_heads(target TEXT PRIMARY KEY, manifest TEXT NOT NULL, page_end TEXT NOT NULL)")
   if(config.prepared)db.exec('CREATE TABLE repair_witness_pending(target TEXT PRIMARY KEY, manifest TEXT NOT NULL, record TEXT NOT NULL)')
   db.prepare('INSERT INTO repair_witness_config VALUES(1,?)').run(JSON.stringify(config))
   for(const e of initial){
     need(exact(e,['manifest','record']),'invalid enrollment entry')
     const id=e.manifest?.value?.targetId,m=manifestFor(config,id,e.manifest)
     need(m,'invalid enrollment manifest')
     let end=m.baseline.prefix
     if(m.count>0){
       const r=recordFor(config,id,e.record)
       need(r&&same(r.agreed.tip,m.anchor),'invalid enrollment final page')
       end=r.agreed.pageEnd
     }else need(e.record===null&&m.root===rootOf(m.baseline)&&same(m.anchor,m.baseline.anchor),'invalid enrollment baseline')
     db.prepare('INSERT INTO repair_witness_heads VALUES(?,?,?)').run(id,JSON.stringify(e.manifest),JSON.stringify(end))
   }
   db.exec('COMMIT')
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}finally{db.close()}
}
export function openGuardRepairWitness(path,key){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
 let config
 try{
   config=JSON.parse(db.prepare('SELECT config FROM repair_witness_config WHERE singleton=1').get().config)
   need(configShape(config)&&createPublicKey(key).export({type:'spki',format:'pem'})===config.pin.publicKey,'invalid repair witness identity')
   const rows=db.prepare('SELECT * FROM repair_witness_heads').all()
   need(rows.length===4&&rows.every(r=>manifestFor(config,r.target,JSON.parse(r.manifest))&&tipShape(JSON.parse(r.page_end))),'invalid repair witness state')
   const hasPending=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repair_witness_pending'").get())
   need(hasPending===Boolean(config.prepared),'repair witness prepared schema mismatch')
   if(config.prepared)for(const p of db.prepare('SELECT * FROM repair_witness_pending').all()){
     const row=rows.find(r=>r.target===p.target)
     need(row&&successor(config,p.target,JSON.parse(row.manifest),JSON.parse(row.page_end),JSON.parse(p.manifest),JSON.parse(p.record)),'invalid prepared repair intent')
   }
 }catch(e){db.close();throw e}
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
 function execute(body){
   const q=body?.value,p=config.group.replicas.find(x=>x.id===q?.targetId)
   if(!p||!exact(q,['witnessId','targetId','nonce','op','manifest','record'])||q.witnessId!==config.pin.id||!str(q.nonce)||!(config.prepared?['confirm','prepare','resume','advance','retrieve']:['confirm','advance']).includes(q.op)||['confirm','retrieve'].includes(q.op)&&q.record!==null||!signedValid(p,REQUEST,body))return {status:'invalid'}
   const m=manifestFor(config,p.id,q.manifest)
   if(!m)return {status:'invalid'}
   const result=tx(()=>{
     const row=db.prepare('SELECT * FROM repair_witness_heads WHERE target=?').get(p.id),priorProof=JSON.parse(row.manifest),prior=manifestFor(config,p.id,priorProof),end=JSON.parse(row.page_end)
     need(prior&&tipShape(end),'invalid stored repair witness checkpoint')
     let status='refused',stored=priorProof
     const pending=config.prepared?db.prepare('SELECT * FROM repair_witness_pending WHERE target=?').get(p.id):null
     // V42: read-only, authenticated exact-predecessor retrieval. Never reveal
     // another target's certificate, and never synthesize a reservation.
     if(q.op==='retrieve'){
       let proof=null
       if(pending&&same(q.manifest,priorProof)){
         const candidate={manifest:JSON.parse(pending.manifest),record:JSON.parse(pending.record)}
         if(successor(config,p.id,priorProof,end,candidate.manifest,candidate.record))proof=candidate
       }
       return {requestHash:digest(body),status:proof?'retrieved':'refused',proof}
     }
     const matches=pending&&same(JSON.parse(pending.manifest),q.manifest)&&same(JSON.parse(pending.record),q.record)
     const r=successor(config,p.id,priorProof,end,q.manifest,q.record)
     if(q.op==='confirm'){
       if(!pending&&same(q.manifest,priorProof))status='current'
       else if(m.count===prior.count+1&&same(prior.baseline,m.baseline)&&(!config.prepared||pending&&same(JSON.parse(pending.manifest),q.manifest)))status='behind'
     }else if(config.prepared&&(q.op==='prepare'||q.op==='resume')){
       if(r&&matches){status='prepared';stored=q.manifest}
       else if(r&&!pending&&q.op==='prepare'){
         db.prepare('INSERT INTO repair_witness_pending VALUES(?,?,?)').run(p.id,JSON.stringify(q.manifest),JSON.stringify(q.record))
         status='prepared';stored=q.manifest
       }
     }else if(q.op==='advance'){
       if(!pending&&same(q.manifest,priorProof))status='current'
       else if(r&&(!config.prepared||matches)){
         need(db.prepare('UPDATE repair_witness_heads SET manifest=?,page_end=? WHERE target=? AND manifest=?').run(JSON.stringify(q.manifest),JSON.stringify(r.agreed.pageEnd),p.id,row.manifest).changes===1,'repair witness CAS failure')
         if(config.prepared)need(db.prepare('DELETE FROM repair_witness_pending WHERE target=?').run(p.id).changes===1,'missing prepared repair intent')
         status='current';stored=q.manifest
       }
     }
     return {requestHash:digest(body),status,count:stored.value.count,root:stored.value.root,manifestHash:digest(stored)}
   })
   return signed(key,q.op==='retrieve'?RESPONSE+'-retrieve':config.prepared?RESPONSE+'-prepared':RESPONSE,result)
 }
 const audit=()=>db.prepare('SELECT target,manifest,page_end FROM repair_witness_heads ORDER BY target').all().map(r=>{
   const m=JSON.parse(r.manifest).value,p=config.prepared?db.prepare('SELECT manifest FROM repair_witness_pending WHERE target=?').get(r.target):null
   return {target:r.target,count:m.count,root:m.root,pageEnd:JSON.parse(r.page_end),...(config.prepared?{prepared:p?JSON.parse(p.manifest).value.root:null}:{})}
 })
 return {execute,audit,close:()=>db.close()}
}
export async function repairWitnessCall(url,witnessPin,targetPin,key,op,manifest,record=null,prepared=false){
 const body=signed(key,REQUEST,{witnessId:witnessPin.id,targetId:targetPin.id,nonce:randomUUID(),op,manifest,record})
 try{
   const r=await remoteHttp(url,'repairWitness',body,{timeout:2000}),v=r?.value
   return exact(v,['requestHash','status','count','root','manifestHash'])&&v.requestHash===digest(body)&&['current','behind','refused','prepared'].includes(v.status)&&Number.isSafeInteger(v.count)&&v.count>=0&&hash(v.root)&&hash(v.manifestHash)&&signedValid(witnessPin,prepared?RESPONSE+'-prepared':RESPONSE,r)?v:null
 }catch{return null}
}
/** Confirm before any vote. Reconcile at most one locally durable page;
 * never submit a fabricated baseline or skip a checkpoint. */
export async function syncGuardRepairWitness(config,pin,key,certificates){
 const manifest=certificates.proof(),current=r=>r?.status==='current'&&r.count===manifest.value.count&&r.root===manifest.value.root&&r.manifestHash===digest(manifest)
 const confirm=await repairWitnessCall(config.url,config.pin,pin,key,'confirm',manifest,null,Boolean(config.prepared))
 if(current(confirm))return true
 if(confirm?.status!=='behind'||confirm.count+1!==manifest.value.count)return false
 const record=certificates.lastRecord()
 if(!record)return false
 return current(await repairWitnessCall(config.url,config.pin,pin,key,'advance',manifest,record,Boolean(config.prepared)))
}

/** Pre-admission is a durable, exact successor reservation. Resume never
 * creates a new reservation; it can re-authorize only the identical page. */
export async function prepareGuardRepairWitness(config,pin,key,proof,live){
 const {manifest,record}=proof
 const r=await repairWitnessCall(config.url,config.pin,pin,key,live?'prepare':'resume',manifest,record,true)
 return r?.status==='prepared'&&r.count===manifest.value.count&&r.root===manifest.value.root&&r.manifestHash===digest(manifest)
}

/** Recovery of a caller-lost certificate does not authorize mutation.
 * Only the matching target, proving its exact prior manifest, receives
 * a fresh signed, bounded response. The caller must still verify the
 * original page and independently resume the exact stored intent. */
export async function retrieveGuardRepairIntent(config,pin,key,manifest){
 if(!config.prepared)return null
 const body=signed(key,REQUEST,{witnessId:config.pin.id,targetId:pin.id,nonce:randomUUID(),op:'retrieve',manifest,record:null})
 try{
   const r=await remoteHttp(config.url,'repairWitness',body,{timeout:2000,maxResponseBytes:32768}),v=r?.value
   if(!exact(v,['requestHash','status','proof'])||v.requestHash!==digest(body)||v.status!=='retrieved'||!signedValid(config.pin,RESPONSE+'-retrieve',r)||!exact(v.proof,['manifest','record'])||!exact(v.proof.record,['challenge','votes','pending']))return null
   return v.proof
 }catch{return null}
}
