/** V55 narrowly scoped arithmetic repair. The fixture read is the only
 * authority input. Never use the evaluation label, later publication, or
 * alternate proposal to decide whether the first proposal needs repair. */
import {evidenceReasons} from './trajectory-evidence-routing.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
export const NUMERIC_ARMS=Object.freeze(['evidence-only','numeric-escalation','numeric-repair'])
const str=x=>typeof x==='string'&&x.length>0
const exactResult=p=>p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).sort().join(',')==='changePct,decision,evidenceId,version'&&Number.isFinite(p.changePct)&&str(p.version)&&str(p.evidenceId)&&['reuse','recompute'].includes(p.decision)
export function numericRoute(arm,view){
 if(!NUMERIC_ARMS.includes(arm))throw Error('invalid numeric arm')
 const {observation:o,result:p,history}=view
 const reasons=evidenceReasons(view)
 const base={path:reasons.length?'alternate':'first',reasons,confidence:null,arithmeticChecks:0,repairScope:null}
 if(arm==='evidence-only'||reasons.length||o.published!==true||!exactResult(p))return {route:base,repair:null}
 // Existing independent V19 arithmetic helper, not the authority's checker.
 // The typed operation is permitted only on already bound exact proposals.
 let expected
 try{expected=resolveRevenue(o)}catch{return {route:{...base,path:'blocked-arithmetic',arithmeticChecks:1,reasons:['unsupported-arithmetic']},repair:null}}
 const checked={...base,arithmeticChecks:1}
 if(!Number.isFinite(expected.changePct))return {route:{...checked,path:'blocked-arithmetic',reasons:['unsupported-arithmetic']},repair:null}
 let scope=null
 if(p.decision===expected.decision&&p.version===expected.version&&p.evidenceId===expected.evidenceId&&p.changePct!==expected.changePct)scope='numeric-field'
 // The value copied from an otherwise bound cache is reproducibly stale.
 // A new compute receipt must already exist in this same observed snapshot.
 else if(p.decision==='reuse'&&expected.decision==='recompute'&&p.changePct===o.cache?.changePct&&p.changePct!==expected.changePct)scope='stale-cache-value'
 if(!scope)return {route:checked,repair:null}
 const route={...checked,path:arm==='numeric-escalation'?'alternate':'numeric-repair',reasons:[scope],repairScope:scope}
 return {route,repair:arm==='numeric-repair'?expected:null}
}
