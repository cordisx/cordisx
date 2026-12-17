import { describe, expect, it, vi } from 'vitest'
import { prepareManagedResume } from '../packages/cli/assets/launcher/native-managed-resume.mjs'

function fixture(thread: Record<string, unknown> = {}) {
  const nativeCall = vi.fn(async () => ({
    thread: { id: 'history', modelProvider: 'provider', model: 'model', status: { type: 'notLoaded' }, ...thread },
  }))
  const controlCall = vi.fn(async () => ({
    kind: 'resume',
    resumeToken: 'valid-current-resume-token',
    configOverrides: { 'model_providers.provider': { base_url: 'http://127.0.0.1:1234/replay' } },
  }))
  return { nativeCall, controlCall }
}
const request = {
  id: 'resume',
  method: 'thread/resume',
  params: {
    threadId: 'history',
    config: { keep: true, 'model_providers.provider': { base_url: 'https://old.example/v1' } },
    approvalPolicy: 'on-request',
  },
}

describe('current managed resume route', () => {
  it('retains unrelated params and replaces only the prepared provider routing table', async () => {
    const f = fixture()
    const original = JSON.stringify(request)
    const result = await prepareManagedResume(request, f)
    expect(result).toMatchObject({
      threadId: 'history',
      resumeToken: 'valid-current-resume-token',
      message: {
        id: 'resume',
        params: {
          approvalPolicy: 'on-request',
          config: { keep: true, 'model_providers.provider': { base_url: 'http://127.0.0.1:1234/replay' } },
        },
      },
    })
    expect(f.controlCall).toHaveBeenCalledWith('managed-resume', {
      threadId: 'history',
      providerId: 'provider',
      model: 'model',
    })
    expect(JSON.stringify(request)).toBe(original)
  })
  it.each([
    { id: 'different' },
    { modelProvider: 'openai' },
    { status: { type: 'active' } },
    { status: { type: 'unknown' } },
  ])('does not prepare an unproven/ineligible thread: %s', async thread => {
    const f = fixture(thread)
    expect(await prepareManagedResume(request, f)).toBeUndefined()
    expect(f.controlCall).not.toHaveBeenCalled()
  })
  it('still requires a persisted model for configured-provider reconciliation', async () => {
    const f = fixture({ model: '' })
    expect(await prepareManagedResume(request, { ...f, allowConfigured: true })).toBeUndefined()
    expect(f.controlCall).not.toHaveBeenCalled()
  })
  it('prepares a managed resume when params.path matches the persisted thread.path', async () => {
    const persistedPath = '/Users/example/.codex/sessions/2026/12/17/rollout-history.jsonl'
    const f = fixture({ path: persistedPath })
    const result = await prepareManagedResume(
      { ...request, params: { ...request.params, path: persistedPath } },
      f,
    )
    expect(result).toMatchObject({
      threadId: 'history',
      resumeToken: 'valid-current-resume-token',
      message: {
        params: {
          path: persistedPath,
          config: { keep: true, 'model_providers.provider': { base_url: 'http://127.0.0.1:1234/replay' } },
        },
      },
    })
    expect(f.controlCall).toHaveBeenCalledWith('managed-resume', {
      threadId: 'history',
      providerId: 'provider',
      model: 'model',
    })
  })
  it('prepares a managed resume and applies fallback model when persisted model is missing or retired', async () => {
    for (const persistedModel of [null, '', 'gpt-6.3-astra']) {
      const f = fixture({ model: persistedModel })
      f.controlCall.mockResolvedValue({
        kind: 'resume',
        resumeToken: 'valid-current-resume-token',
        model: 'Doubao-Seed-2.1-Pro',
        configOverrides: {
          model_provider: 'provider',
          model: 'Doubao-Seed-2.1-Pro',
          'model_providers.provider': { base_url: 'http://127.0.0.1:1234/replay' },
        },
      })
      const result = await prepareManagedResume(
        { ...request, params: { ...request.params, model: null, modelProvider: null } },
        f,
      )
      expect(f.controlCall).toHaveBeenCalledWith(
        'managed-resume',
        persistedModel === 'gpt-6.3-astra'
          ? { threadId: 'history', providerId: 'provider', model: 'gpt-6.3-astra' }
          : { threadId: 'history', providerId: 'provider' },
      )
      expect(result?.message.params.model).toBe('Doubao-Seed-2.1-Pro')
      expect(result?.message.params.config).toMatchObject({
        model: 'Doubao-Seed-2.1-Pro',
        'model_providers.provider': { base_url: 'http://127.0.0.1:1234/replay' },
      })
    }
  })
  it.each([
    { modelProvider: 'another' },
    { config: { model_provider: 'another' } },
  ])('does not undo an explicit provider change: %s', async params => {
    const f = fixture()
    expect(await prepareManagedResume({ ...request, params: { ...request.params, ...params } }, f)).toBeUndefined()
    expect(f.controlCall).not.toHaveBeenCalled()
  })
  it('refreshes a failed thread that can accept direct input', async () => {
    const f = fixture({ status: { type: 'systemError' } })
    expect(await prepareManagedResume(request, f)).toBeDefined()
  })
  it('keeps an explicit requested model on the same provider', async () => {
    const f = fixture()
    await prepareManagedResume({ ...request, params: { ...request.params, model: 'new-model' } }, f)
    expect(f.controlCall).toHaveBeenCalledWith('managed-resume', {
      threadId: 'history',
      providerId: 'provider',
      model: 'new-model',
    })
  })
  it('accepts native nullable resume defaults without inventing a provider change', async () => {
    const f = fixture()
    const result = await prepareManagedResume({
      ...request,
      params: { ...request.params, modelProvider: null, model: null, config: null },
    }, f)
    expect(result?.message.params.modelProvider).toBeNull()
    expect(result?.message.params.model).toBeNull()
    expect(f.controlCall).toHaveBeenCalledWith('managed-resume', {
      threadId: 'history',
      providerId: 'provider',
      model: 'model',
    })
  })
  it('leaves explicit alternate path to the native resume path when it differs from thread.path', async () => {
    const f = fixture({ path: '/persisted/rollout.jsonl' })
    expect(
      await prepareManagedResume({ ...request, params: { ...request.params, path: '/different/rollout.jsonl' } }, f),
    ).toBeUndefined()
    expect(f.controlCall).not.toHaveBeenCalled()
  })
  it('leaves explicit alternate history to the native resume path without reading thread', async () => {
    const f = fixture()
    expect(await prepareManagedResume({ ...request, params: { ...request.params, history: [] } }, f)).toBeUndefined()
    expect(f.nativeCall).not.toHaveBeenCalled()
    expect(f.controlCall).not.toHaveBeenCalled()
  })
  it.each([{ kind: 'reject' }, { kind: 'resume', resumeToken: 'bad', configOverrides: {} }])(
    'does not apply rejected preparations: %s',
    async prepared => {
      const f = fixture()
      f.controlCall.mockResolvedValue(prepared as any)
      expect(await prepareManagedResume(request, f)).toBeUndefined()
    },
  )
})
