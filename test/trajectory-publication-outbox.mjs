import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {runOutboxProbe} from '../eval/trajectory-outbox-probe.mjs'
import {evaluateOutboxRunner} from '../eval/trajectory-outbox-runner.mjs'
const s=await runOutboxProbe()
assert.equal(s.summary.total,18);assert.equal(s.summary.passed,18);assert.equal(s.summary.duplicateEffects,0)
assert(s.summary.hardCrashes>=10);assert.equal(s.summary.current+s.summary.correctlyAbsent,18)
const byId=id=>s.rows.find(r=>r.id===id)
for(const id of ['crash-uncommitted','crash-enqueued','crash-claimed','crash-applied','crash-acked','enqueue-trigger-abort','concurrent-duplicate','reconcile-after-budget'])assert.equal(byId(id).status,'delivered')
assert.equal(byId('crash-applied').post.apply,'idempotent')
assert.equal(byId('retry-exhausted').status,'exhausted');assert.equal(byId('retry-exhausted').historyEffects,0)
assert.equal(byId('reconcile-after-budget').post.claim,'reconcile');assert.equal(byId('reconcile-after-budget').historyEffects,1)
for(const id of ['publish-before-claim','publish-before-apply','publish-before-ack','publish-aba','same-number-new-epoch','pending-published']){assert.equal(byId(id).status,'revoked');assert.equal(byId(id).current,false)}
const root=mkdtempSync(join(tmpdir(),'outbox-gate-')),identity={kind:'scripted-outbox-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const r=await evaluateOutboxRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000})
 assert.deepEqual(r.summary,{enqueued:8,delivered:4,revoked:4,rawModelResults:0,staleCurrent:0})
 assert.equal(r.rows.find(x=>x.mode==='before-ack').receiverEffect,true)
 assert.equal(r.rows.find(x=>x.mode==='before-claim').receiverEffect,false)
 console.log('publication outbox: 18 actual subprocess fault schedules, hard crash recovery, atomic enqueue, receiver fence, bounded/idempotent dispatch; 8 actual scripted runner gate enqueues, 4 delivered/4 revoked; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
