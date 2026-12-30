import os from 'node:os'

export const DEFAULT_NETWORK_MONITOR_INTERVAL_MS = 4_000

export type NetworkInterfacesMap = NodeJS.Dict<readonly os.NetworkInterfaceInfo[]>
export type NetworkInterfacesReader = () => NetworkInterfacesMap

export interface MeshNetworkChangeMonitorOptions {
  readonly intervalMs?: number
  readonly getNetworkInterfaces?: NetworkInterfacesReader
  readonly onNetworkChanged: (previousFingerprint: string, nextFingerprint: string) => void
}

function isLinkLocalNoise(family: string, address: string): boolean {
  const lower = address.toLowerCase()
  if (family === 'IPv6' || family === '6') {
    return lower.startsWith('fe80:')
  }
  if (family === 'IPv4' || family === '4') {
    return lower.startsWith('169.254.')
  }
  return false
}

/**
 * Compute a stable sorted fingerprint of non-internal IPv4/IPv6 network addresses
 * keyed by interface name, family, and address while filtering link-local churn.
 */
export function computeNetworkInterfaceFingerprint(interfaces: NetworkInterfacesMap): string {
  const entries = new Set<string>()
  for (const [ifaceName, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue
    for (const addr of addrs) {
      if (addr.internal || !addr.address) continue
      const rawFamily = String(addr.family)
      const family = rawFamily === '4' ? 'IPv4' : rawFamily === '6' ? 'IPv6' : rawFamily
      if (isLinkLocalNoise(family, addr.address)) continue
      entries.add(`${ifaceName}|${family}|${addr.address}`)
    }
  }
  return [...entries].sort().join(',')
}

/**
 * Lightweight `.unref()`'d OS network-interface fingerprint watcher.
 * Detects Wi-Fi/Ethernet/VPN transitions via `os.networkInterfaces()` and notifies
 * callers immediately so stale fallback endpoints can be invalidated and re-probed.
 */
export class MeshNetworkChangeMonitor {
  readonly intervalMs: number
  private readonly getNetworkInterfaces: NetworkInterfacesReader
  private readonly onNetworkChanged: (previousFingerprint: string, nextFingerprint: string) => void
  private timer: ReturnType<typeof setInterval> | undefined
  private lastFingerprint: string | undefined
  private running = false

  constructor(options: MeshNetworkChangeMonitorOptions) {
    this.intervalMs = Math.max(50, options.intervalMs ?? DEFAULT_NETWORK_MONITOR_INTERVAL_MS)
    this.getNetworkInterfaces = options.getNetworkInterfaces ?? os.networkInterfaces
    this.onNetworkChanged = options.onNetworkChanged
  }

  get currentFingerprint(): string | undefined {
    return this.lastFingerprint
  }

  get isRunning(): boolean {
    return this.running
  }

  private readFingerprint(): string {
    try {
      return computeNetworkInterfaceFingerprint(this.getNetworkInterfaces())
    } catch {
      return this.lastFingerprint ?? ''
    }
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.lastFingerprint = this.readFingerprint()
    this.timer = setInterval(() => {
      this.checkNow()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  checkNow(): boolean {
    const next = this.readFingerprint()
    if (this.lastFingerprint === undefined) {
      this.lastFingerprint = next
      return false
    }
    if (next === this.lastFingerprint) {
      return false
    }
    const previous = this.lastFingerprint
    this.lastFingerprint = next
    try {
      this.onNetworkChanged(previous, next)
    } catch {
      // Keep the monitor loop alive if a listener fails.
    }
    return true
  }

  stop(): void {
    this.running = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}
