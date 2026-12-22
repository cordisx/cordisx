import { type DragEvent, type KeyboardEvent, type ReactNode, useState } from 'react'
import { applySavedModelServicesOrder, moveOrderKeyByDelta, reorderOrderKeys } from './model-services-order.js'

function SixDotGripIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true" focusable="false">
      <circle cx="3.5" cy="2.5" r="1" />
      <circle cx="8.5" cy="2.5" r="1" />
      <circle cx="3.5" cy="6" r="1" />
      <circle cx="8.5" cy="6" r="1" />
      <circle cx="3.5" cy="9.5" r="1" />
      <circle cx="8.5" cy="9.5" r="1" />
    </svg>
  )
}

export type DropPosition = 'before' | 'after'

export function SortableModelServiceItem({
  orderKey,
  enabled,
  zh,
  draggingKey,
  dropTarget,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveByDelta,
  children,
}: {
  readonly orderKey: string
  readonly enabled: boolean
  readonly zh: boolean
  readonly draggingKey: string | undefined
  readonly dropTarget: { readonly key: string; readonly position: DropPosition } | undefined
  readonly onDragStart: (key: string) => void
  readonly onDragOver: (key: string, position: DropPosition) => void
  readonly onDrop: (key: string, position: DropPosition) => void
  readonly onDragEnd: () => void
  readonly onMoveByDelta: (key: string, delta: -1 | 1) => void
  readonly children: ReactNode
}) {
  const isDragging = draggingKey === orderKey
  const dropPosition = dropTarget?.key === orderKey ? dropTarget.position : undefined

  const computePosition = (event: DragEvent<HTMLDivElement>): DropPosition => {
    const rect = event.currentTarget.getBoundingClientRect()
    const midY = rect.top + rect.height / 2
    return event.clientY < midY ? 'before' : 'after'
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!enabled || !event.altKey) return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      onMoveByDelta(orderKey, -1)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      onMoveByDelta(orderKey, 1)
    }
  }

  const gripLabel = zh
    ? '拖动或按 Alt+上下方向键调整顺序'
    : 'Drag or press Alt+Up/Down to reorder'

  return (
    <div
      className="cxms-sortable-item"
      data-sortable-key={orderKey}
      data-dragging={isDragging ? 'true' : undefined}
      data-drop-position={dropPosition}
      onDragOver={event => {
        if (!enabled || !draggingKey || draggingKey === orderKey) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        onDragOver(orderKey, computePosition(event))
      }}
      onDrop={event => {
        if (!enabled || !draggingKey || draggingKey === orderKey) return
        event.preventDefault()
        onDrop(orderKey, computePosition(event))
      }}
    >
      {enabled
        ? (
          <button
            type="button"
            className="cxms-drag-handle"
            draggable
            aria-label={gripLabel}
            title={gripLabel}
            data-drag-handle={orderKey}
            onDragStart={event => {
              event.dataTransfer.effectAllowed = 'move'
              try {
                event.dataTransfer.setData('text/plain', orderKey)
              } catch {
                // Ignore synthetic drag environments.
              }
              onDragStart(orderKey)
            }}
            onDragEnd={onDragEnd}
            onKeyDown={handleKeyDown}
          >
            <SixDotGripIcon />
          </button>
        )
        : null}
      <div className="cxms-sortable-item-body">{children}</div>
    </div>
  )
}

export function SortableModelServicesList({
  items,
  savedOrder,
  enabled,
  zh,
  onCommitOrder,
}: {
  readonly items: readonly { readonly orderKey: string; readonly node: ReactNode }[]
  readonly savedOrder: readonly string[]
  readonly enabled: boolean
  readonly zh: boolean
  readonly onCommitOrder: (next: readonly string[]) => void
}) {
  const [draggingKey, setDraggingKey] = useState<string | undefined>(undefined)
  const [dropTarget, setDropTarget] = useState<{ readonly key: string; readonly position: DropPosition } | undefined>(
    undefined,
  )
  const ordered = applySavedModelServicesOrder(items, savedOrder)
  const currentKeys = ordered.map(item => item.orderKey)
  return (
    <div className="cxms-unified-sortable-list" data-model-services-sortable-list="true">
      {ordered.map(item => (
        <SortableModelServiceItem
          key={item.orderKey}
          orderKey={item.orderKey}
          enabled={enabled}
          zh={zh}
          draggingKey={draggingKey}
          dropTarget={dropTarget}
          onDragStart={key => {
            setDraggingKey(key)
            setDropTarget(undefined)
          }}
          onDragOver={(key, position) => setDropTarget({ key, position })}
          onDrop={(key, position) => {
            if (draggingKey) onCommitOrder(reorderOrderKeys(currentKeys, draggingKey, key, position))
            setDraggingKey(undefined)
            setDropTarget(undefined)
          }}
          onDragEnd={() => {
            setDraggingKey(undefined)
            setDropTarget(undefined)
          }}
          onMoveByDelta={(key, delta) => onCommitOrder(moveOrderKeyByDelta(currentKeys, key, delta))}
        >
          {item.node}
        </SortableModelServiceItem>
      ))}
    </div>
  )
}
