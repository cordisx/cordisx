import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  formatSha256Sums,
  packageTarballFilename,
  panePluginDefinitions,
  PANES_CHECKSUM_FILENAME,
  parseSha256Sums,
  verifyPanePluginDirectory,
} from './ci-pane-plugins.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

function createPaneFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cordisx-pane-plugins-test-'))
  const entries = []
  for (const definition of panePluginDefinitions) {
    const manifest = JSON.parse(readFileSync(path.join(root, definition.directory, 'package.json'), 'utf8'))
    const filename = packageTarballFilename(definition.name, manifest.version)
    const content = Buffer.from(`fixture:${filename}\n`)
    writeFileSync(path.join(dir, filename), content)
    entries.push({ filename, sha256: sha256(content) })
  }
  writeFileSync(path.join(dir, PANES_CHECKSUM_FILENAME), formatSha256Sums(entries), 'utf8')
  return { dir, entries }
}

test('pane plugin tarball filenames strip scope cleanly', () => {
  assert.equal(packageTarballFilename('@cordisx/plugin-browser-cdp', '0.1.1'), 'cordisx-plugin-browser-cdp-0.1.1.tgz')
  assert.equal(packageTarballFilename('@cordisx/plugin-desktop-cua', '0.1.0'), 'cordisx-plugin-desktop-cua-0.1.0.tgz')
  assert.equal(packageTarballFilename('@cordisx/plugin-mobile-adb', '0.1.0'), 'cordisx-plugin-mobile-adb-0.1.0.tgz')
})

test('checksum formatter and parser preserve deterministic sha256sum format', () => {
  const formatted = formatSha256Sums([
    { filename: 'b.tgz', sha256: 'b'.repeat(64) },
    { filename: 'a.tgz', sha256: 'a'.repeat(64) },
  ])
  assert.equal(formatted, `${'a'.repeat(64)}  a.tgz\n${'b'.repeat(64)}  b.tgz\n`)
  assert.deepEqual(parseSha256Sums(formatted), [
    { filename: 'a.tgz', sha256: 'a'.repeat(64) },
    { filename: 'b.tgz', sha256: 'b'.repeat(64) },
  ])
})

test('verifyPanePluginDirectory accepts valid tarballs and rejects tampering or missing assets', async () => {
  const { dir, entries } = createPaneFixture()
  try {
    const verified = await verifyPanePluginDirectory(dir, root)
    assert.equal(verified.length, 3)

    const target = entries[0].filename
    writeFileSync(path.join(dir, target), 'tampered\n')
    await assert.rejects(verifyPanePluginDirectory(dir, root), /checksum mismatch/)

    mkdirSync(path.join(dir, 'extra'), { recursive: true })
    writeFileSync(path.join(dir, PANES_CHECKSUM_FILENAME), `${'0'.repeat(64)}  unexpected.tgz\n`)
    await assert.rejects(verifyPanePluginDirectory(dir, root), /expected 3 entries/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
