import path from 'node:path'
import { channelExact, channelRecord, channelText } from './channel-conversation-policy.js'
import { type ChannelAcpEffort, channelAcpEffort, channelClaudeEffort } from './channel-acp-effort.js'

export type ChannelExternalRuntime = 'agy' | 'dsh' | 'claude-code'

export function channelExternalRuntimeLabel(runtime: ChannelExternalRuntime): string {
  return runtime === 'agy' ? 'AGY' : runtime === 'dsh' ? 'DSH' : 'Claude Code'
}

export interface ChannelExternalSession {
  readonly id: string
  readonly runtime: ChannelExternalRuntime
  providerId: string
  model: string
  effort?: ChannelAcpEffort
  readonly cwd: string
  readonly projectId?: string
  readonly creationOperationId?: string
  /** A restricted Platform destination must reopen under the same tool policy. */
  readonly continuationPolicy?: 'claude-history-only/v1'
  /** Present only in the separate agent-session store, never in a Channel binding. */
  readonly agentOwner?: string
  readonly agentChannel?: true
  readonly agyAppDataDir?: string
  nativeId?: string
  state: 'creating' | 'ready' | 'changing' | 'unknown'
  pendingSelection?: { readonly providerId: string; readonly model: string; readonly effort?: ChannelAcpEffort }
}

export interface ChannelExternalTurn {
  readonly id: string
  readonly sessionId: string
  readonly operationId: string
  /** Only agent-created turns opt into a durable text-only history projection. */
  readonly inputText?: string
  state: 'dispatching' | 'running' | 'completed' | 'failed' | 'unknown'
  text?: string
  code?: string
}

const SESSION_ID = /^cx-acp-[a-f0-9-]{36}$/u
const TURN_ID = /^cx-turn-[a-f0-9-]{36}$/u

export const isChannelExternalSession = (id: string) => SESSION_ID.test(id)

/** Parse the durable ownership mapping without accepting a caller-supplied native session id. */
export function parseChannelExternalRecords(sessions: unknown, turns: unknown, schemaVersion = 5, platformAgy = false) {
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
      'effort',
      'cwd',
      'projectId',
      'creationOperationId',
      'continuationPolicy',
      'agentOwner',
      'agentChannel',
      'agyAppDataDir',
      'nativeId',
      'state',
      'pendingSelection',
    ])
    if (
      !SESSION_ID.test(id) || row.id !== id || !['agy', 'dsh', 'claude-code'].includes(String(row.runtime))
      || !['creating', 'ready', 'changing', 'unknown'].includes(String(row.state))
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    if (
      row.continuationPolicy !== undefined && (
        row.continuationPolicy !== 'claude-history-only/v1' || !platformAgy || schemaVersion < 7
        || row.runtime !== 'claude-code' || row.projectId !== undefined || row.agentOwner !== undefined
        || row.creationOperationId === undefined || row.pendingSelection !== undefined || row.state === 'changing'
      )
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    const cwd = channelText(row.cwd, 4096)
    if (!path.isAbsolute(cwd)) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    const nativeId = row.nativeId === undefined ? undefined : channelText(row.nativeId, 512)
    if (
      row.effort !== undefined
      && (schemaVersion < 5
        || (row.runtime === 'claude-code'
          ? !channelClaudeEffort(row.effort)
          : !(platformAgy && (row.runtime === 'agy' || row.runtime === 'dsh') && channelAcpEffort(row.effort))))
    ) {
      throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    }
    if (row.agentChannel !== undefined && (row.agentChannel !== true || row.agentOwner === undefined)) {
      throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    }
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
      channelExact(pending, ['providerId', 'model', 'effort'])
      if (
        pending.effort !== undefined
        && (schemaVersion < 5
          || (row.runtime === 'claude-code'
            ? !channelClaudeEffort(pending.effort)
            : !(platformAgy && (row.runtime === 'agy' || row.runtime === 'dsh') && channelAcpEffort(pending.effort))))
      ) {
        throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
      }
      pendingSelection = {
        providerId: channelText(pending.providerId, 128),
        model: channelText(pending.model, 512),
        ...(channelAcpEffort(pending.effort) ? { effort: pending.effort } : {}),
      }
    }
    if (row.state === 'changing' && !pendingSelection || row.state === 'ready' && pendingSelection) {
      throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    }
    parsedSessions[id] = {
      id,
      runtime: row.runtime as ChannelExternalRuntime,
      providerId: channelText(row.providerId, 128),
      model: channelText(row.model, 512),
      ...(channelAcpEffort(row.effort) ? { effort: row.effort } : {}),
      cwd,
      ...(row.projectId === undefined ? {} : { projectId: channelText(row.projectId, 512) }),
      ...(row.creationOperationId === undefined
        ? {}
        : { creationOperationId: channelText(row.creationOperationId, 512) }),
      ...(row.continuationPolicy === 'claude-history-only/v1' ? { continuationPolicy: row.continuationPolicy } : {}),
      ...(row.agentOwner === undefined ? {} : { agentOwner: channelText(row.agentOwner, 512) }),
      ...(row.agentChannel === true ? { agentChannel: true as const } : {}),
      ...(typeof row.agyAppDataDir === 'string' ? { agyAppDataDir: row.agyAppDataDir } : {}),
      ...(nativeId === undefined ? {} : { nativeId }),
      ...(pendingSelection === undefined ? {} : { pendingSelection }),
      state: row.state as ChannelExternalSession['state'],
    }
  }
  for (const [id, value] of Object.entries(turnRows)) {
    const row = channelRecord(value)
    channelExact(row, ['id', 'sessionId', 'operationId', 'state', 'inputText', 'text', 'code'])
    if (
      !TURN_ID.test(id) || row.id !== id || typeof row.sessionId !== 'string' || !parsedSessions[row.sessionId]
      || !['dispatching', 'running', 'completed', 'failed', 'unknown'].includes(String(row.state))
      || row.text !== undefined && (typeof row.text !== 'string' || row.text.length > 1_000_000)
      || row.inputText !== undefined && (typeof row.inputText !== 'string' || row.inputText.length > 100_000)
    ) throw new Error('INVALID_EXTERNAL_RUNTIME_STORE')
    parsedTurns[id] = {
      id,
      sessionId: row.sessionId,
      operationId: channelText(row.operationId, 512),
      ...(typeof row.inputText === 'string' ? { inputText: row.inputText } : {}),
      state: row.state as ChannelExternalTurn['state'],
      ...(typeof row.text === 'string' ? { text: row.text } : {}),
      ...(row.code === undefined ? {} : { code: channelText(row.code, 128) }),
    }
  }
  return { externalSessions: parsedSessions, externalTurns: parsedTurns }
}
