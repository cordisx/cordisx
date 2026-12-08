import { useState } from 'react'

/**
 * Renders a marketplace plugin icon, falling back to the first two characters
 * of the plugin name when no icon URL is provided or when loading fails.
 */
export function MarketplaceIcon({
  icon,
  name,
}: {
  readonly icon?: string | undefined
  readonly name: string
}) {
  const [failedIcon, setFailedIcon] = useState<string | undefined>(undefined)
  const showFallback = icon === undefined || icon.trim().length === 0 || failedIcon === icon

  return (
    <span className="cxr-card-icon">
      {showFallback
        ? name.slice(0, 2).toLocaleUpperCase()
        : <img src={icon} alt="" referrerPolicy="no-referrer" onError={() => setFailedIcon(icon)} />}
    </span>
  )
}
