import { SessionExecutionNotDispatched } from '../launcher/headless-session-policy-fence.js'
import { randomUUID } from 'node:crypto'
import type { CordisXPlatformResult, CordisXSessionProjection } from '../platform-contracts.js'
import type { SessionExecutionReviewAction, SessionExecutionReviewResult } from '../session-execution-review.js'
import type { NativeExecutionChoice } from './local-execution-choices.js'
import type { LocalExecutionPolicy } from './local-execution-policy.js'
import type { CodexAppServerRpc } from './codex-app-server.js'
import { HeadlessSettingsObserver } from '../launcher/headless-settings-observer.js'

type ObservedAction = Exclude<SessionExecutionReviewAction, { readonly kind: 'recover-session-execution-v1' }>

type Offer = {
  readonly actorId: string
  readonly option: NativeExecutionChoice
  readonly threadId: string
  readonly observation: string
  readonly settingsRevision: number
  readonly expires: number
}
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

/** Only the owner proof consumer can enter this method. A task control grant never dispatches a policy write. */
export class LocalSessionExecutionReview {
  private readonly offers = new Map<string, Offer>()
  private readonly writes = new Set<string>()
  private readonly reconnectRequired = new Set<string>()
  private readonly unconfirmed = new Map<string, Pick<Offer, 'settingsRevision' | 'option'>>()
  private readonly actors = new WeakMap<AbortSignal, string>()
  private readonly capabilities = new Map<string, { until: number; probe: Promise<boolean> }>()
  constructor(private readonly rpc: CodexAppServerRpc, private readonly policy: LocalExecutionPolicy) {}

  async available(cwd: string, threadId: string) {
    if (this.reconnectRequired.has(threadId) || this.reconnectRequired.size >= 512) return false
    if (!this.rpc.executionChoices || !this.rpc.subscribeNotifications) return false
    const now = Date.now(), cached = this.capabilities.get(cwd)
    if (cached && cached.until > now) return await cached.probe
    if (this.capabilities.size >= 64) this.capabilities.delete(this.capabilities.keys().next().value!)
    const probe = this.rpc.executionChoices(cwd).then(rows => rows.length > 0, () => false)
    this.capabilities.set(cwd, { until: now + 30_000, probe })
    return await probe
  }

  async run(
    action: ObservedAction,
    current: () => boolean,
    actor: AbortSignal,
    read: () => Promise<CordisXPlatformResult<CordisXSessionProjection>>,
  ): Promise<SessionExecutionReviewResult> {
    const id = action.session.remoteSessionId
    if (this.reconnectRequired.has(id) || this.reconnectRequired.size >= 512) return { status: 'unavailable' }
    if (this.writes.has(id)) return { status: 'changed' }
    const uncertain = this.unconfirmed.get(id)
    if (uncertain) {
      if (!this.policy.confirms(id, uncertain.settingsRevision, uncertain.option)) return { status: 'unconfirmed' }
      this.unconfirmed.delete(id)
    }
    if (action.kind === 'get-session-execution-v1') return await this.dispatch(action, current, actor, read)
    if (this.unconfirmed.size >= 512) return { status: 'unavailable' }
    this.writes.add(id)
    const selected = this.offers.get(action.choice)
    try {
      const result = await this.dispatch(action, current, actor, read)
      if (result.status === 'unconfirmed' && selected) {
        this.unconfirmed.set(id, { settingsRevision: selected.settingsRevision, option: selected.option })
      }
      return result
    } finally {
      this.writes.delete(id)
    }
  }

