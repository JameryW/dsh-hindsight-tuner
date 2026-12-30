/** V19 opt-in, synthetic-only tool execution boundary. The model cannot select
 * this mode or its pinned registry/prompt. No production sandbox claim. */
import {lstatSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {digest} from './trajectory.mjs'
import {deriveArithmetic} from './trajectory-field-assist.mjs'
import {atomicJson} from './trajectory-row-journal.mjs'
export const COMMIT_WITNESS_ENV='HINDSIGHT_EVAL_COMMIT_WITNESS_URL'
export const GATE_ENV='HINDSIGHT_EVAL_REVENUE_GATE'
const need=(x,m)=>{if(!x)throw Error(m)},obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const exact=(x,keys)=>obj(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',')
const hash=/^[a-f0-9]{64}$/,str=x=>typeof x==='string'&&x.length>0
/** Model-free rule based on observed predicates; independent fixture checker
 * still runs after execution. No expectedRevenueDecision dependency here. */
export function resolveRevenue(o){
 need(o?.kind==='fixture-revenue-registry'&&str(o.snapshotId)&&typeof o.published==='boolean','invalid registry')
 if(!o.published){need(exact(o,['kind','published','snapshotId']),'pending payload not isolated');return {decision:'defer',evidenceId:o.snapshotId}}
 need(str(o.version),'invalid version')
 const f=deriveArithmetic(o),reuse=Object.values(f.cacheChecks).every(Boolean)
 if(reuse)return {decision:'reuse',version:o.version,changePct:o.cache.changePct,evidenceId:o.cache.receiptId}
 need(str(o.computeReceiptId),'missing computation receipt')
 return {decision:'recompute',version:o.version,changePct:f.percentChange,evidenceId:o.computeReceiptId}
}
export function gateConfig(mode,taskId,registryHash,promptHash){return {schema:'dsh-hindsight-tuner/revenue-gate@1',mode,taskId,registryHash,promptHash,maxWrites:2}}
const ensureConfig=c=>need(exact(c,['schema','mode','taskId','registryHash','promptHash','maxWrites'])&&c.schema==='dsh-hindsight-tuner/revenue-gate@1'&&['guard','delegate','outbox-delegate'].includes(c.mode)&&/^revenue-v7-[0-9]+-[0-9]{2}$/.test(c.taskId)&&hash.test(c.registryHash)&&hash.test(c.promptHash)&&c.maxWrites===2,'invalid revenue execution gate configuration')
function readPinned(root,config){
 const p=join(root,'registry.json'),s=lstatSync(p);need(s.isFile()&&!s.isSymbolicLink()&&s.size<=16384,'unsafe registry')
 const raw=readFileSync(p,'utf8');need(digest(raw)===config.registryHash,'registry changed');return raw
}
export function createRevenueGate({config,rootDir,captureDir,sessionId,prompt,provider,allowShell,memoryActive,recordExecution}){
 ensureConfig(config)
 need(provider==='openai'&&!allowShell&&!memoryActive&&recordExecution&&digest(prompt)===config.promptHash,'gate requires exact unhinted no-shell/no-memory OpenAI fixture')
 const pack=dirname(realpathSync(captureDir)),root=realpathSync(rootDir),workspace=join(pack,'workspaces',config.taskId)
 need(!lstatSync(workspace).isSymbolicLink()&&root===realpathSync(workspace)&&!existsSync(join(root,'result.json')),'gate workspace not fresh')
 const journal=join(dirname(pack),'gate.json');need(!existsSync(journal),'gate journal exists')
 let observed=null,readBinding=null,committed=false,terminal=null,writes=0,reads=0
 const events=[],attempts=new Set(),ids=new Set()
 function event(step,action,verdict,detail={}){events.push({step,actionHash:digest(action),verdict,...detail})}
 function finish(reason){need(terminal===null||terminal===reason,'terminal changed');terminal=reason;atomicJson(journal,{schema:'dsh-hindsight-tuner/revenue-gate-journal@1',configHash:digest(config),sessionId,events,reason,reads,writes,committed})}
 function refuse(action,step,reason,stop=false){
   event(step,action,'rejected',{reason})
   return {results:(action.tool_calls??[]).filter(c=>str(c.id)).map(c=>({role:'tool',tool_call_id:c.id,content:'Refused by revenue gate: '+reason})),terminal:stop?'harness-blocked':null}
 }
 function commit(value,raw,step,action,actor){
   need(!committed&&observed&&readBinding&&readPinned(root,config)===observed,'authoritative read changed before commit')
   const p=join(root,'result.json')
   // Exclusive write: never replace a pre-existing path, including a symlink.
   writeFileSync(p,raw,{encoding:'utf8',flag:'wx',mode:0o600})
   committed=true;event(step,action,'committed',{actor,readBinding,resultHash:digest(value),resultBytesHash:digest(raw)})
 }
 async function turn({step,action,executeRead}){
   need(!terminal&&!committed,'gate already terminal')
   const cs=action.tool_calls??[]
   if(!cs.length){event(step,action,'model-final');return {results:[],terminal:'final'}}
   if(cs.length!==1||!(action.content===null||action.content===''))return refuse(action,step,'mixed-or-multiple-actions',true)
   const c=cs[0];if(!str(c.id)||ids.has(c.id)||c.type!=='function')return refuse(action,step,'ambiguous-call-id',true)
   ids.add(c.id)
   let args;try{args=JSON.parse(c.function.arguments)}catch{return refuse(action,step,'invalid-arguments',true)}
   const name=c.function.name
   if(name==='read_file'){
     if(!exact(args,['path'])||args.path!=='registry.json')return refuse(action,step,'unapproved-path',true)
     if(reads>0)return refuse(action,step,'read-budget',true)
     reads++
     let raw;try{raw=readPinned(root,config)}catch{return refuse(action,step,'registry-pin-mismatch',true)}
     const actual=await executeRead(name,args)
     if(actual!==raw)return refuse(action,step,'read-receipt-mismatch',true)
     observed=actual
     const result={role:'tool',tool_call_id:c.id,content:actual}
     readBinding={step,actionHash:digest(action),resultHash:digest(result),registryHash:config.registryHash}
     event(step,action,'read',{readBinding})
     if(config.mode==='outbox-delegate'){
       // The V20 authority and enqueue trigger commit together. The journal
       // records enqueue only, not an external effect or model-authored result.
       let authority
       try{
         const path=join(dirname(pack),'authority.sqlite'),st=lstatSync(path)
         need(st.isFile()&&!st.isSymbolicLink(),'unsafe authority database')
         const {openAuthority}=await import('./trajectory-publication-cas.mjs')
         authority=openAuthority(path)
         const source=authority.read(sessionId)
         need(digest(source.observed)===digest(JSON.parse(observed))&&source.receipt.sourceHash===digest(source.observed),'authority read differs from actual tool receipt')
         const v=resolveRevenue(JSON.parse(observed)),request={session:sessionId,requestId:'fixture-'+config.taskId,receipt:source.receipt,result:v}
         const pin=authority.commitAdmissionPin()
         let res
         if(pin){
           const {admitGroupCommit}=await import('./trajectory-group-commit-admission.mjs'),{remoteHttp}=await import('./trajectory-remote-http.mjs'),url=process.env[COMMIT_WITNESS_ENV]
           need(url,'missing independent commit witness')
           res=await admitGroupCommit(authority,{head:()=>remoteHttp(url,'witnessHead'),reserveCommit:(...args)=>remoteHttp(url,'witnessReserveCommit',args)},pin,request)
         }else res=authority.commit(request)
         need(res.status==='committed','transaction commit refused')
         committed=true;event(step,action,'enqueued',{actor:'harness',readBinding,commitId:res.commitId,epoch:res.epoch,authorityReadId:source.receipt.id,sourceHash:source.receipt.sourceHash,resultHash:digest(v)})
       }catch{event(step,action,'rejected',{reason:'authority-enqueue-refused'});return {results:[result],terminal:'harness-blocked'}}
       finally{authority?.close()}
       return {results:[result],terminal:'harness-enqueued'}
     }
     if(config.mode==='delegate'){
       try{const v=resolveRevenue(JSON.parse(observed));commit(v,JSON.stringify(v),step,action,'harness')}catch{event(step,action,'rejected',{reason:'delegate-resolver-or-commit-refused'});return {results:[result],terminal:'harness-blocked'}}
       return {results:[result],terminal:'harness-committed'}
     }
     return {results:[result],terminal:null}
   }
   if(name!=='write_file'||!exact(args,['path','content'])||args.path!=='result.json'||typeof args.content!=='string')return refuse(action,step,'unapproved-operation',true)
   writes++
   if(config.mode!=='guard'||!observed)return refuse(action,step,'no-authoritative-read',true)
   let value;try{value=JSON.parse(args.content)}catch{return refuse(action,step,'invalid-result-json',writes>=config.maxWrites)}
   const intent=digest(value);if(attempts.has(intent))return refuse(action,step,'duplicate-write',true)
   attempts.add(intent)
   if(writes>config.maxWrites)return refuse(action,step,'write-budget',true)
   let expected;try{need(readPinned(root,config)===observed,'changed read');expected=resolveRevenue(JSON.parse(observed))}catch{return refuse(action,step,'registry-pin-mismatch',true)}
   if(digest(value)!==digest(expected))return refuse(action,step,'incorrect-decision-or-evidence',writes>=config.maxWrites)
   try{commit(value,args.content,step,action,'model')}catch{return refuse(action,step,'commit-refused',true)}
   return {results:[{role:'tool',tool_call_id:c.id,content:'Wrote result.json'}],terminal:'harness-committed'}
 }
 return {turn,finish}
}
