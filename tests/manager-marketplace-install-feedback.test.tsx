import React, { act } from 'react'
import { expect, it, vi } from 'vitest'
import type { MarketplaceCatalogPlugin } from '../packages/cli/src/renderer/marketplace.js'
import { useMarketplaceInstaller } from '../packages/cli/src/renderer/manager/model/use-marketplace-installer.js'
import { installNotificationHost } from '../packages/cli/src/renderer/notifications/host.js'
import { managerModel, managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'
import { buildDeferredPermissionPlan } from '../packages/cli/src/permission-deferral.js'
import { bindStandaloneLifecycleReview } from '../packages/cli/src/renderer/standalone-lifecycle-review.js'

it('installs the selected Marketplace artifact through the standalone owner and waits for its receipt', async () => {
  const fixture = reactManagerFixture()
  let disposeNotifications!: () => void
  await act(async () => {
    disposeNotifications = installNotificationHost(fixture.document, 'test')
  })
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: false },
  })
  const management = {
    profileId: 'test',
    revision: 4,
    activationRevision: 0,
    rendererLifecycleAccess: 'session-scoped-v1',
    runtime: { kind: 'active', runtimeGeneration: 'test', mode: 'service' },
    plugins: [],
  }
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 8,
    source: 'https://example.test/plugin',
    feedUrl: 'https://example.test/marketplace.json',
    artifact: {
      packageName: 'example',
      downloadUrl: 'https://example.test/example.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  const executionRequest = { kind: 'plugin-execute-plan', executionToken: 'session-token' }
  const planLifecycle = vi.fn(async request => ({ status: 'planned', request, snapshot: management, executionRequest }))
  let finish!: (value: unknown) => void
  const executeLifecycle = vi.fn(() =>
    new Promise(resolve => {
      finish = resolve
    })
  )
  const binding = { planLifecycle, executeLifecycle }
  let installer!: ReturnType<typeof useMarketplaceInstaller>
  function Installer() {
    installer = useMarketplaceInstaller(
      managerModel(snapshot),
      snapshot,
      { failed: 'Failed', succeeded: 'Installed' },
      {
        document: fixture.document,
        standalone: { binding, snapshot: management },
      } as any,
    )
    return null
  }
  try {
    await fixture.render(<Installer />)
    expect(installer.available).toBe(true)
    let pending!: Promise<void>
    await act(async () => {
      pending = installer.run(plugin, 'Example')
      await Promise.resolve()
    })
    expect(planLifecycle).toHaveBeenCalledExactlyOnceWith({
      kind: 'plugin-plan-marketplace',
      pluginId: plugin.id,
      sourceUrl: plugin.feedUrl,
      version: plugin.version,
      expectedCanonicalSource: plugin.source,
      expectedArtifactIntegrity: plugin.artifact!.integrity,
    })
    expect(executeLifecycle).toHaveBeenCalledExactlyOnceWith(executionRequest, 4)
    expect((installer as any).cancellable).toBe(false)
    await act(async () => {
      installer.cancel()
      finish({
        status: 'applied',
        request: planLifecycle.mock.calls[0]![0],
        pendingActivation: false,
        snapshot: {
          ...management,
          activationRevision: 1,
          plugins: [{ id: plugin.id, version: plugin.version, enabled: true }],
        },
      })
      await pending
    })
    expect(fixture.document.querySelector('[role="status"]')?.textContent).toContain('Installed')
    expect(installer.installingIdentity).toBeUndefined()
  } finally {
    await act(async () => disposeNotifications())
    await fixture.dispose()
  }
})

