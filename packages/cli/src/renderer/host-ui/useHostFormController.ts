import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { type FormDescriptor, FormDraft, type FormPrimitive, resolveFormPresenter } from '@cordisx/schemastery-ui'
import type { CordisXConfigFieldSnapshot } from '../../contracts.js'
import type { ConfigMutationOperation } from '../configuration.js'
import type { ManagerModel, ManagerPluginSnapshot } from '../manager.js'
import { managerCopy } from '../ui-copy.js'
import type { HostFormState } from './HostFormActions.js'
import {
  canReviewHostFormDraft,
  groupHostFormFields,
  isSensitiveHostField,
  projectHostFormDraft,
  useHostFormRevision,
  useStandaloneDraftWarning,
} from './HostFormRevision.js'
import { hostFormValidationIssueText } from './HostFormValidation.js'

export function pathKey(field: CordisXConfigFieldSnapshot): string {
  return field.path.join('.')
}

export function humanizeFieldName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, character => character.toLocaleUpperCase())
}

export function descriptor(field: CordisXConfigFieldSnapshot): FormDescriptor {
  return {
    path: field.path,
    type: field.type as FormDescriptor['type'],
    ...(field.role === undefined ? {} : { role: field.role }),
    ...(field.label === undefined ? {} : { label: field.label }),
    ...(field.description === undefined ? {} : { description: field.description }),
    required: field.required,
    disabled: field.disabled,
    ...(field.hasDefault === true ? { defaultValue: field.defaultValue } : {}),
    ...(field.min === undefined ? {} : { min: field.min }),
    ...(field.max === undefined ? {} : { max: field.max }),
    ...(field.step === undefined ? {} : { step: field.step }),
    ...(field.choices === undefined ? {} : { choices: field.choices }),
    ...(field.arrayItemType === undefined ? {} : { itemType: field.arrayItemType }),
    ...(field.arrayItemSchema === undefined ? {} : { item: { path: [...field.path, '*'], type: 'object' } }),
    ...(field.presenter === undefined ? {} : { presentation: field.presenter }),
  }
}

export function primitive(field: CordisXConfigFieldSnapshot): FormPrimitive | 'sensitive-unavailable' {
  if (isSensitiveHostField(field)) return 'sensitive-unavailable'
  return resolveFormPresenter(descriptor(field)).primitive
}

export function fullWidth(resolved: ReturnType<typeof primitive>): boolean {
  return [
    'textarea',
    'json-textarea',
    'path-input',
    'tag-input',
    'multi-select',
    'object-array',
    'unsupported',
    'sensitive-unavailable',
  ].includes(resolved)
}

export function numericProps(field: Pick<CordisXConfigFieldSnapshot, 'min' | 'max' | 'step'>) {
  return {
    ...(field.min === undefined ? {} : { min: field.min }),
    ...(field.max === undefined ? {} : { max: field.max }),
    ...(field.step === undefined ? {} : { step: field.step }),
  }
}

export function isDiscreteHostPrimitive(resolved: ReturnType<typeof primitive>): boolean {
  return resolved === 'switch'
    || resolved === 'checkbox'
    || resolved === 'radio'
    || resolved === 'select'
    || resolved === 'multi-select'
    || resolved === 'date-picker'
    || resolved === 'time-picker'
    || resolved === 'color-picker'
    || resolved === 'tag-input'
    || resolved === 'object-array'
}

function buildDraftForOps(
  opsMap: ReadonlyMap<string, ConfigMutationOperation>,
  currentFields: readonly CordisXConfigFieldSnapshot[],
): FormDraft {
  const next = new FormDraft(Object.fromEntries(currentFields.map(field => [pathKey(field), field.value])))
  for (const operation of opsMap.values()) {
    if (operation.op === 'unset') next.unset(operation.path)
    else next.set(operation.path, operation.value)
  }
  return next
}

