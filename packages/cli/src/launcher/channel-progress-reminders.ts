import { randomBytes } from 'node:crypto'
import type { ChannelEventRef, ChannelSentDelivery, ChannelThreadRef } from '@cordisx/channel-runtime'
import type {
  ChannelConversationJob,
  ChannelConversationState,
  ChannelConversationStore,
} from './channel-conversation-store.js'
import { ChannelConversationStore as ConversationStore } from './channel-conversation-store.js'
import type { ChannelConversationAccess } from './channel-conversation-tools.js'
import type { ChannelFeedbackSettings } from './channel-feedback-settings.js'
import type { ChannelProgressNotice, ChannelProgressResult } from './channel-progress-native.js'
import { channelDispatchAllowed } from './channel-group-access.js'
import { channelPolicyAllows } from './channel-conversation-policy.js'
import { sameChannelPrincipal } from './channel-source-principal.js'
import { outboundCallerScope } from './channel-outbound-rpc.js'
import { channelRuntimeSwitchOwnsFeedback, channelRuntimeSwitchPending } from './channel-runtime-switch-authority.js'
import { isChannelExternalSession } from './channel-external-records.js'

const scopeKey = (event: ChannelEventRef) =>
  JSON.stringify([
    event.adapterId,
    event.accountId,
    event.tenantId,
    event.conversationId,
    event.kind,
    ...(event.kind === 'direct' ? [] : [event.semantics, event.threadId]),
  ])
export const channelProgressTarget = (source: ChannelEventRef, target: ChannelThreadRef) =>
  (['adapterId', 'accountId', 'tenantId', 'conversationId', 'kind'] as const).every(key => source[key] === target[key])
  && (source.kind === 'direct' || source.semantics !== 'topic'
    ? target.semantics !== 'topic' || source.threadId === target.threadId
    : target.semantics === 'topic' && source.threadId === target.threadId)

const isReactionEvent = (source: ChannelEventRef) => source.eventId.startsWith('reaction:')
const isSilentJob = (job: ChannelConversationJob) =>
  job.creationReason === 'bind-command' || job.replyMode === 'none'
  || job.replyMode === undefined && job.replyDefaults?.mode === 'none'
const DEFAULT_QUIET_SECONDS = 30
const DEFAULT_REPEAT_SECONDS = 60
const DEFAULT_FINISH_SECONDS = 15
const DEFAULT_MAX_REMINDERS = 3
const MAX_BACKOFF_MULTIPLIER = 8
const MAX_ACK_GRACE_MS = 5_000
const OUTBOUND_DEFER_MS = 5_000

type Entry = {
  recordId: string
  source: ChannelEventRef
  generation: string
  sequence: number
  since: number
  activeSince?: number
  activeTurnKey?: string
  coldStart?: boolean
  ready: boolean
  inFlight: boolean
  deferredByOutbound?: boolean
  capped?: boolean
  nextFireAt?: number | undefined
  token: string
  settings: NonNullable<ChannelFeedbackSettings['wait']>
  count: number
  uncertain: boolean
  acknowledged?: boolean
  ackOverdue?: boolean
  ackTimer?: ReturnType<typeof setTimeout> | undefined
  timer?: ReturnType<typeof setTimeout> | undefined
}
type InFlightOutbound = {
  scope: string
  source: ChannelEventRef
  session: string
  turn: string | undefined
}
type Options = {
  store: Pick<ChannelConversationStore, 'snapshot'>
  access(): ChannelConversationAccess | undefined
  settings(): Promise<ChannelFeedbackSettings>
  turnState(sessionId: string, turnId: string): Promise<string>
  remind(notice: ChannelProgressNotice, current: () => boolean): Promise<ChannelProgressResult>
  signal: AbortSignal
  now?: () => number
  report?(code: string): void
}

