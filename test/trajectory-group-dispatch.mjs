import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {runGroupDispatchProbe,freezeGroupDispatchPlan} from '../eval/trajectory-group-dispatch-probe.mjs'
const r=await runGroupDispatchProbe()
assert.deepEqual(r.summary,{passed:29,total:29,hardCrashes:7,staleObservations:0,duplicateEffects:0,budgetViolations:0})
const row=id=>r.rows.find(x=>x.id===id)
assert.equal(row('persistent-partition').aggregate,'partial')
assert.equal(row('seal-first').aggregate,'mixed-terminal')
assert.equal(row('all-exhausted').aggregate,'exhausted')
assert.equal(row('generation-aba').epoch,3)
if(process.argv[2]){
 assert.equal(process.argv[2],'--audit');assert(process.argv[3]&&process.argv.length===4)
 mkdirSync(process.argv[3],{mode:0o700})
 atomicJson(join(process.argv[3],'fault-plan.json'),freezeGroupDispatchPlan());atomicJson(join(process.argv[3],'fault-result.json'),r)
}
console.log('group dispatch: 29 actual independent-process/HTTP schedules, 7 hard process deaths, per-destination bounded claims, persisted lease/backoff, receipt or atomic exhaustion seal, partition isolation; zero stale current, duplicate effects or budget violations; no model')
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {createServer} from 'node:http'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const root=mkdtempSync(join(tmpdir(),'managed-group-gate-')),identity={kind:'scripted-managed-group-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000})
 assert.deepEqual(s.summary,{enqueued:8,destinations:24,fullyDelivered:3,mixedTerminal:1,revokedEpisodes:4,delivered:11,exhausted:1,revoked:12,partialEpisodes:4,recoveries:2,rawModelResults:0,staleCurrent:0})
 assert.equal(s.rows.find(r=>r.mode==='before-ack').historical,1)
 assert.equal(s.rows.find(r=>r.mode==='before-claim').historical,0)
 if(process.argv[2]){
   atomicJson(join(process.argv[3],'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(process.argv[3],'runner-summary.json'),s)
 }
 console.log('managed group runner: 8 actual scripted gate enqueues, 24 destinations; 11 delivered, 1 receiver-sealed exhausted, 12 revoked; 4 partial episodes, 2 recovered network faults; sealed rows unchanged, zero stale current; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
