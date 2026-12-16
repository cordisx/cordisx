import { createContext, useContext, useId } from 'react'
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'
import { HostIcon } from './HostIcon.js'

interface NavTreeGroupState {
  readonly expanded: boolean
}

const NavTreeGroupContext = createContext<NavTreeGroupState | null>(null)

export interface NavTreeProps extends HTMLAttributes<HTMLDivElement> {
  readonly children?: ReactNode
}

/** Universal Host collapsible directory tree container shared by Settings and plugin sidebars. */
export function NavTree({ className, children, ...props }: NavTreeProps) {
  return (
    <div {...props} className={['cxh-nav-tree', className].filter(Boolean).join(' ')}>
      {children}
    </div>
  )
}

export interface NavTreeGroupProps extends Omit<HTMLAttributes<HTMLDivElement>, 'id'> {
  readonly id: string
  readonly label: ReactNode
  readonly icon?: ReactNode
  readonly expanded: boolean
  readonly onExpandedChange: (expanded: boolean) => void
  readonly active?: boolean
  readonly actions?: ReactNode
  readonly toggleLabel?: string
  readonly children?: ReactNode
}

/** Collapsible directory tree group row: [16x16 icon] [label] [trailing chevron > / v] + indented children. */
export function NavTreeGroup({
  id,
  label,
  icon,
  expanded,
  onExpandedChange,
  active,
  actions,
  toggleLabel,
  className,
  children,
  ...props
}: NavTreeGroupProps) {
  const autoId = useId()
  const childrenId = `cxh-nav-tree-children-${autoId}`
  const accessibleLabel = toggleLabel ?? (typeof label === 'string' ? label : undefined)

  return (
    <div
      {...props}
      className={['cxh-nav-tree-group', className].filter(Boolean).join(' ')}
      role={props.role ?? 'group'}
      aria-label={props['aria-label'] ?? accessibleLabel}
      data-nav-tree-group={id}
      data-expanded={expanded ? 'true' : 'false'}
      data-has-active={active ? 'true' : undefined}
    >
      <div className="cxh-nav-tree-group-header" data-has-actions={actions ? 'true' : undefined}>
        <button
          type="button"
          className="cxh-nav-tree-group-toggle"
          aria-expanded={expanded}
          aria-controls={childrenId}
          data-nav-tree-toggle={id}
          onClick={() => onExpandedChange(!expanded)}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft' && expanded) {
              event.preventDefault()
              onExpandedChange(false)
            } else if (event.key === 'ArrowRight' && !expanded) {
              event.preventDefault()
              onExpandedChange(true)
            }
          }}
        >
          {icon === undefined ? null : (
            <span className="cxh-nav-tree-group-icon" aria-hidden="true">
              {icon}
            </span>
          )}
          <span className="cxh-nav-tree-group-heading">
            <span className="cxh-nav-tree-group-label">{label}</span>
            <span
              className="cxh-nav-tree-chevron"
              data-collapsed={!expanded ? 'true' : undefined}
              aria-hidden="true"
            >
              <HostIcon token="host:chevron-right" surfaceToken="host:chevron-right" size={12} />
            </span>
          </span>
        </button>
        {actions === undefined ? null : (
          <div className="cxh-nav-tree-group-actions">
            {actions}
          </div>
        )}
      </div>
      <div
        id={childrenId}
        className="cxh-nav-tree-collapse"
        aria-hidden={!expanded || undefined}
      >
        <div className="cxh-nav-tree-collapse-inner">
          <div className="cxh-nav-tree-children">
            <NavTreeGroupContext.Provider value={{ expanded }}>
              {children}
            </NavTreeGroupContext.Provider>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface NavTreeItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onSelect'> {
  readonly label: ReactNode
  readonly icon?: ReactNode
  readonly active?: boolean
  readonly trailing?: ReactNode
  readonly onSelect?: () => void
}

/** Indented directory tree destination item with 16x16 icon, label, and monochrome hover/active surface. */
export function NavTreeItem({
  label,
  icon,
  active,
  trailing,
  onSelect,
  onClick,
  className,
  tabIndex,
  ...props
}: NavTreeItemProps) {
  const group = useContext(NavTreeGroupContext)
  const collapsed = group !== null && !group.expanded
  return (
    <button
      {...props}
      type="button"
      className={['cxh-nav-tree-item', className].filter(Boolean).join(' ')}
      tabIndex={tabIndex ?? (collapsed ? -1 : undefined)}
      aria-current={active ? 'page' : props['aria-current']}
      data-active={active ? 'true' : undefined}
      data-tree-collapsed={collapsed ? 'true' : undefined}
      onClick={event => {
        onClick?.(event)
        if (!event.defaultPrevented) onSelect?.()
      }}
    >
      {icon === undefined ? null : (
        <span className="cxh-nav-tree-item-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="cxh-nav-tree-item-label">{label}</span>
      {trailing === undefined ? null : (
        <span className="cxh-nav-tree-item-trailing">
          {trailing}
        </span>
      )}
    </button>
  )
}
