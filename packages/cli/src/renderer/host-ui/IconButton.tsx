import { forwardRef } from 'react'
import { Button, type ButtonProps } from 'tdesign-react/es/button/index.js'
import { HostIcon } from './HostIcon.js'
import type { ManagerIconToken } from '../icons.js'

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'content' | 'icon' | 'shape' | 'title'> {
  readonly icon: ManagerIconToken
  readonly surfaceToken?: string
  readonly label: string
  readonly description?: string
}

export const IconButton = forwardRef<HTMLElement, IconButtonProps>(function IconButton(
  { icon, surfaceToken, label, description, className, tag, href, ...props },
  ref,
) {
  const selected = props['aria-pressed'] === true
  const title = description === undefined || description === label ? label : `${label} · ${description}`
  return (
    <Button
      {...props}
      tag={tag ?? (href ? 'a' : 'button')}
      {...(href === undefined ? {} : { href })}
      ref={ref}
      type="button"
      shape="square"
      variant="text"
      className={['cxm-manager-icon-action', 'cxr-ui-icon-action', className].filter(Boolean).join(' ')}
      aria-label={label}
      aria-description={description}
      title={title}
      icon={
        <HostIcon
          token={icon}
          {...(surfaceToken === undefined ? {} : { surfaceToken })}
          {...(selected ? { state: 'active' as const } : {})}
        />
      }
      data-cordisx-no-drag="true"
    />
  )
})
