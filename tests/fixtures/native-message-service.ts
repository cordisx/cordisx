import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { OwnerAdapterSessions } from '../../packages/cli/src/cli/owner-adapter-sessions.js'
import { dispatchOwnerAdapterRpcOperation } from '../../packages/cli/src/cli/owner-adapter-rpc.js'
import { nativeMessageScopeCheck } from '../../packages/cli/src/cli/owner-adapter-native-message-scope.js'
import { processStartIdentity } from '../../packages/cli/src/cli/supervisor-state.js'
import type { startHeadlessService } from '../../packages/cli/src/cli/headless-service.js'
import type { PluginManagementService } from '../../packages/cli/src/management/service.js'
import type { NativeMessageScopeCheck } from '../../packages/cli/src/launcher/attached-codex-messages.js'
import { nativeModelProviderCatalog } from '../../packages/cli/src/launcher/native-model-provider-catalog.js'
import { createTerminalProviderAuthority } from '../../packages/cli/src/launcher/terminal-provider.js'
import { createNativeProviderCredentialBroker } from '../../packages/cli/src/launcher/native-provider-credential-broker.js'
import { RemoteTerminalProviderClient } from '../../packages/cli/src/launcher/remote-terminal-provider-client.js'
import type { NativeManagedGatewayConnectionSession } from '../../packages/cli/src/launcher/managed-service-native-connection.js'
import {
  pluginManagementRpcPaths,
  readPluginManagementRpcEndpoint,
  requestPluginManagementRpc,
  startPluginManagementRpcServer,
} from '../../packages/cli/src/launcher/management-rpc.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../../packages/cli/src/plugin-lifecycle-contracts.js'
import { harness as controllerHarness } from './native-submission-controller-harness.js'

/** A process-authenticated owner with a synthetic local gateway and no Channel bindings. */
export async function messageServiceFixture(port: number) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-msg-owner-'))
  const cleanup: (() => unknown)[] = [() => rm(homeDir, { force: true, recursive: true })]
  const close = async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose()
  }
  try {
    const providerId = 'remote-fixture',
      model = 'fixture-model',
      profileId = 'default',
      appId = 'codex',
      generation = 'generation-fixture'
    const identity = { pid: process.pid, processStartedAt: (await processStartIdentity(process.pid))!, generation }
    let serviceGeneration = 'original'
    const resolve = (): NativeManagedGatewayConnectionSession => ({
      value: {
        service: { pluginId: 'test-service', serviceId: 'test', generation: serviceGeneration },
        endpoint: { origin: 'http://127.0.0.1:' + port, apiPath: '/v1', auth: { scheme: 'none' } },
        models: {
          generation: 'models',
          defaultAlias: model,
          aliases: [{ alias: model, gatewayModelId: model, supportsImageInput: true }],
        },
        cleanup: { authorityId: 'test-service' },
      },
      dispose() {},
    })
    const catalog = nativeModelProviderCatalog({ nativeProviderIds: [providerId], prepareNativeConnection: resolve })
    const credentials = createNativeProviderCredentialBroker({ resolve })
    cleanup.push(() => credentials.close())
    const terminal = createTerminalProviderAuthority({
      catalog,
      resolve,
      owns: id => id === providerId,
      credentials,
    })
    cleanup.push(() => terminal.close())
    const headless = { channel: undefined } as Awaited<ReturnType<typeof startHeadlessService>>
    const sessions = new OwnerAdapterSessions({
      scope: { homeDigest: 'a'.repeat(64), ownerAppId: appId, profileId, generation },
      adapter: { appId, adapterId: 'codex-desktop' },
      ownerCurrent: () => true,
      attach: async () => {},
      nativeMessageScope: nativeMessageScopeCheck(() => headless, new AbortController().signal),
      snapshot: () => ({
        active: {
          $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
          schemaVersion: 1,
          recordKind: 'active',
          profileId,
          runtimeGeneration: generation,
          revision: 0,
          lastGoodRevision: 0,
          plugins: [],
        },
        registryEpoch: 0,
      }),
    })
    cleanup.push(() => sessions.close())
    const server = await startPluginManagementRpcServer({
      homeDir,
      appId,
      profileId,
      configPath: path.join(homeDir, 'config.json'),
      generation,
      processStartedAt: identity.processStartedAt,
      service: {} as PluginManagementService,
      terminalProvider: terminal.request,
      ownerAdapter: op => dispatchOwnerAdapterRpcOperation(sessions, op),
    })
    cleanup.push(() => server.close())
    const paths = pluginManagementRpcPaths(homeDir, appId, profileId)
    const endpoint = (await readPluginManagementRpcEndpoint(paths))!
    const clientRequest = (op: Parameters<typeof requestPluginManagementRpc>[2]) =>
      requestPluginManagementRpc(paths, endpoint, op)
    const opened = await clientRequest({
      kind: 'owner-adapter',
      action: 'open',
      pid: identity.pid,
      processStartedAt: identity.processStartedAt,
    }) as { value: { sessionId: string; grant: string } }
    const { sessionId, grant } = opened.value
    await clientRequest({ kind: 'owner-adapter', action: 'admit', sessionId, grant })
    const check: NativeMessageScopeCheck = async (payload, matches) => {
      if (matches && !matches(identity)) return false
      const result = await clientRequest({
        kind: 'owner-adapter',
        action: 'native-message-scope',
        sessionId,
        grant,
        payload,
      }) as { status: string; value?: boolean }
      return result.status === 'ok' && result.value === true && (!matches || matches(identity))
    }
    const remote = new RemoteTerminalProviderClient({
      homeDir,
      profileId,
      selectedAppId: appId,
      appIds: [appId],
      expectedOwner: identity,
    })
    cleanup.push(() => remote.close())
    await remote.refresh()
    const { controller } = controllerHarness({
      providerSource: id => id === providerId ? 'remote' : 'config',
      prepareRemoteProvider: (s, signal) => remote.prepare(s, signal),
      validateSelection: s => remote.validateSelection(s),
    })
    cleanup.push(() => controller.dispose())
    return {
      catalog,
      remote,
      controller,
      check,
      retireService: () => {
        serviceGeneration = 'changed'
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
