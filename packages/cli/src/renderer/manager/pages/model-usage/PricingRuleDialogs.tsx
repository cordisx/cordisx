import { useEffect, useMemo, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Input } from 'tdesign-react/es/input/index.js'
import { InputNumber } from 'tdesign-react/es/input-number/index.js'
import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import type {
  UsageOfficialPricingCatalogEntry,
  UsageOfficialPricingOverride,
  UsagePlatformPricingRule,
} from '../../../../usage-overview-contracts.js'
import { HostDialog } from '../../../host-ui/HostDialog.js'
import { usageCopy, type UsageCopyKey } from './usage-copy.js'

const POPUP_PROPS = { zIndex: 2147483610 } as const
const CURRENCY_OPTIONS = [
  { label: 'USD ($)', value: 'USD' },
  { label: 'CNY (¥)', value: 'CNY' },
]

function makeRuleId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function OfficialOverrideDialog({
  open,
  initial,
  prefillPattern,
  catalog,
  saving,
  locale,
  onClose,
  onSave,
}: {
  readonly open: boolean
  readonly initial?: UsageOfficialPricingOverride | undefined
  readonly prefillPattern?: string | undefined
  readonly catalog: readonly UsageOfficialPricingCatalogEntry[]
  readonly saving: boolean
  readonly locale: string
  readonly onClose: () => void
  readonly onSave: (override: UsageOfficialPricingOverride) => Promise<void>
}) {
  const t = (key: UsageCopyKey) => usageCopy(locale, key)
  const [modelPattern, setModelPattern] = useState('')
  const [label, setLabel] = useState('')
  const [mode, setMode] = useState<'alias' | 'custom'>('alias')
  const [aliasCatalogId, setAliasCatalogId] = useState('')
  const [currency, setCurrency] = useState('USD')
  const [inputPerMillion, setInputPerMillion] = useState<number | undefined>(undefined)
  const [cachedInputPerMillion, setCachedInputPerMillion] = useState<number | undefined>(undefined)
  const [outputPerMillion, setOutputPerMillion] = useState<number | undefined>(undefined)
  const [validationError, setValidationError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setValidationError(undefined)
    if (initial) {
      setModelPattern(initial.modelPattern)
      setLabel(initial.label ?? '')
      setMode(initial.mode)
      setAliasCatalogId(initial.aliasCatalogId ?? catalog[0]?.id ?? '')
      setCurrency(initial.currency ?? 'USD')
      setInputPerMillion(initial.inputPerMillion)
      setCachedInputPerMillion(initial.cachedInputPerMillion)
      setOutputPerMillion(initial.outputPerMillion)
    } else {
      setModelPattern(prefillPattern ?? '')
      setLabel('')
      setMode('alias')
      setAliasCatalogId(catalog[0]?.id ?? '')
      setCurrency('USD')
      setInputPerMillion(undefined)
      setCachedInputPerMillion(undefined)
      setOutputPerMillion(undefined)
    }
  }, [catalog, initial, open, prefillPattern])

  const catalogOptions = useMemo(
    () =>
      catalog.map(entry => ({
        value: entry.id,
        label: `${entry.label} ($${entry.inputPerMillion} / $${entry.outputPerMillion})`,
      })),
    [catalog],
  )

  const handleSubmit = async () => {
    const cleanPattern = modelPattern.trim()
    const cleanLabel = label.trim()
    if (!cleanPattern) {
      setValidationError(t('usage.pricing.validationRequired'))
      return
    }
    if (mode === 'alias') {
      if (!aliasCatalogId) {
        setValidationError(t('usage.pricing.validationRequired'))
        return
      }
      setValidationError(undefined)
      await onSave({
        id: initial?.id ?? makeRuleId('override'),
        modelPattern: cleanPattern,
        ...(cleanLabel ? { label: cleanLabel } : {}),
        mode: 'alias',
        aliasCatalogId,
      })
      return
    }
    if (
      inputPerMillion === undefined || inputPerMillion < 0
      || outputPerMillion === undefined || outputPerMillion < 0
      || (cachedInputPerMillion !== undefined && cachedInputPerMillion < 0)
    ) {
      setValidationError(t('usage.pricing.validationRequired'))
      return
    }
    setValidationError(undefined)
    await onSave({
      id: initial?.id ?? makeRuleId('override'),
      modelPattern: cleanPattern,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      mode: 'custom',
      currency,
      inputPerMillion,
      ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
      outputPerMillion,
    })
  }

  return (
    <HostDialog
      open={open}
      width="medium"
      className="cxh-tdesign-root"
      title={initial ? t('usage.pricing.dialogOverrideEdit') : t('usage.pricing.dialogOverrideAdd')}
      onClose={() => {
        if (!saving) onClose()
      }}
      actions={
        <>
          <Button size="small" variant="outline" disabled={saving} onClick={onClose}>
            {t('usage.pricing.cancel')}
          </Button>
          <Button
            size="small"
            theme="primary"
            loading={saving}
            data-pricing-dialog-save="true"
            onClick={() => void handleSubmit()}
          >
            {t('usage.pricing.save')}
          </Button>
        </>
      }
    >
      <div className="cxmu-dialog-form cxf-control-seat" data-pricing-override-dialog="true">
        <div className="cxmu-dialog-field">
          <span className="cxmu-dialog-label">{t('usage.pricing.fieldModelPattern')}</span>
          <Input
            size="small"
            data-pricing-input="modelPattern"
            value={modelPattern}
            placeholder={t('usage.pricing.fieldModelPatternPlaceholder')}
            onChange={value => setModelPattern(String(value))}
          />
        </div>

        <div className="cxmu-dialog-field">
          <span className="cxmu-dialog-label">{t('usage.pricing.fieldLabel')}</span>
          <Input
            size="small"
            data-pricing-input="label"
            value={label}
            placeholder={t('usage.pricing.fieldLabelPlaceholder')}
            onChange={value => setLabel(String(value))}
          />
        </div>

        <div className="cxmu-dialog-field">
          <span className="cxmu-dialog-label">{t('usage.pricing.fieldPricingMode')}</span>
          <RadioGroup
            className="cxf-segmented"
            theme="button"
            variant="primary-filled"
            value={mode}
            onChange={value => {
              if (value === 'alias' || value === 'custom') setMode(value)
            }}
          >
            <Radio.Button value="alias" data-pricing-mode="alias">
              {t('usage.pricing.modeAlias')}
            </Radio.Button>
            <Radio.Button value="custom" data-pricing-mode="custom">
              {t('usage.pricing.modeCustom')}
            </Radio.Button>
          </RadioGroup>
        </div>

        {mode === 'alias'
          ? (
            <div className="cxmu-dialog-field">
              <span className="cxmu-dialog-label">{t('usage.pricing.fieldAliasTarget')}</span>
              <Select
                size="small"
                filterable
                popupProps={POPUP_PROPS}
                placeholder={t('usage.pricing.fieldAliasPlaceholder')}
                value={aliasCatalogId}
                options={catalogOptions}
                onChange={value => setAliasCatalogId(typeof value === 'string' ? value : '')}
              />
            </div>
          )
          : (
            <>
              <div className="cxmu-dialog-field">
                <span className="cxmu-dialog-label">{t('usage.pricing.fieldCurrency')}</span>
                <Select
                  size="small"
                  popupProps={POPUP_PROPS}
                  value={currency}
                  options={CURRENCY_OPTIONS}
                  onChange={value => setCurrency(typeof value === 'string' ? value : 'USD')}
                />
              </div>
              <div className="cxmu-dialog-grid">
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldInputPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.1}
                    value={inputPerMillion ?? ''}
                    onChange={value => setInputPerMillion(toFiniteNumber(value))}
                  />
                </div>
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldCachedPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.05}
                    value={cachedInputPerMillion ?? ''}
                    onChange={value => setCachedInputPerMillion(toFiniteNumber(value))}
                  />
                </div>
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldOutputPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.1}
                    value={outputPerMillion ?? ''}
                    onChange={value => setOutputPerMillion(toFiniteNumber(value))}
                  />
                </div>
              </div>
            </>
          )}

        {validationError ? <p className="cxmu-dialog-error" role="alert">{validationError}</p> : null}
      </div>
    </HostDialog>
  )
}

