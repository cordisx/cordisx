import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { OwnerAdapterClient } from '../packages/cli/src/cli/owner-adapter-client.js'
import { dispatchOwnerAdapterRpcOperation } from '../packages/cli/src/cli/owner-adapter-rpc.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { createOwnerAdapterDocuments } from '../packages/cli/src/cli/owner-adapter-documents.js'
import { createOwnerAdapterNativeExecution } from '../packages/cli/src/cli/owner-adapter-native-execution.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import {
  isNativeAgentSessionRequest,
  issueNativeSessionHostToken,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import type { CordisXConfigPlugin } from '../packages/cli/src/launcher/config.js'
import { broker, certification, identity as certifiedIdentity } from './suites/permission-certified-dom.fixtures.js'
import { requestSupervisorPing, startSupervisorControlServer } from '../packages/cli/src/cli/supervisor-control.js'
import {
  effectiveConfigFingerprint,
  processStartIdentity,
  supervisorPaths,
  writeSupervisorState,
} from '../packages/cli/src/cli/supervisor-state.js'
import { startPluginManagementRpcServer } from '../packages/cli/src/launcher/management-rpc.js'
import type { PluginManagementService } from '../packages/cli/src/management/service.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  type CordisXPluginActivationRecordV1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'

it('connects two native sessions to one authenticated service and reports owner loss', async () => {
  const homeDir = await mkdtemp('/tmp/cx-adapter-client-')
  const appId = 'codex'
  const profileId = 'default'
  const generation = 'owner-1'
  const startedAt = (await processStartIdentity(process.pid))!
  const token = 'a'.repeat(64)
  const paths = supervisorPaths(homeDir, appId, profileId)
  const active: CordisXPluginActivationRecordV1 = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1,
    recordKind: 'active',
    profileId,
    runtimeGeneration: generation,
    revision: 0,
    lastGoodRevision: 0,
    plugins: [],
  }
  const snapshot = { active, registryEpoch: 0 }
  const artifactStarted = vi.fn()
  const artifactCancelled = vi.fn()
  const documentWrites = vi.fn()
  const executionControl = vi.fn(async (value: Record<string, unknown>) =>
    value.type === 'execution-prepare' ? { fields: {}, captureId: 'synthetic-capture' } : undefined
  )
  const executionOwner = { executionControl }
  let certifiedRevision = 1
  let certifiedProjections = [certification()]
  const identity = { source: 'https://example.test/plugin', pluginId: 'fixture' }
  const documents = createOwnerAdapterDocuments({
    homeDir,
    profileId,
    generation,
    configured: [{
      id: identity.pluginId,
      source: identity.source,
      entry: '/fixture.js',
      enabled: true,
    }] as CordisXConfigPlugin[],
    snapshot: () => snapshot,
  })
  const sessions = new OwnerAdapterSessions({
    scope: { homeDigest: 'b'.repeat(64), ownerAppId: appId, profileId, generation },
    adapter: { appId, adapterId: 'codex-desktop' },
    ownerCurrent: () => true,
    snapshot: () => snapshot,
    attach: async peer => {
      expect(await peer.request('synchronize', snapshot)).toEqual(snapshot)
    },
    document: async (value, context) => {
      if (isNativeAgentSessionRequest(value)) return await documents(value, context)
      if ((value as { operation?: unknown }).operation === 'replace') {
        documentWrites()
        throw new Error('receipt lost after commit')
      }
      return { status: 'loaded', snapshot: { revision: documentWrites.mock.calls.length } }
    },
    modelServicesRead: async () => ({ status: 'ok', revision: 'owner-revision', services: [] }),
    nativeExecution: createOwnerAdapterNativeExecution({ owner: () => executionOwner }),
    certifiedSnapshot: () => ({ revision: certifiedRevision, projections: certifiedProjections }),
    artifact: async (value, signal) => {
      const request = value as { requestId: string }
      if (request.requestId === 'preview-one') return { readme: 'fixture' }
      return await new Promise(resolve => {
        artifactStarted()
        signal.addEventListener('abort', () => {
          artifactCancelled()
          resolve(undefined)
        }, { once: true })
      })
    },
  })
  let control: Awaited<ReturnType<typeof startSupervisorControlServer>> | undefined
  let server: Awaited<ReturnType<typeof startPluginManagementRpcServer>> | undefined
  let first: OwnerAdapterClient | undefined
  let second: OwnerAdapterClient | undefined
  try {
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
    control = await startSupervisorControlServer({ socketPath: paths.socket, token, stop: () => {} })
    server = await startPluginManagementRpcServer({
      homeDir,
      appId,
      profileId,
      configPath: path.join(homeDir, 'config.json'),
      generation,
      processStartedAt: startedAt,
      service: {} as PluginManagementService,
      ownerAdapter: async operation => await dispatchOwnerAdapterRpcOperation(sessions, operation),
    })
    const lost = vi.fn()
    first = await OwnerAdapterClient.connect({ homeDir, appId, profileId, onLost: lost })
    second = await OwnerAdapterClient.connect({ homeDir, appId, profileId, onLost: lost })
    expect(first.snapshot).toEqual(snapshot)
    expect(second.snapshot).toEqual(snapshot)
    expect(first.rendererId).not.toBe(second.rendererId)
    // The initial native document needs the owner's projection before the
    // adapter joins the renderer fleet; no renderer-supplied trust is accepted.
    const firstCertification = await first.certifiedSnapshot()
    expect(firstCertification).toEqual({ revision: 1, projections: [certification()] })
    const renderer = broker({})
    renderer.value.replaceCertifiedPermissionSnapshot(firstCertification)
    expect(await renderer.value.requestDomAccess(certifiedIdentity, 'manager.settings.navigation-items'))
      .toMatchObject({ authorized: true, authorizationOrigin: 'certified-implicit' })
    expect(renderer.domPrompts()).toBe(0)
    const nativeRequest = (client: OwnerAdapterClient, operation: string, input: Record<string, unknown> = {}) => ({
      version: 1,
      requestId: 'fixture',
      token: issueOwnerDocumentPrincipalToken(client.documentSecret, {
        profileId,
        generation,
        moduleGeneration: 'module-1',
        identity,
      }),
      nativeToken: issueNativeSessionHostToken({ secret: client.documentSecret, profileId, generation }),
      operation,
      ...input,
    })
    expect(await first.documentBinding(nativeRequest(first, 'native-session-list'))).toEqual([])
    await expect(first.documentBinding(nativeRequest(first, 'native-session-save-binding', {
      sessionId: 'agent',
      threadId: 'thread',
      completedTurns: 0,
    }))).rejects.toThrow()
    const handle = async (command: { payload: unknown }) => ({ ok: true as const, value: command.payload })
    expect(first.nativeExecutionAvailable()).toBe(false)
    expect(await first.modelServicesRead()).toEqual({ status: 'rejected', code: 'unavailable' })
    expect(await first.admit(handle)).toBe(true)
    expect(first.nativeExecutionAvailable()).toBe(true)
    expect(await second.admit(handle)).toBe(true)
    await expect(
      first.nativeExecution({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'synthetic' } }),
    )
      .resolves.toEqual({ fields: {}, captureId: 'synthetic-capture' })
    await expect(second.nativeExecution({ type: 'execution-complete', captureId: 'synthetic-capture', accepted: true }))
      .rejects.toThrow()
    await first.nativeExecution({ type: 'execution-complete', captureId: 'synthetic-capture', accepted: true })
    expect(executionControl).toHaveBeenCalledTimes(2)
    executionControl.mockResolvedValueOnce({ executionError: 'EXECUTION_STATE_UNCONFIRMED' } as never)
    await expect(
      first.nativeExecution({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'synthetic' } }),
    ).resolves.toEqual({ executionError: 'EXECUTION_STATE_UNCONFIRMED' })
    certifiedRevision = 2
    certifiedProjections = []
    expect(await first.certifiedSnapshot()).toEqual({ revision: 2, projections: [] })
    expect(await second.certifiedSnapshot()).toEqual({ revision: 2, projections: [] })
    renderer.value.replaceCertifiedPermissionSnapshot(await first.certifiedSnapshot())
    expect(renderer.value.domAccess(certifiedIdentity, 'manager.settings.navigation-items').authorized).toBe(false)
    renderer.unregister()
    await first.documentBinding(nativeRequest(first, 'native-session-save-binding', {
      sessionId: 'agent',
      threadId: 'thread',
      completedTurns: 0,
    }))
    expect(await second.documentBinding(nativeRequest(second, 'native-session-list')))
      .toMatchObject([{ sessionId: 'agent', threadId: 'thread' }])
    expect(await first.modelServicesRead()).toEqual({ status: 'ok', revision: 'owner-revision', services: [] })
    await expect(first.documentBinding({ operation: 'replace' })).resolves.toEqual({
      status: 'unavailable',
      code: 'host-unavailable',
      diagnostic: 'owner document write result is unknown; reload before retrying',
      recoverable: false,
    })
    expect(documentWrites).toHaveBeenCalledOnce()
    await expect(first.documentBinding({ operation: 'load' })).resolves.toEqual({
      status: 'loaded',
      snapshot: { revision: 1 },
    })
    const artifact = (requestId: string) => ({
      kind: 'preview',
      requestId,
      request: {
        schemaVersion: 8,
        pluginId: 'demo',
        version: '1.0.0',
        canonicalSource: 'https://example.com/plugins',
        artifact: {
          packageName: 'demo',
          downloadUrl: 'https://example.com/demo.tgz',
          integrity: `sha256:${'a'.repeat(64)}`,
        },
      },
    })
    expect(await first.artifact(artifact('preview-one'), new AbortController().signal)).toEqual({ readme: 'fixture' })
    const cancellation = new AbortController()
    const pendingArtifact = first.artifact(artifact('preview-two'), cancellation.signal)
    await vi.waitFor(() => expect(artifactStarted).toHaveBeenCalledOnce())
    cancellation.abort()
    await expect(pendingArtifact).rejects.toThrow()
    await vi.waitFor(() => expect(artifactCancelled).toHaveBeenCalledOnce())
    const reservation = await sessions.reserveForLifecycle()
    expect(reservation.peers).toHaveLength(2)
    await expect(first.certifiedSnapshot()).rejects.toThrow('adapter-owner-unavailable')
    await expect(
      first.nativeExecution({ type: 'execution-prepare', method: 'turn/start', params: { threadId: 'synthetic' } }),
    ).resolves.toEqual({ fields: {}, captureId: 'synthetic-capture' })
    await first.nativeExecution({ type: 'execution-complete', captureId: 'synthetic-capture', accepted: true })
    expect(reservation.release()).toBe(true)

    await first.close()
    expect(first.nativeExecutionAvailable()).toBe(false)
    await expect(first.certifiedSnapshot()).rejects.toThrow('adapter-owner-unavailable')
    expect(await requestSupervisorPing(paths.socket, token)).toBe(true)
    const remaining = sessions.reserve()
    expect(remaining.peers).toHaveLength(1)
    expect(remaining.release()).toBe(true)
    await server.close()
    server = undefined
    await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), { timeout: 5_000 })
  } finally {
    await first?.close()
    await second?.close()
    sessions.close()
    await server?.close()
    await control?.close()
    await rm(homeDir, { recursive: true, force: true })
  }
}, 30_000)
