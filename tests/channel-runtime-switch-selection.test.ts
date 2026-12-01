import { expect, it, vi } from 'vitest'
import {
  channelRuntimeSwitchExplicitIntent,
  resolveChannelRuntimeSwitch,
} from '../packages/cli/src/launcher/channel-runtime-switch-selection.js'

function native(providers = [{ providerId: 'service', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] }]) {
  return {
    taskSelection: vi.fn(async () => ({ projectId: 'project' })),
    modelOperation: vi.fn(async () => ({ providers })),
    validateTaskConfiguration: vi.fn(async () => {}),
  }
}

it('resolves a model label uniquely and validates the inherited project', async () => {
  const runtime = native()
  const result = await resolveChannelRuntimeSwitch(runtime as never, 'source', { runtime: 'agy', model: 'Gemini Neon' })
  expect(result.selection).toEqual({
    runtime: 'agy',
    providerId: 'service',
    model: 'gemini-neon',
    projectId: 'project',
  })
  expect(runtime.modelOperation).toHaveBeenCalledWith('list', { runtime: 'agy' })
  expect(runtime.validateTaskConfiguration).toHaveBeenCalledWith(result.selection, 'source')
})

it.each([
  ['permission-required', 'EXTERNAL_RUNTIME_CONSENT_REQUIRED'],
  ['unavailable', 'AGY_NATIVE_UNAVAILABLE'],
])('reports native AGY discovery status %s without inventing a model', async (agyNativeStatus, code) => {
  const runtime = {
    taskSelection: vi.fn(async () => ({ projectId: 'project' })),
    modelOperation: vi.fn(async () => ({ providers: [], agyNativeStatus })),
    validateTaskConfiguration: vi.fn(async () => {}),
  }
  await expect(resolveChannelRuntimeSwitch(runtime as never, 'source', {
    runtime: 'agy',
    providerId: 'native:agy',
    model: 'model',
  })).rejects.toThrow(code)
})

it('does not guess between providers or omit an unavailable project', async () => {
  const model = { id: 'gemini-neon', label: 'Gemini Neon' }
  await expect(resolveChannelRuntimeSwitch(
    native([
      { providerId: 'one', models: [model] },
      { providerId: 'two', models: [model] },
    ]) as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon' },
  )).rejects.toThrow('AMBIGUOUS_MODEL_PROVIDER')
  const missing = native()
  missing.taskSelection.mockResolvedValueOnce({})
  await expect(resolveChannelRuntimeSwitch(missing as never, 'source', {
    runtime: 'agy',
    model: 'Gemini Neon',
  })).rejects.toThrow('EXTERNAL_PROJECT_REQUIRED')
})

it('uses a unique configured default when no model was named and rejects ambiguous defaults', async () => {
  const one = native([{
    providerId: 'service',
    defaultModelId: 'gemini-neon',
    models: [
      { id: 'gemini-neon', label: 'Gemini Neon' },
      { id: 'other', label: 'Other' },
    ],
  }] as never)
  expect((await resolveChannelRuntimeSwitch(one as never, 'source', { runtime: 'agy' })).selection.model)
    .toBe('gemini-neon')
  const many = native([
    { providerId: 'one', models: [{ id: 'model-a', label: 'A' }] },
    { providerId: 'two', models: [{ id: 'model-b', label: 'B' }] },
  ])
  await expect(resolveChannelRuntimeSwitch(many as never, 'source', { runtime: 'agy' }))
    .rejects.toThrow('AMBIGUOUS_MODEL_PROVIDER')
  expect(channelRuntimeSwitchExplicitIntent('请切换到 agy', 'agy')).toBe(true)
})

it('does not treat a question, negation or quoted text as switch authorization', () => {
  const check = (request: string) => channelRuntimeSwitchExplicitIntent(request, 'agy', 'gemini-neon', 'Gemini Neon')
  expect(check('我要切换到 agy 和 Gemini Neon 来干活')).toBe(true)
  expect(check('请用 agy 和 Gemini Neon 继续工作')).toBe(true)
  expect(check('请切换到「agy」和 Gemini Neon，不要丢失进度')).toBe(true)
  expect(check('不要切换到 agy 和 Gemini Neon')).toBe(false)
  expect(check('是否可以切换到 agy 和 Gemini Neon？')).toBe(false)
  expect(check('他说「切换到 agy 和 Gemini Neon」')).toBe(false)
  expect(check('我要切换到 agy 和另一个模型')).toBe(false)
})

