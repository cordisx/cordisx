import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { recover, verifyRelease } from './recover-shortcut-runtime-history.mjs'

test('rejects paths in place of previously observed runtime IDs before reading a registry', async () => {
  await assert.rejects(
    recover({ previous: '../other', current: '0123456789abcdef', digest: '0'.repeat(64) }),
    /Expected distinct descriptor IDs/,
  )
})

test('verifies a published archive before comparing local launch files without executing them', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shortcut-history-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const release = path.join(root, 'package')
  for (
    const name of [
      'package.json',
      'dist/src/cli.js',
      'dist/src/cli/shortcut-entry.js',
      'dist/native/native-helper-artifact.json',
    ]
  ) {
    const file = path.join(release, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'synthetic data for ' + name)
  }
  const archive = path.join(root, 'release.tgz')
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', root, 'package'])
  const sri = 'sha512-' + createHash('sha512').update(await readFile(archive)).digest('base64')
  await assert.rejects(verifyRelease(release, archive, 'sha512-unknown'), /integrity mismatch/)
  const canonical = await realpath(release)
  await verifyRelease(canonical, archive, sri)
  await writeFile(path.join(release, 'dist/src/cli/shortcut-entry.js'), 'modified')
  await assert.rejects(verifyRelease(canonical, archive, sri), /launch files differ/)
})
