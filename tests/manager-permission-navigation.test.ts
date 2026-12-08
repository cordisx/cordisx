import { describe, expect, it, vi } from 'vitest'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => null,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))
import {
  DEV_PERMISSION_REVIEW_GRACE_MS,
  LOCAL_DEV_CONTENT_SETTLE_GRACE_MS,
  reconcileManagerContentRoute,
} from '../packages/cli/src/renderer/manager/ManagerApp.js'
import type {
  ManagerPluginSnapshot,
  ManagerSettingsNavigationItemSnapshot,
  ManagerSnapshot,
} from '../packages/cli/src/renderer/manager.js'

function createPlugin(overrides: Partial<ManagerPluginSnapshot> = {}): ManagerPluginSnapshot {
  return {
    id: 'demo',
    source: 'file:///demo',
    name: 'Demo',
    inject: [],
    config: {},
    configuration: {
      schemaVersion: 1,
      fields: [],
      values: {},
      revision: 1,
    } as unknown as ManagerPluginSnapshot['configuration'],
    status: 'active',
    ...overrides,
  }
}

const item: ManagerSettingsNavigationItemSnapshot = {
  id: 'demo:service',
  owner: 'demo',
  group: 'after-settings',
  navigationGroup: 'resources',
  order: 10,
  disabled: false,
  title: 'Demo service',
  description: 'Review access before opening.',
  pageTitle: 'Demo service',
  pageDescription: 'Review access before opening.',
  icon: 'host:settings',
  route: { id: 'service' },
  permissionReview: { capability: 'ui.extension-points.render', fingerprint: 'permission-1' },
}

