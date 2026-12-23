import type {
  SplitWorkbenchBranchNode,
  SplitWorkbenchDirection,
  SplitWorkbenchDropZone,
  SplitWorkbenchLayout,
  SplitWorkbenchLeafNode,
  SplitWorkbenchNode,
} from '../../split-workbench-types.js'

const DEFAULT_MAX_PANES = 8
const DEFAULT_MIN_RATIO = 0.15
const DROP_EDGE_THRESHOLD = 0.26

let idCounter = 0
function nextId(prefix: string): string {
  idCounter = (idCounter + 1) % 1_000_000
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`
}

function normalizeWeights(weights: readonly number[]): number[] {
  const safe = weights.map(w => (typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 1))
  const total = safe.reduce((acc, w) => acc + w, 0)
  if (total <= 0) return safe.map(() => 1 / safe.length)
  return safe.map(w => w / total)
}

export function createSinglePaneLayout(itemKey: string, paneId?: string): SplitWorkbenchLayout {
  const id = paneId?.trim() || nextId('pane')
  return {
    version: 1,
    root: { kind: 'leaf', id, itemKey },
    focusedPaneId: id,
    maximizedPaneId: null,
  }
}

export function listWorkbenchLeaves(node: SplitWorkbenchNode): readonly SplitWorkbenchLeafNode[] {
  if (node.kind === 'leaf') return [node]
  const out: SplitWorkbenchLeafNode[] = []
  for (const child of node.children) {
    out.push(...listWorkbenchLeaves(child))
  }
  return out
}

export function findLeafById(node: SplitWorkbenchNode, paneId: string): SplitWorkbenchLeafNode | undefined {
  if (node.kind === 'leaf') return node.id === paneId ? node : undefined
  for (const child of node.children) {
    const found = findLeafById(child, paneId)
    if (found) return found
  }
  return undefined
}

export function findLeafByItemKey(node: SplitWorkbenchNode, itemKey: string): SplitWorkbenchLeafNode | undefined {
  if (node.kind === 'leaf') return node.itemKey === itemKey ? node : undefined
  for (const child of node.children) {
    const found = findLeafByItemKey(child, itemKey)
    if (found) return found
  }
  return undefined
}

export function getWorkbenchOpenItemKeys(layout: SplitWorkbenchLayout): ReadonlySet<string> {
  return new Set(listWorkbenchLeaves(layout.root).map(leaf => leaf.itemKey))
}

export function getWorkbenchFocusedItemKey(layout: SplitWorkbenchLayout): string | null {
  return findLeafById(layout.root, layout.focusedPaneId)?.itemKey
    ?? listWorkbenchLeaves(layout.root)[0]?.itemKey
    ?? null
}

function mapLeaves(
  node: SplitWorkbenchNode,
  updater: (leaf: SplitWorkbenchLeafNode) => SplitWorkbenchLeafNode,
): SplitWorkbenchNode {
  if (node.kind === 'leaf') return updater(node)
  let changed = false
  const children = node.children.map(child => {
    const next = mapLeaves(child, updater)
    if (next !== child) changed = true
    return next
  })
  return changed ? { ...node, children } : node
}

function removeLeaf(node: SplitWorkbenchNode, paneId: string): SplitWorkbenchNode | null {
  if (node.kind === 'leaf') return node.id === paneId ? null : node
  const nextChildren: SplitWorkbenchNode[] = []
  const nextWeights: number[] = []
  let changed = false
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!
    const nextChild = removeLeaf(child, paneId)
    if (nextChild === null) {
      changed = true
      continue
    }
    if (nextChild !== child) changed = true
    nextChildren.push(nextChild)
    nextWeights.push(node.weights[i] ?? 1)
  }
  if (!changed) return node
  if (nextChildren.length === 0) return null
  if (nextChildren.length === 1) return nextChildren[0]!
  return { ...node, children: nextChildren, weights: normalizeWeights(nextWeights) }
}

function insertSplitAtLeaf(
  node: SplitWorkbenchNode,
  targetPaneId: string,
  direction: SplitWorkbenchDirection,
  insertBefore: boolean,
  newLeaf: SplitWorkbenchLeafNode,
): { readonly node: SplitWorkbenchNode; readonly inserted: boolean } {
  if (node.kind === 'leaf') {
    if (node.id !== targetPaneId) return { node, inserted: false }
    const children = insertBefore ? [newLeaf, node] : [node, newLeaf]
    return {
      inserted: true,
      node: {
        kind: 'split',
        id: nextId('split'),
        direction,
        children,
        weights: [0.5, 0.5],
      },
    }
  }

  const directIdx = node.children.findIndex(c => c.kind === 'leaf' && c.id === targetPaneId)
  if (directIdx !== -1 && node.direction === direction) {
    const currentWeights = normalizeWeights(node.weights)
    const targetWeight = currentWeights[directIdx] ?? (1 / node.children.length)
    const half = targetWeight / 2
    const insertIdx = insertBefore ? directIdx : directIdx + 1
    const children = [...node.children]
    const weights = [...currentWeights]
    weights[directIdx] = half
    children.splice(insertIdx, 0, newLeaf)
    weights.splice(insertIdx, 0, half)
    return {
      inserted: true,
      node: { ...node, children, weights: normalizeWeights(weights) },
    }
  }

  for (let i = 0; i < node.children.length; i += 1) {
    const res = insertSplitAtLeaf(node.children[i]!, targetPaneId, direction, insertBefore, newLeaf)
    if (res.inserted) {
      const children = [...node.children]
      children[i] = res.node
      return { inserted: true, node: { ...node, children } }
    }
  }
  return { node, inserted: false }
}

export function focusWorkbenchPane(layout: SplitWorkbenchLayout, paneId: string): SplitWorkbenchLayout {
  if (layout.focusedPaneId === paneId) return layout
  if (!findLeafById(layout.root, paneId)) return layout
  return {
    ...layout,
    focusedPaneId: paneId,
    ...(layout.maximizedPaneId && layout.maximizedPaneId !== paneId ? { maximizedPaneId: null } : {}),
  }
}

export function replaceWorkbenchPaneItem(
  layout: SplitWorkbenchLayout,
  paneId: string,
  itemKey: string,
  options?: { readonly allowDuplicate?: boolean },
): SplitWorkbenchLayout {
  const existing = findLeafByItemKey(layout.root, itemKey)
  if (!options?.allowDuplicate && existing && existing.id !== paneId) {
    return focusWorkbenchPane(layout, existing.id)
  }
  if (!findLeafById(layout.root, paneId)) return layout
  const nextRoot = mapLeaves(layout.root, leaf => (leaf.id === paneId ? { ...leaf, itemKey } : leaf))
  return { ...layout, root: nextRoot, focusedPaneId: paneId }
}

export function splitWorkbenchPane(
  layout: SplitWorkbenchLayout,
  targetPaneId: string,
  zone: Exclude<SplitWorkbenchDropZone, 'center'>,
  newItemKey: string,
  options?: { readonly maxPanes?: number; readonly newPaneId?: string },
): SplitWorkbenchLayout {
  const direction: SplitWorkbenchDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical'
  const insertBefore = zone === 'left' || zone === 'top'
  const existing = findLeafByItemKey(layout.root, newItemKey)
  if (existing) {
    if (existing.id === targetPaneId) return focusWorkbenchPane(layout, targetPaneId)
    return moveOrSwapWorkbenchPane(layout, existing.id, targetPaneId, zone)
  }

  const leaves = listWorkbenchLeaves(layout.root)
  const maxPanes = options?.maxPanes ?? DEFAULT_MAX_PANES
  if (leaves.length >= maxPanes) return focusWorkbenchPane(layout, targetPaneId)
  if (!findLeafById(layout.root, targetPaneId)) return layout

  const newLeaf: SplitWorkbenchLeafNode = {
    kind: 'leaf',
    id: options?.newPaneId?.trim() || nextId('pane'),
    itemKey: newItemKey,
  }
  const inserted = insertSplitAtLeaf(layout.root, targetPaneId, direction, insertBefore, newLeaf)
  if (!inserted.inserted) return layout
  return {
    version: 1,
    root: inserted.node,
    focusedPaneId: newLeaf.id,
    maximizedPaneId: null,
  }
}

export function moveOrSwapWorkbenchPane(
  layout: SplitWorkbenchLayout,
  sourcePaneId: string,
  targetPaneId: string,
  zone: SplitWorkbenchDropZone,
): SplitWorkbenchLayout {
  if (sourcePaneId === targetPaneId) return focusWorkbenchPane(layout, targetPaneId)
  const source = findLeafById(layout.root, sourcePaneId)
  const target = findLeafById(layout.root, targetPaneId)
  if (!source || !target) return layout

  if (zone === 'center') {
    const nextRoot = mapLeaves(layout.root, leaf => {
      if (leaf.id === sourcePaneId) return { ...leaf, itemKey: target.itemKey }
      if (leaf.id === targetPaneId) return { ...leaf, itemKey: source.itemKey }
      return leaf
    })
    return { ...layout, root: nextRoot, focusedPaneId: targetPaneId }
  }

  const pruned = removeLeaf(layout.root, sourcePaneId)
  if (!pruned) return layout
  const direction: SplitWorkbenchDirection = zone === 'left' || zone === 'right' ? 'horizontal' : 'vertical'
  const insertBefore = zone === 'left' || zone === 'top'
  const inserted = insertSplitAtLeaf(pruned, targetPaneId, direction, insertBefore, source)
  if (!inserted.inserted) return layout
  return {
    version: 1,
    root: inserted.node,
    focusedPaneId: source.id,
    maximizedPaneId: null,
  }
}

export function closeWorkbenchPane(
  layout: SplitWorkbenchLayout,
  paneId: string,
  fallbackItemKey?: string,
): SplitWorkbenchLayout {
  const leaves = listWorkbenchLeaves(layout.root)
  const idx = leaves.findIndex(leaf => leaf.id === paneId)
  if (idx === -1) return layout
  if (leaves.length <= 1) {
    if (fallbackItemKey === undefined || leaves[0]!.itemKey === fallbackItemKey) return layout
    return {
      ...layout,
      root: { ...leaves[0]!, itemKey: fallbackItemKey },
      focusedPaneId: leaves[0]!.id,
      maximizedPaneId: null,
    }
  }
  const nextRoot = removeLeaf(layout.root, paneId)
  if (!nextRoot) return layout
  const remaining = listWorkbenchLeaves(nextRoot)
  const nextFocus = layout.focusedPaneId === paneId
    ? (remaining[Math.min(idx, remaining.length - 1)]?.id ?? remaining[0]!.id)
    : layout.focusedPaneId
  return {
    version: 1,
    root: nextRoot,
    focusedPaneId: nextFocus,
    maximizedPaneId: layout.maximizedPaneId === paneId ? null : (layout.maximizedPaneId ?? null),
  }
}

function updateBranch(
  node: SplitWorkbenchNode,
  branchId: string,
  updater: (branch: SplitWorkbenchBranchNode) => SplitWorkbenchBranchNode,
): SplitWorkbenchNode {
  if (node.kind === 'leaf') return node
  if (node.id === branchId) return updater(node)
  let changed = false
  const children = node.children.map(child => {
    const next = updateBranch(child, branchId, updater)
    if (next !== child) changed = true
    return next
  })
  return changed ? { ...node, children } : node
}

export function resizeWorkbenchBranch(
  layout: SplitWorkbenchLayout,
  branchId: string,
  index: number,
  nextPairWeights: readonly [number, number],
  minRatio = DEFAULT_MIN_RATIO,
): SplitWorkbenchLayout {
  const nextRoot = updateBranch(layout.root, branchId, branch => {
    if (index < 0 || index >= branch.children.length - 1) return branch
    const weights = normalizeWeights(branch.weights)
    const pairSum = (weights[index] ?? 0) + (weights[index + 1] ?? 0)
    if (pairSum <= 0) return branch
    const clampMin = Math.min(Math.max(0.05, minRatio), pairSum / 2)
    const rawA = Number.isFinite(nextPairWeights[0]) ? nextPairWeights[0] : weights[index]!
    const clampedA = Math.min(Math.max(rawA, clampMin), pairSum - clampMin)
    const nextWeights = [...weights]
    nextWeights[index] = clampedA
    nextWeights[index + 1] = pairSum - clampedA
    return { ...branch, weights: normalizeWeights(nextWeights) }
  })
  return nextRoot === layout.root ? layout : { ...layout, root: nextRoot }
}

export function equalizeWorkbenchBranch(layout: SplitWorkbenchLayout, branchId: string): SplitWorkbenchLayout {
  const nextRoot = updateBranch(layout.root, branchId, branch => ({
    ...branch,
    weights: branch.children.map(() => 1 / branch.children.length),
  }))
  return nextRoot === layout.root ? layout : { ...layout, root: nextRoot }
}

export function toggleMaximizeWorkbenchPane(layout: SplitWorkbenchLayout, paneId: string): SplitWorkbenchLayout {
  if (!findLeafById(layout.root, paneId)) return layout
  const nextMaximized = layout.maximizedPaneId === paneId ? null : paneId
  return { ...layout, focusedPaneId: paneId, maximizedPaneId: nextMaximized }
}

export function computeDropZoneInRect(
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  clientX: number,
  clientY: number,
): SplitWorkbenchDropZone | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  const relX = (clientX - rect.left) / rect.width
  const relY = (clientY - rect.top) / rect.height
  if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null

  const distances: { readonly zone: Exclude<SplitWorkbenchDropZone, 'center'>; readonly dist: number }[] = [
    { zone: 'left', dist: relX },
    { zone: 'right', dist: 1 - relX },
    { zone: 'top', dist: relY },
    { zone: 'bottom', dist: 1 - relY },
  ]
  distances.sort((a, b) => a.dist - b.dist)
  const closest = distances[0]!
  return closest.dist <= DROP_EDGE_THRESHOLD ? closest.zone : 'center'
}

export function sanitizeWorkbenchLayout(raw: unknown, fallbackItemKey: string): SplitWorkbenchLayout {
  const seenIds = new Set<string>()
  const sanitizeNode = (input: unknown): SplitWorkbenchNode | null => {
    if (!input || typeof input !== 'object') return null
    const rec = input as Record<string, unknown>
    if (rec.kind === 'leaf') {
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : nextId('pane')
      const itemKey = typeof rec.itemKey === 'string' && rec.itemKey.trim() ? rec.itemKey.trim() : ''
      if (!itemKey || seenIds.has(id)) return null
      seenIds.add(id)
      return { kind: 'leaf', id, itemKey }
    }
    if (rec.kind === 'split') {
      const direction: SplitWorkbenchDirection = rec.direction === 'vertical' ? 'vertical' : 'horizontal'
      const rawChildren = Array.isArray(rec.children) ? rec.children : []
      const rawWeights = Array.isArray(rec.weights) ? rec.weights : []
      const children: SplitWorkbenchNode[] = []
      const weights: number[] = []
      for (let i = 0; i < rawChildren.length; i += 1) {
        const sanitized = sanitizeNode(rawChildren[i])
        if (!sanitized) continue
        children.push(sanitized)
        const w = rawWeights[i]
        weights.push(typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 1)
      }
      if (children.length === 0) return null
      if (children.length === 1) return children[0]!
      const id = typeof rec.id === 'string' && rec.id.trim() && !seenIds.has(rec.id.trim())
        ? rec.id.trim()
        : nextId('split')
      seenIds.add(id)
      return { kind: 'split', id, direction, children, weights: normalizeWeights(weights) }
    }
    return null
  }

  if (!raw || typeof raw !== 'object') return createSinglePaneLayout(fallbackItemKey)
  const rec = raw as Record<string, unknown>
  const root = sanitizeNode(rec.root)
  if (!root) return createSinglePaneLayout(fallbackItemKey)
  const leaves = listWorkbenchLeaves(root)
  if (leaves.length === 0) return createSinglePaneLayout(fallbackItemKey)
  const focusedPaneId = typeof rec.focusedPaneId === 'string' && findLeafById(root, rec.focusedPaneId)
    ? rec.focusedPaneId
    : leaves[0]!.id
  const maximizedPaneId = typeof rec.maximizedPaneId === 'string'
      && leaves.length > 1
      && findLeafById(root, rec.maximizedPaneId)
    ? rec.maximizedPaneId
    : null
  return { version: 1, root, focusedPaneId, maximizedPaneId }
}
