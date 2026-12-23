import type * as React from 'react'

export type ResourceViewerCloseReason = 'escape' | 'backdrop' | 'button' | 'programmatic'

export interface ResourceViewerAction {
  readonly id: string
  readonly label: string
  readonly icon?: string
  readonly disabled?: boolean
  readonly onClick: () => void
}

export interface ResourceViewerImageItem {
  readonly kind: 'image'
  readonly id: string
  readonly src: string
  readonly alt?: string
  readonly title?: string
  readonly description?: string
  readonly downloadName?: string
  readonly width?: number
  readonly height?: number
  readonly actions?: readonly ResourceViewerAction[]
}

export interface ResourceViewerCustomItem {
  readonly kind: 'custom'
  readonly id: string
  readonly title?: string
  readonly description?: string
  readonly render: () => React.ReactNode
  readonly actions?: readonly ResourceViewerAction[]
}

export type ResourceViewerItem = ResourceViewerImageItem | ResourceViewerCustomItem

export interface ResourceViewerLabels {
  readonly dialogLabel: string
  readonly close: string
  readonly previous: string
  readonly next: string
  readonly zoomIn: string
  readonly zoomOut: string
  readonly fit: string
  readonly actualSize: string
  readonly download: string
  readonly copy: string
  readonly copied: string
  readonly loadError: string
}

export interface ResourceViewerProps {
  readonly open: boolean
  readonly items: readonly ResourceViewerItem[]
  readonly activeIndex?: number
  readonly initialIndex?: number
  readonly onActiveIndexChange?: (index: number) => void
  readonly onClose: (reason: ResourceViewerCloseReason) => void
  readonly closeOnBackdrop?: boolean
  readonly loop?: boolean
  readonly showThumbnails?: boolean
  readonly enableDownload?: boolean
  readonly enableCopy?: boolean
  readonly labels?: Partial<ResourceViewerLabels>
  readonly className?: string
  readonly 'aria-label'?: string
}

export interface ResourceViewerOpenOptions {
  readonly items: readonly ResourceViewerItem[]
  readonly initialIndex?: number
  readonly closeOnBackdrop?: boolean
  readonly loop?: boolean
  readonly showThumbnails?: boolean
  readonly enableDownload?: boolean
  readonly enableCopy?: boolean
  readonly labels?: Partial<ResourceViewerLabels>
  readonly 'aria-label'?: string
  readonly onClose?: (reason: ResourceViewerCloseReason) => void
}

export interface ResourceViewerController {
  readonly isOpen: boolean
  open(options: ResourceViewerOpenOptions): void
  close(): void
  setActiveIndex(index: number): void
}

export interface ResourceViewerProviderProps {
  readonly children?: React.ReactNode
}
