import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {freezeDestinationRollbackPlan,runDestinationRollbackProbe} from '../eval/trajectory-group-destination-rollback-probe.mjs'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const r=await runDestinationRollbackProbe()
assert.equal(r.summary.passed,24)
assert.equal(r.summary.total,24)
assert.equal(r.summary.v33ObservedApplications,2)
assert.equal(r.summary.v33RollbackReadAccepted,1)
assert.deepEqual(r.summary.matchedBefore,{restoredApplications:0,observedBeforeRestore:0,retry:'blocked',guardPending:true})
assert.deepEqual(r.summary.matchedAfter,{restoredApplications:0,observedBeforeRestore:1,retry:'blocked',guardPending:true})
assert.equal(r.summary.blockedAckLeaks,0)
assert.ok(r.summary.hardCrashes>=5&&r.summary.restores>=5)
if(process.argv[2]){
 assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]&&process.argv.length===4)
 mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'fault-plan.json'),freezeDestinationRollbackPlan());atomicJson(join(process.argv[3],'fault-result.json'),r)
}
console.log('group destination rollback: '+JSON.stringify(r.summary)+'; no model')
const root=mkdtempSync(join(tmpdir(),'destination-guard-group-gate-')),identity={kind:'scripted-destination-guard-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managedFence:true,managedBootstrap:true,verifiedReads:true,witnessedReads:true,witnessAdmission:true,commitAdmission:true,effectAdmission:true,destinationEffects:true,destinationGuarded:true})
 assert.equal(s.summary.guardAligned,24);assert.equal(s.summary.guardTransitions,52);assert.equal(s.summary.lifetimeApplications,12);assert.equal(s.summary.effectReceipts,12);assert.equal(s.summary.commitAdmissions,8);assert.equal(s.summary.admissionCount,13);assert.equal(s.summary.enqueued,8);assert.equal(s.summary.destinations,24);assert.equal(s.summary.beforeDispatchBlocked,24);assert.equal(s.summary.finalVerified,11);assert.equal(s.summary.finalBlocked,13)
 assert.equal(s.summary.pendingBlocked,15);assert.equal(s.summary.checkpoints,13);assert.equal(s.summary.pendingCheckpointBlocked,5);assert.equal(s.summary.staleCurrent,0);assert.equal(s.summary.rawModelResults,0);assert.equal(s.summary.exhausted,1);assert.equal(s.summary.revoked,12)
 for(const x of s.rows)assert.equal(x.readCounts.finalVerified,x.delivered)
 if(process.argv[2]){
   atomicJson(join(process.argv[3],'runner-run.json'),JSON.parse(readFileSync(join(root,'runner','run.json'),'utf8')))
   atomicJson(join(process.argv[3],'runner-summary.json'),s)
 }
 console.log('destination-guard group runner: '+JSON.stringify(s.summary)+'; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
