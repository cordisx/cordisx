import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { processStartIdentity } from '../packages/cli/src/cli/supervisor-state.js'
import {
  pluginManagementRpcPaths,
  startPluginManagementRpcServer,
} from '../packages/cli/src/launcher/management-rpc.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import { createTerminalProviderAuthority } from '../packages/cli/src/launcher/terminal-provider.js'
import { RemoteTerminalProviderClient } from '../packages/cli/src/launcher/remote-terminal-provider-client.js'
import type { NativeModelProviderCatalogEntry } from '../packages/cli/src/launcher/native-model-provider-catalog.js'
import {
  nativeRemoteProviderSource,
  nativeRoutedModelList,
} from '../packages/cli/src/launcher/native-remote-provider-source.js'
import { harness } from './fixtures/native-intermediary-harness.js'
import { nativeImageSelectionGuard } from '../packages/cli/src/launcher/native-image-capability.js'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function models(count: number): NativeModelProviderCatalogEntry {
  return {
    providerId: 'aiden',
    pluginId: 'aiden',
    defaultModelId: 'model-0',
    models: Array.from({ length: count }, (_, index) => ({
      id: `model-${index}`,
      label: `Model ${index}`,
      aliases: [],
      reasoningCapabilities: { efforts: ['low', 'high'], defaultEffort: 'high' },
    })),
  }
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-remote-model-list-'))
  let current = models(3), managed = true, count = 0
  let onList: (count: number) => Promise<void> = async () => {}
  const authority = createTerminalProviderAuthority({
    catalog: async () => {
      await onList(++count)
      return [current]
    },
    owns: id => managed && id === 'aiden',
    resolve: () => {
      throw new Error('No gateway connection expected')
    },
    credentials: {
      prepare: async () => {
        throw new Error('No credentials expected')
      },
      close: async () => {},
    },
  })
  const started = (await processStartIdentity(process.pid))!
  const server = await startPluginManagementRpcServer({
    homeDir: root,
    appId: 'codex',
    profileId: 'default',
    configPath: path.join(root, 'config.json'),
    generation: 'model-list-generation',
    processStartedAt: started,
    service: {} as PluginManagementService,
    terminalProvider: request => authority.request(request),
  })
  const client = new RemoteTerminalProviderClient({
    homeDir: root,
    profileId: 'default',
    expectedOwner: { pid: process.pid, processStartedAt: started, generation: 'model-list-generation' },
  })
  cleanups.push(async () => {
    await client.close()
    await server.close()
    authority.close()
    await rm(root, { recursive: true, force: true })
  })
  await client.refresh()
  const source = nativeRemoteProviderSource({
    remote: client,
    localSource: () => undefined,
    localCatalog: async () => [],
    validateLocal: async () => false,
  })
  const recover = nativeRoutedModelList({ source: source.source, catalog: source.catalog, remote: client })
  return {
    authority,
    client,
    recover,
    count: () => count,
    setCatalog: (value: NativeModelProviderCatalogEntry) => {
      current = value
    },
    revoke: () => {
      managed = false
    },
    onList: (value: typeof onList) => {
      onList = value
    },
    changeOwner: async () => {
      const file = pluginManagementRpcPaths(root, 'codex', 'default').state
      const state = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({ ...state, generation: 'replacement-generation' }))
    },
  }
}

