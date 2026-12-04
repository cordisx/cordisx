import { parsePermissionBindingRequest, persistPermissionPoliciesIfUnchanged } from '../launcher/permission-rpc.js'
import { attachmentEqual, attachmentRecord } from '../launcher/renderer-lifecycle-peer.js'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV4,
  normalizePersistedPermissionPolicyRecord,
} from '../permission-persistence.js'
import { ownerRuntimeDeclaration } from './owner-adapter-runtime-declaration.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../standalone-permission-contract.js'
import type { ManagerOriginFence } from './manager-origin-fence.js'
import type { OwnerAdapterManagementContext } from './owner-adapter-sessions.js'
import type { OwnerRendererLifecycle } from './owner-renderer-lifecycle.js'
import type { PermissionDecisionJournal } from './permission-decision-journal.js'
import type { OwnerAdapterPermissionProof } from './owner-adapter-permission-proof.js'
import { ownerAdapterInstalledPermissionTarget } from './owner-adapter-permission-target.js'
import { ownerAdapterConfiguredPermissionTarget } from './owner-adapter-configured-permission.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceOwnerPermissionConsumers } from './service-owner-permission-consumers.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import type { CordisXConfig } from '../launcher/config.js'
import { runtimeGrantPolicyRevision } from './service-renderer-runtime-grants.js'
import { ownerAgentSessionAuthorization } from './owner-agent-session-authorization.js'
import { isAgentRuntimePermission } from '../renderer/platform/platform-permission-types.js'
import { ownerAgentTaskOnce } from './owner-agent-task-once.js'
import { ownerAgentCreateOnce } from './owner-agent-create-once.js'
import { captureServiceCertifiedRuntime } from './service-certified-runtime.js'
import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'

