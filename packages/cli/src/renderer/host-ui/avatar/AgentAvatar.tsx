import { type AgentAvatarRef, cloneAgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import { type AvatarDefinition, createSeededAvatarDefinition, parseAvatarDefinition } from '@oneworks/avatar'
import avatarVendorCss from '@oneworks/avatar-react/renderer.css'
import type { Avatar as OneWorksAvatarType } from '@oneworks/avatar-react/renderer'
import * as React from 'react'
import type { HostAppTheme } from '../../host-theme.js'
import type { AgentAvatarProps } from '../../../ui.js'
import {
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REVISION,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REVISION,
  resolveOfficialOneWorksAvatarAsset,
} from './OfficialOneWorksAvatarAssets.js'

export type HostAgentAvatarResolution =
  | Readonly<
    {
      status: 'resolved'
      avatar: Extract<AgentAvatarRef, { kind: 'generated' | 'asset' }>
      definition: AvatarDefinition
    }
  >
  | Readonly<{ status: 'unsupported'; avatar: AgentAvatarRef; code: 'unsupported-provider' | 'reference-unavailable' }>
type HostAgentAvatarResolved = Extract<HostAgentAvatarResolution, { status: 'resolved' }>

export {
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REVISION,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REVISION,
} from './OfficialOneWorksAvatarAssets.js'

function avatarKey(avatar: AgentAvatarRef): string {
  return avatar.kind === 'generated'
    ? `${avatar.algorithm}:${avatar.algorithmVersion}:${avatar.seed}:revision:none`
    : JSON.stringify(avatar)
}

function freeze<Value>(value: Value): Value {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value as Record<string, unknown>)) freeze(child)
  return Object.freeze(value)
}

export const AVATAR_STYLE_MARKER = 'oneworks-avatar-react@1.0.0-rc.9'

export function extractHostAvatarVendorRules(css: string): string {
  const rules = (css.match(/\.oneworks-avatar[^{}]*\{[^{}]*\}/gu) ?? [])
    .slice(0, 6)
    .map(rule =>
      rule
        .replace(/^\.oneworks-avatar/u, '.cxa-avatar .oneworks-avatar')
        .replace(/,\.oneworks-avatar-editor(?: \*)?/gu, '')
    )
    .join('\n')
  if (css !== '' && !rules.includes('.cxa-avatar .oneworks-avatar>.interactive-avatar')) {
    throw new Error('OneWorks Avatar RC.9 renderer style export is incompatible with the Host renderer')
  }
  return rules
}

const vendorAvatarRules = extractHostAvatarVendorRules(avatarVendorCss)

export function acquireAgentAvatarStyles(document: Document, rules: string = vendorAvatarRules): () => void {
  if (rules === '') return () => undefined
  let style = document.querySelector<HTMLStyleElement>(
    `style[data-cordisx-agent-avatar-style="${AVATAR_STYLE_MARKER}"]`,
  )
  if (style === null) {
    style = document.createElement('style')
    style.dataset.cordisxAgentAvatarStyle = AVATAR_STYLE_MARKER
    style.textContent = rules
    ;(document.head ?? document.documentElement).append(style)
  }
  const count = Number.parseInt(style.dataset.cordisxAgentAvatarStyleUsers ?? '0', 10)
  style.dataset.cordisxAgentAvatarStyleUsers = String(Number.isSafeInteger(count) && count >= 0 ? count + 1 : 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const current = Number.parseInt(style.dataset.cordisxAgentAvatarStyleUsers ?? '1', 10)
    if (!Number.isSafeInteger(current) || current <= 1) style.remove()
    else style.dataset.cordisxAgentAvatarStyleUsers = String(current - 1)
  }
}

/** Host-private, bounded LRU. No plugin-provided ref is interpreted as a URL or path. */
export class HostAgentAvatarResolver {
  private readonly cache = new Map<string, HostAgentAvatarResolved>()

  constructor(
    readonly maximumEntries = 256,
    private readonly createDefinition: (seed: string) => AvatarDefinition = seed =>
      createSeededAvatarDefinition({ name: 'CordisX Agent', seed }),
  ) {
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > 4_096) {
      throw new RangeError('Agent avatar cache capacity must be between 1 and 4096')
    }
  }

  resolve(input: AgentAvatarRef): HostAgentAvatarResolution {
    const avatar = cloneAgentAvatarRef(input)
    const key = avatarKey(avatar)
    const cached = this.cache.get(key)
    if (cached !== undefined) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return cached
    }
    if (avatar.kind === 'platform' || avatar.kind === 'definition') {
      return Object.freeze({
        status: 'unsupported' as const,
        avatar,
        code: avatar.kind === 'platform' ? 'unsupported-provider' as const : 'reference-unavailable' as const,
      })
    }
    const definition = avatar.kind === 'generated'
      ? this.createDefinition(avatar.seed)
      : resolveOfficialOneWorksAvatarAsset(avatar.ref, avatar.revision)
    if (definition === undefined) {
      return Object.freeze({
        status: 'unsupported' as const,
        avatar,
        code: 'reference-unavailable' as const,
      })
    }
    const result: HostAgentAvatarResolved = Object.freeze({
      status: 'resolved' as const,
      avatar,
      definition: freeze(parseAvatarDefinition(definition)),
    })
    this.cache.set(key, result)
    while (this.cache.size > this.maximumEntries) this.cache.delete(this.cache.keys().next().value!)
    return result
  }

  get size(): number {
    return this.cache.size
  }
  clear(): void {
    this.cache.clear()
  }
}

