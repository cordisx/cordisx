import type { CdpTargetInfo } from './types.js'

/**
 * Reconcile a fresh CDP `Target.getTargets` snapshot against a session's remembered target order:
 * - Preserves the exact visual order of already-known `targetId`s across refreshes and `activateTarget` switches
 * - Cleanly removes targets that were closed
 * - Appends newly discovered targets and explicitly newly created (`createTarget`) targets to the bottom
 */
export function reconcileStableTargetOrder(
  previousOrder: readonly string[],
  targets: readonly CdpTargetInfo[],
  appendedTargetIds: readonly string[] = [],
): {
  readonly ordered: readonly CdpTargetInfo[]
  readonly nextOrder: readonly string[]
} {
  const byId = new Map<string, CdpTargetInfo>()
  for (const target of targets) {
    if (!byId.has(target.targetId)) {
      byId.set(target.targetId, target)
    }
  }

  const appendedSet = new Set(appendedTargetIds)
  const ordered: CdpTargetInfo[] = []
  const nextOrder: string[] = []
  const placed = new Set<string>()

  // 1. Preserve all still-live targets in their previously established visual order
  for (const id of previousOrder) {
    if (appendedSet.has(id) || placed.has(id)) continue
    const target = byId.get(id)
    if (!target) continue
    placed.add(id)
    nextOrder.push(id)
    ordered.push(target)
  }

  // 2. Append newly discovered targets (excluding explicitly appended IDs so they land at the very end)
  for (const target of targets) {
    if (placed.has(target.targetId) || appendedSet.has(target.targetId)) continue
    placed.add(target.targetId)
    nextOrder.push(target.targetId)
    ordered.push(target)
  }

  // 3. Append explicitly newly created targets at the very bottom (right above `+ 新建页面`)
  for (const id of appendedTargetIds) {
    if (placed.has(id)) continue
    const target = byId.get(id)
    if (!target) continue
    placed.add(id)
    nextOrder.push(id)
    ordered.push(target)
  }

  return { ordered, nextOrder }
}
