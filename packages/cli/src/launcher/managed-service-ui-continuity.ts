import { isDeepStrictEqual } from 'node:util'
import type { ManagedServiceUICapabilityMutation } from './plugin-lifecycle-model.js'
import type { ManagedServiceNodeActivation } from './managed-service-node-host.js'
import {
  type ManagedServiceUISourceSnapshot,
  observeManagedServiceUISources,
  sameManagedServiceUISources,
} from './managed-service-ui-fence-sources.js'

/** This capture stays inside the owner; it contains private service references and tokens. */
export interface ManagedServiceUIContinuityCapture {
  readonly fence: number
  readonly sources: readonly ManagedServiceUISourceSnapshot[]
  readonly capabilities: readonly ManagedServiceUICapabilityMutation[]
  readonly activations: readonly ManagedServiceNodeActivation[]
  readonly groups?: readonly {
    readonly pluginIds: readonly string[]
    readonly activation: ManagedServiceNodeActivation
  }[]
}

/** Internal durable recovery evidence for the same owner UI fence. */
export interface ManagedServiceUIRecovery {
  readonly stamp: number
  readonly registryEpoch: number
  readonly profileId: string
  readonly runtimeGeneration: string
  readonly plugins: string
}

type Captured = ManagedServiceUIContinuityCapture & {
  readonly routeRevision: number
  readonly pluginRouteRevisions: ReadonlyMap<string, number>
}

function sameInputs(first: Captured, second: Captured): boolean {
  return sameManagedServiceUISources(first.sources, second.sources)
    && isDeepStrictEqual(first.capabilities, second.capabilities)
    && first.routeRevision === second.routeRevision
}

/** Ignore only named replacement owners; retain object and ABA evidence for all other owners. */
function sameUnaffected(first: Captured, second: Captured, affected: ReadonlySet<string>): boolean {
  try {
    const sources = (value: Captured) =>
      value.sources.filter(source => {
        const identity = JSON.parse(source.identity) as unknown
        if (!Array.isArray(identity) || typeof identity[0] !== 'string') throw new Error('invalid source identity')
        return !affected.has(identity[0])
      }).sort((a, b) => a.identity.localeCompare(b.identity))
    const capabilities = (value: Captured) =>
      value.capabilities.filter(item => !affected.has(item.pluginId))
        .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
    const groups = (value: Captured) => {
      if (!value.groups) throw new Error('missing service groups')
      const allIds = value.groups.flatMap(group => group.pluginIds)
      if (new Set(allIds).size !== allIds.length) throw new Error('duplicate service owner')
      const activations = new Set(value.groups.map(group => group.activation))
      if (
        activations.size !== value.groups.length || value.activations.length !== value.groups.length
        || value.activations.some(activation => !activations.has(activation))
      ) throw new Error('invalid service groups')
      for (const source of value.sources) {
        const identity = JSON.parse(source.identity) as unknown
        if (!Array.isArray(identity) || typeof identity[0] !== 'string' || !allIds.includes(identity[0])) {
          throw new Error('unowned service source')
        }
      }
      return value.groups.filter(group => {
        if (!group.pluginIds.length || group.pluginIds.some(id => typeof id !== 'string')) {
          throw new Error('invalid group')
        }
        const changed = group.pluginIds.filter(id => affected.has(id)).length
        if (changed !== 0 && changed !== group.pluginIds.length) throw new Error('mixed service group')
        return changed === 0
      }).sort((a, b) => a.pluginIds.join('\u0000').localeCompare(b.pluginIds.join('\u0000')))
    }
    const leftGroups = groups(first), rightGroups = groups(second)
    const owners = new Set([...first.pluginRouteRevisions.keys(), ...second.pluginRouteRevisions.keys()])
    return sameManagedServiceUISources(sources(first), sources(second))
      && isDeepStrictEqual(capabilities(first), capabilities(second))
      && leftGroups.length === rightGroups.length
      && leftGroups.every((group, index) =>
        group.activation === rightGroups[index]?.activation
        && isDeepStrictEqual(group.pluginIds, rightGroups[index]?.pluginIds)
      )
      && [...owners].every(id =>
        affected.has(id)
        || (first.pluginRouteRevisions.get(id) ?? 0) === (second.pluginRouteRevisions.get(id) ?? 0)
      )
  } catch {
    return false
  }
}

/**
 * Proves that a settled owner transaction retained the exact service sources
 * and capabilities, including during the interval where the ordinary fleet
 * observer is replaced. It does not suspend Manager calls or authorize any
 * mutation; a caller must independently drain affected reads and writes and
 * fence or park subscription results before using the resulting fence.
 */
export class ManagedServiceUIContinuity {
  private reservation: symbol | undefined
  private disposeReservation: (() => boolean) | undefined
  private closed = false
  private routeRevision = 0
  private readonly pluginRouteRevisions = new Map<string, number>()

  constructor(
    private readonly input: {
      readonly capture: () => ManagedServiceUIContinuityCapture | undefined
      /** A failed observer cleanup makes the owner fence unavailable. */
      readonly cleanupFailed: () => void
    },
  ) {}

