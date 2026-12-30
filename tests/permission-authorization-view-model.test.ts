import { describe, expect, it } from 'vitest'
import {
  buildPermissionAuthorizationPlanV2,
  CapabilityRiskCatalog,
  HOST_CAPABILITY_RISK_ENTRIES,
} from '../packages/cli/src/capability-risk-catalog.js'
import {
  type PermissionAuthorizationProjectionInput,
  PermissionAuthorizationViewModel,
} from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PERMISSION_LOCALE_CATALOGS } from '../packages/cli/src/permission-locales.js'
import type { CordisXCapabilityDeclarationV2 } from '../packages/cli/src/permission-contracts.js'

const identity = { source: 'file:///plugins/demo.js', pluginId: 'demo' } as const

function resolve(locale: 'en' | 'zh-CN') {
  const catalog = CORDISX_PERMISSION_LOCALE_CATALOGS.find(item => item.locale === locale)!
  return (message: { readonly key: string; readonly fallback?: string }) => (
    catalog.messages[message.key] ?? message.fallback ?? `[[${message.key}]]`
  )
}

function declaration(
  name: CordisXCapabilityDeclarationV2['name'],
  required: boolean,
  scope: CordisXCapabilityDeclarationV2['scope'],
): CordisXCapabilityDeclarationV2 {
  return {
    name,
    required,
    rationale: {
      title: { key: `${name}.title`, fallback: 'Why this plugin asks' },
      description: { key: `${name}.description`, fallback: 'The plugin uses this for its task timeline.' },
      feature: { key: `${name}.feature`, fallback: 'Task timeline' },
      deniedBehavior: { key: `${name}.denied`, fallback: 'The timeline remains unavailable.' },
    },
    security: { dataUse: 'ephemeral', retention: 'runtime', externalTransfer: false },
    scope,
  }
}

function model() {
  return new PermissionAuthorizationViewModel(buildPermissionAuthorizationPlanV2({
    planId: 'permission-plan-1',
    operation: 'install',
    profileId: 'work',
    identity,
    binding: {
      operationId: 'install:demo:1',
      runtimeGeneration: 'runtime-1',
      moduleGeneration: 'demo-1',
      requestId: 'request-1',
    },
    declarations: [
      declaration('models.read', true, {}),
      declaration('agent.events.read', false, { sessionIds: ['session-1'] }),
      declaration('tasks.control', true, {
        sessions: [{ providerId: 'codex', remoteSessionId: 'thread-1' }],
      }),
    ],
    policies: [],
    contextFor: item => ({
      operation: 'install',
      providerKind: item.name.startsWith('agent.') ? 'host-local' : 'current-connection',
      providerTrust: item.name === 'tasks.control' ? 'unverified' : 'native',
      availability: item.name === 'agent.events.read' ? 'unavailable' : 'supported',
    }),
  }))
}

function projectionInput(locale: 'en' | 'zh-CN'): PermissionAuthorizationProjectionInput {
  return {
    plugin: {
      name: 'Demo',
      source: 'file:///plugins/demo.js',
      trust: 'unverified',
      icon: 'host-token:plugin',
    },
    availability: {
      'models.read': {
        status: 'supported',
        reason: { key: 'models-available', fallback: 'The current connection is available.' },
        providerIds: ['desktop-current'],
      },
      'agent.events.read': {
        status: 'unavailable',
        reason: { key: 'events-unavailable', fallback: 'No matching event provider is active.' },
        providerIds: ['host-agent-events'],
      },
    },
    resolve: resolve(locale),
    scope: scope => JSON.stringify(scope),
    requestSource: 'package-install',
  }
}

