import { HostThemeProjection } from '../host-theme.js'
import { createContext, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import type { SchemaFormOptionsV1, SchemaFormSnapshotV1 } from '@cordisx/protocol/schema-form/v1'
import type { SchemaNode } from '../configuration/model.js'
import { fields } from '../configuration/form-presentation.js'
import { assertPath, ownValue, setAtPath } from '../configuration/values.js'
import { HOST_FORM_REACT_STYLES, HostFieldRow } from './HostForm.js'
import { hostFormValidationIssueText } from './HostFormValidation.js'
import { HostFormPage, HostFormPageStack } from './HostFormPages.js'
import { hasExternalHostStyles, HOST_TDESIGN_REACT_STYLES } from './tdesign-styles.js'
import type { SemanticIconKey } from '../../icon-theme-contracts.js'
import type { HostFormChoiceIcons, HostFormChoiceLabels } from './HostRadioChoices.js'

export function schemaFormSnapshot(
  schema: SchemaFormOptionsV1['schema'],
  value: SchemaFormOptionsV1['value'],
  locale: string,
): SchemaFormSnapshotV1 {
  if (schema.type !== 'object' || schema['~standard'].vendor !== 'schemastery') {
    return { value, valid: false, issues: [{ path: [], message: 'Only Schemastery object schemas are supported' }] }
  }
  const projected = fields(schema as SchemaNode, value, value, 'embedded', locale)
  const issues = projected.flatMap(field => {
    const message = hostFormValidationIssueText(field, field.value, locale)
    return message ? [{ path: [...field.path], message }] : []
  })
  try {
    const candidate = schema['~standard'].validate(value)
    if (candidate instanceof Promise) {
      void candidate.catch(() => undefined)
      throw new Error('Asynchronous schemas are not supported')
    }
    const result = candidate
    if (result && typeof result === 'object' && 'then' in result) {
      throw new Error('Asynchronous schemas are not supported')
    }
    if (result.issues) {
      for (const issue of result.issues) {
        issues.push({
          path: (issue.path ?? []).map(segment =>
            String(typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment)
          ),
          message: issue.message,
        })
      }
    }
  } catch (error) {
    issues.push({ path: [], message: error instanceof Error ? error.message : 'Schema validation failed' })
  }
  return { value, valid: issues.length === 0, issues }
}

function SchemaFormTheme({ identity, fill = false, children }: {
  readonly identity: string
  readonly fill?: boolean
  readonly children: ReactNode
}) {
  const container = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const theme = new HostThemeProjection(document)
    const detach = container.current ? theme.attach(container.current) : () => {}
    return () => {
      detach()
      theme.dispose()
    }
  }, [])
  return (
    <ConfigProvider notSet globalConfig={{ attach: () => container.current ?? document.body }}>
      <div
        ref={container}
        className={`cxh-tdesign-root cxf-react-form${fill ? ' cxf-form-surface' : ''}`}
        data-schema-form={identity}
      >
        {hasExternalHostStyles(typeof document === 'undefined' ? undefined : document)
          ? null
          : <style>{HOST_TDESIGN_REACT_STYLES + HOST_FORM_REACT_STYLES}</style>}
        {children}
      </div>
    </ConfigProvider>
  )
}

const HostSchemaFormSurfaceContext = createContext<string | undefined>(undefined)

export type HostSchemaFormOptions = SchemaFormOptionsV1 & {
  readonly renderArrayItemCards?: Readonly<
    Record<string, NonNullable<import('./ArrayEditor.js').ArrayEditorProps['renderItemCard']>>
  >
  readonly renderArrayEmptyStates?: Readonly<
    Record<string, NonNullable<import('./ArrayEditor.js').ArrayEditorProps['renderEmptyState']>>
  >
  readonly renderArrayItemSupplement?: import('./ArrayEditor.js').ArrayEditorProps['renderItemSupplement']
  /** Host-authored forms may assign semantic field icons without widening the public form schema. */
  readonly fieldIcons?: Readonly<Record<string, SemanticIconKey>>
  readonly choiceIcons?: Readonly<Record<string, HostFormChoiceIcons>>
  readonly choiceLabels?: Readonly<Record<string, HostFormChoiceLabels>>
  readonly fieldPaths?: readonly string[]
  readonly baseline?: Readonly<Record<string, unknown>>
}

/** Host shell integration only; the public embedded SchemaForm contract remains unchanged. */
export function HostSchemaFormPage({ form, footer, toolbar, children }: {
  readonly form: HostSchemaFormOptions
  readonly footer: ReactNode
  readonly toolbar?: ReactNode
  readonly children?: ReactNode
}) {
  return (
    <SchemaFormTheme identity={form.identity} fill>
      <HostFormPageStack resetKey={form.identity} layout="fill">
        <HostFormPage footer={footer}>
          {toolbar}
          <HostSchemaFormSurfaceContext.Provider value={form.identity}>
            <SchemaForm {...form} />
          </HostSchemaFormSurfaceContext.Provider>
          {children}
        </HostFormPage>
      </HostFormPageStack>
    </SchemaFormTheme>
  )
}