it('installs an optional-only Marketplace candidate without opening permission review', async () => {
  const fixture = reactManagerFixture()
  const source = 'https://example.test/plugin'
  const plan = buildDeferredPermissionPlan({
    planId: 'install-example',
    operation: 'install',
    profileId: 'test',
    identity: { source, pluginId: 'example' },
    binding: { operationId: 'install-example', runtimeGeneration: 'test', requestId: 'candidate' },
    declarations: [{ name: 'models.read', required: false, scope: {} }],
    policiesV2: [],
    policiesV4: [],
  })
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: true },
  })
  const apply = vi.fn().mockResolvedValue({ outcome: 'applied' })
  const manager = managerModel(snapshot, {
    inspectMarketplaceArtifact: vi.fn().mockResolvedValue({
      outcome: 'planned',
      operation: 'install',
      candidateId: 'candidate',
      package: { id: 'example', version: '1.0.0', canonicalSource: source },
    }),
    requestPluginLifecycle: vi.fn(),
    permissionLifecycleReviewPlanV7: vi.fn().mockResolvedValue(plan),
    applyPermissionLifecycleReviewV7: apply,
  })
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 7,
    source,
    artifact: {
      packageName: '@example/plugin',
      packageNamespace: '@example',
      publisherIdentity: 'npm:@example',
      downloadUrl: 'https://registry.example/plugin.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  let installer!: ReturnType<typeof useMarketplaceInstaller>
  function Installer() {
    installer = useMarketplaceInstaller(manager, snapshot, { failed: 'Failed', succeeded: 'Installed' })
    return null
  }
  try {
    await fixture.render(<Installer />)
    await act(async () => installer.run(plugin, 'Example'))
    expect(fixture.document.querySelector('[data-permission-authorization]')).toBeNull()
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      schemaVersion: 7,
      origin: 'host-no-decision',
      decisions: [],
    }))
  } finally {
    await fixture.dispose()
  }
})

it('limits a service-attached native install review to trusted session decisions', async () => {
  const fixture = reactManagerFixture()
  const source = 'https://example.test/plugin'
  const plan = buildDeferredPermissionPlan({
    planId: 'install-required',
    operation: 'install',
    profileId: 'test',
    identity: { source, pluginId: 'example' },
    binding: { operationId: 'install-required', runtimeGeneration: 'test', requestId: 'candidate' },
    declarations: [{ name: 'models.read', required: true, scope: {} }],
    policiesV2: [],
    policiesV4: [],
  })
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: true },
  })
  const apply = vi.fn()
  const manager = managerModel(snapshot, {
    permissionReviewInWeb: true,
    inspectMarketplaceArtifact: vi.fn().mockResolvedValue({
      outcome: 'planned',
      operation: 'install',
      candidateId: 'candidate',
      package: { id: 'example', version: '1.0.0', canonicalSource: source },
    }),
    requestPluginLifecycle: vi.fn(),
    permissionLifecycleReviewPlanV7: vi.fn().mockResolvedValue(plan),
    applyPermissionLifecycleReviewV7: apply,
  })
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 8,
    source,
    feedUrl: 'https://example.test/marketplace.json',
    artifact: {
      packageName: 'example',
      downloadUrl: 'https://example.test/example.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  let installer!: ReturnType<typeof useMarketplaceInstaller>
  function Installer() {
    installer = useMarketplaceInstaller(manager, snapshot, { failed: 'Failed', succeeded: 'Installed' }, {
      document: fixture.document,
    })
    return null
  }
  try {
    await fixture.render(<Installer />)
    let pending!: Promise<void>
    await act(async () => {
      pending = installer.run(plugin, 'Example')
      await Promise.resolve()
    })
    const overlay = fixture.document.querySelector<HTMLElement>('[data-permission-authorization]')!
    expect(overlay).not.toBeNull()
    expect(overlay.querySelector('[data-permission-decision="allow-once"]')).not.toBeNull()
    expect(overlay.querySelector('[data-permission-decision="allow-persistent"]')).toBeNull()
    expect(overlay.querySelector('[data-permission-decision="deny-persistent"]')).toBeNull()
    await act(async () => {
      overlay.querySelector<HTMLElement>('[data-permission-decision="allow-once"]')!.click()
      overlay.querySelector<HTMLElement>('[data-permission-action="confirm"]')!.click()
      await Promise.resolve()
    })
    expect(apply).not.toHaveBeenCalled()
    await act(async () => {
      overlay.dispatchEvent(
        new fixture.document.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
      await pending
    })
    expect(apply).not.toHaveBeenCalled()
  } finally {
    await fixture.dispose()
  }
})

