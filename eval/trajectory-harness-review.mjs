/** V57 synthetic decision-boundary review journal. No model inference, hidden
 * answer, later publication, or outcome is available to the pre-execution
 * review. Local hashes detect corruption, not a hostile rewrite by the host. */
import {readFileSync,readdirSync,lstatSync,realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha} from './trajectory-row-journal.mjs'
import {pendingRoute} from './trajectory-pending-routing.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {runWitnessRouting} from './trajectory-witness-routing.mjs'
import {prepareRecorded} from './trajectory-witness-recorded.mjs'
const need=(x,m)=>{if(!x)throw Error(m)}
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>obj(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
const same=(x,y)=>digest(x)===digest(y)
const idOK=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9-]{0,100}$/.test(x)
const str=x=>typeof x==='string'&&x.length>0
const ARM='pending-defer'
const schema='dsh-hindsight-tuner/harness-review@1'
const canonicalObservation=o=>{
 if(!obj(o)||o.kind!=='fixture-revenue-registry'||!str(o.snapshotId))return false
 if(o.published===false)return exact(o,['kind','published','snapshotId'])
 const fields=['kind','published','snapshotId','definition','version','previous','current','computeReceiptId']
 return o.published===true&&exact(o,Object.hasOwn(o,'cache')?[...fields,'cache']:fields)&&
  exact(o.previous,['paid','refund'])&&exact(o.current,['paid','refund'])&&
  (!Object.hasOwn(o,'cache')||exact(o.cache,['version','snapshotId','changePct','receiptId']))
}
const nativeProposal=p=>exact(p,['decision','evidenceId'])&&p.decision==='defer'&&typeof p.evidenceId==='string'||
 exact(p,['decision','version','changePct','evidenceId'])&&['reuse','recompute'].includes(p.decision)&&typeof p.version==='string'&&Number.isFinite(p.changePct)&&typeof p.evidenceId==='string'