export const defaultHostAgentAvatarResolver = new HostAgentAvatarResolver()

interface FailureBoundaryProps {
  readonly resetKey: string
  readonly fallback: React.ReactNode
  readonly children: React.ReactNode
  readonly onFailure: () => void
}

class AvatarFailureBoundary extends React.Component<FailureBoundaryProps, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  componentDidCatch(): void {
    this.props.onFailure()
  }
  componentDidUpdate(previous: FailureBoundaryProps): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false })
  }
  render(): React.ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function participantInitials(name: string): string {
  const segments = name.trim().split(/\s+/u).filter(Boolean)
  if (segments.length === 0) return '?'
  if (segments.length === 1) return [...segments[0]!].slice(0, 2).join('').toLocaleUpperCase()
  return `${[...segments[0]!][0] ?? ''}${[...segments.at(-1)!][0] ?? ''}`.toLocaleUpperCase()
}

export interface HostAgentAvatarProps {
  readonly participant: AgentAvatarProps['participant']
  readonly resolver?: HostAgentAvatarResolver
  /** Group composites are raw artwork only: a missing asset is neutral, never initials. */
  readonly fallback?: 'initials' | 'neutral'
}

let cachedOneWorksAvatar: typeof OneWorksAvatarType | undefined
let pendingOneWorksAvatar: Promise<typeof OneWorksAvatarType> | undefined

function loadOneWorksAvatar(): Promise<typeof OneWorksAvatarType> {
  if (cachedOneWorksAvatar !== undefined) return Promise.resolve(cachedOneWorksAvatar)
  pendingOneWorksAvatar ??= import('./OneWorksAvatarCanvas.js').then(mod => {
    cachedOneWorksAvatar = mod.OneWorksAvatar
    return mod.OneWorksAvatar
  })
  return pendingOneWorksAvatar
}

/** Decorative Host-owned renderer with deterministic initials fallback. */
export function HostAgentAvatar(
  { participant, resolver = defaultHostAgentAvatarResolver, fallback = 'initials' }: HostAgentAvatarProps,
) {
  const wrapperRef = React.useRef<HTMLSpanElement>(null)
  const [theme, setTheme] = React.useState<HostAppTheme>('light')
  const [clientReady, setClientReady] = React.useState(false)
  const [renderFailed, setRenderFailed] = React.useState(false)
  const [Renderer, setRenderer] = React.useState<typeof OneWorksAvatarType | undefined>(() => cachedOneWorksAvatar)
  const resolution = React.useMemo(
    () => {
      if (participant.avatar === undefined) return undefined
      try {
        return resolver.resolve(participant.avatar)
      } catch {
        return undefined
      }
    },
    [participant.avatar, resolver],
  )
  const key = participant.avatar === undefined ? 'initials' : avatarKey(participant.avatar)
  React.useEffect(() => {
    setRenderFailed(false)
  }, [key])
  React.useEffect(() => {
    if (resolution?.status !== 'resolved' || Renderer !== undefined) return
    let active = true
    void loadOneWorksAvatar()
      .then(loaded => {
        if (active) setRenderer(() => loaded)
      })
      .catch(() => {
        if (active) setRenderFailed(true)
      })
    return () => {
      active = false
    }
  }, [Renderer, resolution?.status])
  React.useEffect(() => {
    const wrapper = wrapperRef.current
    if (wrapper === null) return
    const releaseStyles = acquireAgentAvatarStyles(wrapper.ownerDocument)
    // Navigation collection rows can mount before the shared Host theme
    // projection arrives.  Render the official asset with a neutral default
    // immediately, then follow the closest Host theme when it appears.
    const update = (): void => {
      const root = wrapper.closest<HTMLElement>('[data-cordisx-app-theme]')
      setTheme(root?.dataset.cordisxAppTheme === 'dark' ? 'dark' : 'light')
      setClientReady(true)
    }
    update()
    const Observer = wrapper.ownerDocument.defaultView?.MutationObserver
    if (Observer === undefined) return releaseStyles
    const observer = new Observer(update)
    observer.observe(wrapper.ownerDocument.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-cordisx-app-theme'],
    })
    return () => {
      observer.disconnect()
      releaseStyles()
    }
  }, [])
  const fallbackNode = fallback === 'neutral'
    ? <span className="cxa-avatar-neutral" />
    : <span className="cxa-avatar-initials">{participantInitials(participant.name)}</span>
  const resolved = resolution?.status === 'resolved' && clientReady && !renderFailed && Renderer !== undefined
  const state = resolved ? 'resolved' : 'fallback'
  const ActiveRenderer = Renderer
  return (
    <span
      ref={wrapperRef}
      className="cxa-avatar"
      aria-hidden="true"
      inert={true}
      data-avatar-state={state}
      {...(resolution === undefined ? {} : { 'data-avatar-kind': resolution.avatar.kind })}
      {...(resolution?.status === 'unsupported' ? { 'data-avatar-code': resolution.code } : {})}
    >
      {resolved && ActiveRenderer !== undefined
        ? (
          <AvatarFailureBoundary resetKey={key} fallback={fallbackNode} onFailure={() => setRenderFailed(true)}>
            <ActiveRenderer
              className="cxa-avatar-renderer"
              definition={resolution.definition}
              theme={theme}
              interactive={false}
              autoplay={false}
              animation={null}
              timeline={null}
              onError={() => setRenderFailed(true)}
            />
          </AvatarFailureBoundary>
        )
        : fallbackNode}
    </span>
  )
}