it('does not let an Agent add an unrequested project or choose between providers', async () => {
  const model = { id: 'gemini-neon', label: 'Gemini Neon' }
  const many = native([{ providerId: 'one', models: [model] }, { providerId: 'two', models: [model] }])
  await expect(resolveChannelRuntimeSwitch(
    many as never,
    'source',
    {
      runtime: 'agy',
      providerId: 'one',
      model: 'Gemini Neon',
    },
    {},
    '我要切换到 agy 和 Gemini Neon',
  )).rejects.toThrow('AMBIGUOUS_MODEL_PROVIDER')
  await expect(resolveChannelRuntimeSwitch(
    native() as never,
    'source',
    {
      runtime: 'agy',
      model: 'Gemini Neon',
      projectId: 'other-project',
    },
    {},
    '我要切换到 agy 和 Gemini Neon',
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
})

it('recognizes a named model even if the Agent omitted it from the tool arguments', async () => {
  const result = await resolveChannelRuntimeSwitch(
    native() as never,
    'source',
    { runtime: 'agy' },
    {},
    '我要切换到 agy 和 Gemini Neon',
  )
  expect(result.selection.model).toBe('gemini-neon')
  await expect(
    resolveChannelRuntimeSwitch(
      native() as never,
      'source',
      { runtime: 'agy' },
      {},
      '我要切换到 agy 和 Gemini Unknown',
    ),
  ).rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
})

it('accepts a unique natural model name while rejecting ambiguous variants', async () => {
  const request = '我要切换到 agy 和 Gemini Neon 来干活'
  const unique = native([{ providerId: 'service', models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }])
  const result = await resolveChannelRuntimeSwitch(
    unique as never,
    'source',
    {
      runtime: 'agy',
      model: 'gemini-4-neon',
    },
    {},
    request,
  )
  expect(result.selection.model).toBe('gemini-4-neon')
  const variants = native([{
    providerId: 'service',
    models: [
      { id: 'neon-low', label: 'Gemini 4 Neon Low' },
      { id: 'neon-high', label: 'Gemini 4 Neon High' },
    ],
  }])
  await expect(
    resolveChannelRuntimeSwitch(variants as never, 'source', { runtime: 'agy', model: 'neon-high' }, {}, request),
  )
    .rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
})

it('does not interpret an explicitly different model version as a shorthand match', async () => {
  const gemini = native([{ providerId: 'service', models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }])
  await expect(resolveChannelRuntimeSwitch(
    gemini as never,
    'source',
    { runtime: 'agy', model: 'gemini-4-neon' },
    {},
    '我要切换到 agy 和 Gemini 5 Neon',
  )).rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
  await expect(resolveChannelRuntimeSwitch(
    gemini as never,
    'source',
    { runtime: 'agy' },
    {},
    '我要切换到 agy 和 Gemini 5 Neon',
  )).rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
  await expect(resolveChannelRuntimeSwitch(
    gemini as never,
    'source',
    { runtime: 'agy', model: 'gemini-4-neon' },
    {},
    '我要切换到 agy 和 Gemini Neon 5',
  )).rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
  const gpt = native([{ providerId: 'service', models: [{ id: 'gpt-6.1', label: 'GPT-6.1' }] }])
  await expect(resolveChannelRuntimeSwitch(
    gpt as never,
    'source',
    { runtime: 'codex', model: 'gpt-6.1' },
    {},
    '请切换到 codex 和 GPT-6.10',
  )).rejects.toThrow('EXPLICIT_MODEL_SELECTION_REQUIRED')
  expect(
    (await resolveChannelRuntimeSwitch(
      gemini as never,
      'source',
      { runtime: 'agy', model: 'gemini-4-neon' },
      {},
      '5 分钟后切换到 agy 和 Gemini Neon',
    )).selection.model,
  ).toBe('gemini-4-neon')
  expect(
    (await resolveChannelRuntimeSwitch(
      gemini as never,
      'source',
      { runtime: 'agy', model: 'gemini-4-neon' },
      {},
      '切换到 agy 和 Gemini Neon 5 分钟后继续',
    )).selection.model,
  ).toBe('gemini-4-neon')
})
