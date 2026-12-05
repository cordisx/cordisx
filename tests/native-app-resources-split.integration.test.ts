import { createPackage } from '@electron/asar'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readNativeSubmissionResources } from '../packages/cli/src/launcher/native-app-resources.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-webview-archive-'))
  roots.push(root)
  const contents = path.join(root, 'Fixture.app/Contents')
  await mkdir(path.join(contents, 'Resources'), { recursive: true })
  return { root, contents }
}

async function archive(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  files: Readonly<Record<string, string>>,
) {
  const source = path.join(f.root, name + '-source')
  await mkdir(source)
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(source, relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  const target = path.join(f.contents, 'Resources', name)
  await createPackage(source, target)
  return target
}

const entryFiles = {
  'webview/index.html': '<script type="module" src="./assets/entry.js"></script>',
  'webview/assets/entry.js': 'export const entry = true;',
}

it.each(['app.asar', 'webview.asar'])(
  'reads the HTML-owned resource graph from %s without changing archive bytes',
  async name => {
    const f = await fixture()
    const file = await archive(f, name, {
      ...entryFiles,
      'webview/assets/entry.js': 'import "./bridge.js"; void import(`./async/lazy.js`);',
      'webview/assets/bridge.js': 'export { capability } from "./async/owner.js";',
      'webview/assets/async/owner.js': 'export const capability = "fixture-capability";',
      'webview/assets/async/lazy.js': 'export const lazy = "fixture-capability";',
      'webview/assets/async/unreachable.js': 'export const other = "fixture-capability";',
    })
    const before = await readFile(file)
    expect(readNativeSubmissionResources(f.contents, [['fixture-capability']]).map(resource => resource.url).sort())
      .toEqual([
        'app://-/assets/entry.js',
        'app://-/assets/async/lazy.js',
        'app://-/assets/async/owner.js',
      ].sort())
    expect(await readFile(file)).toEqual(before)
  },
)

it('prefers the split webview archive over unrelated or stale main-process resources', async () => {
  const f = await fixture()
  await archive(f, 'app.asar', entryFiles)
  await archive(f, 'webview.asar', {
    'webview/index.html': '<script type="module" src="./assets/current.js"></script>',
    'webview/assets/current.js': 'export const current = true;',
  })
  expect(readNativeSubmissionResources(f.contents).map(resource => resource.url))
    .toEqual(['app://-/assets/current.js'])
})

it('retains legacy prefix discovery when the split archive does not exist', async () => {
  const f = await fixture()
  await archive(f, 'app.asar', {
    'webview/assets/app-initial-fixture.js': 'export const initial = true;',
    'webview/assets/app-shared-fixture.js': 'export const shared = true;',
  })
  expect(readNativeSubmissionResources(f.contents).map(resource => resource.url).sort())
    .toEqual(['app://-/assets/app-initial-fixture.js', 'app://-/assets/app-shared-fixture.js'])
})

it('does not silently recover an incomplete split archive from an otherwise valid legacy archive', async () => {
  const f = await fixture()
  await archive(f, 'app.asar', entryFiles)
  await archive(f, 'webview.asar', { 'main.js': 'export {}' })
  expect(() => readNativeSubmissionResources(f.contents)).toThrow('no local application entry scripts')
})

it('does not silently recover a corrupt split archive from an otherwise valid legacy archive', async () => {
  const f = await fixture()
  await archive(f, 'app.asar', entryFiles)
  await writeFile(path.join(f.contents, 'Resources/webview.asar'), 'not an archive')
  expect(() => readNativeSubmissionResources(f.contents)).toThrow()
})

it.each(['directory', 'symlink'])('rejects a split archive replaced by a %s', async kind => {
  const f = await fixture()
  const legacy = await archive(f, 'app.asar', entryFiles)
  const split = path.join(f.contents, 'Resources/webview.asar')
  if (kind === 'directory') await mkdir(split)
  else await symlink(legacy, split)
  expect(() => readNativeSubmissionResources(f.contents)).toThrow('webview archive is not a regular file')
})
