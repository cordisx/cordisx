/** Inspect image presence and model identity without retaining any attachment content. */
export function nativeImageRequestInfo(params) {
  const hasImage = Array.isArray(params?.input)
    && params.input.some(item =>
      item && typeof item === 'object' && ['image', 'localImage', 'local_image'].includes(item.type)
    )
  const model = typeof params?.model === 'string' ? params.model : params?.collaborationMode?.settings?.model
  const other = params?.collaborationMode?.settings?.model
  return {
    hasImage,
    ...(typeof model === 'string' ? { model } : {}),
    conflictingModels: hasImage && typeof params?.model === 'string' && typeof other === 'string' && model !== other,
  }
}
