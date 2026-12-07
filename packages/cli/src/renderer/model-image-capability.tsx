export type ModelImageInputCapability = 'supported' | 'unsupported' | 'unknown'

/** Tri-state image capability projected strictly from authoritative Host catalog declarations. */
export function modelImageInputCapability(supportsImageInput: boolean | undefined): ModelImageInputCapability {
  return supportsImageInput === true ? 'supported' : supportsImageInput === false ? 'unsupported' : 'unknown'
}

/** Image capability badges and notes are omitted; user image requests go straight to the service. */
export function ModelImageCapabilityBadge(): null {
  return null
}

export function ModelImageCapabilityNote(): null {
  return null
}
