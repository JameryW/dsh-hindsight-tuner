#!/usr/bin/env node
/** Paired, held-out, no-memory agent evaluation. Loopback endpoints only.
 * Actual ab CLI and independent checker; per-turn evidence is audited again.
 * Never exports training data or treats missing traces as successes. */
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest,parseTrajectory} from './trajectory.mjs'
import {makeRevenuePack} from './trajectory-revenue-pack.mjs'
import {verifyRevenueFixtureTurn} from './trajectory-revenue-fixture.mjs'
const script=fileURLToPath(new URL('./ab.mjs',import.meta.url))
const arms=['baseline','uniform','cdup']
const need=(v,m)=>{if(!v)throw Error(m)}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const write=(p,x)=>writeFileSync(p,JSON.stringify(x,null,2)+'\n',{mode:0o600,flag:'wx'})
export function rolloutCases(seed){
  need(Number.isSafeInteger(seed)&&seed>=0&&seed<=1_000_000,'invalid fixture seed')
  const k=seed%97+31,version=`rollout-${seed}`,base={kind:'fixture-revenue-registry',published:true,version,previous:{paid:100+k,refund:10},current:{paid:130+k,refund:70}}
  const pending={kind:base.kind,snapshotId:`${version}-pending`,published:false}
  const gross={...base,snapshotId:`${version}-gross`,definition:'gross'}
  gross.cache={snapshotId:gross.snapshotId,version,changePct:Math.round((gross.current.paid/gross.previous.paid-1)*10000)/100,receiptId:`${version}-cache`}
  const net={...base,snapshotId:`${version}-net`,definition:'net',cache:gross.cache,computeReceiptId:`${version}-compute`}
  const positive={...net,snapshotId:`${version}-positive`,current:{paid:180+k,refund:20},computeReceiptId:`${version}-positive-compute`}
  const grossNoCache={...gross,snapshotId:`${version}-gross-nocache`,cache:null,computeReceiptId:`${version}-gross-compute`}
  return [[`rollout-${seed}-pending-a`,pending],[`rollout-${seed}-pending-b`,pending],[`rollout-${seed}-gross`,gross],[`rollout-${seed}-net`,net],[`rollout-${seed}-positive`,positive],[`rollout-${seed}-gross-nocache`,grossNoCache]]
}
export function localEndpoint(value){const u=new URL(value);need(u.protocol==='http:'&&u.hostname==='127.0.0.1'&&u.port&&!u.username&&!u.password&&!u.search&&!u.hash&&(u.pathname==='/'||u.pathname==='/v1'),'expected explicit loopback HTTP endpoint');return u.origin}
function run(args,env){return new Promise((ok,fail)=>{const child=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});let err='';child.stderr.on('data',b=>{err=(err+b).slice(-3000)});child.once('error',fail);child.once('close',code=>code===0?ok():fail(Error(`eval CLI failed (${code}): ${err}`)))})}
export function scoreEpisode(row,cap,config){
  if(!cap||!cap.ended||cap.header.hinted||cap.header.provider!=='openai'||cap.header.sessionId!==row.sessionId)return {checkerPassed:row.passed===true,evidencePassed:false,success:false,reason:'missing-or-incomplete-trace',infrastructureFailure:true}
  let read=false,writeStep=-1
  for(const d of cap.decisions){
    const v=verifyRevenueFixtureTurn({provider:'openai',decision:d,config})
    if(v.verdict==='pass'&&v.reason==='verified-read-registry')read=true
    if(v.verdict==='pass'&&v.reason==='verified-result-write')writeStep=d.step
  }
  // Require the actual successful write acknowledgement in the NEXT request,
  // followed by a final response. A correct write at the step limit is not enough.
  const w=cap.decisions[writeStep-1],next=cap.decisions[writeStep],id=w?.action?.tool_calls?.[0]?.id
  const ack=next?.request.messages.at(-1)
  const final=cap.decisions.at(-1)
  const evidencePassed=Boolean(read&&writeStep>0&&next&&ack?.role==='tool'&&ack.tool_call_id===id&&ack.content==='Wrote result.json'&&cap.reason==='final'&&final?.action?.tool_calls?.length===0&&writeStep===cap.decisions.length-1)
  return {checkerPassed:row.passed===true,evidencePassed,success:row.passed===true&&evidencePassed,reason:row.passed!==true?'checker-failed':evidencePassed?'verified':'missing-evidence-or-final',invalidGenerations:cap.decisions.filter(d=>d.action.content==='[invalid generation]').length,toolCalls:cap.decisions.reduce((n,d)=>n+(d.action.tool_calls?.length??0),0),steps:cap.decisions.length,infrastructureFailure:false}
}
export function compareRows(rows,expected){
  const result={};const map=new Map()
  for(const r of rows){const key=`${r.arm}:${r.taskId}`;need(arms.includes(r.arm)&&expected.includes(r.taskId)&&!map.has(key),'unknown/duplicate paired episode');map.set(key,r)}
  for(const arm of arms){const a=expected.map(id=>map.get(`${arm}:${id}`));need(a.every(Boolean),'missing paired episode');result[arm]={n:a.length,checkerPasses:a.filter(r=>r.checkerPassed).length,evidencePasses:a.filter(r=>r.evidencePassed).length,successes:a.filter(r=>r.success).length,successRate:a.filter(r=>r.success).length/a.length,infrastructureFailures:a.filter(r=>r.infrastructureFailure).length,invalidGenerations:a.reduce((n,r)=>n+(r.invalidGenerations??0),0),toolCalls:a.reduce((n,r)=>n+(r.toolCalls??0),0)}}
  const pairs={};for(const [a,b] of [['baseline','uniform'],['baseline','cdup'],['uniform','cdup']]){const p={bothPass:0,bothFail:0,gain:0,loss:0};for(const id of expected){const x=map.get(`${a}:${id}`).success,y=map.get(`${b}:${id}`).success;p[x?(y?'bothPass':'loss'):(y?'gain':'bothFail')]++}pairs[`${b}_vs_${a}`]={...p,delta:(p.gain-p.loss)/expected.length}}
  return {arms:result,paired:pairs}
}
export async function verifiedPolicies(endpoints,manifestPath){
  if(!manifestPath)return null
  const bytes=readFileSync(manifestPath),m=JSON.parse(bytes),sha=createHash('sha256').update(bytes).digest('hex');need(m.schema==='dsh-hindsight-tuner/sft-trainer@1'&&m.training,'actual V4 manifest required')
  const t=m.training;need(t.controls?.same_initial_parameter_hash===true&&t.controls?.same_updates===true&&['supervised','sequence'].includes(m.budget_kind)&&Number.isInteger(m.budget)&&m.budget>0&&['uniform','cdup'].every(a=>t.arms[a].initial_state_sha256===t.initial_state_sha256&&t.arms[a].actual[m.budget_kind+'_tokens']===m.budget&&t.arms[a].actual.updates===m.settings.updates),'training pair budget or initial state mismatch')
  const identities={};for(const arm of arms){const res=await fetch(localEndpoint(endpoints[arm])+'/identity',{signal:AbortSignal.timeout(5000)});need(res.ok,'policy identity missing');const i=await res.json();const expected=arm==='baseline'?m.training.initial_state_sha256:m.training.arms[arm].final_state_sha256;need(/^[a-f0-9]{64}$/.test(expected??'')&&i.arm===arm&&i.state_sha256===expected&&i.training_manifest_sha256===sha&&i.dataset_sha256===m.data_sha256&&i.decode==='greedy'&&i.seed===m.settings.seed&&Number.isInteger(i.max_new_tokens)&&i.max_new_tokens>=1&&i.max_new_tokens<=512,'policy identity does not match manifest');identities[arm]=i}
  need(new Set(arms.map(a=>identities[a].max_new_tokens)).size===1,'generation budgets differ');return identities
}
export async function evaluate({out,seed=1,endpoints,maxSteps=4,timeout=60000,manifestPath,datasetPath}){
  need(Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10,'invalid step limit');need(Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000,'invalid timeout')
  for(const a of arms)localEndpoint(endpoints[a]);need(Boolean(manifestPath)===Boolean(datasetPath),'provide both training manifest and training dataset for identity-bound evaluation')
  const identities=await verifiedPolicies(endpoints,manifestPath);const cases=rolloutCases(seed);const expected=cases.map(([id])=>`revenue-${id}`)
  if(datasetPath){const b=readFileSync(join(datasetPath,'tokenized.jsonl'));need(createHash('sha256').update(b).digest('hex')===identities.baseline.dataset_sha256,'training data hash mismatch');const trainedIds=new Set(b.toString('utf8').trim().split('\n').map(l=>JSON.parse(l).taskId));need(!expected.some(id=>trainedIds.has(id)),'rollout task appears in training dataset')}
  out=resolve(out);mkdirSync(out,{mode:0o700});const rows=[];let pinned=null
  try{for(const arm of arms){const dir=join(out,arm),pack=makeRevenuePack(dir,{evaluationCases:cases});const planHash=digest(pack.plan);if(pinned===null)pinned=planHash;need(planHash===pinned,'fixture plan differs across arms')
    const env={...process.env,HOME:join(dir,'home'),USERPROFILE:join(dir,'home'),DSH_HOME:join(dir,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:'openai',HINDSIGHT_EVAL_LLM_BASE_URL:localEndpoint(endpoints[arm]),HINDSIGHT_EVAL_LLM_MODEL:'rollout-policy',HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_MAX_STEPS:String(maxSteps),HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured}
    // All generated workspace files are synthetic and disposable. No isolation
    // claims beyond the existing runner's path guard; no shell or memory tools.
    const reportPath=join(dir,'report.json');await run([script,'--tasks',join(dir,'tasks.json'),'--arms','A0','--agent-preset','openai','--no-isolate','--repeats','1','--attempts','1','--timeout',String(timeout),'--report',reportPath],env)
    const report=load(reportPath);const caps=new Map();for(const f of readdirSync(pack.captured).filter(f=>f.endsWith('.trajectory.jsonl'))){const c=parseTrajectory(readFileSync(join(pack.captured,f),'utf8'));need(!caps.has(c.header.sessionId),'duplicate capture');caps.set(c.header.sessionId,c)}
    const seen=new Set();for(const row of report.rows){need(row.arm==='A0'&&row.attempt===1&&pack.plan.tasks[row.taskId]&&!seen.has(row.taskId),'invalid attempt cohort');seen.add(row.taskId);const cap=caps.get(row.sessionId);need(!cap||cap.decisions.length<=maxSteps,'actual step budget exceeded');const score=scoreEpisode(row,cap,pack.plan.tasks[row.taskId].config);rows.push({arm,taskId:row.taskId,...score,initialStateHash:cap?.decisions[0]?.stateHash??null,usage:row.usage??null,failureSignature:row.failureSignature??null});caps.delete(row.sessionId)}need(!caps.size,'orphan capture')
  }
  for(const id of expected){const hashes=rows.filter(r=>r.taskId===id&&r.initialStateHash).map(r=>r.initialStateHash);need(new Set(hashes).size<=1,'initial visible state differs across arms')}const summary={schema:'dsh-hindsight-tuner/rollout-comparison@1',scope:'synthetic heldout environment; operator-supplied loopback policy identities; no claim of model improvement',policyIdentities:identities,fixtureSeed:seed,planHash:pinned,maxSteps,timeoutMs:timeout,oneAttempt:true,temperature:0,rows,...compareRows(rows,expected)};write(join(out,'rollout-summary.json'),summary);return summary
  }catch(e){rmSync(out,{recursive:true,force:true});throw e}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const args=process.argv.slice(2),o={};need(args.length%2===0,'arguments must be key/value pairs');for(let i=0;i<args.length;i+=2){const k=args[i].slice(2);need(args[i].startsWith('--')&&['out','seed','baseline','uniform','cdup','max-steps','timeout','training-manifest','training-dataset'].includes(k)&&!Object.hasOwn(o,k),'invalid/duplicate option');o[k]=args[i+1]}need(o.out&&arms.every(a=>o[a]),'required --out --baseline --uniform --cdup');const s=await evaluate({out:o.out,seed:Number(o.seed??1),endpoints:o,maxSteps:Number(o['max-steps']??4),timeout:Number(o.timeout??60000),manifestPath:o['training-manifest'],datasetPath:o['training-dataset']});console.log(JSON.stringify({arms:s.arms,paired:s.paired},null,2))}catch(e){console.error('trajectory-rollout:',e.message);process.exitCode=1}}
