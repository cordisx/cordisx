import { permittedTaskBindingSize } from '../platform-turn-files.js'
import { isSettledDocumentReplacement } from './manager-document-write-settlement.js'
import type { ManagerOwnerOpenFailure } from './manager-renderer-open-failure.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ManagerRendererGatewayProof } from './manager-renderer-gateway.js'
import type { ManagerRendererCommandPeer } from './manager-renderer-peer.js'
import { ManagerRendererWriteLifetimes } from './manager-renderer-write-lifetimes.js'
import { ManagerRendererReadLifetimes } from './manager-renderer-read-lifetimes.js'
import { ManagerBrowserSessionTombstones } from './manager-browser-session-id.js'

/** Private to the owner RPC and sidecar memory. Never serialize to the browser. */
export interface ManagerRendererHandle {
  readonly rendererId: string
  readonly ownerGeneration: string
  readonly grant: string
}

export interface ManagerRendererInvocation {
  readonly gateway: ManagerRendererGatewayProof
  /** This is generated and maintained by the sidecar, not browser input. */
  readonly browserSessionId: string
  readonly handle: ManagerRendererHandle
}

export interface ManagerRendererChannelContext {
  readonly profileId: string
  readonly rendererId: string
  readonly ownerGeneration: string
  readonly signal: AbortSignal
  /** True only after this renderer joined the live lifecycle federation. */
  readonly admitted?: boolean
}

/**
 * `prepare` must validate every untrusted field and capability without doing
 * I/O or changing state. A channel is opt-in and owns its complete projection.
 * No default channels are installed by this module.
 */
export interface ManagerRendererChannel {
  prepare(payload: unknown, context: ManagerRendererChannelContext): {
    readonly mode: 'read' | 'write'
    readonly requiresIdleMutationFence?: true
    /** Owner-validated reads outside the configured Channel graph still drain at retirement. */
    readonly channelConfigurationIndependent?: true
    /** A bounded owner-controlled observation may wait without occupying an ordinary request slot. */
    readonly longLivedRead?: true
    /** Owner-validated identity for coordinating a managed-service authentication action. */
    readonly managedServiceAuthentication?: {
      readonly pluginId: string
      readonly pluginGeneration: string
      readonly serviceId: string
      readonly expectedSequence: number
      readonly action: 'login' | 'logout'
    }
    /** Owner-created account action; callers must reserve its service and renderer cohort. */
    readonly managedServiceAccountToggle?:
      import('./manager-managed-service-account-toggle.js').ManagerManagedServiceAccountToggle
    dispatch(): Promise<unknown>
  }
}

export type ManagerRendererCallResult =
  | { readonly status: 'ok'; readonly value: unknown }
  | { readonly status: 'busy' }
  | { readonly status: 'unavailable' }
  | { readonly status: 'unknown' }

interface Session {
  readonly gateway: ManagerRendererGatewayProof
  readonly browserSessionId: string
  readonly timedBrowserSession: boolean
  readonly handle: ManagerRendererHandle
  readonly controller: AbortController
  readonly timer: ReturnType<typeof setTimeout> | undefined
  peer?: ManagerRendererCommandPeer
  admission?: Promise<boolean>
  admitted?: boolean
  retirement?: Promise<boolean>
  inFlight: number
  lifecycleInFlight: number
  longLivedReads: number
}

const MAX_IN_FLIGHT_CALLS = 32
const MAX_LIFECYCLE_IN_FLIGHT = 8
const MAX_LONG_LIVED_READS = 32
// Match the sidecar's retirement deadline while staying below its client request timeout.
const OPEN_RETIREMENT_WAIT_MS = 15_000

// Only an owner-side channel can mark a bounded rejection as having performed
// no write. The marker never crosses the RPC or browser boundary.
const undispatchedWrites = new WeakSet<object>()

export function rejectedUndispatchedRendererWrite(requestId: string, reason: 'busy' | 'unavailable') {
  const result = Object.freeze({
    requestId,
    ok: true,
    value: Object.freeze({ status: 'rejected', reason }),
  })
  undispatchedWrites.add(result)
  return result
}

interface ActiveWriteContext {
  readonly token: symbol
  readonly session: Session
}

