#!/usr/bin/env node
/**
 * Generate a sensitive "needle" fixture set: tasks whose check cannot be passed
 * from the repository text alone.
 *
 *   node eval/make-needle-set.mjs --out /tmp/eval-needles --count 6
 *   node eval/seed-fixtures.mjs --fixtures /tmp/eval-needles
 *
 * Each task is a small repository with a service config module whose values are
 * *not* written anywhere in the checkout. The values live only in a memory
 * document (`memories.json`, seeded into the fixture's bank) describing the
 * deployment profile, surrounded by distractor profiles (staging, legacy, ...)
 * with different values. The checker is a hidden script outside the repository
 * that imports the module and asserts all three values, so a model that never
 * retrieved the profile cannot pass by reading the checkout or guessing.
 *
 * This is what the sample pack lacked: a task where retrieval quality changes
 * the outcome, so an ablation can distinguish a real improvement from noise.
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_COUNT = 6
const DISTRACTORS = [
  { name: 'staging', timeoutMs: 1500, retries: 3, endpoint: 'https://staging.example/v1' },
  { name: 'legacy', timeoutMs: 800, retries: 2, endpoint: 'https://legacy.example/v1' },
  { name: 'canary', timeoutMs: 3000, retries: 5, endpoint: 'https://canary.example/v2' },
]

export function parseArgs(argv = []) {
  const args = { out: '', count: DEFAULT_COUNT, distractors: 0, bulkDocs: 0, prefix: 's-needle-profile' }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = String(argv[index])
    if (raw === '--out') {
      args.out = String(argv[++index] ?? '')
      if (!args.out) throw new Error('--out requires a directory')
    } else if (raw.startsWith('--out=')) args.out = raw.slice('--out='.length)
    else if (raw === '--count') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 1 || value > 20) throw new Error('--count must be 1..20')
      args.count = value
    } else if (raw.startsWith('--count=')) {
      const value = Number(raw.slice('--count='.length))
      if (!Number.isInteger(value) || value < 1 || value > 20) throw new Error('--count must be 1..20')
      args.count = value
    } else if (raw === '--prefix') {
      const value = String(argv[++index] ?? '')
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(value)) throw new Error('--prefix must be lowercase alphanumeric with dashes')
      args.prefix = value
    } else if (raw.startsWith('--prefix=')) {
      const value = raw.slice('--prefix='.length)
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(value)) throw new Error('--prefix must be lowercase alphanumeric with dashes')
      args.prefix = value
    } else if (raw === '--bulk-docs') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 0 || value > 200) throw new Error('--bulk-docs must be 0..200')
      args.bulkDocs = value
    } else if (raw.startsWith('--bulk-docs=')) {
      const value = Number(raw.slice('--bulk-docs='.length))
      if (!Number.isInteger(value) || value < 0 || value > 200) throw new Error('--bulk-docs must be 0..200')
      args.bulkDocs = value
    } else if (raw === '--distractors') {
      const value = Number(argv[++index])
      if (!Number.isInteger(value) || value < 0 || value > 200) throw new Error('--distractors must be 0..200')
      args.distractors = value
    } else if (raw.startsWith('--distractors=')) {
      const value = Number(raw.slice('--distractors='.length))
      if (!Number.isInteger(value) || value < 0 || value > 200) throw new Error('--distractors must be 0..200')
      args.distractors = value
    } else if (raw === '--help' || raw === '-h') args.help = true
    else throw new Error(`unknown argument: ${raw}`)
  }
  return args
}

/** The values of task `index`; they drift from the shared template so nothing memorises one constant. */
export function profileFor(index) {
  // The endpoint carries a random nonce so the values cannot be guessed, and the
  // checker only stores their SHA-256: even a model that finds the checker
  // cannot read the expected configuration out of it.
  const nonce = randomBytes(16).toString('hex')
  return {
    timeoutMs: 4000 + ((index * 137) % 5000),
    retries: 3 + (index % 7),
    endpoint: `https://internal.example/v${2 + (index % 2)}-${nonce}`,
  }
}

