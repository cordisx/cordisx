import { describe, expect, it } from 'vitest'
import { CORDISX_UI_MODULE, cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import {
  closeWorkbenchPane,
  computeDropZoneInRect,
  createSinglePaneLayout,
  equalizeWorkbenchBranch,
  findLeafByItemKey,
  focusWorkbenchPane,
  getWorkbenchFocusedItemKey,
  getWorkbenchOpenItemKeys,
  listWorkbenchLeaves,
  moveOrSwapWorkbenchPane,
  replaceWorkbenchPaneItem,
  resizeWorkbenchBranch,
  sanitizeWorkbenchLayout,
  splitWorkbenchPane,
  toggleMaximizeWorkbenchPane,
} from '../packages/cli/src/renderer/host-ui/split-workbench-model.js'

describe('split-workbench-model', () => {
  it('supports nested horizontal and vertical splits and tracks open/focused keys', () => {
    const initial = createSinglePaneLayout('s1', 'p1')
    expect(getWorkbenchOpenItemKeys(initial)).toEqual(new Set(['s1']))
    expect(getWorkbenchFocusedItemKey(initial)).toBe('s1')

    const splitRight = splitWorkbenchPane(initial, 'p1', 'right', 's2', { newPaneId: 'p2' })
    expect(splitRight.root.kind).toBe('split')
    expect(splitRight.focusedPaneId).toBe('p2')
    expect(getWorkbenchOpenItemKeys(splitRight)).toEqual(new Set(['s1', 's2']))

    // Same-direction sibling insertion keeps a flat 3-child horizontal branch.
    const splitRight3 = splitWorkbenchPane(splitRight, 'p2', 'right', 's3', { newPaneId: 'p3' })
    expect(splitRight3.root.kind).toBe('split')
    if (splitRight3.root.kind === 'split') {
      expect(splitRight3.root.direction).toBe('horizontal')
      expect(splitRight3.root.children).toHaveLength(3)
      const weightSum = splitRight3.root.weights.reduce((a, b) => a + b, 0)
      expect(weightSum).toBeCloseTo(1, 5)
    }

    // Vertical split inside right pane nests cleanly.
    const nested = splitWorkbenchPane(splitRight3, 'p3', 'bottom', 's4', { newPaneId: 'p4' })
    expect(listWorkbenchLeaves(nested.root).map(l => l.itemKey)).toEqual(['s1', 's2', 's3', 's4'])
    expect(nested.focusedPaneId).toBe('p4')
  })

  it('deduplicates already-open items on replace and split, and respects maxPanes', () => {
    let layout = createSinglePaneLayout('s1', 'p1')
    layout = splitWorkbenchPane(layout, 'p1', 'right', 's2', { newPaneId: 'p2' })

    // Replacing p1 with s2 focuses p2 instead of duplicating s2.
    const replaced = replaceWorkbenchPaneItem(layout, 'p1', 's2')
    expect(replaced.focusedPaneId).toBe('p2')
    expect(listWorkbenchLeaves(replaced.root).map(l => l.itemKey)).toEqual(['s1', 's2'])

    // Splitting p1 bottom with already-open s2 moves p2 instead of duplicating it.
    const moved = splitWorkbenchPane(layout, 'p1', 'bottom', 's2')
    expect(listWorkbenchLeaves(moved.root).map(l => l.itemKey)).toEqual(['s1', 's2'])
    expect(moved.root.kind).toBe('split')
    if (moved.root.kind === 'split') {
      expect(moved.root.direction).toBe('vertical')
    }

    // maxPanes cap blocks extra splits.
    const capped = splitWorkbenchPane(layout, 'p2', 'right', 's3', { maxPanes: 2 })
    expect(listWorkbenchLeaves(capped.root)).toHaveLength(2)
  })

  it('swaps on center drop, collapses parent on close, and falls back for last pane', () => {
    let layout = createSinglePaneLayout('s1', 'p1')
    layout = splitWorkbenchPane(layout, 'p1', 'right', 's2', { newPaneId: 'p2' })
    layout = splitWorkbenchPane(layout, 'p2', 'bottom', 's3', { newPaneId: 'p3' })

    const swapped = moveOrSwapWorkbenchPane(layout, 'p1', 'p3', 'center')
    expect(findLeafByItemKey(swapped.root, 's3')?.id).toBe('p1')
    expect(findLeafByItemKey(swapped.root, 's1')?.id).toBe('p3')
    expect(swapped.focusedPaneId).toBe('p3')

    // Closing p3 collapses the right vertical branch back to single leaf p2.
    const afterClose = closeWorkbenchPane(swapped, 'p3')
    expect(afterClose.root.kind).toBe('split')
    if (afterClose.root.kind === 'split') {
      expect(afterClose.root.direction).toBe('horizontal')
      expect(afterClose.root.children.every(c => c.kind === 'leaf')).toBe(true)
    }

    const single = closeWorkbenchPane(afterClose, 'p2')
    expect(single.root.kind).toBe('leaf')
    const fallback = closeWorkbenchPane(single, 'p1', '__create__')
    expect(getWorkbenchFocusedItemKey(fallback)).toBe('__create__')
  })

  it('clamps resize weights while preserving sum and equalizes on demand', () => {
    let layout = createSinglePaneLayout('s1', 'p1')
    layout = splitWorkbenchPane(layout, 'p1', 'right', 's2', { newPaneId: 'p2' })
    const branchId = layout.root.id

    const resized = resizeWorkbenchBranch(layout, branchId, 0, [0.99, 0.01], 0.2)
    expect(resized.root.kind).toBe('split')
    if (resized.root.kind === 'split') {
      expect(resized.root.weights[0]).toBeCloseTo(0.8, 5)
      expect(resized.root.weights[1]).toBeCloseTo(0.2, 5)
    }

    const equalized = equalizeWorkbenchBranch(resized, branchId)
    if (equalized.root.kind === 'split') {
      expect(equalized.root.weights[0]).toBeCloseTo(0.5, 5)
      expect(equalized.root.weights[1]).toBeCloseTo(0.5, 5)
    }

    const maxed = toggleMaximizeWorkbenchPane(equalized, 'p2')
    expect(maxed.maximizedPaneId).toBe('p2')
    const focusedOther = focusWorkbenchPane(maxed, 'p1')
    expect(focusedOther.maximizedPaneId).toBeNull()
  })

  it('hit-tests all 5 drop zones and recovers from malformed persisted layouts', () => {
    const rect = { left: 100, top: 50, width: 400, height: 300 }
    expect(computeDropZoneInRect(rect, 50, 100)).toBeNull()
    expect(computeDropZoneInRect(rect, 120, 200)).toBe('left')
    expect(computeDropZoneInRect(rect, 480, 200)).toBe('right')
    expect(computeDropZoneInRect(rect, 300, 70)).toBe('top')
    expect(computeDropZoneInRect(rect, 300, 330)).toBe('bottom')
    expect(computeDropZoneInRect(rect, 300, 200)).toBe('center')

    const recovered = sanitizeWorkbenchLayout({ root: { kind: 'split', children: [] } }, 'fallback')
    expect(getWorkbenchFocusedItemKey(recovered)).toBe('fallback')

    const valid = sanitizeWorkbenchLayout({
      version: 1,
      focusedPaneId: 'missing',
      maximizedPaneId: 'p2',
      root: {
        kind: 'split',
        id: 'b1',
        direction: 'horizontal',
        weights: [0, -1],
        children: [
          { kind: 'leaf', id: 'p1', itemKey: 'a' },
          { kind: 'leaf', id: 'p2', itemKey: 'b' },
        ],
      },
    }, 'fallback')
    expect(valid.focusedPaneId).toBe('p1')
    expect(valid.maximizedPaneId).toBe('p2')
    expect(valid.root.kind).toBe('split')
    if (valid.root.kind === 'split') {
      expect(valid.root.weights).toEqual([0.5, 0.5])
    }
  })

  it('exports SplitWorkbench from the cordisx/ui virtual module', () => {
    const source = cordisXSharedModuleSource(CORDISX_UI_MODULE)
    expect(source).toContain('export const SplitWorkbench = runtime.ui.SplitWorkbench;')
  })
})
