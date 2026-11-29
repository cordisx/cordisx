import path from 'node:path'
import { channelExact, channelRecord, channelText } from './channel-conversation-policy.js'

export type ChannelExternalRuntime = 'agy' | 'dsh' | 'claude-code'

export interface ChannelExternalSession {
  readonly id: string
  readonly runtime: ChannelExternalRuntime
  providerId: string
  model: string
  readonly cwd: string
  readonly projectId?: string
  readonly creationOperationId?: string
  readonly agyAppDataDir?: string
  nativeId?: string
  state: 'creating' | 'ready' | 'changing' | 'unknown'
  pendingSelection?: { readonly providerId: string; readonly model: string }
}

export interface ChannelExternalTurn {
  readonly id: string
  readonly sessionId: string
  readonly operationId: string
  state: 'dispatching' | 'running' | 'completed' | 'failed' | 'unknown'
  text?: string
  code?: string
}

const SESSION_ID = /^cx-acp-[a-f0-9-]{36}$/u
const TURN_ID = /^cx-turn-[a-f0-9-]{36}$/u

export const isChannelExternalSession = (id: string) => SESSION_ID.test(id)

/** Parse the durable ownership mapping without accepting a caller-supplied native session id. */
export function parseChannelExternalRecords(sessions: unknown, turns: unknown) {
  const sessionRows = channelRecord(sessions ?? {})
  const turnRows = channelRecord(turns ?? {})
  if (Object.keys(sessionRows).length > 10_000 || Object.keys(turnRows).length > 100_000) {
    throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
  }
  const parsedSessions: Record<string, ChannelExternalSession> = Object.create(null)
  const parsedTurns: Record<string, ChannelExternalTurn> = Object.create(null)
  for (const [id, value] of Object.entries(sessionRows)) {
    const row = channelRecord(value)
    channelExact(row, [
      'id',
      'runtime',
      'providerId',
      'model',
      'cwd',
      'projectId',
      'creationOperationId',
      'agyAppDataDir',
      'nativeId',
      'state',
      'pendingSelection',
    ])
    if (
      !SESSION_ID.test(id) || row.id !== id || !['agy', 'dsh', 'claude-code'].includes(String(row.runtime))
      || !['creating', 'ready', 'changing', 'unknown'].includes(String(row.state))
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    const cwd = channelText(row.cwd, 4096)
    if (!path.isAbsolute(cwd)) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    const nativeId = row.nativeId === undefined ? undefined : channelText(row.nativeId, 512)
    if (
      row.agyAppDataDir !== undefined && (row.runtime !== 'agy' || typeof row.agyAppDataDir !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(row.agyAppDataDir))
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    if ((row.state === 'ready' || row.state === 'changing') && nativeId === undefined) {
      throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    }
    let pendingSelection: ChannelExternalSession['pendingSelection']
    if (row.pendingSelection !== undefined) {
      const pending = channelRecord(row.pendingSelection)
      channelExact(pending, ['providerId', 'model'])
      pendingSelection = { providerId: channelText(pending.providerId, 128), model: channelText(pending.model, 512) }
    }
    if (row.state === 'changing' && !pendingSelection || row.state === 'ready' && pendingSelection) {
      throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    }
    parsedSessions[id] = {
      id,
      runtime: row.runtime as ChannelExternalRuntime,
      providerId: channelText(row.providerId, 128),
      model: channelText(row.model, 512),
      cwd,
      ...(row.projectId === undefined ? {} : { projectId: channelText(row.projectId, 512) }),
      ...(row.creationOperationId === undefined
        ? {}
        : { creationOperationId: channelText(row.creationOperationId, 512) }),
      ...(typeof row.agyAppDataDir === 'string' ? { agyAppDataDir: row.agyAppDataDir } : {}),
      ...(nativeId === undefined ? {} : { nativeId }),
      ...(pendingSelection === undefined ? {} : { pendingSelection }),
      state: row.state as ChannelExternalSession['state'],
    }
  }
  for (const [id, value] of Object.entries(turnRows)) {
    const row = channelRecord(value)
    channelExact(row, ['id', 'sessionId', 'operationId', 'state', 'text', 'code'])
    if (
      !TURN_ID.test(id) || row.id !== id || typeof row.sessionId !== 'string' || !parsedSessions[row.sessionId]
      || !['dispatching', 'running', 'completed', 'failed', 'unknown'].includes(String(row.state))
      || row.text !== undefined && (typeof row.text !== 'string' || row.text.length > 1_000_000)
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    parsedTurns[id] = {
      id,
      sessionId: row.sessionId,
      operationId: channelText(row.operationId, 512),
      state: row.state as ChannelExternalTurn['state'],
      ...(typeof row.text === 'string' ? { text: row.text } : {}),
      ...(row.code === undefined ? {} : { code: channelText(row.code, 128) }),
    }
  }
  return { externalSessions: parsedSessions, externalTurns: parsedTurns }
}
