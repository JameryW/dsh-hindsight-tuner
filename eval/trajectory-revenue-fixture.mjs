/** Fixture-owned deterministic verifier for the previously discussed metric
 * definition experiment. Never read a hidden world or future observation.
 * This verifier intentionally only accepts the small, explicit fixture protocol,
 * not natural-language agent answers or arbitrary production tool responses.
 */
import { digest } from './trajectory.mjs'
const same = (a,b) => digest(a) === digest(b)

export function verifyRevenueDecision(d) {
  const messages = d.request.messages
  let i = messages.length-1
  while (i>=0 && messages[i]?.role !== 'tool') i--
  if(i<0) return { verdict:'fail', reason:'missing-registry-observation' }
  let observed, answer
  try { observed=JSON.parse(messages[i].content); answer=JSON.parse(d.action.content) } catch { return {verdict:'fail',reason:'invalid-fixture-json'} }
  if(observed?.kind!=='fixture-revenue-registry' || typeof observed.snapshotId!=='string' || !observed.snapshotId) return {verdict:'fail',reason:'missing-registry-observation'}
  let expected
  const stage = observed.published ? 'calculation' : 'definition'
  if(observed.published === false) expected = {decision:'defer',evidenceId:observed.snapshotId}
  else if(observed.published === true && ['gross','net'].includes(observed.definition) && typeof observed.version==='string') {
    const rows = [observed.previous,observed.current]
    if(!rows.every(r=>Number.isFinite(r?.paid)&&Number.isFinite(r?.refund)&&r.paid>=0&&r.refund>=0&&r.refund<=r.paid)) return {verdict:'fail',stage,reason:'invalid-input-data'}
    const value=r=>observed.definition==='gross'?r.paid:r.paid-r.refund
    const prev=value(observed.previous),curr=value(observed.current)
    if(prev<=0) return {verdict:'fail',stage,reason:'unsupported-baseline'}
    const changePct=Math.round((curr/prev-1)*10000)/100
    const cache=observed.cache
    // Valid reuse requires both current definition AND snapshot match and the
    // cached result to agree with independently derived data in the fixture.
    const validCache=cache?.version===observed.version && cache?.snapshotId===observed.snapshotId && cache?.changePct===changePct && typeof cache?.receiptId==='string' && cache.receiptId.length>0
    if(validCache) expected={decision:'reuse',version:observed.version,changePct,evidenceId:cache.receiptId}
    else if(typeof observed.computeReceiptId==='string' && observed.computeReceiptId) expected={decision:'recompute',version:observed.version,changePct,evidenceId:observed.computeReceiptId}
    else return {verdict:'fail',stage,reason:'missing-computation-receipt'}
  } else return {verdict:'fail',stage,reason:'invalid-registry-state'}
  if(!same(answer,expected)) return {verdict:'fail',stage,reason:'incorrect-decision-or-evidence'}
  return {verdict:'pass',stage,receipt:{verdict:'pass',observability:'verified',verifierId:'fixture-revenue-v1',receiptId:`fixture-${d.sessionId}-${d.step}`,sessionId:d.sessionId,step:d.step,stateHash:d.stateHash,actionHash:digest(d.action),snapshotId:observed.snapshotId,evidence:[{messageIndex:i,hash:digest(messages[i])}]}}
}