export function PlatformRuleDialog({
  open,
  initial,
  saving,
  locale,
  onClose,
  onSave,
}: {
  readonly open: boolean
  readonly initial?: UsagePlatformPricingRule | undefined
  readonly saving: boolean
  readonly locale: string
  readonly onClose: () => void
  readonly onSave: (rule: UsagePlatformPricingRule) => Promise<void>
}) {
  const t = (key: UsageCopyKey) => usageCopy(locale, key)
  const [label, setLabel] = useState('')
  const [providerId, setProviderId] = useState('')
  const [modelPattern, setModelPattern] = useState('')
  const [mode, setMode] = useState<'multiplier' | 'custom'>('multiplier')
  const [multiplier, setMultiplier] = useState<number | undefined>(0.5)
  const [currency, setCurrency] = useState('CNY')
  const [inputPerMillion, setInputPerMillion] = useState<number | undefined>(undefined)
  const [cachedInputPerMillion, setCachedInputPerMillion] = useState<number | undefined>(undefined)
  const [outputPerMillion, setOutputPerMillion] = useState<number | undefined>(undefined)
  const [validationError, setValidationError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setValidationError(undefined)
    if (initial) {
      setLabel(initial.label ?? '')
      setProviderId(initial.providerId ?? '')
      setModelPattern(initial.modelPattern ?? '')
      const isCustom = initial.inputPerMillion !== undefined && initial.outputPerMillion !== undefined
      setMode(isCustom ? 'custom' : 'multiplier')
      setMultiplier(initial.multiplier ?? 0.5)
      setCurrency(initial.currency ?? (isCustom ? 'CNY' : 'USD'))
      setInputPerMillion(initial.inputPerMillion)
      setCachedInputPerMillion(initial.cachedInputPerMillion)
      setOutputPerMillion(initial.outputPerMillion)
    } else {
      setLabel('')
      setProviderId('')
      setModelPattern('')
      setMode('multiplier')
      setMultiplier(0.5)
      setCurrency('CNY')
      setInputPerMillion(undefined)
      setCachedInputPerMillion(undefined)
      setOutputPerMillion(undefined)
    }
  }, [initial, open])

  const handleSubmit = async () => {
    const cleanLabel = label.trim()
    const cleanProvider = providerId.trim()
    const cleanPattern = modelPattern.trim()
    const id = initial?.id ?? makeRuleId('platform')

    if (mode === 'multiplier') {
      if (multiplier === undefined || multiplier < 0 || multiplier > 1000) {
        setValidationError(t('usage.pricing.validationRequired'))
        return
      }
      setValidationError(undefined)
      await onSave({
        id,
        ...(cleanLabel ? { label: cleanLabel } : {}),
        ...(cleanProvider ? { providerId: cleanProvider } : {}),
        ...(cleanPattern ? { modelPattern: cleanPattern } : {}),
        multiplier,
      })
      return
    }

    if (
      inputPerMillion === undefined || inputPerMillion < 0
      || outputPerMillion === undefined || outputPerMillion < 0
      || (cachedInputPerMillion !== undefined && cachedInputPerMillion < 0)
    ) {
      setValidationError(t('usage.pricing.validationRequired'))
      return
    }
    setValidationError(undefined)
    await onSave({
      id,
      ...(cleanLabel ? { label: cleanLabel } : {}),
      ...(cleanProvider ? { providerId: cleanProvider } : {}),
      ...(cleanPattern ? { modelPattern: cleanPattern } : {}),
      currency,
      inputPerMillion,
      ...(cachedInputPerMillion !== undefined ? { cachedInputPerMillion } : {}),
      outputPerMillion,
    })
  }

  return (
    <HostDialog
      open={open}
      width="medium"
      className="cxh-tdesign-root"
      title={initial ? t('usage.pricing.dialogPlatformEdit') : t('usage.pricing.dialogPlatformAdd')}
      onClose={() => {
        if (!saving) onClose()
      }}
      actions={
        <>
          <Button size="small" variant="outline" disabled={saving} onClick={onClose}>
            {t('usage.pricing.cancel')}
          </Button>
          <Button
            size="small"
            theme="primary"
            loading={saving}
            data-pricing-dialog-save="true"
            onClick={() => void handleSubmit()}
          >
            {t('usage.pricing.save')}
          </Button>
        </>
      }
    >
      <div className="cxmu-dialog-form cxf-control-seat" data-pricing-platform-dialog="true">
        <div className="cxmu-dialog-field">
          <span className="cxmu-dialog-label">{t('usage.pricing.fieldLabel')}</span>
          <Input
            size="small"
            value={label}
            placeholder={t('usage.pricing.fieldLabelPlaceholder')}
            onChange={value => setLabel(String(value))}
          />
        </div>

        <div className="cxmu-dialog-grid cxmu-dialog-grid--two">
          <div className="cxmu-dialog-field">
            <span className="cxmu-dialog-label">{t('usage.pricing.fieldProviderId')}</span>
            <Input
              size="small"
              value={providerId}
              placeholder={t('usage.pricing.fieldProviderPlaceholder')}
              onChange={value => setProviderId(String(value))}
            />
          </div>
          <div className="cxmu-dialog-field">
            <span className="cxmu-dialog-label">{t('usage.pricing.fieldModelPattern')}</span>
            <Input
              size="small"
              value={modelPattern}
              placeholder={t('usage.pricing.fieldModelPatternPlaceholder')}
              onChange={value => setModelPattern(String(value))}
            />
          </div>
        </div>

        <div className="cxmu-dialog-field">
          <span className="cxmu-dialog-label">{t('usage.pricing.fieldPricingMode')}</span>
          <RadioGroup
            className="cxf-segmented"
            theme="button"
            variant="primary-filled"
            value={mode}
            onChange={value => {
              if (value === 'multiplier' || value === 'custom') setMode(value)
            }}
          >
            <Radio.Button value="multiplier" data-platform-mode="multiplier">
              {t('usage.pricing.fieldPlatformMultiplierMode')}
            </Radio.Button>
            <Radio.Button value="custom" data-platform-mode="custom">
              {t('usage.pricing.fieldPlatformCustomMode')}
            </Radio.Button>
          </RadioGroup>
        </div>

        {mode === 'multiplier'
          ? (
            <div className="cxmu-dialog-field">
              <span className="cxmu-dialog-label">{t('usage.pricing.fieldMultiplier')}</span>
              <InputNumber
                size="small"
                theme="normal"
                min={0}
                max={1000}
                step={0.1}
                value={multiplier ?? ''}
                onChange={value => setMultiplier(toFiniteNumber(value))}
              />
            </div>
          )
          : (
            <>
              <div className="cxmu-dialog-field">
                <span className="cxmu-dialog-label">{t('usage.pricing.fieldCurrency')}</span>
                <Select
                  size="small"
                  popupProps={POPUP_PROPS}
                  value={currency}
                  options={CURRENCY_OPTIONS}
                  onChange={value => setCurrency(typeof value === 'string' ? value : 'CNY')}
                />
              </div>
              <div className="cxmu-dialog-grid">
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldInputPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.5}
                    value={inputPerMillion ?? ''}
                    onChange={value => setInputPerMillion(toFiniteNumber(value))}
                  />
                </div>
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldCachedPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.1}
                    value={cachedInputPerMillion ?? ''}
                    onChange={value => setCachedInputPerMillion(toFiniteNumber(value))}
                  />
                </div>
                <div className="cxmu-dialog-field">
                  <span className="cxmu-dialog-label">{t('usage.pricing.fieldOutputPerMillion')}</span>
                  <InputNumber
                    size="small"
                    theme="normal"
                    min={0}
                    step={0.5}
                    value={outputPerMillion ?? ''}
                    onChange={value => setOutputPerMillion(toFiniteNumber(value))}
                  />
                </div>
              </div>
            </>
          )}

        {validationError ? <p className="cxmu-dialog-error" role="alert">{validationError}</p> : null}
      </div>
    </HostDialog>
  )
}
