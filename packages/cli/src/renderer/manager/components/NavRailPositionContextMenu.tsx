import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

const VIEWPORT_MARGIN = 8

/** Viewport-clamped context menu for switching the application rail between left, top, and bottom placement. */
export function NavRailPositionContextMenu({
  ownerDocument,
  point,
  position,
  locked = false,
  zh,
  onSelect,
  onClose,
}: {
  readonly ownerDocument: Document
  readonly point: { readonly x: number; readonly y: number }
  readonly position: ManagerNavRailPosition
  readonly locked?: boolean
  readonly zh: boolean
  readonly onSelect: (next: ManagerNavRailPosition) => void
  readonly onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [placement, setPlacement] = useState<'top' | 'bottom'>(position === 'bottom' ? 'top' : 'bottom')
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({
    position: 'fixed',
    left: `${Math.round(point.x)}px`,
    top: `${Math.round(point.y)}px`,
    visibility: 'hidden',
  })

  useLayoutEffect(() => {
    const node = menuRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const node = menuRef.current
    const view = ownerDocument.defaultView
    if (!node || !view) return
    const viewportW = view.innerWidth || 1024
    const viewportH = view.innerHeight || 768
    const menuWidth = Math.max(node.offsetWidth || 196, 172)
    const menuHeight = node.offsetHeight || 148
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(point.x, viewportW - menuWidth - VIEWPORT_MARGIN),
    )
    const opensUpward = position === 'bottom' || point.y + menuHeight + VIEWPORT_MARGIN > viewportH
    const preferredTop = opensUpward ? point.y - menuHeight : point.y
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(preferredTop, viewportH - menuHeight - VIEWPORT_MARGIN),
    )
    setPlacement(opensUpward ? 'top' : 'bottom')
    setPositionStyle({
      position: 'fixed',
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      visibility: 'visible',
    })
  }, [ownerDocument, point.x, point.y, position])

  useEffect(() => {
    const activeItem = menuRef.current?.querySelector<HTMLButtonElement>(
      `button[data-nav-position-option="${position}"]:not(:disabled)`,
    ) ?? menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)')
    activeItem?.focus({ preventScroll: true })
  }, [position])

  useEffect(() => {
    const view = ownerDocument.defaultView
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && !menuRef.current?.contains(target)) {
        onClose()
      }
    }
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && !menuRef.current?.contains(target)) {
        onClose()
      }
    }
    const onViewportChange = () => onClose()
    ownerDocument.addEventListener('keydown', onKeyDown)
    ownerDocument.addEventListener('pointerdown', onPointerDown)
    ownerDocument.addEventListener('contextmenu', onContextMenu, true)
    view?.addEventListener('resize', onViewportChange)
    return () => {
      ownerDocument.removeEventListener('keydown', onKeyDown)
      ownerDocument.removeEventListener('pointerdown', onPointerDown)
      ownerDocument.removeEventListener('contextmenu', onContextMenu, true)
      view?.removeEventListener('resize', onViewportChange)
    }
  }, [onClose, ownerDocument])

  const options: readonly {
    readonly value: ManagerNavRailPosition
    readonly label: string
    readonly icon: 'host:panel-left' | 'host:panel-top' | 'host:panel-bottom'
  }[] = [
    { value: 'left', label: zh ? '放在左侧' : 'Left sidebar', icon: 'host:panel-left' },
    { value: 'top', label: zh ? '放在顶部' : 'Top bar', icon: 'host:panel-top' },
    { value: 'bottom', label: zh ? '放在底部' : 'Bottom bar', icon: 'host:panel-bottom' },
  ]

  const heading = zh ? '导航栏位置' : 'Navigation position'
  const lockedLabel = zh ? '已由平台锁定' : 'Locked by platform'

  return createPortal(
    <div
      ref={menuRef}
      className="cxr-nav-position-menu"
      role="menu"
      aria-label={heading}
      data-nav-position-context-menu="true"
      data-popover-placement={placement}
      style={positionStyle}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const items = [
          ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)')
            ?? []),
        ]
        if (items.length === 0) return
        event.preventDefault()
        const targetIndex = items.indexOf(event.target as HTMLButtonElement)
        const current = targetIndex >= 0
          ? targetIndex
          : items.indexOf(ownerDocument.activeElement as HTMLButtonElement)
        const nextIndex = event.key === 'Home'
          ? 0
          : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowUp'
          ? (current <= 0 ? items.length - 1 : current - 1)
          : (current + 1) % items.length
        items[nextIndex]?.focus()
      }}
    >
      <div className="cxr-nav-position-menu-header">
        <span>{heading}</span>
        {locked ? <span className="cxr-nav-position-menu-lock">{lockedLabel}</span> : null}
      </div>
      <div className="cxr-nav-position-menu-list">
        {options.map(option => {
          const active = position === option.value
          return (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              disabled={locked}
              className="cxr-nav-position-menu-item"
              data-nav-position-option={option.value}
              onClick={() => {
                if (locked) return
                onSelect(option.value)
                onClose()
              }}
            >
              <HostIcon
                token={option.icon}
                surfaceToken={option.icon}
                state={active ? 'active' : 'default'}
                size={16}
              />
              <span className="cxr-nav-position-menu-label">{option.label}</span>
              {active
                ? (
                  <span className="cxr-nav-position-menu-check" aria-hidden="true">
                    <HostIcon token="host:review" surfaceToken="host:review" size={14} />
                  </span>
                )
                : null}
            </button>
          )
        })}
      </div>
    </div>,
    ownerDocument.body,
  )
}