it('opens a trusted Web review for the service-issued candidate and cancels without applying', async () => {
  const fixture = reactManagerFixture()
  const token = 'renderer-review-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
  const source = 'https://example.test/plugin'
  const plan = buildDeferredPermissionPlan({
    planId: 'install-required',
    operation: 'install',
    profileId: 'test',
    identity: { source: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`, pluginId: 'example' },
    binding: { operationId: 'install-required', runtimeGeneration: 'test', requestId: token },
    declarations: [{ name: 'models.read', required: true, scope: {} }],
    policiesV2: [],
    policiesV4: [],
  })
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: false },
  })
  const management = {
    profileId: 'test',
    revision: 4,
    activationRevision: 0,
    rendererLifecycleAccess: 'session-scoped-v1',
    runtime: { kind: 'active', runtimeGeneration: 'test', mode: 'service' },
    plugins: [],
  }
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 8,
    source,
    feedUrl: 'https://example.test/marketplace.json',
    artifact: {
      packageName: 'example',
      downloadUrl: 'https://example.test/example.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  const request = {
    kind: 'plugin-plan-marketplace',
    pluginId: plugin.id,
    sourceUrl: plugin.feedUrl,
    version: plugin.version,
    expectedCanonicalSource: source,
    expectedArtifactIntegrity: plugin.artifact!.integrity,
  }
  const apply = vi.fn()
  const signer = { signLifecycle: vi.fn() }
  const unbind = bindStandaloneLifecycleReview(fixture.document, signer as never, async () => true)
  const binding = {
    planLifecycle: vi.fn().mockResolvedValue({
      status: 'planned',
      request,
      snapshot: management,
      executionRequest: { kind: 'plugin-execute-plan', executionToken: 'session-token' },
    }),
    executeLifecycle: vi.fn().mockResolvedValue({
      status: 'permission-review-required',
      request,
      snapshot: management,
      candidateId: token,
      permissionPlan: plan,
    }),
    applyLifecycleReview: apply,
  }
  let installer!: ReturnType<typeof useMarketplaceInstaller>
  function Installer() {
    installer = useMarketplaceInstaller(
      managerModel(snapshot),
      snapshot,
      { failed: 'Failed', succeeded: 'Installed' },
      {
        document: fixture.document,
        standalone: { binding, snapshot: management } as never,
      },
    )
    return null
  }
  try {
    await fixture.render(<Installer />)
    let pending!: Promise<void>
    await act(async () => {
      pending = installer.run(plugin, 'Example')
      await Promise.resolve()
    })
    const overlay = fixture.document.querySelector<HTMLElement>('[data-permission-authorization]')!
    expect(overlay).not.toBeNull()
    expect(overlay.querySelector('[data-permission-decision="allow-once"]')).not.toBeNull()
    expect(overlay.querySelector('[data-permission-decision="allow-persistent"]')).not.toBeNull()
    expect(overlay.querySelector('[data-permission-decision="deny-persistent"]')).toBeNull()
    await act(async () => {
      overlay.querySelector<HTMLElement>('[data-permission-action="confirm"]')!.click()
      overlay.dispatchEvent(
        new fixture.document.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
      await pending
    })
    expect(signer.signLifecycle).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  } finally {
    unbind()
    await fixture.dispose()
  }
})

it('keeps failed installation feedback visible, allows retry, and does not report cancellation as failure', async () => {
  const fixture = reactManagerFixture()
  let disposeNotifications!: () => void
  await act(async () => {
    disposeNotifications = installNotificationHost(fixture.document, 'test')
  })
  let rejectInspection!: (error: Error) => void
  const inspect = vi.fn((_request, signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      rejectInspection = reject
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  )
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: true },
  })
  const manager = managerModel(snapshot, {
    inspectMarketplaceArtifact: inspect,
    requestPluginLifecycle: vi.fn(),
  })
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 7,
    source: 'https://example.test/plugin',
    artifact: {
      packageName: '@example/plugin',
      packageNamespace: '@example',
      publisherIdentity: 'npm:@example',
      downloadUrl: 'https://registry.example/plugin.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  function Installer() {
    const installer = useMarketplaceInstaller(manager, snapshot, { failed: 'Install failed', succeeded: 'Installed' })
    return (
      <>
        <button
          disabled={installer.installingIdentity !== undefined}
          onClick={() => void installer.run(plugin, 'Example')}
        >
          Install
        </button>
        <button onClick={installer.cancel}>Cancel</button>
      </>
    )
  }
  try {
    await fixture.render(<Installer />)
    await fixture.click('#root button:first-child')
    expect(fixture.element('#root button:first-child')).toHaveProperty('disabled', true)
    await act(async () => rejectInspection(new Error('Download failed (ECONNRESET)')))
    expect(fixture.document.querySelector('[role="alert"]')?.textContent).toContain('Download failed (ECONNRESET)')
    expect(fixture.element('#root button:first-child')).toHaveProperty('disabled', false)
    await fixture.click('[aria-label="Dismiss notification"]')
    await fixture.click('#root button:first-child')
    await fixture.click('#root button:last-child')
    expect(fixture.document.querySelector('[role="alert"]')).toBeNull()
    expect(fixture.element('#root button:first-child')).toHaveProperty('disabled', false)
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(manager.requestPluginLifecycle).not.toHaveBeenCalled()
  } finally {
    await act(async () => disposeNotifications())
    await fixture.dispose()
  }
})

it('keeps Marketplace installation single-flight until completion or explicit cancellation', async () => {
  const fixture = reactManagerFixture()
  const inspections: Array<{
    readonly signal: AbortSignal
    reject(error: Error): void
  }> = []
  const inspect = vi.fn((_request, signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => inspections.push({ signal, reject }))
  )
  const snapshot = managerSnapshot({
    pluginLifecycle: { profileId: 'test', revision: 0, runtimeGeneration: 'test', operationsAvailable: true },
  })
  const manager = managerModel(snapshot, {
    inspectMarketplaceArtifact: inspect,
    requestPluginLifecycle: vi.fn(),
  })
  const plugin = {
    id: 'example',
    identity: 'example@1.0.0',
    version: '1.0.0',
    schemaVersion: 7,
    source: 'https://example.test/plugin',
    artifact: {
      packageName: '@example/plugin',
      packageNamespace: '@example',
      publisherIdentity: 'npm:@example',
      downloadUrl: 'https://registry.example/plugin.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    },
  } as MarketplaceCatalogPlugin
  let installer!: ReturnType<typeof useMarketplaceInstaller>
  function Installer() {
    installer = useMarketplaceInstaller(manager, snapshot, { failed: 'Install failed', succeeded: 'Installed' })
    return null
  }
  try {
    await fixture.render(<Installer />)
    let first!: Promise<void>
    await act(async () => {
      first = installer.run(plugin, 'Example')
      await installer.run(plugin, 'Example')
    })
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(inspections[0]?.signal.aborted).toBe(false)

    await act(async () => {
      installer.cancel()
      expect(inspections[0]?.signal.aborted).toBe(true)
      inspections[0]?.reject(new Error('cancelled'))
      await first
    })

    await act(async () => {
      const retry = installer.run(plugin, 'Example')
      expect(inspect).toHaveBeenCalledTimes(2)
      inspections[1]?.reject(new Error('retry failed'))
      await retry
    })
  } finally {
    await fixture.dispose()
  }
})
