import { cssDeclarations, findCssDeclarations } from '../helpers/css-declarations.js'
import { JSDOM } from 'jsdom'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildRendererBundle } from '../../packages/cli/src/launcher/bundle.js'
import { loadConfig } from '../../packages/cli/src/launcher/config.js'
import { defaultUiPlaygroundConfig } from '../../packages/cli/src/playground/defaults.js'
import { exactDomPermissionPolicies, installPermissionPolicyBridge } from '../helpers/dom-permission.js'
import { CORDISX_CAPABILITY_CATALOG_VERSION } from '../../packages/cli/src/capability-risk-catalog.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../../packages/cli/src/permission-contracts.js'
import { permissionSecurityFingerprint } from '../../packages/cli/src/permission-model-v2.js'
import { defaultPluginIds } from './ui-playground.fixtures.js'

async function createRuntimeFixture() {
  const config = await loadConfig(defaultUiPlaygroundConfig, { profileId: 'playground' })
  expect(config.plugins.map(plugin => plugin.id)).toEqual(defaultPluginIds)
  const pointIdsByPlugin = new Map<string, readonly string[]>([
    ['slot-showcase', [
      'app',
      'main',
      'session.content',
      'sidebar.footer.before-control',
      'sidebar.footer.after-control',
      'sidebar.footer.menu',
      'sidebar.account.menu',
      'sidebar.navigation.items',
      'workspace.toolbar.items',
      'session.header.actions',
      'composer.toolbar.items',
      'environment.panel.header-actions',
      'environment.panel.sections',
      'environment.section.actions',
      'environment.section.rows',
      'environment.row.trailing-actions',
    ]],
    ['hello-toolbar', ['workspace.toolbar.items']],
    ['settings-tab-demo', ['manager.settings.navigation-items', 'manager.content']],
    ['channel', ['manager.settings.navigation-items', 'manager.content']],
    ['cli-proxy-api', ['sidebar.navigation.items', 'main']],
  ])
  const domPermissionPolicies = exactDomPermissionPolicies(
    'playground',
    config.plugins.flatMap(plugin => {
      const pointIds = pointIdsByPlugin.get(plugin.id)
      return pointIds === undefined ? [] : [{ id: plugin.id, entry: plugin.entry, pointIds }]
    }),
  )
  const channel = config.plugins.find(plugin => plugin.id === 'channel')!
  const accountRead = {
    name: 'channel.accounts.read' as const,
    required: true,
    scope: {},
  }
  const permissionPolicies = [...domPermissionPolicies, {
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
    schemaVersion: 2 as const,
    key: {
      profileId: 'playground',
      identity: { source: pathToFileURL(channel.entry).href, pluginId: channel.id },
      capability: accountRead.name,
      scope: accountRead.scope,
      securityFingerprint: permissionSecurityFingerprint(CORDISX_CAPABILITY_CATALOG_VERSION, accountRead),
    },
    policy: 'allow-persistent' as const,
  }]
  const bundle = await buildRendererBundle(config, {
    playground: true,
    generation: 'playground-test-1',
    profileId: 'playground',
    permission: { profileId: 'playground', bridgeToken: '5'.repeat(64), policies: permissionPolicies },
  })
  const dom = new JSDOM(
    `<!doctype html><html data-theme="dark"><head></head><body>
      <aside>
        <nav data-cordisx-playground-surface="sidebar.navigation.items"></nav>
        <footer><span data-cordisx-playground-surface="sidebar.footer.before-control"></span><button data-cordisx-playground-template="sidebar.footer">Tools</button><span data-cordisx-playground-surface="sidebar.footer.after-control"></span></footer>
        <button data-cordisx-playground-manager-trigger>Manager</button>
      </aside>
      <main data-cordisx-playground-session-id="fixture-session">
        <header data-cordisx-playground-surface="session.header.actions"><button data-cordisx-playground-template="session.header">Session</button></header>
        <div data-cordisx-playground-surface="composer.toolbar.items"><button data-cordisx-playground-template="composer.toolbar">Composer</button></div>
        <input data-cordisx-playground-reasoning type="range" min="0" max="4" value="2">
      </main>
      <main data-cordisx-playground-seat="app"></main><main data-cordisx-playground-seat="main"></main><main data-cordisx-playground-seat="session.content"></main>
    </body></html>`,
    { runScripts: 'dangerously', url: 'http://127.0.0.1/' },
  )
  try {
    Object.defineProperty(dom.window, 'structuredClone', { configurable: true, value: structuredClone })
    Object.assign(dom.window, { TextEncoder, TextDecoder })
    installPermissionPolicyBridge(dom.window)
    dom.window.eval(bundle)
    for (
      let attempt = 0;
      attempt < 100 && dom.window.document.documentElement.dataset.cordisxReady !== 'true';
      attempt += 1
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const runtime = dom.window as unknown as {
      __cordisxRuntime?: {
        snapshot(): {
          plugins: readonly { id: string; name: string; description?: string; icon?: string; status: string }[]
          platform: { mode: string }
          navigation: { outlets: readonly { id: string; activeRoute?: string; presentation: string }[] }
        }
        dispose(): Promise<void>
      }
    }
    return { config, permissionPolicies, dom, runtime }
  } catch (error) {
    dom.window.close()
    throw error
  }
}

export function registerRuntimeTests() {
  describe.sequential('comprehensive real plugin runtime', () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixture>>
    let initialNotificationRows: number
    let createdRowId: string | undefined
    const configFormState = () =>
      fixture.dom.window.document.querySelector<HTMLElement>('[data-plugin-config-form="form-schema-gallery"]')
        ?.dataset.state
    const notificationRows = () =>
      fixture.dom.window.document.querySelectorAll('[data-config-path="notificationRules"] .cxf-array-row').length
    const visibleArrayPage = () =>
      fixture.dom.window.document.querySelector<HTMLElement>(
        '[data-plugin-config-form="form-schema-gallery"] .cxf-form-page-layer:not([hidden])',
      )
    beforeAll(async () => {
      fixture = await createRuntimeFixture()
    }, 60_000)
    afterAll(async () => {
      if (!fixture) return
      const { dom, runtime } = fixture
      try {
        await runtime.__cordisxRuntime?.dispose()
        await new Promise(resolve => setTimeout(resolve, 0))
      } finally {
        dom.window.close()
      }
    }, 60_000)
    it('boots with explicit Playground seats and projects the real Manager', async () => {
      const { dom, runtime } = fixture
      expect(dom.window.document.documentElement.dataset.cordisxReady).toBe('true')
      expect(runtime.__cordisxRuntime?.snapshot().plugins.map(plugin => ({ id: plugin.id, status: plugin.status })))
        .toEqual(defaultPluginIds.map(id => ({ id, status: 'active' })))
      expect(runtime.__cordisxRuntime?.snapshot().plugins.map(plugin => plugin.name)).toEqual([
        'Slot Showcase',
        'Hello Toolbar',
        'Form Schema Gallery',
        'Settings Navigation Demo',
        'Plugin Console Showcase',
        'Channels',
        'CLIProxy Providers',
      ])
      dom.window.document.documentElement.lang = 'zh-CN'
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(runtime.__cordisxRuntime?.snapshot().plugins.map(plugin => plugin.name)).toEqual([
        '点位展示',
        '工具栏问候',
        '表单结构展示',
        '设置导航演示',
        '插件控制台展示',
        '渠道',
        'CLIProxy 提供方',
      ])
      expect(runtime.__cordisxRuntime?.snapshot().plugins.find(plugin => plugin.id === 'channel')?.description)
        .toBe('管理渠道连接与会话。')
      expect(runtime.__cordisxRuntime?.snapshot().plugins.find(plugin => plugin.id === 'cli-proxy-api')?.icon)
        .toMatch(/^data:image\/png;base64,/)
      expect(runtime.__cordisxRuntime?.snapshot().platform.mode).toBe('unavailable')
      for (
        let attempt = 0;
        attempt < 100
        && dom.window.document.querySelector(
            '[data-cordisx-playground-surface="sidebar.navigation.items"] [data-cordisx-surface-host]',
          ) === null;
        attempt += 1
      ) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(
        dom.window.document.querySelector(
          '[data-cordisx-playground-surface="sidebar.navigation.items"] [data-cordisx-surface-host]',
        ),
      ).not.toBeNull()
      expect(
        dom.window.document.querySelector(
          '[data-cordisx-playground-surface="session.header.actions"] [data-cordisx-surface-host]',
        ),
      ).not.toBeNull()
      expect(
        dom.window.document.querySelector(
          '[data-cordisx-playground-surface="composer.toolbar.items"] [data-cordisx-surface-host]',
        ),
      ).not.toBeNull()
      const showcaseNavigation = [
        ...dom.window.document.querySelectorAll<HTMLButtonElement>(
          '[data-cordisx-playground-surface="sidebar.navigation.items"] .cordisx-nav-primary',
        ),
      ]
        .find(button => button.textContent?.includes('结构化 UI 演示'))
      expect(showcaseNavigation).toBeDefined()
      expect(showcaseNavigation?.closest('[data-sidebar-item]')).not.toBeNull()
      showcaseNavigation?.click()
      for (
        let attempt = 0;
        attempt < 100
        && runtime.__cordisxRuntime?.snapshot().navigation.outlets.find(item => item.id === 'main')?.activeRoute
          !== 'slot-showcase:main.analytics';
        attempt += 1
      ) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(runtime.__cordisxRuntime?.snapshot().navigation.outlets.find(item => item.id === 'main')).toMatchObject({
        activeRoute: 'slot-showcase:main.analytics',
        presentation: 'presented',
      })
      expect(dom.window.document.querySelector('[data-cordisx-page-outlet="main"]')?.hidden).toBe(false)
      const publicSnapshotJson = JSON.stringify(runtime.__cordisxRuntime?.snapshot())
      expect(publicSnapshotJson).not.toContain('extensionPointControls')
      expect(publicSnapshotJson).not.toContain('principalHandle')
      expect(publicSnapshotJson).not.toContain('principal:')
      const trigger = dom.window.document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
      const reactManager = dom.window.document.querySelector('[data-cordisx-react-manager="true"]')
      expect(reactManager).not.toBeNull()
      const managerStyles = dom.window.document.getElementById('cordisx-react-manager-style')?.textContent ?? ''
      expect(managerStyles).toContain('.t-input {')
      expect(managerStyles).toContain('.t-textarea__inner {')
      expect(cssDeclarations(managerStyles, '.cxr-root')).toMatchObject({
        position: 'relative',
        'z-index': '2147483500',
      })
      expect(cssDeclarations(managerStyles, '.cxr-root :is(.t-popup,.t-dialog__ctx)')).toMatchObject({
        'z-index': '2147483600 !important',
      })
      expect(cssDeclarations(managerStyles, '.cxr-backdrop')).toMatchObject({
        position: 'fixed',
        inset: '0',
        'z-index': '2147483500',
      })
      expect(cssDeclarations(managerStyles, '.cxr-tabs')).toMatchObject({
        display: 'flex',
        'min-height': '38px',
        flex: 'none',
      })
      expect(cssDeclarations(managerStyles, '.cxr-list')).toMatchObject({
        display: 'grid',
        'grid-template-columns': 'repeat(auto-fill,minmax(min(260px,100%),1fr))',
      })
      expect(cssDeclarations(managerStyles, '.cxr-plugin-actions')).toMatchObject({
        position: 'absolute',
        top: '50%',
        transform: 'translateY(-50%)',
      })
      expect(cssDeclarations(managerStyles, '.cxf-form-body')).toMatchObject({
        display: 'grid',
        'min-width': '0',
        'align-content': 'start',
        'grid-auto-rows': 'max-content',
      })
      expect(cssDeclarations(managerStyles, '.cxf-item[data-control-layout="compact"] .cxf-control-seat'))
        .toMatchObject({
          width: 'auto',
          'max-width': '100%',
          'justify-self': 'end',
        })
      expect(managerStyles).not.toContain('.cxf-control-seat { width: auto; max-width: 100%; padding-right: 10px;')
      expect(managerStyles).toContain(
        '.cxf-form-page-stack, .cxf-form-page-root, .cxf-form-page-layer, .cxf-form-subpage { display: flex;',
      )
      expect(managerStyles).toContain('.cxf-form-subpage-header { display: grid;')
      expect(managerStyles).toContain(
        '.cxf-form-page[data-form-page-layout="fill"] > .cxf-form-page-scroll { flex: 1; overflow: auto; }',
      )
      expect(cssDeclarations(managerStyles, '.cxf-array-item-fields')).toMatchObject({ gap: '0' })
      expect(managerStyles).not.toContain('.cxf-array-dialog-control')
      expect(managerStyles).toContain('.cxr-page[data-plugin-detail]:has(> .cxr-plugin-config-panel)')
      expect(managerStyles).toContain(
        '.cxf-form-surface, .cxf-react-form-shell { display: flex; min-width: 0; min-height: 0; flex: 1; flex-direction: column; }',
      )
      expect(cssDeclarations(managerStyles, '.cxr-plugin-config-panel .cxf-react-form')).toMatchObject({
        'min-height': '0',
        flex: '1',
        overflow: 'hidden',
      })
      expect(findCssDeclarations(managerStyles, '.cxr-page[data-plugin-detail]')?.display).not.toBe('flex')
      expect(trigger.closest('.cxr-trigger-seat')?.previousElementSibling).toBe(
        dom.window.document.querySelector('[data-cordisx-playground-manager-trigger]'),
      )
      expect(trigger.closest('[data-sidebar-item="host.manager"]')?.querySelector('.cxsi-brand-mark img')).not
        .toBeNull()
      expect(trigger.classList.contains('cxsi-primary')).toBe(true)
      expect(trigger.querySelector('svg')).toBeNull()
      trigger.click()
      expect(dom.window.document.querySelector<HTMLElement>('[data-cordisx-manager-modal]')).not.toBeNull()
      dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      dom.window.document.querySelector<HTMLButtonElement>('[data-tab="plugins"]')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      const brandArtwork = new Map([
        ['slot-showcase', 'fe40a39bba90adac7848d16d792a7559deffc6012c05552a0d8db203b72cd310'],
        ['channel', '8a989a7a2c83d66d4b10381e77bf596222f8301980518a86b4fbbcad006c1e0d'],
        ['cli-proxy-api', '15295b1c1634e631b5e1d11a4b17838778c3d4cba03cca95b8bf5d13c13ff0d4'],
      ])
      for (const [pluginId, digest] of brandArtwork) {
        const uri = dom.window.document.querySelector<HTMLImageElement>(
          `[data-plugin-id="${pluginId}"] [data-icon-kind="artwork"] img`,
        )?.src
        expect(uri).toMatch(/^data:image\/png;base64,/)
        const bytes = Buffer.from(uri!.slice('data:image/png;base64,'.length), 'base64')
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest)
      }
      const internalAccents = new Map([
        ['hello-toolbar', 'solar'],
        ['form-schema-gallery', 'violet'],
        ['settings-tab-demo', 'polar'],
        ['console-showcase', 'ember'],
      ])
      const gradientPhases = new Set<string>()
      for (const [pluginId, accent] of internalAccents) {
        const internalBadge = dom.window.document.querySelector(
          `[data-plugin-id="${pluginId}"] [data-internal-plugin-badge="${pluginId}"]`,
        )
        expect(internalBadge?.getAttribute('data-accent')).toBe(accent)
        expect(internalBadge?.getAttribute('data-brand-geometry')).toBe('official-1440-segments')
        expect(internalBadge?.getAttribute('data-gradient-mode')).toBe('segment-depth')
        expect(internalBadge?.getAttribute('data-gradient-phase')).toMatch(/^\d+$/)
        gradientPhases.add(internalBadge?.getAttribute('data-gradient-phase') ?? '')
        const derivedMarks = internalBadge?.querySelectorAll<HTMLImageElement>('img') ?? []
        expect(derivedMarks).toHaveLength(2)
        for (const mark of derivedMarks) expect(mark.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
        expect(internalBadge?.textContent).toBe('')
      }
      expect(gradientPhases.size).toBe(internalAccents.size)
    }, 60_000)
    it('keeps array creation isolated until confirmation and retires cancelled field identities', async () => {
      const { dom } = fixture
      dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-id="form-schema-gallery"]')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      dom.window.document.querySelector<HTMLButtonElement>('[data-plugin-detail-tab="config"]')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(dom.window.document.querySelector('.cxf-array-row-summary')?.tagName).toBe('SPAN')
      const visibleArrayDialog = () =>
        [...dom.window.document.querySelectorAll<HTMLElement>('.t-dialog__ctx')]
          .find(dialog =>
            dialog.querySelector('.cxf-array-item-dialog') !== null
            && dom.window.getComputedStyle(dialog).display !== 'none'
          )
      initialNotificationRows = notificationRows()
      expect(configFormState()).toBe('pristine')
      const notificationAdd = dom.window.document.querySelector<HTMLButtonElement>(
        '[data-config-path="notificationRules"] [data-array-action="add"]',
      )
      notificationAdd?.click()
      await new Promise(resolve => setTimeout(resolve, 10))
      let createPage = visibleArrayPage()
      expect(createPage?.textContent).toContain('创建数组项')
      expect(visibleArrayDialog()).toBeUndefined()
      expect(createPage?.querySelector('.cxf-form-subpage-header .cxr-breadcrumbs')?.textContent).toContain(
        '通知规则/创建数组项',
      )
      expect(createPage?.querySelector('.cxr-breadcrumbs [aria-current="page"]')?.textContent).toBe('创建数组项')
      expect(
        dom.window.document.querySelector<HTMLElement>(
          '[data-plugin-config-form="form-schema-gallery"] .cxf-form-page-root',
        )?.hidden,
      ).toBe(true)
      expect(
        dom.window.document.querySelector('[data-plugin-config-form="form-schema-gallery"]')?.querySelectorAll(
          'form',
        ),
      ).toHaveLength(1)
      const pageFieldRows = [
        ...createPage!.querySelectorAll<HTMLElement>('.cxf-array-item-fields.cxf-form-grid > .cxf-item'),
      ]
      expect(pageFieldRows.map(row => row.dataset.hostFormPrimitive)).toEqual(['input', 'checkbox'])
      for (const row of pageFieldRows) {
        const label = row.querySelector<HTMLElement>(':scope > .cxf-label-row')
        const control = row.querySelector<HTMLElement>(':scope > .cxf-control-seat')
        expect(label).not.toBeNull()
        expect(control?.getAttribute('aria-labelledby')).toBe(label?.id)
        expect(row.querySelector(':scope > .cxf-error')).not.toBeNull()
      }
      expect(
        createPage?.querySelector(
          '.cxf-array-item-fields > [data-host-form-primitive="checkbox"][data-control-layout="compact"]',
        ),
      ).not.toBeNull()
      expect(createPage?.querySelector<HTMLInputElement>('.cxf-array-item-fields input[type="checkbox"]')?.checked)
        .toBe(true)
      expect(createPage?.querySelector('[data-host-form-action="field-actions"]')).toBeNull()
      expect(createPage?.querySelector('.cxf-array-dialog-field, .cxf-array-dialog-control')).toBeNull()
      expect(
        [...createPage!.querySelectorAll<HTMLButtonElement>('.cxf-form-subpage-actions button')].find(button =>
          button.textContent?.trim() === '创建'
        )?.disabled,
      ).toBe(true)
      expect(createPage?.textContent).not.toContain('此项为必填项')
      const invalidDestinationInput = createPage?.querySelector<HTMLInputElement>(
        '.cxf-array-item-fields input[type="text"]',
      )
      invalidDestinationInput?.focus()
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(
        invalidDestinationInput,
        'x',
      )
      invalidDestinationInput?.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      invalidDestinationInput?.blur()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(createPage?.textContent).toContain('请输入符合长度要求的文本')
      expect(
        [...createPage!.querySelectorAll<HTMLButtonElement>('.cxf-form-subpage-actions button')].find(button =>
          button.textContent?.trim() === '创建'
        )?.disabled,
      ).toBe(true)
      const firstCreateFieldPath = pageFieldRows[0]?.dataset.configPath
      expect(firstCreateFieldPath).toBeTruthy()
      expect(notificationRows()).toBe(initialNotificationRows)
      expect(configFormState()).toBe('pristine')
      ;[...createPage!.querySelectorAll<HTMLButtonElement>('button')].find(button =>
        button.textContent?.trim() === '取消'
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(notificationRows()).toBe(initialNotificationRows)
      expect(configFormState()).toBe('pristine')
      expect(visibleArrayPage()).toBeNull()
      expect(notificationAdd).toBe(dom.window.document.activeElement)
      dom.window.document.querySelector<HTMLButtonElement>(
        '[data-config-path="notificationRules"] [data-array-action="add"]',
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 10))
      createPage = visibleArrayPage()
      expect(createPage?.querySelector<HTMLElement>('.cxf-array-item-fields > .cxf-item')?.dataset.configPath).not
        .toBe(firstCreateFieldPath)
      const destinationInput = createPage?.querySelector<HTMLInputElement>(
        '.cxf-array-item-fields input[type="text"]',
      )
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(
        destinationInput,
        'Created after confirm',
      )
      destinationInput?.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(
        [...createPage!.querySelectorAll<HTMLButtonElement>('.cxf-form-subpage-actions button')].find(button =>
          button.textContent?.trim() === '创建'
        )?.disabled,
      ).toBe(false)
      ;[...createPage!.querySelectorAll<HTMLButtonElement>('button')].find(button =>
        button.textContent?.trim() === '创建'
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(notificationRows()).toBe(initialNotificationRows + 1)
      expect(configFormState()).toBe('dirty')
      const createdRow = [
        ...dom.window.document.querySelectorAll<HTMLElement>('[data-config-path="notificationRules"] .cxf-array-row'),
      ].at(-1)
      createdRowId = createdRow?.dataset.hostArrayItemId
      expect(createdRowId).toBeTruthy()
    }, 60_000)
    it('preserves array item ownership through editing, deletion and reset', async () => {
      const { dom } = fixture
      const createdRow = [
        ...dom.window.document.querySelectorAll<HTMLElement>('[data-config-path="notificationRules"] .cxf-array-row'),
      ].at(-1)
      expect(createdRow?.dataset.hostArrayItemId).toBe(createdRowId)
      createdRow?.querySelector<HTMLButtonElement>('.cxf-array-row-actions button[aria-label="编辑条目"]')?.click()
      let arrayPage: HTMLElement | null = null
      for (let attempt = 0; attempt < 10 && arrayPage === null; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
        arrayPage = visibleArrayPage()
      }
      expect(arrayPage).not.toBeNull()
      expect(arrayPage?.querySelector('.cxf-array-item-fields > .cxf-item')?.getAttribute('data-config-path'))
        .toContain(createdRowId)
      expect(arrayPage?.querySelector('.cxr-breadcrumbs [aria-current="page"]')?.textContent).toBe('编辑第 2 项')
      ;[...arrayPage!.querySelectorAll<HTMLButtonElement>('.cxr-breadcrumbs button')].find(button =>
        button.textContent?.trim() === '通知规则'
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      const firstNotificationRow = dom.window.document.querySelector<HTMLElement>(
        '[data-config-path="notificationRules"] .cxf-array-row',
      )
      firstNotificationRow?.querySelector<HTMLButtonElement>('button[aria-label="删除条目"]')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(notificationRows()).toBe(1)
      expect(
        dom.window.document.querySelector<HTMLElement>('[data-config-path="notificationRules"] .cxf-array-row')
          ?.dataset.hostArrayItemId,
      ).toBe(createdRowId)
      dom.window.document.querySelector<HTMLButtonElement>(
        '[data-config-path="notificationRules"] [data-host-form-action="field-actions"]',
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 10))
      ;[...dom.window.document.querySelectorAll<HTMLElement>('.t-dropdown__item')].find(item =>
        item.textContent?.includes('回滚此字段修改')
      )?.click()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(configFormState()).toBe('pristine')
      expect(notificationRows()).toBe(initialNotificationRows)
      expect(
        dom.window.document.querySelector<HTMLElement>('[data-config-path="notificationRules"] .cxf-array-row')
          ?.dataset.hostArrayItemId,
      ).not.toBe(createdRowId)
    }, 60_000)
    it('reloads and disposes while retaining the selected plugin detail', async () => {
      const { config, permissionPolicies, dom, runtime } = fixture
      dom.window.document.querySelector<HTMLButtonElement>('.cxr-breadcrumbs button')?.click()
      await new Promise(resolve => setTimeout(resolve, 0))
      for (const [index, id] of defaultPluginIds.entries()) {
        dom.window.document.querySelector<HTMLButtonElement>(`[data-plugin-id="${id}"]`)?.click()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(dom.window.document.querySelector('[data-plugin-detail]')?.getAttribute('data-plugin-detail')).toBe(id)
        expect(dom.window.document.querySelectorAll('[data-plugin-detail-tab]')).toHaveLength(8)
        if (index < defaultPluginIds.length - 1) {
          dom.window.document.querySelector<HTMLButtonElement>('.cxr-breadcrumbs button')?.click()
          await new Promise(resolve => setTimeout(resolve, 0))
        }
      }
      const firstRuntime = runtime.__cordisxRuntime!
      let disposed = false
      const dispose = firstRuntime.dispose.bind(firstRuntime)
      firstRuntime.dispose = async () => {
        disposed = true
        await dispose()
      }
      const reload = await buildRendererBundle(config, {
        playground: true,
        generation: 'playground-test-2',
        profileId: 'playground',
        permission: { profileId: 'playground', bridgeToken: '5'.repeat(64), policies: permissionPolicies },
      })
      dom.window.eval(reload)
      for (let attempt = 0; attempt < 100 && runtime.__cordisxRuntime === firstRuntime; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(disposed).toBe(true)
      expect(runtime.__cordisxRuntime?.snapshot().plugins.map(plugin => ({ id: plugin.id, status: plugin.status })))
        .toEqual(defaultPluginIds.map(id => ({ id, status: 'active' })))
      expect(dom.window.document.querySelector('[data-plugin-detail]')?.getAttribute('data-plugin-detail')).toBe(
        'cli-proxy-api',
      )
      expect(dom.window.document.querySelectorAll('[data-plugin-detail-tab]')).toHaveLength(8)
      await runtime.__cordisxRuntime?.dispose()
      await new Promise(resolve => setTimeout(resolve, 200))
    }, 60_000)
  })
}
