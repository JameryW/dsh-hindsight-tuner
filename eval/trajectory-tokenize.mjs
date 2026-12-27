#!/usr/bin/env node
/** Verify V1/V2 export with its native canonical hash, then invoke an optional
 * local Python tokenizer. No download, model inference or training. */
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, stateDigest, validAction, EXPORT_SCHEMA } from './trajectory.mjs'
const require=(ok,msg)=>{if(!ok)throw new Error(msg)}
try{
  const args=process.argv.slice(2),opt={}
  const allowed=new Set(['--input','--tokenizer','--out','--budget','--budget-kind','--min-draws','--max-length','--python','--tokenizer-id','--tokenizer-revision','--expand','--purpose'])
  for(let i=0;i<args.length;i+=2){const k=args[i],v=args[i+1];require(allowed.has(k)&&v&&!v.startsWith('--')&&!Object.hasOwn(opt,k),`invalid argument: ${k}`);opt[k]=v}
  require(opt['--input']&&opt['--tokenizer']&&opt['--out']&&opt['--budget'],'Usage: trajectory-tokenize.mjs --input DIR --tokenizer LOCAL_DIR --out NEW_DIR --budget N [--budget-kind supervised|sequence --min-draws 0|1 --max-length N --python python3 --tokenizer-id MODEL --tokenizer-revision SHA --expand true|false --purpose training|evaluation-only]')
  const dir=resolve(opt['--input']),jf=join(dir,'decisions.jsonl'),mf=join(dir,'manifest.json')
  require(statSync(jf).size<=64*1024*1024&&statSync(mf).size<=8*1024*1024,'input exceeds offline tokenizer size limit')
  const text=readFileSync(jf,'utf8').trim(),rows=text?text.split('\n').map(JSON.parse):[],manifest=JSON.parse(readFileSync(mf,'utf8'))
  require(manifest.schema===EXPORT_SCHEMA&&manifest.eligibleDecisions===rows.length&&manifest.examplesHash===digest(rows),'V1/V2 export manifest/hash mismatch')
  require(rows.length>0,'no verified decisions available')
  const seen=new Set()
  for(const r of rows){
    const key=JSON.stringify([r.sessionId,r.step]);require(typeof r.sessionId==='string'&&Number.isInteger(r.step)&&!seen.has(key),'duplicate or invalid decision identity');seen.add(key)
    require(r.stateHash===stateDigest(r.provider,r.request)&&r.actionHash===digest(r.target)&&validAction(r.provider,r.request,r.target),'decision observation/target integrity mismatch')
    require(digest(r.lossMask)===digest({request:0,target:1})&&['observed','replayed'].includes(r.source)&&typeof r.receiptId==='string'&&r.receiptId&&typeof r.verifierId==='string'&&r.verifierId&&typeof r.snapshotId==='string'&&r.snapshotId&&typeof r.family==='string'&&r.family&&typeof r.stage==='string'&&r.stage&&typeof r.cohortKey==='string'&&r.cohortKey&&Number.isFinite(r.sampleWeight)&&r.sampleWeight>=1&&r.sampleWeight<=32,'invalid verified target/mask/weight')
  }
  const purpose=opt['--purpose']??manifest.purpose??'training'
  require(['training','evaluation-only'].includes(purpose)&&(!manifest.purpose||manifest.purpose===purpose),'invalid dataset purpose or evaluation-only promotion')
  const campaignSource=manifest.campaignHash===undefined?{}:(()=>{require(/^[a-f0-9]{64}$/.test(manifest.campaignHash)&&typeof manifest.comparisonReadiness?.ready==='boolean','invalid campaign provenance');require(purpose!=='training'||manifest.comparisonReadiness.ready===true,'collection is not ready for training');return {campaignHash:manifest.campaignHash,campaignComparisonReady:manifest.comparisonReadiness.ready,behaviorPolicyHash:digest(manifest.behaviorPolicy??null)}})()
  const replaySource=manifest.sourceJournalHash===undefined?{}:(()=>{require(purpose==='evaluation-only'&&/^[a-f0-9]{64}$/.test(manifest.sourceJournalHash)&&Array.isArray(manifest.replayOnlySessions)&&new Set(manifest.replayOnlySessions).size===manifest.replayOnlySessions.length&&rows.filter(r=>r.source==='replayed').length===manifest.replayOnlySessions.length&&new Set(rows.filter(r=>r.source==='replayed').map(r=>r.replaySessionId)).size===manifest.replayOnlySessions.length&&rows.filter(r=>r.source==='replayed').every(r=>manifest.replayOnlySessions.includes(r.replaySessionId)&&/^[a-f0-9]{64}$/.test(r.replayExecutionHash)), 'invalid mixed replay provenance or promotion');return {sourceJournalHash:manifest.sourceJournalHash,replayOnlySessionsHash:digest(manifest.replayOnlySessions),sourceCounts:{observed:rows.filter(r=>r.source==='observed').length,replayed:rows.filter(r=>r.source==='replayed').length}}})()
  const pyArgs=[fileURLToPath(new URL('./trajectory_tokenize.py',import.meta.url))]
  for(const [k,v] of Object.entries(opt)){if(!['--input','--python','--purpose'].includes(k))pyArgs.push(k,v)}
  const proc=spawnSync(opt['--python']??(process.platform==='win32'?'python':'python3'),pyArgs,{input:JSON.stringify({rows,source:{purpose,examplesHash:manifest.examplesHash,reportHash:manifest.reportHash,labelsHash:manifest.labelsHash,manifestHash:digest(manifest),...campaignSource,...replaySource}}),encoding:'utf8',maxBuffer:2*1024*1024,windowsHide:true})
  if(proc.stdout)process.stdout.write(proc.stdout);if(proc.stderr)process.stderr.write(proc.stderr)
  if(proc.error)throw proc.error
  process.exitCode=proc.status??1
}catch(e){console.error(`trajectory-tokenize: ${e.message}`);process.exitCode=1}
