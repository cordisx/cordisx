import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ActiveDeviceFilterChip,
  ModelServiceDeviceFilterMenu,
  ServiceDeviceBadges,
} from '../packages/cli/src/renderer/manager/pages/model-catalog/ModelServiceDeviceFilter.js'
import { ModelServiceDevicesTab } from '../packages/cli/src/renderer/manager/pages/model-catalog/ModelServiceDevicesTab.js'

const devices = [
  {
    nodeId: 'node_000000000000000000000001',
    displayName: 'MacBook',
    isSelf: true,
    health: 'healthy',
    platform: 'darwin/arm64',
    zoneIds: ['zone:default'],
    groups: [],
  },
  {
    nodeId: 'node_111111111111111111111111',
    displayName: 'Server1',
    isSelf: false,
    health: 'healthy',
    platform: 'linux/x64',
    zoneIds: ['zone:default'],
    groups: [],
  },
  {
    nodeId: 'node_222222222222222222222222',
    displayName: 'Server2',
    isSelf: false,
    health: 'offline',
    platform: 'linux/x64',
    zoneIds: ['zone:default'],
    groups: [],
  },
] as const

const summary = {
  canonicalServiceId: 'agent-plan',
  displayName: 'Agent Plan',
  canProxyExport: true,
  devices: [
    {
      nodeId: 'node_000000000000000000000001',
      displayName: 'MacBook',
      isSelf: true,
      health: 'healthy',
      source: 'native' as const,
      runtimes: ['codex', 'agy'],
      providerIds: ['agent-plan', 'acp-agy-agent-plan'],
    },
    {
      nodeId: 'node_111111111111111111111111',
      displayName: 'Server1',
      isSelf: false,
      health: 'healthy',
      source: 'proxy-shared' as const,
      runtimes: ['codex'],
      providerIds: ['mesh:node_111111111111111111111111:agent-plan'],
    },
    {
      nodeId: 'node_222222222222222222222222',
      displayName: 'Server2',
      isSelf: false,
      health: 'offline',
      source: 'proxy-shared' as const,
      runtimes: ['codex'],
      providerIds: ['mesh:node_222222222222222222222222:agent-plan'],
    },
  ],
  config: {
    enabled: true,
    mode: 'selected-nodes' as const,
    allowedNodeIds: ['node_111111111111111111111111'],
    backing: 'model-proxy' as const,
  },
}

describe('ModelServices device filter and Devices tab UI', () => {
  it('renders device filter trigger, active chip, and bounded service device badges', () => {
    const triggerHtml = renderToStaticMarkup(
      <ModelServiceDeviceFilterMenu
        devices={devices}
        selectedDeviceId="local"
        onSelectDevice={vi.fn()}
        zh
      />,
    )
    expect(triggerHtml).toContain('data-model-services-device-filter="true"')
    expect(triggerHtml).toContain('aria-pressed="true"')

    const chipHtml = renderToStaticMarkup(
      <ActiveDeviceFilterChip
        devices={devices}
        selectedDeviceId="local"
        onClear={vi.fn()}
        zh
      />,
    )
    expect(chipHtml).toContain('设备：本机 (MacBook)')

    const badgesHtml = renderToStaticMarkup(
      <ServiceDeviceBadges summary={summary} hasMeshDevices zh />,
    )
    expect(badgesHtml).toContain('本机')
    expect(badgesHtml).toContain('Server1')
    expect(badgesHtml).toContain('+1')
  })

  it('renders active devices and selected-nodes cross-device checklist in ModelServiceDevicesTab', () => {
    const html = renderToStaticMarkup(
      <ModelServiceDevicesTab
        serviceId="agent-plan"
        summary={summary}
        allDevices={devices}
        canManage
        zh
        onSave={vi.fn(async () => ({ ok: true as const, config: summary.config }))}
      />,
    )
    expect(html).toContain('data-service-active-devices="true"')
    expect(html).toContain('data-service-device-config="true"')
    expect(html).toContain('data-service-device-checklist="true"')
    expect(html).toContain('MacBook')
    expect(html).toContain('Server1')
    expect(html).toContain('Server2')
    expect(html).toContain('代理共享')
    expect(html).toContain('原生配置')
    expect(html).toContain('本隔离区全部设备')
    expect(html).toContain('仅指定设备')
  })
})
