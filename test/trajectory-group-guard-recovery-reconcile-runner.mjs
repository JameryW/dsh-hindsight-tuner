import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {atomicJson} from '../eval/trajectory-row-journal.mjs'
import {evaluateManagedGroupRunner} from '../eval/trajectory-managed-group-runner.mjs'
const root=mkdtempSync(join(tmpdir(),'guard-recovery-reconcile-gate-')),identity={kind:'scripted-guard-recovery-reconcile-runner',decode_diagnostics:'dsh-hindsight-tuner/decode-diagnostic@1'},server=createServer(async(req,res)=>{
 res.setHeader('content-type','application/json')
 if(req.url==='/identity'){res.end(JSON.stringify(identity));return}
 let raw='';for await(const b of req)raw+=b
 const q=JSON.parse(raw);assert.equal(q.messages.at(-1).role,'user')
 const message={role:'assistant',content:null,tool_calls:[{id:'call-read',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'registry.json'})}}]}
 res.end(JSON.stringify({choices:[{message}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category:'accepted-tool',tool:'read_file',path:'registry',prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}))
})
try{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
 const s=await evaluateManagedGroupRunner({out:join(root,'runner'),endpoint:'http://127.0.0.1:'+server.address().port,identity,timeout:10000,requestTimeout:10000,managedFence:true,managedBootstrap:true,verifiedReads:true,witnessedReads:true,witnessAdmission:true,commitAdmission:true,effectAdmission:true,destinationEffects:true,destinationGuarded:true,guardQuorum:true,repairWitnessed:true,repairPrepared:true,repairRecovered:true,repairReadiness:true,repairJobs:true,repairReconcile:true})
 assert.equal(s.summary.recoveryJobReady,0);assert.equal(s.summary.recoveryJobClaims,72);assert.equal(s.summary.recoveryReconcileReady,24);assert.equal(s.summary.recoveryReconcileClaims,24);assert.equal(s.summary.readinessBlocked,24);assert.equal(s.summary.readinessAligned,24);assert.equal(s.summary.recoveredRepairPages,24);assert.equal(s.summary.repairPages,24);assert.equal(s.summary.repairWitnessAligned,96);assert.equal(s.summary.guardReplicaAligned,96);assert.equal(s.summary.guardReplicaTransitions,208);assert.equal(s.summary.lifetimeApplications,12);assert.equal(s.summary.effectReceipts,12);assert.equal(s.summary.enqueued,8);assert.equal(s.summary.destinations,24);assert.equal(s.summary.delivered,11);assert.equal(s.summary.exhausted,1);assert.equal(s.summary.revoked,12);assert.equal(s.summary.staleCurrent,0);assert.equal(s.summary.rawModelResults,0)
 for(const r of s.rows){assert.equal(r.recoveryJobReady,0);assert.equal(r.recoveryJobClaims,9);assert.equal(r.recoveryReconcileReady,3);assert.equal(r.recoveryReconcileClaims,3);assert.equal(r.readinessBlocked,3);assert.equal(r.readinessAligned,3);assert.equal(r.recoveredRepairPages,3);assert.equal(r.repairPages,3);assert.equal(r.repairWitnessAligned,12);assert.equal(r.readCounts.finalVerified,r.delivered)}
 if(process.argv[2]){assert.equal(process.argv[2],'--audit');assert.ok(process.argv[3]);mkdirSync(process.argv[3],{mode:0o700});atomicJson(join(process.argv[3],'recovery-reconcile-runner-summary.json'),{schema:'dsh-hindsight-tuner/guard-recovery-reconcile-runner-result@1',planHash:s.planHash,summary:s.summary,rows:s.rows.map(({id,repairPages,recoveredRepairPages,readinessBlocked,readinessAligned,recoveryJobReady,recoveryJobClaims,recoveryReconcileReady,recoveryReconcileClaims,repairWitnessAligned,delivered,exhausted,revoked})=>({id,repairPages,recoveredRepairPages,readinessBlocked,readinessAligned,recoveryJobReady,recoveryJobClaims,recoveryReconcileReady,recoveryReconcileClaims,repairWitnessAligned,delivered,exhausted,revoked}))})}
 console.log('guard-recovery-reconcile group runner: '+JSON.stringify(s.summary)+'; sealed rows unchanged; no model')
}finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true})}
