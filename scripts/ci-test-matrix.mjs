import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vitestConfig from '../vitest.config.mjs'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
const durationsPath = fileURLToPath(new URL('./ci-test-durations.json', import.meta.url))
const DEFAULT_TEST_DURATION_SECONDS = 0.25

export const SHARD_COUNTS = Object.freeze({
  core: 6,
  renderer: 2,
  integration: 10,
  browser: 2,
})

function loadDurations(file = durationsPath) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function projectConfig(projectName) {
  const project = vitestConfig.test.projects
    .map(entry => entry.test)
    .find(entry => entry.name === projectName)
  if (!project) throw new Error(`Unknown Vitest project: ${projectName}`)
  return project
}

export function discoverProjectFiles(projectName, rootDir = repositoryRoot, { includeUntracked = false } = {}) {
  const project = projectConfig(projectName)
  const gitArgs = includeUntracked
    ? ['ls-files', '-z', '--cached', '--others', '--exclude-standard']
    : ['ls-files', '-z']
  const tracked = execFileSync('git', gitArgs, { cwd: rootDir, encoding: 'utf8' })
    .split('\0')
    .filter(file => /\.(test|spec)\.[cm]?[jt]sx?$/u.test(file) && !file.includes('/dist/'))
  return tracked
    .filter(file =>
      project.include.some(pattern => path.matchesGlob(file, pattern))
      && !project.exclude.some(pattern => path.matchesGlob(file, pattern))
    )
    .sort((left, right) => left.localeCompare(right, 'en'))
}

export function partitionProjectFiles(projectName, shardCount, options = {}) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shard count for ${projectName}: ${shardCount}`)
  }
  const files = options.files ?? discoverProjectFiles(projectName, options.rootDir, options)
  const durations = options.durations ?? loadDurations()
  const weighted = files
    .map(file => ({
      file,
      duration: typeof durations[file] === 'number' && Number.isFinite(durations[file])
        ? durations[file]
        : DEFAULT_TEST_DURATION_SECONDS,
    }))
    .sort((left, right) => right.duration - left.duration || left.file.localeCompare(right.file, 'en'))

  const bins = Array.from({ length: shardCount }, (_, index) => ({
    index,
    load: 0,
    files: [],
  }))

  for (const item of weighted) {
    let target = bins[0]
    for (let i = 1; i < bins.length; i++) {
      const candidate = bins[i]
      if (
        candidate.load < target.load
        || (candidate.load === target.load && candidate.files.length < target.files.length)
      ) {
        target = candidate
      }
    }
    target.load += item.duration
    target.files.push(item.file)
  }

  return bins.map(bin => ({
    load: Number(bin.load.toFixed(2)),
    files: bin.files.sort((left, right) => left.localeCompare(right, 'en')),
  }))
}

export function buildTestMatrix(env = process.env) {
  const { EVENT, BROWSER, FULL, NODE_ALL } = env
  const projects = ['core', 'renderer', 'integration']
  if (EVENT === 'push' || BROWSER === 'true') projects.push('browser')

  const matrix = { project: projects }
  // Affected PRs use Vitest's dynamic test selection and remain unsharded.
  // Full suites have a stable file set partitioned across runners by duration weight.
  if (EVENT === 'push' || FULL === 'true' || NODE_ALL === 'true') {
    matrix.exclude = projects.map(project => ({ project }))
    matrix.include = projects.flatMap(project => {
      const total = SHARD_COUNTS[project]
      return Array.from({ length: total }, (_, index) => ({
        project,
        shard: `${index + 1}/${total}`,
        shard_id: String(index + 1),
      }))
    })
  }

  return matrix
}

function parseShardSpec(spec) {
  const match = /^(\d+)\/(\d+)$/u.exec(spec ?? '')
  if (!match) throw new Error(`Invalid shard spec: ${spec}`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (index < 1 || index > total) throw new Error(`Shard index out of range: ${spec}`)
  return { index, total }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--shard-files') {
    const project = args[1]
    const { index, total } = parseShardSpec(args[2])
    const shards = partitionProjectFiles(project, total, { includeUntracked: false })
    const selected = shards[index - 1].files
    if (selected.length > 0) process.stdout.write(`${selected.join('\0')}\0`)
  } else if (args[0] === '--summary') {
    for (const [project, total] of Object.entries(SHARD_COUNTS)) {
      const shards = partitionProjectFiles(project, total)
      const loads = shards.map(shard => shard.load)
      const counts = shards.map(shard => shard.files.length)
      console.log(JSON.stringify({ project, total, loads, counts }))
    }
  } else {
    console.log(`matrix=${JSON.stringify(buildTestMatrix(process.env))}`)
  }
}
