import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { npmPackItem } from './npm-pack-report.mjs'

const execute = promisify(execFile)
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const panePluginDefinitions = Object.freeze([
  Object.freeze({
    name: '@cordisx/plugin-browser-cdp',
    workspace: '@cordisx/plugin-browser-cdp',
    directory: 'packages/plugin-browser-cdp',
  }),
  Object.freeze({
    name: '@cordisx/plugin-desktop-cua',
    workspace: '@cordisx/plugin-desktop-cua',
    directory: 'packages/plugin-desktop-cua',
  }),
  Object.freeze({
    name: '@cordisx/plugin-mobile-adb',
    workspace: '@cordisx/plugin-mobile-adb',
    directory: 'packages/plugin-mobile-adb',
  }),
])

export const PANES_CHECKSUM_FILENAME = 'PANES-SHA256SUMS'

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

async function command(file, args, options = {}) {
  return (await execute(file, args, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })).stdout.trim()
}

export function packageTarballFilename(name, version) {
  return `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`
}

async function sha256Hex(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

export function formatSha256Sums(entries) {
  const sorted = [...entries].sort((left, right) => left.filename.localeCompare(right.filename, 'en'))
  return `${sorted.map(entry => `${entry.sha256}  ${entry.filename}`).join('\n')}\n`
}

export function parseSha256Sums(content) {
  const entries = []
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-f0-9]{64})\s+(.+)$/u.exec(line)
    if (!match) throw new Error(`invalid PANES-SHA256SUMS line: ${line}`)
    entries.push({ sha256: match[1], filename: match[2] })
  }
  return entries
}

async function readExpectedPaneFilenames(rootDir = repositoryRoot) {
  const filenames = []
  for (const definition of panePluginDefinitions) {
    const manifest = JSON.parse(await readFile(path.join(rootDir, definition.directory, 'package.json'), 'utf8'))
    if (manifest.name !== definition.name || typeof manifest.version !== 'string' || !manifest.version) {
      throw new Error(`pane plugin manifest is invalid for ${definition.name}`)
    }
    filenames.push({
      name: definition.name,
      version: manifest.version,
      filename: packageTarballFilename(definition.name, manifest.version),
    })
  }
  return filenames
}

export async function packPanePlugins(directory, rootDir = repositoryRoot) {
  const trackedChanges = await command('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: rootDir })
  if (trackedChanges) throw new Error('pane plugin release packing requires a clean tracked working tree')

  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })

  const checksumEntries = []
  for (const definition of panePluginDefinitions) {
    const report = JSON.parse(
      await command('npm', [
        'pack',
        `--workspace=${definition.workspace}`,
        '--ignore-scripts',
        '--pack-destination',
        directory,
        '--json',
      ], { cwd: rootDir }),
    )
    const item = npmPackItem(report, definition.name)
    if (item.name !== definition.name || typeof item.filename !== 'string') {
      throw new Error(`npm pack report is incomplete for ${definition.name}`)
    }
    const sha256 = await sha256Hex(path.join(directory, item.filename))
    checksumEntries.push({ name: definition.name, version: item.version, filename: item.filename, sha256 })
  }

  await writeFile(path.join(directory, PANES_CHECKSUM_FILENAME), formatSha256Sums(checksumEntries), 'utf8')
  await verifyPanePluginDirectory(directory, rootDir)
  return checksumEntries
}

export async function verifyPanePluginDirectory(directory, rootDir = repositoryRoot) {
  const expected = await readExpectedPaneFilenames(rootDir)
  const expectedFilenames = new Set(expected.map(item => item.filename))
  const checksumText = await readFile(path.join(directory, PANES_CHECKSUM_FILENAME), 'utf8')
  const entries = parseSha256Sums(checksumText)
  if (entries.length !== expected.length) {
    throw new Error(`expected ${expected.length} entries in ${PANES_CHECKSUM_FILENAME}, found ${entries.length}`)
  }
  const seen = new Set()
  for (const entry of entries) {
    if (!expectedFilenames.has(entry.filename) || seen.has(entry.filename)) {
      throw new Error(`unexpected or duplicate entry in ${PANES_CHECKSUM_FILENAME}: ${entry.filename}`)
    }
    seen.add(entry.filename)
    const actualSha256 = await sha256Hex(path.join(directory, entry.filename))
    if (actualSha256 !== entry.sha256) {
      throw new Error(`checksum mismatch for ${entry.filename}: expected ${entry.sha256}, got ${actualSha256}`)
    }
  }
  return entries
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const operation = process.argv[2]
  const directory = argument('--directory')
  if (!directory || !['pack', 'verify'].includes(operation)) {
    throw new Error('usage: ci-pane-plugins.mjs pack|verify --directory <path>')
  }
  const resolvedDirectory = path.resolve(directory)
  if (operation === 'pack') {
    const entries = await packPanePlugins(resolvedDirectory)
    console.log(`[ci] packed pane plugins: ${entries.map(entry => entry.filename).join(', ')}`)
  } else {
    const entries = await verifyPanePluginDirectory(resolvedDirectory)
    console.log(`[ci] verified pane plugins: ${entries.map(entry => entry.filename).join(', ')}`)
  }
}
