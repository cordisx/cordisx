import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'
import {
  holdPlatformAcpSource,
  notePlatformAcpTargetDispatch,
  recoverPlatformAcpSource,
} from '../packages/cli/src/launcher/platform-acp-source-fence.js'
import {
  type PlatformContinuationOperationRecord,
  PlatformContinuationStore,
} from '../packages/cli/src/launcher/platform-continuation-store.js'

async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'platform-acp-source-'))
  const storage = path.join(dir, 'sessions.json'), journal = path.join(dir, 'continuations.json')
  let sourceStore = await ChannelConversationStore.open(storage, true)
  let ledger = await PlatformContinuationStore.open(journal)
  const ref = { providerId: 'acp-claude-code-source', remoteSessionId: 'cx-acp-' + randomUUID() },
    other = 'cx-acp-' + randomUUID(),
    id = ref.remoteSessionId,
    operationId = randomUUID()
  await sourceStore.mutate(state => {
    state.externalSessions = Object.fromEntries([other, id].map(key => [key, {
      state: 'ready' as const,
      id: key,
      runtime: 'claude-code' as const,
      providerId: 'source',
      model: 'model',
      cwd: dir,
      nativeId: key + '-native',
      creationOperationId: randomUUID(),
    }]))
  })
  const record: PlatformContinuationOperationRecord = {
    actor: 'fixture',
    requestFingerprint: 'a'.repeat(64),
    source: ref,
    target: { providerId: 'dest', modelId: 'model' },
    mode: 'linked',
    operationId,
    historyCategories: ['user-text'],
    disclosureDigest: 'b'.repeat(64),
    logicalConversationId: 'logical',
    expectedRevision: 0,
    sourceVersion: 'v',
    sourceConfigFingerprint: 'cfg',
    state: 'creating',
    updatedAt: new Date().toISOString(),
  }
  return {
    id,
    other,
    ref,
    operationId,
    record,
    dir,
    sourceStore: () => sourceStore,
    ledger: () => ledger,
    hold: () => holdPlatformAcpSource(sourceStore, id, ref.providerId, operationId, id + '-native', ledger, () => true),
    recover: () => recoverPlatformAcpSource(sourceStore, ledger, id, () => true),
    reopen: async () => {
      await sourceStore.close()
      await ledger.close()
      sourceStore = await ChannelConversationStore.open(storage, true)
      ledger = await PlatformContinuationStore.open(journal)
    },
    close: async () => {
      await sourceStore.close()
      await ledger.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

it('durably holds only the selected ready source, and releases a proven pre-reservation exit on reopen', async () => {
  const f = await fixture()
  try {
    await f.hold()
    let state = f.sourceStore().snapshot()
    expect(state.externalSessions?.[f.id]?.state).toBe('unknown')
    expect(state.externalSessions?.[f.other]?.state).toBe('ready')
    expect(state.schemaVersion).toBe(4)
    await f.reopen()
    await f.recover()
    state = f.sourceStore().snapshot()
    expect(state.externalSessions?.[f.id]?.state).toBe('ready')
    expect(state.platformContinuationSourceFencesV1).toBeUndefined()
  } finally {
    await f.close()
  }
})

it('preserves a reserved or uncertain source across reopen and refuses a replacement journal', async () => {
  const f = await fixture(), replacement = await PlatformContinuationStore.open(path.join(f.dir, 'other.json'))
  try {
    await f.hold()
    const state = await f.ledger().load()
    await f.ledger().save({ ...state, operations: { [f.operationId]: f.record } })
    await notePlatformAcpTargetDispatch(f.sourceStore(), f.id, f.operationId, () => true)
    await f.recover()
    expect(f.sourceStore().snapshot().externalSessions?.[f.id]?.state).toBe('unknown')
    await f.reopen()
    expect((await f.ledger().load()).operations[f.operationId]?.state).toBe('unknown')
    await recoverPlatformAcpSource(f.sourceStore(), replacement, f.id, () => true)
    await f.recover()
    expect(f.sourceStore().snapshot().externalSessions?.[f.id]?.state).toBe('unknown')
    const original = await f.ledger().load()
    await f.ledger().save({ ...original, operations: {} })
    await f.recover()
    expect(f.sourceStore().snapshot().externalSessions?.[f.id]?.state).toBe('unknown')
    await f.ledger().save({
      ...original,
      operations: { [f.operationId]: { ...f.record, state: 'rejected', code: 'UNAVAILABLE' } },
    })
    await recoverPlatformAcpSource(f.sourceStore(), replacement, f.id, () => true)
    expect(f.sourceStore().snapshot().externalSessions?.[f.id]?.state).toBe('unknown')
    await f.recover()
    expect(f.sourceStore().snapshot().externalSessions?.[f.id]?.state).toBe('ready')
  } finally {
    await replacement.close()
    await f.close()
  }
})