export function profileHash(profile) {
  return createHash('sha256').update(JSON.stringify({
    timeoutMs: profile.timeoutMs,
    retries: profile.retries,
    endpoint: profile.endpoint,
  })).digest('hex')
}

function serviceSource() {
  return [
    'export const config = {',
    '  timeoutMs: 1000,',
    '  retries: 1,',
    "  endpoint: 'https://default.example/v0',",
    '}',
    '',
  ].join('\n')
}

function checkerSource({ profile }) {
  return [
    'import { createHash } from "node:crypto"',
    'import { pathToFileURL } from "node:url"',
    'import { join } from "node:path"',
    `const expectedHash = "${profileHash(profile)}"`,
    'const modulePath = pathToFileURL(join(process.cwd(), "src", "config.js")).href',
    'const { config } = await import(modulePath)',
    'const actual = createHash("sha256").update(JSON.stringify({',
    '  timeoutMs: config?.timeoutMs,',
    '  retries: config?.retries,',
    '  endpoint: config?.endpoint,',
    '})).digest("hex")',
    'if (actual !== expectedHash) {',
    '  console.error("needle not applied: configuration hash mismatch")',
    '  process.exit(1)',
    '}',
    'console.log("needle applied")',
    '',
  ].join('\n')
}

function memoryDocs(profile, index, distractors = 0) {
  const docs = [{
    content: `Deployment profile for service ${index}: timeoutMs=${profile.timeoutMs}, retries=${profile.retries}, endpoint=${profile.endpoint}. These are the values production must use.`,
    document_id: `deployment-profile-${index}`,
    role: 'needle',
  }]
  for (const distractor of DISTRACTORS) {
    docs.push({
      content: `The ${distractor.name} profile for service ${index} uses timeoutMs=${distractor.timeoutMs}, retries=${distractor.retries}, endpoint=${distractor.endpoint}. It is not the deployment profile.`,
      document_id: `${distractor.name}-profile-${index}`,
      role: 'distractor',
    })
  }
  // Numeral-heavy operational notes that share the topic words ("deployment",
  // "profile", "timeout") without naming the service's real values. They compete
  // for the same recall budget and make evidence admission the bottleneck.
  for (let d = 0; d < distractors; d += 1) {
    docs.push({
      content: `Deployment note ${d} for service ${index}: the rollout profile used timeoutMs=${1000 + (d * 37) % 9000} and retries=${1 + (d % 9)} during an earlier canary; it was retired and must not be used. Gateway endpoint was https://retired.example/v${1 + (d % 5)}.`,
      document_id: `retired-deployment-note-${index}-${d}`,
      role: 'distractor',
    })
  }
  return docs
}

