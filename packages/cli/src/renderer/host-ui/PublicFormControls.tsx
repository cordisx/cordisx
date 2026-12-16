import * as React from 'react'
import type { IconButtonProps, InputProps, SwitchProps, TextareaProps } from '../../ui.js'

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

export function IconButton({
  icon,
  label,
  description,
  active,
  tone = 'default',
  size = 'small',
  statusDot,
  className,
  type = 'button',
  title,
  ref,
  ...props
}: IconButtonProps): React.ReactElement {
  const computedTitle = title ?? (description && description !== label ? `${label} · ${description}` : label)
  return (
    <button
      {...props}
      ref={ref}
      type={type}
      className={joinClassName('cxr-ui-icon-action', 'cxr-ui-icon-button', className)}
      aria-label={props['aria-label'] ?? label}
      title={computedTitle}
      data-size={size}
      data-tone={tone}
      data-active={active ? 'true' : undefined}
      data-cordisx-no-drag="true"
    >
      {icon}
      {statusDot === undefined
        ? null
        : <span className="cxr-ui-icon-button__dot" data-status={statusDot} aria-hidden="true" />}
    </button>
  )
}

export function Input({
  size = 'medium',
  prefix,
  suffix,
  className,
  disabled,
  onChange,
  ref,
  ...props
}: InputProps): React.ReactElement {
  return (
    <span
      className={joinClassName('cxr-ui-input', className)}
      data-size={size}
      data-disabled={disabled ? 'true' : undefined}
    >
      {prefix === undefined ? null : <span className="cxr-ui-input__affix">{prefix}</span>}
      <input
        {...props}
        ref={ref}
        disabled={disabled}
        className="cxr-ui-input__inner"
        onChange={event => onChange?.(event.target.value, event)}
      />
      {suffix === undefined ? null : <span className="cxr-ui-input__affix">{suffix}</span>}
    </span>
  )
}

export function Textarea({
  size = 'medium',
  className,
  onChange,
  ref,
  ...props
}: TextareaProps): React.ReactElement {
  return (
    <textarea
      {...props}
      ref={ref}
      className={joinClassName('cxr-ui-textarea', className)}
      data-size={size}
      onChange={event => onChange?.(event.target.value, event)}
    />
  )
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  size = 'medium',
  className,
  type = 'button',
  ...props
}: SwitchProps): React.ReactElement {
  return (
    <button
      {...props}
      type={type}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className={joinClassName('cxr-ui-switch', className)}
      data-checked={checked ? 'true' : 'false'}
      data-size={size}
      onClick={event => {
        props.onClick?.(event)
        if (!event.defaultPrevented && !disabled) {
          onChange(!checked)
        }
      }}
    >
      <span className="cxr-ui-switch__thumb" aria-hidden="true" />
    </button>
  )
}
