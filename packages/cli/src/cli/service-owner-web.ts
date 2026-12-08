import { startServiceManager } from './manager-supervisor.js'
import { createManagerRendererModelServicesChannel } from './manager-renderer-model-services.js'
import { createManagerRendererNativeCatalogChannel } from './manager-renderer-native-catalog.js'
import type { createSupervisorRuntime } from './supervisor-runtime.js'

export async function markOwnerWebReady(
  supervisor: Awaited<ReturnType<typeof createSupervisorRuntime>>,
  url: string,
  signal: AbortSignal,
  status: ReturnType<typeof ownerWebStatus>,
  manager: Awaited<ReturnType<typeof startServiceManager>> | undefined,
) {
  await supervisor.markServiceReady(url, signal, {
    status,
    ...(status === 'ready' ? { origin: manager!.origin } : {}),
  })
}

export function createOwnerModelChannels(input: {
  readonly profileId: string
  readonly generation: string
  readonly appId: string
  readonly configPath: string
  readonly codexHome: string
  readonly current: (rendererId: string, requireOpen: boolean) => boolean
  readonly call: Parameters<typeof createManagerRendererModelServicesChannel>[0]['call']
}) {
  const { profileId, generation, configPath, codexHome } = input
  return {
    rendererModelServices: createManagerRendererModelServicesChannel({
      profileId,
      generation,
      isCurrent: context => input.current(context.rendererId, false),
      call: input.call,
    }),
    rendererNativeCatalog: input.appId === 'codex'
      ? createManagerRendererNativeCatalogChannel({
        configPath,
        codexHome,
        profileId,
        generation,
        isCurrent: context => input.current(context.rendererId, true),
      })
      : undefined,
  }
}

export async function startOwnerWebManager(
  input: Parameters<typeof startServiceManager>[0] & { readonly enabled: boolean },
) {
  return input.enabled && process.platform !== 'win32' ? await startServiceManager(input) : undefined
}

export function ownerWebStatus(enabled: boolean, unavailable: boolean, manager: unknown) {
  return !enabled
    ? 'disabled' as const
    : unavailable || manager === undefined
    ? 'unavailable' as const
    : 'ready' as const
}

export async function runOwnerCloseSteps(
  steps: readonly (() => unknown)[],
  initialFailure: unknown,
): Promise<unknown> {
  let failure = initialFailure
  for (const close of steps) {
    try {
      await close()
    } catch (error) {
      failure ??= error ?? new Error('service cleanup failed')
    }
  }
  return failure
}
