import type { HTMLAttributes, ReactElement, ReactNode } from 'react'
import { Button, type ButtonProps } from 'tdesign-react/es/button/index.js'
import type { ManagerIconToken } from '../icons.js'
import { HostIcon } from './HostIcon.js'

export interface RowActionsProps extends HTMLAttributes<HTMLDivElement> {
  /** Reveal behavior inside a `[data-row-actions-host]` row. Defaults to `'hover'`. */
  readonly reveal?: 'hover' | 'always'
  /** Keep hover-revealed actions visible while a nested menu or popover is open. */
  readonly menuOpen?: boolean
  readonly label?: string
  readonly children: ReactNode
}

/**
 * Shared Host row action bar mirroring `model-catalog`'s compact 28x28 rounded-square
 * action tray. Stops click propagation so clicking an action never triggers parent row navigation.
 */
export function RowActions({
  reveal = 'hover',
  menuOpen = false,
  label,
  className,
  children,
  onClick,
  ...props
}: RowActionsProps) {
  return (
    <div
      {...props}
      role={props.role ?? 'group'}
      aria-label={label}
      className={['cxh-row-actions', className].filter(Boolean).join(' ')}
      data-row-actions="true"
      data-reveal={reveal}
      data-menu-open={menuOpen ? 'true' : undefined}
      onClick={event => {
        event.stopPropagation()
        onClick?.(event)
      }}
    >
      {children}
    </div>
  )
}

export interface RowActionButtonProps
  extends Omit<ButtonProps, 'children' | 'content' | 'icon' | 'shape' | 'title' | 'theme'>
{
  readonly icon?: ManagerIconToken
  readonly surfaceToken?: string
  readonly customIcon?: ReactElement
  readonly label: string
  readonly tooltip?: string
  readonly tone?: 'default' | 'danger' | 'success'
  readonly copied?: boolean
}

/** Uniform 28x28 rounded-square (8px radius) icon action button for use inside `<RowActions>`. */
export function RowActionButton({
  icon,
  surfaceToken,
  customIcon,
  label,
  tooltip,
  tone = 'default',
  copied = false,
  className,
  tag,
  ...props
}: RowActionButtonProps) {
  const renderedIcon = customIcon
    ?? (icon !== undefined
      ? (
        <HostIcon
          token={icon}
          {...(surfaceToken === undefined ? {} : { surfaceToken })}
          size={14}
        />
      )
      : undefined)
  return (
    <Button
      {...props}
      tag={tag ?? 'button'}
      type="button"
      size="small"
      shape="square"
      variant="text"
      theme={tone === 'danger' ? 'danger' : 'default'}
      className={['cxm-manager-icon-action', 'cxr-ui-icon-action', 'cxh-row-action-btn', className]
        .filter(Boolean)
        .join(' ')}
      aria-label={label}
      title={tooltip ?? label}
      data-tone={tone}
      data-copied={copied ? 'true' : undefined}
      {...(renderedIcon === undefined ? {} : { icon: renderedIcon })}
      data-cordisx-no-drag="true"
    />
  )
}
