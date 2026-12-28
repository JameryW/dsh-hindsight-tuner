/** Fixture-only subprocess. Deliberately unsafe split check/write comparator
 * exists here, never in the transactional authority API. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {digest} from './trajectory.mjs'
const path=process.argv[2],a=openAuthority(path)
const db=new DatabaseSync(path);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
const refusal=reason=>({status:'rejected',reason}),state=()=>db.prepare('SELECT a.*,s.source_hash,s.source FROM authority a JOIN snapshots s ON s.epoch=a.epoch WHERE singleton=1').get()
let prepared=null
function precheck(p){
 const {session,requestId,receipt,result}=p,r=db.prepare('SELECT r.*,s.source FROM reads r JOIN snapshots s ON r.epoch=s.epoch WHERE r.id=?').get(receipt.id),cur=state()
 prepared=null
 if(!r||r.session!==session||receipt.session!==session||r.purpose!==receipt.purpose||r.epoch!==receipt.epoch||r.source_hash!==receipt.sourceHash)return refusal('unbound-read')
 if(r.purpose!=='current')return refusal('archive-not-current')
 if(cur.epoch!==r.epoch||cur.source_hash!==r.source_hash)return refusal('stale-epoch')
 if(digest(resolveRevenue(JSON.parse(r.source)))!==digest(result))return refusal('incorrect-result')
 if(cur.current_commit!==null)return refusal('already-committed')
 prepared={session,requestId,receipt,result}
 return {status:'prepared',epoch:r.epoch}
}
function uncheckedWrite(){
 if(!prepared)return refusal('not-prepared')
 const {session,requestId,receipt,result}=prepared;prepared=null
 db.exec('BEGIN IMMEDIATE')
 try{const id=randomUUID()
   db.prepare('INSERT INTO commits VALUES (?,?,?,?,?,?,?)').run(id,receipt.epoch,session,requestId,receipt.id,digest(result),JSON.stringify(result))
   // Deliberately no compare of the active epoch: the race being measured.
   db.prepare('UPDATE authority SET current_commit=? WHERE singleton=1').run(id)
   db.exec('COMMIT');return {status:'committed',commitId:id,epoch:receipt.epoch}
 }catch(e){db.exec('ROLLBACK');throw e}
}
function audit(){
 const active=state(),rows=db.prepare('SELECT c.*,r.purpose,r.epoch AS read_epoch,r.source_hash AS read_hash,r.session AS read_session FROM commits c JOIN reads r ON c.read_id=r.id ORDER BY c.id').all()
 return {activeEpoch:active.epoch,source:JSON.parse(active.source),currentPointer:active.current_commit,commits:rows.map(x=>({...x,result:JSON.parse(x.result)})),safeCurrent:a.current()}
}
process.on('message',m=>{
 try{let value
   switch(m.op){
     case 'read':value=a.read(...m.args);break
     case 'publish':value=a.publish(...m.args);break
     case 'commit':value=a.commit(...m.args);break
     case 'current':value=a.current();break
     case 'archive':value=a.archive(...m.args);break
     case 'precheck':value=precheck(...m.args);break
     case 'uncheckedWrite':value=uncheckedWrite();break
     case 'audit':value=audit();break
     case 'close':a.close();db.close();process.send({id:m.id,value:true},()=>process.exit(0));return
     default:throw Error('unknown worker operation')
   }
   process.send({id:m.id,value})
 }catch(e){process.send({id:m.id,error:e.message})}
})
process.send({ready:true,pid:process.pid})
