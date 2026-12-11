import { createGeneratedAgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  acquireAgentAvatarStyles,
  AVATAR_STYLE_MARKER,
  extractHostAvatarVendorRules,
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REVISION,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REF,
  HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REVISION,
  HostAgentAvatar,
  HostAgentAvatarResolver,
} from '../packages/cli/src/renderer/host-ui/avatar/AgentAvatar.js'
import {
  HOST_ONEWORKS_ASIAN_SMALL_CLAWED_OTTER_AVATAR_ASSET_REF,
  HOST_ONEWORKS_ASIAN_SMALL_CLAWED_OTTER_AVATAR_ASSET_REVISION,
  HOST_ONEWORKS_SYRIAN_HAMSTER_AVATAR_ASSET_REF,
  HOST_ONEWORKS_SYRIAN_HAMSTER_AVATAR_ASSET_REVISION,
  HOST_ONEWORKS_YELLOW_DUCKLING_AVATAR_ASSET_REF,
  HOST_ONEWORKS_YELLOW_DUCKLING_AVATAR_ASSET_REVISION,
} from '../packages/cli/src/renderer/host-ui/avatar/OfficialOneWorksAvatarAssets.js'

const require = createRequire(import.meta.url)

interface TestGlobals {
  readonly document: typeof globalThis.document
  readonly window: typeof globalThis.window
  readonly MutationObserver: typeof globalThis.MutationObserver
  readonly IS_REACT_ACT_ENVIRONMENT: typeof globalThis.IS_REACT_ACT_ENVIRONMENT
}

