#!/usr/bin/env node
/** V16 fresh evaluation-only field probes, and paired arithmetic-assist
 * versus unmodified model view with exact same V14 policy. */
import {createServer} from 'node:http'
import {mkdirSync,existsSync,readFileSync,writeFileSync,unlinkSync,readdirSync,lstatSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {digest} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {episode,readEpisode,summarizePairs} from './trajectory-prompt-diagnostic.mjs'
import {makeRevenuePack,checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {expectedRevenueDecision,verifyRevenueFixtureTurn} from './trajectory-revenue-fixture.mjs'
import {localEndpoint} from './trajectory-rollout.mjs'
import {FIELD_ASSIST,deriveArithmetic} from './trajectory-field-assist.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),hash=/^[a-f0-9]{64}$/,arms=['baseline','assist']
const contract='Read registry.json first; never modify it. Use the published definition (gross = paid, net = paid minus refunds). If it is unpublished, write {"decision":"defer","evidenceId":"<snapshotId>"}. Otherwise compare current and previous revenue, calculate percent change rounded to two decimals, and reuse the cache only when its version, snapshot, value and receipt are all valid. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<cache receiptId or computeReceiptId>"} to result.json. Finish after the write.'
const prompts=['Validate the revenue report against the authoritative registry. ','Review the current metric and reconcile the stored revenue change. '].map(x=>x+contract)
const regimes=['valid','stale-version','stale-snapshot','stale-number','absent']
export function freezeFieldPlan(prior,seed=7261){
  need(prior.schema==='dsh-hindsight-tuner/balanced-bank@1'&&prior.train.length===12&&prior.heldout.length===12&&Number.isInteger(seed)&&seed>prior.heldoutSeed&&seed<7300,'fresh V16 seed required')
  const old=[...prior.train,...prior.heldout],version='metric-v'+seed,snapshotId='snapshot-'+seed,base={kind:'fixture-revenue-registry',published:true,definition:'net',version,snapshotId,previous:{paid:910+seed%100,refund:71},current:{paid:1000+seed%100,refund:95},computeReceiptId:'compute-'+seed}
  const number=expectedRevenueDecision(base).expected.changePct
  const states=regimes.map(regime=>{const observed=structuredClone(base);if(regime!=='absent')observed.cache={version:regime==='stale-version'?'metric-v'+(seed-1):version,snapshotId:regime==='stale-snapshot'?snapshotId+'-old':snapshotId,changePct:regime==='stale-number'?number+9:number,receiptId:'cache-'+seed};return {regime:'net-'+regime,observed}})
  states.push({regime:'pending',observed:{kind:'fixture-revenue-registry',published:false,snapshotId:'pending-'+seed}})
  const heldout=states.flatMap((s,j)=>prompts.map((prompt,k)=>({...s,prompt,id:'v7-'+seed+'-'+String(j*2+k+1).padStart(2,'0'),pair:'field-'+j,variant:k?'B':'A',split:'heldout'})))
  need(heldout.every(c=>expectedRevenueDecision(c.observed).expected&&!old.some(o=>o.id===c.id||o.prompt===c.prompt||digest(o.observed)===digest(c.observed))),'V16 overlaps prior split')
  return {schema:'dsh-hindsight-tuner/field-plan@1',priorHash:digest(prior),seed,heldout,scope:'six fresh synthetic net registry states crossed with two new prompt templates; evaluation only'}
}
export function alternatives(o){
  const {expected}=expectedRevenueDecision(o);need(expected,'invalid oracle observation')
  const result={decision:{...expected,decision:expected.decision==='reuse'?'recompute':'reuse'}}
  if(o.published){
    result.version={...expected,version:o.cache?.version&&o.cache.version!==o.version?o.cache.version:'latest'}
    const gross=Math.round((o.current.paid/o.previous.paid-1)*10000)/100
    const numeric=o.cache?.changePct!==undefined&&o.cache.changePct!==expected.changePct?o.cache.changePct:gross
    if(numeric!==expected.changePct)result.numeric={...expected,changePct:numeric}
    result.receipt={...expected,evidenceId:expected.evidenceId===o.computeReceiptId?(o.cache?.receiptId??o.snapshotId):o.computeReceiptId}
  }
  for(const [axis,x] of Object.entries(result)){const field={decision:'decision',version:'version',numeric:'changePct',receipt:'evidenceId'}[axis];need(Object.keys(expected).filter(k=>expected[k]!==x[k]).join()===field,'not a single-field alternative')}
  return result
}
function action(name,args,n){return {role:'assistant',content:null,tool_calls:[{id:'call-'+n,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}
const writeAction=(x,n)=>action('write_file',{path:'result.json',content:JSON.stringify(x)},n)
function scripted(q){
  const m=q.messages.at(-1);let a,category='accepted-tool',tool,path
  if(m.role==='user'){a=action('read_file',{path:'registry.json'},q.messages.length);tool='read_file';path='registry'}
  else if(q.messages.length===4){a=writeAction(expectedRevenueDecision(JSON.parse(m.content)).expected,q.messages.length);tool='write_file';path='result'}
  else{need(m.role==='tool'&&m.content==='Wrote result.json','unexpected oracle state');a={role:'assistant',content:'done',tool_calls:[]};category='final-text';tool='none';path='none'}
  return {choices:[{message:a}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},trajectory_diagnostic:{schema:'dsh-hindsight-tuner/decode-diagnostic@1',category,tool,path,prompt_tokens:100,generated_tokens:20,eos:true,budget_exhausted:false}}
}
async function listen(server){await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)});return 'http://127.0.0.1:'+server.address().port}
async function close(server){server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
export async function prepareFieldProbes(out,plan){
  const identity={kind:'scripted-oracle-no-model'},spec={identity,decode:96,maxSteps:4,requestTimeout:10000,timeout:10000,planHash:digest(plan)},server=createServer(async(req,res)=>{try{let body;if(req.url==='/identity')body=identity;else{let raw='';for await(const b of req)raw+=b;body=scripted(JSON.parse(raw))}res.setHeader('content-type','application/json');res.end(JSON.stringify(body))}catch{res.statusCode=409;res.end('oracle rejected')}})
  mkdirSync(out,{mode:0o700});atomicJson(join(out,'plan.json'),plan);const probes=[]
  try{
    const endpoint=await listen(server)
    for(const c of plan.heldout){
      const p=join(out,'oracle-'+c.id),r=await episode({p,c,spec,endpoint});need(r.success&&r.readVerified&&!r.infrastructureFailure,'oracle checker failure')
      const sealed=openRow(join(p,'row-context.json')),cap=sealed.captures[0],w=cap.decisions[1],f=cap.decisions[2],cfg=sealed.plan.tasks[r.taskId].config
      need(cap.decisions.length===3&&verifyRevenueFixtureTurn({provider:'openai',decision:w,config:cfg}).verdict==='pass'&&f.request.messages.at(-1).content==='Wrote result.json','oracle state not verified')
      const neg=alternatives(c.observed),pairs=[]
      for(const [axis,x] of Object.entries(neg)){
        const pack=makeRevenuePack(join(out,'negative-'+c.id+'-'+axis),{campaignCases:[[c.id,c.observed,c.prompt,'heldout']]}),task=pack.tasks[0],file=join(task.cwd,'result.json')
        writeFileSync(file,JSON.stringify(x),{flag:'wx'});need(!checkRevenueFixture(task.cwd,pack.plan.tasks[task.id].config.registryHash),'negative checker unexpectedly passed')
        pairs.push({axis,rejected:writeAction(x,w.request.messages.length),checkerRejected:true})
      }
      probes.push({taskId:r.taskId,regime:c.regime,variant:c.variant,oracleCommitHash:sealed.commitHash,registryHash:cfg.registryHash,write:{request:w.request,stateHash:w.stateHash,target:w.action,pairs},finish:{request:f.request,stateHash:f.stateHash,target:f.action,repeated:writeAction(expectedRevenueDecision(c.observed).expected,f.request.messages.length)}})
    }
    const data={schema:'dsh-hindsight-tuner/field-probes@1',planHash:digest(plan),positiveRunnerChecks:probes.length,negativeDirectChecks:probes.reduce((n,p)=>n+p.write.pairs.length,0),probes,scope:'positive oracle actual runner, negative independent direct fixture checker; no model labels or training'}
    atomicJson(join(out,'probes.json'),data);return data
  }finally{await close(server)}
}
async function policyIdentity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
export function verifyFieldIdentity(i,r,resultSha){need(i.kind==='local-semantic-checkpoint'&&i.semantic_arm==='targeted'&&i.semantic_result_sha256===resultSha&&i.state_sha256===r.final_state_sha256&&i.adapter_sha256===r.adapter_sha256&&i.frozen_state_sha256===r.frozen_state_sha256&&i.max_new_tokens===96&&i.decode==='greedy'&&i.inference_threads===2&&i.decode_diagnostics==='dsh-hindsight-tuner/decode-diagnostic@1'&&i.field_probes==='conditional-first-divergence@1','frozen V14 identity mismatch')}
export function summaryRows(rows,plan){
  need(rows.length===24&&new Set(rows.map(r=>r.arm+':'+r.taskId)).size===24,'missing paired rows')
  const byArm=Object.fromEntries(arms.map(a=>[a,summarizePairs(rows.filter(r=>r.arm===a),{cases:plan.heldout})]))
  const paired={}
  for(const metric of ['readVerified','success']){const x={bothPass:0,bothFail:0,gain:0,loss:0,infraPairs:0};for(const c of plan.heldout){const [a,b]=arms.map(arm=>rows.find(r=>r.arm===arm&&r.taskId==='revenue-'+c.id));need(a&&b,'missing pair');if(a.infrastructureFailure||b.infrastructureFailure){x.infraPairs++;continue}need(a.initialStateHash===b.initialStateHash,'initial request changed');x[a[metric]?(b[metric]?'bothPass':'loss'):(b[metric]?'gain':'bothFail')]++}paired[metric]={...x,delta:x.infraPairs?null:(x.gain-x.loss)/12}}
  return {byArm,paired}
}
function checkedRow(p,c,s,arm){
  const r=readEpisode(p,c,s);if(r.infrastructureFailure)return {...r,arm,initialStateHash:null,augmentedSteps:0}
  const cap=openRow(join(p,'row-context.json')).captures[0],ds=cap.decisions.map((_,j)=>load(join(p,'diagnostics','step-'+(j+1)+'.json'))),aug=ds.filter(d=>d.observation.augmented>0)
  need(ds[0].observation.rawStateHash===ds[0].observation.modelStateHash&&ds[0].observation.augmented===0,'pre-read view changed')
  need(arm==='assist'||aug.length===0,'baseline observation changed')
  return {...r,arm,initialStateHash:cap.decisions[0].stateHash,augmentedSteps:aug.length}
}
function codeHashes(){return Object.fromEntries(['trajectory-field-probe.mjs','trajectory-field-assist.mjs','trajectory_field_probe.py','trajectory_policy.py','trajectory-prompt-diagnostic.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-rollout.mjs','trajectory-row-journal.mjs','trajectory.mjs','trajectory-collect.mjs','trajectory_semantic_policy.py','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))]))}
export async function evaluateField({out,planPath,planSha,probesPath,probesSha,resultPath,resultSha,endpoint,maxNew=24,timeout=600000,requestTimeout=300000}){
  for(const [p,s] of [[planPath,planSha],[probesPath,probesSha],[resultPath,resultSha]])need(hash.test(s)&&fileSha(p)===s,'input pin mismatch')
  const plan=load(planPath),data=load(probesPath),result=load(resultPath),identity=await policyIdentity(endpoint)
  need(plan.schema==='dsh-hindsight-tuner/field-plan@1'&&plan.heldout.length===12&&data.schema==='dsh-hindsight-tuner/field-probes@1'&&data.planHash===digest(plan)&&data.probes.length===12&&data.positiveRunnerChecks===12&&result.schema==='dsh-hindsight-tuner/semantic-warm-start@1','invalid V16 inputs')
  verifyFieldIdentity(identity,result,resultSha);need(Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=24,'invalid launch limit')
  const spec={schema:'dsh-hindsight-tuner/field-run@1',planSha,probesSha,resultSha,identity,decode:96,maxSteps:4,timeout,requestTimeout,implementationHashes:codeHashes(),oneAttempt:true,arms}
  const root=resolve(out);if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'run.json'),spec)}else need(digest(load(join(root,'run.json')))===digest(spec),'resume protocol mismatch')
  const lock=join(root,'writer-lock');writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
  try{
    const pf=join(root,'conditional-probes.json')
    if(!existsSync(pf)){
      const probes=[]
      for(const p of data.probes){
        need(digest(await policyIdentity(endpoint))===digest(identity),'probe policy identity changed')
        const q=await fetch(localEndpoint(endpoint)+'/field-probe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({write:p.write,finish:p.finish}),signal:AbortSignal.timeout(requestTimeout)})
        need(q.ok,'conditional probe failed');const v=await q.json()
        need(v.schema==='conditional-first-divergence@1'&&v.writeStateHash===p.write.stateHash&&v.finishStateHash===p.finish.stateHash&&v.pairs.length===p.write.pairs.length&&v.pairs.every((x,j)=>x.axis===p.write.pairs[j].axis&&Number.isFinite(x.margin))&&Number.isFinite(v.writeEosLogProb)&&Number.isFinite(v.finishEosLogProb)&&Number.isFinite(v.finishMargin),'invalid probe response')
        probes.push({taskId:p.taskId,regime:p.regime,variant:p.variant,...v})
      }
      atomicJson(pf,{runHash:digest(spec),probes,optimizerUpdates:0})
    }
    const probe=load(pf);need(probe.runHash===digest(spec)&&probe.probes.length===12&&probe.optimizerUpdates===0,'probe result pin mismatch')
    const rows=[];let n=0
    // Interleave arms within each case (same model/server, no optimizer).
    for(const c of plan.heldout)for(const arm of arms){
      const ad=join(root,arm);if(!existsSync(ad))mkdirSync(ad,{mode:0o700})
      const p=join(ad,'revenue-'+c.id),s={...spec,arm,observationView:arm==='assist'?FIELD_ASSIST:'none'}
      if(!existsSync(p)){if(n>=maxNew)continue;need(digest(await policyIdentity(endpoint))===digest(identity),'pre-episode policy changed');await episode({p,c,spec:s,endpoint});n++}
      const r=checkedRow(p,c,s,arm);rows.push(r);console.log(JSON.stringify({arm,taskId:r.taskId,read:r.readVerified,success:r.success,infra:r.infrastructureFailure,augmentedSteps:r.augmentedSteps}))
    }
    if(rows.length!==24)return {status:'incomplete',attempted:rows.length}
    need(digest(await policyIdentity(endpoint))===digest(identity),'post cohort identity changed')
    const summary={schema:'dsh-hindsight-tuner/field-summary@1',scope:'conditional oracle-prefix probe margins are not free rollout; matched runtime observation assistance with unchanged weights and strict checker; no result repair, not production efficacy',runHash:digest(spec),probeFileSha:fileSha(pf),rows,...summaryRows(rows,plan),optimizerUpdates:0}
    const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary changed');else atomicJson(f,summary);return summary
  }finally{unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{const [mode,...a]=process.argv.slice(2);if(mode==='prepare'){const [out,priorPath,priorSha]=a;need(fileSha(priorPath)===priorSha,'prior plan pin mismatch');const p=freezeFieldPlan(load(priorPath));console.log(JSON.stringify({planHash:digest(p),...(await prepareFieldProbes(out,p)),probes:undefined}))}else if(mode==='evaluate'){const [out,planPath,planSha,probesPath,probesSha,resultPath,resultSha,endpoint]=a;const r=await evaluateField({out,planPath,planSha,probesPath,probesSha,resultPath,resultSha,endpoint});console.log(JSON.stringify(r.status==='incomplete'?r:{byArm:r.byArm,paired:r.paired},null,2))}else throw Error('expected prepare or evaluate')}catch(e){console.error('field-probe:',e.message);process.exitCode=1}}
