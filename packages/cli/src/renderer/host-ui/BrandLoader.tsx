import type { LoadingStateProps, LoadingStateSize, LoadingStateVariant } from '../../ui.js'

const RING_ARC_PATH = 'M -34 0 A 34 34 0 0 1 34 0'

function defaultSizeForVariant(variant: LoadingStateVariant): LoadingStateSize {
  if (variant === 'fullscreen' || variant === 'page') return 'lg'
  if (variant === 'inline') return 'sm'
  return 'md'
}

function joinClassName(...names: ReadonlyArray<string | undefined>): string {
  return names.filter(Boolean).join(' ')
}

/**
 * Pure SVG + CSS interlocking-rings brand loader mark derived from
 * `AnimatedBrandMark`'s 45° / 135° spherical geometry and light/dark depth palette.
 */
export function BrandLoaderMark({
  size = 'md',
  className,
}: {
  readonly size?: LoadingStateSize
  readonly className?: string
}) {
  return (
    <span
      className={joinClassName('cxh-brand-loader', className)}
      data-loader-size={size}
      aria-hidden="true"
    >
      <svg className="cxh-brand-loader-svg" viewBox="0 0 100 100" role="presentation" focusable="false">
        <g className="cxh-brand-loader-ring-a" transform="translate(50 50) rotate(45)">
          <path className="cxh-brand-loader-arc cxh-brand-loader-arc-back" d={RING_ARC_PATH} />
        </g>
        <g className="cxh-brand-loader-ring-b" transform="translate(50 50) rotate(135)">
          <path className="cxh-brand-loader-arc cxh-brand-loader-arc-back" d={RING_ARC_PATH} />
        </g>
        <circle className="cxh-brand-loader-outer" cx="50" cy="50" r="34" />
        <g className="cxh-brand-loader-ring-a" transform="translate(50 50) rotate(45)">
          <path className="cxh-brand-loader-arc cxh-brand-loader-arc-front" d={RING_ARC_PATH} />
        </g>
        <g className="cxh-brand-loader-ring-b" transform="translate(50 50) rotate(135)">
          <path className="cxh-brand-loader-arc cxh-brand-loader-arc-front" d={RING_ARC_PATH} />
        </g>
      </svg>
    </span>
  )
}

/** Unified Host-owned branded loading surface for Manager pages, panels, and plugins. */
export function LoadingState({
  variant = 'panel',
  size,
  label,
  description,
  delayed = false,
  className,
  role = 'status',
  'aria-busy': ariaBusy = true,
  'aria-label': ariaLabel,
  ...rest
}: LoadingStateProps) {
  const resolvedSize = size ?? defaultSizeForVariant(variant)
  const resolvedAriaLabel = ariaLabel ?? (typeof label === 'string' && label.length > 0 ? label : undefined)
  const showCopy = label !== undefined || (variant !== 'inline' && description !== undefined)
  return (
    <div
      {...rest}
      className={joinClassName('cxh-loading-state', className)}
      data-loading-variant={variant}
      data-loading-size={resolvedSize}
      data-loading-delayed={delayed ? 'true' : undefined}
      role={role}
      aria-busy={ariaBusy}
      aria-label={resolvedAriaLabel}
    >
      <BrandLoaderMark size={resolvedSize} />
      {showCopy
        ? (
          <div className="cxh-loading-state-copy">
            {label !== undefined ? <p className="cxh-loading-state-label">{label}</p> : null}
            {variant !== 'inline' && description !== undefined
              ? <p className="cxh-loading-state-description">{description}</p>
              : null}
          </div>
        )
        : null}
    </div>
  )
}
