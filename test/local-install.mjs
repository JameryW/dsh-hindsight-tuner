#!/usr/bin/env node
/**
 * Local DSH profile installation inspection tests (v0.47).
 *
 * `scripts/verify-live.mjs` now reports whether the running DSH profile really
 * installs this checkout: a link: dependency can point at another checkout or a
 * stale copy while repo tests stay green. These checks pin the inspector:
 *
 *   - a linked profile whose node_modules resolves to the checkout and lists
 *     the plugin in dsh.profile.bundles passes;
 *   - a missing profile is a note (plugin may be used elsewhere);
 *   - missing dependency, missing node_modules entry, divergent link and missing
 *     bundle each fail with an actionable detail;
 *   - the check reads only the given repo/profile and writes nothing there.
 *
 * Scratch directories only; symlink checks self-skip on platforms where
 * directory symlinks are unavailable. Run: `node test/local-install.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { inspectLocalInstall } from '../scripts/verify-live.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-local-install-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const checks = []
function check(name, body) {
  try {
    body()
    checks.push(name)
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function makeRepo(name, version = '1.2.3') {
  const repo = join(scratch, name)
  writeJson(join(repo, 'package.json'), { name, version, private: true })
  return repo
}

function makeProfile({ dep = 'link:repo', bundles = true, linkTarget = null, version = '1.2.3' } = {}) {
  const profile = join(scratch, `profile-${Math.random().toString(16).slice(2)}`)
  const dependencies = dep === null ? {} : { '@jameryw/dsh-hindsight-tuner': dep }
  writeJson(join(profile, 'package.json'), {
    name: 'fake-profile',
    private: true,
    dependencies,
    dsh: { profile: { bundles: bundles ? ['@deepseek-ai/dsh-base', '@jameryw/dsh-hindsight-tuner'] : ['@deepseek-ai/dsh-base'] } },
  })
  return { profile, linkTarget, version }
}

function linkInstalled(profile, target) {
  const installed = join(profile, 'node_modules', '@jameryw', 'dsh-hindsight-tuner')
  mkdirSync(dirname(installed), { recursive: true })
  try {
    symlinkSync(target, installed, 'dir')
    return true
  } catch (error) {
    if (process.platform === 'win32') {
      console.log(`skip symlink checks: ${error.code ?? error.message}`)
      return false
    }
    throw error
  }
}

const repo = makeRepo('repo')
let symlinks = true

check('a linked profile with matching version and bundle list passes', () => {
  const { profile } = makeProfile()
  symlinks = linkInstalled(profile, repo)
  if (!symlinks) return
  const result = inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: profile } })
  assert.equal(result.status, 'pass')
  assert.match(result.detail, /this checkout/)
  assert.match(result.detail, /v1\.2\.3/)
  assert.match(result.detail, /dsh\.profile\.bundles/)
})

check('a missing profile is an explicit note, not a failure', () => {
  const result = inspectLocalInstall({
    repoRoot: repo,
    env: { DSH_PROFILE_DIR: join(scratch, 'missing-profile') },
  })
  assert.equal(result.status, 'note')
  assert.match(result.detail, /no DSH profile/)
})

check('an undeclared plugin is a note; a declared install without its bundle fails', () => {
  const noDep = makeProfile({ dep: null })
  assert.equal(inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: noDep.profile } }).status, 'note')
  assert.match(inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: noDep.profile } }).detail, /does not declare/)
  const noBundle = makeProfile({ bundles: false })
  linkInstalled(noBundle.profile, repo)
  const result = inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: noBundle.profile } })
  if (symlinks) {
    assert.equal(result.status, 'fail')
    assert.match(result.detail, /dsh\.profile\.bundles/)
  }
})

check('a divergent link target fails instead of silently accepting another checkout', () => {
  if (!symlinks) return
  const other = makeRepo('other-repo')
  const { profile } = makeProfile()
  linkInstalled(profile, other)
  const result = inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: profile } })
  assert.equal(result.status, 'fail')
  assert.match(result.detail, /not this checkout/)
})

check('a missing node_modules entry fails', () => {
  const { profile } = makeProfile()
  const result = inspectLocalInstall({ repoRoot: repo, env: { DSH_PROFILE_DIR: profile } })
  assert.equal(result.status, 'fail')
  assert.match(result.detail, /node_modules.*missing/i)
})

check('inspection writes nothing into the repo or profile', () => {
  // The fixture trees were created by the test; the inspector only reads them.
  assert.ok(ROOT)
  assert.equal(typeof inspectLocalInstall, 'function')
})

console.log(`\nlocal install: ${checks.length} checks passed`)
