/** Opt-in integration with a real local Qwen2.5 tokenizer; no network/model.
 * Usage: node test/trajectory-tokenize-real.mjs --tokenizer /local/model-tokenizer [--python /venv/bin/python]
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const opt=process.argv.slice(2),token=opt[0]==='--tokenizer'?opt[1]:null
assert.ok(token&&(opt.length===2||(opt.length===4&&opt[2]==='--python'&&opt[3])),'explicit local tokenizer required')
const py=opt.length===4?['--python',opt[3]]:[]
const root=mkdtempSync(join(tmpdir(),'trajectory-token-real-'))
const fixture=join(root,'fixture')
const js=f=>fileURLToPath(new URL(f,import.meta.url))
const run=args=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024,windowsHide:true})
const checked=args=>{const p=run(args);assert.equal(p.status,0,`${p.stderr}\n${p.stdout.slice(-2000)}`);return p}
const load=p=>JSON.parse(readFileSync(p,'utf8'))
const jsonl=p=>readFileSync(p,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
let checks=0
try{
  checked([js('./trajectory-label.mjs'),'--export-fixture',fixture])
  const cli=js('../eval/trajectory-tokenize.mjs')
  const test=(provider,name,budget,kind,mode='0')=>{
    const out=join(root,name);checked([cli,'--input',join(fixture,provider),'--tokenizer',token,'--out',out,'--budget',String(budget),'--budget-kind',kind,'--min-draws',mode,'--expand','true',...py]);const m=load(join(out,'token-manifest.json'))
    assert.equal(m.tokenizer.profile,'qwen2.5-chatml-tools@1');assert.ok(m.tokenizer.configured_context_limit>=m.max_length);assert.equal(m.comparison.equal_budget,true)
    const pool=jsonl(join(out,'tokenized.jsonl'));for(const p of pool){assert.equal(p.labels.slice(0,p.prefix_tokens).every(t=>t===-100),true);assert.deepEqual(p.labels.slice(p.prefix_tokens),p.input_ids.slice(p.prefix_tokens));assert.equal(p.input_ids.at(-1),m.tokenizer.eos_id);assert.equal(p.labels.filter(t=>t!==-100).length,p.supervised_tokens)}
    for(const arm of ['uniform','cdup']){const rows=jsonl(join(out,arm+'.jsonl'));const sup=rows.reduce((s,r)=>s+r.labels.filter(t=>t!==-100).length,0),seq=rows.reduce((s,r)=>s+r.input_ids.length,0);assert.equal(sup,m.comparison[arm].supervised_tokens);assert.equal(seq,m.comparison[arm].sequence_tokens);assert.equal(kind==='supervised'?sup:seq,budget);assert.ok(rows.every(r=>r.input_ids.length===r.labels.length&&r.labels.length===r.attention_mask.length))}
    if(mode==='1')assert.ok(pool.every(r=>r.uniform_draws>=1&&r.cdup_draws>=1));checks++;console.log(`${provider}/${kind}: ${budget} exact ${kind} tokens per arm; ${pool.length} verified decisions; uniform/cdup supervised ${m.comparison.uniform.supervised_tokens}/${m.comparison.cdup.supervised_tokens}, processed ${m.comparison.uniform.sequence_tokens}/${m.comparison.cdup.sequence_tokens}`)
    return m
  }
  const o=test('openai','openai-sup',1000,'supervised');assert.equal(o.unique_decisions,9);assert.equal(o.comparison.stage_supervised_mix_changed,true)
  test('anthropic','anthropic-sup',1000,'supervised');test('openai','openai-min',1000,'supervised','1');test('openai','openai-seq',30000,'sequence','1')
  // Mutating a verified export cannot be laundered through the tokenizer.
  const bad=join(root,'bad');mkdirSync(bad);copyFileSync(join(fixture,'openai','manifest.json'),join(bad,'manifest.json'));const modified=jsonl(join(fixture,'openai','decisions.jsonl'));modified[0].target.content='forged';writeFileSync(join(bad,'decisions.jsonl'),modified.map(JSON.stringify).join('\n')+'\n')
  const r=run([cli,'--input',bad,'--tokenizer',token,'--out',join(root,'bad-out'),'--budget','1000',...py]);assert.notEqual(r.status,0);assert.match(r.stderr,/manifest\/hash mismatch/);checks++
  console.log(`real tokenizer integration: ${checks} groups passed; actual local tokenizer, synthetic eval, no model training`)
}finally{rmSync(root,{recursive:true,force:true})}
