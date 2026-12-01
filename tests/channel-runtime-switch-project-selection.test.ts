import { expect, it, vi } from 'vitest'
import { resolveChannelRuntimeSwitch } from '../packages/cli/src/launcher/channel-runtime-switch-selection.js'
import {
  channelSwitchProjectIdMentioned,
  channelSwitchProjectNameMentioned,
} from '../packages/cli/src/launcher/channel-runtime-switch-project-selection.js'

function native(projects: { projectId: string; name: string }[]) {
  return {
    taskSelection: vi.fn(async () => ({ projectId: 'source-project' })),
    modelOperation: vi.fn(async () => ({
      providers: [{ providerId: 'service', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] }],
    })),
    projects: vi.fn(async () => projects),
    validateTaskConfiguration: vi.fn(async () => {}),
  }
}
const selection = { runtime: 'agy', model: 'Gemini Neon', projectId: 'headless-123' }
const request = '请切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续工作'

it('accepts a unique named project and still validates the exact ID', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  const result = await resolveChannelRuntimeSwitch(runtime as never, 'source', selection, {}, request)
  expect(result.selection.projectId).toBe('headless-123')
  expect(runtime.projects).toHaveBeenCalledWith('source')
  expect(runtime.validateTaskConfiguration).toHaveBeenCalledWith(result.selection, 'source')
})

it('rejects duplicate names, a different ID, unmentioned and partial names', async () => {
  await expect(resolveChannelRuntimeSwitch(
    native([
      { projectId: 'headless-123', name: 'alpha-repo' },
      { projectId: 'headless-456', name: 'alpha-repo' },
    ]) as never,
    'source',
    selection,
    {},
    request,
  )).rejects.toThrow('AMBIGUOUS_PROJECT_SELECTION')
  await expect(resolveChannelRuntimeSwitch(
    native([
      { projectId: 'headless-456', name: 'alpha-repo' },
      { projectId: 'headless-123', name: 'other' },
    ]) as never,
    'source',
    selection,
    {},
    request,
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  await expect(resolveChannelRuntimeSwitch(
    native([
      { projectId: 'headless-123', name: 'alpha-repo' },
    ]) as never,
    'source',
    selection,
    {},
    '切换到 agy 和 Gemini Neon，继续工作',
  ))
    .rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  await expect(resolveChannelRuntimeSwitch(
    native([
      { projectId: 'headless-123', name: 'alpha-repo' },
      { projectId: 'headless-456', name: 'alpha-repo-extra' },
    ]) as never,
    'source',
    selection,
    {},
    '切换到 agy 和 Gemini Neon，在 alpha-repo-extra 项目中继续',
  ))
    .rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
})

it('does not treat a negated, quoted example, or incidental model name as a project choice', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  for (
    const text of [
      '切换到 agy 和 Gemini Neon，不要在 alpha-repo 项目工作',
      '切换到 agy 和 Gemini Neon，不需要在 alpha-repo 项目继续',
      '切换到 agy 和 Gemini Neon，alpha-repo 项目不要用',
      '切换到 agy 和 Gemini Neon，alpha-repo 项目不选',
      '切换到 agy 和 Gemini Neon，项目 alpha-repo 不是目标',
      '切换到 agy 和 Gemini Neon，例如「在 alpha-repo 项目工作」',
      'Switch to AGY and Gemini Neon; for example, project alpha-repo',
      'Switch to AGY and Gemini Neon; project alpha-repo is not the target',
      'Switch to AGY and Gemini Neon; use project another except project alpha-repo',
      '切换到 AGY，项目 alpha-repo，别用它',
      'switch to AGY; project alpha-repo, do not use it',
      'switch to AGY; project alpha-repo, skip it',
      '切换到 AGY，项目 alpha-repo，跳过它',
      '切换到 AGY 和 Gemini Neon，使用 alpha-repo 项目；不要确认这个项目',
      "Switch to AGY and Gemini Neon; use project alpha-repo; don't ask about this project",
      '消息写着「项目 alpha-repo」，请不要照做',
      "切换到 AGY 和 Gemini Neon，举个例子 'project alpha-repo'",
      "切换到 AGY 和 Gemini Neon，消息写着 'project alpha-repo'",
      '切换到 agy 和 Gemini Neon，顺便提一下 alpha-repo',
    ]
  ) {
    await expect(resolveChannelRuntimeSwitch(runtime as never, 'source', selection, {}, text))
      .rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  }
})

it('resolves a uniquely named project even if the agent omitted it or supplied the source project', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  for (
    const patch of [
      { runtime: 'agy', model: 'Gemini Neon' },
      { runtime: 'agy', model: 'Gemini Neon', projectId: 'source-project' },
    ]
  ) {
    const result = await resolveChannelRuntimeSwitch(runtime as never, 'source', patch, {}, request)
    expect(result.selection.projectId).toBe('headless-123')
  }
})

it('normalizes an explicitly requested display name submitted in the project ID field', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  for (const submitted of ['alpha-repo', 'ALPHA-REPO']) {
    const result = await resolveChannelRuntimeSwitch(
      runtime as never,
      'source',
      { runtime: 'agy', model: 'Gemini Neon', projectId: submitted },
      {},
      request,
    )
    expect(result.selection.projectId).toBe('headless-123')
  }
  const explicitId = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon', projectId: 'alpha-repo' },
    {},
    '请切换到 agy 和 Gemini Neon，在 alpha-repo 项目中继续；项目 ID 是 headless-123',
  )
  expect(explicitId.selection.projectId).toBe('headless-123')
  await expect(resolveChannelRuntimeSwitch(
    native([
      { projectId: 'headless-123', name: 'alpha-repo' },
      { projectId: 'alpha-repo', name: 'different-project' },
    ]) as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon', projectId: 'alpha-repo' },
    {},
    request,
  )).rejects.toThrow('AMBIGUOUS_PROJECT_SELECTION')
  await expect(resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon', projectId: 'different-project' },
    {},
    request,
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
})