/** One latest-input debounce per source conversation. Only confirmed, correlated sends cancel it. */
export class ChannelProgressReminders {
  private readonly entries = new Map<string, Entry>()
  private readonly arrivals = new Map<string, number>()
  private readonly latest = new Map<string, string>()
  private readonly deliveries = new Map<
    string,
    { source: ChannelEventRef; session: string; turn: string; generation: string }
  >()
  private readonly inFlightOutbounds = new Set<InFlightOutbound>()
  private subscription: { runtime: object; remove(): void } | undefined
  private disposed = false
  private readonly now: () => number
  private readonly onAbort = () => {
    this.clearEntries()
  }
  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now
    if (!options.signal.aborted) options.signal.addEventListener('abort', this.onAbort, { once: true })
  }
  private report(code: string) {
    try {
      this.options.report?.(code)
    } catch {}
  }
  private clearTimer(entry: Entry) {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = undefined
    entry.nextFireAt = undefined
  }
  private clearAckTimer(entry: Entry) {
    if (entry.ackTimer) clearTimeout(entry.ackTimer)
    entry.ackTimer = undefined
  }
  private finish(entry: Entry) {
    this.clearTimer(entry)
    this.clearAckTimer(entry)
    if (this.entries.get(scopeKey(entry.source)) === entry) this.entries.delete(scopeKey(entry.source))
  }
  private clearEntries() {
    for (const entry of [...this.entries.values()]) this.finish(entry)
  }
  private allowed(state: ChannelConversationState, source: ChannelEventRef) {
    return state.policy.enabled && channelDispatchAllowed(state, source)
      && channelPolicyAllows(state.policy, 'send', source)
  }
  private current(entry: Entry) {
    return !this.disposed && !this.options.signal.aborted && this.entries.get(scopeKey(entry.source)) === entry
      && this.options.access()?.generation === entry.generation
  }
  private initialDelayMs(entry: Entry) {
    const quietSeconds = entry.settings.quietSeconds ?? DEFAULT_QUIET_SECONDS
    const coldGraceSeconds = entry.coldStart ? (entry.settings.coldStartGraceSeconds ?? 0) : 0
    return (quietSeconds + coldGraceSeconds) * 1000
  }
  private repeatDelayMs(entry: Entry) {
    const baseMs = (entry.settings.repeatSeconds ?? DEFAULT_REPEAT_SECONDS) * 1000
    const exponent = Math.max(0, entry.count - 1)
    return baseMs * Math.min(2 ** exponent, MAX_BACKOFF_MULTIPLIER)
  }
  private ackGraceMs(entry: Entry) {
    const quietMs = (entry.settings.quietSeconds ?? DEFAULT_QUIET_SECONDS) * 1000
    return Math.min(MAX_ACK_GRACE_MS, Math.floor(quietMs / 2))
  }
  private hasOutboundInFlight(entry: Entry, job: ChannelConversationJob) {
    if (job.terminalDelivery && !job.terminalDelivery.outcome) return true
    const scope = scopeKey(entry.source)
    for (const active of this.inFlightOutbounds) {
      if (
        active.scope === scope && active.session === job.sessionId
        && (active.turn === undefined || active.turn === job.turnId)
        && sameChannelPrincipal(active.source, entry.source)
      ) return true
    }
    return false
  }
  private shouldFinish(state: ChannelConversationState, entry: Entry) {
    if (
      !this.current(entry) || !this.allowed(state, entry.source) || isReactionEvent(entry.source)
      || channelRuntimeSwitchOwnsFeedback(state, entry.recordId)
    ) return true
    const jobs = Object.values(state.jobs).filter(job => job.recordId === entry.recordId)
    if (!jobs.length) return false
    if (jobs.every(job => ['completed', 'failed', 'cancelled', 'replying'].includes(job.state))) return true
    if (
      jobs.some(job =>
        job.state === 'reconciliation-required' || isSilentJob(job)
        || job.terminalDelivery?.outcome?.state === 'completed'
        || job.sessionId !== undefined && isChannelExternalSession(job.sessionId)
        || job.bindingId !== undefined && state.bindings[job.bindingId] !== undefined
          && state.bindings[job.bindingId]!.state !== 'active'
      )
    ) return true
    return false
  }
  inputReceived(recordId: string, source: ChannelEventRef) {
    if (this.disposed || this.options.signal.aborted || isReactionEvent(source)) return
    const entry = this.entries.get(scopeKey(source))
    if (entry) this.finish(entry)
    this.arrivals.set(recordId, this.now())
    this.latest.set(scopeKey(source), recordId)
    if (this.latest.size > 1024) this.latest.delete(this.latest.keys().next().value!)
    if (this.arrivals.size > 1024) this.arrivals.delete(this.arrivals.keys().next().value!)
  }
  sync() {
    if (this.disposed || this.options.signal.aborted) {
      this.clearEntries()
      return
    }
    const access = this.options.access()
    if (access?.runtime !== this.subscription?.runtime) {
      this.subscription?.remove()
      this.subscription = undefined
      if (access?.runtime.observeSentDelivery) {
        this.subscription = {
          runtime: access.runtime,
          remove: access.runtime.observeSentDelivery(event => this.sent(event)),
        }
      }
    }
    for (const entry of [...this.entries.values()]) this.syncEntry(entry)
  }
  jobUpdated(recordId: string) {
    if (this.disposed || this.options.signal.aborted) return
    this.sync()
    const entry = [...this.entries.values()].find(candidate => candidate.recordId === recordId)
    if (entry) this.syncEntry(entry)
  }
  beginOutbound(
    source: ChannelEventRef | undefined,
    session: string | undefined,
    turn: string | undefined,
  ): () => void {
    if (this.disposed || this.options.signal.aborted || !source || !session) return () => {}
    const scope = scopeKey(source)
    const active: InFlightOutbound = { scope, source, session, turn }
    this.inFlightOutbounds.add(active)
    let released = false
    return () => {
      if (released) return
      released = true
      this.inFlightOutbounds.delete(active)
      const entry = this.entries.get(scope)
      if (
        !entry || !entry.deferredByOutbound || !entry.ready || !this.current(entry)
        || entry.inFlight || entry.capped || entry.uncertain
      ) return
      const job = this.job(entry)
      if (!job) {
        this.syncEntry(entry)
        return
      }
      if (this.hasOutboundInFlight(entry, job)) return
      entry.deferredByOutbound = false
      this.arm(entry, Math.min(OUTBOUND_DEFER_MS, this.repeatDelayMs(entry)))
    }
  }
  private armAck(entry: Entry) {
    this.clearAckTimer(entry)
    if (!this.current(entry) || !entry.ready || entry.acknowledged || entry.activeSince === undefined) return
    const ackSeconds = entry.settings.ackTimeoutSeconds ?? 60
    if (ackSeconds <= 0) return
    entry.ackTimer = setTimeout(() => {
      entry.ackTimer = undefined
      const jobs = Object.values(this.options.store.snapshot().jobs).filter(job => job.recordId === entry.recordId)
      if (
        this.current(entry) && !entry.acknowledged
        && jobs.some(job => ['running', 'reconciliation-required'].includes(job.state))
      ) {
        entry.ackOverdue = true
        this.report('CHANNEL_INPUT_ACK_OVERDUE')
      }
    }, Math.max(0, entry.activeSince + ackSeconds * 1000 - this.now()))
    entry.ackTimer.unref?.()
  }
  private syncEntry(entry: Entry) {
    const state = this.options.store.snapshot()
    if (this.shouldFinish(state, entry)) {
      this.finish(entry)
      return
    }
    const job = this.job(entry)
    if (!job) {
      if (entry.timer && !entry.inFlight) this.clearTimer(entry)
      return
    }
    const turnKey = `${job.sessionId!}:${job.turnId!}`
    if (entry.activeSince === undefined || entry.activeTurnKey !== turnKey) {
      entry.activeSince = this.now()
      entry.activeTurnKey = turnKey
      entry.coldStart = job.autoCreate === true
      entry.count = 0
      entry.capped = false
      entry.deferredByOutbound = false
      if (entry.ready) {
        this.armAck(entry)
        this.arm(entry, this.initialDelayMs(entry))
      }
      return
    }
    if (!entry.ready) return
    if (!entry.ackTimer && !entry.acknowledged && !entry.ackOverdue) this.armAck(entry)
    if (!entry.timer && !entry.inFlight && !entry.capped && !entry.uncertain && !entry.deferredByOutbound) {
      const delay = entry.count === 0
        ? entry.activeSince + this.initialDelayMs(entry) - this.now()
        : this.repeatDelayMs(entry)
      this.arm(entry, delay)
    }
  }
  /** Called once at admission; timers start only once a job enters an eligible running turn. */
  async accepted(recordId: string) {
    const state = this.options.store.snapshot(), record = state.inputs[recordId], access = this.options.access()
    const source = record?.input.source.event
    if (
      !record?.accepted || !source || isReactionEvent(source) || !access || !this.arrivals.has(recordId)
      || !this.allowed(state, source) || channelRuntimeSwitchOwnsFeedback(state, recordId)
    ) return
    const key = scopeKey(source), prior = this.entries.get(key)
    if (this.latest.has(key) && this.latest.get(key) !== recordId) return
    if (prior && prior.sequence >= record.sequence) return
    if (prior) this.finish(prior)
    const entry: Entry = {
      recordId,
      source,
      sequence: record.sequence,
      generation: access.generation,
      since: this.arrivals.get(recordId) ?? this.now(),
      ready: false,
      inFlight: false,
      token: randomBytes(24).toString('hex'),
      settings: { enabled: false, text: '', delaySeconds: 30 },
      count: 0,
      uncertain: false,
    }
    this.entries.set(key, entry)
    this.sync()
    if (!this.current(entry)) return
    const config = await this.options.settings().catch(() => undefined)
    if (!this.current(entry)) return
    if (!config?.wait.enabled || config.wait.mode !== 'agent' || !this.subscription) {
      this.finish(entry)
      return
    }
    entry.settings = config.wait
    entry.ready = true
    this.syncEntry(entry)
  }
  private arm(entry: Entry, delay: number) {
    if (!this.current(entry) || !entry.ready || entry.uncertain || entry.capped) return
    this.clearTimer(entry)
    const waitMs = Math.max(0, delay)
    entry.nextFireAt = this.now() + waitMs
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      entry.nextFireAt = undefined
      void this.deadline(entry).catch(() => {
        entry.uncertain = true
        this.report('CHANNEL_PROGRESS_REMINDER_UNKNOWN')
      })
    }, waitMs)
    entry.timer.unref?.()
  }
  private job(entry: Entry) {
    const state = this.options.store.snapshot()
    if (
      !this.current(entry) || !this.allowed(state, entry.source) || isReactionEvent(entry.source)
      || channelRuntimeSwitchOwnsFeedback(state, entry.recordId)
    ) return undefined
    const jobs = Object.values(state.jobs).filter(job => job.recordId === entry.recordId)
    if (!jobs.length || jobs.some(job => job.state !== 'running' || !job.sessionId || !job.turnId)) return undefined
    const first = jobs[0]!
    if (isChannelExternalSession(first.sessionId!)) return undefined
    if (isSilentJob(first) || first.terminalDelivery?.outcome?.state === 'completed') return undefined
    if (ConversationStore.logicalSessionFenced(state, first.sessionId!)) return undefined
    if (jobs.some(job => job.sessionId !== first.sessionId || job.turnId !== first.turnId)) return undefined
    const siblings = Object.values(state.jobs).filter(job =>
      job.sessionId === first.sessionId && job.turnId === first.turnId
      && ['running', 'dispatching', 'reconciliation-required'].includes(job.state)
    )
    if (
      siblings.some(job =>
        job.state !== 'running' || !state.inputs[job.recordId]
        || !sameChannelPrincipal(state.inputs[job.recordId]!.input.source.event, entry.source)
      )
    ) return undefined
    const newerOnSession = Object.values(state.jobs).some(job =>
      job.sessionId === first.sessionId && job.recordId !== entry.recordId
      && ['queued', 'dispatching', 'running', 'reconciliation-required'].includes(job.state)
      && (
        job.state === 'dispatching'
        || job.steeredInto === first.turnId && job.state !== 'running'
        || (state.inputs[job.recordId]?.sequence ?? 0) > entry.sequence
      )
    )
    if (newerOnSession) return undefined
    if (first.bindingId && state.bindings[first.bindingId]?.state !== 'active') return undefined
    if (first.bindingId && channelRuntimeSwitchPending(state, first.bindingId)) return undefined
    const takeover = state.liveTakeovers[first.sessionId!]
    if (takeover && !['finished', 'abandoned'].includes(takeover.state)) return undefined
    if (['dispatching', 'unknown'].includes(state.continuations[first.sessionId!]?.intent?.state ?? '')) {
      return undefined
    }
    return first
  }
  private async deadline(entry: Entry) {
    if (!this.current(entry) || !entry.ready || entry.inFlight || entry.capped || entry.uncertain) return
    const maxReminders = entry.settings.maxReminders ?? DEFAULT_MAX_REMINDERS
    if (entry.count >= maxReminders) {
      entry.capped = true
      return
    }
    entry.inFlight = true
    try {
      const state = this.options.store.snapshot()
      if (this.shouldFinish(state, entry)) {
        this.finish(entry)
        return
      }
      const job = this.job(entry)
      if (!job) return
      if (this.hasOutboundInFlight(entry, job)) {
        entry.deferredByOutbound = true
        this.arm(entry, Math.min(OUTBOUND_DEFER_MS, this.repeatDelayMs(entry)))
        return
      }
      const status = await this.options.turnState(job.sessionId!, job.turnId!)
      if (!this.current(entry)) return
      if (status === 'completed' || status === 'failed') {
        this.finish(entry)
        return
      }
      if (status !== 'active') {
        entry.uncertain = true
        this.report('CHANNEL_PROGRESS_TURN_UNKNOWN')
        return
      }
      const currentJob = this.job(entry)
      if (!currentJob || currentJob.sessionId !== job.sessionId || currentJob.turnId !== job.turnId) return
      if (this.hasOutboundInFlight(entry, currentJob)) {
        entry.deferredByOutbound = true
        this.arm(entry, Math.min(OUTBOUND_DEFER_MS, this.repeatDelayMs(entry)))
        return
      }
      const valid = () => {
        const active = this.job(entry)
        return this.current(entry) && active !== undefined && active.sessionId === job.sessionId
          && active.turnId === job.turnId && !this.hasOutboundInFlight(entry, active)
      }
      if (!valid()) return
      const result = await this.options.remind({
        source: entry.source,
        sessionId: job.sessionId!,
        turnId: job.turnId!,
        token: entry.token,
        finishSeconds: entry.settings.finishSeconds ?? DEFAULT_FINISH_SECONDS,
        reminder: entry.count + 1,
      }, valid)
      if (!this.current(entry)) return
      if (result === 'unknown') {
        entry.uncertain = true
        this.report('CHANNEL_PROGRESS_REMINDER_UNKNOWN')
        return
      }
      if (result === 'rejected') {
        this.finish(entry)
        return
      }
      entry.count += 1
      entry.deferredByOutbound = false
      if (entry.count >= maxReminders) {
        entry.capped = true
        return
      }
      this.arm(entry, this.repeatDelayMs(entry))
    } finally {
      entry.inFlight = false
    }
  }
  private sent(event: ChannelSentDelivery) {
    const createdAt = Date.parse(event.createdAt)
    if (!Number.isFinite(createdAt)) return
    for (const entry of [...this.entries.values()]) {
      if (
        !this.current(entry) || !channelProgressTarget(entry.source, event.target)
        || createdAt < entry.since
      ) continue
      const state = this.options.store.snapshot()
      const recordJobs = Object.values(state.jobs).filter(job => job.recordId === entry.recordId)
      const jobs = recordJobs.filter(job => job.sessionId && job.turnId)
      const tracked = this.deliveries.get(event.deliveryId)
      const trackedAuthorized = tracked !== undefined && tracked.generation === entry.generation
        && sameChannelPrincipal(tracked.source, entry.source)
        && event.caller.source === 'cordisx:native-channel' && event.caller.pluginId === 'host-channel-tools'
        && event.caller.generation
          === outboundCallerScope({ source: tracked.source, session: tracked.session, turnId: tracked.turn })
      const matched = trackedAuthorized && (
            jobs.some(job => job.sessionId === tracked.session && job.turnId === tracked.turn)
            || tracked.source.messageId === entry.source.messageId
              && recordJobs.some(job =>
                job.state === 'dispatching' && (job.sessionId === undefined || job.sessionId === tracked.session)
              )
          )
        || jobs.some(job =>
          Object.values(state.jobs).filter(other => other.sessionId === job.sessionId && other.turnId === job.turnId)
            .some(other => {
              const source = state.inputs[other.recordId]?.input.source.event
              return source && sameChannelPrincipal(source, entry.source)
                && event.caller.source === 'cordisx:native-channel'
                && event.caller.pluginId === 'host-channel-tools'
                && event.caller.generation
                  === outboundCallerScope({ source, session: job.sessionId!, turnId: job.turnId! })
            })
        )
      if (matched) this.finish(entry)
    }
  }
  trackDelivery(
    id: string,
    source: ChannelEventRef | undefined,
    session: string | undefined,
    turn: string | undefined,
  ) {
    const generation = this.options.access()?.generation
    if (!source || !session || !turn || !generation || this.deliveries.has(id)) return
    this.deliveries.set(id, { source, session, turn, generation })
    if (this.deliveries.size > 2048) this.deliveries.delete(this.deliveries.keys().next().value!)
  }
  assertCurrent(token: unknown, source: ChannelEventRef | undefined, sessionId: string | undefined) {
    if (typeof token !== 'string' || !source || !sessionId) throw new Error('CHANNEL_PROGRESS_NOTICE_STALE')
    const entry = this.entries.get(scopeKey(source)), job = entry && this.job(entry)
    if (
      !entry || entry.token !== token || !this.current(entry) || job?.sessionId !== sessionId
      || !sameChannelPrincipal(entry.source, source)
    ) {
      throw new Error('CHANNEL_PROGRESS_NOTICE_STALE')
    }
  }
  inputStatus(source: ChannelEventRef, sessionId: string, acknowledge: boolean) {
    const entry = this.entries.get(scopeKey(source))
    const jobs = entry
      && Object.values(this.options.store.snapshot().jobs).filter(job => job.recordId === entry.recordId)
    // The native caller may acknowledge before dispatch's promise has committed its running state.
    const job = entry
      && (this.job(entry) ?? (jobs?.length === 1 && jobs[0]?.state === 'dispatching' ? jobs[0] : undefined))
    if (
      !entry || !this.current(entry) || !job || job.sessionId !== undefined && job.sessionId !== sessionId
      || entry.source.messageId !== source.messageId || !sameChannelPrincipal(entry.source, source)
    ) {
      return { status: 'ok', acknowledgment: 'not-monitored', consumption: 'unconfirmed' }
    }
    if (acknowledge) {
      const firstAck = !entry.acknowledged
      entry.acknowledged = true
      this.clearAckTimer(entry)
      if (
        firstAck && entry.ready && entry.activeSince !== undefined && !entry.inFlight && !entry.capped
        && !entry.uncertain && entry.count === 0 && entry.nextFireAt !== undefined
      ) {
        const minFireAt = this.now() + this.ackGraceMs(entry)
        if (entry.nextFireAt < minFireAt) this.arm(entry, minFireAt - this.now())
      }
    }
    return {
      status: 'ok',
      acknowledgment: entry.acknowledged ? 'agent-acknowledged' : 'awaiting-agent',
      consumption: entry.acknowledged ? 'acknowledged-by-caller' : 'unconfirmed',
      overdue: entry.ackOverdue === true && !entry.acknowledged,
      elapsedMs: Math.max(0, this.now() - entry.since),
    }
  }
  dispose() {
    this.disposed = true
    this.options.signal.removeEventListener('abort', this.onAbort)
    this.subscription?.remove()
    this.arrivals.clear()
    this.latest.clear()
    this.deliveries.clear()
    this.inFlightOutbounds.clear()
    this.clearEntries()
  }
}
