import {
  DEFAULT_RESOLVED_STREAM_QUALITY,
  DEFAULT_STREAM_QUALITY_MODE,
  type ResolvedStreamQuality,
  type StreamQualityMode,
} from './screencast-frame-codec.js'

export const ADAPTIVE_NET_PING_INTERVAL_MS = 4_000
export const ADAPTIVE_RTT_EMA_ALPHA = 0.35
export const ADAPTIVE_ACK_EMA_ALPHA = 0.25
export const ADAPTIVE_ACK_STALE_MS = 5_000
export const ADAPTIVE_DROP_WINDOW_MS = 5_000
export const ADAPTIVE_DOWNGRADE_SUSTAIN_MS = 2_500
export const ADAPTIVE_UPGRADE_SUSTAIN_MS = 8_000
export const ADAPTIVE_TIER_COOLDOWN_MS = 6_000

export const ADAPTIVE_SHARP_MAX_RTT_MS = 18
export const ADAPTIVE_SHARP_DOWNGRADE_RTT_MS = 30
export const ADAPTIVE_BALANCED_UPGRADE_MAX_RTT_MS = 50
export const ADAPTIVE_SMOOTH_MIN_RTT_MS = 65

export const ADAPTIVE_SMOOTH_DROP_RATE = 0.10
export const ADAPTIVE_SHARP_DOWNGRADE_DROP_RATE = 0.04
export const ADAPTIVE_BALANCED_UPGRADE_MAX_DROP_RATE = 0.02
export const ADAPTIVE_SHARP_UPGRADE_MAX_DROP_RATE = 0.01

const MAX_VALID_RTT_MS = 30_000
const DROP_BUCKET_MS = 500
const MAX_PENDING_PINGS = 8

export interface AdaptiveQualityConfig {
  readonly initialMode?: StreamQualityMode | undefined
  readonly rttEmaAlpha?: number | undefined
  readonly ackEmaAlpha?: number | undefined
  readonly ackStaleMs?: number | undefined
  readonly dropWindowMs?: number | undefined
  readonly downgradeSustainMs?: number | undefined
  readonly upgradeSustainMs?: number | undefined
  readonly tierChangeCooldownMs?: number | undefined
  readonly sharpMaxRttMs?: number | undefined
  readonly sharpDowngradeRttMs?: number | undefined
  readonly balancedUpgradeMaxRttMs?: number | undefined
  readonly smoothMinRttMs?: number | undefined
  readonly now?: (() => number) | undefined
}

export interface AdaptiveQualitySnapshot {
  readonly qualityMode: StreamQualityMode
  readonly resolvedQuality: ResolvedStreamQuality
  readonly rttMs: number | undefined
  readonly rttEmaMs: number | undefined
  readonly dropRate: number
  readonly hasProbed: boolean
}

export interface AdaptiveQualityEvaluation extends AdaptiveQualitySnapshot {
  readonly changed: boolean
  readonly previousQuality: ResolvedStreamQuality
}

export interface AdaptiveQualityController {
  getSnapshot(now?: number): AdaptiveQualitySnapshot
  setQualityMode(mode: StreamQualityMode, now?: number): AdaptiveQualityEvaluation
  recordNetPong(rttMs: number, now?: number): AdaptiveQualityEvaluation
  recordAckLatency(ackLatencyMs: number, now?: number): AdaptiveQualityEvaluation
  recordFrameSent(now?: number): void
  recordFrameDropped(now?: number): AdaptiveQualityEvaluation
  evaluate(now?: number): AdaptiveQualityEvaluation
  resetRuntimeMetrics(): void
}

interface DropBucket {
  readonly bucketStart: number
  sent: number
  dropped: number
}

function sanitizeLatencyMs(raw: number): number | undefined {
  if (!Number.isFinite(raw) || raw < 0) return undefined
  return Math.min(MAX_VALID_RTT_MS, raw)
}

/**
 * Pure adaptive stream quality state machine with hysteresis and anti-flap cooldown.
 *
 * - On the very first `netPong` in `auto` mode, immediately fast-picks the matching tier
 *   (`<18ms` -> `sharp`, `<=65ms` -> `balanced`, `>65ms` -> `smooth`).
 * - Runtime downgrades react quickly (`~2.5s` sustained RTT spike or drop ratio).
 * - Runtime upgrades require conservative sustained clean conditions (`~8s`) plus a
 *   minimum `6s` cooldown after any tier change, stepping up one tier at a time.
 * - Manual presets (`smooth` / `balanced` / `sharp`) lock `resolvedQuality` while still
 *   tracking `rttMs` and drop telemetry.
 */
