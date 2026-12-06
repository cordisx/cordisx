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
const key = (source, turn, tool, digest) => JSON.stringify([source, turn, tool, digest])
const targetState = method => method === 'turn/start' ? 'idle' : 'active'

/** A native tool item identifies an operation. Only a separate, exact Desktop decision can admit it. */
export class NativeDelegationEvidence {
  #calls = new Map()
  #approvals = new Map()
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

  requested(request, p) {
    const meta = p?._meta, args = meta?.tool_params, tool = meta?.tool_name
    if (
      request.method !== 'mcpServer/elicitation/request' || p.mode !== 'form' || p.serverName !== 'cordisx_models'
      || meta?.codex_approval_kind !== 'mcp_tool_call' || !isObject(args)
      || !text(request.threadId) || !text(request.turnId) || !text(args.sessionId)
      || request.threadId === args.sessionId
      || !text(args.operationId, 128)
    ) return
    const method = tool === 'send_message' && args.app === 'codex'
      ? 'turn/start'
      : tool === 'session_send' && args.runtime === 'codex' && ['start', 'steer'].includes(args.mode)
      ? 'turn/' + args.mode
      : undefined
    if (!method) return
    this.prune()
    const source = request.threadId, turn = request.turnId, digest = argumentDigest(args)
    const id = key(source, turn, tool, digest)
    const prior = this.#approvals.get(id)
    if (prior) {
      prior.ambiguous = true
      return
    }
    if (this.#approvals.size >= 128) return
    const grant = {
      source,
      turn,
      tool,
      digest,
      target: args.sessionId,
      method,
      reference: request.reference,
      expires: Date.now() + 90_000,
      stamp: undefined,
      accepted: false,
      ambiguous: false,
    }
    this.#approvals.set(id, grant)
    // Capture the existing binding before presenting this specific prompt. Other native traffic continues.
    let timer
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(undefined), 1_500)
    })
    return Promise.race([this.scope(grant, targetState(method)).catch(() => undefined), deadline])
      .then(stamp => {
        if (this.#approvals.get(id) === grant) grant.stamp = stamp
      })
      .finally(() => clearTimeout(timer))
  }

  desktopDecision(request, message) {
    const grant = [...this.#approvals.values()].find(a => a.reference === request.reference)
    if (!grant) return
    const r = message.result
    const exact = !message.error && isObject(r) && r.action === 'accept'
      && Object.keys(r).every(k => ['action', 'content', '_meta'].includes(k))
      && [r.content, r._meta].every(v => v == null || isObject(v) && !Object.keys(v).length)
    if (!exact || !grant.stamp || grant.ambiguous) grant.ambiguous = true
    else grant.accepted = true
  }

  prune() {
    const now = Date.now()
    for (const entries of [this.#calls, this.#approvals]) {
      for (const [id, entry] of entries) if (entry.expires <= now) entries.delete(id)
    }
  }

  observe(message) {
    const p = message?.params
    if (!text(p?.threadId)) return
    this.prune()
    if (['thread/closed', 'thread/deleted', 'turn/completed', 'turn/interrupted'].includes(message.method)) {
      const turn = p.turn?.id ?? p.turnId
      for (const entries of [this.#calls, this.#approvals]) {
        for (const [id, v] of entries) if (v.source === p.threadId && (!turn || v.turn === turn)) entries.delete(id)
      }
      return
    }
    const item = p.item
    if (item?.type !== 'mcpToolCall' || !text(item.id) || !text(p.turnId)) return
    const id = JSON.stringify([p.threadId, p.turnId, item.id])
    if (message.method === 'item/completed') {
      const call = this.#calls.get(id)
      this.#calls.delete(id)
      if (call) this.#approvals.delete(key(call.source, call.turn, call.tool, call.digest))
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
    if (this.#calls.size >= 128) return
    const digest = argumentDigest(item.arguments)
    const duplicates = [...this.#calls.values()].filter(call =>
      call.source === p.threadId && call.turn === p.turnId && call.tool === item.tool && call.digest === digest
    )
    for (const call of duplicates) call.ambiguous = true
    this.#calls.set(id, {
      source: p.threadId,
      turn: p.turnId,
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
    if (!text(target) || !['turn/start', 'turn/steer'].includes(method)) return fail('native-call-mismatch')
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

  claim(witness, target, method, onFailure = () => {}) {
    const fail = reason => {
      onFailure(reason)
      return false
    }
    this.prune()
    if (!witness) return fail('witness-unavailable')
    const callId = JSON.stringify([witness?.source, witness?.turn, witness?.call])
    const call = this.#calls.get(callId)
    if (!text(witness?.checkRef)) return fail('witness-check-unavailable')
    if (!call) return fail('native-call-unavailable')
    if (call.claimed || call.ambiguous) return fail('native-call-consumed-or-ambiguous')
    if (call.tool !== witness.tool || call.digest !== witness.digest) return fail('native-call-mismatch')
    const id = key(call.source, call.turn, call.tool, call.digest)
    const grant = this.#approvals.get(id)
    if (!grant) return fail('desktop-decision-unavailable')
    if (!grant.accepted || grant.ambiguous || !grant.stamp) return fail('desktop-decision-unconfirmed')
    if (grant.target !== target || grant.method !== method) return fail('desktop-decision-mismatch')
    call.claimed = true
    grant.accepted = false
    let verified = false
    return async () => {
      if (verified) return 'CX-SEND-EXACT-AUTH'
      verified = true
      const stamp = await this.scope(grant, targetState(method), witness.checkRef).catch(() => undefined)
      if (
        Date.now() >= Math.min(grant.expires, call.expires) || this.#calls.get(callId) !== call
        || this.#approvals.get(id) !== grant || call.ambiguous || grant.ambiguous
      ) return 'CX-SEND-EXACT-AUTH'
      return stamp === grant.stamp ? true : 'CX-SEND-PROVIDER'
    }
  }
}