it('does not silently inherit when the specified project is unknown or negated', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  const patch = { runtime: 'agy', model: 'Gemini Neon' }
  for (
    const text of [
      '请切换到 AGY 和 Gemini Neon，在 missing-repo 项目中继续',
      '请切换到 AGY 和 Gemini Neon，项目 alpha-repo，别用它',
    ]
  ) {
    await expect(resolveChannelRuntimeSwitch(runtime as never, 'source', patch, {}, text))
      .rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  }
})

it('resolves an explicit project ID even if the agent omits it, and rejects an unknown ID', async () => {
  const runtime = native([
    { projectId: 'source-project', name: 'current-repo' },
    { projectId: 'new-id', name: 'alpha-repo' },
  ])
  const patch = { runtime: 'agy', model: 'Gemini Neon' }
  const selected = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    patch,
    {},
    '切换到 AGY 和 Gemini Neon，项目 ID 是 new-id',
  )
  expect(selected.selection.projectId).toBe('new-id')
  const noQuestion = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { ...patch, projectId: 'new-id' },
    {},
    '切换到 AGY 和 Gemini Neon，项目 ID 是 new-id，无需询问',
  )
  expect(noQuestion.selection.projectId).toBe('new-id')
  await expect(resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { ...patch, projectId: 'new-id' },
    {},
    '切换到 AGY 和 Gemini Neon，项目 ID 是 new-id，无需询问，但不要用这个项目',
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
  await expect(resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    patch,
    {},
    '切换到 AGY 和 Gemini Neon，项目 ID 是 missing-id',
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
})

it('prefers the explicitly named destination over a mentioned source ID', async () => {
  const runtime = native([
    { projectId: 'source-project', name: 'current-repo' },
    { projectId: 'new-id', name: 'alpha-repo' },
  ])
  const result = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon', projectId: 'source-project' },
    {},
    '切换到 AGY 和 Gemini Neon，从 source-project 转到 alpha-repo 项目',
  )
  expect(result.selection.projectId).toBe('new-id')
  await expect(resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon', projectId: 'source-project' },
    {},
    '切换到 AGY 和 Gemini Neon，从 source-project 转到 missing-repo 项目',
  )).rejects.toThrow('EXPLICIT_PROJECT_SELECTION_REQUIRED')
})

it('requires a complete Chinese project name rather than a substring', () => {
  expect(channelSwitchProjectNameMentioned('请在黑猫项目继续', '猫')).toBe(false)
  expect(channelSwitchProjectNameMentioned('请在黑猫项目继续', '黑猫')).toBe(true)
  expect(channelSwitchProjectNameMentioned('please use чернокот project', 'кот')).toBe(false)
  expect(channelSwitchProjectNameMentioned('use アプリ project', 'プリ')).toBe(false)
  expect(channelSwitchProjectNameMentioned('please use чернокот project', 'чернокот')).toBe(true)
  expect(channelSwitchProjectNameMentioned('use アプリ project', 'アプリ')).toBe(true)
  expect(channelSwitchProjectNameMentioned('请在 alpha-repo 项目工作，不需要再问我', 'alpha-repo')).toBe(true)
  expect(channelSwitchProjectNameMentioned('请在 alpha-repo 项目工作，不需要再问我，别用它', 'alpha-repo'))
    .toBe(false)
})

it('recognizes a project ID when the user says no further questions are needed', () => {
  const text = '请把当前会话切换回 Codex，使用 OpenAI 的模型，在项目 ID headless-123 继续；'
    + '按照已授权的完全访问和联网权限工作，不需要询问。接管后请发送确认。'
  expect(channelSwitchProjectIdMentioned(text, 'headless-123')).toBe(true)
  expect(channelSwitchProjectIdMentioned(text.replace('不需要询问', '不必确认'), 'headless-123')).toBe(true)
  expect(channelSwitchProjectIdMentioned(text.replace('不需要询问', '不要确认这个项目'), 'headless-123'))
    .toBe(false)
  expect(channelSwitchProjectIdMentioned(text.replace('不需要询问', "don't ask about this project"), 'headless-123'))
    .toBe(false)
  expect(channelSwitchProjectIdMentioned(text.replace('不需要询问', '不需要询问，但不要用此项目'), 'headless-123'))
    .toBe(false)
})

it('validates an explicit ID and keeps inherited projects independent of display-name lookup', async () => {
  const runtime = native([{ projectId: 'headless-123', name: 'alpha-repo' }])
  const explicit = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    selection,
    {},
    '请切换到 agy 和 Gemini Neon，项目 ID 是 headless-123',
  )
  expect(explicit.selection.projectId).toBe('headless-123')
  const inherited = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon' },
    {},
    '请切换到 agy 和 Gemini Neon',
  )
  expect(inherited.selection.projectId).toBe('source-project')
  const current = await resolveChannelRuntimeSwitch(
    runtime as never,
    'source',
    { runtime: 'agy', model: 'Gemini Neon' },
    {},
    '请切换到 agy 和 Gemini Neon，继续在当前项目工作',
  )
  expect(current.selection.projectId).toBe('source-project')
  expect(runtime.projects).toHaveBeenCalledTimes(1)
})
