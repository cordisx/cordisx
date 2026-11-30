import type { NativeAgentModelsAuthority } from './native-agent-models.js'
import { isDeepStrictEqual } from 'node:util'

type Data = Record<string, unknown>
const object = (value: unknown): Data =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)

/** Capture and repeatedly verify the actual Channel turn, actor and configuration revisions. */
export async function dispatchChannelAgentCodexSession(
  authority: Pick<NativeAgentModelsAuthority, 'channel' | 'channelCodexSessionTools' | 'externalSessionTools'>,
  operation: string,
  args: Data,
  metadata: unknown,
  beforeEffect?: () => Promise<boolean>,
) {
  const read = async () =>
    object(
      await authority.channel?.('agent-session-authority', {
        action: 'resolve',
        targetRuntime: 'codex',
      }, metadata),
    )
  const origin = await read()
  if (
    origin.status !== 'ok' || !id(origin.threadId) || !id(origin.turnId) || !id(origin.owner)
    || !origin.sourceSelection || typeof origin.sourceSelection !== 'object'
    || !Number.isSafeInteger(origin.taskRevision) || !Number.isSafeInteger(origin.policyRevision)
    || !Number.isSafeInteger(origin.selectionRevision)
  ) return Object.keys(origin).length ? origin : { status: 'rejected', reason: 'channel-session-authority-unavailable' }
  const source = origin.threadId, turn = origin.turnId, owner = origin.owner
  const captured = {
    owner,
    taskRevision: origin.taskRevision,
    policyRevision: origin.policyRevision,
    selectionRevision: origin.selectionRevision,
  }
  const meta = object(metadata)
  const delegation = meta['cordisx/delegatedRuntimeSession'] === undefined
      && meta['cordisx/delegatedRuntimeToken'] === undefined
    ? undefined
    : { session: meta['cordisx/delegatedRuntimeSession'], token: meta['cordisx/delegatedRuntimeToken'] }
  const guard = async () => {
    if (beforeEffect && !await beforeEffect()) return false
    const current = await read()
    if (
      current.status !== 'ok' || current.owner !== owner || current.threadId !== source || current.turnId !== turn
      || current.taskRevision !== captured.taskRevision || current.policyRevision !== captured.policyRevision
      || current.selectionRevision !== captured.selectionRevision
      || !isDeepStrictEqual(current.sourceSelection, origin.sourceSelection)
    ) return false
    if (delegation) {
      const external = await authority.externalSessionTools?.()
      if (!external?.validDelegation(source, turn, owner, delegation)) return false
    }
    return true
  }
  const validate = async (selection: { runtime: 'codex'; providerId: string; model: string; projectId: string }) =>
    object(
      await authority.channel?.('agent-session-authority', {
        action: 'check',
        targetRuntime: 'codex',
        ...captured,
        selection,
      }, metadata),
    ).status === 'ok'
  if (!await guard()) return { status: 'rejected', reason: 'channel-session-authority-changed' }
  const sessions = await authority.channelCodexSessionTools?.()
  if (!sessions) return { status: 'unavailable', reason: 'channel-codex-sessions-unavailable' }
  const result = await sessions.call(operation, args, {
    owner,
    source,
    turn,
    sourceSelection: object(origin.sourceSelection),
    guard,
    validate,
  })
  if (await guard()) return result
  return ['list', 'read', 'watch'].includes(operation) || operation === 'requests' && args.action === 'list'
    ? { status: 'rejected', reason: 'channel-session-authority-changed' }
    : { status: 'reconciliation-required', reason: 'session-authority-changed-after-effect' }
}
