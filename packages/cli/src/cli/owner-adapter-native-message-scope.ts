import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { startHeadlessService } from './headless-service.js'

/** Exclude Channel-owned and migrating conversations using the same service that owns the bindings. */
export function nativeMessageScopeCheck(
  getOwner: () => Awaited<ReturnType<typeof startHeadlessService>> | undefined,
  signal: AbortSignal,
) {
  return async (value: unknown, context: OwnerAdapterManagementContext) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const payload = value as Record<string, unknown>
    const { source, target, turn, kind } = payload
    const valid = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512
    const direct = kind === 'desktop-direct'
    if (
      Object.keys(payload).some(key => !['source', 'target', 'turn', 'kind'].includes(key))
      || !valid(source) || !valid(target) || !valid(turn)
      || (direct ? source !== target : kind !== undefined || source === target)
    ) {
      return false
    }
    const owner = getOwner()
    const current = () => !!owner && owner === getOwner() && !signal.aborted && context.current(true) && context.live()
    if (!current() || !owner) return false
    const channel = owner.channel
    if (!channel) return true
    if (!channel.tools || !channel.consumer || channel.consumer.lifecycle.suspended) return false
    const metadata = { 'x-codex-turn-metadata': { thread_id: source, turn_id: turn } }
    const blocked = await channel.tools.executionGuard('session-turn-control', { sessionId: target }, metadata)
    return blocked === undefined && current() && !channel.consumer.lifecycle.suspended
  }
}
