import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Checkbox } from 'tdesign-react/es/checkbox/index.js'
import { ColorPicker } from 'tdesign-react/es/color-picker/index.js'
import { DatePicker } from 'tdesign-react/es/date-picker/index.js'
import { Dropdown, type DropdownOption } from 'tdesign-react/es/dropdown/index.js'
import { Form } from 'tdesign-react/es/form/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { InputNumber } from 'tdesign-react/es/input-number/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import { Slider } from 'tdesign-react/es/slider/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import { TagInput } from 'tdesign-react/es/tag-input/index.js'
import { Textarea } from 'tdesign-react/es/textarea/index.js'
import { TimePicker } from 'tdesign-react/es/time-picker/index.js'
import { resolveFormPresenter } from '@cordisx/schemastery-ui'
import type { CordisXConfigFieldSnapshot, CordisXJsonValue } from '../../contracts.js'
import type { SchemaFormCustomControlContextV1, SchemaFormFieldBadgeV1 } from '../../ui.js'
import type { ManagerModel, ManagerPluginSnapshot } from '../manager.js'
import { managerCopy } from '../ui-copy.js'
import { ArrayEditor, type ArrayEditorFieldRowRenderProps, type ArrayEditorProps } from './ArrayEditor.js'
import { HostFormPage, HostFormPageStack } from './HostFormPages.js'
import { HostFormActions } from './HostFormActions.js'
import { HostFormMessage } from './HostFormMessage.js'
import { HostSurfaceIcon } from './HostSurfaceIcon.js'
import { HostCopyableInput } from './HostCopyableInput.js'
import { HostIcon } from './HostIcon.js'
import { LazyShortcutRecorder } from './LazyRuntimePrimitives.js'
import {
  HOST_RADIO_CHOICE_STYLES,
  type HostFormChoiceIcons,
  type HostFormChoiceLabels,
  HostRadioChoices,
} from './HostRadioChoices.js'
import type { SemanticIconKey } from '../../icon-theme-contracts.js'
import { hostFormTagValues, hostFormValidationIssueText } from './HostFormValidation.js'
import {
  descriptor,
  fullWidth,
  humanizeFieldName,
  numericProps,
  pathKey,
  primitive,
  useHostFormController,
} from './useHostFormController.js'

export { hostFormValidationIssueText } from './HostFormValidation.js'
export { HOST_FORM_REACT_STYLES } from './HostForm.styles.js'

