import { useEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import {
  detectShortcutPlatform,
  formatShortcutLabel,
  formatShortcutTokens,
  normalizeShortcutFromEvent,
  type ShortcutPlatform,
} from '../../shortcuts.js'
import { Popover } from './Popover.js'
import { RowActionButton, RowActions } from './RowActions.js'

export interface ShortcutRecorderProps {
  readonly shortcutId?: string
  readonly value: string
  readonly platform?: ShortcutPlatform
  readonly locale?: string
  readonly label: string
  readonly allowedPresets?: readonly string[]
  readonly restrictToPresets?: boolean
  readonly allowEmpty?: boolean
  readonly customized?: boolean
  readonly disabled?: boolean
  readonly conflictLabels?: readonly string[]
  readonly onChange: (next: string) => void
  readonly onReset?: () => void
}

function KeycapList({
  binding,
  platform,
}: {
  readonly binding: string
  readonly platform: ShortcutPlatform
}) {
  const tokens = formatShortcutTokens(binding, platform)
  if (tokens.length === 0) return null
  return (
    <span className="cxh-shortcut-keycaps" aria-hidden="true">
      {tokens.map((token, index) => (
        <span key={`${token}-${index}`} className="cxh-shortcut-keycap-item">
          {platform === 'other' && index > 0 ? <span className="cxh-shortcut-keycap-plus">+</span> : null}
          <kbd className="cxh-shortcut-kbd">{token}</kbd>
        </span>
      ))}
    </span>
  )
}

/** Shared Host tactile keycap recorder built strictly on Host Popover, RowActions, and TDesign Button primitives. */
export function ShortcutRecorder({
  shortcutId = 'shortcut',
  value,
  platform: providedPlatform,
  locale = 'zh-CN',
  label,
  allowedPresets,
  restrictToPresets = false,
  allowEmpty = false,
  customized = false,
  disabled = false,
  conflictLabels,
  onChange,
  onReset,
}: ShortcutRecorderProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [editing, setEditing] = useState(false)
  const [rejectedHint, setRejectedHint] = useState(false)
  const platform = providedPlatform ?? detectShortcutPlatform(triggerRef.current?.ownerDocument.defaultView?.navigator)

  useEffect(() => {
    if (disabled && editing) setEditing(false)
  }, [disabled, editing])

  useEffect(() => {
    setRejectedHint(false)
  }, [value, editing])

  useEffect(() => {
    if (!editing || disabled) return
    const doc = triggerRef.current?.ownerDocument ?? document
    const isInsideRecorder = (target: EventTarget | null): boolean => {
      const ElementCtor = doc.defaultView?.Element
      if (ElementCtor === undefined || !(target instanceof ElementCtor)) return false
      if (triggerRef.current?.contains(target)) return true
      return target.closest(`[data-shortcut-popover="${shortcutId}"]`) !== null
    }
    const isExternalEditableTarget = (target: EventTarget | null): boolean => {
      const ElementCtor = doc.defaultView?.Element
      if (ElementCtor === undefined || !(target instanceof ElementCtor)) return false
      if (isInsideRecorder(target)) return false
      return target.matches('input, textarea, select, [contenteditable], [contenteditable="true"]')
        || target.closest('[contenteditable="true"]') !== null
    }
    const onFocusIn = (event: FocusEvent) => {
      if (isInsideRecorder(event.target)) return
      setEditing(false)
      setRejectedHint(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isExternalEditableTarget(event.target)) {
        setEditing(false)
        setRejectedHint(false)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setEditing(false)
        setRejectedHint(false)
        queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
        return
      }
      if (restrictToPresets) return

      const target = event.target
      const ElementCtor = doc.defaultView?.Element
      const targetInPopover = ElementCtor !== undefined
        && target instanceof ElementCtor
        && target.closest(`[data-shortcut-popover="${shortcutId}"]`) !== null
      if (
        targetInPopover
        && !event.metaKey
        && !event.ctrlKey
        && !event.altKey
        && !event.shiftKey
        && (event.key === 'Enter' || event.key === ' ')
      ) {
        return
      }

      const captured = normalizeShortcutFromEvent(event, platform)
      if (captured === undefined) {
        if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault()
          event.stopPropagation()
          setRejectedHint(true)
        }
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (captured === '') {
        if (!allowEmpty) {
          setRejectedHint(true)
          return
        }
        setEditing(false)
        setRejectedHint(false)
        if (value !== '') onChange('')
        return
      }
      setEditing(false)
      setRejectedHint(false)
      if (captured !== value) onChange(captured)
    }

    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('keydown', onKeyDown, true)
    return () => {
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('keydown', onKeyDown, true)
    }
  }, [allowEmpty, disabled, editing, onChange, platform, restrictToPresets, shortcutId, value])

  const hasConflict = conflictLabels !== undefined && conflictLabels.length > 0
  const conflictTitle = hasConflict
    ? zh
      ? `与同场景快捷键冲突：${conflictLabels.join('、')}`
      : `Conflicts in this scene with: ${conflictLabels.join(', ')}`
    : undefined

  const copy = zh
    ? {
      pressHint: '按下快捷键…',
      chooseHint: '选择快捷键…',
      escHint: 'Esc 取消',
      unset: '未设置',
      clear: '清除',
      cancel: '取消',
      resetItem: '恢复默认',
      presetsLabel: '常用组合',
      recordHint: '按下组合键即可保存',
      editTitle: '点击修改快捷键',
      invalidHint: '请使用 Enter 或包含修饰键的组合',
      rowActionsLabel: '快捷键操作',
    }
    : {
      pressHint: 'Press shortcut…',
      chooseHint: 'Choose shortcut…',
      escHint: 'Esc to cancel',
      unset: 'Not set',
      clear: 'Clear',
      cancel: 'Cancel',
      resetItem: 'Reset to default',
      presetsLabel: 'Quick pick',
      recordHint: 'Press a key chord to save',
      editTitle: 'Click to edit shortcut',
      invalidHint: 'Use Enter or a modifier key chord',
      rowActionsLabel: 'Shortcut actions',
    }

  const presets = allowedPresets && allowedPresets.length > 0 ? allowedPresets : undefined

  const triggerButton = (
    <Button
      ref={triggerRef}
      tag="button"
      type="button"
      size="small"
      variant="text"
      className="cxh-shortcut-trigger"
      data-shortcut-recorder={shortcutId}
      data-recording={editing ? 'true' : undefined}
      data-empty={!editing && value === '' ? 'true' : undefined}
      data-conflict={hasConflict ? 'true' : undefined}
      disabled={disabled}
      aria-label={label}
      aria-expanded={editing}
      aria-pressed={editing}
      title={conflictTitle ?? (editing ? copy.escHint : copy.editTitle)}
      onClick={() => {
        if (disabled) return
        setEditing(current => !current)
      }}
    >
      {editing
        ? (
          <span className="cxh-shortcut-recording-pill" data-invalid={rejectedHint ? 'true' : undefined}>
            <span className="cxh-shortcut-recording-dot" aria-hidden="true" />
            <span className="cxh-shortcut-recording-text">
              {restrictToPresets
                ? copy.chooseHint
                : rejectedHint
                ? copy.invalidHint
                : copy.pressHint}
            </span>
            <span className="cxh-shortcut-recording-esc">Esc</span>
          </span>
        )
        : value
        ? <KeycapList binding={value} platform={platform} />
        : <span className="cxh-shortcut-unset">{copy.unset}</span>}
    </Button>
  )

  const popoverContent = (
    <div className="cxh-shortcut-popover-body" data-shortcut-popover={shortcutId}>
      {presets !== undefined
        ? (
          <div className="cxh-shortcut-popover-section">
            <span className="cxh-shortcut-popover-label">{copy.presetsLabel}</span>
            <div
              className="cxh-shortcut-preset-list"
              role="group"
              aria-label={zh ? `${label} 预设` : `${label} presets`}
            >
              {presets.map(preset => {
                const active = value === preset
                const presetLabel = formatShortcutLabel(preset, platform)
                return (
                  <Button
                    key={preset}
                    tag="button"
                    type="button"
                    size="small"
                    variant="outline"
                    className="cxh-shortcut-preset"
                    data-shortcut-preset={preset}
                    data-active={active ? 'true' : undefined}
                    aria-label={presetLabel}
                    aria-pressed={active}
                    disabled={disabled}
                    title={presetLabel}
                    onClick={() => {
                      if (disabled) return
                      setEditing(false)
                      setRejectedHint(false)
                      if (!active) onChange(preset)
                    }}
                  >
                    <span className="cxh-shortcut-preset-tokens" aria-hidden="true">
                      {formatShortcutTokens(preset, platform).map((token, index) => (
                        <span key={`${token}-${index}`} className="cxh-shortcut-preset-token-item">
                          {platform === 'other' && index > 0
                            ? <span className="cxh-shortcut-keycap-plus">+</span>
                            : null}
                          <span>{token}</span>
                        </span>
                      ))}
                    </span>
                  </Button>
                )
              })}
            </div>
          </div>
        )
        : null}

      <div className="cxh-shortcut-popover-footer" data-has-presets={presets !== undefined ? 'true' : 'false'}>
        {allowEmpty && value !== '' && !disabled
          ? (
            <Button
              tag="button"
              type="button"
              size="small"
              variant="text"
              theme="danger"
              className="cxh-shortcut-popover-action"
              data-shortcut-clear={shortcutId}
              onClick={() => {
                setEditing(false)
                setRejectedHint(false)
                onChange('')
              }}
            >
              {copy.clear}
            </Button>
          )
          : !restrictToPresets
          ? <span className="cxh-shortcut-popover-hint">{copy.recordHint}</span>
          : <span />}

        <Button
          tag="button"
          type="button"
          size="small"
          variant="text"
          className="cxh-shortcut-popover-action"
          data-shortcut-cancel={shortcutId}
          onClick={() => {
            setEditing(false)
            setRejectedHint(false)
            queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
          }}
        >
          {copy.cancel}
        </Button>
      </div>
    </div>
  )

  return (
    <div
      className="cxh-shortcut-control"
      data-shortcut-control={shortcutId}
      data-shortcut-value={value}
      data-conflict={hasConflict ? 'true' : undefined}
    >
      {customized && !disabled && onReset !== undefined
        ? (
          <RowActions reveal="always" label={copy.rowActionsLabel} className="cxh-shortcut-row-actions">
            <RowActionButton
              icon="reset-configuration"
              label={copy.resetItem}
              data-shortcut-reset={shortcutId}
              onClick={() => {
                setEditing(false)
                onReset()
              }}
            />
          </RowActions>
        )
        : null}

      <Popover
        open={editing}
        onOpenChange={nextOpen => {
          setEditing(nextOpen)
          if (!nextOpen) setRejectedHint(false)
        }}
        placement="bottom"
        align="end"
        className="cxh-shortcut-popover"
        aria-label={zh ? `编辑「${label}」快捷键` : `Edit ${label} shortcut`}
        trigger={triggerButton}
        content={popoverContent}
      />
    </div>
  )
}