const previous: TestGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function installDom(theme: 'light' | 'dark' = 'light'): JSDOM {
  const dom = new JSDOM(
    `<!doctype html><html><body><div data-cordisx-app-theme="${theme}"><div id="root"></div></div></body></html>`,
    { url: 'https://host.invalid/' },
  )
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({
      matches: query.includes('dark') && theme === 'dark',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  })
  Object.defineProperty(dom.window, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(Date.now()), 0),
  })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', {
    configurable: true,
    value: (handle: number) => dom.window.clearTimeout(handle),
  })
  Object.assign(globalThis, {
    document: dom.window.document,
    window: dom.window,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

describe('HostAgentAvatar', () => {
  it('renders generated and official asset avatars via the lean renderer and follows Host theme mutations', async () => {
    const dom = installDom('light')
    const root = createRoot(dom.window.document.getElementById('root')!)
    const generated = createGeneratedAgentAvatarRef({ namespace: 'agent-definition', agentId: 'planner' })
    const officialAssets = [
      { ref: HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REF, revision: HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REVISION },
      { ref: HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REF, revision: HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REVISION },
      {
        ref: HOST_ONEWORKS_SYRIAN_HAMSTER_AVATAR_ASSET_REF,
        revision: HOST_ONEWORKS_SYRIAN_HAMSTER_AVATAR_ASSET_REVISION,
      },
      {
        ref: HOST_ONEWORKS_ASIAN_SMALL_CLAWED_OTTER_AVATAR_ASSET_REF,
        revision: HOST_ONEWORKS_ASIAN_SMALL_CLAWED_OTTER_AVATAR_ASSET_REVISION,
      },
      {
        ref: HOST_ONEWORKS_YELLOW_DUCKLING_AVATAR_ASSET_REF,
        revision: HOST_ONEWORKS_YELLOW_DUCKLING_AVATAR_ASSET_REVISION,
      },
    ] as const

    try {
      await act(async () =>
        root.render(
          <HostAgentAvatar participant={{ id: 'planner', name: 'Release Planner', avatar: generated }} />,
        )
      )
      await vi.waitFor(() => {
        const wrapper = dom.window.document.querySelector<HTMLElement>('.cxa-avatar')
        expect(wrapper?.dataset.avatarState).toBe('resolved')
        expect(wrapper?.dataset.avatarKind).toBe('generated')
        expect(wrapper?.getAttribute('aria-hidden')).toBe('true')
        expect(wrapper?.querySelector('svg.interactive-avatar__canvas')).not.toBeNull()
      })
      expect(dom.window.document.querySelector<HTMLElement>('.oneworks-avatar')?.dataset.theme).toBe('light')

      const themeHost = dom.window.document.querySelector<HTMLElement>('[data-cordisx-app-theme]')!
      await act(async () => {
        themeHost.dataset.cordisxAppTheme = 'dark'
      })
      await vi.waitFor(() =>
        expect(dom.window.document.querySelector<HTMLElement>('.oneworks-avatar')?.dataset.theme).toBe('dark')
      )

      for (const asset of officialAssets) {
        await act(async () =>
          root.render(
            <HostAgentAvatar
              participant={{ id: asset.ref, name: 'Official Agent', avatar: { kind: 'asset', ...asset } }}
            />,
          )
        )
        await vi.waitFor(() => {
          const wrapper = dom.window.document.querySelector<HTMLElement>('.cxa-avatar')
          expect(wrapper?.dataset.avatarState).toBe('resolved')
          expect(wrapper?.dataset.avatarKind).toBe('asset')
          expect(wrapper?.querySelector('svg.interactive-avatar__canvas')).not.toBeNull()
        })
      }
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders initials, neutral, and unsupported fallback boundaries and enforces LRU caching', async () => {
    expect(() => new HostAgentAvatarResolver(0)).toThrow(RangeError)
    const resolver = new HostAgentAvatarResolver(2)
    const first = createGeneratedAgentAvatarRef({ namespace: 'agent-definition', agentId: 'one' })
    const second = createGeneratedAgentAvatarRef({ namespace: 'agent-definition', agentId: 'two' })
    const third = createGeneratedAgentAvatarRef({ namespace: 'agent-definition', agentId: 'three' })
    const resolvedFirst = resolver.resolve(first)
    expect(resolvedFirst.status).toBe('resolved')
    expect(Object.isFrozen(resolvedFirst)).toBe(true)
    if (resolvedFirst.status === 'resolved') expect(Object.isFrozen(resolvedFirst.definition)).toBe(true)
    expect(resolver.resolve(first)).toBe(resolvedFirst)
    resolver.resolve(second)
    resolver.resolve(third)
    expect(resolver.size).toBe(2)

    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<HostAgentAvatar participant={{ id: 'plain', name: 'Ada Lovelace' }} />))
      const initials = dom.window.document.querySelector<HTMLElement>('.cxa-avatar')!
      expect(initials.dataset.avatarState).toBe('fallback')
      expect(initials.querySelector('.cxa-avatar-initials')?.textContent).toBe('AL')

      await act(async () =>
        root.render(<HostAgentAvatar participant={{ id: 'plain', name: 'Ada Lovelace' }} fallback="neutral" />)
      )
      const neutral = dom.window.document.querySelector<HTMLElement>('.cxa-avatar')!
      expect(neutral.querySelector('.cxa-avatar-neutral')).not.toBeNull()
      expect(neutral.textContent).toBe('')

      await act(async () =>
        root.render(
          <HostAgentAvatar
            participant={{
              id: 'bad-revision',
              name: 'Fox',
              avatar: {
                kind: 'asset',
                ref: HOST_ONEWORKS_RED_FOX_AVATAR_ASSET_REF,
                revision: HOST_ONEWORKS_ARCTIC_FOX_AVATAR_ASSET_REVISION,
              },
            }}
          />,
        )
      )
      const mismatched = dom.window.document.querySelector<HTMLElement>('.cxa-avatar')!
      expect(mismatched.dataset.avatarState).toBe('fallback')
      expect(mismatched.dataset.avatarCode).toBe('reference-unavailable')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('extracts the exact 6 scoped renderer rules and ref-counts injected style elements', async () => {
    const rendererCssPath = require.resolve('@oneworks/avatar-react/renderer.css')
    const rendererCss = await readFile(rendererCssPath, 'utf8')
    const rules = extractHostAvatarVendorRules(rendererCss)
    expect(rules.split('\n')).toHaveLength(6)
    expect(rules).toContain('.cxa-avatar .oneworks-avatar{')
    expect(rules).toContain('.cxa-avatar .oneworks-avatar[data-frame=rounded]{border-radius:12.5%}')
    expect(rules).toContain('.cxa-avatar .oneworks-avatar[data-frame=circle]{border-radius:50%}')
    expect(rules).toContain('.cxa-avatar .oneworks-avatar>.interactive-avatar{width:100%;height:100%}')
    expect(rules).not.toContain('oneworks-avatar-editor')
    expect(() => extractHostAvatarVendorRules('.unrelated{color:red}')).toThrow(/incompatible with the Host renderer/u)

    const dom = installDom()
    try {
      const releaseA = acquireAgentAvatarStyles(dom.window.document, rules)
      const releaseB = acquireAgentAvatarStyles(dom.window.document, rules)
      const styles = dom.window.document.querySelectorAll(
        `style[data-cordisx-agent-avatar-style="${AVATAR_STYLE_MARKER}"]`,
      )
      expect(styles).toHaveLength(1)
      expect(styles[0]?.textContent).toBe(rules)
      releaseA()
      releaseA()
      expect(
        dom.window.document.querySelector(`style[data-cordisx-agent-avatar-style="${AVATAR_STYLE_MARKER}"]`),
      ).not.toBeNull()
      releaseB()
      expect(
        dom.window.document.querySelector(`style[data-cordisx-agent-avatar-style="${AVATAR_STYLE_MARKER}"]`),
      ).toBeNull()
    } finally {
      dom.window.close()
    }
  })

  it('bundles AgentAvatar using only the lean @oneworks/avatar-react/renderer subpath without editor assets', async () => {
    const entry = path.resolve('packages/cli/src/renderer/host-ui/avatar/AgentAvatar.tsx')
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome120'],
      external: ['react', 'react-dom', 'react/jsx-runtime', 'cordisx/react/jsx-runtime'],
      define: { 'process.env.NODE_ENV': '"production"' },
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      loader: { '.css': 'text' },
      write: false,
      metafile: true,
      logLevel: 'silent',
    })
    const output = result.outputFiles[0]!
    const outMeta = Object.values(result.metafile.outputs)[0]!
    const avatarReactInputs = Object.entries(outMeta.inputs).filter(([file]) =>
      file.includes('@oneworks/avatar-react/')
    )
    const avatarReactBytes = avatarReactInputs.reduce((sum, [, info]) => sum + info.bytesInOutput, 0)
    expect(avatarReactInputs.some(([file]) => file.endsWith('/dist/index.js'))).toBe(false)
    expect(avatarReactInputs.some(([file]) => file.endsWith('/dist/style.css'))).toBe(false)
    expect(avatarReactInputs.some(([file]) => file.endsWith('/dist/renderer.js'))).toBe(true)
    expect(avatarReactInputs.some(([file]) => file.endsWith('/dist/renderer.css'))).toBe(true)
    expect(avatarReactBytes).toBeLessThan(512 * 1024)
    expect(output.text).not.toContain('data:image/svg+xml')
  })
})
