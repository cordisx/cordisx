import { Radio, RadioGroup } from 'tdesign-react/es/radio/index.js'
import { Tooltip } from 'tdesign-react/es/tooltip/index.js'
import type { CordisXConfigFieldSnapshot } from '../../contracts.js'
import type { SemanticIconKey } from '../../icon-theme-contracts.js'
import { hostSurfaceIconKey } from '../icons.js'
import { HostIcon } from './HostIcon.js'

export type HostFormChoiceIcons = Readonly<Record<string, SemanticIconKey | string>>
export type HostFormChoiceLabels = Readonly<Record<string, string>>

export { HOST_RADIO_CHOICE_STYLES } from './HostRadioChoices.styles.js'

function renderChoiceIcon(token: string) {
  if (token.startsWith('host:')) {
    return <HostIcon token={hostSurfaceIconKey(token) ?? token} surfaceToken={token} size={14} />
  }
  return <HostIcon token={token} size={14} />
}

export function HostRadioChoices({ field, value, onChange, icons, labels }: {
  readonly field: CordisXConfigFieldSnapshot
  readonly value: unknown
  readonly onChange: (value: unknown) => void
  readonly icons?: HostFormChoiceIcons
  readonly labels?: HostFormChoiceLabels
}) {
  // Index keys preserve distinct JSON scalar choices, including null.
  const selected = field.choices?.findIndex(choice => Object.is(choice.value, value)) ?? -1
  return (
    <RadioGroup
      className="cxf-segmented"
      theme="button"
      variant="primary-filled"
      value={selected < 0 ? '' : String(selected)}
      disabled={field.disabled}
      onChange={next => onChange(field.choices?.[Number(next)]?.value)}
    >
      {field.choices?.map((choice, index) => {
        const icon = choice.icon ?? (typeof choice.value === 'string' ? icons?.[choice.value] : undefined)
        const label = typeof choice.value === 'string' ? labels?.[choice.value] ?? choice.label : choice.label
        return (
          <Tooltip key={index} content={choice.label} placement="top">
            <Radio.Button
              value={String(index)}
              aria-label={choice.label}
              data-choice-value={typeof choice.value === 'string' ? choice.value : undefined}
            >
              <span className="cxf-segmented-option-label cxf-choice-label">
                {icon === undefined ? null : renderChoiceIcon(icon)}
                <span className="cxf-choice-text">{label}</span>
              </span>
            </Radio.Button>
          </Tooltip>
        )
      })}
    </RadioGroup>
  )
}
