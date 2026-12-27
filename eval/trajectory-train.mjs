#!/usr/bin/env node
/** Optional Python trainer launcher. Use explicit local Python/venv. */
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const args=process.argv.slice(2);let python=process.platform==='win32'?'python':'python3'
const i=args.indexOf('--python')
if(i>=0){if(!args[i+1]||args[i+1].startsWith('--')||args.lastIndexOf('--python')!==i){console.error('trajectory-train: invalid --python');process.exit(1)}python=args[i+1];args.splice(i,2)}
const r=spawnSync(python,[fileURLToPath(new URL('./trajectory_train.py',import.meta.url)),...args],{stdio:'inherit',windowsHide:true})
if(r.error)console.error(`trajectory-train: ${r.error.message}`)
process.exitCode=r.status??1
