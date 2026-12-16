import type { SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { readonly size?: number | undefined }

function BaseIcon({ size = 16, children, style, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0, ...style }}
      {...props}
    >
      {children}
    </svg>
  )
}

export function SmartphoneIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="4" y="1.8" width="8" height="12.4" rx="1.8" />
      <path d="M6.8 4h2.4" />
      <circle cx="8" cy="11.9" r="0.6" fill="currentColor" stroke="none" />
    </BaseIcon>
  )
}

export function UsbIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 2.2v10.2M5.8 4.4 8 2.2l2.2 2.2" />
      <circle cx="8" cy="13.2" r="1.1" />
      <path d="M8 9.2 4.8 7.5V5.8M8 8.2 11.2 6.8V5.5" />
    </BaseIcon>
  )
}

export function WifiIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.2 6.2a8.2 8.2 0 0 1 11.6 0M4.5 8.8a5 5 0 0 1 7 0M6.7 11.2a2 2 0 0 1 2.6 0" />
      <circle cx="8" cy="13.2" r="0.7" fill="currentColor" stroke="none" />
    </BaseIcon>
  )
}

export function CommentIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H6.2l-2.7 2v-2h-1a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
    </BaseIcon>
  )
}

export function PointerIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 2.5 12 7.5l-3.8 1-1.7 3.8-3-9.8Z" />
    </BaseIcon>
  )
}

export function BackNavIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10.5 3.2 5.2 8l5.3 4.8" />
    </BaseIcon>
  )
}

export function HomeNavIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="4.5" />
    </BaseIcon>
  )
}

export function RecentsNavIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" />
    </BaseIcon>
  )
}

export function CloseIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
    </BaseIcon>
  )
}

export function SendIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 8 13.5 3 10.5 13.5 7.5 9.2 2.5 8Z" />
    </BaseIcon>
  )
}

export function ServerIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.2" />
      <rect x="2.5" y="9" width="11" height="4.5" rx="1.2" />
      <path d="M5 4.75h.01M5 11.25h.01" />
    </BaseIcon>
  )
}

export function LockIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" />
    </BaseIcon>
  )
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.3" />
    </BaseIcon>
  )
}

export function ActionEffectsIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="5.5" strokeDasharray="2.5 2" />
      <circle cx="8" cy="8" r="2.2" />
    </BaseIcon>
  )
}

export function SettingsIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="2.1" />
      <path d="M12.9 9.2a1.1 1.1 0 0 0 .22 1.21l.04.04a1.3 1.3 0 1 1-1.84 1.84l-.04-.04a1.1 1.1 0 0 0-1.21-.22 1.1 1.1 0 0 0-.67 1.01v.11a1.3 1.3 0 0 1-2.6 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.21.22l-.04.04a1.3 1.3 0 1 1-1.84-1.84l.04-.04a1.1 1.1 0 0 0 .22-1.21 1.1 1.1 0 0 0-1.01-.67h-.11a1.3 1.3 0 0 1 0-2.6h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.21l-.04-.04a1.3 1.3 0 1 1 1.84-1.84l.04.04a1.1 1.1 0 0 0 1.21.22h.05a1.1 1.1 0 0 0 .67-1.01v-.11a1.3 1.3 0 0 1 2.6 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.21-.22l.04-.04a1.3 1.3 0 1 1 1.84 1.84l-.04.04a1.1 1.1 0 0 0-.22 1.21v.05a1.1 1.1 0 0 0 1.01.67h.11a1.3 1.3 0 0 1 0 2.6h-.06a1.1 1.1 0 0 0-1.01.67Z" />
    </BaseIcon>
  )
}

export function FilmIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2.2" y="3" width="11.6" height="10" rx="1.4" />
      <path d="M5 3v10M11 3v10M2.2 6.3H5M2.2 9.7H5M11 6.3h2.8M11 9.7h2.8" />
    </BaseIcon>
  )
}

export function MoreVerticalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="3.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
    </BaseIcon>
  )
}