describe('service-owned native model-list recovery', () => {
  it('recovers the native missing-provider response through the authenticated owner and actual intermediary', async () => {
    const f = await fixture()
    const intermediary = await harness(undefined, 'native-model-list-app-server.mjs')
    intermediary.server.bindManagedModelList(f.recover)
    try {
      intermediary.send({ id: 'old-thread', method: 'model/list', params: { modelProvider: 'aiden' } })
      expect(JSON.parse(await intermediary.read())).toMatchObject({
        id: 'old-thread',
        result: {
          data: expect.arrayContaining([
            expect.objectContaining({ id: 'model-0', defaultReasoningEffort: 'high' }),
          ]),
        },
      })
      f.revoke()
      intermediary.send({ id: 'revoked', method: 'model/list', params: { modelProvider: 'aiden' } })
      expect(JSON.parse(await intermediary.read())).toMatchObject({
        id: 'revoked',
        error: { data: { type: 'modelProviderNotConfigured', modelProvider: 'aiden' } },
      })
    } finally {
      await intermediary.close()
    }
  })

  it('carries the owner catalog and real capabilities through RPC, with stable pagination', async () => {
    const f = await fixture()
    f.setCatalog(models(105))
    const owner = await f.authority.request({ kind: 'list' })
    expect(owner).toMatchObject({
      providers: [{
        providerId: 'aiden',
        managed: true,
        defaultModelId: 'model-0',
        models: expect.arrayContaining([
          expect.objectContaining({
            id: 'model-0',
            reasoningCapabilities: { efforts: ['low', 'high'], defaultEffort: 'high' },
          }),
        ]),
      }],
    })
    const page = await f.recover({ providerId: 'aiden', limit: 100 }) as {
      data: { model: string; defaultReasoningEffort: string; isDefault: boolean }[]
      nextCursor: string
    }
    expect(page.data).toHaveLength(100)
    expect(page.data[0]).toMatchObject({ model: 'model-0', defaultReasoningEffort: 'high', isDefault: true })
    expect(await f.recover({ providerId: 'aiden', cursor: page.nextCursor })).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ model: 'model-104' })]),
      nextCursor: null,
    })
    f.setCatalog(models(104))
    expect(await f.recover({ providerId: 'aiden', cursor: page.nextCursor })).toBeUndefined()
  })

  it('refreshes exact image capability through owner RPC and invalidates stale selection and cursors', async () => {
    const f = await fixture()
    const selection = { providerId: 'aiden', model: 'model-0' }
    const catalog = (capability?: boolean): NativeModelProviderCatalogEntry => ({
      ...models(105),
      models: models(105).models.map(model => ({
        ...model,
        ...(capability === undefined ? {} : { supportsImageInput: capability }),
      })),
    })
    const allowed = nativeImageSelectionGuard({
      catalog: f.client.catalog,
      source: () => 'remote',
      refreshRemote: () => f.client.refresh(),
    })
    f.setCatalog(catalog(false))
    await f.client.refresh()
    expect(await allowed(selection)).toBe(true)
    expect((await f.client.catalog())[0]!.models[0]!.supportsImageInput).toBe(false)
    const ownerFalse = f.client.queueOwner(selection)
    const first = await f.recover({ providerId: 'aiden', limit: 100 }) as {
      data: { inputModalities: string[] }[]
      nextCursor: string
    }
    expect(first.data[0]!.inputModalities).toEqual(['text', 'image'])
    f.setCatalog(catalog(true))
    await f.client.refresh()
    expect(await allowed(selection)).toBe(true)
    expect((await f.client.catalog())[0]!.models[0]!.supportsImageInput).toBe(true)
    expect(f.client.queueOwner(selection)?.generation).not.toBe(ownerFalse?.generation)
    // Input permission no longer changes when only the image declaration does.
    expect(await f.recover({ providerId: 'aiden', cursor: first.nextCursor })).toBeDefined()
    expect(await f.recover({ providerId: 'aiden', limit: 1 })).toMatchObject({
      data: [{ inputModalities: ['text', 'image'] }],
    })
    f.setCatalog(catalog())
    await f.client.refresh()
    expect(await allowed(selection)).toBe(true)
    expect((await f.client.catalog())[0]!.models[0]).not.toHaveProperty('supportsImageInput')
    await f.changeOwner()
    expect(await allowed(selection)).toBe(true)
  })

  it('does not let an unrelated remote outage block a native model', async () => {
    const refreshRemote = vi.fn(async () => {
      throw new Error('offline')
    })
    const allowed = nativeImageSelectionGuard({
      catalog: async () => [],
      source: id => id === 'openai' ? 'config' : 'remote',
      refreshRemote,
    })
    expect(await allowed({ providerId: 'openai', model: 'native' })).toBe(true)
    expect(refreshRemote).not.toHaveBeenCalled()
    expect(await allowed({ providerId: 'remote', model: 'model' })).toBe(true)
    expect(refreshRemote).not.toHaveBeenCalled()
  })

  it('does not fabricate reasoning capabilities when an older owner omits them', async () => {
    const f = await fixture()
    f.setCatalog({ providerId: 'aiden', pluginId: 'aiden', models: [{ id: 'model-0', label: 'Model', aliases: [] }] })
    expect(await f.recover({ providerId: 'aiden' })).toBeUndefined()
  })

  it('rejects a provider revoked between the first and second owner reads', async () => {
    const f = await fixture()
    const revokeAt = f.count() + 2
    f.onList(async count => {
      if (count === revokeAt) f.revoke()
    })
    expect(await f.recover({ providerId: 'aiden' })).toBeUndefined()
    expect(f.client.owns('aiden')).toBe(true) // Historical ownership is not current authority.
    expect(await f.recover({ providerId: 'aiden' })).toBeUndefined()
  })

  it('rejects a changed owner generation during the lookup', async () => {
    const f = await fixture()
    const changeAt = f.count() + 2
    f.onList(async count => {
      if (count === changeAt) await f.changeOwner()
    })
    expect(await f.recover({ providerId: 'aiden' })).toBeUndefined()
    expect(f.client.owns('aiden')).toBe(true)
  })

  it('does not return an in-flight catalog after the owner connection is suspended', async () => {
    const f = await fixture()
    let entered!: () => void, release!: () => void
    const enteredPromise = new Promise<void>(resolve => {
      entered = resolve
    })
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const holdAt = f.count() + 2
    f.onList(async count => {
      if (count === holdAt) {
        entered()
        await gate
      }
    })
    const result = f.recover({ providerId: 'aiden' })
    await enteredPromise
    f.client.suspend()
    release()
    expect(await result).toBeUndefined()
  })
})
