import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import {
  ownerDocumentBridgeError,
  parseOwnerDocumentBindingRequest,
  verifyOwnerDocumentPrincipalToken,
} from '../launcher/owner-document-rpc.js'
import { OwnerDocumentStore } from '../launcher/owner-document-store.js'
import { NativeAgentApprovalAuthority } from '../launcher/native-agent-approval-authority.js'
import { loadStagedPluginPackage } from '../launcher/plugin-package.js'
import { readAgentCreatePolicies } from '../launcher/agent-create-policy-store.js'
import { ownerDeclaredAgentRuntimePolicy } from './owner-agent-runtime-policy.js'
import { normalizePluginManifest } from '../renderer/platform/platform-manifest.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import type { OwnerAdapterDocumentContext } from './owner-adapter-sessions.js'
import {
  isNativeAgentSessionRequest,
  isNativeSessionBootstrapRead,
  NativeAgentSessionBridge,
} from '../launcher/native-agent-session-rpc.js'

/** The service owns durable documents; native sessions supply only an owner-issued principal. */
export function createOwnerAdapterDocuments(input: {
  readonly homeDir: string
  readonly configPath?: string
  readonly profileId: string
  readonly generation: string
  readonly configured: readonly CordisXConfigPlugin[]
  readonly snapshot: () => Readonly<{ active: CordisXPluginActivationRecordV1; registryEpoch: number }>
  readonly store?: OwnerDocumentStore
}) {
  const store = input.store ?? new OwnerDocumentStore(input.homeDir)
  const configured = new Map(
    input.configured.filter(plugin => plugin.enabled).map(plugin => [
      plugin.id,
      { source: plugin.source ?? pathToFileURL(plugin.entry).href, manifest: plugin.manifest },
    ]),
  )
  let nativeQueue: Promise<unknown> = Promise.resolve()
  const approvals = new NativeAgentApprovalAuthority()
  return async (value: unknown, context: OwnerAdapterDocumentContext): Promise<unknown> => {
    const native = isNativeAgentSessionRequest(value)
    const request = native ? value as Record<string, unknown> : parseOwnerDocumentBindingRequest(value)
    const write = native ? !isNativeSessionBootstrapRead(request) : request.operation === 'replace'
    const unavailable = () => {
      if (native) throw new Error('native Session owner unavailable')
      return ownerDocumentBridgeError()
    }
    const principal = verifyOwnerDocumentPrincipalToken(
      context.secret,
      typeof request.token === 'string' ? request.token : '',
    )
    if (
      !context.current(write) || !principal || principal.profileId !== input.profileId
      || principal.generation !== input.generation
    ) return unavailable()
    let snapshot: ReturnType<typeof input.snapshot>
    try {
      snapshot = structuredClone(input.snapshot())
    } catch {
      return unavailable()
    }
    const current = () => {
      try {
        return context.current(write) && attachmentEqual(input.snapshot(), snapshot)
      } catch {
        return false
      }
    }
    const identity = principal.identity
    let installedDigest: string | undefined
    let policyManifest = configured.get(identity.pluginId)?.manifest
    if (configured.get(identity.pluginId)?.source !== identity.source) {
      const plugin = snapshot.active.plugins.find(item => item.id === identity.pluginId && item.enabled)
      if (!plugin || plugin.moduleGeneration !== principal.moduleGeneration) return unavailable()
      const staged = await loadStagedPluginPackage(input.homeDir, plugin.digest).catch(() => undefined)
      if (
        !staged || staged.identitySource !== identity.source || staged.manifest.id !== plugin.id
        || staged.manifest.version !== plugin.version
        || !attachmentEqual(staged.manifest.dependencies, plugin.dependencies)
      ) return unavailable()
      installedDigest = plugin.digest
      policyManifest = staged.manifest.runtimeManifest
    }
    if (!current()) return unavailable()
    if (native) {
      const approvalCurrent = () => {
        try {
          if (!context.current(false) || context.signal?.aborted) return false
          if (installedDigest === undefined) return configured.get(identity.pluginId)?.source === identity.source
          const plugin = input.snapshot().active.plugins.find(item => item.id === identity.pluginId && item.enabled)
          return plugin?.moduleGeneration === principal.moduleGeneration && plugin.digest === installedDigest
        } catch {
          return false
        }
      }
      const work = nativeQueue.then(async () => {
        if (!current()) throw new Error('native Session owner unavailable')
        const bridge = new NativeAgentSessionBridge({
          secret: context.secret,
          profileId: input.profileId,
          generation: input.generation,
          store,
          authorizeNewSession: async () => {
            const policies = await readAgentCreatePolicies(
              input.configPath ?? path.join(input.homeDir, 'config.json'),
              input.profileId,
            )
            const denied = policies.filter(policy =>
              policy.key.identity.pluginId === identity.pluginId && policy.key.identity.source === identity.source
              && policy.policy === 'deny-persistent'
            )
            if (denied.length && policyManifest === undefined) return false
            if (denied.length) normalizePluginManifest(policyManifest, identity.pluginId)
            return current()
              && !denied.some(policy =>
                ownerDeclaredAgentRuntimePolicy({
                  manifest: policyManifest,
                  pluginId: identity.pluginId,
                  record: policy,
                })
              )
          },
          approvals: {
            authority: approvals,
            current: approvalCurrent,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          },
          principalAllowed: candidate => current() && attachmentEqual(candidate, principal),
        })
        return await bridge.handle(request)
      })
      nativeQueue = work.catch(() => undefined)
      return await work
    }
    const document = parseOwnerDocumentBindingRequest(request)
    const scope = { profileId: input.profileId, identity }
    if (document.operation === 'load') {
      const result = await store.load(scope, document.documentId)
      return current() ? result : ownerDocumentBridgeError()
    }
    return await store.replace({
      scope,
      documentId: document.documentId,
      expectedRevision: document.expectedRevision!,
      schemaVersion: document.schemaVersion!,
      value: document.value,
      commitAllowed: current,
    })
  }
}
