import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { RemoteTerminalProviderClient } from './remote-terminal-provider-client.js'
import { nativeManagedModelList } from './native-managed-model-list.js'
import type { NativeSubmissionControlServer } from './native-submission-control-server.js'

export function nativeReadThreadProvider(control: Pick<NativeSubmissionControlServer, 'nativeRequest'>) {
  return async (threadId: string) => {
    const result = await control.nativeRequest('thread/read', { threadId, includeTurns: false }) as {
      thread?: { id?: string; modelProvider?: string }
    }
    return result.thread?.id === threadId ? result.thread?.modelProvider : undefined
  }
}

/** Local service owners precede the explicit remote service owner; native tables are projections, not ownership. */
export function nativeRemoteProviderSource(options: {
  readonly localSource: (id: string) => 'managed' | 'config' | undefined
  readonly localCatalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  readonly validateLocal: (selection: { providerId: string; model: string }) => Promise<boolean>
  readonly remote?: RemoteTerminalProviderClient
}) {
  const source = (id: string) => {
    const local = options.localSource(id)
    if (local === 'managed') return local
    // The existing Host attests managed service IDs. A shared native table can
    // outlive its owner and must not shadow that Host's catalog or credentials.
    if (options.remote?.owns(id)) return 'remote'
    return local
  }
  return {
    source,
    /** An explicit launch selection must not race the initial owner catalog. */
    refreshForSelection: async () => {
      if (options.remote) await options.remote.refresh()
    },
    catalog: async (): Promise<readonly NativeModelProviderCatalogEntry[]> => {
      const [local, remote] = await Promise.all([options.localCatalog(), options.remote?.catalog() ?? []])
      return Object.freeze([
        ...local.filter(provider => source(provider.providerId) !== 'remote'),
        ...remote.filter(provider => source(provider.providerId) === 'remote'),
      ])
    },
    validate: async (selection: { providerId: string; model: string }) =>
      source(selection.providerId) === 'remote'
        ? await options.remote!.validateSelection(selection)
        : await options.validateLocal(selection),
  }
}

/** Recover only from the current owner; a historical remote ID is not an authorization. */
export function nativeRoutedModelList(options: {
  readonly source: (id: string) => 'managed' | 'config' | 'remote' | undefined
  readonly catalog: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  readonly remote?: RemoteTerminalProviderClient
}) {
  const local = nativeManagedModelList({
    catalog: options.catalog,
    owns: id => id !== 'openai' && options.source(id) === 'managed',
  })
  return async (request: Parameters<ReturnType<typeof nativeManagedModelList>>[0]) => {
    const id = request.providerId
    if (id === 'openai') return undefined
    if (options.source(id) === 'managed') return await local(request)
    if (!options.remote) return undefined
    const result = await options.remote.recoverModelList(request)
    return options.source(id) === 'remote' ? result : undefined
  }
}

export type NativeUnmarkedProviderGuard = (input: {
  threadId?: string
  providerId?: string
}) => Promise<boolean | 'provider-unavailable'>

/** Unknown non-native requests cannot borrow a persisted remote table before catalog installation. */
export function nativeRemoteUnmarkedGuard(options: {
  readonly localSource: (id: string) => 'managed' | 'config' | undefined
  readonly readThreadProvider: (threadId: string) => Promise<string | undefined>
}): NativeUnmarkedProviderGuard {
  return async input => {
    const local = (id: string) => id === 'openai' || options.localSource(id) !== undefined
    if (input.providerId !== undefined && !local(input.providerId)) return false
    if (input.threadId === undefined) return input.providerId === undefined || local(input.providerId)
    const id = await options.readThreadProvider(input.threadId)
    return id === undefined ? 'provider-unavailable' : local(id)
  }
}
