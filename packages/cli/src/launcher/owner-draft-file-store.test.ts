import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'

import { type DraftFile, OwnerDraftFileStore } from './owner-draft-file-store.js'

test('draft file owner and session isolation, bytes, move, and exact removal', async () => {
  const root = process.env.CORDISX_DRAFT_FILE_TEST_ROOT ?? os.tmpdir()
  const home = await mkdtemp(path.join(root, 'case-'))
  try {
    let current = true
    const store = new OwnerDraftFileStore(home, () => current)
    const owner = { profileId: 'synthetic', identity: { source: 'fixture', pluginId: 'conversations' } }
    const other = { profileId: 'synthetic', identity: { source: 'fixture', pluginId: 'different' } }
    const source = { kind: 'new' as const, draftId: 'draft-1' }
    const target = { kind: 'session' as const, session: { providerId: 'fixture', remoteSessionId: 'session-1' } }
    const bytes = Buffer.from('synthetic test payload')
    const file: DraftFile = {
      id: 'batch-1',
      name: 'draft.txt',
      mediaType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    assert.equal((await store.put(owner, source, file, bytes)).status, 'ok')
    const ownerRoot = path.join(home, 'state', 'owner-draft-files', 'v1')
    const ownerDirs = await readdir(ownerRoot)
    assert.equal(ownerDirs.length, 1)
    const ownerDir = path.join(ownerRoot, ownerDirs[0]!)
    assert.equal((await stat(ownerDir)).mode & 0o077, 0)
    const blobs = (await readdir(ownerDir)).filter(name => name.endsWith('.blob'))
    assert.equal(blobs.length, 1)
    assert.equal((await stat(path.join(ownerDir, blobs[0]!))).mode & 0o077, 0)
    assert.equal((await store.put(owner, source, file, bytes)).status, 'ok')
    assert.equal((await store.put(owner, source, { ...file, name: 'different.txt' }, bytes)).status, 'conflict')
    assert.equal((await store.put(owner, source, { ...file, id: 'bad', name: '../bad' }, bytes)).status, 'conflict')
    current = false
    assert.equal((await store.read(owner, source, file.id)).status, 'unavailable')
    current = true
    assert.deepEqual(await store.list(other, source), { status: 'ok', value: [] })
    assert.deepEqual(await store.list(owner, target), { status: 'ok', value: [] })
    const read = await store.read(owner, source, file.id)
    assert.equal(read.status, 'ok')
    if (read.status === 'ok') assert.deepEqual(read.value.bytes, bytes)
    assert.equal((await store.move(owner, source, target, file.id, file.sha256)).status, 'ok')
    assert.equal((await store.move(owner, source, target, file.id, file.sha256)).status, 'conflict')
    assert.equal((await store.remove(owner, target, file.id, '0'.repeat(64))).status, 'conflict')
    assert.equal((await store.read(owner, target, file.id)).status, 'ok')
    assert.equal((await store.remove(owner, target, file.id, file.sha256)).status, 'ok')
    assert.deepEqual(await store.list(owner, target), { status: 'ok', value: [] })
    const second = new OwnerDraftFileStore(home, () => current)
    const concurrent = await Promise.all([
      store.put(owner, target, { ...file, id: 'concurrent-a' }, bytes),
      second.put(owner, target, { ...file, id: 'concurrent-b' }, bytes),
    ])
    assert.deepEqual(concurrent.map(result => result.status), ['ok', 'ok'])
    const listed = await store.list(owner, target)
    assert.equal(listed.status, 'ok')
    if (listed.status === 'ok') {
      assert.deepEqual(listed.value.map(item => item.id).sort(), ['concurrent-a', 'concurrent-b'])
    }
    assert.equal((await stat(home)).isDirectory(), true)
  } finally {
    if (!process.env.CORDISX_DRAFT_FILE_TEST_ROOT) await rm(home, { recursive: true, force: true })
  }
})

test('lease loss before the atomic commit never reports an accepted file', async () => {
  const root = process.env.CORDISX_DRAFT_FILE_TEST_ROOT ?? os.tmpdir()
  const home = await mkdtemp(path.join(root, 'lease-'))
  try {
    let calls = 0
    const owner = { profileId: 'synthetic', identity: { source: 'fixture', pluginId: 'conversations' } }
    const scope = { kind: 'new' as const, draftId: 'draft-lease' }
    const bytes = Buffer.from('synthetic')
    const file: DraftFile = {
      id: 'lease-f',
      name: 'synthetic.txt',
      mediaType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const stale = new OwnerDraftFileStore(home, () => ++calls < 5)
    const outcome = await stale.put(owner, scope, file, bytes)
    assert.notEqual(outcome.status, 'ok')
    const reopened = new OwnerDraftFileStore(home, () => true)
    assert.deepEqual(await reopened.list(owner, scope), { status: 'ok', value: [] })
  } finally {
    if (!process.env.CORDISX_DRAFT_FILE_TEST_ROOT) await rm(home, { recursive: true, force: true })
  }
})
