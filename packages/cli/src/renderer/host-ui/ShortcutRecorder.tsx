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

function readHeldModifiers(event: KeyboardEvent, platform: ShortcutPlatform): readonly string[] {
  const mods: string[] = []
  if (platform === 'mac') {
    if (event.metaKey) mods.push('⌘')
    if (event.ctrlKey) mods.push('⌃')
    if (event.altKey) mods.push('⌥')
    if (event.shiftKey) mods.push('⇧')
    return mods
  }
  if (event.ctrlKey || event.metaKey) mods.push('Ctrl')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  return mods
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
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
  allowEmpty = true,
  customized = false,
  disabled = false,
  conflictLabels,
  onChange,
  onReset,
}: ShortcutRecorderProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const controlRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closedByEditPointerDownRef = useRef(false)
  const [editing, setEditing] = useState(false)
  const [rejectedHint, setRejectedHint] = useState(false)
  const [heldModifiers, setHeldModifiers] = useState<readonly string[]>([])
  const platform = providedPlatform
    ?? detectShortcutPlatform(
      triggerRef.current?.ownerDocument.defaultView?.navigator
        ?? (typeof window !== 'undefined' ? window.navigator : undefined),
    )

  useEffect(() => {
    if (disabled && editing) setEditing(false)
  }, [disabled, editing])

  useEffect(() => {
    setRejectedHint(false)
    if (!editing) setHeldModifiers([])
  }, [value, editing])

  useEffect(() => {
    if (!editing || disabled) return
    const doc = triggerRef.current?.ownerDocument ?? document
    const win = doc.defaultView
    const isInsideRecorder = (target: EventTarget | null): boolean => {
      const ElementCtor = win?.Element
      if (ElementCtor === undefined || !(target instanceof ElementCtor)) return false
      if (controlRef.current?.contains(target)) return true
      if (triggerRef.current?.contains(target)) return true
      return target.closest(`[data-shortcut-popover="${shortcutId}"]`) !== null
    }
    const isExternalEditableTarget = (target: EventTarget | null): boolean => {
      const ElementCtor = win?.Element
      if (ElementCtor === undefined || !(target instanceof ElementCtor)) return false
      if (isInsideRecorder(target)) return false
      return target.matches('input, textarea, select, [contenteditable], [contenteditable="true"]')
        || target.closest('[contenteditable="true"]') !== null
    }
    const updateHeldModifiers = (event: KeyboardEvent) => {
      if (restrictToPresets) return
      const next = readHeldModifiers(event, platform)
      setHeldModifiers(current => (sameStringArray(current, next) ? current : next))
    }
    const onFocusIn = (event: FocusEvent) => {
      if (isInsideRecorder(event.target)) return
      setEditing(false)
      setRejectedHint(false)
      setHeldModifiers([])
    }
    const onKeyUp = (event: KeyboardEvent) => {
      updateHeldModifiers(event)
    }
    const onWindowBlur = () => {
      setHeldModifiers([])
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isExternalEditableTarget(event.target)) {
        setEditing(false)
        setRejectedHint(false)
        setHeldModifiers([])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setEditing(false)
        setRejectedHint(false)
        setHeldModifiers([])
        queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
        return
      }
      if (restrictToPresets) return

      const target = event.target
      const ElementCtor = win?.Element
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
        updateHeldModifiers(event)
        if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault()
          event.stopPropagation()
          setRejectedHint(true)
        }
        return
      }
      event.preventDefault()
      event.stopPropagation()
      setHeldModifiers([])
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

    const onWindowPointerDown = (event: PointerEvent) => {
      const ElementCtor = win?.Element
      if (
        ElementCtor !== undefined
        && event.target instanceof ElementCtor
        && event.target.closest(`[data-shortcut-edit="${shortcutId}"]`) !== null
      ) {
        closedByEditPointerDownRef.current = true
      } else {
        closedByEditPointerDownRef.current = false
      }
    }
    win?.addEventListener('pointerdown', onWindowPointerDown, true)
    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('keydown', onKeyDown, true)
    doc.addEventListener('keyup', onKeyUp, true)
    win?.addEventListener('blur', onWindowBlur)
    return () => {
      win?.removeEventListener('pointerdown', onWindowPointerDown, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      doc.removeEventListener('keyup', onKeyUp, true)
      win?.removeEventListener('blur', onWindowBlur)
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
      stagePrompt: '请直接按下目标快捷键…',
      stageSubWithEmpty: '支持组合键或 Enter · Backspace 删除 · Esc 取消',
      stageSubNoEmpty: '支持组合键或 Enter · Esc 取消',
      chooseHint: '选择快捷键…',
      escHint: 'Esc 取消',
      unset: '未设置',
      clear: '删除快捷键',
      cancel: '取消',
      editAction: '修改 / 录入快捷键',
      deleteAction: '删除快捷键',
      resetItem: '恢复默认',
      presetsLabel: '常用组合',
      editTitle: '点击修改或录入快捷键',
      invalidHint: '请使用 Enter 或包含修饰键的组合',
      rowActionsLabel: '快捷键操作',
    }
    : {
      pressHint: 'Press shortcut…',
      stagePrompt: 'Press a key combination to record…',
      stageSubWithEmpty: 'Chords or Enter · Backspace to remove · Esc to cancel',
      stageSubNoEmpty: 'Chords or Enter · Esc to cancel',
      chooseHint: 'Choose shortcut…',
      escHint: 'Esc to cancel',
      unset: 'Not set',
      clear: 'Remove shortcut',
      cancel: 'Cancel',
      editAction: 'Edit / record shortcut',
      deleteAction: 'Remove shortcut',
      resetItem: 'Reset to default',
      presetsLabel: 'Quick pick',
      editTitle: 'Click to edit or record shortcut',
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
      {!restrictToPresets
        ? (
          <div
            className="cxh-shortcut-record-stage"
            data-shortcut-record-stage={shortcutId}
            data-invalid={rejectedHint ? 'true' : undefined}
          >
            <div className="cxh-shortcut-record-stage-main">
              <span className="cxh-shortcut-recording-dot" aria-hidden="true" />
              {heldModifiers.length > 0
                ? (
                  <span className="cxh-shortcut-record-stage-keys" data-shortcut-held-mods={heldModifiers.join('+')}>
                    {heldModifiers.map((token, index) => (
                      <span key={`${token}-${index}`} className="cxh-shortcut-keycap-item">
                        {platform === 'other' && index > 0 ? <span className="cxh-shortcut-keycap-plus">+</span> : null}
                        <kbd className="cxh-shortcut-kbd">{token}</kbd>
                      </span>
                    ))}
                    <span className="cxh-shortcut-record-stage-ellipsis">…</span>
                  </span>
                )
                : (
                  <span className="cxh-shortcut-record-stage-text">
                    {rejectedHint ? copy.invalidHint : copy.stagePrompt}
                  </span>
                )}
            </div>
            <span className="cxh-shortcut-record-stage-sub">
              {allowEmpty ? copy.stageSubWithEmpty : copy.stageSubNoEmpty}
            </span>
          </div>
        )
        : null}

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

      <div
        className="cxh-shortcut-popover-footer"
        data-has-presets={presets !== undefined || !restrictToPresets ? 'true' : 'false'}
      >
        <div className="cxh-shortcut-popover-footer-actions">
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
            : null}
          {customized && onReset !== undefined && !disabled
            ? (
              <Button
                tag="button"
                type="button"
                size="small"
                variant="text"
                className="cxh-shortcut-popover-action"
                data-shortcut-popover-reset={shortcutId}
                onClick={() => {
                  setEditing(false)
                  setRejectedHint(false)
                  onReset()
                }}
              >
                {copy.resetItem}
              </Button>
            )
            : null}
        </div>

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
      ref={controlRef}
      className="cxh-shortcut-control"
      data-shortcut-control={shortcutId}
      data-shortcut-value={value}
      data-editing={editing ? 'true' : undefined}
      data-conflict={hasConflict ? 'true' : undefined}
    >
      {!disabled
        ? (
          <RowActions reveal="always" label={copy.rowActionsLabel} className="cxh-shortcut-row-actions">
            <RowActionButton
              icon="edit"
              label={copy.editAction}
              aria-pressed={editing}
              data-shortcut-edit={shortcutId}
              onClick={() => {
                if (closedByEditPointerDownRef.current) {
                  closedByEditPointerDownRef.current = false
                  setEditing(false)
                  setRejectedHint(false)
                  return
                }
                setEditing(current => {
                  const next = !current
                  if (next) queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
                  return next
                })
              }}
            />
            {allowEmpty && value !== ''
              ? (
                <RowActionButton
                  icon="delete"
                  tone="danger"
                  label={copy.deleteAction}
                  data-shortcut-delete={shortcutId}
                  onPointerDown={event => event.stopPropagation()}
                  onClick={() => {
                    setEditing(false)
                    setRejectedHint(false)
                    onChange('')
                  }}
                />
              )
              : null}
            {customized && onReset !== undefined
              ? (
                <RowActionButton
                  icon="reset-configuration"
                  label={copy.resetItem}
                  data-shortcut-reset={shortcutId}
                  onPointerDown={event => event.stopPropagation()}
                  onClick={() => {
                    setEditing(false)
                    setRejectedHint(false)
                    onReset()
                  }}
                />
              )
              : null}
          </RowActions>
        )
        : null}

      <Popover
        open={editing}
        onOpenChange={nextOpen => {
          setEditing(nextOpen)
          if (!nextOpen) {
            setRejectedHint(false)
            setHeldModifiers([])
          }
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
