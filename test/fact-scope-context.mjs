#!/usr/bin/env node
/**
 * Fact scope context resolver regression test (v0.42.0).
 *
 * What this pins:
 *
 * - scope-id validators (trim, ≤200 code points, no control characters) and the
 *   `SCOPE_ENV` surface;
 * - git-remote normalization for scp/HTTPS/ssh/git forms: credentials/query/
 *   fragment/port/trailing slash/.git stripped, host lowercased, path case
 *   preserved, nested namespaces kept, local/file paths rejected;
 * - `resolveScopeContext()` precedence (env project > origin remote), invalid env
 *   ids warned and falling through to the remote, injected branch resolvers,
 *   fs-read git config (including worktree `commondir`), explicit `remoteUrl`
 *   override/null, no-remote zero context, deterministic output and never-throw;
 * - `scopeFromContext()` omits `agentId` and invalid fields; `formatScopeContext()`
 *   is claim-free/bounded and never prints raw remote URLs or credentials.
 *
 * Fake repositories are plain scratch directories with `.git/config` files; the
 * module never runs git, writes, or touches the network. Zero dependencies.
 * Run: `node test/fact-scope-context.mjs`.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-hindsight-fact-scope-context-'))

const facts = await import('../lib/facts/index.js')
const {
  MAX_SCOPE_ID_CHARS,
  SCOPE_CONTEXT_SCHEMA,
  SCOPE_ENV,
  formatScopeContext,
  normalizeGitRemote,
  normalizeProjectId,
  normalizeScopeId,
  resolveGitRemoteUrl,
  resolveGitRemotes,
  resolveScopeContext,
  scopeFromContext,
} = facts

let checks = 0

function check(name, body) {
  try {
    body()
    checks += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

process.on('exit', () => {
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    // test-only cleanup
  }
})

function configFor(remotes, { core = true } = {}) {
  const lines = []
  if (core) lines.push('[core]', '\trepositoryformatversion = 0', '\tbare = false', '')
  for (const [name, url, extras = []] of remotes) {
    lines.push(`[remote "${name}"]`, `\turl = ${url}`, `\tfetch = +refs/heads/*:refs/remotes/${name}/*`)
    for (const extra of extras) lines.push(extra)
    lines.push('')
  }
  return `${lines.join('\n')}`
}

function makeRepo(name, remotes, { branch = null, gitDirIsFile = false, commonDir = null } = {}) {
  const root = join(scratch, name)
  mkdirSync(root, { recursive: true })
  const gitDir = join(root, '.git')
  if (gitDirIsFile) {
    const actualGitDir = join(scratch, `${name}-gitdir`)
    mkdirSync(actualGitDir, { recursive: true })
    writeFileSync(gitDir, `gitdir: ${actualGitDir}\n`, 'utf8')
    if (commonDir) writeFileSync(join(actualGitDir, 'commondir'), `${commonDir}\n`, 'utf8')
    writeFileSync(join(actualGitDir, 'config'), configFor(remotes), 'utf8')
    if (branch) writeFileSync(join(actualGitDir, 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8')
    return root
  }
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(gitDir, 'config'), configFor(remotes), 'utf8')
  if (commonDir) writeFileSync(join(gitDir, 'commondir'), `${commonDir}\n`, 'utf8')
  if (branch) writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8')
  return root
}

const EMPTY_ENV = {}

check('constants: schema/env names/limit are exported and frozen', () => {
  assert.equal(SCOPE_CONTEXT_SCHEMA, 'dsh-hindsight-tuner/fact-scope-context@1')
  assert.equal(MAX_SCOPE_ID_CHARS, 200)
  assert.equal(SCOPE_ENV.PROJECT_ID, 'HINDSIGHT_TUNER_PROJECT_ID')
  assert.equal(SCOPE_ENV.TASK_ID, 'HINDSIGHT_TUNER_TASK_ID')
  assert.equal(SCOPE_ENV.TENANT_ID, 'HINDSIGHT_TUNER_TENANT_ID')
  assert.equal(SCOPE_ENV.AGENT_ID, 'HINDSIGHT_TUNER_AGENT_ID')
  assert.equal(Object.isFrozen(SCOPE_ENV), true)
})

check('scope ids: trim, code-point bound, control and non-string rejection', () => {
  assert.equal(normalizeScopeId('  project-a  '), 'project-a')
  assert.equal(normalizeProjectId(' p '), 'p')
  assert.equal(normalizeScopeId(''), null)
  assert.equal(normalizeScopeId('   '), null)
  assert.equal(normalizeScopeId('a'.repeat(MAX_SCOPE_ID_CHARS)), 'a'.repeat(MAX_SCOPE_ID_CHARS))
  assert.equal(normalizeScopeId('a'.repeat(MAX_SCOPE_ID_CHARS + 1)), null)
  // 200 Unicode code points is valid even though the UTF-16 length is larger.
  assert.equal(normalizeScopeId('😀'.repeat(MAX_SCOPE_ID_CHARS)), '😀'.repeat(MAX_SCOPE_ID_CHARS))
  assert.equal(normalizeScopeId('😀'.repeat(MAX_SCOPE_ID_CHARS + 1)), null)
  assert.equal(normalizeScopeId('bad\u0000id'), null)
  assert.equal(normalizeScopeId('bad\u009fid'), null)
  assert.equal(normalizeScopeId(42), null)
  assert.equal(normalizeScopeId(null), null)
})

check('remote normalization: scp/https/ssh/git forms become host/owner/repo', () => {
  assert.equal(normalizeGitRemote('git@github.com:Owner/Repo.git'), 'github.com/Owner/Repo')
  assert.equal(normalizeGitRemote('https://github.com/Owner/Repo.git'), 'github.com/Owner/Repo')
  assert.equal(normalizeGitRemote('https://user:secret-token@GitHub.com/owner/repo.git?ref=main#frag'), 'github.com/owner/repo')
  assert.equal(normalizeGitRemote('ssh://git@github.com:2222/owner/repo.git'), 'github.com/owner/repo')
  assert.equal(normalizeGitRemote('git://GitHub.com/owner/repo'), 'github.com/owner/repo')
  assert.equal(normalizeGitRemote('github.com:Owner/Repo'), 'github.com/Owner/Repo')
  assert.equal(normalizeGitRemote('git@gitlab.com:Group/Sub/Repo.git'), 'gitlab.com/Group/Sub/Repo')
  assert.equal(normalizeGitRemote('https://host/owner/repo.git/'), 'host/owner/repo')
  assert.equal(normalizeGitRemote('  git@host:owner/repo  '), 'host/owner/repo')
  // Path case is preserved; only the host is lowercased.
  assert.equal(normalizeGitRemote('ssh://git@EXAMPLE.COM/MixedCase/Repo.git'), 'example.com/MixedCase/Repo')
})

check('remote normalization: local paths, file URLs and malformed values are rejected', () => {
  for (const value of [
    '/absolute/repo', './relative/repo', '../parent/repo', '~/home/repo',
    'file:///tmp/repo', 'C:\\repo', 'C:/repo', '.\\repo', 'owner/repo',
    'https:owner/repo', '', '   ', 'https://host/owner',
    'git@host:repo', 'https://', 'not a url', null, 42, 'a'.repeat(3000),
    'git@host:owner/repo\u0000.git',
  ]) {
    assert.equal(normalizeGitRemote(value), null, `expected null for ${JSON.stringify(value)}`)
  }
})

check('resolveScopeContext: env project wins over the remote and scope excludes agentId', () => {
  const context = resolveScopeContext({
    env: {
      [SCOPE_ENV.PROJECT_ID]: '  my/project  ',
      [SCOPE_ENV.TASK_ID]: ' task-7 ',
      [SCOPE_ENV.TENANT_ID]: 'tenant-x',
      [SCOPE_ENV.AGENT_ID]: 'agent-9',
    },
    remoteUrl: 'git@github.com:remote/proj.git',
    gitFs: { branch: 'feature/x' },
    cwd: scratch,
  })
  assert.equal(context.schema, SCOPE_CONTEXT_SCHEMA)
  assert.equal(context.projectId, 'my/project')
  assert.equal(context.projectSource, 'env')
  assert.equal(context.branch, 'feature/x')
  assert.equal(context.taskId, 'task-7')
  assert.equal(context.tenantId, 'tenant-x')
  assert.equal(context.agentId, 'agent-9')
  assert.deepEqual(context.scope, {
    projectId: 'my/project',
    branch: 'feature/x',
    taskId: 'task-7',
    tenantId: 'tenant-x',
  })
  assert.equal('agentId' in context.scope, false)
  assert.match(context.scopeKey, /^projectId=my%2Fproject&branch=feature%2Fx&taskId=task-7&tenantId=tenant-x$/)
  assert.deepEqual(context.errors, [])
})

check('resolveScopeContext: remote fallback when env project is absent', () => {
  const context = resolveScopeContext({
    env: EMPTY_ENV,
    remoteUrl: 'https://git.example.com:8443/Team/Repo.git',
    gitFs: { branch: null },
    cwd: scratch,
  })
  assert.equal(context.projectId, 'git.example.com/Team/Repo')
  assert.equal(context.projectSource, 'remote')
  assert.equal(context.branch, null)
  assert.deepEqual(context.scope, { projectId: 'git.example.com/Team/Repo' })
  assert.deepEqual(context.errors, [])
})

check('resolveScopeContext: invalid env values are warned and fall through to the remote', () => {
  const context = resolveScopeContext({
    env: {
      [SCOPE_ENV.PROJECT_ID]: 'x'.repeat(MAX_SCOPE_ID_CHARS + 1),
      [SCOPE_ENV.TASK_ID]: 'bad\u0000task',
      [SCOPE_ENV.TENANT_ID]: 42,
      [SCOPE_ENV.AGENT_ID]: '',
    },
    remoteUrl: 'git@github.com:fallback/project.git',
    gitFs: { branch: 'main' },
    cwd: scratch,
  })
  assert.equal(context.projectId, 'github.com/fallback/project')
  assert.equal(context.projectSource, 'remote')
  assert.equal(context.taskId, null)
  assert.equal(context.tenantId, null)
  assert.equal(context.agentId, null)
  const joined = context.errors.join(' ')
  assert.match(joined, /HINDSIGHT_TUNER_PROJECT_ID is invalid/)
  assert.match(joined, /HINDSIGHT_TUNER_TASK_ID is invalid/)
  assert.match(joined, /HINDSIGHT_TUNER_TENANT_ID must be a string/)
  assert.equal(joined.includes('x'.repeat(20)), false, 'warnings do not echo invalid values')
  assert.ok(context.errors.length <= 10)
})

check('resolveScopeContext: branch comes from injected gitFs variants', () => {
  const fromString = resolveScopeContext({ env: EMPTY_ENV, remoteUrl: null, gitFs: { branch: ' feature/y ' } })
  assert.equal(fromString.branch, 'feature/y')
  const fromFunction = resolveScopeContext({
    env: EMPTY_ENV,
    remoteUrl: null,
    gitFs: { branch: () => 'release/1' },
  })
  assert.equal(fromFunction.branch, 'release/1')
  const fromResolver = resolveScopeContext({
    env: EMPTY_ENV,
    remoteUrl: null,
    gitFs: { resolveGitBranchFs: () => 'resolver-branch' },
  })
  assert.equal(fromResolver.branch, 'resolver-branch')
  const detached = resolveScopeContext({ env: EMPTY_ENV, remoteUrl: null, gitFs: { branch: null } })
  assert.equal(detached.branch, null)
  const invalid = resolveScopeContext({ env: EMPTY_ENV, remoteUrl: null, gitFs: { branch: 'bad\u0000branch' } })
  assert.equal(invalid.branch, null)
  assert.ok(invalid.errors.some((message) => /git branch is invalid/.test(message)))
})

check('resolveScopeContext: default branch is read from a fake .git/HEAD (detached -> null)', () => {
  const attached = makeRepo('branch-repo', [['origin', 'git@github.com:acme/branch.git']], { branch: 'feature/fs' })
  const context = resolveScopeContext({ cwd: attached, env: EMPTY_ENV })
  assert.equal(context.branch, 'feature/fs')
  assert.equal(context.projectId, 'github.com/acme/branch')

  const detachedRepo = makeRepo('detached-repo', [])
  writeFileSync(join(detachedRepo, '.git', 'HEAD'), `${'a'.repeat(40)}\n`, 'utf8')
  assert.equal(resolveScopeContext({ cwd: detachedRepo, env: EMPTY_ENV }).branch, null)

  const noGit = join(scratch, 'no-git')
  mkdirSync(noGit, { recursive: true })
  const empty = resolveScopeContext({ cwd: noGit, env: EMPTY_ENV })
  assert.equal(empty.branch, null)
  assert.equal(empty.projectId, null)
  assert.equal(empty.projectSource, null)
  assert.deepEqual(empty.scope, {})
  assert.equal(empty.scopeKey, null)
})

check('fs remote resolver: origin/config parsing, sorted remotes and worktree commondir', () => {
  const repo = makeRepo('remote-repo', [
    ['upstream', 'https://upstream.example.com/acme/upstream.git'],
    ['origin', 'git@github.com:acme/remote-repo.git'],
  ])
  assert.equal(resolveGitRemoteUrl(repo, EMPTY_ENV), 'git@github.com:acme/remote-repo.git')
  const remotes = resolveGitRemotes(repo, EMPTY_ENV)
  assert.deepEqual(remotes.map((entry) => entry.name), ['origin', 'upstream'])
  assert.deepEqual(remotes[0], {
    name: 'origin',
    url: 'git@github.com:acme/remote-repo.git',
    projectId: 'github.com/acme/remote-repo',
  })
  const context = resolveScopeContext({ cwd: repo, env: EMPTY_ENV })
  assert.equal(context.projectId, 'github.com/acme/remote-repo')
  assert.equal(context.projectSource, 'remote')

  // Worktree-style separate gitdir with `commondir` pointing at the shared repo.
  const shared = join(scratch, 'shared-git')
  mkdirSync(shared, { recursive: true })
  writeFileSync(join(shared, 'config'), configFor([['origin', 'ssh://git@host:2222/Shared/Repo.git']]), 'utf8')
  const worktree = makeRepo('worktree-repo', [], { gitDirIsFile: true, commonDir: shared })
  assert.equal(resolveGitRemoteUrl(worktree, EMPTY_ENV), 'ssh://git@host:2222/Shared/Repo.git')
  const worktreeContext = resolveScopeContext({ cwd: worktree, env: EMPTY_ENV })
  assert.equal(worktreeContext.projectId, 'host/Shared/Repo')
  assert.equal(worktreeContext.projectSource, 'remote')

  // Quoted + inline-commented remote url parses identically after fast-path optimization.
  const quotedRepo = makeRepo('quoted-remote-repo', [])
  writeFileSync(
    join(quotedRepo, '.git', 'config'),
    '[remote "origin"]\n\turl = "https://github.com/Quoted/Repo.git" # trailing comment\n',
    'utf8',
  )
  assert.equal(resolveGitRemoteUrl(quotedRepo, EMPTY_ENV), 'https://github.com/Quoted/Repo.git')
  assert.equal(resolveScopeContext({ cwd: quotedRepo, env: EMPTY_ENV }).projectId, 'github.com/Quoted/Repo')
})

check('explicit remoteUrl overrides the fs config; null disables the remote read', () => {
  const repo = makeRepo('override-repo', [['origin', 'git@github.com:fs/config.git']])
  const explicit = resolveScopeContext({
    cwd: repo,
    env: EMPTY_ENV,
    remoteUrl: 'https://override.example.com/Team/Project.git',
  })
  assert.equal(explicit.projectId, 'override.example.com/Team/Project')
  assert.equal(explicit.projectSource, 'remote')
  const disabled = resolveScopeContext({ cwd: repo, env: EMPTY_ENV, remoteUrl: null })
  assert.equal(disabled.projectId, null)
  assert.equal(disabled.projectSource, null)
  const injected = resolveScopeContext({
    cwd: repo,
    env: EMPTY_ENV,
    gitFs: { branch: 'main', remoteUrl: 'git@github.com:injected/project.git' },
  })
  assert.equal(injected.projectId, 'github.com/injected/project')
  assert.equal(injected.projectSource, 'remote')
  const badRemote = resolveScopeContext({ cwd: scratch, env: EMPTY_ENV, remoteUrl: '/local/repo' })
  assert.equal(badRemote.projectId, null)
  assert.ok(badRemote.errors.some((message) => /could not be normalized/.test(message)))
})

check('scopeFromContext/formatScopeContext: fact fields only, claim-free and bounded', () => {
  assert.deepEqual(scopeFromContext({
    projectId: ' p ',
    branch: '',
    taskId: 't',
    tenantId: 'bad\u0000tenant',
    agentId: 'agent',
    claim: 'CLAIM-SECRET-SCOPE-MARKER',
  }), { projectId: 'p', taskId: 't' })
  assert.deepEqual(scopeFromContext(null), {})

  const context = resolveScopeContext({
    env: {
      [SCOPE_ENV.PROJECT_ID]: 'acme/project',
      [SCOPE_ENV.TASK_ID]: 'task-1',
      [SCOPE_ENV.TENANT_ID]: 'tenant-1',
      [SCOPE_ENV.AGENT_ID]: 'agent-1',
      [SCOPE_ENV.TASK_ID + '_EXTRA']: 'ignored',
    },
    remoteUrl: 'https://user:secret-token@github.com/acme/project.git',
    gitFs: { branch: 'main' },
    cwd: scratch,
  })
  const text = formatScopeContext(context)
  assert.match(text, /^fact scope: project acme\/project \(source: env\) · branch main · task task-1 · tenant tenant-1 · agent agent-1/)
  assert.match(text, /scope key: projectId=acme%2Fproject&branch=main&taskId=task-1&tenantId=tenant-1/)
  assert.equal(text.includes('secret-token'), false)
  assert.equal(text.includes('github.com/acme/project'), false, 'raw remote URL is not echoed when env wins')
  assert.equal(text.includes('CLAIM-SECRET-SCOPE-MARKER'), false)
  assert.equal(formatScopeContext(null), 'fact scope: unavailable.')
  const unset = formatScopeContext(resolveScopeContext({ cwd: join(scratch, 'no-git'), env: EMPTY_ENV, remoteUrl: null }))
  assert.match(unset, /project \(unset\) · branch \(unset\)/)
  assert.ok(unset.length < 2000)
})

check('resolveScopeContext: never throws, deterministic, and does not write', () => {
  const repo = makeRepo('deterministic-repo', [['origin', 'git@github.com:acme/deterministic.git'], ['origin2', 'https://x/y/z.git']])
  const configPath = join(repo, '.git', 'config')
  const before = readFileSync(configPath, 'utf8')
  const beforeFiles = readdirSync(repo, { recursive: true }).sort()
  const first = resolveScopeContext({ cwd: repo, env: { [SCOPE_ENV.PROJECT_ID]: 'env/project' }, gitFs: { branch: 'b' } })
  const second = resolveScopeContext({ cwd: repo, env: { [SCOPE_ENV.PROJECT_ID]: 'env/project' }, gitFs: { branch: 'b' } })
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  assert.equal(formatScopeContext(first), formatScopeContext(second))
  for (const input of [null, undefined, 'garbage', 42, { cwd: repo, env: 'not-an-object' }, { cwd: repo, gitFs: 'bad' }]) {
    let context
    assert.doesNotThrow(() => { context = resolveScopeContext(input) })
    assert.equal(context.schema, SCOPE_CONTEXT_SCHEMA)
    assert.ok(Array.isArray(context.errors))
  }
  assert.equal(readFileSync(configPath, 'utf8'), before)
  assert.deepEqual(readdirSync(repo, { recursive: true }).sort(), beforeFiles)
  assert.deepEqual(resolveGitRemotes(join(scratch, 'no-git'), EMPTY_ENV), [])
  assert.equal(resolveGitRemoteUrl(join(scratch, 'no-git'), EMPTY_ENV), null)
})

check('formatScopeContext: warnings are bounded and never echo invalid values', () => {
  const secret = 'SECRET-ENV-VALUE-1234567890'
  const context = resolveScopeContext({
    env: {
      [SCOPE_ENV.PROJECT_ID]: secret.repeat(10),
      [SCOPE_ENV.TASK_ID]: `${secret}\u0000bad`,
      [SCOPE_ENV.AGENT_ID]: 42,
    },
    remoteUrl: 'file:///tmp/not-a-remote',
    gitFs: { branch: `${secret}\u0000branch` },
    cwd: join(scratch, 'no-git'),
  })
  assert.ok(context.errors.length > 0)
  const text = formatScopeContext(context)
  assert.match(text, /^fact scope: project \(unset\).*branch \(unset\)/)
  assert.match(text, /warnings: /)
  assert.equal(text.includes(secret), false, 'warnings never echo raw env/remote values')
  assert.ok(text.length < 2000)
  assert.ok((text.match(/\n/g) ?? []).length <= 2, 'at most three lines')
  assert.equal(formatScopeContext(context), formatScopeContext(context))
  const multiCtrl = formatScopeContext({
    ...context,
    errors: ['first\u0000and\x1b[31msecond'],
  })
  assert.equal(/[\u0000\x1b]/.test(multiCtrl), false, 'multiple control chars scrubbed in scope warnings')
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${checks} checks passed`)