export function createAdaptiveQualityController(
  config: AdaptiveQualityConfig = {},
): AdaptiveQualityController {
  const nowFn = config.now ?? (() => Date.now())
  const rttAlpha = config.rttEmaAlpha ?? ADAPTIVE_RTT_EMA_ALPHA
  const ackAlpha = config.ackEmaAlpha ?? ADAPTIVE_ACK_EMA_ALPHA
  const ackStaleMs = config.ackStaleMs ?? ADAPTIVE_ACK_STALE_MS
  const dropWindowMs = config.dropWindowMs ?? ADAPTIVE_DROP_WINDOW_MS
  const downgradeSustainMs = config.downgradeSustainMs ?? ADAPTIVE_DOWNGRADE_SUSTAIN_MS
  const upgradeSustainMs = config.upgradeSustainMs ?? ADAPTIVE_UPGRADE_SUSTAIN_MS
  const tierChangeCooldownMs = config.tierChangeCooldownMs ?? ADAPTIVE_TIER_COOLDOWN_MS
  const sharpMaxRttMs = config.sharpMaxRttMs ?? ADAPTIVE_SHARP_MAX_RTT_MS
  const sharpDowngradeRttMs = config.sharpDowngradeRttMs ?? ADAPTIVE_SHARP_DOWNGRADE_RTT_MS
  const balancedUpgradeMaxRttMs = config.balancedUpgradeMaxRttMs ?? ADAPTIVE_BALANCED_UPGRADE_MAX_RTT_MS
  const smoothMinRttMs = config.smoothMinRttMs ?? ADAPTIVE_SMOOTH_MIN_RTT_MS

  let qualityMode: StreamQualityMode = config.initialMode ?? DEFAULT_STREAM_QUALITY_MODE
  let resolvedQuality: ResolvedStreamQuality = qualityMode === 'auto'
    ? DEFAULT_RESOLVED_STREAM_QUALITY
    : qualityMode
  let hasProbed = false
  let probeRttEmaMs: number | undefined
  let ackLatencyEmaMs: number | undefined
  let lastAckAt = 0
  let lastTierChangeAt = Number.NEGATIVE_INFINITY
  let severeDowngradeSince: number | undefined
  let mildDowngradeSince: number | undefined
  let upgradeSince: number | undefined
  const dropBuckets: DropBucket[] = []

  const clearHysteresisTimers = () => {
    severeDowngradeSince = undefined
    mildDowngradeSince = undefined
    upgradeSince = undefined
  }

  const pruneDropBuckets = (at: number) => {
    const cutoff = at - dropWindowMs
    while (dropBuckets.length > 0 && dropBuckets[0]!.bucketStart + DROP_BUCKET_MS <= cutoff) {
      dropBuckets.shift()
    }
  }

  const recordDropBucketEvent = (at: number, kind: 'sent' | 'dropped') => {
    pruneDropBuckets(at)
    const bucketStart = Math.floor(at / DROP_BUCKET_MS) * DROP_BUCKET_MS
    const last = dropBuckets[dropBuckets.length - 1]
    if (last && last.bucketStart === bucketStart) {
      last[kind] += 1
    } else {
      dropBuckets.push({
        bucketStart,
        sent: kind === 'sent' ? 1 : 0,
        dropped: kind === 'dropped' ? 1 : 0,
      })
    }
  }

  const computeDropRate = (at: number): number => {
    pruneDropBuckets(at)
    let sent = 0
    let dropped = 0
    for (const bucket of dropBuckets) {
      sent += bucket.sent
      dropped += bucket.dropped
    }
    const total = sent + dropped
    return total > 0 ? dropped / total : 0
  }

  const computeEffectiveRttMs = (at: number): number | undefined => {
    const freshAck = ackLatencyEmaMs !== undefined && at - lastAckAt <= ackStaleMs
      ? ackLatencyEmaMs
      : undefined
    if (probeRttEmaMs !== undefined && freshAck !== undefined) {
      return Math.max(probeRttEmaMs, freshAck)
    }
    return probeRttEmaMs ?? freshAck
  }

  const pickFastTier = (rttMs: number, dropRate: number): ResolvedStreamQuality => {
    if (rttMs > smoothMinRttMs || dropRate >= ADAPTIVE_SMOOTH_DROP_RATE) {
      return 'smooth'
    }
    if (rttMs < sharpMaxRttMs && dropRate < ADAPTIVE_SHARP_UPGRADE_MAX_DROP_RATE) {
      return 'sharp'
    }
    return 'balanced'
  }

  const buildSnapshot = (at: number): AdaptiveQualitySnapshot => ({
    qualityMode,
    resolvedQuality,
    rttMs: probeRttEmaMs !== undefined ? Math.round(probeRttEmaMs) : undefined,
    rttEmaMs: probeRttEmaMs,
    dropRate: computeDropRate(at),
    hasProbed,
  })

  const makeEval = (
    at: number,
    previousQuality: ResolvedStreamQuality,
  ): AdaptiveQualityEvaluation => ({
    ...buildSnapshot(at),
    previousQuality,
    changed: resolvedQuality !== previousQuality,
  })

  const applyTierTransition = (next: ResolvedStreamQuality, at: number) => {
    resolvedQuality = next
    lastTierChangeAt = at
    clearHysteresisTimers()
    dropBuckets.length = 0
  }

  const evaluateAt = (at: number): AdaptiveQualityEvaluation => {
    const previousQuality = resolvedQuality
    if (qualityMode !== 'auto') {
      resolvedQuality = qualityMode
      clearHysteresisTimers()
      return makeEval(at, previousQuality)
    }

    const dropRate = computeDropRate(at)
    const effectiveRtt = computeEffectiveRttMs(at)

    // 1. Check severe downgrade (`rttEmaMs > 65 || dropRate >= 0.10` -> `smooth`)
    const severeTriggered = resolvedQuality !== 'smooth'
      && ((effectiveRtt !== undefined && effectiveRtt > smoothMinRttMs) || dropRate >= ADAPTIVE_SMOOTH_DROP_RATE)
    if (severeTriggered) {
      if (severeDowngradeSince === undefined) severeDowngradeSince = at
    } else {
      severeDowngradeSince = undefined
    }

    // 2. Check mild downgrade from `sharp` (`rttEmaMs > 30 || dropRate >= 0.04` -> `balanced`)
    const mildTriggered = resolvedQuality === 'sharp'
      && ((effectiveRtt !== undefined && effectiveRtt > sharpDowngradeRttMs)
        || dropRate >= ADAPTIVE_SHARP_DOWNGRADE_DROP_RATE)
    if (mildTriggered) {
      if (mildDowngradeSince === undefined) mildDowngradeSince = at
    } else {
      mildDowngradeSince = undefined
    }

    if (severeDowngradeSince !== undefined && at - severeDowngradeSince >= downgradeSustainMs) {
      applyTierTransition('smooth', at)
      return makeEval(at, previousQuality)
    }

    if (mildDowngradeSince !== undefined && at - mildDowngradeSince >= downgradeSustainMs) {
      applyTierTransition('balanced', at)
      return makeEval(at, previousQuality)
    }

    // Any active downgrade condition immediately resets upgrade sustain progress.
    if (severeTriggered || mildTriggered) {
      upgradeSince = undefined
      return makeEval(at, previousQuality)
    }

    // 3. Conservative step-up upgrade (`~8s` sustained clean link + `6s` tier-change cooldown)
    let upgradeTarget: ResolvedStreamQuality | undefined
    if (resolvedQuality === 'smooth') {
      if (
        effectiveRtt !== undefined
        && effectiveRtt <= balancedUpgradeMaxRttMs
        && dropRate < ADAPTIVE_BALANCED_UPGRADE_MAX_DROP_RATE
      ) {
        upgradeTarget = 'balanced'
      }
    } else if (resolvedQuality === 'balanced') {
      if (
        effectiveRtt !== undefined
        && effectiveRtt < sharpMaxRttMs
        && dropRate < ADAPTIVE_SHARP_UPGRADE_MAX_DROP_RATE
      ) {
        upgradeTarget = 'sharp'
      }
    }

    if (upgradeTarget) {
      if (upgradeSince === undefined) upgradeSince = at
      const sustainedLongEnough = at - upgradeSince >= upgradeSustainMs
      const cooldownElapsed = at - lastTierChangeAt >= tierChangeCooldownMs
      if (sustainedLongEnough && cooldownElapsed) {
        applyTierTransition(upgradeTarget, at)
      }
    } else {
      upgradeSince = undefined
    }

    return makeEval(at, previousQuality)
  }

  return {
    getSnapshot(now) {
      return buildSnapshot(now ?? nowFn())
    },
    setQualityMode(nextMode, now) {
      const at = now ?? nowFn()
      const previousQuality = resolvedQuality
      qualityMode = nextMode
      clearHysteresisTimers()
      if (nextMode !== 'auto') {
        resolvedQuality = nextMode
        lastTierChangeAt = at
        return makeEval(at, previousQuality)
      }
      if (hasProbed && probeRttEmaMs !== undefined) {
        const effectiveRtt = computeEffectiveRttMs(at) ?? probeRttEmaMs
        const picked = pickFastTier(effectiveRtt, computeDropRate(at))
        resolvedQuality = picked
        lastTierChangeAt = at
        dropBuckets.length = 0
        return makeEval(at, previousQuality)
      }
      resolvedQuality = DEFAULT_RESOLVED_STREAM_QUALITY
      return makeEval(at, previousQuality)
    },
    recordNetPong(rawRttMs, now) {
      const at = now ?? nowFn()
      const previousQuality = resolvedQuality
      const rttMs = sanitizeLatencyMs(rawRttMs)
      if (rttMs === undefined) {
        return makeEval(at, previousQuality)
      }

      if (!hasProbed) {
        hasProbed = true
        probeRttEmaMs = rttMs
        if (qualityMode === 'auto') {
          const picked = pickFastTier(rttMs, computeDropRate(at))
          applyTierTransition(picked, at)
          return makeEval(at, previousQuality)
        }
        return makeEval(at, previousQuality)
      }

      probeRttEmaMs = probeRttEmaMs === undefined
        ? rttMs
        : rttAlpha * rttMs + (1 - rttAlpha) * probeRttEmaMs
      return evaluateAt(at)
    },
    recordAckLatency(rawAckLatencyMs, now) {
      const at = now ?? nowFn()
      const previousQuality = resolvedQuality
      const latencyMs = sanitizeLatencyMs(rawAckLatencyMs)
      if (latencyMs === undefined) {
        return makeEval(at, previousQuality)
      }
      const isStale = at - lastAckAt > ackStaleMs
      ackLatencyEmaMs = ackLatencyEmaMs === undefined || isStale
        ? latencyMs
        : ackAlpha * latencyMs + (1 - ackAlpha) * ackLatencyEmaMs
      lastAckAt = at
      return evaluateAt(at)
    },
    recordFrameSent(now) {
      const at = now ?? nowFn()
      recordDropBucketEvent(at, 'sent')
    },
    recordFrameDropped(now) {
      const at = now ?? nowFn()
      recordDropBucketEvent(at, 'dropped')
      return evaluateAt(at)
    },
    evaluate(now) {
      return evaluateAt(now ?? nowFn())
    },
    resetRuntimeMetrics() {
      ackLatencyEmaMs = undefined
      lastAckAt = 0
      dropBuckets.length = 0
      clearHysteresisTimers()
    },
  }
}

