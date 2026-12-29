import { type KeyboardEvent, useEffect, useState } from 'react'
import {
  formatShortcutLabel,
  formatShortcutTokens,
  normalizeShortcutFromEvent,
  type ShortcutPlatform,
} from '../../../shortcuts.js'
import { IconButton } from '../../host-ui/IconButton.js'

export interface ShortcutKeyRecorderProps {
  readonly shortcutId: string
  readonly value: string
  readonly platform: ShortcutPlatform
  readonly locale: string
  readonly label: string
  readonly allowedPresets?: readonly string[]
  readonly restrictToPresets?: boolean
  readonly allowEmpty?: boolean
  readonly disabled?: boolean
  readonly conflictLabels?: readonly string[]
  readonly onChange: (next: string) => void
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

/** Interactive Host keycap recorder with optional curated preset chips and clear button. */
export function ShortcutKeyRecorder({
  shortcutId,
  value,
  platform,
  locale,
  label,
  allowedPresets,
  restrictToPresets = false,
  allowEmpty = false,
  disabled = false,
  conflictLabels,
  onChange,
}: ShortcutKeyRecorderProps) {
  const zh = locale.toLowerCase().startsWith('zh')
  const [recording, setRecording] = useState(false)
  const [rejectedHint, setRejectedHint] = useState(false)

  useEffect(() => {
    if (disabled && recording) setRecording(false)
  }, [disabled, recording])

  useEffect(() => {
    setRejectedHint(false)
  }, [value, recording])

  const hasConflict = conflictLabels !== undefined && conflictLabels.length > 0
  const conflictTitle = hasConflict
    ? zh
      ? `与同场景快捷键冲突：${conflictLabels.join('、')}`
      : `Conflicts in this scene with: ${conflictLabels.join(', ')}`
    : undefined

  const copy = zh
    ? {
      pressHint: '按下快捷键…',
      escHint: 'Esc 取消',
      unset: '未设置',
      clear: '清除快捷键',
      recordTitle: '点击后按下新的快捷键组合',
      invalidHint: '请使用 Enter 或包含修饰键的组合',
    }
    : {
      pressHint: 'Press shortcut…',
      escHint: 'Esc to cancel',
      unset: 'Not set',
      clear: 'Clear shortcut',
      recordTitle: 'Click and press a new shortcut',
      invalidHint: 'Use Enter or a modifier key chord',
    }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || !recording) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setRecording(false)
      setRejectedHint(false)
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
      setRecording(false)
      if (value !== '') onChange('')
      return
    }
    setRecording(false)
    if (captured !== value) onChange(captured)
  }

  const presets = allowedPresets && allowedPresets.length > 0 ? allowedPresets : undefined

  return (
    <div
      className="cxsc-control"
      data-shortcut-control={shortcutId}
      data-shortcut-value={value}
      data-conflict={hasConflict ? 'true' : undefined}
    >
      {presets !== undefined
        ? (
          <div
            className="cxsc-presets"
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
                  aria-pressed={active}
                  disabled={disabled}
                  title={presetLabel}
                  onClick={() => {
                    if (disabled) return
                    setRecording(false)
                    if (!active) onChange(preset)
                  }}
                >
                  <span className="cxsc-preset-label">{presetLabel}</span>
                </button>
              )
            })}
          </div>
        )
        : null}

      {!restrictToPresets
        ? (
          <button
            type="button"
            className="cxsc-recorder-btn"
            data-shortcut-recorder={shortcutId}
            data-recording={recording ? 'true' : undefined}
            data-empty={!recording && value === '' ? 'true' : undefined}
            data-conflict={hasConflict ? 'true' : undefined}
            disabled={disabled}
            aria-label={label}
            aria-pressed={recording}
            title={conflictTitle ?? (recording ? `${copy.pressHint} (${copy.escHint})` : copy.recordTitle)}
            onClick={() => {
              if (disabled) return
              setRecording(current => !current)
            }}
            onBlur={() => setRecording(false)}
            onKeyDown={handleKeyDown}
          >
            {recording
              ? (
                <span className="cxsc-recording-state">
                  <span className="cxsc-recording-dot" aria-hidden="true" />
                  <span className="cxsc-recording-text">
                    {rejectedHint ? copy.invalidHint : copy.pressHint}
                  </span>
                  <span className="cxsc-recording-esc">{copy.escHint}</span>
                </span>
              )
              : value
              ? <KeycapList binding={value} platform={platform} />
              : <span className="cxsc-unset">{copy.unset}</span>}
          </button>
        )
        : null}

      {allowEmpty && value !== '' && !disabled
        ? (
          <IconButton
            tag="button"
            size="small"
            icon="close"
            label={copy.clear}
            data-shortcut-clear={shortcutId}
            onClick={() => {
              setRecording(false)
              onChange('')
            }}
          />
        )
        : null}
    </div>
  )
}
