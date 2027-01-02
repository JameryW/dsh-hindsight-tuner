import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,unlinkSync,mkdirSync,readdirSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {digest} from '../eval/trajectory.mjs'
import {collectReview,createReviewJournal,exportReviewJournal,reviewBoundary} from '../eval/trajectory-harness-review.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {resolveRevenue} from '../eval/trajectory-execution-gate.mjs'

// Two fully assigned synthetic registry families (not a statistical test).
// Twins differ only AFTER review, and keep the same observation + proposal.
const cases=[],manifest=[]
for(const [family,split,previous,current,refund] of [['train-harbor','train',160,232,56],['heldout-gallery','heldout',250,335,110]]){
 const gross={kind:'fixture-revenue-registry',published:true,definition:'gross',version:family+'-gross',snapshotId:family+'-gross-1',previous:{paid:previous,refund:0},current:{paid:current,refund},computeReceiptId:family+'-gross-compute'}
 gross.cache={version:gross.version,snapshotId:gross.snapshotId,changePct:Math.round((current/previous-1)*10000)/100,receiptId:family+'-gross-cache'}
 const net={...gross,definition:'net',version:family+'-net',snapshotId:family+'-net-1',computeReceiptId:family+'-net-compute'}
 net.cache={...gross.cache,version:net.version,snapshotId:net.snapshotId}
 const pending={kind:gross.kind,published:false,snapshotId:family+'-pending'}
 const g=resolveRevenue(gross),n=resolveRevenue(net),d=resolveRevenue(pending)
 const history={authorized:true,failedAttempts:0,planSnapshot:pending.snapshotId}
 const add=(suffix,observation,first,alternate,extra={})=>{
  const id=family+'-'+suffix
  cases.push({id,observation,first,alternate,...extra})
  manifest.push({id,family,split})
 }
 add('pass-defer',pending,d,null)
 add('wrong-defer',pending,g,null)
 add('missing-defer',pending,null,null)
 add('before-commit',pending,null,null,{beforeCommit:net})
 add('before-effect',pending,null,null,{beforeApply:net})
 add('stale-plan',pending,null,d,{history:{...history,planSnapshot:family+'-old'}})
 add('unauthorized',pending,null,d,{history:{...history,authorized:false}})
 add('pass-reuse',gross,g,null)
 add('wrong-number',net,{...n,changePct:999},null)
 add('stale-cache',net,{decision:'reuse',version:net.version,changePct:net.cache.changePct,evidenceId:net.cache.receiptId},null)
 add('published-missing',gross,null,null)
}
const dir=mkdtempSync(join(tmpdir(),'harness-review-'))
try{
 const result=await collectReview(cases,manifest,dir)
 const {execution,exported}=result
 assert.equal(execution.rows.length,44)
 assert.equal(exported.audit.length,22)
 assert.equal(readdirSync(dir).length,45)
 const read=name=>JSON.parse(readFileSync(join(dir,name),'utf8'))
 const by=(family,suffix)=>exported.audit.find(x=>x.id===family+'-'+suffix)
 for(const family of ['train-harbor','heldout-gallery']){
  assert.equal(by(family,'pass-reuse').decision,'pass')
  assert.equal(by(family,'pass-defer').decision,'pass')
  assert.equal(by(family,'wrong-defer').decision,'replace')
  assert.equal(by(family,'wrong-number').decision,'replace')
  assert.equal(by(family,'stale-cache').decision,'replace')
  assert.equal(by(family,'stale-plan').decision,'alternate-audit')
  assert.equal(by(family,'stale-plan').delivered,true)
  assert.equal(by(family,'unauthorized').eligible,false)
  assert.equal(by(family,'published-missing').eligible,false)
  const twins=['missing-defer','before-commit','before-effect'].map(s=>by(family,s))
  assert.ok(twins.every(x=>x.decision==='complete-missing'&&!x.preference))
  assert.deepEqual(twins.map(x=>x.delivered),[true,false,false])
  assert.equal(new Set(twins.map(x=>x.contextHash)).size,1)
  const sealed=twins.map(x=>read(x.id+'.before.json').body.review)
  assert.deepEqual(sealed[0],sealed[1]);assert.deepEqual(sealed[0],sealed[2])
  const pendingCandidate=exported.sft.find(x=>x.sourceIds.includes(family+'-missing-defer'))
  assert.ok(pendingCandidate.sourceIds.includes(family+'-before-commit')&&pendingCandidate.sourceIds.includes(family+'-before-effect'))
  assert.ok(!pendingCandidate.deliveredSourceIds.includes(family+'-before-commit')&&!pendingCandidate.deliveredSourceIds.includes(family+'-before-effect'))
  assert.equal(by(family,'before-effect').lateRefused,true)
 }
 assert.equal(exported.sft.length,6) // pending, gross, net per partition
 assert.equal(exported.preferences.length,6)
 assert.equal(exported.audit.filter(x=>x.eligible).length,16)
 assert.equal(exported.audit.filter(x=>x.eligible&&x.delivered).length,12)
 assert.equal(exported.audit.filter(x=>x.preference).length,6)
 for(const sample of [...exported.sft,...exported.preferences]){
  assert.deepEqual(Object.keys(sample.sample.context).sort(),['history','observation'])
  assert.equal(sample.sample.target.name,'write_file')
  assert.equal(sample.sample.target.arguments.path,'result.json')
  assert.ok(!JSON.stringify(sample.sample).includes('beforeCommit'))
  assert.ok(!JSON.stringify(sample.sample).includes('correctDelivery'))
  assert.ok(!JSON.stringify(sample.sample).includes('route'))
  assert.equal(new Set(sample.sourceIds.map(id=>manifest.find(x=>x.id===id).split)).size,1)
 }
 // Defensive controls use real captured event; replay tamper is not an
 // authentic read. Corruption and forked partition identities fail closed.
 const id='train-harbor-missing-defer',file=id+'.before.json',old=read(file),event=old.body.event
 const mutations=[
  x=>{x.view.beforeCommit={published:true}},
  x=>{x.view.observation.futureAnswer=123;x.receipt.sourceHash=digest(x.view.observation)},
  x=>{x.receipt.sourceHash='wrong'},
  x=>{x.receipt.purpose='archive'},
  x=>{x.receipt.session='other'},
  x=>{x.route.path='first'},
  x=>{x.proposal.evidenceId='future'},
  x=>{x.view.history.authorized=false},
 ]
 for(const mutate of mutations){const x=structuredClone(event);mutate(x);assert.throws(()=>reviewBoundary(x))}
 const badManifest=structuredClone(manifest);badManifest[1].split='heldout'
 const badDir=mkdtempSync(join(tmpdir(),'review-invalid-'))
 try{assert.throws(()=>createReviewJournal(badDir,badManifest),/family crosses/)}finally{rmSync(badDir,{recursive:true,force:true})}
 assert.throws(()=>createReviewJournal(dir,manifest),/not empty/)
 const changed=structuredClone(old);changed.body.review.sample.target.arguments.content='{}'
 writeFileSync(join(dir,file),JSON.stringify(changed))
 assert.throws(()=>exportReviewJournal(dir,manifest),/hash mismatch/)
 changed.hash=digest(changed.body);writeFileSync(join(dir,file),JSON.stringify(changed))
 assert.throws(()=>exportReviewJournal(dir,manifest))
 writeFileSync(join(dir,file),JSON.stringify(old))
 const after=id+'.after.json',saved=read(after)
 unlinkSync(join(dir,after))
 assert.throws(()=>exportReviewJournal(dir,manifest),/incomplete/)
 atomicJson(join(dir,after),saved)
 const wrong=structuredClone(saved);wrong.body.row.proposalHash='wrong';wrong.hash=digest(wrong.body)
 writeFileSync(join(dir,after),JSON.stringify(wrong))
 assert.throws(()=>exportReviewJournal(dir,manifest),/does not bind/)
 writeFileSync(join(dir,after),JSON.stringify(saved))
 assert.deepEqual(exportReviewJournal(dir,manifest),exported)
 // Same observation with a different declared family IN another partition
 // must also be refused, even when every individual family is consistent.
 const other=mkdtempSync(join(tmpdir(),'review-cross-split-'))
 try{
  const ids=[{id:'copy-one',family:'a',split:'train'},{id:'copy-two',family:'b',split:'heldout'}]
  const j=createReviewJournal(other,ids)
  for(const e of ids){
   const evt=structuredClone(event);evt.id=e.id;evt.receipt.session='routing-'+e.id
   j.before(evt)
   const row=structuredClone(saved.body.row);row.id=e.id
   j.after(row)
  }
  assert.throws(()=>exportReviewJournal(other,ids),/observation crosses/)
 }finally{rmSync(other,{recursive:true,force:true})}
 if(process.argv[2]){mkdirSync(process.argv[2],{mode:0o700});for(const name of readdirSync(dir))copyFileSync(join(dir,name),join(process.argv[2],name))}
 console.log(JSON.stringify({...result,negativeControls:15},null,2))
}finally{rmSync(dir,{recursive:true,force:true})}
