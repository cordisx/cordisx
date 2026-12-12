import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it } from 'vitest'
import { PublicBrandIcon } from '../packages/cli/src/renderer/host-ui/PublicBrandIcon.js'
import {
  ProviderCapabilityPills,
  ProviderIconBadge,
} from '../packages/cli/src/renderer/manager/pages/model-catalog/UnifiedProviderCards.js'
import { cloneRasterImageSnapshot } from '../packages/cli/src/renderer/raster-image.js'

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

describe('PublicBrandIcon', () => {
  it('renders verified runtime brand icons and neutral fallbacks without hostId spoofing', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <div>
            <PublicBrandIcon kind="runtime" id="codex" size={14} />
            <PublicBrandIcon kind="runtime" id="claude-code" size={14} />
            <PublicBrandIcon kind="runtime" id="dsh" size={14} />
            <PublicBrandIcon kind="runtime" id="agy" size={14} />
            <PublicBrandIcon kind="runtime" id="antigravity" size={14} />
            <PublicBrandIcon kind="runtime" id="agy-local" size={14} />
            <PublicBrandIcon kind="runtime" id="custom-codex-proxy" size={14} />
          </div>,
        )
      )
      const items = dom.window.document.querySelectorAll('.cxr-ui-brand-icon')
      expect(items[0]?.querySelector('[data-codex-brand-icon="true"]')).not.toBeNull()
      expect(items[1]?.querySelector('[data-selector-brand="claude"]')).not.toBeNull()
      expect(items[2]?.querySelector('[data-selector-brand="deepseek"]')).not.toBeNull()
      expect(items[3]?.querySelector('[data-selector-brand="antigravity"]')).not.toBeNull()
      expect(items[4]?.querySelector('[data-selector-brand="antigravity"]')).not.toBeNull()
      expect(items[5]?.querySelector('[data-selector-brand="antigravity"]')).not.toBeNull()
      expect(items[6]?.querySelector('[data-host-icon-key="navigation.runtime"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('prefers validated BrandIconV1 and canonical provider IDs without guessing from custom labels', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const raster = {
      kind: 'raster-image' as const,
      image: cloneRasterImageSnapshot({
        $schema:
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json',
        contract: 'cordisx.raster-image-snapshot/v1',
        schemaVersion: 1,
        mediaType: 'image/png',
        encoding: 'base64',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
        width: 1,
        height: 1,
      }),
    }
    try {
      await act(async () =>
        root.render(
          <div>
            <PublicBrandIcon kind="provider" id="openai" />
            <PublicBrandIcon kind="provider" id="anthropic" />
            <PublicBrandIcon kind="provider" id="native:agy" />
            <PublicBrandIcon kind="provider" id="agy-native" />
            <PublicBrandIcon kind="provider" id="agy-local" />
            <PublicBrandIcon kind="provider" id="agy" />
            <PublicBrandIcon kind="provider" id="google" />
            <PublicBrandIcon kind="provider" id="custom-1" icon={raster} />
            <PublicBrandIcon kind="provider" id="custom-relay" label="OpenAI Official" />
          </div>,
        )
      )
      const items = dom.window.document.querySelectorAll('.cxr-ui-brand-icon')
      expect(items[0]?.querySelector('[data-selector-brand="openai"]')).not.toBeNull()
      expect(items[1]?.querySelector('[data-selector-brand="claude"]')).not.toBeNull()
      expect(items[2]?.querySelector('[data-selector-brand="google"]')).not.toBeNull()
      expect(items[3]?.querySelector('[data-selector-brand="google"]')).not.toBeNull()
      expect(items[4]?.querySelector('[data-selector-brand="google"]')).not.toBeNull()
      expect(items[5]?.querySelector('[data-selector-brand="google"]')).not.toBeNull()
      expect(items[6]?.querySelector('[data-selector-brand="google"]')).not.toBeNull()
      expect(items[7]?.querySelector('[data-brand-icon-kind="raster-image"]')).not.toBeNull()
      expect(items[8]?.querySelector('[data-host-icon-key="action.settings"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders model brand marks and falls back cleanly for opaque identifiers', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <div>
            <PublicBrandIcon kind="model" id="gpt-5.4" />
            <PublicBrandIcon kind="model" id="claude-sonnet-4-5" />
            <PublicBrandIcon kind="model" id="google/gemini-2.5-pro" />
            <PublicBrandIcon kind="model" id="deployment-west" label="GPT 5" />
          </div>,
        )
      )
      const items = dom.window.document.querySelectorAll('.cxr-ui-brand-icon')
      expect(items[0]?.querySelector('[data-selector-brand="openai"]')).not.toBeNull()
      expect(items[1]?.querySelector('[data-selector-brand="claude"]')).not.toBeNull()
      expect(items[2]?.querySelector('[data-selector-brand="gemini"]')).not.toBeNull()
      expect(items[3]?.querySelector('[data-host-icon-key="agent.reasoning"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders official Antigravity runtime capability pill and Google AGY provider badge on Model Services cards', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <div>
            <ProviderCapabilityPills
              providerId="deepseek"
              sharedService={{
                id: 'deepseek',
                displayName: 'DeepSeek',
                baseUrl: 'https://api.deepseek.com',
                apiKeyEnv: 'DEEPSEEK_API_KEY',
                enabled: true,
                protocols: ['openai-completions'],
                models: { agy: ['deepseek-chat'] },
              }}
              locale="zh-CN"
            />
            <ProviderIconBadge providerId="native:agy" title="AGY" locale="zh-CN" />
            <ProviderIconBadge providerId="agy-local" title="AGY" locale="zh-CN" />
          </div>,
        )
      )
      const agyPill = dom.window.document.querySelector('[data-badge-id="rt-agy"]')
      expect(agyPill?.querySelector('[data-selector-brand="antigravity"] img')).not.toBeNull()
      const providerBadges = dom.window.document.querySelectorAll('.cxms-provider-icon-box')
      expect(providerBadges[0]?.querySelector('[data-selector-brand="google"] img')).not.toBeNull()
      expect(providerBadges[1]?.querySelector('[data-selector-brand="google"] img')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})
