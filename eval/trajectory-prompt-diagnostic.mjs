#!/usr/bin/env node
/** V12 paired prompt counterfactuals; same synthetic registry, different
 * predeclared prompt across fresh episodes. Actual runner and unchanged
 * V11 strict scoring. Diagnostic proxy never repairs model output. */
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {mkdirSync,existsSync,readFileSync,readdirSync,lstatSync,unlinkSync,renameSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hostname} from 'node:os'
import {randomUUID} from 'node:crypto'
import {digest,stateDigest,EXECUTION_CAPTURE_SCHEMA} from './trajectory.mjs'
import {atomicJson,fileSha,openRow,syncDir} from './trajectory-row-journal.mjs'
import {makeCampaign,validateCampaign,resultFieldAudit} from './trajectory-collect.mjs'
import {makeRevenuePack,checkRevenueFixture} from './trajectory-revenue-pack.mjs'
import {localEndpoint,scoreEpisode} from './trajectory-rollout.mjs'
import {modelObservationView as observedView} from './trajectory-verifier-feedback.mjs'
import {GATE_ENV,COMMIT_WITNESS_ENV,gateConfig} from './trajectory-execution-gate.mjs'
import {bindings,verifyIdentity} from './trajectory-factorial-rollout.mjs'
const need=(x,m)=>{if(!x)throw Error(m)},load=p=>JSON.parse(readFileSync(p,'utf8')),here=dirname(fileURLToPath(import.meta.url)),model='factorial-heldout-policy'
const SCHEMA='dsh-hindsight-tuner/decode-diagnostic@1'
const categories=['no-eos','empty','reserved-final','final-text','tool-envelope','tool-json','tool-schema','reserved-arguments','disallowed-tool','disallowed-path','tool-arguments','accepted-tool']
const tools=['none','read_file','write_file','other'],paths=['none','registry','result','dot-registry','dot-result','other','missing-or-nonstring']
export function freezePromptPairs(prior,seed){
  validateCampaign(prior);need(Number.isInteger(seed)&&seed>prior.heldoutSeed&&seed<7300,'fresh heldout seed required')
  const prompts=[...new Set(prior.heldout.map(c=>c.prompt))];need(prompts.length===2,'two previous heldout prompt variants required')
  const fresh=makeCampaign(prior.trainSeed,seed);need(digest(fresh.train)===digest(prior.train),'training split changed')
  const oldIds=new Set([...prior.train,...prior.heldout].map(x=>x.id)),oldRegs=new Set([...prior.train,...prior.heldout].map(x=>digest(x.observed))),trainPrompts=new Set(prior.train.map(x=>digest(x.prompt)))
  need(prompts.every(p=>!trainPrompts.has(digest(p)))&&fresh.heldout.every(c=>!oldRegs.has(digest(c.observed))&&!oldIds.has(c.id)),'fresh registry or prompt overlap')
  const cases=fresh.heldout.flatMap((c,j)=>prompts.map((prompt,k)=>({...c,id:`v7-${seed}-${String(j*2+k+1).padStart(2,'0')}`,prompt,pair:c.id,variant:k?'B':'A'})))
  need(new Set(cases.map(c=>c.id)).size===12&&cases.every(c=>!oldIds.has(c.id)),'paired task id overlap')
  return {schema:'dsh-hindsight-tuner/prompt-pair-plan@1',priorCampaignHash:digest(prior),seed,promptHashes:prompts.map(digest),cases,scope:'fresh registry/task IDs; same two V11 heldout prompt variants and revenue regimes; deliberate paired duplicate registry bytes, not independent twelve cases'}
}
export function validateDiagnostic(d,action,usage,decode){
  need(d&&Object.keys(d).sort().join()===['schema','category','tool','path','prompt_tokens','generated_tokens','eos','budget_exhausted'].sort().join()&&d.schema===SCHEMA&&categories.includes(d.category)&&tools.includes(d.tool)&&paths.includes(d.path)&&typeof d.eos==='boolean'&&typeof d.budget_exhausted==='boolean'&&Number.isInteger(d.prompt_tokens)&&d.prompt_tokens>0&&Number.isInteger(d.generated_tokens)&&d.generated_tokens>=0&&d.generated_tokens<=decode&&(d.category==='no-eos')===!d.eos&&d.budget_exhausted===(!d.eos&&d.generated_tokens===decode),'invalid bounded diagnostic')
  need(usage?.prompt_tokens===d.prompt_tokens&&usage.completion_tokens===d.generated_tokens&&usage.total_tokens===d.prompt_tokens+d.generated_tokens,'diagnostic usage mismatch')
  const call=action.tool_calls?.[0]
  if(d.category==='accepted-tool')need(action.tool_calls.length===1&&call.function.name===d.tool&&action.content===null,'diagnostic accepted action mismatch')
  else if(d.category==='final-text')need(action.tool_calls?.length===0&&typeof action.content==='string'&&action.content!=='[invalid generation]','diagnostic final action mismatch')
  else need(action.content==='[invalid generation]'&&action.tool_calls?.length===0,'diagnostic failure action mismatch')
  return d
}
const codeHashes=()=>Object.fromEntries(['trajectory-prompt-diagnostic.mjs','trajectory-factorial-rollout.mjs','trajectory_policy.py','trajectory_factorial_policy.py','trajectory_lora.py','trajectory_factorial.py','trajectory_train.py','trajectory_tokenize.py','trajectory.mjs','trajectory-row-journal.mjs','trajectory-revenue-pack.mjs','trajectory-revenue-fixture.mjs','trajectory-rollout.mjs','trajectory-collect.mjs','agents/openai-compatible.mjs','ab.mjs','harness.mjs'].map(f=>[f,fileSha(join(here,f))]))
async function identity(endpoint){const r=await fetch(localEndpoint(endpoint)+'/identity',{signal:AbortSignal.timeout(5000)});need(r.ok,'policy identity missing');return r.json()}
function launch(args,env){return new Promise((ok,fail)=>{const p=spawn(process.execPath,args,{env,windowsHide:true,stdio:['ignore','ignore','pipe']});p.stderr.on('data',()=>{});p.once('error',fail);p.once('close',(code,signal)=>ok({code,signal:signal??null}))})}
function context(p,c,spec){const pack=join(p,'pack'),plan=load(join(pack,'label-plan.json')),tasks=load(join(pack,'tasks.json')).tasks,taskId='revenue-'+c.id,registryHash=digest(JSON.stringify(c.observed,null,2)+'\n');need(tasks.length===1&&tasks[0].id===taskId&&tasks[0].prompt===c.prompt&&plan.tasks[taskId].split==='heldout'&&plan.tasks[taskId].config.promptHash===digest(c.prompt)&&plan.tasks[taskId].config.registryHash===registryHash,'frozen pair mismatch');return {schema:'dsh-hindsight-tuner/episode-row-context@1',split:'heldout',runHash:digest(spec),taskId,ordinal:1,model,maxSteps:spec.maxSteps,timeoutMs:spec.timeout,planHash:digest(plan),tasksFileSha:fileSha(join(pack,'tasks.json')),planFileSha:fileSha(join(pack,'label-plan.json')),registryHash,...(spec.executionGate?{gateConfigHash:digest(gateConfig(spec.executionGate,taskId,registryHash,digest(c.prompt)))}:{})}}
const directory=p=>{const s=lstatSync(p);need(s.isDirectory()&&!s.isSymbolicLink(),'unsafe journal directory')}
export function readEpisode(p,c,spec){
  directory(p);const base={taskId:'revenue-'+c.id,pair:c.pair,regime:c.regime,variant:c.variant}
  if(!existsSync(join(p,'post.json')))return {...base,success:false,infrastructureFailure:true,reason:'unconfirmed-attempt'}
  const post=load(join(p,'post.json'));need(post.runHash===digest(spec)&&post.identityHash===digest(spec.identity),'post identity mismatch')
  if(post.commitHash===null){need(!existsSync(join(p,'row-commit.json')),'unexpected late row');return {...base,success:false,infrastructureFailure:true,reason:'no-authoritative-row'}}
  const x=openRow(join(p,'row-context.json')),cap=x.captures[0],r=x.row
  need(x.commitHash===post.commitHash&&digest(x.context)===digest(context(p,c,spec)),'row binding mismatch')
  const dir=join(p,'diagnostics'),files=readdirSync(dir).sort();need(files.every((f,j)=>f===`step-${j+1}.json`)&&digest(files.map(f=>fileSha(join(dir,f))))===post.diagnosticsHash,'diagnostics sealed bytes mismatch')
  if(post.cli.code!==0||x.captureErrors.length||x.captures.length!==1||!cap?.ended||cap.header.schema!==EXECUTION_CAPTURE_SCHEMA||cap.header.sessionId!==r.sessionId||cap.header.hinted||cap.header.provider!=='openai'||!cap.decisions.length||cap.decisions.length>spec.maxSteps||(!r.passed&&r.failureSignature!=='check-exit-1'))return {...base,success:false,infrastructureFailure:true,reason:'runner-or-capture-failure'}
  need(files.length===cap.decisions.length,'missing diagnostic decision')
  const ds=files.map((f,j)=>{const m=load(join(dir,f)),d=cap.decisions[j];need(d.request.model===model&&d.request.temperature===0&&m.step===d.step&&m.stateHash===d.stateHash&&m.actionHash===d.actionHash,'diagnostic decision join mismatch');if(spec.observationView!==undefined)need(digest(m.observation)===digest(observedView(d.request,x.context.registryHash,spec.observationView).receipt),'model observation view mismatch');else need(m.observation===undefined,'unexpected observation view');return validateDiagnostic(m.diagnostic,d.action,m.usage,spec.decode)})
  need(digest(readFileSync(join(x.workspace,'registry.json'),'utf8'))===x.context.registryHash&&checkRevenueFixture(x.workspace,x.context.registryHash)===r.passed,'sealed checker mismatch')
  return {...base,...scoreEpisode(r,cap,x.plan.tasks[base.taskId].config),first:ds[0],diagnostics:ds,fieldAudit:resultFieldAudit({train:[c]},x.tasks).rows[0],commitHash:x.commitHash}
}
export function summarizePairs(rows,plan){
  need(rows.length===12&&new Set(rows.map(r=>r.taskId)).size===12&&rows.every(r=>plan.cases.some(c=>'revenue-'+c.id===r.taskId&&c.variant===r.variant&&c.pair===r.pair)),'incomplete or invalid paired cohort')
  const variants={}
  for(const a of ['A','B']){const g=rows.filter(r=>r.variant===a),valid=g.filter(r=>!r.infrastructureFailure),read=valid.filter(r=>r.readVerified),fields={}
    for(const k of ['decision','version','changePct','evidenceId'])fields[k]={applicable:read.filter(r=>Object.hasOwn(r.fieldAudit.fields,k)).length,matched:read.filter(r=>r.fieldAudit.fields[k]===true).length}
    const count=(rs)=>Object.fromEntries(categories.map(k=>[k,rs.filter(d=>d.category===k).length]).filter(([,v])=>v>0))
    variants[a]={planned:g.length,complete:valid.length,infra:g.length-valid.length,reads:read.length,strict:valid.filter(r=>r.success).length,conditionalStrict:read.filter(r=>r.success).length,conditionalDenominator:read.length,resultObjects:read.filter(r=>r.fieldAudit.format==='object').length,fields,firstCategories:count(valid.map(r=>r.first)),allCategories:count(valid.flatMap(r=>r.diagnostics)),otherPathFirst:valid.filter(r=>r.first.category==='disallowed-path').length}}
  const contrasts={};for(const metric of ['readVerified','success']){const p={both:0,neither:0,AOnly:0,BOnly:0,infraPairs:0};for(const pair of new Set(plan.cases.map(c=>c.pair))){const a=rows.find(r=>r.pair===pair&&r.variant==='A'),b=rows.find(r=>r.pair===pair&&r.variant==='B');need(a&&b,'missing prompt pair');if(a.infrastructureFailure||b.infrastructureFailure){p.infraPairs++;continue}p[a[metric]?(b[metric]?'both':'AOnly'):(b[metric]?'BOnly':'neither')]++}contrasts[metric]={...p,delta:p.infraPairs?null:(p.BOnly-p.AOnly)/6}}
  return {variants,contrasts}
}
export async function episode({p,c,spec,endpoint,remoteAuthority=null,groupAuthority=null,activateGroup=null,commitWitness=null}){
  need(Boolean(commitWitness)===(spec.commitAdmission===true)&&(!commitWitness||groupAuthority?.commitAdmission===true),'unexpected commit witness binding')
  need(Boolean(groupAuthority)===(spec.groupPublication===true)&&(!groupAuthority||(!remoteAuthority&&spec.executionGate==='outbox-delegate')),'unexpected group authority configuration')
  need(!activateGroup||typeof activateGroup==='function'&&groupAuthority?.bootstrap==='managed'&&spec.managedBootstrap===true,'unexpected bootstrap callback')
  need(Boolean(remoteAuthority)===(spec.remotePublication===true)&&(!remoteAuthority||spec.executionGate==='outbox-delegate'),'unexpected remote authority configuration')
  mkdirSync(p,{mode:0o700});syncDir(dirname(p));const pack=makeRevenuePack(join(p,'pack'),{campaignCases:[[c.id,c.observed,c.prompt,'heldout']]}),cp=join(p,'row-context.json'),diag=join(p,'diagnostics');atomicJson(cp,context(p,c,spec));mkdirSync(diag,{mode:0o700})
  if(spec.executionGate==='outbox-delegate'){
    const {initializeAuthority}=await import('./trajectory-publication-cas.mjs')
    initializeAuthority(join(p,'authority.sqlite'),c.observed,groupAuthority?{group:groupAuthority}:remoteAuthority?{remote:remoteAuthority}:{enableOutbox:true})
    if(activateGroup)await activateGroup(join(p,'authority.sqlite'))
  }
  let n=0
  const server=createServer(async(req,res)=>{try{
    if(commitWitness&&req.method==='GET'&&req.url==='/witnessHead'){res.end(JSON.stringify(await commitWitness.head()));return}
    if(commitWitness&&req.method==='POST'&&req.url==='/witnessReserveCommit'){
      let raw='';for await(const b of req){raw+=b;need(raw.length<=32768,'witness request size')}
      const args=JSON.parse(raw);need(Array.isArray(args)&&args.length===2,'invalid witness args')
      res.end(JSON.stringify(await commitWitness.reserveCommit(...args)));return
    }
    need(req.method==='POST'&&['/v1/chat/completions','/chat/completions'].includes(req.url),'invalid proxy request');let raw='';for await(const b of req){raw+=b;need(raw.length<=1048576,'request size')}
    const q=JSON.parse(raw);need(q.model===model&&q.temperature===0&&n<spec.maxSteps,'policy protocol mismatch')
    const view=spec.observationView===undefined?null:observedView(q,context(p,c,spec).registryHash,spec.observationView);const resp=await fetch(localEndpoint(endpoint)+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:view?JSON.stringify(view.request):raw,signal:AbortSignal.timeout(spec.requestTimeout)});need(resp.ok,'generation request failed');const body=await resp.json(),a=body.choices[0].message,action={role:'assistant',content:a.content??null,tool_calls:a.tool_calls??[]}
    validateDiagnostic(body.trajectory_diagnostic,action,body.usage,spec.decode);const step=++n;atomicJson(join(diag,`step-${step}.json`),{step,stateHash:stateDigest('openai',q),actionHash:digest(action),usage:body.usage,diagnostic:body.trajectory_diagnostic,...(view?{observation:view.receipt}:{})})
    res.setHeader('content-type','application/json');res.end(JSON.stringify(body))
  }catch{res.statusCode=409;res.end('diagnostic proxy rejected request')}})
  try{await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
    const env={...process.env,HOME:join(p,'home'),USERPROFILE:join(p,'home'),DSH_HOME:join(p,'dsh'),HINDSIGHT_API_URL:'http://127.0.0.1:9',HINDSIGHT_AUTO_INJECT:'none',HINDSIGHT_EVAL_HINT:'none',HINDSIGHT_EVAL_LLM_PROVIDER:'openai',HINDSIGHT_EVAL_LLM_BASE_URL:'http://127.0.0.1:'+server.address().port,HINDSIGHT_EVAL_LLM_MODEL:model,HINDSIGHT_EVAL_LLM_API_KEY:'',HINDSIGHT_EVAL_ALLOW_SHELL:'false',HINDSIGHT_EVAL_MAX_STEPS:String(spec.maxSteps),HINDSIGHT_EVAL_LLM_REQUEST_TIMEOUT_MS:String(spec.requestTimeout),HINDSIGHT_EVAL_TRAJECTORY_DIR:pack.captured,HINDSIGHT_EVAL_TRAJECTORY_EXECUTION:'true'}
    if(commitWitness)env[COMMIT_WITNESS_ENV]='http://127.0.0.1:'+server.address().port;else delete env[COMMIT_WITNESS_ENV]
    if(spec.executionGate)env[GATE_ENV]=JSON.stringify(gateConfig(spec.executionGate,'revenue-'+c.id,context(p,c,spec).registryHash,digest(c.prompt)));else delete env[GATE_ENV]
    const cli=await launch([join(here,'ab.mjs'),'--tasks',join(p,'pack','tasks.json'),'--arms','A0','--agent-preset','openai','--no-isolate','--no-rubric','--repeats','1','--attempts','1','--timeout',String(spec.timeout),'--report',join(p,'pack','report.json'),'--durable-row-context',cp],env)
    need(digest(await identity(endpoint))===digest(spec.identity),'post policy mismatch');const commitHash=existsSync(join(p,'row-commit.json'))?openRow(cp).commitHash:null
    const diagnosticsHash=digest(readdirSync(diag).sort().map(f=>fileSha(join(diag,f),{sync:true})));atomicJson(join(p,'post.json'),{runHash:digest(spec),identityHash:digest(spec.identity),commitHash,diagnosticsHash,cli})
    return readEpisode(p,c,spec)
  }finally{server.closeAllConnections?.();await new Promise(ok=>server.close(ok))}
}
export async function evaluatePromptPairs({out,endpoint,seed=7203,arm='mixed_cdup',decode=96,maxSteps=4,requestTimeout=300000,timeout=600000,maxNew=12,recoverLock=false,...params}){
  need(Number.isInteger(decode)&&decode>=1&&decode<=512&&Number.isInteger(maxSteps)&&maxSteps>=3&&maxSteps<=10&&Number.isInteger(requestTimeout)&&requestTimeout>=1000&&requestTimeout<=600000&&Number.isInteger(timeout)&&timeout>=1000&&timeout<=600000&&Number.isInteger(maxNew)&&maxNew>=0&&maxNew<=12,'invalid bounds')
  const b=bindings(params),plan=freezePromptPairs(b.campaign,seed),i=await identity(endpoint);verifyIdentity(i,arm,b,decode);need(i.decode_diagnostics===SCHEMA,'policy must opt in to decode diagnostics')
  const spec={schema:'dsh-hindsight-tuner/prompt-diagnostic-run@1',planHash:digest(plan),identity:i,decode,maxSteps,requestTimeout,timeout,implementationHashes:codeHashes(),model,oneAttempt:true}
  const root=resolve(out);if(!existsSync(root)){mkdirSync(root,{mode:0o700});atomicJson(join(root,'plan.json'),plan);atomicJson(join(root,'run.json'),spec)}else{directory(root);need(digest(load(join(root,'run.json')))===digest(spec)&&digest(load(join(root,'plan.json')))===digest(plan),'resume protocol/plan changed')}
  const lock=join(root,'writer-lock.json'),mine={host:hostname(),pid:process.pid,nonce:randomUUID()}
  if(existsSync(lock)){const prev=load(lock);let alive=true;try{process.kill(prev.pid,0)}catch(e){alive=e.code!=='ESRCH'}need(recoverLock&&(prev.host!==mine.host||!alive)&&digest(load(lock))===digest(prev),'explicit abandoned writer recovery required');renameSync(lock,join(root,'recovered-lock-'+randomUUID()+'.json'));syncDir(root)}
  atomicJson(lock,mine)
  try{let launched=0;const rows=[];for(const c of plan.cases){const p=join(root,'revenue-'+c.id);if(existsSync(p)){rows.push(readEpisode(p,c,spec));continue}if(launched>=maxNew)continue;need(digest(await identity(endpoint))===digest(i),'pre policy mismatch');const r=await episode({p,c,spec,endpoint});rows.push(r);launched++;console.log(JSON.stringify({taskId:r.taskId,variant:r.variant,success:r.success,read:r.readVerified,category:r.first?.category,infra:r.infrastructureFailure}))}
    if(rows.length<12)return {status:'incomplete',planned:12,attempted:rows.length}
    const summary={schema:'dsh-hindsight-tuner/prompt-diagnostic-summary@1',scope:'one fixed checkpoint; two predeclared V11 prompt variants crossed on six fresh synthetic registries; not four-arm efficacy; no training/export; conditional counts describe read-reached cases, not causal calculation-only comparison',runHash:digest(spec),rows,...summarizePairs(rows,plan),optimizerUpdates:0};const f=join(root,'summary.json');if(existsSync(f))need(digest(load(f))===digest(summary),'summary mismatch');else atomicJson(f,summary);return summary
  }finally{need(digest(load(lock))===digest(mine),'writer lock changed');unlinkSync(lock);syncDir(root)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{let a=process.argv.slice(2),o={};need(a.length%2===0,'expected option pairs');for(let j=0;j<a.length;j+=2){const k=a[j].slice(2);need(['out','endpoint','seed','arm','decode','maxSteps','requestTimeout','timeout','maxNew','recoverLock','resultPath','resultSha','planPath','proofPath','campaignPath'].includes(k)&&!Object.hasOwn(o,k),'invalid option');o[k]=['seed','decode','maxSteps','requestTimeout','timeout','maxNew'].includes(k)?Number(a[j+1]):k==='recoverLock'?a[j+1]==='true':a[j+1]}const r=await evaluatePromptPairs(o);console.log(JSON.stringify(r.status==='incomplete'?r:{variants:r.variants,contrasts:r.contrasts},null,2))}catch(e){console.error('prompt-diagnostic:',e.message);process.exitCode=1}}
