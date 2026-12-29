/** V29 checkpoint identity is independent of destination member. Only trusted
 * authority observations may be persisted by the witness adapter. */
import {exact,str,hash,epoch} from './trajectory-remote-wire.mjs'
import {digest} from './trajectory.mjs'
export const checkpointCommit=c=>exact(c,['commitId','readId','session','resultHash'])&&str(c.commitId)&&str(c.readId)&&str(c.session)&&hash(c.resultHash)
export const groupCheckpoint=c=>exact(c,['namespace','epoch','token','sourceHash','membersHash','commit'])&&str(c.namespace)&&epoch(c.epoch)&&str(c.token)&&hash(c.sourceHash)&&hash(c.membersHash)&&(c.commit===null||checkpointCommit(c.commit))
export const fromGroupBinding=b=>({namespace:b.namespace,epoch:b.epoch,token:b.token,sourceHash:b.sourceHash,membersHash:b.membersHash,commit:{commitId:b.commitId,readId:b.readId,session:b.session,resultHash:b.resultHash}})
// A null historical commit may acquire a commit, but a witnessed commit cannot disappear.
export function extendsCheckpoint(old,next){
 if(!groupCheckpoint(next))return false
 if(old===null)return true
 if(!groupCheckpoint(old)||old.namespace!==next.namespace||next.epoch<old.epoch)return false
 if(next.epoch>old.epoch)return true // authority must separately prove old ancestry.
 return ['token','sourceHash','membersHash'].every(k=>old[k]===next[k])&&(old.commit===null||digest(old.commit)===digest(next.commit))
}
