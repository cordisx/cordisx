import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ChannelRuntime } from './runtime.js'
import { JsonChannelStore } from './store.js'
import type { ChannelAdapterDescriptor, ChannelPluginIdentity } from './types.js'

const caller: ChannelPluginIdentity = { source: 'test', pluginId: 'channel-feishu', generation: 'gen-1' }
const ref = { adapterId: 'feishu', accountId: 'app', tenantId: 'tenant' }
const descriptor: ChannelAdapterDescriptor = {
  ref,
  kind: 'feishu',
  implementationStatus: 'implemented',
  secretState: 'ready',
  configurationRevision: 1,
}

describe('ChannelRuntime.accountConnectionState', () => {
  it('reads live adapter state without cloning full transport store snapshot', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'channel-runtime-hot-state-'))
    const storePath = path.join(dir, 'transport.json')
    const runtime = await ChannelRuntime.open({
      storePath,
      permissions: { authorize: async () => 'allow' },
    })
    let liveState: 'ready' | 'retrying' | 'unavailable' = 'ready'
    try {
      expect(runtime.accountConnectionState(ref)).toBe('disabled')
      await runtime.activate(
        {
          descriptor,
          start: async () => ({
            connectionState: () => liveState,
            send: async () => ({ externalMessageId: 'om_sent' }),
            stop: async () => {},
          }),
        },
        caller,
      )

      const fullSnapshotSpy = vi.spyOn(JsonChannelStore.prototype, 'snapshot')
      const adapterSnapshotSpy = vi.spyOn(JsonChannelStore.prototype, 'adapterSnapshot')
      expect(runtime.accountConnectionState(ref)).toBe('ready')
      liveState = 'retrying'
      expect(runtime.accountConnectionState(ref)).toBe('retrying')
      liveState = 'unavailable'
      expect(runtime.accountConnectionState(ref)).toBe('unavailable')
      expect(runtime.accountConnectionState({ ...ref, accountId: 'unknown' })).toBe('disabled')
      expect(fullSnapshotSpy).not.toHaveBeenCalled()
      expect(adapterSnapshotSpy).toHaveBeenCalledTimes(4)
      fullSnapshotSpy.mockRestore()
      adapterSnapshotSpy.mockRestore()

      await runtime.deactivate(ref)
      expect(runtime.accountConnectionState(ref)).toBe('disabled')
    } finally {
      await runtime.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
