import assert from 'node:assert/strict'
import {runDispatchProbe,freezeDispatchPlan} from '../eval/trajectory-remote-dispatch-probe.mjs'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {mkdtempSync,rmSync,mkdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {evaluateRemoteRunner} from '../eval/trajectory-remote-runner.mjs'
const r=await runDispatchProbe()
assert.equal(r.summary.passed,32);assert.equal(r.summary.total,32);assert.equal(r.summary.duplicateEffects,0);assert.equal(r.summary.staleCurrent,0);assert.equal(r.summary.budgetViolations,0);assert.equal(r.summary.unresolved,1);assert(r.summary.hardCrashes>=6)
const row=id=>r.rows.find(x=>x.id===id)
assert.equal(row('exhausted-seal-late-packet').status,'exhausted')
assert.equal(row('last-ack-lost').status,'delivered');assert.equal(row('last-ack-lost').deliveries,3);assert.equal(row('last-ack-lost').reconciles,1)
assert.equal(row('seal-ack-lost').reconciles,2);assert.equal(row('seal-ack-lost').seals,1)
assert.equal(row('partition-before-reconcile').events[0].status,'pending')
assert.equal(row('late-packet-before-seal').status,'delivered');assert.equal(row('late-packet-before-seal').seals,0)
assert.equal(row('receiver-restart-seal').historyEffects,0)
assert.equal(row('competing-dispatchers').deliveries,2);assert.equal(row('competing-reconcilers').reconciles,2)
assert.equal(row('crash-after-seal-receipt').hardCrashes,2);assert.equal(row('claim-rollback').deliveries,1);assert.equal(row('queue-enqueue-rollback').deliveries,1)
assert.equal(row('partition-remains-unknown').status,'pending');assert.equal(row('lookup-absence-race').events[1].effects,1);assert.equal(row('concurrent-claims').deliveries,1)
console.log('remote dispatch: 32 actual competing-process/HTTP schedules, bounded delivery claims, persisted leases/backoff, receipt reconciliation, atomic exhaustion seal; zero stale current, duplicate effects or budget violations; no model')
const root=mkdtempSync(join(tmpdir(),'managed-gate-')),identity={kind:'scripted-managed-remote-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateRemoteRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managed:true})
 assert.deepEqual(s.summary,{enqueued:8,delivered:4,revoked:4,rawModelResults:0,staleCurrent:0})
 assert.equal(s.rows[0].dispatch.operation,'lookup');assert.equal(s.rows[0].dispatch.deliveries,2)
 assert.equal(s.rows[1].dispatch.operation,'dispatch');assert.equal(s.rows[1].dispatch.deliveries,2)
 assert.equal(s.rows.find(x=>x.mode==='before-ack').receiverEffect,true)
 assert.equal(s.rows.find(x=>x.mode==='before-claim').receiverEffect,false)
 if(process.argv[2]){
   assert.equal(process.argv[2],'--audit');assert(process.argv[3]&&process.argv.length===4)
   const dest=process.argv[3];mkdirSync(dest,{mode:0o700})
   atomicJson(join(dest,'fault-plan.json'),freezeDispatchPlan());atomicJson(join(dest,'fault-result.json'),r)
   atomicJson(join(dest,'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(dest,'runner-summary.json'),s)
 }
 console.log('managed remote runner: 8 actual scripted gate enqueues, 4 delivered (two fault recoveries), 4 revoked; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
