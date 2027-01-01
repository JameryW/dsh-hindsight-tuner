/** V39 durable evidence for V37+ paginated repairs.
 * Each accepted page, including an empty page, stores its original signed
 * challenge and three votes. A target-signed manifest commits the exact log.
 * The manifest and journal live in the same SQLite transaction/domain;
 * this detects inconsistent storage, not a coherent rollback of the DB. */
import {digest} from './trajectory.mjs'
import {exact,need} from './trajectory-remote-wire.mjs'
import {same,tipShape,nextTip} from './trajectory-guard-prefix-index.mjs'

import {MANIFEST_KIND as kind,rootOf,recordHash,pendingShape,manifestShape,fixedPageGoal} from './trajectory-guard-repair-wire.mjs'
const checkpoint=(prefix,anchor)=>({prefix,anchor})
const tableExists=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
export function openGuardRepairCertificates(db,{index,group,pin,genesis,destinationPin,signManifest,verifyManifest,verifyPage}){
 const binding={groupHash:digest(group),genesis,targetId:pin.id,destinationId:destinationPin.id}
 const hasColumn=db.prepare('PRAGMA table_info(guard_membership)').all().some(c=>c.name==='repair_certificate_manifest')
 const hasTable=tableExists(db,'guard_repair_certificates')
 need(hasColumn===hasTable,'guard repair certificate schema mismatch')
 const anchorRow=()=>db.prepare('SELECT tip FROM guard_repair_anchor WHERE singleton=1').get()
 const currentAnchor=()=>{const r=anchorRow();return r?JSON.parse(r.tip):null}
 const readManifest=()=>JSON.parse(db.prepare('SELECT repair_certificate_manifest AS manifest FROM guard_membership WHERE singleton=1').get().manifest)
 const writeManifest=m=>db.prepare('UPDATE guard_membership SET repair_certificate_manifest=? WHERE singleton=1').run(JSON.stringify(signManifest(kind,m)))
 if(!hasColumn){
   db.exec('ALTER TABLE guard_membership ADD COLUMN repair_certificate_manifest TEXT; CREATE TABLE guard_repair_certificates(idx INTEGER PRIMARY KEY CHECK(idx>0),record TEXT NOT NULL)')
   // Older repairs have no retained signatures. Mark their anchor as legacy,
   // never fabricate a certificate or claim the migrated prefix was certified.
   const baseline=checkpoint(index.tip(),currentAnchor())
   writeManifest({...binding,baseline,count:0,root:rootOf(baseline),anchor:baseline.anchor})
 }
 const manifest=()=>{
   const proof=readManifest(),m=proof?.value
   need(manifestShape(m)&&Object.keys(binding).every(k=>m[k]===binding[k])&&verifyManifest(kind,proof),'invalid guard repair certificate manifest')
   return m
 }
 const indexed=t=>same(index.at(t.count),t)
 const anchored=(a,t)=>a===null||a.count>t.count||indexed(a)
 const m=manifest(),tip=index.tip()
 need(indexed(m.baseline.prefix)&&anchored(m.baseline.anchor,tip),'guard repair certificate baseline mismatch')
 let previous=m.baseline.prefix,anchor=m.baseline.anchor,root=rootOf(m.baseline),count=0
 for(const row of db.prepare('SELECT idx,record FROM guard_repair_certificates ORDER BY idx').iterate()){
   const r=JSON.parse(row.record),c=r?.challenge?.value
   need(row.idx===count+1&&exact(r,['challenge','votes','pending'])&&pendingShape(r.pending)&&
     c&&tipShape(c.prefix)&&c.prefix.count>=previous.count&&indexed(c.prefix)&&same(c.anchor,anchor)&&
     (!anchor||previous.count>=anchor.count||same(c.prefix,previous))&&
     (!r.pending||r.pending.prior===c.prefix.head)&&
     c.stateHash===digest({tip:c.prefix,pending:r.pending,anchor})&&
     (!fixedPageGoal(c)||c.fixedManifest===digest(signManifest(kind,{...binding,baseline:m.baseline,count,root,anchor}))), 'guard repair certificate sequence mismatch')
   const agreed=verifyPage(r.challenge,r.votes)
   need(agreed&&indexed(agreed.pageEnd)&&anchored(agreed.tip,tip)&&
     (!r.pending||agreed.page.length&&same(r.pending,agreed.page[0])), 'invalid guard repair page certificate')
   let end=c.prefix
   for(const step of agreed.page){
     end=nextTip(end,step)
     need(indexed(end),'guard repair certificate journal mismatch')
   }
   previous=agreed.pageEnd;anchor=agreed.tip;root=recordHash(root,r);count++
 }
 need(count===m.count&&root===m.root&&same(anchor,m.anchor)&&same(anchor,currentAnchor())&&
   (!anchor||previous.count>=anchor.count||same(previous,tip)),'guard repair certificate log mismatch')
 const preview=(challenge,votes,pending,agreed)=>{
   // Call only within the same transaction as page journal/index/anchor
   // updates. SQL is authoritative: an aborted tx leaves no in-memory tail.
   const m=manifest()
   need(same(m.anchor,challenge.value.anchor)&&Number.isSafeInteger(m.count+1)&&(!fixedPageGoal(challenge.value)||challenge.value.fixedManifest===digest(readManifest())),'guard repair certificate append mismatch')
   const record={challenge,votes,pending},count=m.count+1,root=recordHash(m.root,record)
   return {record,manifest:signManifest(kind,{...m,count,root,anchor:agreed.tip})}
 }
 const append=(challenge,votes,pending,agreed)=>{
   const {record,manifest:proof}=preview(challenge,votes,pending,agreed)
   db.prepare('INSERT INTO guard_repair_certificates VALUES(?,?)').run(proof.value.count,JSON.stringify(record))
   writeManifest(proof.value)
 }
 const audit=()=>{const m=manifest();return {count:m.count,root:m.root,legacyAnchor:m.baseline.anchor,baseline:m.baseline.prefix,anchor:m.anchor}}
 const proof=()=>{manifest();return readManifest()}
 const lastRecord=()=>{const row=db.prepare('SELECT record FROM guard_repair_certificates ORDER BY idx DESC LIMIT 1').get();return row?JSON.parse(row.record):null}
 return {append,preview,audit,proof,lastRecord}
}
