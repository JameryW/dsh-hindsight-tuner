#!/usr/bin/env node
/** Read-only cache semantics audit of sealed V12 prompt-pair rows.
 * No verifier or action changes, no training, no raw evidence values in output. */
import {readFileSync,existsSync,readdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {digest} from './trajectory.mjs'
import {fileSha,openRow,atomicJson} from './trajectory-row-journal.mjs'
import {scoreEpisode} from './trajectory-rollout.mjs'
import {expectedRevenueDecision} from './trajectory-revenue-fixture.mjs'
import {checkRevenueFixture} from './trajectory-revenue-pack.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8'))
const enumValue=v=>['defer','reuse','recompute'].includes(v)?v:'other'
export function auditCacheOutcome(registry,answer,verifiedRead){
  if(!verifiedRead)return {status:'not-read',cacheStatus:null,expectedDecision:null,actualDecision:null,evidenceRole:null,numericMatch:null,decisionMatch:null,evidenceMatch:null}
  const {expected}=expectedRevenueDecision(registry);need(expected,'invalid observed registry')
  const c=registry.cache,invalid=[]
  if(registry.published&&c){if(c.version!==registry.version)invalid.push('version');if(c.snapshotId!==registry.snapshotId)invalid.push('snapshot');if(c.changePct!==expected.changePct)invalid.push('number');if(typeof c.receiptId!=='string'||!c.receiptId)invalid.push('receipt')}
  const cacheStatus=!registry.published?'unpublished':!c?'absent':invalid.length?'stale':'valid'
  const object=answer&&typeof answer==='object'&&!Array.isArray(answer)
  const roles=object&&typeof answer.evidenceId==='string'?[[c?.receiptId,'cache'],[registry.computeReceiptId,'compute'],[registry.snapshotId,'snapshot']].filter(([id])=>typeof id==='string'&&id===answer.evidenceId).map(([,role])=>role):[]
  const actualDecision=object?enumValue(answer.decision):null,evidenceRole=!object?null:roles.length===1?roles[0]:roles.length>1?'ambiguous':'other'
  const decisionMatch=object&&actualDecision===expected.decision,evidenceMatch=object&&answer.evidenceId===expected.evidenceId,numericMatch=registry.published?Boolean(object&&answer.changePct===expected.changePct):null
  return {status:object?'result-object':'no-result-object',cacheStatus,invalidReasons:invalid,expectedDecision:expected.decision,actualDecision,evidenceRole,numericMatch,decisionMatch:Boolean(decisionMatch),evidenceMatch:Boolean(evidenceMatch),versionMatch:registry.published?Boolean(object&&answer.version===expected.version):null}
}
export function auditSealedPromptRun(root,summarySha){
  root=resolve(root);need(!existsSync(join(root,'writer-lock.json')),'active writer')
  const f=join(root,'summary.json');need(/^[a-f0-9]{64}$/.test(summarySha)&&fileSha(f)===summarySha,'explicit summary pin mismatch')
  const s=load(f),spec=load(join(root,'run.json')),plan=load(join(root,'plan.json'))
  need(s.schema==='dsh-hindsight-tuner/prompt-diagnostic-summary@1'&&s.runHash===digest(spec)&&spec.planHash===digest(plan)&&s.rows.length===12&&plan.cases.length===12&&new Set(s.rows.map(r=>r.taskId)).size===12,'run or cohort mismatch')
  const rows=plan.cases.map(c=>{const taskId='revenue-'+c.id,r=s.rows.find(x=>x.taskId===taskId);need(r&&r.variant===c.variant&&r.pair===c.pair&&r.regime===c.regime,'summary case mismatch')
    if(r.infrastructureFailure)return {taskId,variant:c.variant,regime:c.regime,infrastructureFailure:true,status:'unconfirmed'}
    const dir=join(root,taskId),x=openRow(join(dir,'row-context.json')),post=load(join(dir,'post.json')),cap=x.captures[0];need(x.commitHash===post.commitHash&&r.commitHash===x.commitHash&&x.context.runHash===s.runHash&&post.runHash===s.runHash&&post.identityHash===digest(spec.identity)&&x.context.split==='heldout'&&x.captures.length===1&&!x.captureErrors.length&&x.tasks[0].prompt===c.prompt&&x.context.registryHash===digest(JSON.stringify(c.observed,null,2)+'\n'),'sealed row plan/identity mismatch')
    const ds=join(dir,'diagnostics');need(digest(readdirSync(ds).sort().map(p=>fileSha(join(ds,p))))===post.diagnosticsHash,'diagnostic artifact mismatch')
    const checked=checkRevenueFixture(x.workspace,x.context.registryHash),score=scoreEpisode(x.row,cap,x.plan.tasks[taskId].config)
    need(checked===x.row.passed&&score.success===r.success&&score.readVerified===r.readVerified&&!score.infrastructureFailure,'strict score mismatch')
    let answer=null;try{answer=load(join(x.workspace,'result.json'))}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e}
    return {taskId,variant:c.variant,regime:c.regime,infrastructureFailure:false,strict:score.success,...auditCacheOutcome(c.observed,answer,score.readVerified)}
  })
  return {schema:'dsh-hindsight-tuner/cache-diagnostic@1',summarySha,runHash:s.runHash,scope:'sealed V12 rows; only confirmed read states interpreted; expected/actual decision and receipt class, no IDs or values; not training labels',rows}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [root,pin,out,...rest]=process.argv.slice(2);need(root&&pin&&out&&!rest.length,'usage ROOT SUMMARY_SHA NEW_OUTPUT_JSON');const s=auditSealedPromptRun(root,pin);atomicJson(resolve(out),s);console.log(JSON.stringify(s,null,2))}catch(e){console.error('cache-diagnostic:',e.message);process.exitCode=1}}
