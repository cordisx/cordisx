import path from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { ChatExecutionPreferences } from '../../packages/cli/src/launcher/chat-execution-preferences.js'
import { nativeExecutionControl } from '../../packages/cli/src/launcher/native-execution-control.js'
import { createOwnerAdapterNativeExecution } from '../../packages/cli/src/cli/owner-adapter-native-execution.js'
import { OwnerAdapterSessions } from '../../packages/cli/src/cli/owner-adapter-sessions.js'
import { dispatchOwnerAdapterRpcOperation } from '../../packages/cli/src/cli/owner-adapter-rpc.js'
import { startSupervisorControlServer } from '../../packages/cli/src/cli/supervisor-control.js'
import {
  effectiveConfigFingerprint,
  processStartIdentity,
  supervisorPaths,
  writeSupervisorState,
} from '../../packages/cli/src/cli/supervisor-state.js'
import { startPluginManagementRpcServer } from '../../packages/cli/src/launcher/management-rpc.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../../packages/cli/src/plugin-lifecycle-contracts.js'
import type { PluginManagementService } from '../../packages/cli/src/management/service.js'

const [homeDir, generation, fixtureMode] = process.argv.slice(2)
if (!homeDir || !generation || !process.send) throw new Error('missing synthetic owner input')
const appId = 'codex', profileId = 'default', token = 'a'.repeat(64)
const configPath = path.join(homeDir, 'config.json')
const file = path.join(homeDir, 'apps', 'codex', 'profiles', profileId, 'chat-execution.json')
const preferences = await ChatExecutionPreferences.open({ file, configPath, appId, profileId })
const snapshot = {
  active: {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1 as const,
    recordKind: 'active' as const,
    profileId,
    runtimeGeneration: generation,
    revision: 0,
    lastGoodRevision: 0,
    plugins: [],
  },
  registryEpoch: 0,
}
const executionOwner = {
  executionControl: (value: Record<string, unknown>) => nativeExecutionControl(value, preferences),
}
const sessions = new OwnerAdapterSessions({
  scope: { homeDigest: 'b'.repeat(64), ownerAppId: appId, profileId, generation },
  adapter: { appId, adapterId: 'codex-desktop' },
  ownerCurrent: () => true,
  snapshot: () => snapshot,
  attach: async peer => {
    if (fixtureMode !== 'without-desktop-cdp') await peer.request('synchronize', snapshot)
  },
  nativeExecution: createOwnerAdapterNativeExecution({ owner: () => executionOwner }),
})
const paths = supervisorPaths(homeDir, appId, profileId), startedAt = (await processStartIdentity(process.pid))!
await writeSupervisorState(paths, {
  schemaVersion: 1,
  mode: 'service',
  appId,
  profileId,
  phase: 'ready',
  pid: process.pid,
  processStartedAt: startedAt,
  instanceToken: token,
  createdAt: new Date().toISOString(),
  version: 'fixture',
  effectiveConfig: effectiveConfigFingerprint({ appId, profileId }),
})
const control = await startSupervisorControlServer({ socketPath: paths.socket, token, stop: () => {} })
const rpc = await startPluginManagementRpcServer({
  homeDir,
  appId,
  profileId,
  configPath,
  generation,
  processStartedAt: startedAt,
  service: {} as PluginManagementService,
  ownerAdapter: async operation => await dispatchOwnerAdapterRpcOperation(sessions, operation),
  ...(fixtureMode === 'without-desktop-cdp'
    ? {
      terminalProvider: async (request: { kind: string }) => {
        if (request.kind !== 'list') throw new Error('unsupported synthetic terminal request')
        return { kind: 'list' as const, providers: [] }
      },
    }
    : {}),
})
process.send({ ready: true })
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  sessions.close()
  await rpc.close()
  await control.close()
  await preferences.close()
}
process.on('message', async (value: any) => {
  try {
    let result: unknown
    if (value.operation === 'set') {
      result = await preferences.set('local', value.threadId, value.settings, value.revision)
    }
    if (value.operation === 'read') {
      await preferences.refresh()
      result = preferences.read('local', value.threadId)
    }
    if (value.operation === 'seed-legacy' && fixtureMode === 'without-desktop-cdp') {
      const document = JSON.parse(await readFile(file, 'utf8'))
      document.records[JSON.stringify(['local', value.threadId])] = {
        hostId: 'local',
        threadId: value.threadId,
        revision: 1,
        defaultsRevision: 0,
        capturedDefaults: {},
        application: 'applied',
        appliedRevision: 1,
        override: { execution: 'full-access', approval: 'never' },
        effective: { sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' },
      }
      await writeFile(file, JSON.stringify(document))
      await preferences.refresh()
      result = true
    }
    if (value.operation === 'stop') {
      await stop()
      process.send?.({ id: value.id, result: true }, () => process.disconnect?.())
      return
    }
    process.send?.({ id: value.id, result })
  } catch (error) {
    process.send?.({ id: value.id, error: error instanceof Error ? error.message : 'unknown' })
  }
})
process.on('disconnect', () => void stop().finally(() => process.exit(0)))
