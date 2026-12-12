import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PlatformExecutionPolicyV1 } from '@cordisx/protocol/platform-execution-policy/v1'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validRuntimeCatalog } from '../packages/cli/src/platform-runtime-catalog.js'
import {
  mapAgySettingsToExecutionPolicy,
  mapClaudeDefaultModeToExecutionPolicy,
  parseCodexConfigTomlPolicy,
  PLATFORM_DEFAULT_EXECUTION_POLICY,
  readAllRuntimeDefaultExecutionPolicies,
  readClaudeConfigDefaultPolicy,
  readCodexConfigDefaultPolicy,
} from '../packages/cli/src/providers/runtime-default-execution-policy.js'
import {
  EXECUTION_POLICY_LAST_PRESET_STORAGE_KEY,
  readLastUsedExecutionPreset,
} from '../packages/cli/src/renderer/host-ui/session-execution-policy-display.js'
import type { ModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import { reactManagerFixture } from './helpers/react-manager.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const globals = Object.fromEntries(
  [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'MutationObserver',
    'localStorage',
    'IS_REACT_ACT_ENVIRONMENT',
  ].map(key => [key, Reflect.get(globalThis, key)]),
)

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  })
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

afterEach(() => {
  globalThis.__cordisxSharedReactRuntime?.dispose()
  for (const [key, value] of Object.entries(globals)) {
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Reflect.set(globalThis, key, value)
  }
})