  /** The owner calls this synchronously before changing its active route map. */
  observeRoutes(
    previous: ReadonlyMap<string, object> | undefined,
    next: ReadonlyMap<string, object> | undefined,
  ): void {
    if (this.closed) return
    const left = previous ?? new Map<string, object>()
    const right = next ?? new Map<string, object>()
    if (left.size === right.size && [...left].every(([key, value]) => right.get(key) === value)) return
    if (this.routeRevision >= Number.MAX_SAFE_INTEGER) {
      try {
        this.input.cleanupFailed()
      } finally {
        this.dispose()
      }
      return
    }
    this.routeRevision++
    for (const key of new Set([...left.keys(), ...right.keys()])) {
      if (left.get(key) === right.get(key)) continue
      const pluginId = key.split('\u0000', 1)[0]!
      const next = (this.pluginRouteRevisions.get(pluginId) ?? 0) + 1
      if (
        !pluginId || !Number.isSafeInteger(next)
        || !this.pluginRouteRevisions.has(pluginId) && this.pluginRouteRevisions.size >= 4_096
      ) {
        try {
          this.input.cleanupFailed()
        } finally {
          this.dispose()
        }
        return
      }
      this.pluginRouteRevisions.set(pluginId, next)
    }
  }

  private capture(): Captured | undefined {
    if (this.closed) return undefined
    try {
      const value = this.input.capture()
      if (
        !value || !Number.isSafeInteger(value.fence) || value.fence < 0 || value.sources.length > 4_096
        || value.capabilities.length > 256 || value.activations.length > 256
        || new Set(value.activations).size !== value.activations.length
      ) return undefined
      return {
        fence: value.fence,
        sources: value.sources.map(source => ({ ...source })),
        capabilities: value.capabilities.map(capability => ({ ...capability })),
        activations: [...value.activations],
        ...(value.groups === undefined ? {} : {
          groups: value.groups.map(group => ({
            pluginIds: [...group.pluginIds],
            activation: group.activation,
          })),
        }),
        routeRevision: this.routeRevision,
        pluginRouteRevisions: new Map(this.pluginRouteRevisions),
      }
    } catch {
      return undefined
    }
  }

  reserve(affectedPluginIds?: readonly string[]): { finish(): number | undefined; cancel(): boolean } {
    if (this.closed || this.reservation) throw new Error('managed-service-continuity-unavailable')
    const affected = affectedPluginIds === undefined ? undefined : new Set(affectedPluginIds)
    if (
      affected && (affected.size === 0 || affected.size !== affectedPluginIds!.length || affected.size > 256
        || [...affected].some(id => !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(id)))
    ) {
      throw new Error('managed-service-continuity-unavailable')
    }
    const token = Symbol('managed-service-ui-continuity')
    this.reservation = token
    const before = this.capture()
    if (!before || this.closed || this.reservation !== token) {
      if (this.reservation === token) this.reservation = undefined
      throw new Error('managed-service-continuity-unavailable')
    }
    let changed = false
    const observed = affected === undefined
      ? before.activations
      : before.groups?.filter(group => group.pluginIds.every(id => !affected.has(id))).map(group => group.activation)
    if (!observed || affected && !sameUnaffected(before, before, affected)) {
      this.reservation = undefined
      throw new Error('managed-service-continuity-unavailable')
    }
    const same = (left: Captured, right: Captured) =>
      affected === undefined
        ? sameInputs(left, right)
        : sameUnaffected(left, right, affected)
    const observation = observeManagedServiceUISources(observed, () => changed = true)
    let stopped = false
    const stop = (): boolean => {
      if (stopped) return false
      stopped = true
      try {
        observation.stop()
        return true
      } catch {
        try {
          this.input.cleanupFailed()
        } catch { /* Cleanup failure remains a failed reservation. */ }
        return false
      }
    }
    const again = this.capture()
    if (
      this.closed || this.reservation !== token || !observation.available || changed || !again
      || again.fence !== before.fence || !same(before, again)
    ) {
      stop()
      if (this.reservation === token) this.reservation = undefined
      throw new Error('managed-service-continuity-unavailable')
    }
    const close = (): boolean => {
      if (this.reservation !== token) return false
      const result = stop()
      if (this.reservation === token) this.reservation = undefined
      this.disposeReservation = undefined
      return result
    }
    this.disposeReservation = close
    return {
      finish: () => {
        if (this.closed || this.reservation !== token) return undefined
        const after = this.capture()
        const retained = !changed && after !== undefined && after.fence > before.fence && same(before, after)
        const released = stop()
        const verified = released ? this.capture() : undefined
        const current = !this.closed && this.reservation === token
        if (current) this.reservation = undefined
        this.disposeReservation = undefined
        return current && retained && !changed && verified && verified.fence === after!.fence
            && same(after!, verified)
          ? verified.fence
          : undefined
      },
      cancel: close,
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.disposeReservation?.()
  }
}
