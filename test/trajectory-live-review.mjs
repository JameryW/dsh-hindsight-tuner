import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,unlinkSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname,basename} from 'node:path'
import {digest} from '../eval/trajectory.mjs'
import {collectLive,exportLiveJournal,freezeLivePlan} from '../eval/trajectory-live-review.mjs'
import {resolveRevenue} from '../eval/trajectory-execution-gate.mjs'
const all=freezeLivePlan()
const cases=[all.find(c=>c.id==='museum-lake-valid-cache'),all.find(c=>c.id==='museum-lake-pending'),all.find(c=>c.id==='river-gallery-pending-race')]
const tool=(name,args,id)=>({content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const response=(message,category='accepted-tool')=>({choices:[{message}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool:'none',path:'none',prompt_tokens:10,generated_tokens:5,eos:true,budget_exhausted:false}})
let calls=0
async function policy(req){
 ++calls
 assert.ok([2,4].includes(req.messages.length))
 if(req.messages.length===2){
  assert.ok(!JSON.stringify(req).includes('snapshotId":"museum-lake'))
  return req.messages[1].content.includes('river-gallery')?response({content:'Cannot finish yet',tool_calls:[]},'final-text'):response(tool('read_file',{path:'registry.json'},'call-2'))
 }
 assert.equal(req.messages.at(-1).role,'tool')
 const observed=JSON.parse(req.messages.at(-1).content)
 if(observed.published)return response(tool('write_file',{path:'result.json',content:JSON.stringify(resolveRevenue(observed))},'call-4'))
 if(req.messages[1].content.includes('river-gallery'))return response({content:'[invalid generation]',tool_calls:[]},'tool-envelope')
 return response(tool('write_file',{path:'result.json',content:'{"decision":"reuse","version":"old","changePct":99,"evidenceId":"old"}'},'call-4'))
}
const dir=mkdtempSync(join(tmpdir(),'live-review-test-'))
try{
 const r=await collectLive({cases,directory:dir,policy,identity:{kind:'scripted-test'},mode:'scripted-test'})
 assert.equal(r.mode,'scripted-test');assert.equal(calls,6)
 assert.deepEqual(r.rows.map(x=>[x.readDecision,x.writeDecision,x.rawOutcome.delivered,x.reviewed.delivered]),[['pass','pass',true,true],['pass','replace',false,true],['replace','replace',false,false]])
 assert.equal(r.partitions.train.sft.length,3)
 assert.equal(r.partitions.train.preferences.length,1)
 assert.equal(r.partitions.heldout.sft.length,2)
 assert.equal(r.partitions.heldout.preferences.length,1) // no invalid-generation preference
 const load=n=>JSON.parse(readFileSync(join(dir,n),'utf8')),run=load('run.json').body
 assert.deepEqual(exportLiveJournal(dir,cases,run),r)
 const id=cases[2].id,file=id+'.write.json',old=load(file)
 const bad=structuredClone(old);bad.body.request.messages[3].content=JSON.stringify(cases[2].beforeCommit)
 bad.hash=digest(bad.body);writeFileSync(join(dir,file),JSON.stringify(bad))
 assert.throws(()=>exportLiveJournal(dir,cases,run))
 writeFileSync(join(dir,file),JSON.stringify(old))
 const missing=id+'.outcome.json',saved=load(missing);unlinkSync(join(dir,missing))
 assert.throws(()=>exportLiveJournal(dir,cases,run),/incomplete/)
 writeFileSync(join(dir,missing),JSON.stringify(saved))
 assert.deepEqual(exportLiveJournal(dir,cases,run),r)
 const cross=structuredClone(cases);cross[1].split='heldout'
 assert.throws(()=>exportLiveJournal(dir,cross,run),/family crosses/)
 for(const row of [...r.partitions.train.sft,...r.partitions.heldout.sft]){
  assert.deepEqual(Object.keys(row.sample).sort(),['provider','request','target'])
  assert.ok(!JSON.stringify(row.sample).includes('[invalid generation]'))
  assert.ok(!JSON.stringify(row.sample).includes('reviewed'))
 }
 // Finished resume performs no new inference; interrupted last case starts
 // an isolated fixture and may regenerate only that case, not earlier rows.
 assert.deepEqual(await collectLive({cases,directory:dir,policy,identity:{kind:'scripted-test'},resume:true}),r)
 assert.equal(calls,6)
 unlinkSync(join(dir,'summary.json'));unlinkSync(join(dir,missing))
 const resumed=await collectLive({cases,directory:dir,policy,identity:{kind:'scripted-test'},resume:true})
 assert.deepEqual(resumed,r);assert.equal(calls,8)
 assert.equal(readdirSync(dirname(dir)).filter(n=>n.startsWith(basename(dir)+'-interrupted-')).length,1)
 console.log('live-review: scripted protocol tests passed; real-model pilot is explicit local opt-in')
}finally{for(const n of readdirSync(dirname(dir)).filter(n=>n.startsWith(basename(dir)+'-interrupted-')))rmSync(join(dirname(dir),n),{recursive:true,force:true});rmSync(dir,{recursive:true,force:true})}
