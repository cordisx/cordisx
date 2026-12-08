import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'

import { OwnerDraftFilesAuthority } from './owner-draft-files-authority.js'
import { issueOwnerDocumentPrincipalToken } from './owner-document-rpc.js'

test('authority uses current signed owner, rejects forged scope and preserves bytes', async () => {
  const root = process.env.CORDISX_DRAFT_FILE_TEST_ROOT ?? os.tmpdir()
  const homeDir = await mkdtemp(path.join(root, 'authority-'))
  try {
    const secret = 'synthetic test secret'
    const principal = {
      profileId: 'fixture',
      generation: 'owner-1',
      moduleGeneration: 'module-1',
      identity: { source: 'fixture', pluginId: 'conversations' },
    }
    const token = issueOwnerDocumentPrincipalToken(secret, principal)
    let current = true
    const authority = new OwnerDraftFilesAuthority({
      homeDir,
      secret,
      profileId: 'fixture',
      generation: 'owner-1',
      principalAllowed: () => current,
    })
    const common = { contract: 'cordisx.platform-draft-files/v1', schemaVersion: 1 }
    const scope = { kind: 'new', draftId: 'synthetic' }
    const bytes = Buffer.from('synthetic bytes')
    const file = {
      id: 'f-1',
      name: 'synthetic.txt',
      mediaType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    assert.deepEqual(await authority.run('not-a-token', { ...common, operation: 'list', scope }), {
      status: 'unavailable',
      code: 'owner-unavailable',
    })
    assert.deepEqual(
      await authority.run(token, {
        ...common,
        operation: 'put',
        scope,
        file,
        data: bytes.toString('base64'),
        profileId: 'other',
      }),
      { status: 'conflict', code: 'invalid-command' },
    )
    assert.deepEqual(
      await authority.run(token, { ...common, operation: 'put', scope, file, data: bytes.toString('base64') }),
      { status: 'ok', value: file },
    )
    const read = await authority.run(token, { ...common, operation: 'read', scope, id: file.id })
    assert.deepEqual(read, { status: 'ok', value: { file, data: bytes.toString('base64') } })
    const otherToken = issueOwnerDocumentPrincipalToken(secret, {
      ...principal,
      identity: { ...principal.identity, pluginId: 'other-plugin' },
    })
    assert.deepEqual(await authority.run(otherToken, { ...common, operation: 'read', scope, id: file.id }), {
      status: 'conflict',
      code: 'not-found',
    })
    const oldToken = issueOwnerDocumentPrincipalToken(secret, { ...principal, generation: 'old-owner' })
    assert.deepEqual(await authority.run(oldToken, { ...common, operation: 'read', scope, id: file.id }), {
      status: 'unavailable',
      code: 'owner-unavailable',
    })
    current = false
    assert.deepEqual(await authority.run(token, { ...common, operation: 'read', scope, id: file.id }), {
      status: 'unavailable',
      code: 'owner-unavailable',
    })
  } finally {
    if (!process.env.CORDISX_DRAFT_FILE_TEST_ROOT) await rm(homeDir, { recursive: true, force: true })
  }
})
