import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../../host-theme.js'
import { HostBrandIcon } from '../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import type { ManagerSettingsNavigationItemSnapshot } from '../../manager.js'
import { managerCopy } from '../../ui-copy.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

/** Portal-rendered overflow menu for App Rail items folded into "更多" (More). */
export function AppRailOverflowPopover({
  anchor,
  compact,
  surface,
  navPosition = 'left',
  locale,
  zh,
  items,
  activeApplicationId,
  onSelectItem,
  onCustomize,
  onClose,
}: {
  readonly anchor: HTMLButtonElement
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly navPosition?: ManagerNavRailPosition
  readonly locale: string
  readonly zh: boolean
  readonly items: readonly ManagerSettingsNavigationItemSnapshot[]
  readonly activeApplicationId?: string | undefined
  readonly onSelectItem: (item: ManagerSettingsNavigationItemSnapshot) => void
  readonly onCustomize: () => void
  readonly onClose: (restoreFocus: boolean) => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const opensUpward = surface !== 'pane' && (compact || navPosition === 'bottom')
  const placement = opensUpward
    ? 'top'
    : navPosition === 'top' && surface !== 'pane'
    ? 'bottom'
    : 'right'
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  })

  useLayoutEffect(() => {
    const node = popoverRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const updatePosition = () => {
      const view = anchor.ownerDocument.defaultView
      if (!view) return
      const rect = anchor.getBoundingClientRect()
      const popover = popoverRef.current
      const popWidth = Math.max(popover?.offsetWidth || 200, 180)
      const popHeight = popover?.offsetHeight || 160
      const margin = 8
      const viewportW = view.innerWidth || 1024
      const viewportH = view.innerHeight || 768

      if (opensUpward) {
        const preferredLeft = compact ? rect.left + rect.width / 2 - popWidth / 2 : rect.left
        const left = Math.max(
          margin,
          Math.min(preferredLeft, viewportW - popWidth - margin),
        )
        const bottom = Math.max(
          margin,
          Math.min(viewportH - rect.top + margin, viewportH - popHeight - margin),
        )
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      } else if (navPosition === 'top' && surface !== 'pane') {
        const left = Math.max(
          margin,
          Math.min(rect.left, viewportW - popWidth - margin),
        )
        const top = Math.max(margin, Math.min(rect.bottom + margin, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      } else {
        const left = Math.min(rect.right + margin, viewportW - popWidth - margin)
        const top = Math.max(margin, Math.min(rect.top, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(Math.max(margin, left))}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      }
    }
    updatePosition()
    const view = anchor.ownerDocument.defaultView
    view?.addEventListener('resize', updatePosition)
    return () => view?.removeEventListener('resize', updatePosition)
  }, [anchor, compact, opensUpward, navPosition, surface, items.length])

  useEffect(() => {
    const doc = anchor.ownerDocument
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose(true)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && !popoverRef.current?.contains(target) && !anchor.contains(target)) {
        onClose(false)
      }
    }
    doc.addEventListener('keydown', onKeyDown)
    doc.addEventListener('pointerdown', onPointerDown)
    return () => {
      doc.removeEventListener('keydown', onKeyDown)
      doc.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-application-overflow-popover"
      role="menu"
      aria-label={zh ? '更多应用' : 'More applications'}
      data-application-overflow-popover="true"
      data-popover-placement={placement}
      style={positionStyle}
    >
      <div className="cxr-application-overflow-list">
        {items.map(item => {
          const active = activeApplicationId === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="cxr-application-overflow-item"
              disabled={item.disabled}
              title={item.disabledReason ?? (item.permissionReview
                ? `${item.title} · ${managerCopy(locale, 'permission.review')}`
                : item.title)}
              data-application-id={item.id}
              data-settings-navigation-item={item.id}
              {...(active ? { 'aria-current': 'page' as const } : {})}
              onClick={() => onSelectItem(item)}
            >
              <HostBrandIcon icon={item.icon} state={active ? 'active' : 'default'} />
              <span className="cxr-application-overflow-label">{item.title}</span>
              {item.permissionReview ? <span className="cxr-application-overflow-review" aria-hidden="true" /> : null}
            </button>
          )
        })}
      </div>
      <div className="cxr-application-overflow-divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="cxr-application-overflow-item cxr-application-overflow-customize"
        data-application-overflow-customize="true"
        onClick={onCustomize}
      >
        <HostIcon token="content.palette" surfaceToken="host:palette" size={16} />
        <span className="cxr-application-overflow-label">{zh ? '自定义导航栏…' : 'Customize rail…'}</span>
      </button>
    </div>,
    anchor.ownerDocument.body,
  )
}