describe('Host UI polish (Items 1–6) & Unified Codex Permissions (Item 7)', () => {
  it('renders corner count badges, icon-only capability tags, hover-overlay icon actions, and full-row expand click (Items 1–4, 6)', async () => {
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    const onSave = vi.fn(async () => ({ status: 'applied' as const, applies: 'app-restart' as const, revision: 'r2' }))
    const snapshot = {
      loading: false,
      entries: [],
      providers: [
        {
          providerId: 'deepseek',
          title: 'DeepSeek',
          icon: 'host:settings' as const,
          selectorBrand: 'deepseek' as const,
          models: [
            { id: 'deepseek-chat', label: 'DeepSeek Chat' },
            { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
          ],
        },
      ],
    }
    const registry = {
      snapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: async () => {},
      hasLiveSource: () => true,
      standaloneModelServices: {
        modelServicesAvailable: true,
        modelServicesWritable: true,
        modelServicesRead: vi.fn(async () => ({
          status: 'ok' as const,
          revision: 'r1',
          services: [
            {
              id: 'deepseek',
              displayName: 'DeepSeek',
              baseUrl: 'https://api.deepseek.com/v1',
              protocols: ['openai-responses', 'anthropic-messages', 'openai-completions'],
              codexModels: ['deepseek-chat'],
              claudeModels: ['deepseek-reasoner'],
              sharedModels: ['deepseek-chat', 'deepseek-reasoner'],
              enabled: true,
              keyConfigured: true,
            },
          ],
        })),
        modelServicesSave: onSave,
      },
    } as unknown as ModelProviderRegistry

    const fixture = reactManagerFixture()
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      await vi.waitFor(() =>
        expect(fixture.document.querySelector('[data-shared-model-service="deepseek"]')).not.toBeNull()
      )

      const card = fixture.element('[data-shared-model-service="deepseek"]')
      const header = card.querySelector('.cxms-provider-header')!
      const toggle = header.querySelector<HTMLButtonElement>('.cxms-provider-toggle')!

      // Item 4: numeric model count rendered as corner badge inside the left icon box; NO right-side text pill
      const iconBox = toggle.querySelector('.cxms-provider-icon-box')!
      const cornerBadge = iconBox.querySelector('.cxms-model-count-badge')!
      expect(cornerBadge.textContent).toBe('2')
      expect(cornerBadge.getAttribute('aria-label')).toBe('2 个模型')
      expect(toggle.querySelector('.cxms-provider-trailing .cxms-model-count')).toBeNull()

      // Item 6: icon-only capability tags under title (zero verbose text labels rendered inline)
      const tags = [...toggle.querySelectorAll('.cxms-provider-pills .cxms-tag-icon')]
      expect(tags.map(tag => tag.getAttribute('data-badge-id'))).toEqual([
        'cross-app',
        'rt-codex',
        'rt-claude',
        'rt-agy',
        'rt-dsh',
      ])
      expect(tags.every(tag => tag.textContent === '')).toBe(true)
      expect(tags[0]?.getAttribute('title')).toBe('跨应用')
      expect(tags[1]?.getAttribute('title')).toBe('Codex')

      // Item 3: icon-only edit & delete buttons (zero inline text "编辑" / "删除")
      const editBtn = header.querySelector<HTMLButtonElement>('.cxms-shared-actions button[data-action="edit"]')!
      const deleteBtn = header.querySelector<HTMLButtonElement>('.cxms-shared-actions button[data-action="delete"]')!
      expect(editBtn.textContent).toBe('')
      expect(deleteBtn.textContent).toBe('')
      expect(editBtn.getAttribute('aria-label')).toContain('DeepSeek')
      expect(deleteBtn.getAttribute('aria-label')).toContain('删除')

      // Item 2: clicking full-row toggle expands/collapses; clicking edit does NOT toggle expansion
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      await act(async () => editBtn.click())
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(fixture.document.querySelector('.cxmc-editor')).not.toBeNull()
      await act(async () => (fixture.element('.cxmc-editor-actions button:first-child') as HTMLButtonElement).click())

      await act(async () => toggle.click())
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      await act(async () => toggle.click())
      expect(toggle.getAttribute('aria-expanded')).toBe('false')

      // Item 1 & 3 CSS contract check: seamless header hover + overlay actions hidden by default
      const modelServicesCss = readFileSync(
        path.join(repoRoot, 'packages/cli/src/renderer/manager/pages/model-services.css'),
        'utf8',
      )
      expect(modelServicesCss).toContain('.cxms-provider-header:has(.cxms-provider-toggle:not(:disabled)):hover')
      expect(modelServicesCss).toContain('position: absolute;')
      expect(modelServicesCss).toContain('.cxms-model-count-badge')
    } finally {
      await fixture.dispose()
    }
  })

  it('clears WorkspaceColumns header split & collapse button when ManagerContentKeepAlive is hidden (Item 5) and keeps page header menu above manager z-index', async () => {
    const dom = installDom()
    const { WorkspaceColumns } = await import('../packages/cli/src/renderer/host-ui/WorkspaceColumns.js')
    const root = createRoot(dom.window.document.getElementById('root')!)

    const renderHarness = (keepAliveState: 'active' | 'hidden') => (
      <div className="cxr-standalone-layer">
        <section className="cxr-dialog" data-standalone-application="true">
          <main className="cxr-main" data-cordisx-standalone-has-header="true">
            <header className="cxr-header">
              <div className="cxr-heading">
                <h2>{keepAliveState === 'active' ? '对话' : '关于 CordisX'}</h2>
              </div>
              <div className="cxr-titlebar-actions">
                <div className="cxr-titlebar-actions" data-manager-workspace-collapse="true" />
              </div>
            </header>
            <div className="cxr-content">
              <div
                hidden={keepAliveState === 'hidden'}
                data-manager-content-keepalive={keepAliveState}
                style={keepAliveState === 'active' ? { display: 'contents' } : { display: 'none' }}
              >
                <WorkspaceColumns
                  middle={<div>Conversations List</div>}
                  main={<div>Conversation Detail</div>}
                  middleCollapsible
                  collapseMiddleLabel="收起列表"
                  expandMiddleLabel="展开列表"
                />
              </div>
            </div>
          </main>
        </section>
      </div>
    )

    try {
      await act(async () => root.render(renderHarness('active')))
      const main = dom.window.document.querySelector<HTMLElement>('.cxr-main')!
      const activeSize = main.style.getPropertyValue('--cxr-workspace-middle-size')
      expect(activeSize).toMatch(/^\d+px$/u)
      expect(main.querySelector('[data-manager-workspace-collapse="true"] .cxr-ui-workspace-columns__collapse'))
        .not.toBeNull()

      // Navigate away to a listless page (e.g. 关于 CordisX): keep-alive hides Conversations
      await act(async () => root.render(renderHarness('hidden')))
      expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('')
      expect(main.querySelector('[data-manager-workspace-collapse="true"] .cxr-ui-workspace-columns__collapse'))
        .toBeNull()

      // Navigate back to Conversations: restores middle-size token and collapse button immediately
      await act(async () => root.render(renderHarness('active')))
      expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe(activeSize)
      expect(main.querySelector('[data-manager-workspace-collapse="true"] .cxr-ui-workspace-columns__collapse'))
        .not.toBeNull()

      // Verify page-header-actions menu z-index sits above .cxr-root (2147483500)
      const headerActionsCss = readFileSync(
        path.join(repoRoot, 'packages/cli/src/renderer/page-header-actions.css'),
        'utf8',
      )
      const zMatch = /\.cordisx-page-header-menu\s*\{[^}]*z-index:\s*(\d+)/u.exec(headerActionsCss)
      expect(Number(zMatch?.[1] ?? 0)).toBeGreaterThan(2147483500)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('reads real runtime config defaults for Codex, Claude Code, and AGY and validates runtimeDefaultPolicies (Item 7)', async () => {
    expect(
      parseCodexConfigTomlPolicy(`
        sandbox_mode = "danger-full-access"
        approval_policy = "never"
        approvals_reviewer = "user"
      `),
    ).toEqual({ scope: 'full-access', approval: 'never', reviewer: 'user' })

    expect(
      parseCodexConfigTomlPolicy(`
        sandbox_mode = "workspace-write"
        approval_policy = "on-request"
        approvals_reviewer = "auto_review"
        [sandbox_workspace_write]
        network_access = true
      `),
    ).toEqual({ scope: 'workspace-write', approval: 'on-request', reviewer: 'auto-review', networkAccess: true })

    expect(mapClaudeDefaultModeToExecutionPolicy('plan')).toEqual({
      scope: 'read-only',
      approval: 'on-request',
      reviewer: 'user',
    })
    expect(mapClaudeDefaultModeToExecutionPolicy('acceptEdits')).toEqual({
      scope: 'workspace-write',
      approval: 'on-request',
      reviewer: 'auto-review',
    })
    expect(mapClaudeDefaultModeToExecutionPolicy('bypassPermissions')).toEqual({
      scope: 'full-access',
      approval: 'never',
      reviewer: 'user',
    })
    expect(mapAgySettingsToExecutionPolicy({ permissionMode: 'turbo' })).toEqual({
      scope: 'full-access',
      approval: 'never',
      reviewer: 'user',
    })

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'cordisx-runtime-policy-'))
    try {
      await mkdir(path.join(tmp, '.codex'), { recursive: true })
      await mkdir(path.join(tmp, '.claude'), { recursive: true })
      await mkdir(path.join(tmp, '.gemini', 'antigravity'), { recursive: true })
      await writeFile(
        path.join(tmp, '.codex', 'config.toml'),
        'sandbox_mode = "read-only"\napproval_policy = "on-request"\n',
      )
      await writeFile(
        path.join(tmp, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
      )
      await writeFile(
        path.join(tmp, '.gemini', 'antigravity', 'settings.json'),
        JSON.stringify({ approvalPolicy: 'auto' }),
      )
      const env = { HOME: tmp }
      expect(await readCodexConfigDefaultPolicy(env)).toEqual({
        scope: 'read-only',
        approval: 'on-request',
        reviewer: 'user',
      })
      expect(await readClaudeConfigDefaultPolicy(env)).toEqual({
        scope: 'full-access',
        approval: 'never',
        reviewer: 'user',
      })
      const all = await readAllRuntimeDefaultExecutionPolicies(['codex', 'claude-code', 'agy', 'aiden', 'dsh'], env)
      expect(all.codex).toEqual({ scope: 'read-only', approval: 'on-request', reviewer: 'user' })
      expect(all['claude-code']).toEqual({ scope: 'full-access', approval: 'never', reviewer: 'user' })
      expect(all.agy).toEqual({ scope: 'workspace-write', approval: 'on-request', reviewer: 'auto-review' })
      expect(all.dsh).toEqual(PLATFORM_DEFAULT_EXECUTION_POLICY)

      expect(
        validRuntimeCatalog({
          contract: 'cordisx.platform-runtime-catalog/v1',
          schemaVersion: 1,
          targets: [],
          runtimeDefaultPolicies: all,
        }),
      ).toBe(true)
      expect(
        validRuntimeCatalog({
          contract: 'cordisx.platform-runtime-catalog/v1',
          schemaVersion: 1,
          targets: [],
          runtimeDefaultPolicies: { codex: { scope: 'invalid-scope' as never, approval: 'never' } },
        }),
      ).toBe(false)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('never renders 权限未观测 / 未观测 · 只读, resolves 4-tier cascade, and persists user preset selections (Item 7)', async () => {
    const dom = installDom()
    const { SessionExecutionPolicyControl } = await import(
      '../packages/cli/src/renderer/host-ui/SessionExecutionPolicyControl.js'
    )
    const root = createRoot(dom.window.document.getElementById('root')!)
    const onPresetChange = vi.fn()

    try {
      // Tier 4: platform default (no observed policy, no last-used, no runtime default)
      await act(async () => {
        root.render(
          <SessionExecutionPolicyControl
            runtimeId="codex"
            locale="zh-CN"
            onPresetChange={onPresetChange}
          />,
        )
      })
      let trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
      expect(trigger.textContent).toContain('请求批准')
      expect(trigger.textContent).not.toContain('权限未观测')
      expect(trigger.dataset.permissionSource).toBe('platform-default')

      // Tier 3: runtime default (e.g. Claude bypassPermissions -> unified Codex 完全访问权限)
      await act(async () => {
        root.render(
          <SessionExecutionPolicyControl
            runtimeId="claude-code"
            defaultPolicy={{ scope: 'full-access', approval: 'never', reviewer: 'user' }}
            locale="zh-CN"
            onPresetChange={onPresetChange}
          />,
        )
      })
      trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
      expect(trigger.textContent).toContain('完全访问权限')
      expect(trigger.dataset.permissionSource).toBe('runtime-default')

      // Open popover: must NOT show 未观测 · 只读 or redundant header row; shows 4 unified Codex presets
      await act(async () => trigger.click())
      const popover = dom.window.document.querySelector('.cxr-exec-policy-popover')!
      expect(popover.getAttribute('aria-label')).toBe('执行与审批权限')
      expect(popover.querySelector('.cxr-exec-policy-pop-head')).toBeNull()
      expect(popover.textContent).not.toContain('未观测')
      expect(popover.textContent).not.toContain('执行与审批权限')
      expect(popover.textContent).not.toContain('运行时默认')
      expect(trigger.getAttribute('title')).toContain('运行时默认')
      const presets = [...popover.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      expect(presets.map(btn => btn.dataset.presetId)).toEqual(['read-only', 'ask', 'approve-for-me', 'full-access'])

      // Tier 2: pick "帮我批准" -> updates pill immediately & persists to localStorage
      const approveBtn = popover.querySelector<HTMLButtonElement>('[data-preset-id="approve-for-me"]')!
      await act(async () => approveBtn.click())
      expect(onPresetChange).toHaveBeenCalledWith('approve-for-me', {
        scope: 'workspace-write',
        approval: 'on-request',
        reviewer: 'auto-review',
      })
      expect(readLastUsedExecutionPreset('claude-code', dom.window.localStorage)).toBe('approve-for-me')
      expect(dom.window.localStorage.getItem(EXECUTION_POLICY_LAST_PRESET_STORAGE_KEY)).toContain('approve-for-me')
      expect(trigger.textContent).toContain('帮我批准')
      expect(trigger.dataset.permissionSource).toBe('last-used')

      // Tier 1: observed policy takes highest priority over last-used & runtime default
      const observed: PlatformExecutionPolicyV1 = {
        contract: 'cordisx.platform-execution-policy/v1',
        schemaVersion: 1,
        access: 'observed',
        scope: 'read-only',
        approval: 'on-request',
        reviewer: 'user',
      }
      await act(async () => {
        root.render(
          <SessionExecutionPolicyControl
            runtimeId="claude-code"
            policy={observed}
            defaultPolicy={{ scope: 'full-access', approval: 'never', reviewer: 'user' }}
            locale="zh-CN"
          />,
        )
      })
      trigger = dom.window.document.querySelector<HTMLButtonElement>('.cxr-exec-policy-trigger')!
      expect(trigger.textContent).toContain('只读')
      expect(trigger.dataset.permissionSource).toBe('observed')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})
