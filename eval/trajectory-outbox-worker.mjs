/** V21 isolated fixture subprocess. IPC barriers keep actual committed effects
 * separate from dispatcher acknowledgement and allow hard process termination. */
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {openAuthority} from './trajectory-publication-cas.mjs'
import {openOutbox} from './trajectory-publication-outbox.mjs'
import {resolveRevenue} from './trajectory-execution-gate.mjs'
import {digest} from './trajectory.mjs'
const path=process.argv[2],a=openAuthority(path),o=openOutbox(path)
let uncommitted=null
process.on('message',m=>{
 try{let value
   switch(m.op){
     case 'read':value=a.read(...m.args);break
     case 'commit':value=a.commit(...m.args);break
     case 'publish':value=a.publish(...m.args);break
     case 'claim':value=o.claim(...m.args);break
     case 'apply':value=o.apply(...m.args);break
     case 'ack':value=o.acknowledge(...m.args);break
     case 'inspect':value=o.inspect(...m.args);break
     case 'current':value=o.current();break
     case 'authorityCurrent':value=a.current();break
     // Fixture-only fault injection: hold actual uncommitted transaction
     // with a commit row/pointer/enqueue trigger, then parent kills process.
     case 'beginUncommitted':{
       const [session,requestId,receipt,source]=m.args,v=resolveRevenue(source),id=randomUUID()
       uncommitted=new DatabaseSync(path);uncommitted.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;')
       uncommitted.prepare('INSERT INTO commits VALUES (?,?,?,?,?,?,?)').run(id,receipt.epoch,session,requestId,receipt.id,digest(v),JSON.stringify(v))
       uncommitted.prepare('UPDATE authority SET current_commit=? WHERE singleton=1 AND epoch=?').run(id,receipt.epoch)
       value={commitId:id,uncommitted:true};break
     }
     case 'close':if(uncommitted){uncommitted.exec('ROLLBACK');uncommitted.close()}a.close();o.close();process.send({id:m.id,value:true},()=>process.exit(0));return
     default:throw Error('unknown operation')
   }
   process.send({id:m.id,value})
 }catch(e){process.send({id:m.id,error:e.message})}
})
process.send({ready:true,pid:process.pid})