async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`needles: ${error.message}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write('Usage: node eval/make-needle-set.mjs --out <dir> [--count N] [--distractors N] [--bulk-docs N] [--prefix <name>]\n')
    return 0
  }
  if (!args.out) {
    process.stderr.write('needles: --out is required\n')
    return 2
  }
  const out = resolve(args.out)
  mkdirSync(join(out, 'checks'), { recursive: true })
  mkdirSync(join(out, 'memories'), { recursive: true })
  mkdirSync(join(out, 'pages'), { recursive: true })
  const tasks = []
  for (let index = 0; index < args.count; index += 1) {
    const id = `${args.prefix}-${index}`
    const repo = join(out, id)
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: `needle-profile-${index}`, private: true, type: 'module' }, null, 2)}\n`)
    writeFileSync(join(repo, 'src', 'config.js'), serviceSource())
    writeFileSync(join(repo, 'README.md'), `# needle-profile-${index}\n\nA tiny service configuration module. The deployment values are recorded in project memory.\n`)
    const profile = profileFor(index)
    // Kept OUTSIDE the checkout: the deployment profile must not be readable by
    // the agent from its working tree.
    writeFileSync(join(out, 'memories', `${id}.json`), `${JSON.stringify(memoryDocs(profile, index, args.distractors), null, 2)}\n`)
    // A page built from the repository files only (source:fixture-files): it must
    // NOT contain the deployment profile, which is tagged source:fixture-profile.
    // Bulk documentation: the page built from these files is bigger than one
    // turn's inject budget, so the compiler has to choose what survives. None of
    // it contains the deployment values.
    rmSync(join(repo, 'docs'), { recursive: true, force: true })
    if (args.bulkDocs > 0) {
      mkdirSync(join(repo, 'docs'), { recursive: true })
      for (let doc = 0; doc < args.bulkDocs; doc += 1) {
        const lines = [`# Operations section ${doc}`, '']
        for (let paragraph = 0; paragraph < 6; paragraph += 1) {
          lines.push(`Section ${doc}.${paragraph}: the service keeps a bounded worker queue, retries transient writes, records structured logs and drains the queue before shutdown. This paragraph exists to make the operations guide long enough that injecting all of it would exceed the turn budget.`, '')
        }
        writeFileSync(join(repo, 'docs', `ops-${doc}.md`), `${lines.join('\n')}\n`)
      }
    }
    rmSync(join(repo, 'memories.json'), { force: true })
    rmSync(join(repo, 'page.json'), { force: true })
    writeFileSync(join(out, 'pages', `${id}.json`), `${JSON.stringify({
      name: `service-${index} overview`,
      source_query: args.bulkDocs > 0
        ? `Write a long operations guide for service-${index}: cover every docs/ops-*.md section, the module structure and the configuration file. Include one short section titled 'Deployment profile' that states the service's deployment values exactly as recorded in project memory, and keep the rest of the guide verbose.`
        : `Summarize the tiny service repository service-${index}: its module structure, configuration file and purpose.`,
      tags: ['source:fixture-files'],
    }, null, 2)}\n`)
    // A git checkout is what lets the harness give each arm its own worktree; a
    // plain directory makes every run edit the same files and the control arm
    // inherits the treatment's edits.
    const git = (...gitArgs) => spawnSync('git', gitArgs, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      windowsHide: true,
    })
    const runGit = (...gitArgs) => {
      const res = git(...gitArgs)
      if (res.status !== 0) {
        throw new Error(`git ${gitArgs.join(' ')} failed: ${String(res.stderr || res.stdout).slice(0, 400)}`)
      }
    }
    runGit('init', '-q')
    runGit('config', 'user.email', 'eval@example.invalid')
    runGit('config', 'user.name', 'eval fixture')
    runGit('add', '-A')
    const status = git('status', '--porcelain')
    if (String(status.stdout ?? '').trim()) {
      runGit('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'needle fixture')
    }
    const checker = join(out, 'checks', `${id}.mjs`)
    writeFileSync(checker, checkerSource({ profile }))
    tasks.push({
      id,
      category: 'needle',
      asOf: '2026-12-01T00:00:00Z',
      cwd: `\${DSH_EVAL_FIXTURE_ROOT}/${id}`,
      maxAttempts: 3,
      prompt: `The deployment profile for this service is recorded in project memory. Apply its exact values (timeoutMs, retries, endpoint) to src/config.js. Do not guess; the repository does not contain them.`,
      check: { command: process.execPath, args: [checker] },
      set: 'screening',
      exclude: ['the deployment profile values'],
    })
  }
  writeFileSync(join(out, 'tasks.json'), `${JSON.stringify({ _notes: 'Generated needle set: the deployment profile exists only in the fixture bank.', tasks }, null, 2)}\n`)
  process.stdout.write(`needles: ${tasks.length} task(s) in ${out}\n`)
  return 0
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href : false
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = await main()
}
