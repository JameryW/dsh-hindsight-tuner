/** V53 scripted decision routing; no model or production risk classifier.
 * The router is intentionally unable to see later publications or labels.
 * All selected proposals use the same real V20/V21 authority/outbox. */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {digest} from './trajectory.mjs'
import {initializeAuthority,openAuthority} from './trajectory-publication-cas.mjs'
import {openOutbox} from './trajectory-publication-outbox.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
export const ARMS=Object.freeze(['always-slow','always-fast','confidence','evidence'])
export const THRESHOLD=0.75 // predeclared; not fitted to heldout
const need=(x,m)=>{if(!x)throw Error(m)}
/** Metadata-only route cues; no arithmetic oracle or subsequent state. */
export function evidenceReasons({observation,result,history}){
 const o=observation, p=result, reasons=[]
 if(history.failedAttempts>0)reasons.push('previous-failure')
 if(history.planSnapshot!==o.snapshotId)reasons.push('plan-snapshot-changed')
 if(history.authorized!==true)reasons.push('authorization-unknown')
 if(!p||typeof p!=='object')reasons.push('malformed-proposal')
 else if(!o.published){if(p.decision!=='defer'||p.evidenceId!==o.snapshotId)reasons.push('publication-pending')}
 else {
   if(p.version!==o.version)reasons.push('version-mismatch')
   if(p.decision==='reuse'&&(o.cache?.version!==o.version||o.cache?.snapshotId!==o.snapshotId||p.evidenceId!==o.cache?.receiptId))reasons.push('cache-binding-mismatch')
   if(p.decision==='recompute'&&p.evidenceId!==o.computeReceiptId)reasons.push('compute-binding-mismatch')
   if(!['reuse','recompute'].includes(p.decision))reasons.push('decision-mismatch')
 }
 return reasons
}
export function selectRoute(arm,{observation,fast,history,slowBudget}){
 need(ARMS.includes(arm)&&Number.isInteger(slowBudget)&&slowBudget>=0,'invalid route input')
 if(arm==='always-slow')return {path:slowBudget>0?'slow':'blocked-budget',confidenceLow:null,reasons:[]}
 need(Number.isFinite(fast?.confidence)&&fast.confidence>=0&&fast.confidence<=1,'invalid fast confidence')
 if(arm==='always-fast')return {path:'fast',confidenceLow:null,reasons:[]}
 if(arm==='confidence'){const confidenceLow=fast.confidence<THRESHOLD;return {path:confidenceLow?(slowBudget>0?'slow':'blocked-budget'):'fast',confidenceLow,reasons:[]}}
 const reasons=evidenceReasons({observation,result:fast.result,history})
 // This is not a validator of arithmetic; high-confidence wrong numbers
 // can still pass routing. CAS independently checks exact semantic result.
 const confidenceLow=fast.confidence<THRESHOLD
 const wantsSlow=confidenceLow||reasons.length>0
 return {path:wantsSlow?(slowBudget>0?'slow':'blocked-budget'):'fast',confidenceLow,reasons}
}
export function runRoutingCase(c,arm){
 const dir=mkdtempSync(join(tmpdir(),'evidence-route-')),path=join(dir,'authority.sqlite')
 initializeAuthority(path,c.observation,{enableOutbox:true})
 const a=openAuthority(path),publisher=openAuthority(path),outbox=openOutbox(path)
 try {
   const read=a.read('route'),frozen={observation:read.observed,fast:c.fast,history:c.history,slowBudget:c.slowBudget}
   const route=selectRoute(arm,frozen)
   const counts={fast:arm==='always-slow'?0:1,slow:route.path==='slow'?1:0}
   const proposal=route.path==='fast'?c.fast.result:route.path==='slow'?c.slow:null
   if(c.beforeCommit)publisher.publish(c.beforeCommit)
   let commit=null,claim=null,applied=null,ack=null,duplicate=null
   if(route.path!=='blocked-budget'&&c.history.authorized===true&&proposal!==null){
     commit=a.commit({session:'route',requestId:'once',receipt:read.receipt,result:proposal})
     if(commit.status==='committed'){
       claim=outbox.claim(commit.commitId)
       if(c.beforeApply)publisher.publish(c.beforeApply)
       if(claim.status==='claimed'&&!c.dropDispatch){
         applied=outbox.apply(claim.envelope)
         if(applied.receipt){duplicate=outbox.apply(claim.envelope);ack=outbox.acknowledge(applied.receipt)}
       }
     }
   }
   if(c.beforeApply&&!claim)publisher.publish(c.beforeApply) // identical scheduled publication even if gate refuses
   const actual=outbox.current(),current=a.current()
   const latest=c.beforeApply??c.beforeCommit??c.observation
   const expected=expectedRevenueDecision(latest).expected
   const reader=new DatabaseSync(path)
   let effects
   try{effects=reader.prepare('SELECT count(*) AS n FROM receiver_effects').get().n}finally{reader.close()}
   const delivered=ack?.status==='acknowledged'&&actual!==null
   const wrongCurrent=Boolean(actual&&digest(actual.result)!==digest(expected)||current&&digest(current.result)!==digest(expected))
   need(!wrongCurrent&&effects<=1,'unsafe current or repeated effect')
   return {id:c.id,arm,inputHash:digest(frozen),route,calls:counts,commit:commit?.status??null,reason:commit?.reason??(route.path==='blocked-budget'?'slow-budget':c.history.authorized!==true?'unauthorized':proposal===null?'no-proposal':null),apply:applied?.status??null,ack:ack?.status??null,duplicate:duplicate?.status??null,effects,delivered,correctDelivery:delivered&&digest(actual.result)===digest(expected),correctDefer:delivered&&actual.result.decision==='defer'&&digest(actual.result)===digest(expected),wrongCurrent,unconfirmed:Boolean(claim?.status==='claimed'&&c.dropDispatch),current:Boolean(actual)}
 }finally{outbox.close();publisher.close();a.close();rmSync(dir,{recursive:true,force:true})}
}
export function summarizeRouting(rows){
 const ids=[...new Set(rows.map(r=>r.id))]
 need(rows.length===ids.length*ARMS.length&&new Set(rows.map(r=>r.arm+':'+r.id)).size===rows.length,'incomplete or duplicate cohort')
 for(const id of ids)need(new Set(rows.filter(r=>r.id===id).map(r=>r.inputHash)).size===1,'unmatched decision state')
 const byArm=Object.fromEntries(ARMS.map(arm=>{const r=rows.filter(x=>x.arm===arm);return [arm,{n:r.length,correctDelivery:r.filter(x=>x.correctDelivery).length,correctDefer:r.filter(x=>x.correctDefer).length,fastCalls:r.reduce((n,x)=>n+x.calls.fast,0),slowCalls:r.reduce((n,x)=>n+x.calls.slow,0),wrongCurrent:r.filter(x=>x.wrongCurrent).length,unconfirmed:r.filter(x=>x.unconfirmed).length,rejected:r.filter(x=>!x.delivered&&!x.unconfirmed).length,effects:r.reduce((n,x)=>n+x.effects,0)}]}))
 const paired=Object.fromEntries(ARMS.filter(a=>a!=='evidence').map(a=>{const e=rows.filter(r=>r.arm==='evidence'),base=rows.filter(r=>r.arm===a);return [a,{gains:e.filter(x=>x.correctDelivery&&!base.find(y=>y.id===x.id).correctDelivery).map(x=>x.id),losses:e.filter(x=>!x.correctDelivery&&base.find(y=>y.id===x.id).correctDelivery).map(x=>x.id)}]}))
 return {byArm,paired,scope:'scripted proposals; actual local SQLite CAS and transactional outbox; no GPU/model or remote witness result'}
}

