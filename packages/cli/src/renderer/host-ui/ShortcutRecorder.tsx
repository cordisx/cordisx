import { useEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import {
  detectShortcutPlatform,
  formatShortcutLabel,
  formatShortcutTokens,
  MAX_SHORTCUT_CHORDS,
  normalizeShortcutFromEvent,
  parseShortcutBindings,
  type ShortcutPlatform,
} from '../../shortcuts.js'
import { Popover } from './Popover.js'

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
  readonly editing?: boolean
  readonly onEditingChange?: (editing: boolean) => void
  readonly editingMode?: 'edit' | 'add'
  readonly onEditingModeChange?: (mode: 'edit' | 'add') => void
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

function dedupeChords(list: readonly string[]): readonly string[] {
  const out: string[] = []
  for (const item of list) {
    if (item && !out.includes(item)) out.push(item)
  }
  return out
}

/** Shared Host tactile keycap recorder built strictly on Host Popover and TDesign Button primitives. */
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
  editing: controlledEditing,
  onEditingChange,
  editingMode: controlledEditingMode,
  onEditingModeChange,
  onChange,
  onReset,
}: ShortcutRecorderProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const controlRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const prevEditingRef = useRef(false)
  const [uncontrolledEditing, setUncontrolledEditing] = useState(false)
  const [uncontrolledMode, setUncontrolledMode] = useState<'edit' | 'add'>('edit')
  const [slotIndex, setSlotIndex] = useState(0)
  const editing = controlledEditing !== undefined ? controlledEditing : uncontrolledEditing
  const editingMode = controlledEditingMode !== undefined ? controlledEditingMode : uncontrolledMode
  const updateEditing = (next: boolean) => {
    if (controlledEditing === undefined) setUncontrolledEditing(next)
    onEditingChange?.(next)
  }
  const updateEditingMode = (next: 'edit' | 'add') => {
    if (controlledEditingMode === undefined) setUncontrolledMode(next)
    onEditingModeChange?.(next)
  }
  const [rejectedHint, setRejectedHint] = useState(false)
  const [heldModifiers, setHeldModifiers] = useState<readonly string[]>([])
  const chords = parseShortcutBindings(value)
  const isAddMode = editingMode === 'add' || chords.length === 0
  const activeIndex = isAddMode ? -1 : Math.min(slotIndex, chords.length - 1)
  const activeChord = activeIndex >= 0 ? (chords[activeIndex] ?? '') : ''
  const platform = providedPlatform
    ?? detectShortcutPlatform(
      triggerRef.current?.ownerDocument.defaultView?.navigator
        ?? (typeof window !== 'undefined' ? window.navigator : undefined),
    )

  useEffect(() => {
    if (disabled && editing) updateEditing(false)
  }, [disabled, editing])

  useEffect(() => {
    if (editing && !prevEditingRef.current) {
      queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }))
    }
    prevEditingRef.current = editing
  }, [editing])

  useEffect(() => {
    setRejectedHint(false)
    if (!editing) setHeldModifiers([])
  }, [value, editing, editingMode, slotIndex])

  useEffect(() => {
    if (!editing || disabled) return
    const doc = triggerRef.current?.ownerDocument ?? document
    const win = doc.defaultView
    const isInsideRecorder = (target: EventTarget | null): boolean => {
      const ElementCtor = win?.Element
      if (ElementCtor === undefined || !(target instanceof ElementCtor)) return false
      if (controlRef.current?.contains(target)) return true
      if (triggerRef.current?.contains(target)) return true
      if (target.closest(`[data-shortcut-popover="${shortcutId}"]`) !== null) return true
      return target.closest(
        `[data-shortcut-edit="${shortcutId}"], [data-shortcut-add="${shortcutId}"], [data-shortcut-label-actions="${shortcutId}"]`,
      ) !== null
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
      updateEditing(false)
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
        updateEditing(false)
        setRejectedHint(false)
        setHeldModifiers([])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        updateEditing(false)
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
        if (isAddMode) return
        const remaining = chords.filter((_, idx) => idx !== activeIndex)
        if (remaining.length === 0 && !allowEmpty) {
          setRejectedHint(true)
          return
        }
        updateEditing(false)
        setRejectedHint(false)
        const next = remaining.join(' | ')
        if (next !== value) onChange(next)
        return
      }
      updateEditing(false)
      setRejectedHint(false)
      if (isAddMode) {
        if (!chords.includes(captured) && chords.length < MAX_SHORTCUT_CHORDS) {
          onChange([...chords, captured].join(' | '))
        }
        return
      }
      const replaced = dedupeChords(chords.map((item, idx) => (idx === activeIndex ? captured : item)))
      const next = replaced.join(' | ')
      if (next !== value) onChange(next)
    }

    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('keydown', onKeyDown, true)
    doc.addEventListener('keyup', onKeyUp, true)
    win?.addEventListener('blur', onWindowBlur)
    return () => {
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      doc.removeEventListener('keyup', onKeyUp, true)
      win?.removeEventListener('blur', onWindowBlur)
    }
  }, [
    activeIndex,
    allowEmpty,
    chords,
    disabled,
    editing,
    isAddMode,
    onChange,
    onEditingChange,
    platform,
    restrictToPresets,
    shortcutId,
    value,
  ])

  const hasConflict = conflictLabels !== undefined && conflictLabels.length > 0
  const conflictTitle = hasConflict
    ? zh
      ? `与同场景快捷键冲突：${conflictLabels.join('、')}`
      : `Conflicts in this scene with: ${conflictLabels.join(', ')}`
    : undefined

  const canRemoveCurrent = !disabled && !isAddMode && chords.length > 0 && (chords.length > 1 || allowEmpty)

  const copy = zh
    ? {
      pressHint: '按下快捷键…',
      addPressHint: '按下新增快捷键…',
      stagePrompt: isAddMode && chords.length > 0
        ? '请按下要添加的快捷键…'
        : chords.length > 1 && activeChord
        ? `修改「${formatShortcutLabel(activeChord, platform)}」快捷键…`
        : '请直接按下目标快捷键…',
      stageSubWithEmpty: isAddMode && chords.length > 0
        ? '支持组合键或 Enter · Esc 取消'
        : '支持组合键或 Enter · Backspace 删除 · Esc 取消',
      stageSubNoEmpty: '支持组合键或 Enter · Esc 取消',
      chooseHint: '选择快捷键…',
      escHint: 'Esc 取消',
      unset: '未设置',
      clear: chords.length > 1 ? '删除此快捷键' : '删除快捷键',
      cancel: '取消',
      resetItem: '恢复默认',
      presetsLabel: '常用组合',
      editTitle: '点击修改或录入快捷键',
      invalidHint: '请使用 Enter 或包含修饰键的组合',
    }
    : {
      pressHint: 'Press shortcut…',
      addPressHint: 'Add shortcut…',
      stagePrompt: isAddMode && chords.length > 0
        ? 'Press a shortcut to add…'
        : chords.length > 1 && activeChord
        ? `Replace "${formatShortcutLabel(activeChord, platform)}"…`
        : 'Press a key combination to record…',
      stageSubWithEmpty: isAddMode && chords.length > 0
        ? 'Chords or Enter · Esc to cancel'
        : 'Chords or Enter · Backspace to remove · Esc to cancel',
      stageSubNoEmpty: 'Chords or Enter · Esc to cancel',
      chooseHint: 'Choose shortcut…',
      escHint: 'Esc to cancel',
      unset: 'Not set',
      clear: chords.length > 1 ? 'Remove this binding' : 'Remove shortcut',
      cancel: 'Cancel',
      resetItem: 'Reset to default',
      presetsLabel: 'Quick pick',
      editTitle: 'Click to edit or record shortcut',
      invalidHint: 'Use Enter or a modifier key chord',
    }

  const presets = allowedPresets && allowedPresets.length > 0 ? allowedPresets : undefined

  const renderRecordingPill = (hintText: string) => (
    <span className="cxh-shortcut-recording-pill" data-invalid={rejectedHint ? 'true' : undefined}>
      <span className="cxh-shortcut-recording-dot" aria-hidden="true" />
      <span className="cxh-shortcut-recording-text">{hintText}</span>
      <span className="cxh-shortcut-recording-esc">Esc</span>
    </span>
  )

  const triggerElement = chords.length === 0
    ? (
      <Button
        ref={triggerRef}
        tag="button"
        type="button"
        size="small"
        variant="text"
        className="cxh-shortcut-trigger"
        data-shortcut-recorder={shortcutId}
        data-recording={editing ? 'true' : undefined}
        data-empty={!editing ? 'true' : undefined}
        data-conflict={hasConflict ? 'true' : undefined}
        disabled={disabled}
        aria-label={label}
        aria-expanded={editing}
        aria-pressed={editing}
        title={conflictTitle ?? (editing ? copy.escHint : copy.editTitle)}
        onClick={() => {
          if (disabled) return
          updateEditingMode('edit')
          updateEditing(!editing)
        }}
      >
        {editing
          ? renderRecordingPill(
            restrictToPresets
              ? copy.chooseHint
              : rejectedHint
              ? copy.invalidHint
              : copy.pressHint,
          )
          : <span className="cxh-shortcut-unset">{copy.unset}</span>}
      </Button>
    )
    : (
      <span className="cxh-shortcut-chords" data-shortcut-chords={chords.length}>
        {chords.map((chord, index) => {
          const isEditingSlot = editing && !isAddMode && activeIndex === index
          const chordLabel = formatShortcutLabel(chord, platform)
          return (
            <span key={index} className="cxh-shortcut-chord-item">
              {index > 0 ? <span className="cxh-shortcut-chord-sep" aria-hidden="true">/</span> : null}
              <Button
                ref={index === 0 ? triggerRef : undefined}
                tag="button"
                type="button"
                size="small"
                variant="text"
                className="cxh-shortcut-trigger"
                data-shortcut-recorder={index === 0 ? shortcutId : undefined}
                data-shortcut-chord-btn={shortcutId}
                data-shortcut-chord-index={index}
                data-shortcut-chord={chord}
                data-recording={isEditingSlot ? 'true' : undefined}
                data-conflict={hasConflict ? 'true' : undefined}
                disabled={disabled}
                aria-label={chords.length > 1 ? `${label} (${chordLabel})` : label}
                aria-expanded={isEditingSlot}
                aria-pressed={isEditingSlot}
                title={conflictTitle ?? (isEditingSlot ? copy.escHint : copy.editTitle)}
                onClick={() => {
                  if (disabled) return
                  if (editing && !isAddMode && activeIndex === index) {
                    updateEditing(false)
                    return
                  }
                  setSlotIndex(index)
                  updateEditingMode('edit')
                  updateEditing(true)
                }}
              >
                {isEditingSlot
                  ? renderRecordingPill(
                    restrictToPresets
                      ? copy.chooseHint
                      : rejectedHint
                      ? copy.invalidHint
                      : copy.pressHint,
                  )
                  : <KeycapList binding={chord} platform={platform} />}
              </Button>
            </span>
          )
        })}
        {editing && isAddMode
          ? (
            <span className="cxh-shortcut-chord-item" data-shortcut-add-slot={shortcutId}>
              <span className="cxh-shortcut-chord-sep" aria-hidden="true">/</span>
              {renderRecordingPill(
                restrictToPresets
                  ? copy.chooseHint
                  : rejectedHint
                  ? copy.invalidHint
                  : copy.addPressHint,
              )}
            </span>
          )
          : null}
      </span>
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
              {canRemoveCurrent || (!isAddMode && allowEmpty) ? copy.stageSubWithEmpty : copy.stageSubNoEmpty}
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
                const active = chords.includes(preset)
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
                      updateEditing(false)
                      setRejectedHint(false)
                      if (isAddMode) {
                        if (!active && chords.length < MAX_SHORTCUT_CHORDS) {
                          onChange([...chords, preset].join(' | '))
                        } else if (active && (chords.length > 1 || allowEmpty)) {
                          onChange(chords.filter(c => c !== preset).join(' | '))
                        }
                        return
                      }
                      const next = dedupeChords(chords.map((c, idx) => (idx === activeIndex ? preset : c))).join(' | ')
                      if (next !== value) onChange(next)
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
          {canRemoveCurrent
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
                  updateEditing(false)
                  setRejectedHint(false)
                  onChange(chords.filter((_, idx) => idx !== activeIndex).join(' | '))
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
                  updateEditing(false)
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
            updateEditing(false)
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
      <Popover
        open={editing}
        onOpenChange={nextOpen => {
          updateEditing(nextOpen)
          if (!nextOpen) {
            setRejectedHint(false)
            setHeldModifiers([])
          }
        }}
        placement="bottom"
        align="end"
        className="cxh-shortcut-popover"
        aria-label={zh ? `编辑「${label}」快捷键` : `Edit ${label} shortcut`}
        trigger={triggerElement}
        content={popoverContent}
      />
    </div>
  )
}
