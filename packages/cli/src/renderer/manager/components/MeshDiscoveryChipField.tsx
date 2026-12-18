import { useCallback, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { HostIcon } from '../../host-ui/HostIcon.js'

export interface MeshDiscoveryChipFieldProps {
  readonly items: readonly string[]
  readonly placeholder: string
  readonly inputAriaLabel: string
  readonly addLabel: string
  readonly clearLabel: string
  readonly emptyHint: string
  readonly removeItemLabel: string
  readonly invalidMessage: string
  readonly maxItems: number
  readonly disabled?: boolean
  readonly dataPrefix: 'probe-ports' | 'ignored-hosts'
  readonly chipDataAttr: 'data-mesh-probe-port-chip' | 'data-mesh-ignored-host-chip'
  readonly removeDataAttr: 'data-mesh-probe-port-remove' | 'data-mesh-ignored-host-remove'
  readonly parseTokens: (raw: string) => readonly string[] | null
  readonly dedupeKey?: (item: string) => string
  readonly onCommit: (nextItems: readonly string[]) => Promise<boolean>
}

/**
 * Shared Settings chip-list field rendered inside `SchemaForm` (`renderFieldControls`).
 * Supports single or comma/space-separated batch entry, removable chips, Clear all,
 * and standard CordisX monochrome button alignment.
 */
export function MeshDiscoveryChipField({
  items,
  placeholder,
  inputAriaLabel,
  addLabel,
  clearLabel,
  emptyHint,
  removeItemLabel,
  invalidMessage,
  maxItems,
  disabled = false,
  dataPrefix,
  chipDataAttr,
  removeDataAttr,
  parseTokens,
  dedupeKey = item => item,
  onCommit,
}: MeshDiscoveryChipFieldProps) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  const handleAdd = useCallback(async () => {
    const trimmed = draft.trim()
    if (!trimmed) return
    const parsed = parseTokens(trimmed)
    if (!parsed || parsed.length === 0) {
      setValidationError(invalidMessage)
      return
    }
    const nextItems = [...items]
    const existingKeys = new Set(items.map(dedupeKey))
    for (const token of parsed) {
      const key = dedupeKey(token)
      if (!existingKeys.has(key)) {
        existingKeys.add(key)
        nextItems.push(token)
      }
    }
    if (nextItems.length > maxItems) {
      setValidationError(invalidMessage)
      return
    }
    setValidationError(null)
    if (nextItems.length === items.length) {
      setDraft('')
      return
    }
    setSaving(true)
    try {
      const ok = await onCommit(nextItems)
      if (ok) setDraft('')
    } finally {
      setSaving(false)
    }
  }, [dedupeKey, draft, invalidMessage, items, maxItems, onCommit, parseTokens])

  const handleRemove = useCallback(async (target: string) => {
    const targetKey = dedupeKey(target)
    const nextItems = items.filter(item => dedupeKey(item) !== targetKey)
    setValidationError(null)
    setSaving(true)
    try {
      await onCommit(nextItems)
    } finally {
      setSaving(false)
    }
  }, [dedupeKey, items, onCommit])

  const handleClear = useCallback(async () => {
    if (items.length === 0) return
    setValidationError(null)
    setSaving(true)
    try {
      await onCommit([])
    } finally {
      setSaving(false)
    }
  }, [items.length, onCommit])

  const isDisabled = disabled || saving

  return (
    <div className="cxm-chip-field" data-mesh-chip-field={dataPrefix}>
      <div className="cxm-chip-field-input-row">
        <Input
          className="cxm-chip-field-input"
          value={draft}
          disabled={isDisabled}
          placeholder={placeholder}
          aria-label={inputAriaLabel}
          {...{ [`data-mesh-${dataPrefix}-input`]: 'true' }}
          onChange={value => {
            setDraft(String(value ?? ''))
            if (validationError) setValidationError(null)
          }}
          onEnter={() => void handleAdd()}
        />
        <Button
          tag="button"
          type="button"
          className="cxm-action-btn"
          variant="outline"
          theme="default"
          loading={saving}
          disabled={isDisabled || !draft.trim()}
          icon={<HostIcon token="host:new" surfaceToken="host:new" size={14} />}
          {...{ [`data-mesh-${dataPrefix}-add`]: 'true' }}
          onClick={() => void handleAdd()}
        >
          {addLabel}
        </Button>
        {items.length > 0
          ? (
            <Button
              tag="button"
              type="button"
              className="cxm-action-btn cxm-action-btn--subtle"
              variant="text"
              theme="default"
              disabled={isDisabled}
              {...{ [`data-mesh-${dataPrefix}-clear`]: 'true' }}
              onClick={() => void handleClear()}
            >
              {clearLabel}
            </Button>
          )
          : null}
      </div>

      {items.length > 0
        ? (
          <div
            className="cxm-chip-list"
            role="list"
            {...{ [`data-mesh-${dataPrefix}-list`]: 'true' }}
          >
            {items.map(item => (
              <span
                key={dedupeKey(item)}
                className="cxm-chip"
                role="listitem"
                {...{ [chipDataAttr]: item }}
              >
                <span className="cxm-chip-value">{item}</span>
                <Button
                  tag="button"
                  type="button"
                  className="cxm-chip-remove"
                  variant="text"
                  theme="default"
                  shape="square"
                  disabled={isDisabled}
                  aria-label={`${removeItemLabel} ${item}`}
                  {...{ [removeDataAttr]: item }}
                  onClick={() => void handleRemove(item)}
                >
                  ×
                </Button>
              </span>
            ))}
          </div>
        )
        : <span className="cxm-chip-empty-hint">{emptyHint}</span>}

      {validationError
        ? (
          <span
            className="cxm-chip-error"
            role="alert"
            {...{ [`data-mesh-${dataPrefix}-error`]: 'true' }}
          >
            {validationError}
          </span>
        )
        : null}
    </div>
  )
}