describe('Manager permission-review navigation', () => {
  it('replaces a protected content route with its exact Host permission route', () => {
    expect(reconcileManagerContentRoute(
      { kind: 'manager-content', id: item.id, reference: item.route },
      [item],
    )).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })
  })

  it('keeps authorized content and rejects missing destinations', () => {
    expect(reconcileManagerContentRoute(
      { kind: 'manager-content', id: item.id, reference: item.route },
      [{ ...item, permissionReview: undefined }],
    )).toBeUndefined()
    expect(reconcileManagerContentRoute(
      { kind: 'manager-content', id: 'missing', reference: { id: 'missing' } },
      [item],
    )).toEqual({ kind: 'primary', page: 'plugins' })
  })

  it('preserves manager-content during transient local-dev update or reload gaps', () => {
    const route = { kind: 'manager-content', id: item.id, reference: item.route } as const
    const localDev = {
      origin: 'local-dev',
      pluginId: 'demo',
      sourcePath: '/tmp/demo',
      state: 'building',
    } as const
    const snapshot: Pick<ManagerSnapshot, 'plugins' | 'localDevelopment'> = {
      plugins: [createPlugin({ status: 'updating', development: localDev })],
      localDevelopment: [localDev],
    }

    expect(reconcileManagerContentRoute(route, [], { snapshot, knownOwner: 'demo' })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: {
        plugins: [createPlugin({ status: 'active', development: { ...localDev, state: 'ready' } })],
        localDevelopment: [{ ...localDev, state: 'ready' }],
      },
      managementSnapshot: {
        plugins: [{ id: 'demo', status: 'pending-activation' } as never],
      },
      allowSettlingGrace: false,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: {
        plugins: [createPlugin({ status: 'active', development: { ...localDev, state: 'ready' } })],
        localDevelopment: [{ ...localDev, state: 'ready' }],
      },
      allowSettlingGrace: true,
    })).toBeUndefined()
  })

  it('redirects to permission review when a reloaded local-dev item requires authorization', () => {
    const route = { kind: 'manager-content', id: item.id, reference: item.route } as const
    const localDev = {
      origin: 'local-dev',
      pluginId: 'demo',
      sourcePath: '/tmp/demo',
      state: 'ready',
    } as const

    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: {
        plugins: [createPlugin({ status: 'active', development: localDev })],
        localDevelopment: [localDev],
      },
      allowSettlingGrace: true,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })
  })

  it('falls back to plugins for uninstalled, blocked, failed, expired-grace, or non-dev plugins', () => {
    const route = { kind: 'manager-content', id: item.id, reference: item.route } as const
    const localDevReady = {
      origin: 'local-dev',
      pluginId: 'demo',
      sourcePath: '/tmp/demo',
      state: 'ready',
    } as const

    // Non-dev active plugin without update/dev-reload signals falls back immediately
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      allowSettlingGrace: true,
    })).toEqual({ kind: 'primary', page: 'plugins' })

    // Packaged plugin actively updating or in standalone dev-reload waits only within bounds
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'updating' })] },
      allowTransitionWait: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'updating' })] },
      allowTransitionWait: false,
    })).toEqual({ kind: 'primary', page: 'plugins' })
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      recentlyTransitioned: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      allowSettlingGrace: false,
    })).toEqual({ kind: 'primary', page: 'plugins' })

    // Packaged plugin in standalone dev-reload still falls back immediately on terminal states or permission block
    for (const status of ['uninstalling', 'permission-blocked', 'blocked', 'configured-disabled', 'failed'] as const) {
      expect(reconcileManagerContentRoute(route, [], {
        snapshot: { plugins: [createPlugin({ status })] },
        developmentReloadSessionActive: true,
        recentlyTransitioned: true,
        allowSettlingGrace: true,
      })).toEqual({ kind: 'primary', page: 'plugins' })
    }

    // All plugin sources transiently absent during dev-reload or before marker is established wait within bounds
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [], localDevelopment: [] },
      managementSnapshot: { plugins: [] },
      developmentReloadSessionActive: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [], localDevelopment: [] },
      managementSnapshot: { plugins: [] },
      standaloneDevProbePending: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    // Once settling grace expires (or non-dev mode confirms probe=false), permanent absence falls back to plugins
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [], localDevelopment: [] },
      managementSnapshot: { plugins: [] },
      developmentReloadSessionActive: true,
      allowSettlingGrace: false,
    })).toEqual({ kind: 'primary', page: 'plugins' })
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [], localDevelopment: [] },
      managementSnapshot: { plugins: [] },
      standaloneDevProbePending: false,
      allowSettlingGrace: true,
    })).toEqual({ kind: 'primary', page: 'plugins' })

    // Local-dev plugin uninstalled / removed from snapshots
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: { plugins: [], localDevelopment: [] },
      knownOwner: 'demo',
      allowSettlingGrace: true,
    })).toEqual({ kind: 'primary', page: 'plugins' })

    // Local-dev plugin terminal statuses
    for (const status of ['uninstalling', 'permission-blocked', 'blocked', 'configured-disabled', 'failed'] as const) {
      expect(reconcileManagerContentRoute(route, [], {
        snapshot: {
          plugins: [createPlugin({ status, development: localDevReady })],
          localDevelopment: [localDevReady],
        },
        allowSettlingGrace: true,
      })).toEqual({ kind: 'primary', page: 'plugins' })
    }

    // Local-dev build failure
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: {
        plugins: [createPlugin({ status: 'active', development: { ...localDevReady, state: 'failed' } })],
        localDevelopment: [{ ...localDevReady, state: 'failed' }],
      },
      allowSettlingGrace: true,
    })).toEqual({ kind: 'primary', page: 'plugins' })

    // Settling grace expired while item remains absent
    expect(reconcileManagerContentRoute(route, [], {
      snapshot: {
        plugins: [createPlugin({ status: 'active', development: localDevReady })],
        localDevelopment: [localDevReady],
      },
      allowSettlingGrace: false,
    })).toEqual({ kind: 'primary', page: 'plugins' })
  })

  it('defers transient permissionReview during dev update/reload and redirects on revocation or timeout', () => {
    const route = { kind: 'manager-content', id: item.id, reference: item.route } as const

    // Normal authorization flow (not updating, not previously authorized, not probe-pending): redirects immediately
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      allowSettlingGrace: true,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })

    // During packaged plugin update or recently transitioned reload: defers permission redirect while Content blocks mount
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'updating' })] },
      allowTransitionWait: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      recentlyTransitioned: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      standaloneDevProbePending: true,
      allowSettlingGrace: true,
    })).toBeUndefined()

    // Once new generation policies settle without permissionReview: stays on manager-content
    expect(reconcileManagerContentRoute(route, [{ ...item, permissionReview: undefined }], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: true,
    })).toBeUndefined()

    // Dedicated 8s permission-transition grace is distinct from 2s missing-route settling grace
    expect(LOCAL_DEV_CONTENT_SETTLE_GRACE_MS).toBe(2_000)
    expect(DEV_PERMISSION_REVIEW_GRACE_MS).toBe(8_000)
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: false,
      allowPermissionGrace: true,
    })).toBeUndefined()
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: false,
      allowPermissionGrace: false,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })

    // Real permission revocation (grace expired, transition wait expired, or permission-blocked): redirects immediately
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'active' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: false,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'updating' })] },
      allowTransitionWait: false,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })
    expect(reconcileManagerContentRoute(route, [item], {
      snapshot: { plugins: [createPlugin({ status: 'permission-blocked' })] },
      developmentReloadSessionActive: true,
      previouslyAuthorized: true,
      allowSettlingGrace: true,
    })).toEqual({
      kind: 'permission',
      pluginId: 'demo',
      capability: 'ui.extension-points.render',
      fingerprint: 'permission-1',
    })
  })
})