describe('permission authorization information architecture', () => {
  it('does not offer a permanent denial when only a permanent allowance can be applied', () => {
    const viewModel = new PermissionAuthorizationViewModel(model().plan, { allowPersistentOnly: true })
    const options = viewModel.project(projectionInput('en')).items[0]!.authorizationOptions
    expect(options.map(item => item.value)).toContain('allow-persistent')
    expect(options.map(item => item.value)).not.toContain('deny-persistent')
    expect(() => viewModel.select('models.read', 'deny-persistent')).toThrow('permission decision is not allowed')
  })

  it('projects one dialog heading, flat capability items, and separately labelled plugin rationale', () => {
    const projection = model().project(projectionInput('en'))
    expect(projection.heading).toBe('Review permissions before installing')
    expect(projection.items).toHaveLength(3)
    expect(projection.items.map(item => item.name)).not.toContain(projection.heading)
    expect(projection.items.every(item => item.rationale?.label === 'Plugin-provided explanation')).toBe(true)
    expect(projection.items[0]).toMatchObject({
      requirement: 'Required',
      sensitivity: 'Low risk',
      reviewMode: 'batch-eligible',
      reviewModeLabel: 'Batch review',
      authorizationLabel: 'Authorization method',
      denialImpact: 'The plugin will be blocked because this permission is required.',
    })
    expect(projection.actions).toEqual({
      cancel: 'Cancel',
      confirm: 'Confirm',
      manage: 'Manage plugin permissions',
    })
  })

  it('keeps availability orthogonal to policy selection and forbids persistent high-risk grants', () => {
    const projection = model().project(projectionInput('en'))
    const unavailable = projection.items.find(item => item.capability === 'agent.events.read')!
    expect(unavailable.availability).toMatchObject({ status: 'unavailable', statusLabel: 'Unavailable now' })
    expect(unavailable.authorizationOptions).toHaveLength(4)
    expect(unavailable.authorizationOptions.find(item => item.value === 'allow-once')?.selected).toBe(true)
    const highRisk = projection.items.find(item => item.capability === 'tasks.control')!
    expect(highRisk.sensitivity).toBe('High risk')
    expect(highRisk).toMatchObject({ reviewMode: 'explicit', reviewModeLabel: 'Explicit review' })
    expect(highRisk.authorizationOptions.map(item => item.value)).not.toContain('allow-persistent')
    expect(highRisk.authorizationOptions.find(item => item.value === 'deny-once')?.selected).toBe(true)
  })

  it('offers only session decisions when the connected owner cannot persist a native review', () => {
    const viewModel = new PermissionAuthorizationViewModel(model().plan, { sessionOnly: true })
    const options = viewModel.project(projectionInput('en')).items.flatMap(item => item.authorizationOptions)
    expect(options.some(item => item.value === 'allow-persistent' || item.value === 'deny-persistent')).toBe(false)
    expect(() => viewModel.select('models.read', 'allow-persistent')).toThrow('permission decision is not allowed')
    viewModel.select('models.read', 'allow-once')
    expect(viewModel.confirm()).toMatchObject({ status: 'confirmed' })
  })

  it('reprojects locale without losing the request or selected authorization lifetime', () => {
    const viewModel = model()
    viewModel.select('agent.events.read', 'deny-persistent')
    const english = viewModel.project(projectionInput('en'))
    const chinese = viewModel.project(projectionInput('zh-CN'))
    expect(english.heading).toBe('Review permissions before installing')
    expect(chinese.heading).toBe('安装前确认权限')
    expect(chinese.items.find(item => item.capability === 'agent.events.read')?.name).toBe('读取 Agent 事件')
    expect(chinese.items.find(item => item.capability === 'agent.events.read')?.authorizationOptions)
      .toContainEqual({ value: 'deny-persistent', label: '始终拒绝', selected: true })
    expect(viewModel.plan.planId).toBe('permission-plan-1')
  })

  it('returns one exact bound decision document and settles only once', () => {
    const viewModel = model()
    viewModel.select('models.read', 'allow-once')
    const result = viewModel.confirm()
    expect(result).toMatchObject({
      status: 'confirmed',
      decision: {
        planId: 'permission-plan-1',
        profileId: 'work',
        identity,
        binding: { operationId: 'install:demo:1', runtimeGeneration: 'runtime-1', requestId: 'request-1' },
      },
    })
    if (result.status !== 'confirmed') throw new Error('expected a confirmed result')
    expect(result.decision.decisions).toHaveLength(3)
    expect(result.decision.decisions[0]).toMatchObject({ capability: 'models.read', decision: 'allow-once' })
    expect(() => viewModel.confirm()).toThrow('already settled')
  })

  it('has complete English and Chinese Host copy for every catalog capability', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const catalog = CORDISX_PERMISSION_LOCALE_CATALOGS.find(item => item.locale === locale)!
      for (const entry of HOST_CAPABILITY_RISK_ENTRIES) {
        for (const message of Object.values(entry.presentation)) {
          expect(catalog.messages[message.key], `${locale}/${message.key}`).toBeTypeOf('string')
        }
      }
    }
    expect(new CapabilityRiskCatalog().snapshot()).toHaveLength(HOST_CAPABILITY_RISK_ENTRIES.length)
  })

  it('hides opaque Service Mode plugin aliases in the user-facing source while preserving identity and external URLs', () => {
    const alias = `https://renderer.cordisx.invalid/plugin/${'a'.repeat(64)}`
    const aliasWithIntegrity = `${alias} · sha256:${'b'.repeat(64)}`
    const servicePlan = buildPermissionAuthorizationPlanV2({
      planId: 'service-plan-1',
      operation: 'install',
      profileId: 'work',
      identity: { source: alias, pluginId: 'demo' },
      binding: {
        operationId: 'install:demo:service',
        runtimeGeneration: 'runtime-1',
        moduleGeneration: 'demo-1',
        requestId: 'request-service',
      },
      declarations: [declaration('models.read', true, {})],
      policies: [],
      contextFor: () => ({
        operation: 'install',
        providerKind: 'current-connection',
        providerTrust: 'native',
        availability: 'supported',
      }),
    })
    const viewModel = new PermissionAuthorizationViewModel(servicePlan)
    const input = (source: string, locale: 'en' | 'zh-CN', requestSource = source) => ({
      ...projectionInput(locale),
      plugin: { ...projectionInput(locale).plugin, source },
      requestSource,
    })

    const enProjection = viewModel.project(input(alias, 'en'))
    const zhProjection = viewModel.project(input(alias, 'zh-CN'))
    expect(enProjection.plugin.source).toBe('Installed on this Host')
    expect(zhProjection.plugin.source).toBe('本机已安装插件')
    expect(enProjection.items[0]!.technical.requestSource).toBe(alias)

    const fallbackProjection = viewModel.project({
      ...input(alias, 'en'),
      resolve: message => message.fallback ?? message.key,
    })
    expect(fallbackProjection.plugin.source).toBe('Installed on this Host')

    expect(viewModel.project(input(aliasWithIntegrity, 'en', alias)).plugin.source)
      .toBe(`Installed on this Host · sha256:${'b'.repeat(64)}`)
    expect(viewModel.project(input(aliasWithIntegrity, 'zh-CN', alias)).plugin.source)
      .toBe(`本机已安装插件 · sha256:${'b'.repeat(64)}`)

    const externalUrl = 'https://example.com/plugins/demo.js'
    expect(viewModel.project(input(externalUrl, 'en')).plugin.source).toBe(externalUrl)
    const wrappedUrl = `https://example.com/?ref=${encodeURIComponent(alias)}`
    expect(viewModel.project(input(wrappedUrl, 'en')).plugin.source).toBe(wrappedUrl)

    const confirmed = viewModel.confirm()
    expect(confirmed).toMatchObject({
      status: 'confirmed',
      decision: { identity: { source: alias, pluginId: 'demo' } },
    })
  })
})