function secretEqual(left: unknown, right: string): boolean {
  if (typeof left !== 'string' || !/^[a-f0-9]{64}$/u.test(left)) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function gatewayMatches(left: ManagerRendererGatewayProof, right: ManagerRendererGatewayProof): boolean {
  return left !== null && typeof left === 'object' && left.pid === right.pid
    && left.processStartedAt === right.processStartedAt && secretEqual(left.instanceToken, right.instanceToken)
}

/**
 * Per-owner-generation session authority. The sidecar is the only RPC caller;
 * HTTP handlers must derive browserSessionId and handle from their own session.
 */
export class ManagerRendererSessions {
  private readonly sessions = new Map<string, Session>()
  private readonly usedBrowserSessions: ManagerBrowserSessionTombstones
  private readonly retiredSessions = new Map<
    string,
    { gateway: ManagerRendererGatewayProof; result: Promise<boolean> }
  >()
  private readonly pendingRetirements = new Set<Promise<boolean>>()
  private readonly pendingOpens = new Set<string>()
  private readonly retirementWaiters = new Set<() => void>()
  private readonly channels: ReadonlyMap<string, ManagerRendererChannel>
  private readonly writeLifetimes: ManagerRendererWriteLifetimes
  private readonly readLifetimes: ManagerRendererReadLifetimes
  private disposed = false
  private monitor: ReturnType<typeof setInterval> | undefined
  private monitoring = false
  private mutationFence: symbol | undefined
  private mutationFenceOrigin: symbol | undefined
  private mutationsFenced = false
  private mutationUncertain = false
  private retirementUncertain = false
  private writesInFlight = 0
  private admissionsInFlight = 0
  private readonly writeWaiters = new Set<() => void>()
  private readonly writeContext = new AsyncLocalStorage<ActiveWriteContext>()
  private readonly activeWrites = new Map<symbol, Session>()

  constructor(
    private readonly input: {
      readonly profileId: string
      readonly ownerGeneration: string
      readonly ownerCurrent: () => boolean
      readonly authenticateGateway: (proof: ManagerRendererGatewayProof) => Promise<boolean>
      /** Wait for owner resources and profile fences belonging to this exact renderer. */
      readonly waitForRetirement?: (rendererId: string) => Promise<boolean>
      /** Shared with owner resources so their locks outlive a dispatched write. */
      readonly writeLifetimes?: ManagerRendererWriteLifetimes
      /** Shared with owner resources so their locks outlive a dispatched read. */
      readonly readLifetimes?: ManagerRendererReadLifetimes
      readonly channels?: ReadonlyMap<string, ManagerRendererChannel>
      /** The owner alone may enable a lifecycle participant and its admission. */
      readonly participant?: {
        readonly create: (input: {
          readonly gateway: ManagerRendererGatewayProof
          readonly browserSessionId: string
          readonly handle: ManagerRendererHandle
        }) => ManagerRendererCommandPeer
        readonly attach: (peer: ManagerRendererCommandPeer) => Promise<void>
      }
      readonly maxSessions?: number
      /** A service-owned browser is retired by the gateway, disconnect, or explicit revocation. */
      readonly sessionLifetimeMs?: number | null
      readonly monitorIntervalMs?: number
      readonly now?: () => number
    },
  ) {
    // Copy the allowlist: a later mutation cannot silently add authority.
    this.channels = new Map(input.channels)
    this.writeLifetimes = input.writeLifetimes ?? new ManagerRendererWriteLifetimes()
    this.readLifetimes = input.readLifetimes ?? new ManagerRendererReadLifetimes()
    this.usedBrowserSessions = new ManagerBrowserSessionTombstones(input.now)
  }

  private alive(): boolean {
    try {
      return !this.disposed && this.input.ownerCurrent()
    } catch {
      return false
    }
  }

  /** Only names are projected; owner-side dispatch remains the authority. */
  channelNames(): readonly string[] {
    return [...this.channels.keys()].filter(name => name !== 'manager-bootstrap')
  }

  commandsAvailable(): boolean {
    return this.input.participant !== undefined
  }

  /** Owner-only check before a sidecar action can discard a renderer's drafts. */
  hasLiveRenderers(): boolean {
    // A waiting open may become a peer after retirement, so it also needs coordination.
    return this.pendingRetirements.size > 0 || this.pendingOpens.size > 0 || this.retirementUncertain
      || [...this.sessions.values()].some(session => this.current(session))
  }

  /** Owner-only check: a bootstrapped peer is not necessarily admitted. */
  hasAdmittedPeer(peer: ManagerRendererCommandPeer): boolean {
    const session = this.sessions.get(peer.identity.rendererId)
    return session !== undefined && session.peer === peer && session.admitted === true
      && !peer.closed && this.current(session)
  }

  mutationAvailability(): 'available' | 'busy' | 'unavailable' {
    if (!this.alive() || this.mutationsFenced || this.mutationUncertain || this.retirementUncertain) {
      return 'unavailable'
    }
    if (this.pendingRetirements.size > 0) return 'busy'
    return this.mutationFence === undefined ? 'available' : 'busy'
  }

  private retire(session: Session): Promise<boolean> {
    if (session.retirement) return session.retirement
    if (this.sessions.get(session.handle.rendererId) !== session) return Promise.resolve(true)
    this.sessions.delete(session.handle.rendererId)
    clearTimeout(session.timer)
    session.controller.abort()
    let finish!: (result: boolean) => void
    const retirement = new Promise<boolean>(resolve => {
      finish = resolve
    })
    session.retirement = retirement
    this.pendingRetirements.add(retirement)
    this.retiredSessions.set(session.browserSessionId, { gateway: session.gateway, result: retirement })
    const writes = this.writeLifetimes.retire(session.handle.rendererId)
    const reads = this.readLifetimes.retire(session.handle.rendererId)
    try {
      session.peer?.close()
      const resources = Promise.resolve().then(async () =>
        this.input.waitForRetirement ? await this.input.waitForRetirement(session.handle.rendererId) : true
      )
      void Promise.all([writes, reads, resources]).then(
        ([settled, , released]) => finish(settled && released),
        () => finish(false),
      )
    } catch {
      finish(false)
    }
    void retirement.then(result => {
      this.pendingRetirements.delete(retirement)
      if (
        result && session.timedBrowserSession
        && this.retiredSessions.get(session.browserSessionId)?.result === retirement
      ) {
        this.retiredSessions.delete(session.browserSessionId)
      }
      if (!result) {
        this.retirementUncertain = true
        this.fenceMutations()
      }
      for (const notify of this.retirementWaiters) notify()
    })
    // Losing the writer while its handoff is reserved cannot leave peers
    // active or wait for another writer's timeout before closing the gate.
    if (
      !this.mutationsFenced && this.mutationFenceOrigin !== undefined
      && this.activeWrites.get(this.mutationFenceOrigin) === session
    ) this.fenceMutations()
    if (this.sessions.size === 0 && this.monitor !== undefined) {
      clearInterval(this.monitor)
      this.monitor = undefined
    }
    return session.retirement
  }

  private retireGateway(gateway: ManagerRendererGatewayProof): void {
    for (const session of this.sessions.values()) {
      if (gatewayMatches(gateway, session.gateway)) this.retire(session)
    }
  }

  private startMonitor(): void {
    if (this.monitor !== undefined) return
    this.monitor = setInterval(() => {
      if (this.monitoring) return
      this.monitoring = true
      void (async () => {
        if (!this.alive()) {
          for (const session of this.sessions.values()) this.retire(session)
          return
        }
        const gateways = new Map<string, ManagerRendererGatewayProof>()
        for (const session of this.sessions.values()) gateways.set(session.gateway.instanceToken, session.gateway)
        for (const gateway of gateways.values()) {
          if (!await this.authenticated(gateway)) this.retireGateway(gateway)
        }
      })().finally(() => {
        this.monitoring = false
      })
    }, Math.max(100, this.input.monitorIntervalMs ?? 10_000))
    this.monitor.unref()
  }

  private async authenticated(proof: ManagerRendererGatewayProof): Promise<boolean> {
    try {
      return this.alive() && await this.input.authenticateGateway(proof) && this.alive()
    } catch {
      return false
    }
  }

  async open(
    gateway: ManagerRendererGatewayProof,
    browserSessionId: string,
  ): Promise<ManagerRendererHandle | undefined> {
    const result = await this.openResult(gateway, browserSessionId)
    return typeof result === 'string' ? undefined : result
  }

  private openFenceFailure(): ManagerOwnerOpenFailure | undefined {
    if (this.mutationUncertain) return 'write-unconfirmed'
    if (this.retirementUncertain) return 'retirement-unconfirmed'
    if (this.mutationsFenced) return 'mutation-fenced'
    if (this.mutationFence !== undefined) return 'mutation-reserved'
    return undefined
  }

  async openResult(
    gateway: ManagerRendererGatewayProof,
    browserSessionId: string,
  ): Promise<ManagerRendererHandle | ManagerOwnerOpenFailure> {
    if (typeof browserSessionId !== 'string' || !/^[a-f0-9]{64}$/u.test(browserSessionId)) {
      return 'browser-identity-invalid'
    }
    if (!await this.authenticated(gateway)) return this.alive() ? 'gateway-unconfirmed' : 'owner-unavailable'
    if (this.pendingOpens.has(browserSessionId)) return 'open-in-flight'
    const denial = () =>
      this.openFenceFailure() ?? this.usedBrowserSessions.openFailure(gateway, browserSessionId)
        ?? (this.sessions.size >= (this.input.maxSessions ?? 16) ? 'renderer-capacity' : undefined)
    if (this.pendingRetirements.size > 0) {
      const blocked = denial()
      if (blocked) return blocked
      if (this.pendingOpens.size >= Math.min(this.input.maxSessions ?? 16, 16)) return 'pending-open-capacity'
      this.pendingOpens.add(browserSessionId)
      try {
        const deadline = performance.now() + OPEN_RETIREMENT_WAIT_MS
        // Another peer can begin retiring during gateway reauthentication. Keep the same
        // bounded admission slot and deadline; never admit across an unfinished retirement.
        while (this.pendingRetirements.size > 0) {
          const remaining = Math.ceil(deadline - performance.now())
          if (remaining < 100 || !await this.waitForRetirements(remaining)) {
            return this.alive() ? this.openFenceFailure() ?? 'retirement-pending' : 'owner-unavailable'
          }
          if (!await this.authenticated(gateway)) return this.alive() ? 'gateway-unconfirmed' : 'owner-unavailable'
          const blocked = denial()
          if (blocked) return blocked
        }
      } finally {
        this.pendingOpens.delete(browserSessionId)
      }
    }
    // From the final synchronous checks through allocation, no competing open can claim the same ID.
    const blocked = denial()
    if (blocked) return blocked
    if (!this.usedBrowserSessions.consume(gateway, browserSessionId)) {
      return this.usedBrowserSessions.openFailure(gateway, browserSessionId) ?? 'browser-identity-invalid'
    }
    const handle: ManagerRendererHandle = {
      rendererId: randomBytes(32).toString('hex'),
      ownerGeneration: this.input.ownerGeneration,
      grant: randomBytes(32).toString('hex'),
    }
    const controller = new AbortController()
    const lifetime = this.input.sessionLifetimeMs === null
      ? undefined
      : Math.max(1, Math.min(this.input.sessionLifetimeMs ?? 8 * 60 * 60 * 1000, 8 * 60 * 60 * 1000))
    let session: Session
    const timer = lifetime === undefined ? undefined : setTimeout(() => this.retire(session), lifetime)
    timer?.unref()
    session = {
      gateway: { ...gateway },
      browserSessionId,
      timedBrowserSession: this.usedBrowserSessions.isTimed(gateway, browserSessionId),
      handle,
      controller,
      timer,
      inFlight: 0,
      lifecycleInFlight: 0,
      longLivedReads: 0,
    }
    this.sessions.set(handle.rendererId, session)
    if (this.input.participant !== undefined) {
      try {
        const peer = this.input.participant.create({ gateway: session.gateway, browserSessionId, handle })
        if (
          peer.closed || peer.sessionId !== browserSessionId || peer.identity.rendererId !== handle.rendererId
          || peer.identity.pid !== gateway.pid || peer.identity.processStartedAt !== gateway.processStartedAt
          || peer.scope.profileId !== this.input.profileId || peer.scope.generation !== this.input.ownerGeneration
        ) {
          peer.close()
          throw new Error('renderer-peer-unavailable')
        }
        session.peer = peer
        peer.onDisconnect(() => this.retire(session))
      } catch {
        this.retire(session)
        return 'peer-unavailable'
      }
    }
    this.startMonitor()
    return { ...handle }
  }

  /** Begin federation only after the browser has started polling for synchronize. */
  async admit(invocation: ManagerRendererInvocation): Promise<ManagerRendererCallResult> {
    const session = this.lookup(invocation)
    const peer = session?.peer
    const participant = this.input.participant
    if (!session || !peer || !participant || peer.closed || !this.admissionAvailable(session)) {
      return { status: 'unavailable' }
    }
    if (session.lifecycleInFlight >= MAX_LIFECYCLE_IN_FLIGHT) return { status: 'busy' }
    session.lifecycleInFlight++
    this.admissionsInFlight++
    try {
      if (!await this.authenticated(session.gateway) || !this.admissionAvailable(session) || peer.closed) {
        return { status: 'unavailable' }
      }
      session.admission ??= Promise.resolve().then(() => participant.attach(peer)).then(() => true).catch(() => {
        peer.close()
        return false
      })
      const attached = await session.admission
      if (!attached || !this.admissionAvailable(session) || peer.closed || !await this.authenticated(session.gateway)) {
        peer.close()
        return { status: 'unavailable' }
      }
      if (!this.admissionAvailable(session)) {
        peer.close()
        return { status: 'unavailable' }
      }
      session.admitted = true
      return { status: 'ok', value: { admitted: true } }
    } finally {
      session.lifecycleInFlight--
      this.admissionsInFlight--
      for (const notify of this.writeWaiters) notify()
    }
  }

  private admissionAvailable(session: Session): boolean {
    return this.current(session) && !this.mutationsFenced && !this.mutationUncertain
      && this.mutationFence === undefined && !this.retirementUncertain && this.pendingRetirements.size === 0
  }

  /** One owner command may be handed to this session at most once. */
  async poll(invocation: ManagerRendererInvocation, timeoutMs: number): Promise<ManagerRendererCallResult> {
    const session = this.lookup(invocation)
    const peer = session?.peer
    if (!session || !peer || peer.closed || !this.current(session)) return { status: 'unavailable' }
    if (session.lifecycleInFlight >= MAX_LIFECYCLE_IN_FLIGHT) return { status: 'busy' }
    session.lifecycleInFlight++
    let offered = false
    try {
      if (!await this.authenticated(session.gateway) || !this.current(session) || peer.closed) {
        return { status: 'unavailable' }
      }
      const command = await peer.next({ signal: session.controller.signal, timeoutMs })
      offered = command !== undefined
      if (!this.current(session) || peer.closed || !await this.authenticated(session.gateway)) {
        if (offered) peer.close()
        return { status: offered ? 'unknown' : 'unavailable' }
      }
      if (!this.current(session)) {
        if (offered) peer.close()
        return { status: offered ? 'unknown' : 'unavailable' }
      }
      return { status: 'ok', value: { command: command ?? null } }
    } catch (error) {
      // A command may have been offered; never replay it after transport loss.
      if (offered) peer.close()
      if (
        !offered && error instanceof Error && error.message === 'renderer-command-poll-in-progress'
        && this.current(session) && !peer.closed
      ) {
        return { status: 'busy' }
      }
      return { status: offered ? 'unknown' : 'unavailable' }
    } finally {
      session.lifecycleInFlight--
    }
  }

  /** Acknowledgements are consumed once and never automatically retried. */
  async acknowledge(invocation: ManagerRendererInvocation, receipt: unknown): Promise<ManagerRendererCallResult> {
    const session = this.lookup(invocation)
    const peer = session?.peer
    if (!session || !peer || peer.closed || !this.current(session)) return { status: 'unavailable' }
    if (session.lifecycleInFlight >= MAX_LIFECYCLE_IN_FLIGHT) return { status: 'busy' }
    session.lifecycleInFlight++
    let consumed = false
    try {
      if (!await this.authenticated(session.gateway) || !this.current(session) || peer.closed) {
        return { status: 'unavailable' }
      }
      const encoded = JSON.stringify(receipt)
      if (encoded === undefined || Buffer.byteLength(encoded) > 196 * 1024) return { status: 'unavailable' }
      consumed = peer.acknowledge(receipt)
      if (!consumed) return { status: 'unavailable' }
      if (!this.current(session) || peer.closed || !await this.authenticated(session.gateway)) {
        return { status: 'unknown' }
      }
      return this.current(session) ? { status: 'ok', value: { accepted: true } } : { status: 'unknown' }
    } catch {
      return { status: consumed ? 'unknown' : 'unavailable' }
    } finally {
      session.lifecycleInFlight--
    }
  }

  private lookup(invocation: ManagerRendererInvocation): Session | undefined {
    const handle = invocation?.handle
    if (!handle || typeof handle.rendererId !== 'string') return undefined
    const session = this.sessions.get(handle.rendererId)
    if (
      !session || invocation.browserSessionId !== session.browserSessionId
      || handle.ownerGeneration !== session.handle.ownerGeneration || !secretEqual(handle.grant, session.handle.grant)
      || !gatewayMatches(invocation.gateway, session.gateway)
    ) return undefined
    return session
  }

  private current(session: Session): boolean {
    return this.alive() && !session.controller.signal.aborted
      && this.sessions.get(session.handle.rendererId) === session
  }

  private currentWrite(origin: ActiveWriteContext): boolean {
    return this.activeWrites.get(origin.token) === origin.session && this.current(origin.session)
      && (this.input.participant === undefined
        || origin.session.admitted === true && origin.session.peer !== undefined && !origin.session.peer.closed)
  }

  async call(
    invocation: ManagerRendererInvocation,
    channel: string,
    payload: unknown,
  ): Promise<ManagerRendererCallResult> {
    const unavailable: ManagerRendererCallResult = { status: 'unavailable' }
    const session = this.lookup(invocation)
    if (!session || !this.current(session)) return unavailable
    const target = typeof channel === 'string' ? this.channels.get(channel) : undefined
    if (!target) return unavailable
    if (session.inFlight >= MAX_IN_FLIGHT_CALLS) return { status: 'busy' }
    session.inFlight++
    let dispatched: 'read' | 'write' | undefined
    let trackedWrite = false
    let write: ActiveWriteContext | undefined
    let finishWrite: ((confirmedDocumentReplacement?: boolean) => void) | undefined
    let confirmedDocumentReplacement = false
    let finishRead: (() => void) | undefined
    let longLivedRead = false
    const unknown = (): ManagerRendererCallResult => {
      this.mutationUncertain = true
      this.fenceMutations()
      return { status: 'unknown' }
    }
    try {
      if (!await this.authenticated(session.gateway)) {
        this.retireGateway(session.gateway)
        return unavailable
      }
      if (!this.current(session)) return unavailable
      const encoded = JSON.stringify(payload)
      if (encoded === undefined) return unavailable
      const bytes = Buffer.byteLength(encoded)
      if (
        channel === 'platform-tasks' && typeof payload === 'string'
          ? !permittedTaskBindingSize(payload, bytes, 256 * 1024)
          : bytes > 256 * 1024
      ) return unavailable
      const prepared = target.prepare(payload, {
        profileId: this.input.profileId,
        rendererId: session.handle.rendererId,
        ownerGeneration: this.input.ownerGeneration,
        signal: session.controller.signal,
        admitted: session.admitted === true && session.peer !== undefined && !session.peer.closed,
      })
      if (prepared.mode !== 'read' && prepared.mode !== 'write') return unavailable
      if (prepared.longLivedRead) {
        if (prepared.mode !== 'read') return unavailable
        if (session.longLivedReads >= MAX_LONG_LIVED_READS) return { status: 'busy' }
        session.inFlight--
        session.longLivedReads++
        longLivedRead = true
      }
      if (prepared.mode === 'write' || prepared.requiresIdleMutationFence) {
        if (
          this.mutationsFenced || this.mutationUncertain || this.mutationFence !== undefined
          || this.retirementUncertain || this.pendingRetirements.size > 0
        ) return unavailable
      }
      if (prepared.mode === 'write') {
        finishWrite = this.writeLifetimes.begin(session.handle.rendererId)
        if (!finishWrite) return unavailable
        this.writesInFlight++
        trackedWrite = true
        write = { token: Symbol('manager-write'), session }
        this.activeWrites.set(write.token, session)
      } else {
        finishRead = this.readLifetimes.begin(
          session.handle.rendererId,
          prepared.channelConfigurationIndependent === true,
        )
        if (!finishRead) return unavailable
      }
      dispatched = prepared.mode
      const value = write
        ? await this.writeContext.run(write, async () => await prepared.dispatch())
        : await prepared.dispatch()
      if (write && value !== null && typeof value === 'object' && undispatchedWrites.has(value)) {
        // A failed cleanup still closes the fence, but cannot turn a proven
        // undispatched operation into a possibly committed write. The sidecar
        // separately checks whether its browser session can receive the reply.
        if (this.mutationFenceOrigin === write.token) this.fenceMutations()
        if (!await this.authenticated(session.gateway)) {
          this.retireGateway(session.gateway)
          return unavailable
        }
        return { status: 'ok', value }
      }
      // A caller must settle its reservation before its receipt can be trusted.
      if (write && this.mutationFenceOrigin === write.token) return unknown()
      // A retiring tab cannot receive a document snapshot. A confirmed owner-store CAS
      // still releases its own write lifetime; the next tab reads the committed revision.
      confirmedDocumentReplacement = write !== undefined && channel === 'owner-document'
        && isSettledDocumentReplacement(value)
      const retiredReply = (): ManagerRendererCallResult => {
        if (!write) return unavailable
        return confirmedDocumentReplacement
          ? { status: 'unknown' }
          : unknown()
      }
      if (!this.current(session)) return retiredReply()
      if (!await this.authenticated(session.gateway)) {
        this.retireGateway(session.gateway)
        return dispatched === 'write' ? unknown() : unavailable
      }
      if (!this.current(session)) return retiredReply()
      return { status: 'ok', value }
    } catch {
      // An in-flight write can have committed even if its result was lost.
      return dispatched === 'write' ? unknown() : unavailable
    } finally {
      if (trackedWrite) {
        if (write) this.activeWrites.delete(write.token)
        this.writesInFlight--
        for (const notify of this.writeWaiters) notify()
        finishWrite?.(confirmedDocumentReplacement)
      }
      finishRead?.()
      if (longLivedRead) session.longLivedReads--
      else session.inFlight--
    }
  }

  /**
   * Freeze new Manager writes and admissions before a profile owner drains its
   * other writers and consumers. This does not itself cover non-Manager paths.
   */
  async suspendMutations(timeoutMs = 15_000): Promise<{ isCurrent(): boolean; release(): boolean; fence(): void }> {
    if (this.writeContext.getStore() !== undefined) throw new Error('renderer-mutation-fence-unavailable')
    return await this.reserveMutationFence(timeoutMs)
  }

  /**
   * Freeze other Manager writes and opens while the authenticated originating
   * write remains live to receive its result. This is not a reader, lifecycle,
   * or cross-client barrier; an integrating owner must supply those fences.
   */
  async suspendMutationsForCurrentWrite(timeoutMs = 15_000): Promise<{
    readonly rendererId: string
    isCurrent(): boolean
    release(): boolean
    fence(): void
  }> {
    const origin = this.writeContext.getStore()
    if (!origin || !this.currentWrite(origin)) {
      throw new Error('renderer-mutation-fence-unavailable')
    }
    const fence = await this.reserveMutationFence(timeoutMs, origin)
    return { rendererId: origin.session.handle.rendererId, ...fence }
  }

  /** Keep the originating Manager write alive while fencing every other writer and admission. */
  async suspendMutationsForLifecycle(timeoutMs = 15_000): Promise<{
    isCurrent(): boolean
    release(): boolean
    fence(): void
  }> {
    return this.writeContext.getStore() === undefined
      ? await this.suspendMutations(timeoutMs)
      : await this.suspendMutationsForCurrentWrite(timeoutMs)
  }

  private async reserveMutationFence(
    timeoutMs: number,
    origin?: ActiveWriteContext,
  ): Promise<{ isCurrent(): boolean; release(): boolean; fence(): void }> {
    if (
      !this.alive() || this.mutationsFenced || this.mutationUncertain || this.mutationFence !== undefined
      || this.retirementUncertain || this.pendingRetirements.size > 0
      || origin !== undefined && (this.writeContext.getStore() !== origin || !this.currentWrite(origin))
      || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000
    ) throw new Error('renderer-mutation-fence-unavailable')
    const reservation = Symbol('manager-mutation-fence')
    this.mutationFence = reservation
    this.mutationFenceOrigin = origin?.token
    const expectedWrites = origin === undefined ? 0 : 1
    const drained = await this.waitForQuiescence(timeoutMs, expectedWrites)
    const retired = drained && await this.waitForRetirements(timeoutMs)
    if (
      !drained || !retired || !this.alive() || this.mutationsFenced || this.mutationUncertain
      || this.mutationFence !== reservation || this.retirementUncertain || this.pendingRetirements.size > 0
      || this.writesInFlight !== expectedWrites || this.admissionsInFlight !== 0
      || origin !== undefined && !this.currentWrite(origin)
    ) {
      this.fenceMutations()
      throw new Error('renderer-mutation-fence-unavailable')
    }
    let ended = false
    const current = () =>
      !ended && this.alive() && !this.mutationsFenced && !this.mutationUncertain && this.mutationFence === reservation
      && !this.retirementUncertain && this.pendingRetirements.size === 0 && this.writesInFlight === expectedWrites
      && this.admissionsInFlight === 0
      && (origin === undefined || this.currentWrite(origin))
    return {
      isCurrent: current,
      release: () => {
        if (ended) return false
        if (!current()) {
          ended = true
          this.fenceMutations()
          return false
        }
        ended = true
        this.mutationFence = undefined
        this.mutationFenceOrigin = undefined
        return true
      },
      fence: () => {
        if (ended) return
        ended = true
        this.fenceMutations()
      },
    }
  }

  private async waitForQuiescence(timeoutMs: number, expectedWrites: number): Promise<boolean> {
    if (this.writesInFlight < expectedWrites) return false
    if (this.writesInFlight === expectedWrites && this.admissionsInFlight === 0) return true
    return await new Promise(resolve => {
      const finish = (value: boolean) => {
        clearTimeout(timer)
        this.writeWaiters.delete(check)
        resolve(value)
      }
      const check = () => {
        if (
          this.disposed || this.mutationsFenced || this.mutationUncertain || this.writesInFlight < expectedWrites
          || this.writesInFlight === expectedWrites && this.admissionsInFlight === 0
        ) {
          finish(
            !this.disposed && !this.mutationsFenced && !this.mutationUncertain
              && this.writesInFlight === expectedWrites && this.admissionsInFlight === 0,
          )
        }
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref()
      this.writeWaiters.add(check)
      check()
    })
  }

  /** Wait for all peer-specific resource and profile-fence release receipts. */
  async waitForRetirements(timeoutMs = 15_000): Promise<boolean> {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) return false
    if (this.disposed || this.mutationsFenced || this.mutationUncertain || this.retirementUncertain) return false
    if (this.pendingRetirements.size === 0) return true
    return await new Promise(resolve => {
      const finish = (value: boolean) => {
        clearTimeout(timer)
        this.retirementWaiters.delete(check)
        resolve(value)
      }
      const check = () => {
        if (
          this.disposed || this.mutationsFenced || this.mutationUncertain || this.retirementUncertain
          || this.pendingRetirements.size === 0
        ) {
          finish(
            !this.disposed && !this.mutationsFenced && !this.mutationUncertain && !this.retirementUncertain
              && this.pendingRetirements.size === 0,
          )
        }
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref()
      this.retirementWaiters.add(check)
      check()
    })
  }

  private fenceMutations(): void {
    this.mutationsFenced = true
    for (const session of this.sessions.values()) this.retire(session)
    for (const notify of this.writeWaiters) notify()
    for (const notify of this.retirementWaiters) notify()
  }

  async close(invocation: ManagerRendererInvocation): Promise<boolean> {
    const session = this.lookup(invocation)
    if (!session) return false
    // Retire before the asynchronous gateway check so in-flight work is fenced
    // immediately; an invalid caller cannot pass lookup without the private grant.
    const retired = this.retire(session)
    return await this.authenticated(session.gateway) && await retired
  }

  /** Retire a browser session even when its open request is still in flight. */
  async revoke(gateway: ManagerRendererGatewayProof, browserSessionId: string): Promise<boolean> {
    if (
      typeof browserSessionId !== 'string' || !/^[a-f0-9]{64}$/u.test(browserSessionId)
      || !await this.authenticated(gateway)
    ) return false
    // Tombstone before walking live sessions, so an overlapping open cannot
    // create a renderer after this revocation. The finite cap fails closed.
    if (!this.usedBrowserSessions.revoke(gateway, browserSessionId)) return false
    for (const session of this.sessions.values()) {
      if (session.browserSessionId === browserSessionId && gatewayMatches(gateway, session.gateway)) {
        this.retire(session)
      }
    }
    const retired = this.retiredSessions.get(browserSessionId)
    if (!retired) return true
    return gatewayMatches(gateway, retired.gateway) && await retired.result
  }

  dispose(): void {
    this.disposed = true
    for (const session of this.sessions.values()) this.retire(session)
    for (const notify of this.writeWaiters) notify()
    for (const notify of this.retirementWaiters) notify()
  }
}
