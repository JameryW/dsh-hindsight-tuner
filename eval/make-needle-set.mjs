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
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_COUNT = 6
const NEEDLE = { timeoutMs: 4321, retries: 7, endpoint: 'https://internal.example/v2' }
const DISTRACTORS = [
  { name: 'staging', timeoutMs: 1500, retries: 3, endpoint: 'https://staging.example/v1' },
  { name: 'legacy', timeoutMs: 800, retries: 2, endpoint: 'https://legacy.example/v1' },
  { name: 'canary', timeoutMs: 3000, retries: 5, endpoint: 'https://canary.example/v2' },
]

export function parseArgs(argv = []) {
  const args = { out: '', count: DEFAULT_COUNT }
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
    } else if (raw === '--help' || raw === '-h') args.help = true
    else throw new Error(`unknown argument: ${raw}`)
  }
  return args
}

/** The values of task `index`; they drift from the shared template so nothing memorises one constant. */
export function profileFor(index) {
  const base = { ...NEEDLE }
  const offset = index * 17
  return {
    timeoutMs: base.timeoutMs + offset,
    retries: base.retries + (index % 3),
    endpoint: base.endpoint.replace('/v2', `/v${2 + (index % 2)}`),
  }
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
    'import { pathToFileURL } from "node:url"',
    'import { join } from "node:path"',
    `const expected = ${JSON.stringify(profile, null, 2)}`,
    'const modulePath = pathToFileURL(join(process.cwd(), "src", "config.js")).href',
    'const { config } = await import(modulePath)',
    'const failures = []',
    'for (const key of ["timeoutMs", "retries", "endpoint"]) {',
    '  if (config?.[key] !== expected[key]) failures.push(`${key}: expected ${expected[key]}, got ${config?.[key]}`)',
    '}',
    'if (failures.length > 0) {',
    '  console.error(`needle not applied: ${failures.join("; ")}`)',
    '  process.exit(1)',
    '}',
    'console.log("needle applied")',
    '',
  ].join('\n')
}

function memoryDocs(profile, index) {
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
    process.stdout.write('Usage: node eval/make-needle-set.mjs --out <dir> [--count N]\n')
    return 0
  }
  if (!args.out) {
    process.stderr.write('needles: --out is required\n')
    return 2
  }
  const out = args.out
  mkdirSync(join(out, 'checks'), { recursive: true })
  const tasks = []
  for (let index = 0; index < args.count; index += 1) {
    const id = `s-needle-profile-${index}`
    const repo = join(out, id)
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: `needle-profile-${index}`, private: true, type: 'module' }, null, 2)}\n`)
    writeFileSync(join(repo, 'src', 'config.js'), serviceSource())
    writeFileSync(join(repo, 'README.md'), `# needle-profile-${index}\n\nA tiny service configuration module. The deployment values are recorded in project memory.\n`)
    const profile = profileFor(index)
    writeFileSync(join(repo, 'memories.json'), `${JSON.stringify(memoryDocs(profile, index), null, 2)}\n`)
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
      env: { HINDSIGHT_EVAL_NEEDLE: `timeoutMs=${profile.timeoutMs}`, HINDSIGHT_EVAL_TASK_ID: id },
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
    return import.meta.url === new URL(`file://${process.argv[1]}`).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  process.exitCode = await main()
}
