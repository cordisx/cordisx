import { createHash } from 'node:crypto'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkout, json, linkPluginBuildDependencies, pack, run, save, verifyPackage } from './sdk-build-tools.mjs'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliRoot = path.join(repositoryRoot, 'packages/cli')
const manifest = await json(path.join(cliRoot, 'package.json'))
const targetRoot = path.join(cliRoot, 'dist/bundled-plugins')
const sources = manifest.cordisxSources
const expected = ['@cordisx/channel', '@cordisx/plugin-cli-proxy-api']
const cacheRoot = process.env.CORDISX_BUNDLED_PLUGINS_CACHE
  ? path.resolve(process.env.CORDISX_BUNDLED_PLUGINS_CACHE)
  : undefined

if (sources === undefined || expected.some(name => typeof sources[name] !== 'string')) {
  throw new Error('cordisxSources must provide exact Channel and CLIProxy Git revisions')
}

async function tryRestoreCache(cacheDir) {
  if (!cacheDir) return false
  try {
    for (const name of expected) {
      const cachedDir = path.join(cacheDir, name)
      const pkg = await verifyPackage(cachedDir, true)
      if (pkg.cordisxSource !== sources[name]) return false
    }
    const archive = path.join(cacheDir, '@cordisx/channel.archive')
    const archiveMeta = await json(path.join(cacheDir, '@cordisx/channel-archive.json'))
    if (archiveMeta.source !== sources['@cordisx/channel']) return false
    const actualIntegrity = `sha256:${createHash('sha256').update(await readFile(archive)).digest('hex')}`
    if (archiveMeta.integrity !== actualIntegrity) return false
    await rm(targetRoot, { recursive: true, force: true })
    await mkdir(path.dirname(targetRoot), { recursive: true })
    await cp(cacheDir, targetRoot, { recursive: true, force: true })
    console.log('[ci] reused cached bundled runtime plugins')
    return true
  } catch {
    return false
  }
}

if (!(await tryRestoreCache(cacheRoot))) {
  await rm(targetRoot, { recursive: true, force: true })
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cordisx-runtime-plugins-'))
  try {
    await Promise.all(expected.map(async name => {
      const spec = sources[name]
      const safeName = name.replaceAll('/', '__')
      const source = path.join(temporary, 'sources', safeName)
      await checkout(spec, source)
      await linkPluginBuildDependencies(source, repositoryRoot)
      await run('npm', ['run', 'build'], source, {
        ...process.env,
        PATH: [
          path.join(repositoryRoot, 'node_modules/.bin'),
          path.join(cliRoot, 'node_modules/.bin'),
          process.env.PATH,
        ].join(path.delimiter),
      })
      await verifyPackage(source, true)

      const tarball = await pack(source, path.join(temporary, 'packages', safeName))
      const destination = path.join(targetRoot, name)
      await mkdir(destination, { recursive: true })
      await run('tar', ['-xf', tarball, '--strip-components=1', '-C', destination], repositoryRoot)
      await verifyPackage(destination, true)
      const packageFile = path.join(destination, 'package.json')
      await save(packageFile, { ...JSON.parse(await readFile(packageFile, 'utf8')), cordisxSource: spec })
      if (name === '@cordisx/channel') {
        const archive = path.join(targetRoot, '@cordisx/channel.archive')
        await copyFile(tarball, archive)
        await save(path.join(targetRoot, '@cordisx/channel-archive.json'), {
          source: spec,
          integrity: `sha256:${createHash('sha256').update(await readFile(archive)).digest('hex')}`,
        })
      }
    }))
    if (cacheRoot) {
      await rm(cacheRoot, { recursive: true, force: true })
      await mkdir(path.dirname(cacheRoot), { recursive: true })
      await cp(targetRoot, cacheRoot, { recursive: true, force: true })
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
