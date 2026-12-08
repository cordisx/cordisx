import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { shortcutKey, validRecord } from '../packages/cli/dist/src/shortcuts/model.js'
import { inspectBundle, nativeOperation } from '../packages/cli/dist/src/shortcuts/native.js'
import { rollbackShortcutRuntime } from '../packages/cli/dist/src/shortcuts/runtime-history.js'
import { entryLock, isMissing, readPrivateJson, writePrivateJson } from '../packages/cli/dist/src/shortcuts/store.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function requireMatch(ok, message) {
  if (!ok) throw new Error(message)
}

async function privateRegistry(registry) {
  const stat = await lstat(registry)
  requireMatch(
    stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)
      && await realpath(registry) === registry,
    'Unsafe shortcut registry',
  )
}

async function readDescriptor(file) {
  const descriptor = await readPrivateJson(file)
  requireMatch(
    descriptor?.schemaVersion === 1 && Object.keys(descriptor).length === 4
      && typeof descriptor.node === 'string' && typeof descriptor.cli === 'string'
      && typeof descriptor.entryScript === 'string',
    'Unexpected runtime descriptor',
  )
  const root = path.resolve(path.dirname(descriptor.cli), '../..')
  requireMatch(
    descriptor.cli === path.join(root, 'dist/src/cli.js')
      && descriptor.entryScript === path.join(root, 'dist/src/cli/shortcut-entry.js')
      && path.basename(root) === 'cordisx' && path.basename(path.dirname(root)) === 'node_modules',
    'Runtime is outside a versioned package',
  )
  for (const file of [descriptor.node, descriptor.cli, descriptor.entryScript]) {
    const stat = await lstat(file)
    requireMatch(
      stat.isFile() && [0, process.getuid()].includes(stat.uid) && !(stat.mode & 0o022)
        && await realpath(file) === file,
      'Runtime file is missing, writable by others, or relocated',
    )
  }
  const versionDir = path.dirname(path.dirname(root))
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  requireMatch(
    manifest.name === 'cordisx' && manifest.bin?.cordisx === 'dist/src/cli.js',
    'Unexpected package identity',
  )
  return { descriptor, root, versionDir, version: manifest.version, key: hash(root).slice(0, 16) }
}

export async function verifyRelease(root, archive, integrity) {
  const bytes = await readFile(archive)
  requireMatch(
    'sha512-' + createHash('sha512').update(bytes).digest('base64') === integrity,
    'Release integrity mismatch',
  )
  for (
    const member of [
      'package.json',
      'dist/src/cli.js',
      'dist/src/cli/shortcut-entry.js',
      'dist/native/native-helper-artifact.json',
    ]
  ) {
    const expected = execFileSync('/usr/bin/tar', ['-xzOf', '-', 'package/' + member], {
      input: bytes,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const file = path.join(root, member)
    requireMatch(await realpath(file) === file && expected.equals(await readFile(file)), 'Release launch files differ')
  }
}

async function existingAlias(file, expected) {
  try {
    await readPrivateJson(file)
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
  requireMatch((await readFile(file)).equals(expected), 'Canonical descriptor already has different contents')
  return true
}

async function createAlias(file, bytes) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 })
  try {
    await link(tmp, file).catch(async error => {
      if (error.code !== 'EEXIST') throw error
      await existingAlias(file, bytes)
    })
  } finally {
    await unlink(tmp)
  }
}

export async function recover(options) {
  const { home, app, profile, mode, current, previous, digest, archive, integrity, apply = false } = options
  requireMatch(
    [current, previous].every(key => /^[a-f0-9]{16}$/.test(key))
      && current !== previous && /^[a-f0-9]{64}$/.test(digest),
    'Expected distinct descriptor IDs and a SHA-256 digest',
  )
  requireMatch(
    ['shared', 'host-isolated'].includes(mode) && [app, profile].every(id =>
      typeof id === 'string'
      && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
    ),
    'Invalid profile or data mode',
  )
  const owner = await realpath(home)
  const registry = path.join(owner, 'presentation/records')
  await privateRegistry(registry)
  const id = shortcutKey(owner, app, profile, mode)
  const recordFile = path.join(registry, id + '.json')
  const descriptorFile = key => path.join(registry, 'runtime-' + key + '.json')
  const release = apply ? await entryLock(recordFile) : undefined
  try {
    const record = await readPrivateJson(recordFile)
    requireMatch(
      validRecord(record) && record.entryId === id && record.cordisxHome === owner
        && record.appId === app && record.profileId === profile && record.dataMode === mode
        && record.runtimePath === descriptorFile(current),
      'Current registration does not match the selected profile',
    )
    const bundle = await nativeOperation({ operation: 'resolve', bookmark: record.bookmark })
    const parts = bundle.path.split(path.sep)
    requireMatch(!parts.includes('.Trash') && !parts.includes('.Trashes'), 'Restore the shortcut from Trash first')
    const identity = await inspectBundle(bundle.path)
    requireMatch(identity.entryId === id && identity.recordPath === recordFile, 'Shortcut bundle identity changed')

    const before = await readDescriptor(descriptorFile(previous))
    const bytes = await readFile(descriptorFile(previous))
    requireMatch(
      hash(bytes) === digest && isDeepStrictEqual(before.descriptor, JSON.parse(bytes)),
      'Previously observed descriptor digest differs',
    )
    const active = await readDescriptor(record.runtimePath)
    requireMatch(
      active.key === current && before.key !== previous && before.key !== current
        && active.descriptor.node === before.descriptor.node
        && path.dirname(active.versionDir) === path.dirname(before.versionDir)
        && path.basename(before.versionDir) === before.version,
      'Expected an earlier sibling release and a relocated descriptor',
    )
    await verifyRelease(before.root, archive, integrity)

    const canonical = descriptorFile(before.key)
    const aliasExists = await existingAlias(canonical, bytes)
    const { node, cli, entryScript } = before.descriptor
    const entry = {
      path: canonical,
      digest: hash(JSON.stringify([node, cli, entryScript])),
      replacedBy: record.runtimePath,
    }
    const saved = record.previousRuntime
    if (saved !== undefined) {
      requireMatch(
        saved?.path === entry.path && saved.digest === entry.digest && saved.replacedBy === entry.replacedBy,
        'Another previous runtime is already recorded',
      )
    }
    if (apply && !aliasExists) await createAlias(canonical, bytes)
    if (apply || aliasExists) {
      requireMatch(
        await rollbackShortcutRuntime(registry, { ...record, previousRuntime: entry }) === canonical,
        'Host could not verify the canonical rollback descriptor',
      )
    }
    if (apply && !saved) await writePrivateJson(recordFile, { ...record, previousRuntime: entry })
    return {
      status: saved && aliasExists ? 'current' : apply ? 'recovered' : 'ready',
      current,
      previous,
      canonical: before.key,
      version: before.version,
    }
  } finally {
    await release?.()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const strings = ['home', 'app', 'profile', 'mode', 'current', 'previous', 'digest', 'archive', 'integrity']
  const options = Object.fromEntries(strings.map(key => [key, { type: 'string' }]))
  const { values } = parseArgs({ options: { ...options, apply: { type: 'boolean', default: false } } })
  if (strings.some(key => !values[key])) {
    throw new Error('Required arguments: ' + strings.map(key => '--' + key).join(' '))
  }
  console.log(JSON.stringify(await recover(values)))
}
