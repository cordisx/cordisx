import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { HostIcon } from './HostIcon.js'

export type LayeredScopeValue = 'user' | 'platform'

export interface LayeredScopeSwitchProps {
  readonly value: LayeredScopeValue
  readonly onChange: (next: LayeredScopeValue) => void
  readonly locale?: string
  readonly canManagePlatform?: boolean
  readonly disabled?: boolean
  readonly ariaLabel?: string
  readonly dataAttrPrefix?: string
  readonly className?: string
}

/** Shared admin scope toggle (`个人偏好` | `平台默认`) for layered Settings forms. */
export function LayeredScopeSwitch({
  value,
  onChange,
  locale = 'zh-CN',
  canManagePlatform = true,
  disabled = false,
  ariaLabel,
  dataAttrPrefix,
  className,
}: LayeredScopeSwitchProps) {
  if (!canManagePlatform) return null
  const zh = locale.toLowerCase().startsWith('zh')
  const userLabel = zh ? '个人偏好' : 'Personal'
  const platformLabel = zh ? '平台默认' : 'Platform default'
  const groupAriaLabel = ariaLabel ?? (zh ? '配置层级' : 'Configuration scope')
  const groupAttrs = dataAttrPrefix === undefined
    ? { 'data-layered-scope-switch': 'true' }
    : { 'data-layered-scope-switch': 'true', [`data-${dataAttrPrefix}-scope-switch`]: 'true' }
  const optionAttrs = (scope: LayeredScopeValue) =>
    dataAttrPrefix === undefined
      ? { 'data-layered-scope': scope }
      : { 'data-layered-scope': scope, [`data-${dataAttrPrefix}-scope`]: scope }

  return (
    <div className="cxf-layered-scope-switch-wrap" {...groupAttrs}>
      <RadioGroup
        className={['cxf-segmented', 'cxf-layered-scope-switch', className].filter(Boolean).join(' ')}
        theme="button"
        variant="default-filled"
        size="small"
        value={value}
        disabled={disabled}
        aria-label={groupAriaLabel}
        onChange={next => {
          if (next === 'user' || next === 'platform') onChange(next)
        }}
      >
        <Radio.Button value="user" aria-label={userLabel} {...optionAttrs('user')}>
          <span className="cxf-segmented-option-label">
            <HostIcon token="host:user" surfaceToken="host:user" size={14} />
            <span>{userLabel}</span>
          </span>
        </Radio.Button>
        <Radio.Button value="platform" aria-label={platformLabel} {...optionAttrs('platform')}>
          <span className="cxf-segmented-option-label">
            <HostIcon token="host:globe" surfaceToken="host:globe" size={14} />
            <span>{platformLabel}</span>
          </span>
        </Radio.Button>
      </RadioGroup>
    </div>
  )
}
