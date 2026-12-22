import type { ModelBrandChoice, ProviderBrandChoice } from '../../../model-selector-branding.js'
import type { QuotaBalance, QuotaWindow } from '../../../quota/types.js'
import { ModelBrandIcon } from '../../host-ui/ModelBrandIcon.js'
import {
  formatQuotaBalanceCompact,
  formatQuotaReset,
  groupQuotaWindows,
  quotaRemainingTone,
  shouldShowQuotaGroupBrands,
} from './quota-format.js'

/** Crisp 14px circular SVG ring filled by remaining % (green >=30%, amber 15..30%, red <=15%). */
export function MiniQuotaRing({
  remainingPercent,
  size = 14,
}: {
  readonly remainingPercent: number
  readonly size?: number
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(remainingPercent) ? remainingPercent : 0))
  const tone = quotaRemainingTone(clamped)
  const stroke = 2
  const r = (size - stroke) / 2
  const circumference = 2 * Math.PI * r
  const dashOffset = circumference * (1 - clamped / 100)
  return (
    <svg
      className="cxr-quota-ring"
      data-tone={tone}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle
        className="cxr-quota-ring-track"
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={stroke}
      />
      <circle
        className="cxr-quota-ring-arc"
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  )
}

/**
 * Shared compact quota chip strip showing remaining % with 14px SVG mini rings
 * and deduplicated model-family brand icons (Gemini, Claude/GPT) for multi-group runtimes.
 */
export function QuotaWindowChips({
  windows,
  balance,
  ownerBrand,
  zh,
  nowMs,
  spread = false,
}: {
  readonly windows: readonly QuotaWindow[]
  readonly balance?: QuotaBalance | undefined
  readonly ownerBrand?: ProviderBrandChoice | ModelBrandChoice | undefined
  readonly zh: boolean
  readonly nowMs?: number | undefined
  readonly spread?: boolean | undefined
}) {
  const groups = groupQuotaWindows(windows)
  if (groups.length === 0 && !balance) return null

  return (
    <div className="cxr-quota-chips" data-quota-chips="true" data-spread={spread ? 'true' : undefined}>
      {groups.map(group => {
        const showBrands = shouldShowQuotaGroupBrands(ownerBrand, group.brands)
        return (
          <span key={group.key} className="cxr-quota-chip-group" data-quota-group={group.key}>
            {showBrands && group.brands.length === 2
              ? (
                <span className="cxr-quota-split-brand" data-quota-split-brand="true" aria-hidden="true">
                  <span className="cxr-quota-split-brand-a">
                    <ModelBrandIcon brand={group.brands[0]!} kind="model" />
                  </span>
                  <span className="cxr-quota-split-brand-b">
                    <ModelBrandIcon brand={group.brands[1]!} kind="model" />
                  </span>
                </span>
              )
              : showBrands && group.brands.length > 0
              ? (
                <span className="cxr-quota-group-icons" aria-hidden="true">
                  {group.brands.map(brand => <ModelBrandIcon key={brand} brand={brand} kind="model" />)}
                </span>
              )
              : null}
            {group.items.map(({ window: win, shortLabel }) => {
              const rem = Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
              const tone = quotaRemainingTone(win.remainingPercent)
              const reset = formatQuotaReset(win.resetAt, zh, nowMs)
              const tooltip = reset
                ? (zh ? `剩余 ${rem}% · ${reset}` : `${rem}% left · ${reset}`)
                : (zh ? `剩余 ${rem}%` : `${rem}% left`)
              const ariaLabel = `${shortLabel} · ${tooltip}`
              return (
                <span
                  key={win.id}
                  className="cxr-quota-chip"
                  data-quota-window-chip={win.id}
                  data-remaining-percent={rem}
                  data-tone={tone}
                  title={tooltip}
                  aria-label={ariaLabel}
                >
                  <span className="cxr-quota-chip-label">{shortLabel}</span>
                  <MiniQuotaRing remainingPercent={win.remainingPercent} size={14} />
                </span>
              )
            })}
          </span>
        )
      })}
      {balance
        ? (
          <span
            className="cxr-quota-chip cxr-quota-chip--balance"
            data-quota-balance-chip="true"
            title={balance.label ?? (zh ? '余额' : 'Balance')}
          >
            {formatQuotaBalanceCompact(balance)}
          </span>
        )
        : null}
    </div>
  )
}
