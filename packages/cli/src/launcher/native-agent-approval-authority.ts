import { createHash } from 'node:crypto'
import type { SessionEvent } from '@cordisx/protocol/sessions/v1'
import type { OwnerDocumentPrincipal } from './owner-document-rpc.js'

type Pending = {
  readonly base: string
  readonly connection: string
  readonly current: () => boolean
  readonly signal?: AbortSignal
}
const approvalId = /^cx-approval\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const outcomes = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])
const live = (value: Pending): boolean => {
  try {
    return value.signal?.aborted !== true && value.current()
  } catch {
    return false
  }
}

/** Service-owned in-flight decisions; a disconnected client cannot settle an old question. */
export class NativeAgentApprovalAuthority {
  private readonly pending = new Map<string, Pending>()
  private readonly settled = new Map<string, Pending>()

  private base(principal: OwnerDocumentPrincipal, sessionId: string, id: string): string {
    return JSON.stringify([
      principal.profileId,
      principal.generation,
      principal.identity.source,
      principal.identity.pluginId,
      sessionId,
      id,
    ])
  }

  private key(principal: OwnerDocumentPrincipal, sessionId: string, id: string): string {
    return JSON.stringify([
      principal.profileId,
      principal.generation,
      principal.moduleGeneration,
      principal.identity.source,
      principal.identity.pluginId,
      sessionId,
      id,
    ])
  }

  /** A restored Session must not show an abandoned question as still answerable. */
  abandoned(principal: OwnerDocumentPrincipal, sessionId: string, events: readonly SessionEvent[]): readonly string[] {
    const open = new Set<string>()
    for (const event of events) {
      if (event.type !== 'approval/asked' && event.type !== 'approval/decided') continue
      const id = event.data?.id
      if (typeof id !== 'string' || !approvalId.test(id)) continue
      if (event.type === 'approval/asked') open.add(id)
      else open.delete(id)
    }
    return [...open].filter(id => {
      const base = this.base(principal, sessionId, id)
      return ![...this.pending.values()].some(record => record.base === base && live(record))
    })
  }

  /** An idempotent replay may acknowledge only the same connected origin. */
  assertReplay(input: {
    readonly principal: OwnerDocumentPrincipal
    readonly connectionSecret: string
    readonly signal?: AbortSignal
    readonly sessionId: string
    readonly events: readonly SessionEvent[]
  }): void {
    const connection = createHash('sha256').update(input.connectionSecret).digest('hex')
    for (const event of input.events) {
      if (event.type !== 'approval/asked' && event.type !== 'approval/decided') continue
      const target = this.key(input.principal, input.sessionId, event.data.id)
      const record = this.settled.get(target)
        ?? (event.type === 'approval/asked' ? this.pending.get(target) : undefined)
      if (!record || record.connection !== connection || !live(record) || input.signal?.aborted) {
        throw new Error('native approval replay unavailable')
      }
    }
  }

  prepare(input: {
    readonly principal: OwnerDocumentPrincipal
    readonly connectionSecret: string
    readonly current: () => boolean
    readonly signal?: AbortSignal
    readonly sessionId: string
    readonly existing: readonly SessionEvent[]
    readonly events: readonly SessionEvent[]
  }): { commit(): void } {
    const connection = createHash('sha256').update(input.connectionSecret).digest('hex')
    const questions = new Set<string>()
    for (const event of input.existing) {
      if (event.type !== 'approval/asked') continue
      if (typeof event.data?.id === 'string') questions.add(event.data.id)
    }
    const add: { readonly target: string; readonly base: string }[] = [], finish: string[] = []
    for (const event of input.events) {
      if (event.type !== 'approval/asked' && event.type !== 'approval/decided') continue
      const id = event.data?.id
      if (typeof id !== 'string' || !approvalId.test(id) || input.signal?.aborted) {
        throw new Error('native approval authority unavailable')
      }
      const target = this.key(input.principal, input.sessionId, id)
      if (event.type === 'approval/asked') {
        if (
          questions.has(id) || this.pending.has(target) || this.settled.has(target)
          || add.some(item => item.target === target)
        ) {
          throw new Error('native approval already exists')
        }
        questions.add(id)
        add.push({ target, base: this.base(input.principal, input.sessionId, id) })
      } else {
        const pending = this.pending.get(target)
        if (
          !pending || pending.connection !== connection || !live(pending)
          || !outcomes.has(event.data.outcome) || finish.includes(target)
        ) throw new Error('native approval is no longer pending')
        finish.push(target)
      }
    }
    for (const [id, value] of this.pending) if (!live(value)) this.pending.delete(id)
    for (const [id, value] of this.settled) if (!live(value)) this.settled.delete(id)
    if (this.pending.size + add.length - finish.length > 4_096) throw new Error('native approval limit reached')
    let committed = false
    return {
      commit: () => {
        if (committed || input.signal?.aborted || !input.current()) {
          throw new Error('native approval already committed or disconnected')
        }
        committed = true
        for (const id of finish) {
          const value = this.pending.get(id)!
          this.pending.delete(id)
          this.settled.set(id, value)
        }
        while (this.settled.size > 4_096) this.settled.delete(this.settled.keys().next().value!)
        for (const item of add) {
          this.pending.set(item.target, {
            base: item.base,
            connection,
            current: input.current,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
        }
      },
    }
  }
}
