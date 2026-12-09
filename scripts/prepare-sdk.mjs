import { protocolRange, protocolTarballUrl, protocolVersion, verifyProtocolLock } from './protocol-release-pin.mjs'
import { fetchPublishedProtocol } from './sdk-protocol.mjs'
import { attachSnapshotCommit, snapshotSource } from './sdk-source-snapshot.mjs'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkout,
  digest,
  json,
  linkPluginBuildDependencies,
  pack,
  run,
  save,
  verifyPackage,
} from './sdk-build-tools.mjs'

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.resolve(process.argv[2] ?? path.join(repository, 'artifacts/sdk'))
// Refuse reuse: a successful build must never borrow an existing installation.
await mkdir(path.dirname(output), { recursive: true })
await mkdir(output)
const experimentalProtocol = process.argv[3] === '--experimental-protocol' ? process.argv[4] : undefined
if (process.argv.length > 3 && !experimentalProtocol) throw new Error('Use --experimental-protocol <source> explicitly')
let experimentalInputs
const host = path.join(output, 'host')
await mkdir(host)
const commit = await run('git', ['rev-parse', 'HEAD'], repository)
const archive = path.join(output, 'host-source.tar')
if (experimentalProtocol) {
  experimentalInputs = { host: await snapshotSource(repository, host) }
} else {
  await run('git', ['archive', '--format=tar', '--output', archive, commit], repository)
  await run('tar', ['-xf', archive, '-C', host], repository)
}
await attachSnapshotCommit(repository, host, commit)
const lockFile = path.join(host, 'package-lock.json')
const lock = await json(lockFile)
verifyProtocolLock(lock)
const originals = new Map([[lockFile, await readFile(lockFile)]])
const prepared = new Map()
const records = []

console.log(`[sdk] building Host ${commit} in ${output}`)
for (const [location, dependency] of Object.entries(lock.packages)) {
  const isProtocol = location === 'node_modules/@cordisx/protocol'
  if (!isProtocol && !dependency.resolved?.startsWith('git+')) continue
  const spec = dependency.resolved
  let item = prepared.get(spec)
  if (!item) {
    const source = path.join(output, 'sources', String(prepared.size))
    console.log(`[sdk] materializing ${spec}`)
    const destination = path.join(output, 'bootstrap', String(prepared.size))
    let tarball
    if (isProtocol && !experimentalProtocol) {
      tarball = await fetchPublishedProtocol(destination)
    } else {
      if (isProtocol) experimentalInputs.protocol = await snapshotSource(experimentalProtocol, source)
      else await checkout(spec, source)
      tarball = await pack(source, destination)
    }
    item = { tarball, integrity: `sha512-${await digest(tarball, 'sha512')}` }
    prepared.set(spec, item)
  }
  dependency.resolved = `file:${item.tarball}`
  dependency.integrity = item.integrity
  records.push({ location, spec, ...item })
}

function replaceReferences(manifest) {
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (name === '@cordisx/protocol' && spec === protocolRange) {
        manifest[field][name] = `file:${prepared.get(protocolTarballUrl).tarball}`
        continue
      }
      if (!spec.startsWith('github:')) continue
      const match = records.find(record =>
        record.spec.endsWith(`#${spec.split('#')[1]}`)
        && record.location.endsWith(`node_modules/${name}`)
      )
      if (!match) throw new Error(`Missing locked Git source for ${name}: ${spec}`)
      manifest[field][name] = `file:${match.tarball}`
    }
  }
}
for (const [location, entry] of Object.entries(lock.packages)) {
  replaceReferences(entry)
  if (location.includes('node_modules')) continue
  const manifestFile = path.join(host, location, 'package.json')
  originals.set(manifestFile, await readFile(manifestFile))
  const manifest = await json(manifestFile)
  replaceReferences(manifest)
  await save(manifestFile, manifest)
}
await save(lockFile, lock)
console.log('[sdk] installing locked registry dependencies without Git prepare recursion')
await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], host)
// Published metadata and the retained build tree always keep canonical dependency specs.
for (const [file, bytes] of originals) await writeFile(file, bytes)
console.log('[sdk] compiling Host')
await run('npm', ['run', 'build'], host)
const cli = path.join(host, 'packages/cli')
const cliManifest = await json(path.join(cli, 'package.json'))
const artifacts = path.join(output, 'packages')
const pluginSources = cliManifest.cordisxSources
const pluginRecords = []
for (const name of ['@cordisx/channel', '@cordisx/plugin-cli-proxy-api']) {
  const spec = pluginSources?.[name]
  if (typeof spec !== 'string') throw new Error(`Unpinned output: ${name}`)
  const source = path.join(output, 'plugin-sources', name.replaceAll('/', '__'))
  console.log(`[sdk] materializing ${spec}`)
  await checkout(spec, source)
  console.log(`[sdk] compiling ${name}`)
  await linkPluginBuildDependencies(source, host)
  await run('npm', ['run', 'build'], source, {
    ...process.env,
    PATH: [path.join(host, 'node_modules/.bin'), path.join(cli, 'node_modules/.bin'), process.env.PATH].join(
      path.delimiter,
    ),
  })
  await verifyPackage(source, true)
  await pack(source, artifacts)
  pluginRecords.push({ location: `packages/cli/dist/bundled-plugins/${name}`, spec })
}
const protocolSpec = cliManifest.dependencies['@cordisx/protocol']
if (protocolSpec !== protocolRange) throw new Error('Host SDK must declare the published Protocol range')
const protocolSource = path.join(host, 'node_modules/@cordisx/protocol')
const protocolManifest = await verifyPackage(protocolSource)
if (protocolManifest.name !== '@cordisx/protocol' || protocolManifest.version !== protocolVersion) {
  throw new Error('Installed Protocol identity mismatch')
}
const { tarball: protocolTarball } = prepared.get(protocolTarballUrl)
await copyFile(protocolTarball, path.join(artifacts, path.basename(protocolTarball)))
await run(process.execPath, ['scripts/prepare-bundled-runtime-plugins.mjs'], host)
const cliTarball = await pack(cli, artifacts)
const packedFiles = (await run('tar', ['-tf', cliTarball], host)).split('\n')
for (const name of ['@cordisx/channel', '@cordisx/plugin-cli-proxy-api']) {
  if (!packedFiles.includes(`package/dist/bundled-plugins/${name}/package.json`)) {
    throw new Error(`CLI tarball omitted bundled runtime dependency: ${name}`)
  }
}
if (packedFiles.some(file => file.startsWith('package/node_modules/@cordisx/protocol/'))) {
  throw new Error('Protocol must remain a shared, unbundled dependency')
}
await pack(path.join(host, 'packages/create-cordisx-plugin'), artifacts)
const packages = []
for (const filename of (await readdir(artifacts)).sort()) {
  packages.push({
    filename,
    sha256: await digest(path.join(artifacts, filename)),
    integrity: `sha512-${await digest(path.join(artifacts, filename), 'sha512')}`,
  })
}
await save(path.join(output, 'sdk-evidence.json'), {
  hostCommit: commit,
  ...(experimentalInputs ? { experimentalInputs } : {}),
  node: process.version,
  npm: await run('npm', ['--version'], host),
  sources: [
    ...records.map(({ location, spec }) => ({
      location,
      spec: spec === protocolTarballUrl && experimentalProtocol ? 'experimental-protocol' : spec,
    })),
    ...pluginRecords,
  ],
  packages,
})
console.log(`[sdk] verified packages and hashes: ${path.join(output, 'sdk-evidence.json')}`)
