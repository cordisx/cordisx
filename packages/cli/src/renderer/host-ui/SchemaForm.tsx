import { HostThemeProjection } from '../host-theme.js'
import { createContext, type ReactNode, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import type { SchemaFormOptionsV1, SchemaFormSnapshotV1 } from '@cordisx/protocol/schema-form/v1'
import type { CordisXConfigFieldSnapshot } from '../../contracts.js'
import type {
  DeclarativeSchemaFormOptionsV1,
  SchemaFormActionPropsV1,
  SchemaFormFieldV1,
  SchemaFormVisibleWhenV1,
} from '../../ui.js'
import type { SchemaNode } from '../configuration/model.js'
import { fields as projectSchemaFields } from '../configuration/form-presentation.js'
import { assertPath, ownValue, setAtPath } from '../configuration/values.js'
import { managerCopy, productLocale } from '../ui-copy.js'
import { HOST_FORM_REACT_STYLES, HostFieldRow } from './HostForm.js'
import { groupHostFormFields } from './HostFormRevision.js'
import { hostFormValidationIssueText } from './HostFormValidation.js'
import { HostFormPage, HostFormPageStack } from './HostFormPages.js'
import { HostSurfaceIcon } from './HostSurfaceIcon.js'
import { hasExternalHostStyles, HOST_TDESIGN_REACT_STYLES } from './tdesign-styles.js'
import type { SemanticIconKey } from '../../icon-theme-contracts.js'
import type { HostFormChoiceIcons, HostFormChoiceLabels } from './HostRadioChoices.js'

function resolveDeclarativeValues(
  declarativeFields: readonly SchemaFormFieldV1[],
  value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  let resolved: Record<string, unknown> = value as Record<string, unknown>
  for (const field of declarativeFields) {
    if (!Object.hasOwn(field, 'defaultValue')) continue
    const path = field.key.split('.')
    assertPath(path)
    if (ownValue(resolved, path) === undefined) {
      resolved = setAtPath(resolved, path, field.defaultValue, false) as Record<string, unknown>
    }
  }
  return resolved
}

function evaluateVisibleWhen(
  rule: SchemaFormVisibleWhenV1 | undefined,
  resolvedValues: Readonly<Record<string, unknown>>,
): boolean {
  if (rule === undefined) return true
  if (typeof rule === 'function') return Boolean(rule(resolvedValues))
  const path = rule.field.split('.')
  assertPath(path)
  const actual = ownValue(resolvedValues, path)
  if (Object.hasOwn(rule, 'equals') && !Object.is(actual, rule.equals)) return false
  if (Object.hasOwn(rule, 'notEquals') && Object.is(actual, rule.notEquals)) return false
  if (Array.isArray(rule.in) && !rule.in.includes(actual as string | number | boolean)) return false
  if (rule.truthy !== undefined && Boolean(actual) !== rule.truthy) return false
  return true
}

function filterVisibleDeclarativeFields(
  declarativeFields: readonly SchemaFormFieldV1[],
  value: Readonly<Record<string, unknown>>,
): readonly SchemaFormFieldV1[] {
  const resolvedValues = resolveDeclarativeValues(declarativeFields, value)
  return declarativeFields.filter(field => evaluateVisibleWhen(field.visibleWhen, resolvedValues))
}

function projectDeclarativeFields(
  declarativeFields: readonly SchemaFormFieldV1[],
  value: Readonly<Record<string, unknown>>,
  identity: string,
): {
  readonly projected: CordisXConfigFieldSnapshot[]
  readonly visibleSources: readonly SchemaFormFieldV1[]
} {
  const visibleSources = filterVisibleDeclarativeFields(declarativeFields, value)
  const projected = visibleSources.map(field => {
    const path = field.key.split('.')
    assertPath(path)
    const hasDefault = Object.hasOwn(field, 'defaultValue')
    const rawValue = ownValue(value, path)
    const resolvedValue = rawValue === undefined && hasDefault ? field.defaultValue : rawValue
    const type = field.type === 'boolean'
      ? 'boolean'
      : field.type === 'integer'
      ? (field.min !== undefined && field.min < 0 ? 'number' : 'natural')
      : field.type === 'number'
      ? 'number'
      : 'string'
    const role = field.type === 'boolean'
      ? (field.role ?? 'switch')
      : field.type === 'radio'
      ? 'radio'
      : field.type === 'shortcut'
      ? 'shortcut'
      : field.type === 'custom'
      ? (field.role ?? 'custom')
      : field.secret === true
      ? 'password'
      : field.role
    const choices = field.options?.map(option => ({
      label: option.label,
      value: option.value,
      ...(option.icon === undefined ? {} : { icon: option.icon }),
    }))
    const step = field.step ?? (field.type === 'integer' ? 1 : undefined)
    return {
      namespace: identity,
      path,
      type,
      ...(role === undefined ? {} : { role }),
      label: field.label,
      ...(field.description === undefined ? {} : { description: field.description }),
      ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
      ...(field.readOnly === undefined ? {} : { readOnly: field.readOnly }),
      ...(field.copyable === undefined ? {} : { copyable: field.copyable }),
      value: resolvedValue,
      ...(hasDefault ? { hasDefault: true, defaultValue: field.defaultValue } : {}),
      disabled: field.disabled === true,
      required: field.required === true,
      ...(field.min === undefined ? {} : { min: field.min }),
      ...(field.max === undefined ? {} : { max: field.max }),
      ...(step === undefined ? {} : { step }),
      ...(choices === undefined ? {} : { choices }),
      ...(field.icon === undefined ? {} : { surfaceIcon: field.icon }),
      ...(field.shortcut === undefined ? {} : { shortcut: field.shortcut }),
      ...(field.group === undefined ? {} : { group: field.group }),
    }
  })
  return { projected, visibleSources }
}

export function declarativeSchemaFormSnapshot(
  declarativeFields: readonly SchemaFormFieldV1[],
  value: Readonly<Record<string, unknown>>,
  locale: string,
  identity = 'embedded',
): SchemaFormSnapshotV1 {
  const { projected, visibleSources } = projectDeclarativeFields(declarativeFields, value, identity)
  const issues: { readonly path: readonly string[]; readonly message: string }[] = []
  for (let index = 0; index < projected.length; index += 1) {
    const field = projected[index]!
    const source = visibleSources[index]!
    if (field.readOnly === true || source.type === 'custom' || source.type === 'shortcut') continue
    let message = hostFormValidationIssueText(field, field.value, locale)
    if (
      message === undefined
      && source.type === 'integer'
      && typeof field.value === 'number'
      && !Number.isInteger(field.value)
    ) {
      message = productLocale(locale) === 'zh-CN' ? '请输入整数' : 'Enter an integer'
    }
    if (message !== undefined) issues.push({ path: [...field.path], message })
  }
  return { value, valid: issues.length === 0, issues }
}

export function schemaFormSnapshot(
  schema: SchemaFormOptionsV1['schema'],
  value: SchemaFormOptionsV1['value'],
  locale: string,
): SchemaFormSnapshotV1 {
  if (schema.type !== 'object' || schema['~standard'].vendor !== 'schemastery') {
    return { value, valid: false, issues: [{ path: [], message: 'Only Schemastery object schemas are supported' }] }
  }
  const projected = projectSchemaFields(schema as SchemaNode, value, value, 'embedded', locale)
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

function SchemaFormTheme({ identity, fill = false, externalStyles = false, children }: {
  readonly identity: string
  readonly fill?: boolean
  readonly externalStyles?: boolean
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
        {externalStyles || hasExternalHostStyles(typeof document === 'undefined' ? undefined : document)
          ? null
          : <style>{HOST_TDESIGN_REACT_STYLES + HOST_FORM_REACT_STYLES}</style>}
        {children}
      </div>
    </ConfigProvider>
  )
}

const HostSchemaFormSurfaceContext = createContext<string | undefined>(undefined)

interface HostSchemaFormInternalExtras {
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
  readonly fieldActions?: 'static' | 'menu'
  /** Host-authored forms may bind stable DOM control IDs, explicit field errors, or transient secret capture markers. */
  readonly controlIds?: Readonly<Record<string, string>>
  readonly fieldErrors?: Readonly<Record<string, string>>
  readonly transientSecretPaths?: readonly string[]
  readonly externalStyles?: boolean
}

export type HostSchemaFormOptions =
  | (SchemaFormOptionsV1 & SchemaFormActionPropsV1 & HostSchemaFormInternalExtras & { readonly fields?: undefined })
  | (DeclarativeSchemaFormOptionsV1 & HostSchemaFormInternalExtras)

/** Host shell integration only; the public embedded SchemaForm contract remains unchanged. */
export function HostSchemaFormPage({ form, footer, toolbar, externalStyles, children }: {
  readonly form: HostSchemaFormOptions
  readonly footer: ReactNode
  readonly toolbar?: ReactNode
  readonly externalStyles?: boolean
  readonly children?: ReactNode
}) {
  return (
    <SchemaFormTheme
      identity={form.identity}
      fill
      externalStyles={externalStyles === true || form.externalStyles === true}
    >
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

function SchemaFormFooter({
  locale,
  dirty,
  saving,
  disabled,
  valid,
  statusMessage,
  resetLabel,
  submitLabel,
  onReset,
  onSubmit,
}: {
  readonly locale: string
  readonly dirty: boolean
  readonly saving: boolean
  readonly disabled: boolean
  readonly valid: boolean
  readonly statusMessage?: string | undefined
  readonly resetLabel?: string | undefined
  readonly submitLabel?: string | undefined
  readonly onReset: () => void
  readonly onSubmit: () => void
}) {
  const statusText = statusMessage !== undefined
    ? statusMessage
    : saving
    ? managerCopy(locale, 'form.saving')
    : dirty
    ? `${managerCopy(locale, 'form.dirty-prefix')} · ${managerCopy(locale, 'form.apply-live')}`
    : ''
  return (
    <div className="cxf-form-actions">
      <div className="cxf-status" data-state={saving ? 'saving' : dirty ? 'dirty' : 'pristine'} role="status">
        {statusText}
      </div>
      <div className="cxf-form-action-buttons">
        <Button
          tag="button"
          type="button"
          variant="outline"
          icon={<HostSurfaceIcon token="host:reset" />}
          disabled={disabled || saving || !dirty}
          data-schema-form-reset="true"
          onClick={onReset}
        >
          {resetLabel ?? managerCopy(locale, 'form.undo-changes')}
        </Button>
        <Button
          tag="button"
          type="button"
          theme="primary"
          icon={<HostSurfaceIcon token="host:save" />}
          loading={saving}
          disabled={disabled || saving || !dirty || !valid}
          data-schema-form-submit="true"
          onClick={onSubmit}
        >
          {submitLabel ?? managerCopy(locale, 'form.save-configuration')}
        </Button>
      </div>
    </div>
  )
}

function isDiscreteSchemaField(field: CordisXConfigFieldSnapshot): boolean {
  if (field.type === 'boolean' || field.type === 'array') return true
  if (field.choices !== undefined && field.choices.length > 0) return true
  return field.role === 'radio'
    || field.role === 'shortcut'
    || field.role === 'custom'
    || field.role === 'checkbox'
    || field.role === 'switch'
    || field.role === 'date'
    || field.role === 'datetime'
    || field.role === 'time'
    || field.role === 'color'
}

/** Public embedded body; field projection, presenters, validation and nested editors are Host-owned. */
function SchemaFormImpl(props: HostSchemaFormOptions) {
  const {
    identity,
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
    fieldActions,
    controlIds,
    fieldErrors,
    transientSecretPaths,
    externalStyles,
    baseline: providedBaseline,
    onChange,
    onValidationChange,
    onSubmit,
    onReset,
    saving = false,
    confirmActions = false,
    autoSaveDebounceMs = 550,
    hideFooter = false,
    submitLabel,
    resetLabel,
    statusMessage,
    dirty: providedDirty,
    renderGroupHeaderActions,
    renderGroupLead,
    fieldBadges,
    fieldLabelActions,
    fieldControlTrailers,
    renderFieldControls,
  } = props
  const declarativeFields = props.fields
  const schema = props.schema
  const surfaceIdentity = useContext(HostSchemaFormSurfaceContext)
  const initial = useRef({ identity, value: structuredClone(value) })
  if (initial.current.identity !== identity) initial.current = { identity, value: structuredClone(value) }
  const baseline = providedBaseline ?? initial.current.value
  const autoSaveEnabled = onSubmit !== undefined && confirmActions !== true
  const effectiveDisabled = disabled || (confirmActions === true && saving)

  const onSubmitRef = useRef(onSubmit)
  useLayoutEffect(() => {
    onSubmitRef.current = onSubmit
  }, [onSubmit])
  const identityRef = useRef(identity)
  identityRef.current = identity
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pendingAutoSaveRef = useRef<SchemaFormSnapshotV1 | undefined>(undefined)
  const inFlightAutoSaveRef = useRef(false)
  const queuedAutoSaveRef = useRef<SchemaFormSnapshotV1 | undefined>(undefined)

  const clearAutoSaveTimer = () => {
    if (autoSaveTimerRef.current !== undefined) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = undefined
    }
  }

  useEffect(() => () => {
    clearAutoSaveTimer()
    pendingAutoSaveRef.current = undefined
    queuedAutoSaveRef.current = undefined
  }, [identity])

  const runAutoSave = (candidate: SchemaFormSnapshotV1) => {
    if (!autoSaveEnabled || !candidate.valid || onSubmitRef.current === undefined) return
    if (inFlightAutoSaveRef.current) {
      queuedAutoSaveRef.current = candidate
      return
    }
    pendingAutoSaveRef.current = undefined
    queuedAutoSaveRef.current = undefined
    inFlightAutoSaveRef.current = true
    const activeIdentity = identityRef.current
    void Promise.resolve(onSubmitRef.current(candidate))
      .catch(() => undefined)
      .finally(() => {
        inFlightAutoSaveRef.current = false
        if (identityRef.current !== activeIdentity) {
          queuedAutoSaveRef.current = undefined
          return
        }
        const queued = queuedAutoSaveRef.current
        queuedAutoSaveRef.current = undefined
        if (queued !== undefined && queued.valid) {
          runAutoSave(queued)
        }
      })
  }

  const flushPendingAutoSave = () => {
    if (!autoSaveEnabled) return
    const pending = pendingAutoSaveRef.current
    if (autoSaveTimerRef.current === undefined || pending === undefined) return
    clearAutoSaveTimer()
    pendingAutoSaveRef.current = undefined
    if (pending.valid) runAutoSave(pending)
  }

  const computeSnapshot = (candidate: Readonly<Record<string, unknown>>): SchemaFormSnapshotV1 =>
    declarativeFields !== undefined
      ? declarativeSchemaFormSnapshot(declarativeFields, candidate, locale, identity)
      : schemaFormSnapshot(schema!, candidate, locale)

  const changeField = (path: readonly string[], next: unknown, discrete = false) => {
    if (effectiveDisabled) return
    assertPath(path)
    const draft = setAtPath(value, path, next, false) as Record<string, unknown>
    const nextSnapshot = computeSnapshot(draft)
    onChange(nextSnapshot)
    if (!autoSaveEnabled) return
    clearAutoSaveTimer()
    if (!nextSnapshot.valid) {
      pendingAutoSaveRef.current = undefined
      queuedAutoSaveRef.current = undefined
      return
    }
    if (discrete) {
      runAutoSave(nextSnapshot)
      return
    }
    pendingAutoSaveRef.current = nextSnapshot
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = undefined
      const latest = pendingAutoSaveRef.current
      pendingAutoSaveRef.current = undefined
      if (latest !== undefined && latest.valid) runAutoSave(latest)
    }, autoSaveDebounceMs)
  }
  const id = useId()
  const projected = useMemo(() => {
    if (declarativeFields !== undefined) {
      return projectDeclarativeFields(declarativeFields, value, identity).projected
    }
    return projectSchemaFields(schema as SchemaNode, value, value, identity, locale).map(field => {
      let node: SchemaNode | undefined = schema as SchemaNode
      for (const segment of field.path) node = node?.dict?.[segment]
      return field.hasDefault === true ? { ...field, defaultValue: node?.meta?.default } : field
    })
  }, [
    declarativeFields,
    schema,
    value,
    baseline,
    identity,
    locale,
  ])
  const visibleFields = useMemo(
    () => projected.filter(field => fieldPaths === undefined || fieldPaths.includes(field.path.join('.'))),
    [projected, fieldPaths],
  )
  const hasGroups = useMemo(() => visibleFields.some(field => field.group !== undefined), [visibleFields])
  const groups = useMemo(() => (hasGroups ? groupHostFormFields(visibleFields) : []), [hasGroups, visibleFields])
  const snapshot = useMemo(() => computeSnapshot(value), [declarativeFields, schema, value, locale, identity])
  const validationCallback = useRef(onValidationChange)
  useLayoutEffect(() => {
    validationCallback.current = onValidationChange
  }, [onValidationChange])
  useEffect(() => {
    validationCallback.current?.(snapshot)
  }, [snapshot])

  const computedDirty = useMemo(() => {
    return visibleFields.some(field => {
      if (field.readOnly === true) return false
      const current = ownValue(value, field.path)
      const base = ownValue(baseline, field.path)
      return JSON.stringify(current) !== JSON.stringify(base)
    })
  }, [visibleFields, value, baseline])
  const dirty = providedDirty ?? computedDirty

  const renderFieldRow = (field: CordisXConfigFieldSnapshot) => {
    const pathKey = field.path.join('.')
    const externalError = fieldErrors?.[pathKey]
    const matchingIssue = externalError !== undefined
      ? undefined
      : snapshot.issues.find(issue => JSON.stringify(issue.path) === JSON.stringify(field.path))
    const issueText = externalError ?? matchingIssue?.message
    const sharedProps = {
      field,
      ...(fieldIcons?.[pathKey] === undefined ? {} : { iconOverride: fieldIcons[pathKey] }),
      ...(choiceIcons?.[pathKey] === undefined ? {} : { choiceIcons: choiceIcons[pathKey] }),
      ...(choiceLabels?.[pathKey] === undefined ? {} : { choiceLabels: choiceLabels[pathKey] }),
      ...(choiceLabels === undefined ? {} : { nestedChoiceLabels: choiceLabels }),
      ...(fieldBadges?.[pathKey] === undefined ? {} : { badges: fieldBadges[pathKey] }),
      ...(fieldLabelActions?.[pathKey] === undefined ? {} : { labelAction: fieldLabelActions[pathKey] }),
      ...(fieldControlTrailers?.[pathKey] === undefined ? {} : { controlTrailer: fieldControlTrailers[pathKey] }),
      ...(renderFieldControls?.[pathKey] === undefined ? {} : { renderFieldControl: renderFieldControls[pathKey] }),
      ...(controlIds?.[pathKey] === undefined ? {} : { controlId: controlIds[pathKey] }),
      ...(transientSecretPaths?.includes(pathKey) ? { transientSecret: true } : {}),
      value: field.value,
      locale,
      changed: field.readOnly !== true
        && JSON.stringify(field.value) !== JSON.stringify(ownValue(baseline, field.path)),
      disabled: effectiveDisabled,
      ...(renderArrayItemCards?.[pathKey] === undefined
        ? {}
        : { renderArrayItemCard: renderArrayItemCards[pathKey] }),
      ...(renderArrayEmptyStates?.[pathKey] === undefined
        ? {}
        : { renderArrayEmptyState: renderArrayEmptyStates[pathKey] }),
      ...(renderArrayItemSupplement === undefined ? {} : { renderArrayItemSupplement }),
      idPrefix: `${id}-${identity}`,
      ...(issueText === undefined ? {} : { issueText }),
      ...(externalError === undefined ? {} : { revealIssue: true }),
      onChange: (next: unknown) => {
        changeField(field.path, next, isDiscreteSchemaField(field))
      },
    }
    if (declarativeFields !== undefined || fieldActions === 'static') {
      return (
        <HostFieldRow
          key={`${identity}/${JSON.stringify(field.path)}`}
          {...sharedProps}
          fieldActions="static"
        />
      )
    }
    return (
      <HostFieldRow
        key={`${identity}/${JSON.stringify(field.path)}`}
        {...sharedProps}
        fieldActions="menu"
        onUseDefault={() => {
          if (field.hasDefault === true && field.readOnly !== true) {
            changeField(field.path, structuredClone(field.defaultValue), true)
          }
        }}
        onRollback={() => {
          if (field.readOnly !== true) changeField(field.path, structuredClone(ownValue(baseline, field.path)), true)
        }}
        onCopyPath={() => {
          const clipboard = window.navigator.clipboard
          if (typeof clipboard?.writeText === 'function') {
            void clipboard.writeText(pathKey).catch(() => undefined)
          }
        }}
      />
    )
  }

  const body = (
    <div
      className="cxf-form-body"
      onBlurCapture={flushPendingAutoSave}
      onKeyDownCapture={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLElement && event.target.tagName === 'INPUT') {
          flushPendingAutoSave()
        }
      }}
    >
      {hasGroups
        ? groups.map(([groupId, group]) => {
          const headerActions = renderGroupHeaderActions?.[groupId]
          const groupLead = renderGroupLead?.[groupId]
          const hasHeading = group.title !== undefined
            || group.description !== undefined
            || group.badge !== undefined
            || headerActions !== undefined
          return (
            <section key={groupId} className="cxf-section" data-schema-form-group={groupId}>
              {!hasHeading
                ? null
                : (
                  <header className="cxf-section-heading" data-has-actions={String(headerActions !== undefined)}>
                    <div className="cxf-section-heading-main">
                      {group.title === undefined && group.badge === undefined
                        ? null
                        : (
                          <div className="cxf-section-title-row">
                            {group.title === undefined ? null : <h3>{group.title}</h3>}
                            {group.badge === undefined
                              ? null
                              : (
                                <span
                                  className="cxf-section-badge"
                                  data-tone={group.badge.tone ?? 'neutral'}
                                >
                                  {group.badge.label}
                                </span>
                              )}
                          </div>
                        )}
                      {group.description === undefined ? null : <p>{group.description}</p>}
                    </div>
                    {headerActions === undefined ? null : <div className="cxf-section-actions">{headerActions}</div>}
                  </header>
                )}
              <div className="cxf-form-grid">
                {groupLead === undefined
                  ? null
                  : (
                    <div className="cxf-group-lead" data-schema-form-group-lead={groupId}>
                      {groupLead}
                    </div>
                  )}
                {group.fields.map(renderFieldRow)}
              </div>
            </section>
          )
        })
        : renderGroupHeaderActions?.default === undefined && renderGroupLead?.default === undefined
        ? (
          <div className="cxf-form-grid">
            {visibleFields.map(renderFieldRow)}
          </div>
        )
        : (
          <section className="cxf-section">
            {renderGroupHeaderActions?.default === undefined
              ? null
              : (
                <header className="cxf-section-heading" data-has-actions="true">
                  <div className="cxf-section-heading-main" />
                  <div className="cxf-section-actions">{renderGroupHeaderActions.default}</div>
                </header>
              )}
            <div className="cxf-form-grid">
              {renderGroupLead?.default === undefined
                ? null
                : (
                  <div className="cxf-group-lead" data-schema-form-group-lead="default">
                    {renderGroupLead.default}
                  </div>
                )}
              {visibleFields.map(renderFieldRow)}
            </div>
          </section>
        )}
      {snapshot.issues.filter(issue => issue.path.length === 0).map((issue, index) => (
        <p key={index} role="alert" className="cxf-error">{issue.message}</p>
      ))}
    </div>
  )

  const handleReset = () => {
    if (effectiveDisabled) return
    if (onReset !== undefined) {
      onReset()
      return
    }
    const nextValue = structuredClone(baseline) as Record<string, unknown>
    onChange(computeSnapshot(nextValue))
  }

  const handleSubmit = () => {
    if (effectiveDisabled || !dirty || !snapshot.valid || onSubmit === undefined) return
    void onSubmit(snapshot)
  }

  const builtInFooter = onSubmit !== undefined && confirmActions === true && !hideFooter
    ? (
      <SchemaFormFooter
        locale={locale}
        dirty={dirty}
        saving={saving}
        disabled={disabled}
        valid={snapshot.valid}
        statusMessage={statusMessage}
        resetLabel={resetLabel}
        submitLabel={submitLabel}
        onReset={handleReset}
        onSubmit={handleSubmit}
      />
    )
    : undefined

  return surfaceIdentity === identity
    ? body
    : (
      <SchemaFormTheme identity={identity} externalStyles={externalStyles === true}>
        <HostFormPageStack resetKey={identity}>
          <HostFormPage footer={builtInFooter}>{body}</HostFormPage>
        </HostFormPageStack>
      </SchemaFormTheme>
    )
}

export const SchemaForm = Object.assign(SchemaFormImpl, {
  supportsDeclarativeFields: true as const,
})
