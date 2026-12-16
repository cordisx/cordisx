import { useCallback, useRef } from 'react'
import type { InputHTMLAttributes, Ref } from 'react'
import { HostIcon } from './HostIcon.js'

export type SearchFieldVariant = 'ghost' | 'filled' | 'bar' | 'outlined'
export type SearchFieldSize = 'default' | 'compact'

export interface SearchFieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size' | 'type' | 'value'>
{
  readonly value: string
  readonly onChange: (value: string) => void
  readonly variant?: SearchFieldVariant
  readonly size?: SearchFieldSize
  readonly clearLabel?: string
  readonly embedded?: boolean
  readonly clearable?: boolean
  readonly inputRef?: Ref<HTMLInputElement>
}

/** One universal Host search control for toolbars, sidebars, panels, and standalone fields. */
export function SearchField(
  {
    className,
    value,
    onChange,
    variant = 'ghost',
    size = 'default',
    clearLabel = 'Clear search',
    clearable = true,
    embedded,
    inputRef,
    onKeyDown,
    ...props
  }: SearchFieldProps,
) {
  clearLabel = clearLabel.trim() || 'Clear search'
  const localInput = useRef<HTMLInputElement>(null)
  const assignRef = useCallback(
    (node: HTMLInputElement | null) => {
      localInput.current = node
      if (typeof inputRef === 'function') inputRef(node)
      else if (inputRef && typeof inputRef === 'object') {
        ;(inputRef as { current: HTMLInputElement | null }).current = node
      }
    },
    [inputRef],
  )
  const editable = !props.disabled && !props.readOnly
  return (
    <span
      className={['cxh-search-field', className].filter(Boolean).join(' ')}
      data-variant={variant}
      data-size={size}
      data-embedded={embedded ? 'true' : undefined}
      data-disabled={props.disabled ? 'true' : undefined}
      data-clearable={clearable ? 'true' : undefined}
      onClick={event => {
        if ((event.target as Element).closest('button,input') === null) localInput.current?.focus()
      }}
    >
      <span className="cxh-search-icon" aria-hidden="true">
        <HostIcon token="search" />
      </span>
      <input
        {...props}
        ref={assignRef}
        type="search"
        value={value}
        onChange={event => onChange(event.currentTarget.value)}
        onKeyDown={event => {
          onKeyDown?.(event)
          if (clearable && !event.defaultPrevented && event.key === 'Escape' && value !== '' && editable) {
            event.preventDefault()
            event.stopPropagation()
            onChange('')
          }
        }}
      />
      {!clearable || value === '' ? null : (
        <button
          type="button"
          className="cxh-search-clear"
          aria-label={clearLabel}
          title={clearLabel}
          disabled={!editable}
          onClick={() => {
            onChange('')
            localInput.current?.focus()
          }}
        >
          <HostIcon token="close" />
        </button>
      )}
    </span>
  )
}
