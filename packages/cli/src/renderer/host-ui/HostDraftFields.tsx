import { useEffect, useState } from 'react'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import { createRoot } from 'react-dom/client'
import type { CordisXConfigFieldSnapshot } from '../../contracts.js'
import { HostFieldRow } from './HostForm.js'

export interface HostDraftFieldDefinition {
  readonly id: string
  readonly field: CordisXConfigFieldSnapshot
  readonly initialValue: unknown
  /** Host may refresh the baseline while retaining an edited value on an explicit reset. */
  readonly resetValue?: unknown
  readonly forceFullWidth?: boolean
  readonly controlId?: string
  readonly transientSecret?: boolean
  readonly fieldActions?: 'menu' | 'static'
  readonly onChange: (value: unknown) => void
}

export interface HostDraftFieldsProps {
  readonly definitions: readonly HostDraftFieldDefinition[]
  readonly locale: string
  readonly errors?: ReadonlyMap<string, string>
  readonly resetVersions?: ReadonlyMap<string, number>
  readonly onClearError?: (id: string) => void
}

export interface HostDraftFieldsMount {
  setError(id: string, message?: string): void
  clear(id: string): void
  dispose(): void
}

function DraftField({ definition, error, resetVersion, locale, onClearError }: {
  readonly definition: HostDraftFieldDefinition
  readonly error?: string
  readonly resetVersion: number
  readonly locale: string
  readonly onClearError: () => void
}) {
  const [value, setValue] = useState(definition.initialValue)
  useEffect(() => {
    setValue(Object.hasOwn(definition, 'resetValue') ? definition.resetValue : definition.initialValue)
  }, [definition.initialValue, resetVersion])
  const commit = (next: unknown) => {
    setValue(next)
    definition.onChange(next)
    onClearError()
  }
  return (
    <HostFieldRow
      field={definition.field}
      value={value}
      changed={!Object.is(value, definition.initialValue)}
      locale={locale}
      idPrefix={`draft-${definition.id}`}
      {...(error === undefined ? {} : { issueText: error })}
      // Draft errors are explicit Host feedback from submission or an operation,
      // rather than the eagerly calculated validity of a schema field.
      revealIssue={error !== undefined}
      {...(definition.forceFullWidth === undefined ? {} : { forceFullWidth: definition.forceFullWidth })}
      {...(definition.controlId === undefined ? {} : { controlId: definition.controlId })}
      {...(definition.transientSecret === undefined ? {} : { transientSecret: definition.transientSecret })}
      onChange={commit}
      {...(definition.fieldActions === 'static'
        ? { fieldActions: 'static' as const }
        : {
          onUseDefault: () => {
            if (definition.field.hasDefault === true) commit(definition.field.defaultValue)
          },
          onRollback: () => commit(definition.initialValue),
          onCopyPath: () => {
            const clipboard = window.navigator.clipboard
            if (typeof clipboard?.writeText === 'function') {
              void clipboard.writeText(definition.field.path.join('.'))
                .catch(() => undefined)
            }
          },
        })}
    />
  )
}

/** Shared React field rows for small Host-owned structured draft surfaces. */
export function HostDraftFields({
  definitions,
  locale,
  errors = new Map(),
  resetVersions = new Map(),
  onClearError = () => {},
}: HostDraftFieldsProps) {
  return (
    <div className="cxf-form-grid" data-host-draft-fields="true">
      {definitions.map(definition => {
        const error = errors.get(definition.id)
        return (
          <DraftField
            key={definition.id}
            definition={definition}
            locale={locale}
            resetVersion={resetVersions.get(definition.id) ?? 0}
            {...(error === undefined ? {} : { error })}
            onClearError={() => onClearError(definition.id)}
          />
        )
      })}
    </div>
  )
}

/** Mounts the same React field rows used by plugin configuration into a Host draft surface. */
export function mountHostDraftFields(
  container: HTMLElement,
  definitions: readonly HostDraftFieldDefinition[],
  locale: string,
): HostDraftFieldsMount {
  const root = createRoot(container)
  const errors = new Map<string, string>()
  const resets = new Map<string, number>()
  let disposed = false
  const render = () => {
    if (disposed) return
    const attach = () => container
    root.render(
      <ConfigProvider globalConfig={{ attach }}>
        <HostDraftFields
          definitions={definitions}
          locale={locale}
          errors={errors}
          resetVersions={resets}
          onClearError={id => {
            if (!errors.delete(id)) return
            render()
          }}
        />
      </ConfigProvider>,
    )
  }
  render()
  return {
    setError: (id, message) => {
      if (message === undefined || message === '') errors.delete(id)
      else errors.set(id, message)
      render()
    },
    clear: id => {
      errors.delete(id)
      resets.set(id, (resets.get(id) ?? 0) + 1)
      definitions.find(definition => definition.id === id)?.onChange('')
      render()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      root.unmount()
    },
  }
}
