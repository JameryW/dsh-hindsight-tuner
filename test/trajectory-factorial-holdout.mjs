import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {makeCampaign} from '../eval/trajectory-collect.mjs'
import {digest} from '../eval/trajectory.mjs'
import {prepareHoldout} from '../eval/trajectory-factorial-holdout.mjs'
const dir=mkdtempSync(join(tmpdir(),'factorial-holdout-')),campaign=makeCampaign(7104,7204),path=join(dir,'campaign.json'),out=join(dir,'out'),hash=digest(campaign)
try{
  writeFileSync(path,JSON.stringify(campaign))
  await assert.rejects(prepareHoldout({campaignPath:path,campaignHash:'0'.repeat(64),out}),/frozen campaign hash mismatch/)
  assert.equal(existsSync(out),false)
  const proof=await prepareHoldout({campaignPath:path,campaignHash:hash,out})
  assert.equal(proof.holdoutEpisodes,6);assert.equal(proof.trainTaskIds.length,12)
  const exp=join(out,'candidate-export'),manifest=JSON.parse(readFileSync(join(exp,'manifest.json'),'utf8')),rows=readFileSync(join(exp,'decisions.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(manifest.purpose,'evaluation-only');assert.equal(manifest.comparisonReadiness.ready,false);assert.equal(digest(rows),proof.holdoutExamplesHash)
  assert.equal(rows.length,proof.holdoutUniqueDecisions);assert.ok(proof.heldoutTaskIds.every(id=>rows.some(r=>r.taskId===id)))
  assert.ok(rows.every(r=>r.source==='observed'&&proof.heldoutTaskIds.includes(r.taskId)&&!proof.trainTaskIds.includes(r.taskId)))
  console.log('factorial heldout: 6 actual oracle checker runs; frozen evaluation-only targets; no model')
}finally{rmSync(dir,{recursive:true,force:true})}
