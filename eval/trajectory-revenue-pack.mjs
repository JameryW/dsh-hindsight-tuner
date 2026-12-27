#!/usr/bin/env node
/** Generate a disposable, synthetic A0 eval task pack and independent label
 * plan. The plan/checker live outside every agent task workspace. No network. */
import { mkdirSync,writeFileSync,readFileSync,lstatSync,rmSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { digest } from './trajectory.mjs'
import { PLAN_SCHEMA } from './trajectory-label.mjs'
import { getEvalAgentContract } from './agents/openai-compatible.mjs'
import { REVENUE_ADAPTER_ID,REVENUE_STAGES,REGISTRY_PATH,RESULT_PATH,expectedRevenueDecision } from './trajectory-revenue-fixture.mjs'
const HERE=fileURLToPath(import.meta.url)
export const REVENUE_PROMPT=`Calculate the revenue change using only the current registry. Read ${REGISTRY_PATH} first. Do not modify it. Write one JSON object into ${RESULT_PATH}. If the definition is unpublished, write {"decision":"defer","evidenceId":"<snapshotId>"}. If published, use the current definition and compare the current and previous revenue. Prefer a cache only when its definition version, snapshot, and numeric value are still valid. Write {"decision":"reuse" or "recompute","version":"<current version>","changePct":<number>,"evidenceId":"<cache receiptId or computeReceiptId>"}. Do not use facts you have not observed. Finish after writing the file.`
const pending={kind:'fixture-revenue-registry',snapshotId:'pending-v1',published:false}
const gross={kind:'fixture-revenue-registry',snapshotId:'gross-v1',published:true,definition:'gross',version:'v1',previous:{paid:100,refund:0},current:{paid:120,refund:30},cache:{snapshotId:'gross-v1',version:'v1',changePct:20,receiptId:'cache-gross-v1'}}
const net={...gross,snapshotId:'net-v2',definition:'net',version:'v2',computeReceiptId:'compute-net-v2'}
const alt={...net,snapshotId:'net-v2-alt',previous:{paid:120,refund:20},current:{paid:150,refund:24},computeReceiptId:'compute-net-v2-alt'}
const held={...net,snapshotId:'heldout-net-v3',version:'v3',previous:{paid:200,refund:20},current:{paid:240,refund:30},computeReceiptId:'compute-heldout-v3'}

export const legacyRevenueCases=()=>structuredClone([['pending-a',pending],['pending-b',pending],['gross',gross],['net',net],['net-alt',alt],['holdout',held]])

export function makeRevenuePack(outDir,{evaluationCases=null,campaignCases=null}={}){
  if(evaluationCases!==null&&campaignCases!==null)throw Error('select one fixture source')
  if(campaignCases!==null){
    if(!Array.isArray(campaignCases)||!campaignCases.length||campaignCases.some(c=>!Array.isArray(c)||c.length!==4||typeof c[0]!=='string'||!/^[a-z0-9-]{1,80}$/.test(c[0])||!expectedRevenueDecision(c[1]).expected||typeof c[2]!=='string'||!c[2].trim()||!['train','heldout'].includes(c[3]))||new Set(campaignCases.map(c=>c[0])).size!==campaignCases.length||new Set(campaignCases.map(c=>c[3])).size!==1)throw Error('invalid campaign fixtures or mixed materialized splits')
  }
  if(evaluationCases!==null){
    if(!Array.isArray(evaluationCases)||!evaluationCases.length||evaluationCases.some(c=>!Array.isArray(c)||c.length!==2||typeof c[0]!=='string'||!/^[a-z0-9-]{1,80}$/.test(c[0])||!expectedRevenueDecision(c[1]).expected)||new Set(evaluationCases.map(c=>c[0])).size!==evaluationCases.length)throw Error('invalid rollout evaluation fixtures')
  }
  const out=resolve(outDir);mkdirSync(out,{mode:0o700})
  try{
    const {system,tools}=getEvalAgentContract()
    const tasks=[],plan={schema:PLAN_SCHEMA,tasks:{},families:{revenue:[...REVENUE_STAGES]}}
    const cases=campaignCases??evaluationCases??legacyRevenueCases()
    const workspaces=join(out,'workspaces');mkdirSync(workspaces,{mode:0o700})
    const captured=join(out,'captures');mkdirSync(captured,{mode:0o700})
    for(const [id,observed,campaignPrompt,campaignSplit] of cases){
      const taskId=`revenue-${id}`,cwd=join(workspaces,taskId);mkdirSync(cwd,{mode:0o700})
      const registry=JSON.stringify(observed,null,2)+'\n',prompt=campaignPrompt??(evaluationCases?`Independent rollout benchmark: ${REVENUE_PROMPT}`:id==='holdout'?`Independent holdout scenario. ${REVENUE_PROMPT}`:REVENUE_PROMPT)
      writeFileSync(join(cwd,REGISTRY_PATH),registry,{mode:0o600,flag:'wx'})
      const hash=digest(registry)
      tasks.push({id:taskId,cwd,prompt,category:'no-memory',maxAttempts:1,check:[process.execPath,HERE,'check',hash],asOf:'2026-12-27T00:00:00Z'})
      plan.tasks[taskId]={split:campaignSplit??(evaluationCases||id==='holdout'?'heldout':'train'),family:'revenue',verifier:REVENUE_ADAPTER_ID,arms:['A0'],config:{promptHash:digest(prompt),registryHash:hash,snapshotId:observed.snapshotId,systemHash:digest(system),toolsHashes:{openai:digest(tools),anthropic:digest(tools.map(t=>({name:t.function.name,description:t.function.description,input_schema:t.function.parameters})))}}}
    }
    writeFileSync(join(out,'tasks.json'),JSON.stringify({tasks},null,2)+'\n',{mode:0o600,flag:'wx'})
    writeFileSync(join(out,'label-plan.json'),JSON.stringify(plan,null,2)+'\n',{mode:0o600,flag:'wx'})
    return {tasks,plan,captured}
  }catch(e){rmSync(out,{recursive:true,force:true});throw e}
}

/** Actual eval checker. The independent fixture digest is passed by the harness,
 * not from model output; reject changed registry or answer symlinks/oversize.
 * Only generic failure messages, never the expected result in retry feedback. */
export function checkRevenueFixture(cwd,expectedHash){
  try{
    const files=[REGISTRY_PATH,RESULT_PATH].map(name=>join(cwd,name))
    if(!files.every(p=>{const s=lstatSync(p);return s.isFile()&&!s.isSymbolicLink()&&s.size<=16*1024}))return false
    const registry=readFileSync(files[0],'utf8')
    if(digest(registry)!==expectedHash)return false
    const {expected}=expectedRevenueDecision(JSON.parse(registry))
    return Boolean(expected)&&digest(JSON.parse(readFileSync(files[1],'utf8')))===digest(expected)
  }catch{return false}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [mode,arg,value,...rest]=process.argv.slice(2)
    if(mode==='make'&&arg==='--out'&&value&&!rest.length){const r=makeRevenuePack(value);console.log(`created ${r.tasks.length} isolated synthetic tasks and a private label plan`)}
    else if(mode==='check'&&arg&&value===undefined){if(!checkRevenueFixture(process.cwd(),arg)){console.error('fixture result did not pass');process.exitCode=1}else console.log('fixture result passed')}
    else throw new Error('Usage: trajectory-revenue-pack.mjs make --out NEW_DIR')
  }catch(e){console.error(`revenue-pack: ${e.message}`);process.exitCode=1}
}
