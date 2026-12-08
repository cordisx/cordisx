import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'

import { ServiceRendererDocuments } from './service-renderer-documents.js'
import { managerDocumentWrite } from './manager-document-write.js'
import { BrowserOwnerDocumentBridge, CordisXOwnerDocumentBroker } from '../renderer/owner-documents.js'
import { runtimeOwnerDraftFiles } from '../renderer/platform/runtime-owner-draft-files.js'

test('Web draft file transport binds the live plugin owner and carries maximum file bytes', async () => {
  const root = process.env.CORDISX_DRAFT_FILE_TEST_ROOT ?? os.tmpdir()
  const homeDir = await mkdtemp(path.join(root, 'renderer-'))
  try {
    const source = 'https://example.test/synthetic-plugin'
    const alias = `https://renderer.cordisx.invalid/plugin/${'a'.repeat(64)}`
    const abort = new AbortController()
    const context = {
      profileId: 'synthetic',
      rendererId: 'renderer',
      ownerGeneration: 'generation',
      signal: abort.signal,
      admitted: true,
    }
    const plugin = { id: 'conversations', enabled: true, moduleGeneration: 'module-1' }
    const snapshot = { active: { plugins: [plugin] }, registryEpoch: 1 }
    const identity = {
      currentAlias: () => alias,
      resolveLifecycle: () => ({ source, pluginId: plugin.id, digest: 'synthetic' }),
    }
    const entry = {
      snapshot,
      bootstrapConfirmed: true,
      identity,
      identityContext: context,
      identityAliases: new Map([[plugin.id, alias]]),
    }
    const entries = new Map([[context.rendererId, entry]])
    const docs = new ServiceRendererDocuments(
      {
        homeDir,
        profileId: context.profileId,
        generation: context.ownerGeneration,
        entries,
        current: (id: string, value: unknown) => entries.get(id) === value,
        snapshot: () => snapshot,
      } as any,
    )
    const [binding] = docs.initial(context, entry as any)
    assert.ok(binding)
    const channel = docs.channel()
    const scope = { kind: 'new', draftId: 'synthetic' }
    const bytes = Buffer.alloc(131_072, 19)
    const file = {
      id: 'f1',
      name: 'synthetic.txt',
      mediaType: 'text/plain',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const command = {
      contract: 'cordisx.platform-draft-files/v1',
      schemaVersion: 1,
      operation: 'put',
      scope,
      file,
      data: bytes.toString('base64'),
    }
    const payload = JSON.stringify({
      version: 1,
      requestId: 'request-1',
      token: binding.token,
      operation: 'draft-files',
      command,
    })
    assert.ok(Buffer.byteLength(payload) > 160 * 1024)
    assert.equal(managerDocumentWrite(payload), true)
    assert.equal(
      managerDocumentWrite(JSON.stringify({ operation: 'draft-files', command: { operation: 'unexpected' } })),
      undefined,
    )
    const prepared = channel.prepare(payload, context)
    assert.equal(prepared.mode, 'write')
    const result = await prepared.dispatch() as { value: { status: string } }
    assert.equal(result.value.status, 'ok')
    const readPayload = JSON.stringify({
      version: 1,
      requestId: 'request-2',
      token: binding.token,
      operation: 'draft-files',
      command: { contract: command.contract, schemaVersion: 1, operation: 'read', scope, id: file.id },
    })
    assert.equal(managerDocumentWrite(readPayload), false)
    const read = await channel.prepare(readPayload, context).dispatch() as {
      value: { status: string; value: { data: string } }
    }
    assert.equal(read.value.status, 'ok')
    assert.deepEqual(Buffer.from(read.value.value.data, 'base64'), bytes)
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      void Promise.resolve(channel.prepare(payload, context).dispatch()).then(value => {
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify(value))
      })
    }
    const bridge = new BrowserOwnerDocumentBridge()
    const broker = new CordisXOwnerDocumentBroker(bridge, [binding])
    const controller = { principalLive: true }
    const runtime = {
      disposed: false,
      ownerDocumentBroker: () => broker,
      activeController: () => () => controller,
      metadata: () => ({ hostKind: 'standalone' }),
      moduleGenerationOf: () => () => 'module-1',
    }
    const client = runtimeOwnerDraftFiles(runtime as any, { id: plugin.id, source: alias }, abort.signal)
    assert.ok(client)
    const second = { ...file, id: 'f2' }
    assert.equal((await client.put({ scope: scope as any, file: second as any, bytes })).status, 'ok')
    const loaded = await client.read({ scope: scope as any, id: second.id })
    assert.equal(loaded.status, 'ok')
    if (loaded.status === 'ok') assert.deepEqual(Buffer.from(loaded.value.bytes), bytes)
    abort.abort()
    assert.equal((await client.read({ scope: scope as any, id: second.id })).status, 'unavailable')
    broker.dispose()
    const stale = await channel.prepare(readPayload, context).dispatch() as { value: { status: string } }
    assert.equal(stale.value.status, 'unavailable')
    const nextAbort = new AbortController()
    const nextContext = { ...context, ownerGeneration: 'generation-2', signal: nextAbort.signal }
    const nextEntry = { ...entry, identityContext: nextContext }
    const nextEntries = new Map([[nextContext.rendererId, nextEntry]])
    const nextDocs = new ServiceRendererDocuments(
      {
        homeDir,
        profileId: nextContext.profileId,
        generation: nextContext.ownerGeneration,
        entries: nextEntries,
        current: (id: string, value: unknown) => nextEntries.get(id) === value,
        snapshot: () => snapshot,
      } as any,
    )
    const [nextBinding] = nextDocs.initial(nextContext, nextEntry as any)
    assert.ok(nextBinding)
    const nextChannel = nextDocs.channel()
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      void Promise.resolve(nextChannel.prepare(payload, nextContext).dispatch()).then(value => {
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify(value))
      })
    }
    const nextBroker = new CordisXOwnerDocumentBroker(new BrowserOwnerDocumentBridge(), [nextBinding])
    const nextRuntime = { ...runtime, ownerDocumentBroker: () => nextBroker }
    const reopened = runtimeOwnerDraftFiles(nextRuntime as any, { id: plugin.id, source: alias }, nextAbort.signal)
    assert.ok(reopened)
    const recovered = await reopened.read({ scope: scope as any, id: second.id })
    assert.equal(recovered.status, 'ok')
    if (recovered.status === 'ok') assert.deepEqual(Buffer.from(recovered.value.bytes), bytes)
    nextBroker.dispose()
  } finally {
    Reflect.deleteProperty(globalThis, '__cordisxOwnerDocumentRequestV1')
    if (!process.env.CORDISX_DRAFT_FILE_TEST_ROOT) await rm(homeDir, { recursive: true, force: true })
  }
})
