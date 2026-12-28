import assert from 'node:assert/strict'
import {runRemoteProbe,freezeRemotePlan} from '../eval/trajectory-remote-probe.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
const r=await runRemoteProbe()
assert.deepEqual(r.summary,{passed:22,total:22,hardCrashes:5,duplicateEffects:0,staleObservations:0,controlStaleObservations:{'idempotency-only':2,'async-watermark':1,coordinated:0}})
const row=id=>r.rows.find(x=>x.id===id)
assert.equal(row('partition-no-progress').pending,2)
assert.equal(row('partition-no-progress').epoch,1)
assert.equal(row('aba').epoch,3)
assert.equal(row('receiver-restart').hardCrashes,2)
assert.equal(row('timeout-after-fence').historyEffects,2)
assert.equal(row('timeout-after-delivery').historyEffects,1)
assert.equal(row('stale-read-and-enqueue-abort').historyEffects,1)
console.log('remote publication: 22 actual HTTP/subprocess schedules, 5 hard process deaths, 3 matched control arms; stale observations 2/1/0; coordinated faults zero stale or duplicate effects; no model')
import {mkdtempSync,rmSync,mkdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {evaluateRemoteRunner} from '../eval/trajectory-remote-runner.mjs'
const root=mkdtempSync(join(tmpdir(),'remote-gate-')),identity={kind:'scripted-remote-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateRemoteRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000})
 assert.deepEqual(s.summary,{enqueued:8,delivered:4,revoked:4,rawModelResults:0,staleCurrent:0})
 assert.equal(s.rows.find(x=>x.mode==='before-ack').receiverEffect,true)
 assert.equal(s.rows.find(x=>x.mode==='before-claim').receiverEffect,false)
 if(process.argv[2]){
   assert.equal(process.argv[2],'--audit');assert(process.argv[3]&&process.argv.length===4)
   const dest=process.argv[3];mkdirSync(dest,{mode:0o700})
   atomicJson(join(dest,'fault-plan.json'),freezeRemotePlan())
   atomicJson(join(dest,'fault-result.json'),r)
   atomicJson(join(dest,'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(dest,'runner-summary.json'),s)
 }
 console.log('remote runner: 8 actual scripted runner gate enqueues, 4 delivered/4 revoked through HTTP and independent databases; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