export interface WsNetPingScheduler {
  start(): void
  sendProbeNow(): void
  handlePong(ts: number): number | undefined
  pause(): void
  resume(): void
  dispose(): void
}

/**
 * Lightweight active WS network probe scheduler:
 * sends an immediate `{ type: 'netPing', ts }` on connect (and on resume),
 * then repeats every `intervalMs` (default `4000ms`) while unpaused.
 */
export function createWsNetPingScheduler(options: {
  readonly sendPing: (ts: number) => void
  readonly intervalMs?: number | undefined
  readonly now?: (() => number) | undefined
}): WsNetPingScheduler {
  const intervalMs = Math.max(50, options.intervalMs ?? ADAPTIVE_NET_PING_INTERVAL_MS)
  const now = options.now ?? (() => Date.now())

  let disposed = false
  let paused = false
  let timer: NodeJS.Timeout | undefined
  let lastHandledTs: number | undefined
  const pendingPings = new Set<number>()

  const clearTimer = () => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const sendProbeNow = () => {
    if (disposed || paused) return
    const ts = now()
    if (pendingPings.size >= MAX_PENDING_PINGS) {
      const oldest = pendingPings.values().next().value
      if (oldest !== undefined) pendingPings.delete(oldest)
    }
    pendingPings.add(ts)
    options.sendPing(ts)
  }

  const ensureInterval = () => {
    if (disposed || paused || timer !== undefined) return
    timer = setInterval(sendProbeNow, intervalMs)
    timer.unref?.()
  }

  return {
    start() {
      if (disposed) return
      paused = false
      sendProbeNow()
      ensureInterval()
    },
    sendProbeNow,
    handlePong(ts) {
      if (disposed || !Number.isFinite(ts)) return undefined
      if (pendingPings.delete(ts)) {
        lastHandledTs = ts
        return Math.max(0, Math.min(MAX_VALID_RTT_MS, now() - ts))
      }
      // Allow single-use synthetic/in-flight pongs within a sane RTT bound without accepting duplicates.
      if (ts === lastHandledTs) return undefined
      const delta = now() - ts
      if (delta >= 0 && delta <= MAX_VALID_RTT_MS) {
        lastHandledTs = ts
        return delta
      }
      return undefined
    },
    pause() {
      paused = true
      clearTimer()
    },
    resume() {
      if (disposed) return
      paused = false
      sendProbeNow()
      ensureInterval()
    },
    dispose() {
      disposed = true
      paused = true
      clearTimer()
      pendingPings.clear()
    },
  }
}
