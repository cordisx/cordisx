type FullscreenDocument = Document & {
  readonly webkitFullscreenElement?: Element | null
}

/**
 * Resolve the active native Fullscreen element if one is currently promoted to the Top Layer.
 */
export function resolveFullscreenElement(doc: Document | null | undefined): HTMLElement | null {
  if (!doc) return null
  const candidate = doc.fullscreenElement ?? (doc as FullscreenDocument).webkitFullscreenElement ?? null
  if (!candidate) return null
  const HTMLElementConstructor = doc.defaultView?.HTMLElement
  if (HTMLElementConstructor !== undefined) {
    return candidate instanceof HTMLElementConstructor ? candidate : null
  }
  return typeof HTMLElement !== 'undefined' && candidate instanceof HTMLElement ? candidate : null
}

/**
 * Resolve the portal container for floating Host overlays (`Popover`, `HoverCard`, `HostMenu`).
 * When `anchor` resides inside an active native Fullscreen Top Layer element (`document.fullscreenElement`),
 * portals MUST mount inside that fullscreen element (or a dialog portal contained within it);
 * otherwise anything mounted on `.cxr-root` or `document.body` renders behind the Top Layer.
 */
export function resolveOverlayPortalTarget(
  anchor: HTMLElement | null,
  options?: {
    readonly dialogPortal?: HTMLElement | null | undefined
    readonly preferCxrRoot?: boolean | undefined
  },
): HTMLElement | null {
  const doc = anchor?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const dialogPortal = options?.dialogPortal ?? null
  const fullscreenEl = resolveFullscreenElement(doc)
  if (fullscreenEl && (!anchor || fullscreenEl.contains(anchor))) {
    if (dialogPortal && fullscreenEl.contains(dialogPortal)) {
      return dialogPortal
    }
    return fullscreenEl
  }
  if (dialogPortal) return dialogPortal
  if (options?.preferCxrRoot) {
    const cxrRoot = anchor?.closest<HTMLElement>('.cxr-root')
    if (cxrRoot) return cxrRoot
  }
  return doc?.body ?? null
}
