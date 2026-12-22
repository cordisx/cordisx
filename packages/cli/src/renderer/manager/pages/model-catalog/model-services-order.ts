export const MODEL_SERVICES_ORDER_STORAGE_KEY = 'cordisx.manager.modelServicesOrder.v1'

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function resolveStorage(win: Window | null | undefined): StorageLike | undefined {
  try {
    return win?.localStorage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined)
  } catch {
    return undefined
  }
}

export function readSavedModelServicesOrder(win?: Window | null): readonly string[] {
  const storage = resolveStorage(win)
  if (!storage) return []
  try {
    const raw = storage.getItem(MODEL_SERVICES_ORDER_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        result.push(item)
      }
    }
    return result
  } catch {
    return []
  }
}

export function writeSavedModelServicesOrder(
  win: Window | null | undefined,
  keys: readonly string[],
): void {
  const storage = resolveStorage(win)
  if (!storage) return
  try {
    if (keys.length === 0) {
      storage.removeItem(MODEL_SERVICES_ORDER_STORAGE_KEY)
    } else {
      storage.setItem(MODEL_SERVICES_ORDER_STORAGE_KEY, JSON.stringify(keys))
    }
  } catch {
    // Ignore storage quota or private browsing failures.
  }
}

export function clearSavedModelServicesOrder(win?: Window | null): void {
  const storage = resolveStorage(win)
  if (!storage) return
  try {
    storage.removeItem(MODEL_SERVICES_ORDER_STORAGE_KEY)
  } catch {
    // Ignore storage errors.
  }
}

export function applySavedModelServicesOrder<T extends { readonly orderKey: string }>(
  items: readonly T[],
  savedOrder: readonly string[],
): readonly T[] {
  if (savedOrder.length === 0 || items.length <= 1) return items
  const rank = new Map<string, number>()
  savedOrder.forEach((key, index) => rank.set(key, index))
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      savedIndex: rank.get(item.orderKey) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.savedIndex - b.savedIndex || a.originalIndex - b.originalIndex)
    .map(entry => entry.item)
}

export function reorderOrderKeys(
  currentKeys: readonly string[],
  sourceKey: string,
  targetKey: string,
  position: 'before' | 'after',
): readonly string[] {
  if (sourceKey === targetKey) return currentKeys
  const sourceIdx = currentKeys.indexOf(sourceKey)
  const targetIdx = currentKeys.indexOf(targetKey)
  if (sourceIdx < 0 || targetIdx < 0) return currentKeys
  const next = currentKeys.filter(key => key !== sourceKey)
  const newTargetIdx = next.indexOf(targetKey)
  const insertAt = position === 'before' ? newTargetIdx : newTargetIdx + 1
  next.splice(insertAt, 0, sourceKey)
  return next
}

export function moveOrderKeyByDelta(
  currentKeys: readonly string[],
  key: string,
  delta: -1 | 1,
): readonly string[] {
  const index = currentKeys.indexOf(key)
  if (index < 0) return currentKeys
  const nextIndex = index + delta
  if (nextIndex < 0 || nextIndex >= currentKeys.length) return currentKeys
  const next = [...currentKeys]
  const [moved] = next.splice(index, 1)
  next.splice(nextIndex, 0, moved!)
  return next
}