export function useHostFormController({
  model,
  plugin,
  shell,
  saveMode,
  autoSaveDebounceMs,
}: {
  readonly model: ManagerModel
  readonly plugin: ManagerPluginSnapshot
  readonly shell: RefObject<HTMLDivElement | null>
  readonly saveMode: 'auto' | 'manual'
  readonly autoSaveDebounceMs: number
}) {
  const [committedValues, setCommittedValues] = useState<ReadonlyMap<string, unknown>>(() => new Map())
  const [draftOperations, setDraftOperations] = useState<ReadonlyMap<string, ConfigMutationOperation>>(() => new Map())
  const draftOperationsRef = useRef<ReadonlyMap<string, ConfigMutationOperation>>(draftOperations)
  draftOperationsRef.current = draftOperations
  const [saving, setSaving] = useState(false)
  const [subpageDepth, setSubpageDepth] = useState(0)
  const subpageDepthRef = useRef(subpageDepth)
  subpageDepthRef.current = subpageDepth
  const [message, setMessage] = useState<string>()
  const [formState, setFormState] = useState<HostFormState>('pristine')
  const locale = model.snapshot().localization.locale
  const submission = useRef(0)
  const submitting = useRef(false)
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const queuedAutoSaveRef = useRef(false)

  const clearAutoSaveTimer = () => {
    if (autoSaveTimerRef.current !== undefined) {
      clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = undefined
    }
  }

  const activeDraft = draftOperations.size > 0 || subpageDepth > 0 || saving
  const revision = useHostFormRevision({
    plugin,
    active: activeDraft,
    reviewBlocked: saving || subpageDepth > 0,
    reset: () => {
      clearAutoSaveTimer()
      queuedAutoSaveRef.current = false
      submission.current += 1
      submitting.current = false
      setSaving(false)
      setSubpageDepth(0)
      setCommittedValues(new Map())
      const emptyOps = new Map<string, ConfigMutationOperation>()
      draftOperationsRef.current = emptyOps
      setDraftOperations(emptyOps)
      setFormState('pristine')
      setMessage(undefined)
    },
  })
  useStandaloneDraftWarning(shell, activeDraft)
  useEffect(() => () => {
    clearAutoSaveTimer()
    queuedAutoSaveRef.current = false
    submission.current += 1
  }, [])

  const fields = useMemo(() =>
    projectHostFormDraft({
      baseline: revision.configuration.fields,
      latest: plugin.configuration.fields,
      committed: committedValues,
      sameSource: revision.sameSource,
    }), [
    committedValues,
    plugin.configuration.fields,
    revision.configuration.fields,
    revision.sameSource,
  ])
  const groups = useMemo(() => groupHostFormFields(fields), [fields])
  const formDraft = useMemo(() => buildDraftForOps(draftOperations, fields), [draftOperations, fields])
  const operations = [...draftOperations.values()]
  const compatible = canReviewHostFormDraft(operations, revision.configuration.fields, plugin.configuration.fields)
  const blockedDraft = revision.stale || !compatible
  const visibleState = blockedDraft && !saving ? 'conflict' : formState
  const visibleMessage = blockedDraft && !saving ? managerCopy(locale, 'form.conflict-retained') : message

  const expectedRevisionRef = useRef(revision.expectedRevision)
  expectedRevisionRef.current = revision.expectedRevision
  const fieldsRef = useRef(fields)
  fieldsRef.current = fields
  const blockedDraftRef = useRef(blockedDraft)
  blockedDraftRef.current = blockedDraft

  const commitDraftOperations = (options?: { readonly focusInvalid?: boolean; readonly silentSuccess?: boolean }) => {
    const currentOpsMap = draftOperationsRef.current
    const currentOps = [...currentOpsMap.values()]
    const currentFields = fieldsRef.current
    if (
      model.updatePluginConfig === undefined || !plugin.configuration.writable || currentOps.length === 0
      || blockedDraftRef.current || subpageDepthRef.current > 0
    ) {
      return
    }
    if (submitting.current) {
      if (saveMode === 'auto') queuedAutoSaveRef.current = true
      return
    }
    const candidateDraft = buildDraftForOps(currentOpsMap, currentFields)
    const invalid = currentFields.find(field =>
      !field.disabled && primitive(field) !== 'sensitive-unavailable'
      && hostFormValidationIssueText(field, candidateDraft.value(field.path, field.defaultValue), locale) !== undefined
    )
    if (invalid !== undefined) {
      flushSync(() => setFormState('error'))
      if (options?.focusInvalid === true) {
        setMessage(managerCopy(locale, 'form.fix-invalid-fields'))
        shell.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
      }
      return
    }
    const committedSnapshot = new Map(currentOpsMap)
    const currentSubmission = ++submission.current
    submitting.current = true
    queuedAutoSaveRef.current = false
    setSaving(true)
    setFormState('saving')
    setMessage(undefined)
    void model.updatePluginConfig(plugin.id, expectedRevisionRef.current, currentOps)
      .then(() => {
        if (submission.current !== currentSubmission) return
        setCommittedValues(prev => {
          const next = new Map(prev)
          for (const field of currentFields) {
            const key = pathKey(field)
            if (committedSnapshot.has(key)) {
              next.set(key, candidateDraft.value(field.path, field.defaultValue))
            }
          }
          return next
        })
        const remaining = new Map(draftOperationsRef.current)
        for (const [key, committedOp] of committedSnapshot.entries()) {
          if (remaining.get(key) === committedOp) remaining.delete(key)
        }
        draftOperationsRef.current = remaining
        setDraftOperations(remaining)
        if (remaining.size > 0 && saveMode === 'auto') {
          setFormState('dirty')
          queuedAutoSaveRef.current = true
        } else {
          setFormState('saved')
          setMessage(options?.silentSuccess === true ? undefined : managerCopy(locale, 'form.configuration-saved'))
        }
      })
      .catch(error => {
        if (submission.current !== currentSubmission) return
        const text = error instanceof Error ? error.message : String(error)
        const conflict = /conflict|revision/iu.test(text)
        setFormState(conflict ? 'conflict' : 'error')
        setMessage(conflict ? managerCopy(locale, 'form.conflict-retained') : text)
      })
      .finally(() => {
        if (submission.current !== currentSubmission) return
        submitting.current = false
        setSaving(false)
        if (queuedAutoSaveRef.current && saveMode === 'auto' && draftOperationsRef.current.size > 0) {
          queuedAutoSaveRef.current = false
          commitDraftOperations({ focusInvalid: false, silentSuccess: true })
        }
      })
  }

  const flushPendingAutoSave = () => {
    if (saveMode !== 'auto' || autoSaveTimerRef.current === undefined) return
    clearAutoSaveTimer()
    commitDraftOperations({ focusInvalid: false, silentSuccess: true })
  }

  const change = (field: CordisXConfigFieldSnapshot, operation: ConfigMutationOperation, discrete?: boolean) => {
    const nextOps = new Map(draftOperationsRef.current)
    nextOps.set(pathKey(field), operation)
    draftOperationsRef.current = nextOps
    flushSync(() => {
      setFormState('dirty')
      setMessage(undefined)
      setDraftOperations(nextOps)
    })
    if (saveMode !== 'auto' || !plugin.configuration.writable || model.updatePluginConfig === undefined) return
    clearAutoSaveTimer()
    const candidateDraft = buildDraftForOps(nextOps, fieldsRef.current)
    const invalid = fieldsRef.current.find(entry =>
      !entry.disabled && primitive(entry) !== 'sensitive-unavailable'
      && hostFormValidationIssueText(entry, candidateDraft.value(entry.path, entry.defaultValue), locale) !== undefined
    )
    if (invalid !== undefined) {
      setFormState('error')
      return
    }
    const immediate = discrete ?? isDiscreteHostPrimitive(primitive(field))
    if (immediate) {
      commitDraftOperations({ focusInvalid: false, silentSuccess: true })
      return
    }
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = undefined
      commitDraftOperations({ focusInvalid: false, silentSuccess: true })
    }, autoSaveDebounceMs)
  }

  const rollback = (field: CordisXConfigFieldSnapshot) => {
    const nextOps = new Map(draftOperationsRef.current)
    nextOps.delete(pathKey(field))
    draftOperationsRef.current = nextOps
    setDraftOperations(nextOps)
    if (nextOps.size === 0) {
      clearAutoSaveTimer()
      setFormState('pristine')
      setMessage(undefined)
    }
  }

  const undoAll = () => {
    clearAutoSaveTimer()
    const emptyOps = new Map<string, ConfigMutationOperation>()
    draftOperationsRef.current = emptyOps
    setDraftOperations(emptyOps)
    setFormState('pristine')
    setMessage(undefined)
  }

  const reviewConflict = () => {
    if (!revision.review()) return
    clearAutoSaveTimer()
    setCommittedValues(new Map())
    setFormState('dirty')
    setMessage(undefined)
    if (saveMode === 'auto' && draftOperationsRef.current.size > 0) {
      expectedRevisionRef.current = plugin.configuration.revision
      blockedDraftRef.current = false
      commitDraftOperations({ focusInvalid: false, silentSuccess: true })
    }
  }

  return {
    locale,
    fields,
    groups,
    formDraft,
    operations,
    saving,
    formState,
    visibleState,
    visibleMessage,
    compatible,
    blockedDraft,
    revision,
    setSubpageDepth,
    setMessage,
    clearAutoSaveTimer,
    commitDraftOperations,
    flushPendingAutoSave,
    change,
    rollback,
    undoAll,
    reviewConflict,
  }
}