function Control({
  field,
  resolved,
  value,
  onChange,
  controlId,
  locale,
  transientSecret,
  choiceIcons,
  choiceLabels,
  nestedChoiceLabels,
  renderArrayItemCard,
  renderArrayEmptyState,
  renderArrayItemSupplement,
}: {
  readonly field: CordisXConfigFieldSnapshot
  readonly resolved: ReturnType<typeof primitive>
  readonly value: unknown
  readonly onChange: (value: unknown) => void
  readonly controlId?: string
  readonly locale: string
  readonly transientSecret?: boolean
  readonly choiceIcons?: HostFormChoiceIcons
  readonly choiceLabels?: HostFormChoiceLabels
  readonly nestedChoiceLabels?: Readonly<Record<string, HostFormChoiceLabels>>
  readonly renderArrayItemCard?: ArrayEditorProps['renderItemCard']
  readonly renderArrayEmptyState?: ArrayEditorProps['renderEmptyState']
  readonly renderArrayItemSupplement?: ArrayEditorProps['renderItemSupplement']
}) {
  // TDesign values exclude null. Stable option keys preserve every JSON scalar,
  // including null and distinct boolean, numeric and string schema choices.
  const choices = field.choices?.map((choice, index) => ({ label: choice.label, value: String(index) })) ?? []
  const choiceKey = (candidate: unknown) => {
    const index = field.choices?.findIndex(choice => Object.is(choice.value, candidate)) ?? -1
    return index < 0 ? '' : String(index)
  }
  const choiceValue = (key: unknown) => field.choices?.[Number(key)]?.value
  if (resolved === 'sensitive-unavailable') {
    return <div className="cxr-notice cxf-alert" role="note">{managerCopy(locale, 'form.sensitive-unavailable')}</div>
  }
  if (field.role === 'shortcut') {
    const sc = field.shortcut
    return (
      <LazyShortcutRecorder
        shortcutId={sc?.shortcutId ?? field.path.join('.')}
        value={typeof value === 'string' ? value : ''}
        {...(sc?.platform === undefined ? {} : { platform: sc.platform })}
        locale={locale}
        label={field.label ?? humanizeFieldName(field.path.at(-1)) ?? field.path.join('.')}
        {...(sc?.allowedPresets === undefined ? {} : { allowedPresets: sc.allowedPresets })}
        {...(sc?.restrictToPresets === true ? { restrictToPresets: true } : {})}
        {...(sc?.allowEmpty === undefined ? {} : { allowEmpty: sc.allowEmpty })}
        {...(sc?.customized === true ? { customized: true } : {})}
        disabled={field.disabled}
        {...(sc?.conflictLabels === undefined ? {} : { conflictLabels: sc.conflictLabels })}
        {...(sc?.editing === undefined ? {} : { editing: sc.editing })}
        {...(sc?.onEditingChange === undefined ? {} : { onEditingChange: sc.onEditingChange })}
        onChange={next => onChange(next)}
        {...(sc?.onReset === undefined ? {} : { onReset: sc.onReset })}
      />
    )
  }
  if (resolved === 'unsupported') return <div className="cxr-notice">{managerCopy(locale, 'form.unsupported')}</div>
  if (resolved === 'object-array') {
    return (
      <ArrayEditor
        field={field}
        value={Array.isArray(value) ? value as Record<string, unknown>[] : []}
        onChange={onChange}
        locale={locale}
        validateField={candidate => hostFormValidationIssueText(candidate, candidate.value, locale)}
        renderFieldRow={props => (
          <ArrayItemFieldRow
            {...props}
            locale={locale}
            {...(nestedChoiceLabels === undefined ? {} : { choiceLabels: nestedChoiceLabels })}
          />
        )}
        {...(renderArrayItemCard === undefined ? {} : { renderItemCard: renderArrayItemCard })}
        {...(renderArrayEmptyState === undefined ? {} : { renderEmptyState: renderArrayEmptyState })}
        {...(nestedChoiceLabels === undefined ? {} : { choiceLabels: nestedChoiceLabels })}
        {...(renderArrayItemSupplement === undefined ? {} : { renderItemSupplement: renderArrayItemSupplement })}
      />
    )
  }
  if (resolved === 'textarea') {
    return (
      <Textarea
        className="cxf-textarea"
        value={typeof value === 'string' ? value : ''}
        {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
        readonly={field.readOnly === true}
        autosize={{ minRows: 5, maxRows: 14 }}
        disabled={field.disabled}
        onChange={onChange}
      />
    )
  }
  if (resolved === 'json-textarea') {
    return (
      <Textarea
        className="cxf-textarea cxf-json"
        value={typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
        autosize={{ minRows: 5, maxRows: 18 }}
        disabled={field.disabled}
        onChange={text => {
          try {
            onChange(JSON.parse(text))
          } catch {
            onChange(text)
          }
        }}
      />
    )
  }
  if (resolved === 'checkbox') {
    return <Checkbox checked={value === true} disabled={field.disabled} onChange={onChange} />
  }
  if (resolved === 'switch') return <Switch value={value === true} disabled={field.disabled} onChange={onChange} />
  if (resolved === 'slider') {
    return (
      <div className="cxf-slider-control">
        <Slider
          value={typeof value === 'number' ? value : 0}
          {...numericProps(field)}
          disabled={field.disabled}
          onChange={onChange}
        />
        <InputNumber
          value={typeof value === 'number' ? value : ''}
          {...numericProps(field)}
          disabled={field.disabled}
          onChange={next => onChange(next === '' ? undefined : next)}
        />
      </div>
    )
  }
  if (resolved === 'number-input') {
    return (
      <InputNumber
        value={typeof value === 'number' ? value : ''}
        {...numericProps(field)}
        disabled={field.disabled}
        onChange={next => onChange(next === '' ? undefined : next)}
      />
    )
  }
  if (resolved === 'radio') {
    return (
      <HostRadioChoices
        field={field}
        value={value}
        onChange={onChange}
        {...(choiceIcons === undefined ? {} : { icons: choiceIcons })}
        {...(choiceLabels === undefined ? {} : { labels: choiceLabels })}
      />
    )
  }
  if (resolved === 'select') {
    return (
      <Select
        value={choiceKey(value)}
        options={choices}
        {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
        disabled={field.disabled}
        clearable={!field.required}
        onChange={(next, context) => onChange(context.trigger === 'clear' ? undefined : choiceValue(next))}
      />
    )
  }
  if (resolved === 'multi-select') {
    return (
      <Select
        multiple
        clearable
        value={Array.isArray(value) ? value.map(choiceKey) : []}
        options={choices}
        disabled={field.disabled}
        onChange={next => onChange(Array.isArray(next) ? next.map(choiceValue) : [])}
      />
    )
  }
  if (resolved === 'tag-input') {
    return (
      <TagInput
        value={Array.isArray(value) ? value.map(String) : []}
        {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
        disabled={field.disabled}
        onChange={next => onChange(hostFormTagValues(field.arrayItemType, next))}
      />
    )
  }
  if (resolved === 'date-picker') {
    return (
      <DatePicker
        value={typeof value === 'string' ? value : ''}
        enableTimePicker={field.role === 'datetime'}
        format={field.role === 'datetime' ? 'YYYY-MM-DD HH:mm:ss' : 'YYYY-MM-DD'}
        disabled={field.disabled}
        onChange={onChange}
      />
    )
  }
  if (resolved === 'time-picker') {
    return (
      <TimePicker
        format="HH:mm"
        value={typeof value === 'string' ? value : ''}
        disabled={field.disabled}
        onChange={onChange}
      />
    )
  }
  if (resolved === 'color-picker') {
    return (
      <ColorPicker
        format="HEX"
        enableAlpha={false}
        value={typeof value === 'string' ? value : ''}
        disabled={field.disabled}
        onChange={onChange}
      />
    )
  }
  if (field.copyable === true) {
    return (
      <HostCopyableInput
        {...(controlId === undefined ? {} : { controlId })}
        value={typeof value === 'string' ? value : ''}
        {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
        disabled={field.disabled}
        readOnly={field.readOnly !== false}
        locale={locale}
        onChange={onChange}
      />
    )
  }
  return (
    <Input
      {...(controlId === undefined ? {} : { id: controlId })}
      type={field.role === 'url' ? 'url' : field.role === 'password' ? 'password' : 'text'}
      value={typeof value === 'string' ? value : ''}
      {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
      readonly={field.readOnly === true}
      disabled={field.disabled}
      {...(field.role === 'password' ? { autocomplete: 'new-password' } : {})}
      {...(transientSecret === true ? { 'data-channel-credential-capture': 'true' } : {})}
      onChange={onChange}
    />
  )
}

function ArrayItemFieldRow(
  { field, controlId, issueText, onChange, locale, choiceLabels }: ArrayEditorFieldRowRenderProps & {
    readonly locale: string
    readonly choiceLabels?: Readonly<Record<string, HostFormChoiceLabels>>
  },
) {
  const path = field.path.filter((_, index) => index % 2 === 0).join('.')
  return (
    <HostFieldRow
      field={field}
      value={field.value}
      changed={false}
      locale={locale}
      idPrefix={`array-item-${controlId}`}
      controlId={controlId}
      {...(issueText === undefined ? {} : { issueText })}
      fieldActions="static"
      {...(choiceLabels?.[path] === undefined ? {} : { choiceLabels: choiceLabels[path] })}
      {...(choiceLabels === undefined ? {} : { nestedChoiceLabels: choiceLabels })}
      onChange={onChange}
    />
  )
}

function ConfigControl({ model, pluginId, field, blocked, value, resolved, onChange, controlId, locale }: {
  readonly model: ManagerModel
  readonly pluginId: string
  readonly field: CordisXConfigFieldSnapshot
  readonly blocked: boolean
  readonly value: unknown
  readonly resolved: ReturnType<typeof primitive>
  readonly onChange: (value: unknown) => void
  readonly controlId: string
  readonly locale: string
}) {
  const custom = useRef<HTMLDivElement>(null)
  const latestChange = useRef(onChange)
  latestChange.current = next => {
    if (!blocked) onChange(next)
  }
  const [customMounted, setCustomMounted] = useState(false)
  useEffect(() => {
    setCustomMounted(false)
    if (model.mountConfigRenderer === undefined || custom.current === null || field.disabled) return
    let disposed = false
    let mount: Awaited<ReturnType<NonNullable<ManagerModel['mountConfigRenderer']>>> | undefined
    void model.mountConfigRenderer(pluginId, { ...field, value }, custom.current, next => latestChange.current(next))
      .then(next => {
        if (disposed) {
          void next.dispose()
          return
        }
        mount = next
        if (!next.mounted) return
        setCustomMounted(true)
      }).catch(() => undefined)
    return () => {
      disposed = true
      void mount?.dispose()
    }
    // The plugin renderer owns its draft after mounting; draft changes must not
    // tear down and recreate that renderer.
  }, [controlId, field.disabled, field.path, field.required, model, pluginId])
  useLayoutEffect(() => {
    if (!customMounted) return
    const focusable = custom.current?.querySelector<HTMLElement>('input,select,textarea,button,[tabindex]')
    if (focusable !== null && focusable !== undefined) {
      focusable.id = controlId
      focusable.dataset.hostFormPrimitive = 'custom'
      const labelId = custom.current?.closest('.cxf-control-seat')?.getAttribute('aria-labelledby')
      if (labelId) focusable.setAttribute('aria-labelledby', labelId)
      focusable.setAttribute(
        'aria-describedby',
        `${field.description === undefined ? '' : `${controlId}-help `}${controlId}-error`,
      )
      if (field.required) focusable.setAttribute('aria-required', 'true')
    }
  }, [customMounted, controlId, field.description, field.required])
  return (
    <>
      {customMounted ? null : (
        <div className="cxf-control-fallback">
          <Control
            field={blocked && !field.disabled ? { ...field, disabled: true } : field}
            resolved={resolved}
            value={value}
            onChange={onChange}
            controlId={controlId}
            locale={locale}
          />
        </div>
      )}
      <div
        ref={custom}
        className="cxm-config-renderer cxf-custom-seat"
        hidden={!customMounted}
        inert={blocked}
        aria-disabled={blocked}
      />
    </>
  )
}

type FieldLabelProps =
  & {
    readonly field: CordisXConfigFieldSnapshot
    readonly labelId: string
    readonly iconOverride?: SemanticIconKey
    readonly requiredMark?: ReactNode
    readonly badges?: readonly SchemaFormFieldBadgeV1[]
    readonly labelAction?: ReactNode
  }
  & (
    | { readonly mode: 'static' }
    | {
      readonly mode: 'menu'
      readonly changed: boolean
      readonly locale: string
      readonly onUseDefault: () => void
      readonly onRollback: () => void
      readonly onCopyPath: () => void
    }
  )

function FieldLabel(props: FieldLabelProps) {
  const { field, requiredMark, badges, labelAction } = props
  const fieldIconToken = field.surfaceIcon ?? field.icon
  const labelNode = (
    <span id={props.labelId} className="cxf-field-label-text cxf-label">
      {field.label ?? humanizeFieldName(field.path.at(-1))}
    </span>
  )
  const badgesNode = badges === undefined || badges.length === 0
    ? null
    : badges.map((badge, index) => (
      <span key={index} className="cxf-field-badge" data-tone={badge.tone ?? 'neutral'}>
        {badge.label}
      </span>
    ))
  const labelActionNode = labelAction === undefined
    ? null
    : <span className="cxf-field-label-action">{labelAction}</span>
  if (props.mode === 'static') {
    return (
      <span className="cxf-field-label">
        {fieldIconToken === undefined && props.iconOverride === undefined
          ? null
          : (
            <span className="cxf-field-icon" aria-hidden="true">
              {props.iconOverride === undefined
                ? <HostSurfaceIcon token={fieldIconToken!} />
                : <HostIcon token={props.iconOverride} />}
            </span>
          )}
        {labelNode}
        {requiredMark}
        {badgesNode}
        {labelActionNode}
      </span>
    )
  }
  const icon = props.iconOverride === undefined
    ? <HostSurfaceIcon token={fieldIconToken ?? 'host:settings'} />
    : <HostIcon token={props.iconOverride} />
  const { changed, locale, onUseDefault, onRollback, onCopyPath } = props
  const options: DropdownOption[] = [
    {
      value: 'default',
      content: managerCopy(locale, 'form.use-default'),
      prefixIcon: <HostSurfaceIcon token="host:reset" />,
      disabled: field.disabled || field.readOnly === true || field.hasDefault !== true,
    },
    {
      value: 'rollback',
      content: managerCopy(locale, 'form.rollback-field'),
      prefixIcon: <HostSurfaceIcon token="host:reset" />,
      disabled: field.disabled || field.readOnly === true || !changed,
    },
    {
      value: 'copy',
      content: managerCopy(locale, 'form.copy-path'),
      prefixIcon: <HostSurfaceIcon token="host:files" />,
    },
  ]
  return (
    <span className="cxf-field-label">
      <Dropdown
        trigger="click"
        placement="bottom-left"
        options={options}
        minColumnWidth={208}
        onClick={item => {
          if (item.value === 'default') onUseDefault()
          else if (item.value === 'rollback') onRollback()
          else if (item.value === 'copy') onCopyPath()
        }}
      >
        <Button
          tag="button"
          type="button"
          shape="square"
          variant="text"
          className="cxf-field-menu-trigger"
          aria-label={managerCopy(locale, 'form.field-actions')}
          title={managerCopy(locale, 'form.field-actions')}
          aria-haspopup="menu"
          data-host-form-action="field-actions"
          data-host-form-action-icon={props.iconOverride ?? fieldIconToken ?? 'host:settings'}
          icon={icon}
        />
      </Dropdown>
      {labelNode}
      {requiredMark}
      {badgesNode}
      {labelActionNode}
    </span>
  )
}

interface HostFieldRowBaseProps {
  readonly field: CordisXConfigFieldSnapshot
  readonly iconOverride?: SemanticIconKey
  readonly choiceIcons?: HostFormChoiceIcons
  readonly choiceLabels?: HostFormChoiceLabels
  readonly nestedChoiceLabels?: Readonly<Record<string, HostFormChoiceLabels>>
  readonly badges?: readonly SchemaFormFieldBadgeV1[]
  readonly labelAction?: ReactNode
  readonly controlTrailer?: ReactNode
  readonly renderFieldControl?: (context: SchemaFormCustomControlContextV1) => ReactNode
  readonly value: unknown
  readonly changed: boolean
  readonly locale: string
  readonly idPrefix: string
  readonly issueText?: string
  readonly revealIssue?: boolean
  readonly forceFullWidth?: boolean
  readonly controlId?: string
  readonly transientSecret?: boolean
  readonly disabled?: boolean
  readonly customControl?: { readonly model: ManagerModel; readonly pluginId: string }
  readonly renderArrayItemCard?: ArrayEditorProps['renderItemCard']
  readonly renderArrayEmptyState?: ArrayEditorProps['renderEmptyState']
  readonly renderArrayItemSupplement?: ArrayEditorProps['renderItemSupplement']
  readonly onChange: (value: unknown) => void
}

type HostFieldRowActions =
  | {
    readonly fieldActions?: 'menu'
    readonly onUseDefault: () => void
    readonly onRollback: () => void
    readonly onCopyPath: () => void
  }
  | { readonly fieldActions: 'static' }

export type HostFieldRowProps = HostFieldRowBaseProps & HostFieldRowActions

/** Shared React field row used by plugin configuration and Host-owned draft forms. */
export function HostFieldRow(props: HostFieldRowProps) {
  const {
    field,
    value,
    changed,
    locale,
    idPrefix,
    issueText,
    forceFullWidth,
    controlId,
    transientSecret,
    customControl,
    renderArrayItemCard,
    renderArrayEmptyState,
    renderArrayItemSupplement,
    badges,
    labelAction,
    controlTrailer,
    renderFieldControl,
    onChange,
  } = props
  const disabled = field.disabled || props.disabled === true
  const controlField = disabled && !field.disabled ? { ...field, disabled: true } : field
  const controlSeat = useRef<HTMLDivElement>(null)
  const resolved = primitive(field)
  const resolution = resolveFormPresenter(descriptor(field))
  const labelId = `cxf-label-${encodeURIComponent(idPrefix)}-${field.path.map(encodeURIComponent).join('-')}`
  const resolvedControlId = controlId ?? `cxm-config-${idPrefix}-${field.path.join('-')}`
  const [validation, setValidation] = useState({ identity: labelId, touched: false })
  if (validation.identity !== labelId || (props.revealIssue === true && !validation.touched)) {
    setValidation({ identity: labelId, touched: props.revealIssue === true })
  }
  const visibleIssueText = validation.identity === labelId && validation.touched || props.revealIssue === true
    ? issueText
    : undefined
  const revealIssue = () =>
    setValidation(current =>
      current.identity === labelId && current.touched ? current : { identity: labelId, touched: true }
    )
  useLayoutEffect(() => {
    const controls = controlSeat.current?.querySelectorAll<HTMLElement>(
      'input,textarea,[role="switch"],[role="slider"]',
    )
    controls?.forEach((control, index) => {
      control.id = index === 0 ? resolvedControlId : `${resolvedControlId}-${index}`
      control.setAttribute('aria-labelledby', `${labelId}-text`)
      control.setAttribute(
        'aria-describedby',
        `${field.description === undefined ? '' : `${resolvedControlId}-help `}${resolvedControlId}-error`,
      )
      control.setAttribute('aria-required', String(field.required))
      control.setAttribute('aria-invalid', String(visibleIssueText !== undefined))
    })
  }, [field.description, field.required, visibleIssueText, labelId, resolvedControlId, resolved, value])
  return (
    <div
      className="cxf-item"
      data-config-path={field.path.join('.')}
      data-host-form-primitive={resolved}
      data-full-width={String(forceFullWidth === true || (field.role !== 'shortcut' && fullWidth(resolved)))}
      data-control-layout={field.role === 'shortcut' ? 'compact' : resolution.layout}
      data-primitive={field.role === 'shortcut' ? 'shortcut' : resolved}
      data-presenter={field.presenter?.kind ?? 'auto'}
      data-invalid={String(visibleIssueText !== undefined)}
      data-has-description={String(field.description !== undefined)}
    >
      <div className="cxf-label-row" id={labelId}>
        {props.fieldActions === 'static'
          ? (
            <FieldLabel
              field={controlField}
              labelId={`${labelId}-text`}
              mode="static"
              requiredMark={field.required
                ? <span className="cxf-required" aria-label={managerCopy(locale, 'form.required')}>*</span>
                : null}
              {...(badges === undefined ? {} : { badges })}
              {...(labelAction === undefined ? {} : { labelAction })}
              {...(props.iconOverride === undefined ? {} : { iconOverride: props.iconOverride })}
            />
          )
          : (
            <FieldLabel
              field={controlField}
              labelId={`${labelId}-text`}
              requiredMark={field.required
                ? <span className="cxf-required" aria-label={managerCopy(locale, 'form.required')}>*</span>
                : null}
              {...(badges === undefined ? {} : { badges })}
              {...(labelAction === undefined ? {} : { labelAction })}
              {...(props.iconOverride === undefined ? {} : { iconOverride: props.iconOverride })}
              mode="menu"
              changed={changed}
              locale={locale}
              onUseDefault={() => {
                if (!disabled) {
                  revealIssue()
                  props.onUseDefault()
                }
              }}
              onRollback={() => {
                if (!disabled) {
                  revealIssue()
                  props.onRollback()
                }
              }}
              onCopyPath={props.onCopyPath}
            />
          )}
      </div>
      <div
        ref={controlSeat}
        className="cxf-control-seat"
        data-has-trailer={String(controlTrailer !== undefined)}
        role="group"
        aria-labelledby={labelId}
        onBlur={event => {
          if (!disabled && !event.currentTarget.contains(event.relatedTarget)) revealIssue()
        }}
      >
        {(() => {
          const controlNode = renderFieldControl !== undefined
            ? (
              <div className="cxf-custom-field-control">
                {renderFieldControl({ value, disabled, onChange })}
              </div>
            )
            : customControl === undefined || resolved === 'sensitive-unavailable'
            ? (
              <Control
                field={controlField}
                resolved={resolved}
                value={value}
                onChange={onChange}
                controlId={resolvedControlId}
                locale={locale}
                {...(props.choiceIcons === undefined ? {} : { choiceIcons: props.choiceIcons })}
                {...(props.choiceLabels === undefined ? {} : { choiceLabels: props.choiceLabels })}
                {...(props.nestedChoiceLabels === undefined ? {} : { nestedChoiceLabels: props.nestedChoiceLabels })}
                {...(transientSecret === undefined ? {} : { transientSecret })}
                {...(renderArrayItemCard === undefined ? {} : { renderArrayItemCard })}
                {...(renderArrayEmptyState === undefined ? {} : { renderArrayEmptyState })}
                {...(renderArrayItemSupplement === undefined ? {} : { renderArrayItemSupplement })}
              />
            )
            : (
              <ConfigControl
                {...customControl}
                field={field}
                blocked={disabled}
                value={value}
                resolved={resolved}
                onChange={onChange}
                controlId={resolvedControlId}
                locale={locale}
              />
            )
          if (controlTrailer === undefined) return controlNode
          return (
            <>
              <div className="cxf-control-main">{controlNode}</div>
              <div className="cxf-control-trailer">{controlTrailer}</div>
            </>
          )
        })()}
      </div>
      {field.description === undefined
        ? null
        : <p id={`${resolvedControlId}-help`} className="cxf-help">{field.description}</p>}
      {visibleIssueText === undefined
        ? <p className="cxf-error" id={`${resolvedControlId}-error`} role="alert" hidden />
        : <p className="cxf-error" id={`${resolvedControlId}-error`} role="alert">{visibleIssueText}</p>}
    </div>
  )
}

export function HostForm({ model, plugin, saveMode = 'auto', autoSaveDebounceMs = 550 }: {
  readonly model: ManagerModel
  readonly plugin: ManagerPluginSnapshot
  /** Real-time auto-save is the default UX; pass 'manual' only when explicit Reset/Save confirmation is required. */
  readonly saveMode?: 'auto' | 'manual'
  readonly autoSaveDebounceMs?: number
}) {
  const shell = useRef<HTMLDivElement>(null)
  const {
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
  } = useHostFormController({ model, plugin, shell, saveMode, autoSaveDebounceMs })
  return (
    <div ref={shell} className="cxf-react-form-shell" data-plugin-config-form={plugin.id} data-state={visibleState}>
      <HostFormPageStack
        key={plugin.id}
        resetKey={plugin.id}
        layout="fill"
        onDepthChange={setSubpageDepth}
      >
        <Form
          className="cxf-react-form"
          onSubmit={event => {
            event.e?.preventDefault()
            if (formState === 'saved' && saveMode === 'manual') {
              return
            }
            clearAutoSaveTimer()
            commitDraftOperations({ focusInvalid: true, silentSuccess: saveMode === 'auto' })
          }}
        >
          <HostFormPage
            footer={saveMode === 'manual'
              ? (
                <HostFormActions
                  locale={locale}
                  state={formState}
                  visibleState={visibleState}
                  dirty={operations.length > 0}
                  saving={saving}
                  writable={plugin.configuration.writable}
                  stale={blockedDraft}
                  undo={undoAll}
                />
              )
              : undefined}
          >
            <div
              className="cxf-form-body"
              onBlurCapture={flushPendingAutoSave}
              onKeyDownCapture={event => {
                if (event.key === 'Enter' && event.target instanceof HTMLElement && event.target.tagName === 'INPUT') {
                  flushPendingAutoSave()
                }
              }}
            >
              {groups.map(([id, group]) => (
                <section key={id} className="cxf-section">
                  {group.title === undefined && group.description === undefined && group.badge === undefined
                    ? null
                    : (
                      <header className="cxf-section-heading">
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
                      </header>
                    )}
                  <div className="cxf-form-grid">
                    {group.fields.map(field => {
                      const value = formDraft.value(field.path, field.defaultValue)
                      const changed = formDraft.isDirty(field.path)
                      const issueText = hostFormValidationIssueText(field, value, locale)
                      return (
                        <HostFieldRow
                          key={pathKey(field)}
                          field={field}
                          disabled={saveMode === 'manual' && saving}
                          value={value}
                          changed={changed}
                          locale={locale}
                          idPrefix={plugin.id}
                          controlId={`cxm-config-${plugin.id}-${fields.indexOf(field)}`}
                          customControl={{ model, pluginId: plugin.id }}
                          {...(issueText === undefined ? {} : { issueText })}
                          revealIssue={formState === 'error'}
                          onUseDefault={() => {
                            if (field.hasDefault === true) change(field, { op: 'unset', path: field.path }, true)
                          }}
                          onRollback={() =>
                            rollback(field)}
                          onCopyPath={() => {
                            const clipboard = window.navigator.clipboard
                            if (typeof clipboard?.writeText !== 'function') {
                              setMessage(managerCopy(locale, 'form.path-copy-unavailable'))
                              return
                            }
                            void clipboard.writeText(field.path.join('.')).then(() =>
                              setMessage(managerCopy(locale, 'form.path-copied'))
                            ).catch(() =>
                              setMessage(managerCopy(locale, 'form.path-copy-unavailable'))
                            )
                          }}
                          onChange={next =>
                            change(
                              field,
                              next === undefined
                                ? { op: 'unset', path: field.path }
                                : { op: 'set', path: field.path, value: next as CordisXJsonValue },
                            )}
                        />
                      )
                    })}
                  </div>
                </section>
              ))}
              <HostFormMessage
                locale={locale}
                message={visibleMessage}
                saved={visibleState === 'saved'}
                incompatible={!compatible}
                review={!revision.stale || saving ? undefined : {
                  enabled: revision.canReview && compatible,
                  run: reviewConflict,
                }}
              />
            </div>
          </HostFormPage>
        </Form>
      </HostFormPageStack>
    </div>
  )
}
