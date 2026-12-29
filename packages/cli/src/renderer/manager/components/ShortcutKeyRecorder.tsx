import { useEffect, useRef, useState } from 'react'
import {
  formatShortcutLabel,
  formatShortcutTokens,
  normalizeShortcutFromEvent,
  type ShortcutPlatform,
} from '../../../shortcuts.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { Popover } from '../../host-ui/Popover.js'

export interface ShortcutKeyRecorderProps {
  readonly shortcutId: string
  readonly value: string
  readonly platform: ShortcutPlatform
  readonly locale: string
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
    <span className="cxsc-keycaps" aria-hidden="true">
      {tokens.map((token, index) => (
        <span key={`${token}-${index}`} className="cxsc-keycap-item">
          {platform === 'other' && index > 0 ? <span className="cxsc-keycap-plus">+</span> : null}
          <kbd className="cxsc-kbd">{token}</kbd>
        </span>
      ))}
    </span>
  )
}

/** Tactile keycap trigger with click-to-edit recording pill and anchored preset/action popover. */
export function ShortcutKeyRecorder({
  shortcutId,
  value,
  platform,
  locale,
  label,
  allowedPresets,
  restrictToPresets = false,
  allowEmpty = false,
  customized = false,
  disabled = false,
  conflictLabels,
  onChange,
  onReset,
}: ShortcutKeyRecorderProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [editing, setEditing] = useState(false)
  const [rejectedHint, setRejectedHint] = useState(false)

  useEffect(() => {
    if (disabled && editing) setEditing(false)
  }, [disabled, editing])

  useEffect(() => {
    setRejectedHint(false)
  }, [value, editing])

  useEffect(() => {
    if (!editing || disabled) return
    const doc = triggerRef.current?.ownerDocument ?? document
    const onKeyDown = (event: KeyboardEvent) => {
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

    doc.addEventListener('keydown', onKeyDown, true)
    return () => {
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
    }

  const presets = allowedPresets && allowedPresets.length > 0 ? allowedPresets : undefined

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      className="cxsc-trigger"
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
          <span className="cxsc-recording-pill" data-invalid={rejectedHint ? 'true' : undefined}>
            <span className="cxsc-recording-dot" aria-hidden="true" />
            <span className="cxsc-recording-text">
              {restrictToPresets
                ? copy.chooseHint
                : rejectedHint
                ? copy.invalidHint
                : copy.pressHint}
            </span>
            <span className="cxsc-recording-esc">Esc</span>
          </span>
        )
        : value
        ? <KeycapList binding={value} platform={platform} />
        : <span className="cxsc-unset">{copy.unset}</span>}
    </button>
  )

  const popoverContent = (
    <div className="cxsc-popover-body" data-shortcut-popover={shortcutId}>
      {presets !== undefined
        ? (
          <div className="cxsc-popover-section">
            <span className="cxsc-popover-label">{copy.presetsLabel}</span>
            <div
              className="cxsc-preset-list"
              role="group"
              aria-label={zh ? `${label} 预设` : `${label} presets`}
            >
              {presets.map(preset => {
                const active = value === preset
                const presetLabel = formatShortcutLabel(preset, platform)
                return (
                  <button
                    key={preset}
                    type="button"
                    className="cxsc-preset-chip"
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
                    <span className="cxsc-preset-tokens" aria-hidden="true">
                      {formatShortcutTokens(preset, platform).map((token, index) => (
                        <span key={`${token}-${index}`} className="cxsc-preset-token-item">
                          {platform === 'other' && index > 0 ? <span className="cxsc-keycap-plus">+</span> : null}
                          <span>{token}</span>
                        </span>
                      ))}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )
        : null}

      <div className="cxsc-popover-footer" data-has-presets={presets !== undefined ? 'true' : 'false'}>
        {allowEmpty && value !== '' && !disabled
          ? (
            <button
              type="button"
              className="cxsc-popover-action cxsc-popover-action--danger"
              data-shortcut-clear={shortcutId}
              onClick={() => {
                setEditing(false)
                setRejectedHint(false)
                onChange('')
              }}
            >
              {copy.clear}
            </button>
          )
          : !restrictToPresets
          ? <span className="cxsc-popover-hint">{copy.recordHint}</span>
          : <span />}

        <button
          type="button"
          className="cxsc-popover-action"
          data-shortcut-cancel={shortcutId}
          onClick={() => {
            setEditing(false)
            setRejectedHint(false)
            queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
          }}
        >
          {copy.cancel}
        </button>
      </div>
    </div>
  )

  return (
    <div
      className="cxsc-control"
      data-shortcut-control={shortcutId}
      data-shortcut-value={value}
      data-conflict={hasConflict ? 'true' : undefined}
    >
      {customized && !disabled && onReset !== undefined
        ? (
          <IconButton
            tag="button"
            size="small"
            icon="reset-configuration"
            label={copy.resetItem}
            className="cxsc-reset-btn"
            data-shortcut-reset={shortcutId}
            onClick={() => {
              setEditing(false)
              onReset()
            }}
          />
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
        className="cxsc-editor-popover"
        aria-label={zh ? `编辑「${label}」快捷键` : `Edit ${label} shortcut`}
        trigger={triggerButton}
        content={popoverContent}
      />
    </div>
  )
}