/** Owner-only native permission writes use the same profile and renderer barrier as Web. */
export function createOwnerAdapterPermissionPolicy(input: {
  readonly homeDir: string
  readonly configPath: string
  readonly profileId: string
  readonly generation: string
  readonly lifecycle: OwnerRendererLifecycle
  readonly loadPolicies: () => Promise<readonly CordisXPersistedPermissionPolicyRecord[]>
  readonly journal: PermissionDecisionJournal
  readonly proof: OwnerAdapterPermissionProof
  readonly loadPackage?: typeof loadStagedPluginPackage
  readonly certifiedPermissionForArtifact?: CoordinatorOptions['certifiedPermissionForArtifact']
  readonly configured?: () => { readonly config: CordisXConfig; readonly signal: AbortSignal } | undefined
  readonly runtime: () => {
    readonly bootstrap: ServiceRendererBootstrap
    readonly consumers: ServiceOwnerPermissionConsumers
    readonly fence: (rendererId: string) => Promise<ManagerOriginFence>
  } | undefined
}) {
  return async (raw: unknown, context: OwnerAdapterManagementContext): Promise<unknown> => {
    const operation = attachmentRecord(raw)
    if (operation.kind === 'permission-key-register') {
      if (
        Object.keys(operation).length !== 3 || !Object.hasOwn(operation, 'keyId') || !Object.hasOwn(operation, 'key')
      ) {
        throw new Error('adapter-permission-unavailable')
      }
      input.proof.register(context, operation.keyId, operation.key)
      return true
    }
    const once = operation.kind === 'permission-once'
    if (
      !context.live() || !Object.hasOwn(operation, 'requestId') || !Object.hasOwn(operation, 'proof')
      || (once
        ? Object.keys(operation).length !== 5 || !Object.hasOwn(operation, 'record')
          || operation.decision !== 'allow-once' && operation.decision !== 'deny-once'
        : operation.kind !== 'permission-policy-write' || Object.keys(operation).length !== 4
          || !Array.isArray(operation.records) || operation.records.length !== 1)
    ) {
      throw new Error('adapter-permission-unavailable')
    }
    const rawRecords = once ? [operation.record] : operation.records as unknown[]
    const first = normalizePersistedPermissionPolicyRecord(rawRecords[0])
    if (once && first.policy !== 'ask') throw new Error('adapter-permission-unavailable')
    let target = await ownerAdapterInstalledPermissionTarget({
      homeDir: input.homeDir,
      profileId: input.profileId,
      generation: input.generation,
      pluginId: first.key.identity.pluginId,
      context,
      lifecycle: input.lifecycle,
      ...(input.loadPackage === undefined ? {} : { loadPackage: input.loadPackage }),
    }).catch(() => undefined)
    if (!target) {
      const configured = input.configured?.()
      if (!configured) throw new Error('adapter-permission-unavailable')
      const wrapped = attachmentRecord(operation.proof)
      const signed = attachmentRecord(wrapped.proof)
      const payload = attachmentRecord(signed.payload)
      if (typeof payload.moduleGeneration !== 'string') throw new Error('adapter-permission-unavailable')
      target = await ownerAdapterConfiguredPermissionTarget({
        homeDir: input.homeDir,
        profileId: input.profileId,
        generation: input.generation,
        pluginId: first.key.identity.pluginId,
        moduleGeneration: payload.moduleGeneration,
        context,
        lifecycle: input.lifecycle,
        ...configured,
      })
    }
    const targetCurrent = async () =>
      target!.isCurrent() && (target!.verifyCurrent === undefined || await target!.verifyCurrent())
    if (!await targetCurrent()) throw new Error('adapter-permission-unavailable')
    const request = parsePermissionBindingRequest({
      token: STANDALONE_PERMISSION_BINDING_MARKER,
      requestId: operation.requestId,
      records: rawRecords,
    }, {
      token: STANDALONE_PERMISSION_BINDING_MARKER,
      profileId: input.profileId,
      identities: [target.identity],
    })
    const genericOnce = once && isPermissionPolicyRecordV2(first)
    const hostDomOnce = once && isPermissionPolicyRecordV4(first)
    const agentOnce = hostDomOnce && isAgentRuntimePermission(first.key.capability)
    const payload = agentOnce
      ? attachmentRecord(attachmentRecord(attachmentRecord(operation.proof).proof).payload)
      : undefined
    const taskScope = payload?.kind === 'agent-runtime-v4' ? payload.taskScope : undefined
    const createScope = payload?.kind === 'agent-runtime-v4' ? payload.createScope : undefined
    const persistentCreateFingerprint = payload?.kind === 'agent-runtime-v4'
      ? payload.persistentCreateFingerprint
      : undefined
    const certifiedPolicy = payload?.kind === 'agent-runtime-v4' && payload.authorizationOrigin === 'certified-policy'
    const taskOnce = agentOnce && taskScope !== undefined
    const createOnce = agentOnce && createScope !== undefined
    if (taskOnce && createOnce) throw new Error('adapter-permission-unavailable')
    let exactRuntime = false
    let taskManifest: unknown
    let updates: readonly CordisXPersistedPermissionPolicyRecord[]
    if (genericOnce) {
      const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, target.digest)
      if (
        !await targetCurrent() || staged.identitySource !== target.identity.source
      ) throw new Error('adapter-permission-unavailable')
      exactRuntime = ownerRuntimeDeclaration({
        manifest: staged.manifest.runtimeManifest,
        pluginId: target.identity.id,
        record: first,
      }).exact
      updates = request.records
    } else if (taskOnce || createOnce) {
      const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, target.digest)
      if (!await targetCurrent() || staged.identitySource !== target.identity.source) {
        throw new Error('adapter-permission-unavailable')
      }
      taskManifest = staged.manifest.runtimeManifest
      updates = request.records
    } else {
      updates = target.resolve(request.records)
      if (!attachmentEqual(target.project(updates).policies, request.records)) {
        throw new Error('adapter-permission-unavailable')
      }
    }
    let certifiedCurrent: (() => Promise<boolean>) | undefined
    if (certifiedPolicy) {
      const staged = await (input.loadPackage ?? loadStagedPluginPackage)(input.homeDir, target.digest)
      if (!await targetCurrent() || staged.identitySource !== target.identity.source) {
        throw new Error('adapter-permission-unavailable')
      }
      certifiedCurrent = await captureServiceCertifiedRuntime(staged, input.certifiedPermissionForArtifact)
      if (!certifiedCurrent) throw new Error('adapter-permission-unavailable')
    }
    const agentSessionCurrent = async () =>
      createOnce && isPermissionPolicyRecordV4(first)
        ? await ownerAgentCreateOnce({
          homeDir: input.homeDir,
          profileId: input.profileId,
          identity: target!.ownerIdentity,
          manifest: taskManifest,
          record: first,
          createScope,
          persistentCreateFingerprint,
          policies: await input.loadPolicies(),
          current: () => context.live() && target!.isCurrent(),
        })
        : taskOnce && isPermissionPolicyRecordV4(first)
        ? await ownerAgentTaskOnce({
          homeDir: input.homeDir,
          profileId: input.profileId,
          identity: target!.ownerIdentity,
          manifest: taskManifest,
          record: first,
          taskScope,
          current: () => context.live() && target!.isCurrent(),
        })
        : await ownerAgentSessionAuthorization({
          homeDir: input.homeDir,
          profileId: input.profileId,
          identity: target!.ownerIdentity,
          records: updates,
          ...(target!.requiresOwnedAgentSession === undefined
            ? {}
            : { requiresOwned: target!.requiresOwnedAgentSession }),
          current: () => context.live() && target!.isCurrent(),
        })
    if (!await agentSessionCurrent()) throw new Error('adapter-permission-unavailable')
    const expected = await input.loadPolicies()
    const runtime = input.runtime()
    if (!runtime || !context.live() || !await targetCurrent()) throw new Error('adapter-permission-unavailable')
    const common = {
      context,
      requestId: request.requestId,
      expected,
      moduleGeneration: target.moduleGeneration,
      artifact: target.artifact,
      proof: operation.proof,
    }
    const authorized = genericOnce
      ? input.proof.authorizeRuntimeOnce({
        ...common,
        record: updates[0]!,
        decision: operation.decision as 'allow-once' | 'deny-once',
      })
      : hostDomOnce
      ? input.proof.authorizeHostDomOnce({
        ...common,
        record: updates[0]!,
        decision: operation.decision as 'allow-once' | 'deny-once',
      })
      : once
      ? input.proof.authorizeOnce({
        ...common,
        record: updates[0]!,
        decision: operation.decision as 'allow-once' | 'deny-once',
      })
      : input.proof.authorize({ ...common, records: updates })
    if (!authorized || certifiedCurrent && !await certifiedCurrent()) throw new Error('adapter-permission-unavailable')
    const creationPolicy = persistentCreateFingerprint === undefined
      ? undefined
      : expected.find(record =>
        record.schemaVersion === 6 && record.key.securityFingerprint === persistentCreateFingerprint
        && record.key.identity.pluginId === target!.ownerIdentity.id
        && record.key.identity.source === target!.ownerIdentity.source
        && record.policy === 'allow-persistent'
      )
    if (persistentCreateFingerprint !== undefined && !creationPolicy) throw new Error('adapter-permission-unavailable')
    const beginTrace = async () =>
      certifiedPolicy ? { commit: async () => {} } : await input.journal.begin({
        client: 'codex',
        requestId: request.requestId,
        records: creationPolicy ? [creationPolicy] : updates,
        ...(once && !creationPolicy ? { onceDecision: operation.decision as 'allow-once' | 'deny-once' } : {}),
        ...(!creationPolicy && (exactRuntime || taskOnce || createOnce) ? { runtimeIndex: true } : {}),
      })
    if (!context.live() || !await targetCurrent()) throw new Error('adapter-permission-unavailable')
    if (once) {
      // A configured native graph has a renderer-local generation. Verify that
      // the requesting peer actually loaded the same owner-selected archive.
      const origin = (genericOnce || hostDomOnce) && target.kind !== 'installed'
        ? await runtime.fence(context.rendererId)
        : undefined
      let released = false
      try {
        if (origin) {
          const peers = origin.additionalPeers?.filter(peer => peer.identity.rendererId === context.rendererId) ?? []
          if (!origin.isCurrent() || peers.length !== 1) throw new Error('adapter-permission-unavailable')
          const snapshot = input.lifecycle.snapshot()
          const peer = peers[0]!
          const value = attachmentRecord(
            await peer.request('permission-provenance', { pluginId: first.key.identity.pluginId }),
          )
          if (
            !origin.isCurrent() || peer.closed || Object.keys(value).length !== 7 || value.available !== true
            || value.rendererId !== context.rendererId || value.ownerGeneration !== input.generation
            || !attachmentEqual(value.snapshot, snapshot) || !attachmentEqual(input.lifecycle.snapshot(), snapshot)
            || !attachmentEqual(value.identity, target.ownerIdentity)
            || !attachmentEqual(value.artifact, target.artifact)
            || value.moduleGeneration !== target.moduleGeneration
          ) throw new Error('adapter-permission-unavailable')
        }
        if (
          !attachmentEqual(expected, await input.loadPolicies()) || !context.current(false)
          || agentOnce && !await agentSessionCurrent() || certifiedCurrent && !await certifiedCurrent()
        ) {
          throw new Error('adapter-permission-unavailable')
        }
        const trace = await beginTrace()
        if (!context.current(false) || !await targetCurrent() || origin && !origin.isCurrent()) {
          throw new Error('adapter-permission-unavailable')
        }
        await trace.commit()
        if (
          !context.current(false) || !await targetCurrent() || !attachmentEqual(expected, await input.loadPolicies())
          || agentOnce && !await agentSessionCurrent()
          || origin && !origin.isCurrent() || certifiedCurrent && !await certifiedCurrent()
        ) throw new Error('adapter-permission-unavailable')
        if (genericOnce && operation.decision === 'allow-once' && isPermissionPolicyRecordV2(updates[0]!)) {
          runtime.bootstrap.permissionAccess.runtimeOnceGrants.issue({
            rendererId: context.rendererId,
            profileId: input.profileId,
            ownerGeneration: input.generation,
            signal: context.signal,
            admitted: true,
          }, {
            requestId: request.requestId,
            record: updates[0]!,
            moduleGeneration: target.moduleGeneration,
            policyRevision: runtimeGrantPolicyRevision(expected),
            current: () => context.live() && target!.isCurrent(),
          })
        }
        if (origin) {
          released = origin.release()
          if (!released) throw new Error('adapter-permission-unavailable')
        }
        return true
      } finally {
        if (origin && !released) {
          try {
            if (!origin.release()) origin.fence()
          } catch {
            origin.fence()
          }
        }
      }
    }
    const trace = await beginTrace()
    const origin = await runtime.fence(context.rendererId)
    let consumers: ReturnType<ServiceOwnerPermissionConsumers['reserve']> | undefined
    try {
      consumers = runtime.consumers.reserve(origin, {
        identity: target.ownerIdentity,
        moduleGeneration: target.moduleGeneration,
        kind: target.kind,
        artifact: target.artifact,
        isCurrent: target.isCurrent,
        validateAgentRuntime: record => attachmentEqual(target!.resolve([record]), [record]),
      })
      if (target.kind !== 'installed') await consumers.prepare()
      if (!await targetCurrent()) throw new Error('adapter-permission-unavailable')
      const renderer = {
        profileId: input.profileId,
        ownerGeneration: input.generation,
        rendererId: context.rendererId,
        signal: context.signal,
        admitted: true,
      }
      const barrier = await runtime.bootstrap.permissionAccess.reserve(
        origin,
        renderer,
        request.requestId,
        expected,
        updates,
        consumers,
        target,
      )
      try {
        if (!await barrier.isCurrent()) throw new Error('adapter-permission-unavailable')
        const result = await barrier.run(async () =>
          await persistPermissionPoliciesIfUnchanged({
            configPath: input.configPath,
            profileId: input.profileId,
            expected,
            assertCurrent: async () => {
              if (!await targetCurrent() || !await agentSessionCurrent() || !await barrier.isCurrent()) {
                throw new Error('adapter-permission-unavailable')
              }
            },
          }, updates)
        )
        if (!await barrier.complete(result.policies) || !context.live()) {
          throw new Error('adapter-permission-unavailable')
        }
        await trace.commit()
        return result.records
      } catch (error) {
        await Promise.resolve(barrier.fence()).catch(() => undefined)
        throw error
      }
    } catch (error) {
      consumers?.fence()
      origin.fence()
      throw error
    }
  }
}
