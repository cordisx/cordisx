import type { MeshDesiredStateDiffEntry } from '../../../mesh/desired-state-types.js'
import type { MeshNodeDescriptor } from '../../../mesh/protocol-v1.js'
import type { MeshDeviceKind } from '../../../mesh/topology-types.js'
import type { MeshCopyKey } from '../mesh-copy.js'

export function parseHlcTimestampMs(hlc: string | undefined): number | undefined {
  if (!hlc) return undefined
  const prefix = hlc.split(':', 1)[0]
  if (!prefix || !/^\d{13}$/u.test(prefix)) return undefined
  const ms = Number.parseInt(prefix, 10)
  return Number.isFinite(ms) ? ms : undefined
}

export function formatRelativeTime(ms: number | undefined, zh: boolean): string {
  if (!ms || !Number.isFinite(ms)) return zh ? '未知' : 'Unknown'
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1_000))
  if (diffSec < 15) return zh ? '刚刚' : 'Just now'
  if (diffSec < 60) return zh ? `${diffSec} 秒前` : `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return zh ? `${diffDay} 天前` : `${diffDay}d ago`
}

export function formatDiffValue(value: unknown): string {
  if (value === undefined) return '∅'
  if (typeof value === 'string') return value.length > 48 ? `"${value.slice(0, 45)}…"` : `"${value}"`
  const serialized = JSON.stringify(value)
  return serialized.length > 64 ? `${serialized.slice(0, 61)}…` : serialized
}

export function meshHealthTone(health: MeshNodeDescriptor['health']): 'success' | 'warning' | 'danger' | 'primary' {
  if (health === 'healthy') return 'success'
  if (health === 'offline') return 'danger'
  if (health === 'reconciling') return 'primary'
  return 'warning'
}

export function meshHealthDotColor(health: MeshNodeDescriptor['health']): string {
  if (health === 'healthy') return 'var(--cx-success, #2ba471)'
  if (health === 'offline') return 'var(--cx-danger, #e34d59)'
  if (health === 'reconciling') return 'var(--cx-primary, #3d4755)'
  return 'var(--cx-warning, #ed7b2f)'
}

export function meshHealthCopyKey(health: MeshNodeDescriptor['health']): MeshCopyKey {
  if (health === 'healthy') return 'mesh.peers.online'
  if (health === 'offline') return 'mesh.peers.offline'
  if (health === 'degraded') return 'mesh.peers.degraded'
  if (health === 'draining') return 'mesh.peers.draining'
  return 'mesh.peers.reconciling'
}

export function meshDeviceKindCopyKey(kind: MeshDeviceKind): MeshCopyKey {
  if (kind === 'desktop') return 'mesh.device.desktop'
  if (kind === 'laptop') return 'mesh.device.laptop'
  if (kind === 'server') return 'mesh.device.server'
  if (kind === 'mobile') return 'mesh.device.mobile'
  if (kind === 'browser') return 'mesh.device.browser'
  if (kind === 'remote-desktop') return 'mesh.device.remote-desktop'
  if (kind === 'desktop-session') return 'mesh.device.desktop-session'
  if (kind === 'container') return 'mesh.device.container'
  if (kind === 'sandbox') return 'mesh.device.sandbox'
  if (kind === 'terminal') return 'mesh.device.terminal'
  if (kind === 'simulator') return 'mesh.device.simulator'
  if (kind === 'gateway') return 'mesh.device.gateway'
  return 'mesh.device.other'
}

export function meshDiffActionTone(
  action: MeshDesiredStateDiffEntry['action'],
): 'success' | 'warning' | 'danger' | 'primary' {
  if (action === 'add') return 'success'
  if (action === 'remove') return 'danger'
  if (action === 'update') return 'primary'
  return 'warning'
}
