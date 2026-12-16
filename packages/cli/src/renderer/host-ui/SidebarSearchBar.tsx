import { useEffect, useRef } from 'react'
import type { KeyboardEventHandler, RefObject } from 'react'
import { SearchField } from './SearchField.js'

export interface SidebarSearchBarProps {
  readonly open: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly 'aria-label'?: string
  readonly clearLabel?: string
  readonly className?: string
  readonly autoFocus?: boolean
  readonly disabled?: boolean
  readonly restoreFocusRef?: RefObject<HTMLElement | null>
  readonly onKeyDown?: KeyboardEventHandler<HTMLInputElement>
  readonly id?: string
}

/** Collapsible flush 44px sidebar search bar aligned with the sidebar header leading icon. */
export function SidebarSearchBar({
  open,
  onOpenChange,
  value,
  onChange,
  placeholder,
  'aria-label': ariaLabel,
  clearLabel = 'Clear search',
  className,
  autoFocus = true,
  disabled,
  restoreFocusRef,
  onKeyDown,
  id,
}: SidebarSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const wasOpenRef = useRef(open)

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    wasOpenRef.current = open
    if (!justOpened || !autoFocus || disabled) return
    const focusInput = () => inputRef.current?.focus()
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(focusInput)
      return () => cancelAnimationFrame(frame)
    }
    focusInput()
    return undefined
  }, [autoFocus, disabled, open])

  return (
    <div
      id={id}
      className={['cxh-sidebar-search-bar', className].filter(Boolean).join(' ')}
      data-open={open ? 'true' : 'false'}
      aria-hidden={!open || undefined}
      role="search"
    >
      <div className="cxh-sidebar-search-bar__inner">
        <div className="cxh-sidebar-search-bar__row">
          <SearchField
            variant="bar"
            clearable
            clearLabel={clearLabel}
            value={value}
            onChange={onChange}
            placeholder={placeholder}
            aria-label={ariaLabel ?? placeholder?.replace(/…$/u, '')}
            disabled={disabled}
            tabIndex={open ? undefined : -1}
            autoComplete="off"
            spellCheck={false}
            inputRef={inputRef}
            onKeyDown={event => {
              onKeyDown?.(event)
              if (event.defaultPrevented || event.key !== 'Escape') return
              if (value !== '') {
                event.preventDefault()
                event.stopPropagation()
                event.nativeEvent.stopPropagation()
                onChange('')
                return
              }
              if (!open) return
              event.preventDefault()
              event.stopPropagation()
              event.nativeEvent.stopPropagation()
              onOpenChange?.(false)
              if (restoreFocusRef?.current) {
                const target = restoreFocusRef.current
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => target.focus())
                else target.focus()
              }
            }}
          />
        </div>
      </div>
    </div>
  )
}