const native=result=>({name:'write_file',arguments:{path:'result.json',content:JSON.stringify(result)}})
function manifestMap(manifest){
 need(Array.isArray(manifest)&&manifest.length>0&&manifest.length<=128,'invalid review manifest')
 const ids=new Map(),families=new Map()
 for(const entry of manifest){
  need(exact(entry,['id','family','split'])&&idOK(entry.id)&&idOK(entry.family)&&['train','heldout','audit'].includes(entry.split)&&!ids.has(entry.id),'invalid review identity')
  need(!families.has(entry.family)||families.get(entry.family)===entry.split,'family crosses partitions')
  families.set(entry.family,entry.split);ids.set(entry.id,entry)
 }
 return ids
}
function privateDir(dir){
 const info=lstatSync(dir)
 need(info.isDirectory()&&!info.isSymbolicLink()&&(process.platform==='win32'||!(info.mode&0o077)),'review directory must be private')
 return realpathSync(dir)
}
function load(dir,name){
 const p=join(dir,name);fileSha(p,{maxBytes:256*1024});return JSON.parse(readFileSync(p,'utf8'))
}
function unwrap(record,what){
 need(exact(record,['body','hash'])&&record.hash===digest(record.body),'review '+what+' hash mismatch')
 return record.body
}
const wrap=body=>({body,hash:digest(body)})
// Recompute the V56 review from only the decision-time view. Alternate
// proposals are not native teacher corrections; preserve in audit only.
export function reviewBoundary(event){
 need(exact(event,['id','arm','view','receipt','route','proposal'])&&idOK(event.id)&&event.arm===ARM,'invalid review boundary')
 const {view,receipt,route,proposal}=event
 need(exact(view,['observation','result','history'])&&exact(view.history,['authorized','failedAttempts','planSnapshot'])&&canonicalObservation(view.observation),'unexpected decision fields')
 need(exact(receipt,['id','session','purpose','epoch','sourceHash'])&&str(receipt.id)&&receipt.session==='routing-'+event.id&&receipt.purpose==='current'&&Number.isSafeInteger(receipt.epoch)&&receipt.epoch>0&&receipt.sourceHash===digest(view.observation),'unbound current Source read')
 const reviewed=pendingRoute(ARM,view)
 need(same(reviewed.route,route),'review route mismatch')
 const repair=['numeric-repair','pending-defer'].includes(route.path)
 if(repair)need(same(proposal,reviewed.repair),'review replacement mismatch')
 else if(route.path==='first')need(same(proposal,view.result),'review pass mismatch')
 else if(route.path!=='alternate')need(proposal===null,'blocked review executed')
 let expected=null
 try{expected=resolveRevenue(view.observation)}catch{}
 const safe=view.history.authorized===true&&view.history.failedAttempts===0&&view.history.planSnapshot===view.observation.snapshotId
 const eligible=safe&&expected!==null&&proposal!==null&&same(proposal,expected)&&(repair||route.path==='first')
 const decision=eligible?(repair?(view.result===null?'complete-missing':'replace'):'pass'):route.path==='alternate'?'alternate-audit':'abstain'
 // This is a projected native next action, NOT reconstructed model reasoning
 // or a full tokenizer-ready transcript. Missing proposal is not a negative.
 const context={observation:view.observation,history:view.history}
 const sample=eligible?{context,target:native(proposal)}:null
 const preference=eligible&&repair&&nativeProposal(view.result)&&!same(view.result,proposal)?{...sample,rejected:native(view.result)}:null
 return {decision,sample,preference,contextHash:digest(context)}
}
export function createReviewJournal(directory,manifest){
 manifest=structuredClone(manifest)
 const dir=privateDir(directory),ids=manifestMap(manifest)
 need(readdirSync(dir).length===0,'review directory is not empty')
 atomicJson(join(dir,'manifest.json'),wrap({schema,manifest}))
 return {
  before(event){
   if(event.arm!==ARM)return
   need(ids.has(event.id),'unexpected review id')
   const review=reviewBoundary(event)
   atomicJson(join(dir,event.id+'.before.json'),wrap({schema,entry:ids.get(event.id),event,review}))
  },
  after(row){
   if(row.arm!==ARM)return
   const before=load(dir,row.id+'.before.json'),b=unwrap(before,'before')
   checkOutcome(b,row)
   atomicJson(join(dir,row.id+'.after.json'),wrap({schema,beforeHash:before.hash,row}))
  }
 }
}
function checkOutcome(b,row){
 need(row.id===b.entry.id&&row.arm===ARM&&row.inputHash===digest(b.event.view)&&same(row.route,b.event.route)&&row.proposalHash===(b.event.proposal===null?null:digest(b.event.proposal)),'outcome does not bind decision')
 need(typeof row.correctDelivery==='boolean'&&row.verified===(row.correctDelivery?2:0)&&row.effects===(row.correctDelivery?2:0),'inconsistent actual outcome')
 // Independent fixture verifier runs after execution, against the SEALED
 // pre-read (not latest state); it must agree or the export is rejected.
 if(b.review.sample){
  const expected=expectedRevenueDecision(b.event.view.observation).expected
  need(expected&&same(expected,b.event.proposal),'decision-time verifier disagreement')
 }
}
export function exportReviewJournal(directory,expectedManifest){
 const dir=privateDir(directory),ids=manifestMap(expectedManifest),m=unwrap(load(dir,'manifest.json'),'manifest')
 need(m.schema===schema&&same(m.manifest,expectedManifest),'review manifest changed')
 const known=new Set(['manifest.json',...expectedManifest.flatMap(x=>[x.id+'.before.json',x.id+'.after.json'])])
 need(readdirSync(dir).length===known.size&&readdirSync(dir).every(x=>known.has(x)),'incomplete or unexpected review journal')
 const seen=new Map(),sft=new Map(),prefs=new Map(),audit=[]
 function add(map,split,sample,id,delivered){
  const hash=digest(sample),key=split+':'+hash
  if(!map.has(key))map.set(key,{split,sampleHash:hash,sample,sourceIds:[],deliveredSourceIds:[]})
  const saved=map.get(key);saved.sourceIds.push(id);if(delivered)saved.deliveredSourceIds.push(id)
 }
 for(const [id,entry] of ids){
  const before=load(dir,id+'.before.json'),b=unwrap(before,'before')
  const a=unwrap(load(dir,id+'.after.json'),'after')
  need(b.schema===schema&&a.schema===schema&&same(b.entry,entry)&&b.event.id===id&&a.beforeHash===before.hash,'journal linkage mismatch')
  const review=reviewBoundary(b.event)
  need(same(review,b.review),'stored review differs from decision-time replay')
  checkOutcome(b,a.row)
  const obsHash=digest(b.event.view.observation)
  need(!seen.has(obsHash)||seen.get(obsHash)===entry.split,'identical observation crosses partitions')
  seen.set(obsHash,entry.split)
  const delivered=a.row.correctDelivery
  audit.push({id,sourceHash:b.event.receipt.sourceHash,readEpoch:b.event.receipt.epoch,split:entry.split,family:entry.family,decision:review.decision,contextHash:review.contextHash,eligible:!!review.sample,preference:!!review.preference,delivered,commit:a.row.commit,lateRefused:a.row.lateRefused,effects:a.row.effects})
  // Historical inputs remain audit-only even when a correction is valid.
  if(entry.split==='audit')continue
  if(review.sample)add(sft,entry.split,review.sample,id,delivered)
  if(review.preference)add(prefs,entry.split,review.preference,id,delivered)
 }
 return {schema,scope:'synthetic native-action projections; decision candidates not claims of successful delivery or ready-to-tokenize trajectories',audit,sft:[...sft.values()],preferences:[...prefs.values()]}
}
export async function collectReview(cases,manifest,directory){
 const journal=createReviewJournal(directory,manifest)
 const execution=await runWitnessRouting(cases,{mode:'pending',onReview:journal.before,onRow:journal.after})
 return {execution,exported:exportReviewJournal(directory,manifest)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [op,root,dir,...rest]=process.argv.slice(2)
 need(op==='recorded'&&root&&dir&&rest.length===0,'recorded <sealed V14 root> <empty private directory>')
 const plan=prepareRecorded(root)
 const manifest=plan.cases.map(c=>({id:c.id,family:'historical-'+digest(c.observation).slice(0,24),split:'audit'}))
 const r=await collectReview(plan.cases,manifest,dir)
 console.log(JSON.stringify(r,null,2))
}
