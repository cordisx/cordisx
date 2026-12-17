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
      strokeWidth="1.35"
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

export function GlobeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M2.9 8h10.2M8 2.75a7.8 7.8 0 0 1 0 10.5M8 2.75a7.8 7.8 0 0 0 0 10.5" />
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

export function ArrowLeftIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M10.5 3.5 5.5 8l5 4.5" />
    </BaseIcon>
  )
}

export function ArrowRightIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5.5 3.5 10.5 8l-5 4.5" />
    </BaseIcon>
  )
}

export function ReloadIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.8v2.5h-2.5" />
    </BaseIcon>
  )
}

export function PlusIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M8 3.2v9.6M3.2 8h9.6" />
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

export function RadarIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="2.5" />
      <path d="M8 8 12.2 3.8" />
    </BaseIcon>
  )
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7.2" cy="7.2" r="4.7" />
      <path d="m10.7 10.7 2.8 2.8" />
    </BaseIcon>
  )
}

export function EditIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M11.2 2.8 13.2 4.8 5.5 12.5H3.5v-2l7.7-7.7Z" />
    </BaseIcon>
  )
}

export function TrashIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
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

export function UserIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="8" cy="5.2" r="2.5" />
      <path d="M3 13.5a5 5 0 0 1 10 0" />
    </BaseIcon>
  )
}

export function PlayIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5 3.2 12.5 8 5 12.8V3.2Z" />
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

export function MonitorIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="2" y="2.8" width="12" height="8.2" rx="1.4" />
      <path d="M5.5 13.5h5M8 11v2.5" />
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

export function CopyIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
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

export function ResizeViewportIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M9.5 2.5h4v4M13.5 2.5 9.2 6.8M6.5 13.5h-4v-4M2.5 13.5l4.3-4.3" />
    </BaseIcon>
  )
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </BaseIcon>
  )
}

export function CheckIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.2 8.4 6.5 11.6 12.8 4.6" />
    </BaseIcon>
  )
}

export function HistoryIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.5 5.7" />
      <path d="M2.5 2.8v2.9h2.9" />
      <path d="M8 5.2V8l2 1.3" />
    </BaseIcon>
  )
}

export function ZoomIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="7.2" cy="7.2" r="4.5" />
      <path d="M10.6 10.6 13.8 13.8" />
    </BaseIcon>
  )
}

export function MinusIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 8h9" />
    </BaseIcon>
  )
}

export function MaximizeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M2.8 5.8V3.5a.7.7 0 0 1 .7-.7h2.3" />
      <path d="M10.2 2.8h2.3a.7.7 0 0 1 .7.7v2.3" />
      <path d="M13.2 10.2v2.3a.7.7 0 0 1-.7.7h-2.3" />
      <path d="M5.8 13.2H3.5a.7.7 0 0 1-.7-.7v-2.3" />
    </BaseIcon>
  )
}

export function MinimizeIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M5.8 2.8v2.3a.7.7 0 0 1-.7.7H2.8" />
      <path d="M13.2 5.8h-2.3a.7.7 0 0 1-.7-.7V2.8" />
      <path d="M10.2 13.2v-2.3a.7.7 0 0 1 .7-.7h2.3" />
      <path d="M2.8 10.2h2.3a.7.7 0 0 1 .7.7v2.3" />
    </BaseIcon>
  )
}

export function XIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </BaseIcon>
  )
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <path d="M3.5 6 8 10.5 12.5 6" />
    </BaseIcon>
  )
}

export function GripVerticalIcon(props: IconProps) {
  return (
    <BaseIcon {...props}>
      <circle cx="6" cy="4.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="4.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="6" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="6" cy="11.8" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="11.8" r="1" fill="currentColor" stroke="none" />
    </BaseIcon>
  )
}
