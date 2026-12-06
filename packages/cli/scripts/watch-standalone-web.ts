import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { StandaloneRuntimeBundleCache } from '../src/launcher/standalone-runtime-bundle.js'

// This process is deliberately separate from the service owner. It publishes
// a revision only after the complete Host renderer and assets compile.
const root = fileURLToPath(new URL('..', import.meta.url))
const runtime = path.join(root, 'src/renderer/runtime.ts')
const installed = process.env.CORDISX_WEB_DEV_PACKAGE
const revisionFile = process.env.CORDISX_WEB_DEV_REVISION
const bundles = process.env.CORDISX_WEB_DEV_BUNDLE_DIR
if (
  !installed || !revisionFile || !bundles || !path.isAbsolute(installed) || !path.isAbsolute(revisionFile)
  || !path.isAbsolute(bundles)
) {
  throw new Error('Set absolute CORDISX_WEB_DEV_PACKAGE, CORDISX_WEB_DEV_BUNDLE_DIR and CORDISX_WEB_DEV_REVISION paths')
}
const destination = path.join(installed, 'dist/assets/manager')
const built = path.join(root, 'dist/assets/manager')
const shellAssets = ['manager-host.css', 'manager-shell.js', 'manager-standalone.js'] as const
const refreshRequest = path.join(path.dirname(revisionFile), 'host-refresh-request')

async function readOptional(file: string): Promise<Buffer> {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return Buffer.alloc(0)
  }
}
let busy = false
let pending = false
let timer: ReturnType<typeof setTimeout> | undefined
let forced = false
let observedStamp = ''
let observedDigest = ''

const watchedDirectories = ['src/renderer', 'src/independent-manager'].map(directory => path.join(root, directory))
const workerAsset = path.join(root, 'assets/manager/manager-resource-worker.js')
const watchedFiles = [
  workerAsset,
  ...['src/ui.ts', 'src/launcher/react-virtual-modules.ts'].map(file => path.join(root, file)),
]
const scan = async () => {
  const files: string[] = [...watchedFiles]
  const collect = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      if (entry.isDirectory()) await collect(filename)
      else if (entry.isFile()) files.push(filename)
    }
  }
  await Promise.all(watchedDirectories.map(collect))
  files.sort()
  const entries = await Promise.all(files.map(async file => ({ file, info: await stat(file) })))
  const stamp = entries.map(({ file, info }) => `${file}\0${info.size}\0${info.mtimeMs}`).join('\n')
  if (stamp === observedStamp) return false
  const hash = createHash('sha256')
  for (const { file } of entries) hash.update(file).update('\0').update(await readFile(file))
  observedStamp = stamp
  const digest = hash.digest('hex')
  if (digest === observedDigest) return false
  observedDigest = digest
  return true
}

const run = async (script: string) =>
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', script)], { stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${script} exited ${code}`)))
  })
const atomicallyCopy = async (source: string, target: string) => {
  const temporary = `${target}.${process.pid}.tmp`
  await copyFile(source, temporary)
  await rename(temporary, target)
}
const build = async () => {
  if (busy) {
    pending = true
    return
  }
  busy = true
  try {
    do {
      pending = false
      const cache = new StandaloneRuntimeBundleCache()
      try {
        const [bundle] = await Promise.all([
          cache.snapshot(runtime),
          run('build-manager-styles.mjs'),
          run('build-manager-shell.mjs'),
          run('build-manager-standalone.mjs'),
        ])
        if (pending) continue
        await mkdir(bundles, { recursive: true, mode: 0o700 })
        // The browser needs a new generation only for different published bytes or an
        // explicitly requested plugin/owner change. Unused edits and format passes
        // can produce exactly the same runtime, shell, CSS and worker.
        const inputs = await Promise.all([
          ...shellAssets.map(asset => readFile(path.join(built, asset))),
          readFile(workerAsset),
          readOptional(refreshRequest),
        ])
        const hash = createHash('sha256').update(createHash('sha256').update(bundle).digest())
        for (const bytes of inputs) hash.update(createHash('sha256').update(bytes).digest())
        const revision = hash.digest('hex')
        if (pending) continue
        if (
          (await readOptional(revisionFile!)).toString().trim() === revision
          && await stat(path.join(bundles, revision + '.js')).then(s => s.isFile(), () => false)
        ) continue
        await writeFile(path.join(bundles, `${revision}.js`), bundle, { mode: 0o600 })
        await mkdir(destination, { recursive: true })
        for (const asset of shellAssets) {
          await atomicallyCopy(path.join(built, asset), path.join(destination, asset))
        }
        await atomicallyCopy(workerAsset, path.join(destination, path.basename(workerAsset)))
        const temporary = `${revisionFile}.${process.pid}.tmp`
        await writeFile(temporary, revision, { mode: 0o600 })
        await rename(temporary, revisionFile)
        console.log(`[web-dev] Host renderer ready ${revision.slice(0, 12)}`)
        const files = (await readdir(bundles, { withFileTypes: true }))
          .filter(file => file.isFile() && /^[a-f0-9]{64}\.js$/u.test(file.name) && file.name !== `${revision}.js`)
        const previous = await Promise.all(files.map(async file => ({
          name: file.name,
          modified: (await stat(path.join(bundles, file.name))).mtimeMs,
        })))
        previous.sort((a, b) => a.modified - b.modified)
        // A running owner keeps the active bundle in memory. Retain the last
        // two previous candidates for browsers racing a publication.
        while (previous.length > 2) await unlink(path.join(bundles, previous.shift()!.name))
      } finally {
        cache.close()
      }
    } while (pending)
  } catch (error) {
    console.error('[web-dev] Host build failed; keeping the last published revision:', error)
    if (pending) setTimeout(() => void build(), 500)
  } finally {
    busy = false
  }
}
const schedule = (force = false) => {
  forced ||= force
  if (timer !== undefined) clearTimeout(timer)
  timer = setTimeout(() => {
    void scan().then(changed => {
      const shouldBuild = forced || changed
      forced = false
      if (!shouldBuild) return
      if (busy) pending = true
      else void build()
    }).catch(error => console.error('[web-dev] Unable to inspect Host changes:', error))
  }, 350)
}
await scan()
for (const directory of watchedDirectories) {
  watch(directory, { recursive: true }, () => schedule())
}
for (const file of watchedFiles) watch(file, () => schedule())
watch(path.dirname(revisionFile), (_event, filename) => {
  if (filename?.toString() === 'host-refresh-request') schedule(true)
})
void build()
