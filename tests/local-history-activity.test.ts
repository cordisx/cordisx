import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { projectTurns } from '../packages/cli/src/providers/local-turn-projection.js'
import { LocalHistoryActivity } from '../packages/cli/src/providers/local-history-activity.js'
import type { CordisXTurnProjection } from '../packages/cli/src/platform-contracts.js'

it('binds observed items to one provider, session and turn across reopen and explicit deletion', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-activity-'))
  const history: readonly CordisXTurnProjection[] = [{
    id: 'turn',
    state: 'completed',
    items: [{ id: 'user', kind: 'user-message' }, { id: 'assistant', kind: 'assistant-message' }],
  }]
  const open = (p = 'one') => new LocalHistoryActivity(dir, p)
  const owner = open(), other = open('two')
  let recovered: LocalHistoryActivity | undefined
  try {
    const tool = {
      id: 'call',
      type: 'commandExecution',
      status: 'failed',
      exitCode: 7,
      command: 'private value',
      aggregatedOutput: 'private output',
    }
    owner.observe('item/completed', 'unseen', 'turn', tool)
    owner.watch('session')
    owner.observe('item/started', 'session', 'turn', { id: 'user', type: 'userMessage' })
    owner.observe('item/started', 'session', 'turn', { ...tool, status: 'inProgress', exitCode: null })
    owner.observe('item/completed', 'session', 'turn', tool)
    owner.observe('item/started', 'session', 'turn', { ...tool, status: 'inProgress', exitCode: null })
    owner.observe('item/started', 'session', 'turn', { id: 'assistant', type: 'agentMessage' })
    owner.close()
    recovered = open()
    const [turn] = recovered.merge('session', history)
    expect(turn.items.map(i => i.id)).toEqual(['user', 'call', 'assistant'])
    expect(turn.items[1]?.activity).toMatchObject({ state: 'failed', exitCode: 7 })
    expect(JSON.stringify(turn.items)).not.toContain('private')
    expect(other.merge('session', history)).toEqual(history)
    expect(recovered.merge('unseen', history)).toEqual(history)
    recovered.forget('session')
    expect(recovered.merge('session', history)).toEqual(history)
  } finally {
    recovered?.close()
    other.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves replayed native compaction markers without inventing a second event or assigning an unrelated status', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cx-compact-'))
  const history = new LocalHistoryActivity(dir, 'fixture')
  const turns = (...ids: string[]) =>
    projectTurns([{
      id: 'turn',
      status: 'completed',
      items: ids.map(id => ({ id, type: 'contextCompaction' })),
    }])
  const activity = (...ids: string[]) =>
    history.merge('session', turns(...ids))[0]?.items.map(item => [item.id, item.activity?.state])
  try {
    history.watch('session')
    history.observe('item/completed', 'session', 'turn', { id: 'original', type: 'contextCompaction' })
    expect(activity()).toEqual([['original', 'completed']])
    expect(activity('original')).toEqual([['original', 'completed']])
    expect(activity('item-3', 'item-9')).toEqual([['item-3', 'unknown'], ['item-9', 'unknown']])
    expect(activity('original', 'item-9')).toEqual([['original', 'completed'], ['item-9', 'unknown']])
  } finally {
    history.close()
    await rm(dir, { recursive: true, force: true })
  }
})
