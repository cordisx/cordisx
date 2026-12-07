import { createHash } from 'node:crypto'

const isObject = value => value && typeof value === 'object' && !Array.isArray(value)
const text = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max
export function argumentDigest(value) {
  const json = JSON.stringify(value, (_key, v) =>
    isObject(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v)
  return createHash('sha256').update(json).digest('hex')
}
const targetState = method => method === 'turn/start' ? 'idle' : 'active'

/** Correlate one native tool invocation with the owner-bound target and current provider. */
export class NativeDelegationEvidence {
  #calls = new Map()
  constructor(ports) {
    this.ports = ports
  }

  async scope(input, state, checkRef) {
    const { target, source, turn, expectedModel } = input
    const result = await this.ports.nativeCall('thread/read', { threadId: target, includeTurns: false })
    const thread = result?.thread
    const route = this.ports.remoteThreadGeneration(target, thread?.modelProvider)
    if (
      thread?.id !== target || !text(thread.modelProvider, 128) || thread.status?.type !== state
      || expectedModel !== undefined && thread.model !== expectedModel
      || !route
    ) return undefined
    const stamp = await this.ports.controlCall('delegated-scope', {
      ...(checkRef === undefined ? {} : { checkRef }),
      threadId: target,
      providerId: thread.modelProvider,
      ...(text(thread.model) ? { model: thread.model } : {}),
      source,
      turn,
    })
    if (typeof stamp !== 'string' || !/^[0-9a-f]{64}$/u.test(stamp)) return undefined
    const latest = (await this.ports.nativeCall('thread/read', { threadId: target, includeTurns: false }))?.thread
    return latest?.id === target && latest.modelProvider === thread.modelProvider && latest.model === thread.model
        && latest.status?.type === state && this.ports.remoteThreadGeneration(target, thread.modelProvider) === route
      ? argumentDigest([stamp, route])
      : undefined
  }

  prune() {
    const now = Date.now()
    for (const [id, entry] of this.#calls) if (entry.expires <= now) this.#calls.delete(id)
  }

  observe(message) {
    const p = message?.params
    if (!text(p?.threadId)) return
    this.prune()
    if (['thread/closed', 'thread/deleted', 'turn/completed', 'turn/interrupted'].includes(message.method)) {
      const turn = p.turn?.id ?? p.turnId
      for (const [id, v] of this.#calls) {
        if (v.source === p.threadId && (!turn || v.turn === turn)) this.#calls.delete(id)
      }
      return
    }
    const item = p.item
    if (item?.type !== 'mcpToolCall' || !text(item.id) || !text(p.turnId)) return
    const id = JSON.stringify([p.threadId, p.turnId, item.id])
    if (message.method === 'item/completed') {
      this.#calls.delete(id)
      return
    }
    if (
      message.method !== 'item/started' || item.status !== 'inProgress' || item.server !== 'cordisx_models'
      || !['send_message', 'session_send'].includes(item.tool) || !isObject(item.arguments)
    ) return
    const existing = this.#calls.get(id)
    if (existing) {
      existing.ambiguous = true
      return
    }
    const target = item.arguments.sessionId
    if (!text(target) || [...this.#calls.values()].filter(call => call.target === target).length >= 128) return
    const digest = argumentDigest(item.arguments)
    const duplicates = [...this.#calls.values()].filter(call =>
      call.source === p.threadId && call.turn === p.turnId && call.tool === item.tool && call.digest === digest
    )
    for (const call of duplicates) call.ambiguous = true
    this.#calls.set(id, {
      source: p.threadId,
      turn: p.turnId,
      target,
      tool: item.tool,
      digest,
      expires: Date.now() + 90_000,
      ambiguous: duplicates.length > 0,
      claimed: false,
    })
  }

  /** Same-owner Codex callers do not require a separate per-call Desktop decision. */
  async claimSameOwner(witness, target, method, onFailure = () => {}, expectedModel) {
    const fail = reason => {
      onFailure(reason)
      return false
    }
    this.prune()
    if (!witness) return fail('witness-unavailable')
    if (!text(witness.checkRef)) return fail('witness-check-unavailable')
    const callId = JSON.stringify([witness.source, witness.turn, witness.call])
    const call = this.#calls.get(callId)
    if (!call) return fail('native-call-unavailable')
    if (call.claimed || call.ambiguous) return fail('native-call-consumed-or-ambiguous')
    if (call.tool !== witness.tool || call.digest !== witness.digest) return fail('native-call-mismatch')
    if (!text(target) || call.target !== target || !['turn/start', 'turn/steer'].includes(method)) {
      return fail('native-call-mismatch')
    }
    call.claimed = true
    const input = { source: call.source, turn: call.turn, target, expectedModel }
    const initial = await this.scope(input, targetState(method), witness.checkRef).catch(() => undefined)
    if (!initial) return fail('same-owner-or-provider-unavailable')
    let verified = false
    return async () => {
      if (verified) return 'CX-SEND-EXACT-AUTH'
      verified = true
      const stamp = await this.scope(input, targetState(method), witness.checkRef).catch(() => undefined)
      if (Date.now() >= call.expires || this.#calls.get(callId) !== call || call.ambiguous) return 'CX-SEND-EXACT-AUTH'
      return stamp === initial ? true : 'CX-SEND-PROVIDER'
    }
  }
}
