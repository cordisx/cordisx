import { useLayoutEffect, useRef } from 'react'
import { createBrandMarkElement } from '../../host-ui/BrandMark.js'
import { createSidebarItem, type SidebarItemControl } from '../../host-ui/SidebarItem.js'
import { managerCopy } from '../../ui-copy.js'

/** Sidebar trigger mounted inside the UI Playground shell to toggle Manager. */
export function PlaygroundManagerTrigger({ seat, open, onToggle, locale }: {
  readonly seat: HTMLElement
  readonly open: boolean
  readonly onToggle: () => void
  readonly locale: string
}) {
  const control = useRef<SidebarItemControl | undefined>(undefined)
  const toggle = useRef(onToggle)
  toggle.current = onToggle
  useLayoutEffect(() => {
    const item = createSidebarItem(seat.ownerDocument, {
      id: 'host.manager',
      label: 'CordisX',
      secondary: 'UI Playground',
      iconElement: createBrandMarkElement(seat.ownerDocument, 'cxsi-brand-mark'),
      selected: open,
      onActivate: () => toggle.current(),
    })
    item.primary.dataset.cordisxManagerTrigger = 'true'
    item.primary.setAttribute('aria-label', managerCopy(locale, 'manager.trigger.manage'))
    item.primary.setAttribute('aria-haspopup', 'dialog')
    item.primary.setAttribute('aria-expanded', String(open))
    control.current = item
    seat.replaceChildren(item.element)
    return () => {
      item.element.remove()
      control.current = undefined
    }
  }, [locale, seat])
  useLayoutEffect(() => {
    const item = control.current
    if (item === undefined) return
    item.setSelected(open)
    item.primary.setAttribute('aria-expanded', String(open))
  }, [open])
  return null
}