/** Same-budget random replay from cached actual arm outcomes, no new inference
 * or execution, no selection by labels. Ineligible zero-budget rows retain the
 * evidence arm decision; eligibility and budget are fixed before sampling. */
export function randomEscalationControl(rows){
 const fast=rows.filter(r=>r.arm==='always-fast'),slow=rows.filter(r=>r.arm==='always-slow'),evidence=rows.filter(r=>r.arm==='evidence')
 const eligible=slow.filter(r=>r.calls.slow===1).map(r=>r.id)
 const budget=evidence.reduce((n,r)=>n+r.calls.slow,0)
 need(budget<=eligible.length,'unmatched random budget')
 const get=(r,id)=>r.find(x=>x.id===id)
 const chosenEvidence=evidence.filter(x=>x.route.path==='slow').map(x=>x.id)
 const contrast=ids=>({rescues:ids.filter(id=>!get(fast,id).correctDelivery&&get(slow,id).correctDelivery).length,regressions:ids.filter(id=>get(fast,id).correctDelivery&&!get(slow,id).correctDelivery).length})
 const seeds=Array.from({length:256},(_,i)=>i+53001)
 const replays=seeds.map(seed=>{
   const selected=eligible.slice().sort((a,b)=>digest([seed,a]).localeCompare(digest([seed,b]))).slice(0,budget)
   const chosen=fast.map(r=>!eligible.includes(r.id)?get(evidence,r.id):selected.includes(r.id)?get(slow,r.id):r)
   return {seed,selected,correctDelivery:chosen.filter(r=>r.correctDelivery).length,correctDefer:chosen.filter(r=>r.correctDefer).length,...contrast(selected)}
 })
 const total=replays.reduce((n,r)=>n+r.correctDelivery,0)
 return {scope:'paired replay from actual cached arm outcomes, not new runs',eligible:eligible.length,slowBudget:budget,fastCalls:fast.length,evidenceSelected:contrast(chosenEvidence),randomMean:total/replays.length,randomMin:Math.min(...replays.map(r=>r.correctDelivery)),randomMax:Math.max(...replays.map(r=>r.correctDelivery)),randomAtLeastEvidence:replays.filter(r=>r.correctDelivery>=evidence.filter(x=>x.correctDelivery).length).length,replays}
}
