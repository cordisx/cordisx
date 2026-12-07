import { HostIcon } from './host-ui/HostIcon.js'
import { HoverCard } from './host-ui/HoverCard.js'
import type { modelProviderCopy } from './model-provider-copy.js'

export type ModelImageInputCapability = 'supported' | 'unsupported' | 'unknown'

export type ModelImageCapabilityCopy = Pick<
  ReturnType<typeof modelProviderCopy>,
  'imageInputUnknownLabel' | 'imageInputUnknown' | 'imageInputUnsupportedLabel' | 'imageInputUnsupported'
>

/** Tri-state image capability projected strictly from authoritative Host catalog declarations. */
export function modelImageInputCapability(supportsImageInput: boolean | undefined): ModelImageInputCapability {
  return supportsImageInput === true ? 'supported' : supportsImageInput === false ? 'unsupported' : 'unknown'
}

export function resolveDisplayedImageInputCapability(input: {
  readonly available: boolean
  readonly creationReadOnly: boolean
  readonly providerId: string
  readonly catalogModel: Readonly<{ readonly supportsImageInput?: boolean }> | undefined
}): ModelImageInputCapability | undefined {
  if (input.creationReadOnly || !input.available || input.providerId === 'openai' || input.catalogModel === undefined) {
    return undefined
  }
  return modelImageInputCapability(input.catalogModel.supportsImageInput)
}

export function modelChoiceImageTitle(
  label: string,
  capability: ModelImageInputCapability | undefined,
  copy: ModelImageCapabilityCopy,
): string | undefined {
  if (capability === 'unsupported') return `${label} · ${copy.imageInputUnsupported}`
  if (capability === 'unknown') return `${label} · ${copy.imageInputUnknown}`
  return undefined
}

function imageCapabilityPresentation(
  capability: ModelImageInputCapability | undefined,
  copy: ModelImageCapabilityCopy,
) {
  if (capability === 'unsupported') {
    return {
      capability,
      icon: 'status.warning' as const,
      label: copy.imageInputUnsupportedLabel,
      detail: copy.imageInputUnsupported,
    }
  }
  if (capability === 'unknown') {
    return {
      capability,
      icon: 'status.info' as const,
      label: copy.imageInputUnknownLabel,
      detail: copy.imageInputUnknown,
    }
  }
  return undefined
}

export function ModelImageCapabilityBadge({ capability, copy, inert = false }: {
  readonly capability: ModelImageInputCapability | undefined
  readonly copy: ModelImageCapabilityCopy
  readonly inert?: boolean
}) {
  const presentation = imageCapabilityPresentation(capability, copy)
  if (presentation === undefined) return null
  return (
    <HoverCard
      placement="top"
      content={presentation.detail}
      trigger={
        <span
          role="note"
          tabIndex={inert ? -1 : 0}
          className="cxmp-image-capability"
          data-image-capability={presentation.capability}
          aria-label={presentation.detail}
        >
          <HostIcon token={presentation.icon} size={13} />
          <span className="cxmp-image-capability-label" aria-hidden="true">{presentation.label}</span>
        </span>
      }
    />
  )
}

export function ModelImageCapabilityNote({ capability, copy }: {
  readonly capability: ModelImageInputCapability | undefined
  readonly copy: ModelImageCapabilityCopy
}) {
  const presentation = imageCapabilityPresentation(capability, copy)
  if (presentation === undefined) return null
  return (
    <div className="cxmp-image-note" data-image-capability={presentation.capability}>
      <HostIcon token={presentation.icon} size={13} />
      <span>{presentation.detail}</span>
    </div>
  )
}
