/** V38 materialized rolling-prefix projection. Journal is authoritative.
 * Missing projection is rebuilt from the journal once; existing projections
 * are validated at open, never silently repaired. All append operations run
 * inside the caller's SQLite write transaction. */
import {digest} from './trajectory.mjs'
import {exact,hash,need} from './trajectory-remote-wire.mjs'
export const same=(a,b)=>digest(a)===digest(b)
export const zeroTip=genesis=>({count:0,head:genesis,root:digest({kind:'guard-page-genesis',genesis})})
export const tipShape=t=>exact(t,['count','head','root'])&&Number.isSafeInteger(t.count)&&t.count>=0&&hash(t.head)&&hash(t.root)
export const nextTip=(t,r)=>({count:t.count+1,head:r.next,root:digest({kind:'guard-page-step',count:t.count+1,root:t.root,prior:r.prior,next:r.next})})
export function openGuardPrefixIndex(db,genesis,read){
 const exists=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_prefix'").get())
 if(!exists)db.exec('CREATE TABLE guard_prefix(idx INTEGER PRIMARY KEY CHECK(idx>=0),head TEXT NOT NULL UNIQUE,root TEXT NOT NULL)')
 const atStmt=db.prepare('SELECT idx AS count,head,root FROM guard_prefix WHERE idx=?')
 const tipStmt=db.prepare('SELECT idx AS count,head,root FROM guard_prefix ORDER BY idx DESC LIMIT 1')
 const pageStmt=db.prepare('SELECT idx AS count,head,root FROM guard_prefix WHERE idx>? ORDER BY idx LIMIT ?')
 const addStmt=db.prepare('INSERT INTO guard_prefix(idx,head,root) VALUES(?,?,?)')
 const lastStmt=db.prepare('SELECT prior,next,status FROM guard_journal ORDER BY seq DESC LIMIT 1')
 const byNextStmt=db.prepare('SELECT prior,next,status FROM guard_journal WHERE next=?')
 const at=(n,stats=null)=>{const r=atStmt.get(n);if(r&&stats)stats.prefixRows++;return r??null}
 const tip=(stats=null)=>{const r=tipStmt.get();if(r&&stats)stats.prefixRows++;return r??null}
 const last=(stats=null)=>{const r=lastStmt.get();if(r&&stats)stats.journalRows++;return r??null}
 const put=t=>addStmt.run(t.count,t.head,t.root)
 const tailMatches=(s,pending,t=tip(),stats=null)=>{
   if(!tipShape(t)||s.head!==t.head)return false
   const row=last(stats)
   if(pending)return row?.status==='reserved'&&pending.prior===t.head&&same(pending,{prior:row.prior,next:row.next})
   return t.count===0?row===null:row?.status==='finished'&&row.next===t.head
 }
 // A one-time scan at open validates every indexed root against the journal,
 // including the old V37 anchor. SQLite uniqueness and a bound genesis
 // prohibit repeated heads; a reserved row cannot precede finished history.
 let current=zeroTip(genesis),reserved=false,validated=0
 const initial=read(),pending=initial.pending?JSON.parse(initial.pending):null
 function checkOrPut(t){
   if(exists)need(same(at(t.count),t),'guard prefix index mismatch')
   else put(t)
   validated++
 }
 checkOrPut(current)
 for(const {prior,next,status} of db.prepare('SELECT prior,next,status FROM guard_journal ORDER BY seq').iterate()){
   need(!reserved&&prior===current.head&&hash(next)&&next!==genesis&&next!==prior,'invalid guard journal chain')
   if(status==='reserved'){
     need(pending&&same(pending,{prior,next}),'invalid guard pending row');reserved=true;continue
   }
   need(status==='finished'&&Number.isSafeInteger(current.count+1),'invalid guard finished row')
   current=nextTip(current,{prior,next});checkOrPut(current)
 }
 need(Boolean(pending)===reserved&&initial.head===current.head&&same(tip(),current),'guard prefix index tail mismatch')
 const a=db.prepare('SELECT tip,ready FROM guard_repair_anchor WHERE singleton=1').get()
 if(a){const anchor=JSON.parse(a.tip);need(tipShape(anchor)&&Boolean(a.ready)===(current.count>=anchor.count)&&
   (current.count<anchor.count||same(at(anchor.count),anchor)),'guard prefix anchor mismatch')}
 function append(prior,next,stats=null){
   const t=tip(stats)
   need(tipShape(t)&&t.head===prior&&hash(next)&&next!==genesis&&next!==prior&&Number.isSafeInteger(t.count+1),'guard prefix append mismatch')
   const n=nextTip(t,{prior,next});put(n);return n
 }
 function page(prefix,limit,stats){
   let end=prefix
   const page=[]
   for(const r of pageStmt.iterate(prefix.count,limit)){
     stats.prefixRows++
     const j=byNextStmt.get(r.head)
     if(j)stats.journalRows++
     if(!j||j.status!=='finished'||j.prior!==end.head||!same(nextTip(end,{prior:j.prior,next:j.next}),r))return null
     page.push({prior:j.prior,next:j.next});end=r
   }
   return {page,end}
 }
 return {at,tip,tailMatches,append,page,startupRows:validated}
}
