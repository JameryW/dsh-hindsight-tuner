#!/usr/bin/env node
/** Local, explicit-only CLI. No model, upload, network, or training. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compileTrajectories, digest, parseTrajectory, LABEL_SCHEMA } from './trajectory.mjs'
import { produceDecisionLabels } from './trajectory-label.mjs'

function loadJson(file) { return JSON.parse(readFileSync(file, 'utf8')) }
function loadCaptures(dir) {
  return readdirSync(dir, { withFileTypes:true }).filter(e => e.isFile() && e.name.endsWith('.trajectory.jsonl')).sort((a,b)=>a.name.localeCompare(b.name)).map(e => {
    const cap = parseTrajectory(readFileSync(join(dir,e.name),'utf8'))
    if (e.name !== `${cap.header.sessionId}.trajectory.jsonl`) throw new Error('capture filename/session mismatch')
    return cap
  })
}
function args(argv) {
  const [mode,...rest] = argv, out={ mode }
  const allowed = new Set(['--report','--captures','--labels','--plan','--out','--budget','--ratio','--threshold'])
  for (let i=0;i<rest.length;i+=2) {
    if (!allowed.has(rest[i]) || !rest[i+1] || rest[i+1].startsWith('--') || Object.hasOwn(out,rest[i].slice(2))) throw new Error(`invalid argument: ${rest[i]}`)
    out[rest[i].slice(2)] = rest[i+1]
  }
  if (!['inspect','label','compile'].includes(mode) || !out.report || !out.captures || !out.out || (mode==='compile' && !out.labels) || (mode==='label' && !out.plan)) throw new Error('Usage: trajectory-export.mjs inspect|label|compile --report report.json --captures DIR --out NEW_DIR [--plan plan.json | --labels labels.json --budget N --ratio N --threshold F]')
  return out
}
function main() {
  const opt=args(process.argv.slice(2)), report=loadJson(opt.report), captures=loadCaptures(opt.captures)
  if (!Array.isArray(report.rows)) throw new Error('eval report must contain rows')
  const folder=resolve(opt.out)
  // Do all validation before touching output. mkdir refuses overwrite; local output only.
  let result
  if (opt.mode==='inspect') {
    const bySession = new Map(report.rows.filter(r=>r.sessionId).map(r=>[r.sessionId,r]))
    const taskIds = [...new Set(report.rows.map(r=>r.taskId))].sort()
    result = {
      schema:LABEL_SCHEMA,
      tasks:Object.fromEntries(taskIds.map(id=>[id,{split:'unassigned',family:''}])),
      families:{},
      decisions:captures.filter(c=>bySession.has(c.header.sessionId)).flatMap(c=>c.decisions.map(d=>({ sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,stage:'',decision:'mask',source:'observed',
        observedActionHash:d.actionHash, visibleMessages:d.request.messages.map((m,i)=>({messageIndex:i,hash:digest(m)})), receipt:null }))),
    }
  } else if (opt.mode==='label') {
    result=produceDecisionLabels({report,captures,plan:loadJson(opt.plan)})
  } else {
    result=compileTrajectories({report,captures,labels:loadJson(opt.labels),
      ...(opt.budget===undefined?{}:{budget:Number(opt.budget)}), ...(opt.ratio===undefined?{}:{ratio:Number(opt.ratio)}), ...(opt.threshold===undefined?{}:{threshold:Number(opt.threshold)})})
  }
  mkdirSync(folder,{mode:0o700})
  try {
    if (opt.mode==='inspect') {
      writeFileSync(join(folder,'labels.template.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'})
      console.log(`wrote ${result.decisions.length} decision label slots (all masked; no verifier receipts)`)
    } else if (opt.mode==='label') {
      writeFileSync(join(folder,'labels.json'),JSON.stringify(result.labels,null,2)+'\n',{mode:0o600,flag:'wx'})
      writeFileSync(join(folder,'label-audit.json'),JSON.stringify(result.audit,null,2)+'\n',{mode:0o600,flag:'wx'})
      console.log(`labelled ${result.audit.accepted} verified and ${result.audit.masked} masked decisions`)
    } else {
      const {examples,...manifest}=result
      const rows=examples.map(e=>JSON.stringify(e)).join('\n')
      writeFileSync(join(folder,'decisions.jsonl'),rows+(rows?'\n':''),{mode:0o600,flag:'wx'})
      writeFileSync(join(folder,'manifest.json'),JSON.stringify({...manifest,examplesHash:digest(examples)},null,2)+'\n',{mode:0o600,flag:'wx'})
      console.log(`exported ${examples.length} verified decision targets; ${manifest.decisionBudget} draws per arm`)
    }
  } catch(e) { rmSync(folder,{recursive:true,force:true}); throw e }
}
try { main() } catch(e) { console.error(`trajectory-export: ${e.message}`); process.exitCode=1 }
