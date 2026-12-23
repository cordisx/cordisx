import { useRef, useState } from 'react'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { HostMenuSurface } from '../../../host-ui/HostMenu.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import type { CatalogFilter } from './CatalogBinding.js'

const filterOptions = [
  { value: 'selectable', icon: 'enable-plugin' },
  { value: 'blocked', icon: 'disable-plugin' },
  { value: 'removed', icon: 'delete' },
] as const

export function CatalogFilterMenu({ label, filters, disabled, copy, onChange }: {
  readonly label: string
  readonly filters: ReadonlySet<CatalogFilter>
  readonly disabled: boolean
  readonly copy: (value: CatalogFilter | 'all') => string
  readonly onChange: (filters: ReadonlySet<CatalogFilter>) => void
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLElement>(null)
  const toggle = (filter: CatalogFilter) => {
    const next = new Set(filters)
    if (next.has(filter)) next.delete(filter)
    else next.add(filter)
    onChange(next)
  }
  return (
    <span ref={anchorRef} className="cxmp-filter-menu-anchor">
      <IconButton
        ref={triggerRef}
        tag="button"
        className="cxmp-filter-trigger"
        icon="settings"
        surfaceToken="host:filter"
        label={label}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-pressed={filters.size > 0}
        onClick={() => setOpen(value => !value)}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          const focusLast = event.key === 'ArrowUp'
          setOpen(true)
          queueMicrotask(() => {
            const items = document.querySelectorAll<HTMLElement>('.cxmp-filter-menu [role^="menuitem"]')
            ;(focusLast ? items.item(items.length - 1) : items.item(0))?.focus()
          })
        }}
      />
      {filters.size > 0 ? <span className="cxmp-filter-indicator" aria-hidden="true" /> : null}
      <HostMenuSurface
        open={open}
        label={label}
        anchorRef={anchorRef}
        returnFocusRef={triggerRef}
        align="end"
        className="cxmp-filter-menu"
        onClose={() => setOpen(false)}
      >
        <button
          type="button"
          className="cxmp-filter-menu-item"
          role="menuitemcheckbox"
          aria-checked={filters.size === 0}
          data-menu-initial="true"
          onClick={() => onChange(new Set())}
        >
          <HostIcon token="models-read" />
          <span>{copy('all')}</span>
          <span className="cxmp-filter-check" aria-hidden="true">{filters.size === 0 ? '✓' : ''}</span>
        </button>
        {filterOptions.map(option => (
          <button
            key={option.value}
            type="button"
            className="cxmp-filter-menu-item"
            role="menuitemcheckbox"
            aria-checked={filters.has(option.value)}
            onClick={() => toggle(option.value)}
          >
            <HostIcon token={option.icon} />
            <span>{copy(option.value)}</span>
            <span className="cxmp-filter-check" aria-hidden="true">
              {filters.has(option.value) ? '✓' : ''}
            </span>
          </button>
        ))}
      </HostMenuSurface>
    </span>
  )
}
