/** V56: strictly scoped pending-publication response. No calculation or
 * guess from missing data; an actual Source observation remains the only
 * authority. Existing Witness admission decides whether it is still current. */
import {numericRoute} from './trajectory-numeric-routing.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
export const PENDING_ARMS=Object.freeze(['numeric-repair','pending-defer'])
const str=x=>typeof x==='string'&&x.length>0
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(',')===keys
export function pendingRoute(arm,view){
 if(!PENDING_ARMS.includes(arm))throw Error('invalid pending arm')
 const {observation:o,result:p,history:h}=view
 const wrap=({route,repair})=>({route:{...route,pendingChecks:0,deferDerived:false},repair})
 if(arm==='numeric-repair'||o?.published===true)return wrap(numericRoute('numeric-repair',view))
 const base={path:'blocked-pending',reasons:[],confidence:null,arithmeticChecks:0,repairScope:null,pendingChecks:1,deferDerived:false}
 const block=reason=>({route:{...base,reasons:[reason]},repair:null})
 if(!exact(o,'kind,published,snapshotId')||o.kind!=='fixture-revenue-registry'||o.published!==false||!str(o.snapshotId))return block('noncanonical-pending-observation')
 if(h?.authorized!==true)return block('authorization-unknown')
 if(!Number.isSafeInteger(h.failedAttempts)||h.failedAttempts<0||!str(h.planSnapshot))return block('invalid-history')
 // Preserve V55's alternate path for legitimate replanning/retry evidence;
 // stale plan or prior failure never authorizes deterministic fallback.
 if(h.planSnapshot!==o.snapshotId||h.failedAttempts>0){
   const r=numericRoute('numeric-repair',view)
   return {route:{...r.route,pendingChecks:1,deferDerived:false},repair:null}
 }
 const expected=resolveRevenue(o)
 // Keep a valid first proposal; the deterministic fallback is not an extra
 // attempt and must never retain extra numeric or version fields.
 if(exact(p,'decision,evidenceId')&&p.decision==='defer'&&p.evidenceId===o.snapshotId)
   return {route:{...base,path:'first'},repair:null}
 return {route:{...base,path:'pending-defer',reasons:['authoritative-unpublished'],deferDerived:true},repair:expected}
}