/** Public embedded body; field projection, presenters, validation and nested editors are Host-owned. */
export function SchemaForm(
  {
    identity,
    schema,
    value,
    locale = 'en-US',
    disabled = false,
    renderArrayItemCards,
    renderArrayEmptyStates,
    renderArrayItemSupplement,
    fieldIcons,
    choiceIcons,
    choiceLabels,
    fieldPaths,
    baseline: providedBaseline,
    onChange,
    onValidationChange,
  }: HostSchemaFormOptions,
) {
  const surfaceIdentity = useContext(HostSchemaFormSurfaceContext)
  const initial = useRef({ identity, value: structuredClone(value) })
  if (initial.current.identity !== identity) initial.current = { identity, value: structuredClone(value) }
  const baseline = providedBaseline ?? initial.current.value
  const changeField = (path: readonly string[], next: unknown) => {
    if (disabled) return
    assertPath(path)
    const draft = setAtPath(value, path, next, false) as Record<string, unknown>
    onChange(schemaFormSnapshot(schema, draft, locale))
  }
  const id = useId()
  const projected = useMemo(() =>
    fields(schema as SchemaNode, value, value, identity, locale).map(field => {
      let node: SchemaNode | undefined = schema as SchemaNode
      for (const segment of field.path) node = node?.dict?.[segment]
      return field.hasDefault === true ? { ...field, defaultValue: node?.meta?.default } : field
    }), [
    schema,
    value,
    baseline,
    identity,
    locale,
  ])
  const snapshot = useMemo(() => schemaFormSnapshot(schema, value, locale), [schema, value, locale])
  const validationCallback = useRef(onValidationChange)
  useLayoutEffect(() => {
    validationCallback.current = onValidationChange
  }, [onValidationChange])
  useEffect(() => {
    validationCallback.current?.(snapshot)
  }, [snapshot])
  const body = (
    <div className="cxf-form-body">
      <div className="cxf-form-grid">
        {projected.filter(field => fieldPaths === undefined || fieldPaths.includes(field.path.join('.'))).map(field => (
          <HostFieldRow
            key={`${identity}/${JSON.stringify(field.path)}`}
            field={field}
            {...(fieldIcons?.[field.path.join('.')] === undefined
              ? {}
              : { iconOverride: fieldIcons[field.path.join('.')] })}
            {...(choiceIcons?.[field.path.join('.')] === undefined
              ? {}
              : { choiceIcons: choiceIcons[field.path.join('.')] })}
            {...(choiceLabels?.[field.path.join('.')] === undefined
              ? {}
              : { choiceLabels: choiceLabels[field.path.join('.')] })}
            {...(choiceLabels === undefined ? {} : { nestedChoiceLabels: choiceLabels })}
            value={field.value}
            locale={locale}
            changed={JSON.stringify(field.value) !== JSON.stringify(ownValue(baseline, field.path))}
            disabled={disabled}
            fieldActions="menu"
            {...(renderArrayItemCards?.[field.path.join('.')] === undefined
              ? {}
              : { renderArrayItemCard: renderArrayItemCards[field.path.join('.')] })}
            {...(renderArrayEmptyStates?.[field.path.join('.')] === undefined
              ? {}
              : { renderArrayEmptyState: renderArrayEmptyStates[field.path.join('.')] })}
            {...(renderArrayItemSupplement === undefined ? {} : { renderArrayItemSupplement })}
            onUseDefault={() => {
              if (field.hasDefault === true) changeField(field.path, structuredClone(field.defaultValue))
            }}
            onRollback={() => changeField(field.path, structuredClone(ownValue(baseline, field.path)))}
            onCopyPath={() => {
              const clipboard = window.navigator.clipboard
              if (typeof clipboard?.writeText === 'function') {
                void clipboard.writeText(field.path.join('.')).catch(() => undefined)
              }
            }}
            idPrefix={`${id}-${identity}`}
            {...(snapshot.issues.find(issue => JSON.stringify(issue.path) === JSON.stringify(field.path))?.message
              ? {
                issueText: snapshot.issues.find(issue => JSON.stringify(issue.path) === JSON.stringify(field.path))!
                  .message,
              }
              : {})}
            onChange={next => {
              changeField(field.path, next)
            }}
          />
        ))}
      </div>
      {snapshot.issues.filter(issue => issue.path.length === 0).map((issue, index) => (
        <p key={index} role="alert" className="cxf-error">{issue.message}</p>
      ))}
    </div>
  )
  return surfaceIdentity === identity ? body : (
    <SchemaFormTheme identity={identity}>
      <HostFormPageStack resetKey={identity}>
        <HostFormPage>{body}</HostFormPage>
      </HostFormPageStack>
    </SchemaFormTheme>
  )
}
