import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { codexThreadMetadata, codexTurn } from './agent-bridge-codex-history.js'
import { isChannelExternalSession } from './channel-external-records.js'
import type { ChannelNativeSessionsInput } from './channel-native-sessions-input.js'
import type { ChannelEventRef } from '@cordisx/channel-runtime'
import type { ChannelNativeSteer } from './channel-native-steer.js'

export type GoalSource = {
  session: string
  turn: string
  source: ChannelEventRef
  beforeEffect: () => Promise<boolean>
}

const MAX_TAIL = 16 * 1024 * 1024
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** A native turn is eligible only with positive, bounded evidence of its goal trigger. */
export async function channelNativeGoalTurn(
  codexHome: string,
  threadId: string,
  turnId: string,
  previousTurn: string,
  file: unknown,
) {
  if (!/^[0-9a-f-]{36}$/iu.test(threadId) || turnId === previousTurn || typeof file !== 'string') return false
  try {
    const root = await realpath(path.join(codexHome, 'sessions'))
    const resolved = await realpath(file)
    const relative = path.relative(root, resolved)
    if (
      relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(resolved).endsWith(`-${threadId}.jsonl`)
    ) {
      return false
    }
    const handle = await open(resolved, 'r')
    try {
      const metadata = await handle.stat()
      if (!metadata.isFile()) return false
      const length = Math.min(metadata.size, MAX_TAIL)
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, metadata.size - length)
      let contents = buffer.subarray(0, bytesRead).toString('utf8')
      if (metadata.size > length) contents = contents.slice(contents.indexOf('\n') + 1)
      const lines = contents.split('\n')
      let seenActive = false
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]!.includes('task_started')) continue
        let row: Record<string, unknown>
        try {
          row = object(JSON.parse(lines[i]!))
        } catch {
          continue
        }
        const payload = object(row.payload)
        if (row.type !== 'event_msg' || payload.type !== 'task_started') continue
        const attribution = object(payload.turn_attribution)
        if (!seenActive) {
          if (payload.turn_id !== turnId) return false
          seenActive = true
        }
        if (payload.turn_id === previousTurn) return true
        if (attribution.turn_id !== payload.turn_id || attribution.turn_trigger !== 'goal') return false
      }
    } finally {
      await handle.close()
    }
  } catch { /* Missing or incomplete evidence cannot authorize steering. */ }
  return false
}

export async function activeChannelGoalTurn(
  input: ChannelNativeSessionsInput,
  threadId: string,
  previousTurn: string,
  observedTurn?: () => string | undefined,
) {
  if (!input.codexHome || isChannelExternalSession(threadId)) return undefined
  try {
    const thread = await codexThreadMetadata(input, threadId)
    if (thread?.id !== threadId || object(thread.status).type !== 'active') return undefined
    const pageResult = await input.nativeRequest('thread/turns/list', {
      threadId,
      limit: 1,
      itemsView: 'notLoaded',
      sortDirection: 'desc',
    }).catch(() => undefined)
    const page = pageResult === undefined ? undefined : object(pageResult)
    const turn = page && Array.isArray(page.data) && page.data.length === 1 ? object(page.data[0]) : undefined
    const turnId = page === undefined ? observedTurn?.() : turn?.id
    if (
      typeof turnId !== 'string'
      || page !== undefined && (!turn || !['inProgress', 'running'].includes(String(turn.status)))
    ) {
      return undefined
    }
    if (!await channelNativeGoalTurn(input.codexHome, threadId, turnId, previousTurn, thread.path)) return undefined
    const current = await codexThreadMetadata(input, threadId)
    if (current?.id !== threadId || object(current.status).type !== 'active') return undefined
    if (page === undefined) return observedTurn?.() === turnId ? turnId : undefined
    const exact = await codexTurn(input, threadId, turnId)
    return exact?.id === turnId && ['inProgress', 'running'].includes(String(exact.status)) ? turnId : undefined
  } catch {
    return undefined
  }
}

export async function steerChannelNativeGoal(
  input: ChannelNativeSessionsInput,
  operations: (source: GoalSource) => { steer: ChannelNativeSteer },
  observedTurn: (threadId: string) => string | undefined,
  source: ChannelEventRef,
  previousTurn: string,
  beforeEffect: () => Promise<boolean>,
  ...args: Parameters<ChannelNativeSteer>
) {
  const [, , session, turn] = args
  if (await activeChannelGoalTurn(input, session, previousTurn, () => observedTurn(session)) !== turn) {
    return { state: 'rejected' as const }
  }
  return await operations({
    session,
    turn,
    source,
    beforeEffect: async () =>
      await activeChannelGoalTurn(input, session, previousTurn, () => observedTurn(session)) === turn
      && await beforeEffect(),
  }).steer(...args)
}

export type GoalSteerArgs = Parameters<typeof steerChannelNativeGoal> extends [unknown, unknown, unknown, ...infer Rest]
  ? Rest
  : never

export function createGoalSteer(
  input: () => ChannelNativeSessionsInput,
  operations: (source: GoalSource) => { steer: ChannelNativeSteer },
  observed: (threadId: string) => string | undefined,
) {
  return (...args: GoalSteerArgs) => steerChannelNativeGoal(input(), operations, observed, ...args)
}
