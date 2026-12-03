import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { expect, it, vi } from 'vitest'
import { activeChannelGoalTurn, channelNativeGoalTurn } from '../packages/cli/src/launcher/channel-native-goal-turn.js'

it('requires an unbroken native goal chain from the exact prior turn under the same Codex home', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-goal-steer-'))
  const thread = '01234567-89ab-7cde-8fab-0123456789ab'
  const file = path.join(root, 'sessions', `rollout-${thread}.jsonl`)
  const started = (turn: string, trigger: string | null) =>
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turn, turn_attribution: { turn_id: turn, turn_trigger: trigger } },
    })
  try {
    await mkdir(path.dirname(file))
    await writeFile(
      file,
      [started('original', null), started('goal-1', 'goal'), started('goal-2', 'goal')].join('\n') + '\n',
    )
    expect(await channelNativeGoalTurn(root, thread, 'goal-2', 'original', file)).toBe(true)
    expect(await channelNativeGoalTurn(root, thread, 'goal-2', 'other', file)).toBe(false)
    expect(await channelNativeGoalTurn(root, thread, 'goal-1', 'original', file)).toBe(false)
    expect(await channelNativeGoalTurn(root, thread, 'goal-2', 'goal-2', file)).toBe(false)
    expect(await channelNativeGoalTurn(root, thread, 'goal-2', 'original', path.join(root, 'other'))).toBe(false)
    await writeFile(
      file,
      [started('original', null), started('different-user-turn', null), started('goal-2', 'goal')].join('\n') + '\n',
    )
    expect(await channelNativeGoalTurn(root, thread, 'goal-2', 'original', file)).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rechecks the live thread and exact goal turn before allowing insertion', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-goal-readback-'))
  const thread = '01234567-89ab-7cde-8fab-0123456789ab'
  const file = path.join(root, 'sessions', `rollout-${thread}.jsonl`)
  const started = (id: string, trigger: string | null) =>
    JSON.stringify({
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: id, turn_attribution: { turn_id: id, turn_trigger: trigger } },
    })
  try {
    await mkdir(path.dirname(file))
    await writeFile(file, [started('old', null), started('goal', 'goal')].join('\n') + '\n')
    let active = true
    const nativeRequest = vi.fn(async (method: string) =>
      method === 'thread/read'
        ? { thread: { id: thread, path: file, status: { type: active ? 'active' : 'idle' } } }
        : { data: [{ id: 'goal', status: active ? 'inProgress' : 'completed' }] }
    )
    const input = { codexHome: root, nativeRequest } as never
    expect(await activeChannelGoalTurn(input, thread, 'old')).toBe('goal')
    const withoutPagination = {
      codexHome: root,
      nativeRequest: async (method: string) => {
        if (method === 'thread/turns/list') throw new Error('unsupported')
        return { thread: { id: thread, path: file, status: { type: 'active' } } }
      },
    } as never
    expect(await activeChannelGoalTurn(withoutPagination, thread, 'old', () => 'goal')).toBe('goal')
    let reads = 0
    expect(await activeChannelGoalTurn(withoutPagination, thread, 'old', () => ++reads === 1 ? 'goal' : undefined))
      .toBeUndefined()
    active = false
    expect(await activeChannelGoalTurn(input, thread, 'old')).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
