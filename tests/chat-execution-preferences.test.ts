import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureHomeConfig } from '../packages/cli/src/config/home-config.js'
import { ChatExecutionPreferences } from '../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionTurn } from '../packages/cli/src/chat-execution-settings.js'
const services: ChatExecutionPreferences[] = [], roots: string[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-execution-'))
  roots.push(root)
  const configPath = path.join(root, 'config.json'), file = path.join(root, 'chats.json')
  await ensureHomeConfig(configPath)
  const service = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  services.push(service)
  return { service, root, file, configPath }
}
describe('user-owned chat execution preferences', () => {
  it('persists an uncertain dispatched turn without representing it as a confirmed rejection', async () => {
    const { service, file, configPath } = await fixture()
    const prepared = await service.prepare('turn/start', { threadId: 'chat' })
    await service.uncertain(prepared.captureId!)
    expect(service.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    expect(reopened.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })
  })
  it('keeps uncertain effect on unrelated empty ack, but self-heals on observe, explicit resume/send, and settings edit', async () => {
    const { service, file, configPath } = await fixture()
    const first = await service.prepare('turn/start', { threadId: 'chat' })
    const second = await service.prepare('turn/start', { threadId: 'chat' })
    await service.uncertain(first.captureId!)
    // An unrelated concurrent ack prepared before uncertainty without native state must not falsely clear it.
    await service.complete(second.captureId!, true, { turn: { id: 'other-turn' } })
    expect(service.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    expect(reopened.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })

    // Explicit thread/resume after restart is never bricked by NATIVE_EFFECT_UNCERTAIN and reconciles it.
    const resumed = await reopened.prepare('thread/resume', { threadId: 'chat' })
    expect(await reopened.pinQueueDispatch(resumed.captureId!)).toBe(true)
    await reopened.complete(resumed.captureId!, true, {
      thread: { id: 'chat', cwd: '/tmp', sandbox: { type: 'dangerFullAccess' } },
    })
    expect(reopened.read('local', 'chat')?.code).toBeUndefined()
    expect(reopened.read('local', 'chat')).toMatchObject({ application: 'applied' })

    // Authoritative native observation reconciles NATIVE_EFFECT_UNCERTAIN too.
    const third = await reopened.prepare('turn/start', { threadId: 'chat' })
    await reopened.uncertain(third.captureId!)
    expect(reopened.read('local', 'chat')).toMatchObject({ application: 'unknown', code: 'NATIVE_EFFECT_UNCERTAIN' })
    await reopened.observe('chat', { cwd: '/tmp', sandbox: { type: 'dangerFullAccess' } })
    expect(reopened.read('local', 'chat')?.code).toBeUndefined()
    expect(reopened.read('local', 'chat')).toMatchObject({ application: 'applied' })

    // Explicit user settings edit supersedes NATIVE_EFFECT_UNCERTAIN instead of throwing.
    const fourth = await reopened.prepare('turn/start', { threadId: 'chat' })
    await reopened.uncertain(fourth.captureId!)
    await expect(reopened.set('local', 'chat', { execution: 'full-access' }, 0)).resolves.toMatchObject({
      revision: 1,
      application: 'saved',
      override: { execution: 'full-access' },
    })
    expect(reopened.read('local', 'chat')?.code).toBeUndefined()
  })
  it('allows plain thread/resume to load and observe state even when nativeObservationUnknown is set', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    await service.invalidateObservation('chat', { sandboxPolicy: { type: 'readOnly' } })
    await expect(service.prepare('turn/start', { threadId: 'chat' })).rejects.toThrow('EXECUTION_STATE_UNCONFIRMED')
    const resumed = await service.prepare('thread/resume', { threadId: 'chat' })
    expect(await service.pinQueueDispatch(resumed.captureId!)).toBe(true)
    await service.abandon(resumed.captureId!)
  })
  it('records an uncertain effect even if a newer settings revision was saved first', async () => {
    const { service } = await fixture()
    const prepared = await service.prepare('turn/start', { threadId: 'chat' })
    await service.set('local', 'chat', { execution: 'read-only' }, 0)
    await service.uncertain(prepared.captureId!)
    expect(service.read('local', 'chat')).toMatchObject({
      revision: 1,
      application: 'unknown',
      code: 'NATIVE_EFFECT_UNCERTAIN',
    })
  })
  it('persists a confirmed model selection and its uncertain replacement per thread', async () => {
    const { service, file, configPath } = await fixture()
    await service.recordModelSelection('chat', { providerId: 'provider', model: 'model' })
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    expect(reopened.read('local', 'chat')?.modelSelection)
      .toEqual({ status: 'confirmed', providerId: 'provider', model: 'model' })
    expect(reopened.read('local', 'other')).toBeUndefined()
    await reopened.observe('chat', { modelProvider: 'new-provider', model: 'new-model' })
    expect(reopened.read('local', 'chat')?.modelSelection)
      .toEqual({ status: 'confirmed', providerId: 'new-provider', model: 'new-model' })
    await reopened.observe('chat', { model: 'unconfirmed-model' })
    expect(reopened.read('local', 'chat')?.modelSelection).toEqual({ status: 'unknown' })
    await reopened.recordModelSelection('chat')
    const recovered = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(recovered)
    expect(recovered.read('local', 'chat')?.modelSelection).toEqual({ status: 'unknown' })
  })
  it('captures explicit first-turn effort instead of the profile default and keeps nested provider observations', async () => {
    const { service } = await fixture()
    await service.setDefaults({ effort: 'low' }, 0)
    const capture = await service.prepare('thread/start', {
      cwd: '/tmp',
      model: 'model',
      config: { model_reasoning_effort: 'high' },
    })
    expect(capture.params.config).toMatchObject({ model_reasoning_effort: 'high' })
    await service.complete(capture.captureId!, true, {
      thread: { id: 'chat', modelProvider: 'provider', model: 'model', reasoningEffort: 'high' },
    })
    expect(service.read('local', 'chat')).toMatchObject({
      capturedDefaults: { effort: 'high' },
      effective: { modelProvider: 'provider', model: 'model', reasoningEffort: 'high' },
    })
  })
  it('captures new-chat defaults without modifying older chats; never and scope remain independent', async () => {
    const { service } = await fixture()
    await service.setDefaults({ execution: 'workspace-write', approval: 'never', workMode: 'plan', effort: 'low' }, 0)
    const capture = await service.prepare('thread/start', { cwd: '/tmp', model: 'model' })
    expect(capture.params).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'never' })
    await service.complete(capture.captureId!, true, {
      thread: { id: 'chat' },
      model: 'model',
      cwd: '/tmp',
      sandbox: { type: 'workspaceWrite', networkAccess: false },
      approvalPolicy: 'never',
      reasoningEffort: 'low',
    })
    expect(service.read('local', 'chat')?.application).toBe('submitted')
    await service.setDefaults({ execution: 'full-access' }, 1)
    expect(service.read('local', 'chat')?.capturedDefaults.execution).toBe('workspace-write')
    const turn = await service.prepare('turn/start', { threadId: 'chat' }, { model: 'model', cwd: '/tmp' })
    expect(turn.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
    expect(turn.params).not.toHaveProperty('sandboxPolicy')
    await service.complete(turn.captureId!, true, { turn: { id: 'turn' } })
    await service.observe('chat', { collaborationMode: { mode: 'default' } })
    expect(service.read('local', 'chat')?.application).toBe('submitted')
    await service.observe('chat', {
      sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
      approvalPolicy: 'never',
      effort: 'low',
      collaborationMode: { mode: 'plan' },
    })
    expect(service.read('local', 'chat')?.application).toBe('applied')
    const later = await service.prepare('turn/start', {
      threadId: 'chat',
      collaborationMode: { mode: 'default', settings: { model: 'model', reasoning_effort: 'high' } },
    })
    expect(later.params).toMatchObject({
      collaborationMode: { mode: 'default', settings: { reasoning_effort: 'high' } },
    })
  })
  it('ignores old acknowledgements after a newer override, persists exact host/chat keys and supports reset', async () => {
    const { service, file, configPath } = await fixture()
    await service.set('local', 'chat', { execution: 'read-only' }, 0)
    const capture = await service.prepare('turn/start', { threadId: 'chat' })
    await service.set('local', 'chat', { execution: 'full-access' }, 1)
    await service.complete(capture.captureId!, true, { turn: { id: 'old' } })
    expect(service.read('local', 'chat')).toMatchObject({
      revision: 2,
      application: 'saved',
      override: { execution: 'full-access' },
    })
    expect(service.read('remote', 'chat')).toBeUndefined()
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    expect(reopened.read('local', 'chat')?.override?.execution).toBe('full-access')
    await reopened.set('local', 'chat', null, 2)
    expect(reopened.read('local', 'chat')?.override).toBeUndefined()
    await expect(reopened.set('local', 'chat', {}, 0)).rejects.toThrow('REVISION_CONFLICT')
    expect(await readFile(file, 'utf8')).not.toContain('auth')
  })
  it('keeps actual native selections above creation defaults but applies explicit chat overrides on the next turn', async () => {
    const { service } = await fixture()
    await service.setDefaults({ approval: 'never', execution: 'full-access' }, 0)
    const start = await service.prepare('thread/start', { approvalPolicy: 'on-request', sandbox: 'workspace-write' })
    expect(start.params).toMatchObject({ approvalPolicy: 'on-request', sandbox: 'workspace-write' })
    await service.complete(start.captureId!, true, {
      thread: { id: 'new' },
      sandbox: { type: 'workspaceWrite', networkAccess: true },
      approvalPolicy: 'on-request',
    })
    const next = await service.prepare('turn/start', {
      threadId: 'new',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      approvalPolicy: 'untrusted',
    })
    expect(next.params).toMatchObject({ approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' } })
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const turn = await service.prepare('turn/start', {
      threadId: 'chat',
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly' },
    })
    expect(turn.params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
  })
  it('uses a later explicit native restriction over an already applied override and persists it after success', async () => {
    const { service, file, configPath } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    expect(service.read('local', 'chat')?.application).toBe('applied')
    await service.observe('chat', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    const next = await service.prepare('turn/start', {
      threadId: 'chat',
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'on-request',
    })
    expect(next.params).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    await service.complete(next.captureId!, true, { turn: { id: 'next' } })
    expect(service.read('local', 'chat')?.override).toMatchObject({ execution: 'read-only', approval: 'on-request' })
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    expect(reopened.read('local', 'chat')?.override).toMatchObject({ execution: 'read-only', approval: 'on-request' })
  })
  it('lets native inherit a newer independently observed policy when the turn omits it', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    await service.observe('chat', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    const next = await service.prepare('turn/start', { threadId: 'chat' })
    expect(next.params).not.toHaveProperty('sandboxPolicy')
    expect(next.params).not.toHaveProperty('approvalPolicy')
    await service.complete(next.captureId!, true, { turn: { id: 'next' } })
    expect(service.read('local', 'chat')?.override).toMatchObject({ execution: 'read-only', approval: 'on-request' })
  })
  it('does not overwrite an observed native permission profile with an older applied sandbox', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    await service.observe('chat', { activePermissionProfile: { id: 'synthetic-profile' } })
    const next = await service.prepare('turn/start', { threadId: 'chat' })
    expect(next.params).not.toHaveProperty('sandboxPolicy')
    await service.complete(next.captureId!, true, { turn: { id: 'next' } })
    expect(service.read('local', 'chat')?.override).not.toHaveProperty('execution')
  })
  it('does not let a delayed older native observation replace a later observation', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access' }, 0)
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>(resolve => release = resolve)
    const started = new Promise<void>(resolve => entered = resolve)
    service.bindConfiguration(async (_method, params) => params, async (_thread, value) => {
      if ((value as { marker?: string }).marker === 'older') {
        entered()
        await blocked
      }
    })
    const older = service.observe('chat', { marker: 'older', sandboxPolicy: { type: 'dangerFullAccess' } })
    try {
      await started
      await service.observe('chat', { marker: 'newer', sandboxPolicy: { type: 'readOnly' } })
    } finally {
      release()
      await older
    }
    expect(service.read('local', 'chat')?.effective?.sandbox).toMatchObject({ type: 'readOnly' })
  })
  it('does not discard an unconsumed creation choice because of an observed native default', async () => {
    const { service, file, configPath } = await fixture()
    await service.close()
    await writeFile(
      file,
      JSON.stringify({
        schema: 'cordisx.chat-execution-preferences/v1',
        records: {
          [JSON.stringify(['local', 'chat'])]: {
            hostId: 'local',
            threadId: 'chat',
            capturedDefaults: {},
            defaultsRevision: 0,
            revision: 1,
            application: 'applied',
            verifiedAppliedRevision: 1,
            override: { approval: 'on-request' },
            pendingCreation: { workMode: 'plan' },
            effective: { approvalPolicy: 'on-request', workMode: 'plan', model: 'model', cwd: '/synthetic' },
          },
        },
      }),
    )
    const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
    services.push(reopened)
    await reopened.observe('chat', { collaborationMode: { mode: 'default' } })
    const turn = await reopened.prepare('turn/start', { threadId: 'chat' }, { model: 'model', cwd: '/synthetic' })
    expect(turn.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
  })
  it('retains a native policy observation even if the separate configuration observer fails', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    service.bindConfiguration(async (_method, params) => params, async () => {
      throw new Error('synthetic configuration failure')
    })
    await expect(service.observe('chat', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' }))
      .rejects.toThrow('synthetic configuration failure')
    expect(service.read('local', 'chat')?.effective?.sandbox).toMatchObject({ type: 'readOnly' })
    const next = await service.prepare('turn/start', { threadId: 'chat' })
    expect(next.params).not.toHaveProperty('sandboxPolicy')
    expect(next.params).not.toHaveProperty('approvalPolicy')
  })
  it('keeps an unapplied Host selection ahead of stale native values', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const prepared = await service.prepare('turn/start', {
      threadId: 'chat',
      sandboxPolicy: { type: 'readOnly' },
      approvalPolicy: 'on-request',
    })
    expect(prepared.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    expect(service.read('local', 'chat')?.application).toBe('saved')
  })
  it('does not persist a native selection on failure or replace a newer Host selection', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    const failure = await service.prepare('turn/start', { threadId: 'chat', sandboxPolicy: { type: 'readOnly' } })
    await service.complete(failure.captureId!, false, {})
    expect(service.read('local', 'chat')?.override).toMatchObject({ execution: 'full-access' })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    const pending = await service.prepare('turn/start', { threadId: 'chat', sandboxPolicy: { type: 'readOnly' } })
    await service.set('local', 'chat', { execution: 'workspace-write' }, 1)
    await service.complete(pending.captureId!, true, { turn: { id: 'late' } })
    expect(service.read('local', 'chat')).toMatchObject({ revision: 2, override: { execution: 'workspace-write' } })
  })
  it('does not replace a newer observed native setting with a late send acknowledgement', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'full-access', approval: 'never' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    const pending = await service.prepare('turn/start', { threadId: 'chat', sandboxPolicy: { type: 'readOnly' } })
    await service.observe('chat', { sandboxPolicy: { type: 'workspaceWrite', networkAccess: false } })
    await service.complete(pending.captureId!, true, { turn: { id: 'late' } })
    expect(service.read('local', 'chat')?.effective?.sandbox).toMatchObject({ type: 'workspaceWrite' })
    expect(service.read('local', 'chat')?.override).toMatchObject({ execution: 'full-access' })
    expect(service.read('local', 'chat')?.application).toBe('applied')
    const next = await service.prepare('turn/start', {
      threadId: 'chat',
      sandboxPolicy: { type: 'workspaceWrite', networkAccess: false, writableRoots: ['/synthetic'] },
    })
    expect(next.params.sandboxPolicy).toMatchObject({ type: 'workspaceWrite' })
  })
  it('persists the submitted native setting when its matching observation arrives before the receipt', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'read-only', approval: 'on-request' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    const pending = await service.prepare('turn/start', {
      threadId: 'chat',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
    })
    await service.observe('chat', { sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })
    await service.complete(pending.captureId!, true, { turn: { id: 'next' } })
    expect(service.read('local', 'chat')?.override).toMatchObject({ execution: 'full-access', approval: 'never' })
  })
  it('uses explicit native full access after an applied restriction and leaves omitted fields inherited', async () => {
    const { service } = await fixture()
    await service.set('local', 'chat', { execution: 'read-only', approval: 'on-request' }, 0)
    const previous = await service.prepare('turn/start', { threadId: 'chat' })
    await service.complete(previous.captureId!, true, { turn: { id: 'previous' } })
    await service.observe('chat', { sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'on-request' })
    const next = await service.prepare('turn/start', {
      threadId: 'chat',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    expect(next.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
    expect(next.params).not.toHaveProperty('approvalPolicy')
    await service.complete(next.captureId!, true, { turn: { id: 'next' } })
    expect(service.read('local', 'chat')?.override).toMatchObject({
      execution: 'full-access',
      approval: 'on-request',
      networkAccess: true,
    })
  })
  it('does not carry a restricted network default into an explicitly full-access first turn', async () => {
    const { service } = await fixture()
    await service.setDefaults({ execution: 'workspace-write', networkAccess: false }, 0)
    const start = await service.prepare('thread/start', { cwd: '/tmp', sandbox: 'danger-full-access' })
    await service.complete(start.captureId!, true, {
      thread: { id: 'new-full-access' },
      cwd: '/tmp',
      sandbox: { type: 'dangerFullAccess' },
    })
    const record = service.read('local', 'new-full-access')
    expect(record?.capturedDefaults).toMatchObject({ execution: 'full-access', networkAccess: true })
    expect(record?.pendingCreation).not.toHaveProperty('networkAccess')
    const turn = await service.prepare('turn/start', {
      threadId: 'new-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    expect(turn.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
    expect((await service.defaults()).settings).toEqual({ execution: 'workspace-write', networkAccess: false })
  })
  it('does not invent a model or writable root; work mode preserves the captured developer instruction', () => {
    expect(() => nativeExecutionTurn({ workMode: 'plan' }, {}, {})).toThrow('WORK_MODE_MODEL_UNAVAILABLE')
    expect(() => nativeExecutionTurn({ execution: 'workspace-write' }, {}, {})).toThrow('EXECUTION_CONTEXT_UNAVAILABLE')
    expect(() => nativeExecutionTurn({ execution: 'full-access', networkAccess: false }, {}, {})).toThrow(
      'EXECUTION_NETWORK_SCOPE_UNAVAILABLE',
    )
    expect(() => nativeExecutionTurn({ networkAccess: false }, { sandbox: { type: 'dangerFullAccess' } }, {}))
      .toThrow('EXECUTION_NETWORK_SCOPE_UNAVAILABLE')
    expect(
      nativeExecutionTurn({ workMode: 'plan', effort: 'low' }, {}, {
        collaborationMode: { mode: 'default', settings: { model: 'model', developer_instructions: 'preserved' } },
      }),
    ).toMatchObject({
      collaborationMode: { mode: 'plan', settings: { developer_instructions: 'preserved', reasoning_effort: 'low' } },
    })
  })
})

it('restores accepted effort on cold resume without overriding explicit effort or a foreign model', async () => {
  const { service, file, configPath } = await fixture()
  await service.recordModelSelection('chat', { providerId: 'aiden', model: 'model' })
  await service.observe('chat', { modelProvider: 'aiden', model: 'model', reasoningEffort: 'high' })
  const reopened = await ChatExecutionPreferences.open({ file, configPath, appId: 'codex', profileId: 'default' })
  services.push(reopened)
  expect((await reopened.prepare('thread/resume', { threadId: 'chat', reasoningEffort: null })).params.reasoningEffort)
    .toBe('high')
  expect((await reopened.prepare('thread/resume', { threadId: 'chat', reasoningEffort: 'low' })).params.reasoningEffort)
    .toBe('low')
  expect((await reopened.prepare('thread/resume', { threadId: 'chat', model: 'other' })).params.reasoningEffort)
    .toBeUndefined()
})
