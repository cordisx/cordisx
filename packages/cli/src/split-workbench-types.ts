import type * as React from 'react'

export type SplitWorkbenchDirection = 'horizontal' | 'vertical'

export type SplitWorkbenchDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export interface SplitWorkbenchLeafNode {
  readonly kind: 'leaf'
  readonly id: string
  readonly itemKey: string
}

export interface SplitWorkbenchBranchNode {
  readonly kind: 'split'
  readonly id: string
  readonly direction: SplitWorkbenchDirection
  readonly children: readonly SplitWorkbenchNode[]
  readonly weights: readonly number[]
}

export type SplitWorkbenchNode = SplitWorkbenchLeafNode | SplitWorkbenchBranchNode

export interface SplitWorkbenchLayout {
  readonly version: 1
  readonly root: SplitWorkbenchNode
  readonly focusedPaneId: string
  readonly maximizedPaneId?: string | null
}

export interface SplitWorkbenchExternalDrag {
  readonly itemKey: string
  readonly label?: string
  readonly clientX: number
  readonly clientY: number
}

export interface SplitWorkbenchDragHandleProps {
  readonly onPointerDown: (event: React.PointerEvent<HTMLElement>) => void
  readonly 'data-workbench-drag-handle': 'true'
}

export interface SplitWorkbenchPaneRenderProps {
  readonly paneId: string
  readonly itemKey: string
  readonly isFocused: boolean
  readonly isMultiPane: boolean
  readonly isMaximized: boolean
  readonly paneCount: number
  readonly canSplit: boolean
  readonly focusPane: () => void
  readonly splitPane: (direction: SplitWorkbenchDirection, itemKey?: string) => void
  readonly closePane: () => void
  readonly toggleMaximize: () => void
  readonly dragHandleProps: SplitWorkbenchDragHandleProps
}

export interface SplitWorkbenchLabels {
  readonly resize?: string
  readonly dropLeft?: string
  readonly dropRight?: string
  readonly dropTop?: string
  readonly dropBottom?: string
  readonly dropCenter?: string
}

export interface SplitWorkbenchProps {
  readonly layout: SplitWorkbenchLayout
  readonly onLayoutChange: (next: SplitWorkbenchLayout) => void
  readonly renderPane: (props: SplitWorkbenchPaneRenderProps) => React.ReactNode
  readonly createSplitItemKey?: (sourcePaneId: string, direction: SplitWorkbenchDirection) => string
  readonly minPaneWidth?: number
  readonly minPaneHeight?: number
  readonly narrowBreakpoint?: number
  readonly maxPanes?: number
  readonly externalDrag?: SplitWorkbenchExternalDrag | null
  readonly onNarrowModeChange?: (narrow: boolean) => void
  readonly labels?: SplitWorkbenchLabels
  readonly className?: string
}
