import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ChannelConversationStore } from '../packages/cli/src/launcher/channel-conversation-store.js'

const record = {
  id: 'switch:abc',
  recordId: 'input',
  sourceBindingId: 'binding',
  sourceSessionId: 'session',
  sourceBindingFingerprint: 'a'.repeat(64),
  sourceEventFingerprint: 'b'.repeat(64),
  requestKind: 'command',
  sourceTaskSettingsFingerprint: 'c'.repeat(64),
  policyRevision: 0,
  taskConfigRevision: 0,
  selection: { runtime: 'agy', providerId: 'provider', model: 'model', projectId: 'project' },
  createdAt: 1,
  state: 'dispatching',
} as const

it('preserves unrelated records and marks an interrupted switch uncertain on restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-switch-store-'))
  const file = path.join(root, 'state.json')
  try {
    const store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      state.runtimeSwitches = { [record.id]: { ...record } }
      state.jobs.existing = {
        id: 'existing',
        recordId: 'old',
        autoCreate: false,
        state: 'reconciliation-required',
        code: 'NATIVE_OPERATION_UNAVAILABLE_AFTER_RESTART',
      }
    })
    expect(store.snapshot().schemaVersion).toBe(6)
    await store.close()
    const reopened = await ChannelConversationStore.open(file)
    expect(reopened.snapshot().runtimeSwitches?.[record.id]).toMatchObject({
      state: 'unknown',
      code: 'RUNTIME_SWITCH_EFFECT_UNCERTAIN',
    })
    expect(reopened.snapshot().jobs.existing).toMatchObject({
      state: 'reconciliation-required',
      code: 'NATIVE_OPERATION_UNAVAILABLE_AFTER_RESTART',
    })
    await reopened.mutate(state => {
      delete state.runtimeSwitches
    })
    expect(reopened.snapshot().schemaVersion).toBe(6)
    await reopened.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects a switch record hidden under an older schema without rewriting the file', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-switch-invalid-'))
  const file = path.join(root, 'state.json')
  try {
    const store = await ChannelConversationStore.open(file)
    await store.mutate(state => {
      state.runtimeSwitches = { [record.id]: { ...record } }
    })
    await store.close()
    const contents = JSON.parse(await readFile(file, 'utf8'))
    contents.schemaVersion = 5
    const before = JSON.stringify(contents)
    await writeFile(file, before)
    await expect(ChannelConversationStore.open(file)).rejects.toThrow('INVALID_CONVERSATION_STORE')
    expect(await readFile(file, 'utf8')).toBe(before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