  private async dispatch(
    action: ObservedAction,
    current: () => boolean,
    actor: AbortSignal,
    read: () => Promise<CordisXPlatformResult<CordisXSessionProjection>>,
  ): Promise<SessionExecutionReviewResult> {
    const actorId = this.actors.get(actor) ?? randomUUID()
    this.actors.set(actor, actorId)
    const threadId = action.session.remoteSessionId
    const active = () => !actor.aborted && current() && this.policy.matches(threadId, action.observationId)
    if (!active() || !this.rpc.executionChoices || !this.rpc.subscribeNotifications) return { status: 'unavailable' }
    const session = await read()
    if (
      !session.ok || !active() || session.value.ref.providerId !== action.session.providerId
      || session.value.ref.remoteSessionId !== threadId || session.value.state !== 'active'
      || session.value.connectionState === 'resume-required'
      || session.value.turns.some(t => t.state === 'unknown')
      || session.value.executionPolicy?.review?.observationId !== action.observationId
    ) return { status: 'changed' }
    const selected = action.kind === 'set-session-execution-v1' ? this.offers.get(action.choice) : undefined
    if (action.kind === 'set-session-execution-v1') {
      if (
        !selected || selected.actorId !== actorId || selected.threadId !== threadId
        || selected.observation !== action.observationId || selected.expires <= Date.now()
      ) return { status: 'changed' }
      this.offers.delete(action.choice)
    }
    let options: readonly NativeExecutionChoice[]
    try {
      options = await this.rpc.executionChoices(session.value.cwd)
    } catch {
      return { status: 'unavailable' }
    }
    if (!active() || !options.length) return { status: 'unavailable' }
    if (action.kind === 'get-session-execution-v1') {
      const settingsRevision = this.policy.settingsRevision(threadId)
      if (settingsRevision === undefined) return { status: 'unavailable' }
      const now = Date.now()
      for (const [id, offer] of this.offers) {
        if (
          offer.expires <= now || (offer.actorId === actorId && offer.threadId === threadId)
          || !this.policy.matches(offer.threadId, offer.observation)
        ) this.offers.delete(id)
      }
      if (this.offers.size + options.length > 512) return { status: 'unavailable' }
      for (const option of options) {
        this.offers.set(option.choice.id, {
          actorId,
          option,
          threadId,
          observation: action.observationId,
          settingsRevision,
          expires: now + 120_000,
        })
      }
      return {
        status: 'ready',
        session: action.session,
        observationId: action.observationId,
        current: session.value.executionPolicy,
        choices: options.map(o =>
          this.policy.confirms(threadId, undefined, o) ? { ...o.choice, selected: true } : o.choice
        ),
      }
    }
    const target = selected!.option
    if (
      !options.some(o =>
        o.profile === target.profile && o.approval === target.approval && o.reviewer === target.reviewer
      )
    ) return { status: 'changed' }
    const expected = this.policy.target(threadId, action.observationId)
    if (!expected || expected.cwd !== session.value.cwd) return { status: 'changed' }
    const observer = new HeadlessSettingsObserver(this.rpc)
    let dispatched = false
    try {
      const revision = observer.revision(threadId)
      await this.rpc.request(
        'thread/settings/update',
        { threadId, permissions: target.profile, approvalPolicy: target.approval, approvalsReviewer: target.reviewer },
        undefined,
        () => {
          if (!active()) {
            return false
          }
          dispatched = true
          return true
        },
      )
      const updated = await observer.wait(threadId, revision)
      if (
        actor.aborted || !current() || updated?.modelProvider !== expected.modelProvider
        || updated.model !== expected.model || updated.cwd !== expected.cwd
        || updated.approvalPolicy !== target.approval || updated.approvalsReviewer !== target.reviewer
        || record(updated.activePermissionProfile)?.id !== target.profile
      ) return { status: 'unconfirmed' }
      const after = await read()
      const applied = after.ok && after.value.executionPolicy
      return {
        status:
          !actor.aborted && current() && this.policy.confirms(threadId, selected!.settingsRevision, target) && applied
            && applied.scope === target.choice.scope && applied.approval === target.choice.approval
            && applied.reviewer === target.choice.reviewer
            ? 'applied-for-next-turn'
            : 'unconfirmed',
      }
    } catch (error) {
      if (error instanceof SessionExecutionNotDispatched && error.reason === 'reconnect') {
        this.reconnectRequired.add(threadId)
        return { status: 'unavailable' }
      }
      return { status: dispatched && !(error instanceof SessionExecutionNotDispatched) ? 'unconfirmed' : 'changed' }
    } finally {
      observer.close()
    }
  }
  clear() {
    this.offers.clear()
    this.writes.clear()
    this.reconnectRequired.clear()
    this.unconfirmed.clear()
    this.capabilities.clear()
  }
}
