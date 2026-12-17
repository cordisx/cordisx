import type { HostDomModifyOperation, HostDomOperation, HostDomReadOperation } from '@cordisx/protocol/host-dom/v1'
import {
  CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1,
  CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V2,
  CORDISX_PERMISSION_CAPABILITIES_V2,
  CORDISX_PERMISSION_POLICY_SCHEMA_V4,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V8,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V9,
  type CordisXCapabilityDeclarationV4,
  type CordisXCapabilityDeclarationV5,
  type CordisXCertifiedPermissionProjectionV1,
  type CordisXPermissionAuthorizationKeyV4,
  type CordisXPermissionCapabilityV4,
  type CordisXPermissionCapabilityV5,
  type CordisXPermissionPolicyRecordV4,
  type CordisXPermissionScopeV4,
  type CordisXPermissionScopeV5,
  type CordisXPluginManifestV5,
  type CordisXPluginManifestV6,
  type CordisXPluginManifestV7,
  type CordisXPluginManifestV8,
  type CordisXPluginManifestV9,
  type CordisXPluginServiceConfigurationV4,
  type CordisXPluginServiceDeclarationV4,
  type CordisXPluginServiceDeclarationV9,
} from './permission-contracts.js'
import type { AgentRuntimeCapability } from '@cordisx/protocol/agents/v1'
import {
  normalizeCapabilityDeclarationV2,
  normalizePermissionIdentityV2,
  normalizePermissionLocalIdV2,
  normalizePermissionRationaleV2,
  normalizePermissionSecurityV2,
  sha256Hex,
} from './permission-model-v2.js'
import {
  CERTIFIED_EXTENSION_POINTS,
  dateTimeEpoch,
  GIT_COMMIT,
  INTERNAL_MARKETPLACE_SOURCE,
  INTERNAL_PACKAGE,
  INTERNAL_SOURCE_MERGE_REQUEST,
  isHttpsUri,
  isSemanticVersion,
  PROJECTION_LOCAL_ID,
  uniqueSortedStrings,
} from './permission-model-v4-validation.js'

export { assertPermissionAuthorizationDecisionV4 } from './permission-authorization-decision-v4.js'

declare const __CORDISX_STANDALONE_PUBLIC_TRUST__: boolean | undefined

const FINGERPRINT = /^sha256:[a-f0-9]{64}$/u
const LOCAL_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u
const SERVICE_ENTRY = /^\.\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(?:mjs|js)$/u
const CHANNEL_SERVICE_CONFIG_SCHEMA =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/channel-service-config.v1.schema.json'
const PROTOCOL_SCHEMA =
  /^https:\/\/raw\.githubusercontent\.com\/cordisx\/cordisx-protocol\/main\/schemas\/[a-z0-9][a-z0-9.-]*\.v[1-9][0-9]*\.schema\.json$/u
const AGENT_RUNTIME_CAPABILITIES = new Set<AgentRuntimeCapability>([
  'agents.create',
  'agents.resume',
  'agents.get',
  'agents.message.submit',
  'agents.message.cancel',
  'agents.cancel',
  'agents.live.subscribe',
  'sessions.get',
  'sessions.read',
  'sessions.subscribe',
  'approvals.request',
  'approvals.answer',
])
const MANIFEST_V5_LEGACY_CAPABILITIES = new Set<string>([
  'models.read',
  'tasks.catalog.read',
  'tasks.content.read',
  'tasks.create',
  'tasks.control',
  'turns.submit',
  'turns.control',
  'agent.events.read',
  'agent.history.read',
  'agent.messages.append',
  'agent.steps.reject',
  'agent.messages.transform',
  'agent.prompt.section',
  'agent.prompt.context',
  'channel.accounts.read',
  'channel.accounts.connect',
  'channel.events.receive',
  'channel.events.subscribe',
  'channel.messages.send',
  'channel.bindings.read',
  'channel.bindings.write',
  'channel.attachments.read',
  'ui.host-dom.read',
  'ui.host-dom.modify',
])

export const HOST_DOM_READ_OPERATIONS = Object.freeze(
  [
    'inspect-structure',
    'read-text',
    'read-attributes',
    'read-state',
  ] as const satisfies readonly HostDomReadOperation[],
)

export const HOST_DOM_MODIFY_OPERATIONS = Object.freeze(
  [
    'set-text',
    'set-attribute',
    'insert-owned-structured-child',
    'remove-owned-child',
    'focus',
  ] as const satisfies readonly HostDomModifyOperation[],
)

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const unknown = Object.keys(value).find(key => !keys.includes(key))
  if (unknown !== undefined) throw new Error(`${label}.${unknown} is unsupported`)
}

function nonEmpty(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum) throw new Error(`${label} is invalid`)
  return value
}

export function isHostDomPermissionCapability(
  value: unknown,
): value is 'ui.host-dom.read' | 'ui.host-dom.modify' {
  return value === 'ui.host-dom.read' || value === 'ui.host-dom.modify'
}

/** One strict normalizer shared by runtime Broker and launcher lifecycle review. */
export function normalizeCertifiedPermissionProjectionV1(
  value: unknown,
  identity: Readonly<{ source: string; pluginId: string }>,
  artifact: Readonly<{ version: string; integrity: `sha256:${string}` }>,
  now: Date,
): CordisXCertifiedPermissionProjectionV1 | undefined {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const inputFeed = input.feed !== null && typeof input.feed === 'object' && !Array.isArray(input.feed)
    ? input.feed as Record<string, unknown>
    : undefined
  const profile = input.schemaVersion === 1 && input.$schema === CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1
    ? inputFeed?.authority === 'cordisx.host.official-provenance/v1'
      ? {
        schema: CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1,
        version: 1 as const,
        authority: 'cordisx.host.official-provenance/v1' as const,
        policyId: 'cordisx-official-provenance' as const,
        evidenceKind: 'host-verified-official-provenance' as const,
        evidence:
          /^https:\/\/cordisx\.local\/provenance\/(?:trusted-marketplace|owner-cli-archive|publisher-grant|bundled-official)\/[a-z0-9][a-z0-9._-]{0,95}$/u,
      }
      : {
        schema: CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V1,
        version: 1 as const,
        authority: 'cordisx.marketplace.codeowners/v1' as const,
        policyId: 'cordisx-marketplace-review' as const,
        evidenceKind: 'protected-marketplace-review' as const,
        evidence: /^https:\/\/github\.com\/cordisx\/marketplace\/(?:pull\/[1-9][0-9]*|commit\/[a-f0-9]{40})$/u,
      }
    : (typeof __CORDISX_STANDALONE_PUBLIC_TRUST__ !== 'undefined' && __CORDISX_STANDALONE_PUBLIC_TRUST__)
    ? undefined
    : input.schemaVersion === 2 && input.$schema === CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V2
    ? {
      schema: CORDISX_CERTIFIED_PERMISSION_PROJECTION_SCHEMA_V2,
      version: 2 as const,
      authority: 'byted.cordisx-marketplace.codeowners/v1' as const,
      policyId: 'cordisx-marketplace-review' as const,
      evidenceKind: 'protected-marketplace-review' as const,
      evidence:
        /^https:\/\/code\.byted\.org\/fe\/cordisx-marketplace\/(?:merge_requests\/[1-9][0-9]*|commit\/[a-f0-9]{40})$/u,
    }
    : undefined
  if (profile === undefined) return undefined
  const expected = profile.version === 1
    ? [
      '$schema',
      'schemaVersion',
      'kind',
      'status',
      'source',
      'pluginId',
      'version',
      'integrity',
      'reviewPolicy',
      'reviewedAt',
      'expiresAt',
      'evidence',
      'feed',
      'fingerprint',
      'revision',
    ]
    : [
      '$schema',
      'schemaVersion',
      'kind',
      'status',
      'canonicalSource',
      'pluginId',
      'packageName',
      'version',
      'downloadUrl',
      'integrity',
      'sourceEvidence',
      'reviewPolicy',
      'reviewedAt',
      'expiresAt',
      'evidence',
      'eligibilityCeiling',
      'feed',
      'revision',
      'fingerprint',
    ]
  const source = profile.version === 1 ? input.source : input.canonicalSource
  if (
    Object.keys(input).some(key => !expected.includes(key)) || expected.some(key => !Object.hasOwn(input, key))
    || input.kind !== 'cordisx-certified-permission-eligibility'
    || input.status !== 'active'
    || source !== identity.source
    || input.pluginId !== identity.pluginId
    || input.version !== artifact.version
    || input.integrity !== artifact.integrity
    || !isHttpsUri(source)
    || (profile.authority === 'cordisx.host.official-provenance/v1'
      && !/^https:\/\/github\.com\/cordisx\/(?!\.\.?$)[A-Za-z0-9_.-]+$/u.test(source)
      && !/^https:\/\/github\.com\/cordisx\/cordisx\/tree\/main\/packages\/(?!\.\.?$)[A-Za-z0-9_.-]+$/u.test(source)
      && (
        (typeof __CORDISX_STANDALONE_PUBLIC_TRUST__ !== 'undefined' && __CORDISX_STANDALONE_PUBLIC_TRUST__)
        || source !== INTERNAL_MARKETPLACE_SOURCE
      ))
    || (
      !(typeof __CORDISX_STANDALONE_PUBLIC_TRUST__ !== 'undefined' && __CORDISX_STANDALONE_PUBLIC_TRUST__)
      && profile.version === 2 && source !== INTERNAL_MARKETPLACE_SOURCE
    )
    || typeof input.pluginId !== 'string' || !PROJECTION_LOCAL_ID.test(input.pluginId)
    || !isSemanticVersion(input.version)
    || typeof input.integrity !== 'string' || !FINGERPRINT.test(input.integrity)
    || dateTimeEpoch(input.reviewedAt) === undefined
    || dateTimeEpoch(input.expiresAt) === undefined
    || typeof input.fingerprint !== 'string'
    || typeof input.revision !== 'string'
  ) return undefined
  const reviewPolicy =
    input.reviewPolicy !== null && typeof input.reviewPolicy === 'object' && !Array.isArray(input.reviewPolicy)
      ? input.reviewPolicy as Record<string, unknown>
      : undefined
  const evidence = input.evidence !== null && typeof input.evidence === 'object' && !Array.isArray(input.evidence)
    ? input.evidence as Record<string, unknown>
    : undefined
  const feed = input.feed !== null && typeof input.feed === 'object' && !Array.isArray(input.feed)
    ? input.feed as Record<string, unknown>
    : undefined
  const sourceEvidence = profile.version === 2 && input.sourceEvidence !== null
      && typeof input.sourceEvidence === 'object' && !Array.isArray(input.sourceEvidence)
    ? input.sourceEvidence as Record<string, unknown>
    : undefined
  const eligibilityCeiling = profile.version === 2 && input.eligibilityCeiling !== null
      && typeof input.eligibilityCeiling === 'object' && !Array.isArray(input.eligibilityCeiling)
    ? input.eligibilityCeiling as Record<string, unknown>
    : undefined
  const ceilingScope = eligibilityCeiling?.scope !== null && typeof eligibilityCeiling?.scope === 'object'
      && !Array.isArray(eligibilityCeiling.scope)
    ? eligibilityCeiling.scope as Record<string, unknown>
    : undefined
  if (
    reviewPolicy === undefined || evidence === undefined || feed === undefined
    || Object.keys(reviewPolicy).some(key => !['id', 'version'].includes(key))
    || reviewPolicy.id !== profile.policyId || !isSemanticVersion(reviewPolicy.version)
    || Object.keys(evidence).some(key => !['kind', 'reference'].includes(key))
    || evidence.kind !== profile.evidenceKind || typeof evidence.reference !== 'string'
    || evidence.reference.length > 2_048 || !isHttpsUri(evidence.reference)
    || !profile.evidence.test(evidence.reference)
    || (profile.authority === 'cordisx.host.official-provenance/v1'
      && (feed.root !== 'https://cordisx.local/official-provenance'
        || !evidence.reference.endsWith(`/${input.pluginId as string}`)))
    || Object.keys(feed).some(key => !['generatedAt', 'root', 'authority'].includes(key))
    || dateTimeEpoch(feed.generatedAt) === undefined || !isHttpsUri(feed.root) || feed.root.includes('?')
    || feed.root.includes('#')
    || feed.authority !== profile.authority
    || input.revision !== feed.generatedAt
    || dateTimeEpoch(input.revision) === undefined
    || !/^sha256:[a-f0-9]{64}$/u.test(input.fingerprint)
  ) return undefined
  if (
    !(typeof __CORDISX_STANDALONE_PUBLIC_TRUST__ !== 'undefined' && __CORDISX_STANDALONE_PUBLIC_TRUST__)
    && profile.version === 2 && (
      typeof input.packageName !== 'string' || !INTERNAL_PACKAGE.test(input.packageName)
      || !isHttpsUri(input.downloadUrl) || (input.downloadUrl as string).includes('?')
      || (input.downloadUrl as string).includes('#')
      || sourceEvidence === undefined
      || Object.keys(sourceEvidence).some(key =>
        !['repository', 'sourceCommit', 'mergeRequest', 'mergeCommit'].includes(key)
      )
      || Object.keys(sourceEvidence).length !== 4
      || sourceEvidence.repository !== INTERNAL_MARKETPLACE_SOURCE
      || typeof sourceEvidence.sourceCommit !== 'string' || !GIT_COMMIT.test(sourceEvidence.sourceCommit)
      || typeof sourceEvidence.mergeRequest !== 'string'
      || !INTERNAL_SOURCE_MERGE_REQUEST.test(sourceEvidence.mergeRequest)
      || typeof sourceEvidence.mergeCommit !== 'string' || !GIT_COMMIT.test(sourceEvidence.mergeCommit)
      || eligibilityCeiling === undefined
      || Object.keys(eligibilityCeiling).some(key => !['capability', 'scope'].includes(key))
      || Object.keys(eligibilityCeiling).length !== 2
      || eligibilityCeiling.capability !== 'ui.extension-points.render'
      || ceilingScope === undefined
      || Object.keys(ceilingScope).length !== 1 || !Object.hasOwn(ceilingScope, 'extensionPoints')
      || JSON.stringify(ceilingScope.extensionPoints) !== JSON.stringify(CERTIFIED_EXTENSION_POINTS)
    )
  ) return undefined
  const reviewedAt = dateTimeEpoch(input.reviewedAt)
  const expiresAt = dateTimeEpoch(input.expiresAt)
  const generatedAt = dateTimeEpoch(feed.generatedAt)
  if (
    reviewedAt === undefined || expiresAt === undefined || generatedAt === undefined
    || reviewedAt > generatedAt || generatedAt > now.getTime() || now.getTime() >= expiresAt
  ) return undefined
  const common = {
    pluginId: input.pluginId as string,
    version: input.version as string,
    integrity: input.integrity as `sha256:${string}`,
    reviewPolicy: { id: reviewPolicy.id as typeof profile.policyId, version: reviewPolicy.version as string },
    reviewedAt: input.reviewedAt as string,
    expiresAt: input.expiresAt as string,
    evidence: { kind: evidence.kind as typeof profile.evidenceKind, reference: evidence.reference as string },
    feed: {
      generatedAt: feed.generatedAt as string,
      root: feed.root as string,
      authority: feed.authority as typeof profile.authority,
    },
  }
  const payload = (typeof __CORDISX_STANDALONE_PUBLIC_TRUST__ !== 'undefined' && __CORDISX_STANDALONE_PUBLIC_TRUST__)
      || profile.version === 1
    ? { source: source as string, ...common }
    : {
      canonicalSource: INTERNAL_MARKETPLACE_SOURCE,
      pluginId: common.pluginId,
      packageName: input.packageName as `@byted/cordisx-plugin-${string}`,
      version: common.version,
      downloadUrl: input.downloadUrl as string,
      integrity: common.integrity,
      sourceEvidence: {
        repository: INTERNAL_MARKETPLACE_SOURCE,
        sourceCommit: sourceEvidence!.sourceCommit as string,
        mergeRequest: sourceEvidence!.mergeRequest as string,
        mergeCommit: sourceEvidence!.mergeCommit as string,
      },
      reviewPolicy: common.reviewPolicy,
      reviewedAt: common.reviewedAt,
      expiresAt: common.expiresAt,
      evidence: common.evidence,
      eligibilityCeiling: {
        capability: 'ui.extension-points.render' as const,
        scope: { extensionPoints: CERTIFIED_EXTENSION_POINTS },
      },
      feed: common.feed,
      revision: input.revision as string,
    }
  if (input.fingerprint !== `sha256:${sha256Hex(JSON.stringify(payload))}`) return undefined
  return Object.freeze({
    $schema: profile.schema,
    schemaVersion: profile.version,
    kind: 'cordisx-certified-permission-eligibility',
    status: 'active',
    ...payload,
    fingerprint: input.fingerprint,
    ...(profile.version === 1 ? { revision: input.revision as string } : {}),
  }) as CordisXCertifiedPermissionProjectionV1
}

export function normalizeHostDomPermissionScopeV4(
  value: unknown,
  capability: 'ui.host-dom.read' | 'ui.host-dom.modify',
  label = 'Host DOM permission scope',
): CordisXPermissionScopeV4 {
  const scope = object(value, label)
  exact(scope, ['rootIds', 'operations'], label)
  const operations = capability === 'ui.host-dom.read'
    ? HOST_DOM_READ_OPERATIONS as readonly HostDomOperation[]
    : HOST_DOM_MODIFY_OPERATIONS as readonly HostDomOperation[]
  return Object.freeze({
    rootIds: uniqueSortedStrings(scope.rootIds, `${label}.rootIds`, 64, item => LOCAL_ID.test(item)),
    operations: uniqueSortedStrings(
      scope.operations,
      `${label}.operations`,
      operations.length,
      item => operations.includes(item as HostDomOperation),
    ) as readonly HostDomOperation[],
  })
}

export function normalizeCapabilityDeclarationV4(
  value: unknown,
  label = 'capability declaration',
): CordisXCapabilityDeclarationV4 {
  const declaration = object(value, label)
  if (!isHostDomPermissionCapability(declaration.name)) {
    if (declaration.name === 'ui.extension-points.render') {
      throw new Error(`${label}.name is not supported by manifest v5`)
    }
    const normalized = normalizeCapabilityDeclarationV2(value, label)
    return normalized as CordisXCapabilityDeclarationV4
  }
  exact(declaration, ['name', 'required', 'rationale', 'security', 'scope'], label)
  if (typeof declaration.required !== 'boolean') throw new Error(`${label}.required must be boolean`)
  if (declaration.rationale === undefined || declaration.security === undefined) {
    throw new Error(`${label} requires rationale and security declarations`)
  }
  return Object.freeze({
    name: declaration.name,
    required: declaration.required,
    rationale: normalizePermissionRationaleV2(declaration.rationale, `${label}.rationale`),
    security: normalizePermissionSecurityV2(declaration.security, `${label}.security`),
    scope: normalizeHostDomPermissionScopeV4(declaration.scope, declaration.name, `${label}.scope`),
  })
}

function normalizeAgentRuntimeDeclarationV5(value: unknown, label: string): CordisXCapabilityDeclarationV5 | undefined {
  const declaration = object(value, label)
  if (!AGENT_RUNTIME_CAPABILITIES.has(declaration.name as AgentRuntimeCapability)) return undefined
  exact(declaration, ['name', 'required', 'rationale', 'security', 'scope'], label)
  if (typeof declaration.required !== 'boolean') throw new Error(`${label}.required must be boolean`)
  const scope = object(declaration.scope, `${label}.scope`)
  exact(scope, ['sessionIds'], `${label}.scope`)
  const raw = scope.sessionIds
  const dynamic = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined
  const sessionIds: CordisXPermissionScopeV5['sessionIds'] = raw === undefined
    ? undefined
    : dynamic === undefined
    ? uniqueSortedStrings(raw, `${label}.scope.sessionIds`, 100, item => item !== '*' && item.length <= 512)
    : (() => {
      exact(dynamic, ['kind', 'routeId', 'param'], `${label}.scope.sessionIds`)
      if (
        dynamic.kind !== 'host-route-param' || typeof dynamic.routeId !== 'string' || !LOCAL_ID.test(dynamic.routeId)
        || typeof dynamic.param !== 'string' || !/^[a-z][a-zA-Z0-9]*$/u.test(dynamic.param)
      ) throw new Error(`${label}.scope.sessionIds is invalid`)
      if (
        declaration.required
        || ![
          'agents.create',
          'agents.resume',
          'agents.get',
          'agents.message.submit',
          'agents.message.cancel',
          'agents.cancel',
          'agents.live.subscribe',
          'sessions.get',
          'sessions.read',
          'sessions.subscribe',
          'approvals.request',
          'approvals.answer',
        ].includes(declaration.name as string)
      ) {
        throw new Error(`${label}.scope.sessionIds dynamic binding is invalid for this capability`)
      }
      return Object.freeze({ kind: 'host-route-param' as const, routeId: dynamic.routeId, param: dynamic.param })
    })()
  return Object.freeze({
    name: declaration.name as AgentRuntimeCapability,
    required: declaration.required,
    ...(declaration.rationale === undefined
      ? {}
      : { rationale: normalizePermissionRationaleV2(declaration.rationale, `${label}.rationale`) }),
    ...(declaration.security === undefined
      ? {}
      : { security: normalizePermissionSecurityV2(declaration.security, `${label}.security`) }),
    scope: Object.freeze(sessionIds === undefined ? {} : { sessionIds }),
  })
}

function normalizeAgentRuntimeDeclarationV6(value: unknown, label: string): CordisXCapabilityDeclarationV5 | undefined {
  const declaration = object(value, label)
  if (!AGENT_RUNTIME_CAPABILITIES.has(declaration.name as AgentRuntimeCapability)) return undefined
  exact(declaration, ['name', 'required', 'rationale', 'security', 'scope'], label)
  if (typeof declaration.required !== 'boolean') throw new Error(`${label}.required must be boolean`)
  const scope = object(declaration.scope, `${label}.scope`)
  exact(scope, ['sessionIds'], `${label}.scope`)
  const raw = scope.sessionIds
  const dynamic = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined
  let sessionIds: CordisXPermissionScopeV5['sessionIds']
  if (raw === undefined) {
    if (
      declaration.name === 'approvals.request' || declaration.name === 'approvals.answer'
      || declaration.required !== true
    ) {
      throw new Error(`${label}.scope.sessionIds is required`)
    }
    sessionIds = undefined
  } else if (dynamic === undefined) {
    sessionIds = uniqueSortedStrings(
      raw,
      `${label}.scope.sessionIds`,
      100,
      item => item.length > 0 && !item.includes('*') && item.length <= 512,
    )
  } else {
    exact(dynamic, ['kind', 'routeId', 'param'], `${label}.scope.sessionIds`)
    if (
      dynamic.kind !== 'host-route-param' || typeof dynamic.routeId !== 'string' || !LOCAL_ID.test(dynamic.routeId)
      || dynamic.param !== 'sessionId' || declaration.required !== false
    ) {
      throw new Error(`${label}.scope.sessionIds is invalid`)
    }
    sessionIds = Object.freeze({
      kind: 'host-route-param' as const,
      routeId: dynamic.routeId,
      param: 'sessionId' as const,
    })
  }
  return Object.freeze({
    name: declaration.name as AgentRuntimeCapability,
    required: declaration.required,
    ...(declaration.rationale === undefined
      ? {}
      : { rationale: normalizePermissionRationaleV2(declaration.rationale, `${label}.rationale`) }),
    ...(declaration.security === undefined
      ? {}
      : { security: normalizePermissionSecurityV2(declaration.security, `${label}.security`) }),
    scope: Object.freeze(sessionIds === undefined ? {} : { sessionIds }),
  })
}

function normalizeLegacyCapabilityDeclarationV6(value: unknown, label: string): CordisXCapabilityDeclarationV4 {
  const declaration = normalizeCapabilityDeclarationV4(value, label)
  if (!MANIFEST_V5_LEGACY_CAPABILITIES.has(declaration.name)) {
    throw new Error(`${label}.name is not supported by manifest v6`)
  }
  return declaration
}

function serviceConfiguration(value: unknown, label: string): CordisXPluginServiceConfigurationV4 {
  const configuration = object(value, label)
  if (configuration.kind === 'none') {
    exact(configuration, ['kind'], label)
    return Object.freeze({ kind: 'none' })
  }
  exact(configuration, ['kind', 'schema', 'configApplies'], label)
  if (
    configuration.kind !== 'host' || configuration.schema !== CHANNEL_SERVICE_CONFIG_SCHEMA
    || configuration.configApplies !== 'restart'
  ) throw new Error(`${label} is unsupported`)
  return Object.freeze({ kind: 'host', schema: CHANNEL_SERVICE_CONFIG_SCHEMA, configApplies: 'restart' })
}

function serviceDeclaration(value: unknown, label: string): CordisXPluginServiceDeclarationV4 {
  const service = object(value, label)
  exact(service, ['id', 'kind', 'entry', 'configuration'], label)
  const id = nonEmpty(service.id, `${label}.id`, 96)
  const entry = nonEmpty(service.entry, `${label}.entry`, 512)
  if (!LOCAL_ID.test(id) || !SERVICE_ENTRY.test(entry) || entry.includes('..') || service.kind !== 'channel-adapter') {
    throw new Error(`${label} is unsupported`)
  }
  return Object.freeze({
    id,
    kind: 'channel-adapter',
    entry,
    configuration: serviceConfiguration(service.configuration, `${label}.configuration`),
  })
}

export interface PermissionCapabilityCatalogBoundaryV4 {
  assertScope(capability: CordisXPermissionCapabilityV4, scope: CordisXPermissionScopeV4): void
}

export function normalizePluginManifestV5(
  value: unknown,
  expectedId: string,
  catalog: PermissionCapabilityCatalogBoundaryV4,
): CordisXPluginManifestV5 {
  const manifest = object(value, 'plugin manifest')
  exact(manifest, ['$schema', 'schemaVersion', 'id', 'name', 'capabilities', 'services'], 'plugin manifest')
  if (manifest.$schema !== CORDISX_PLUGIN_MANIFEST_SCHEMA_V5 || manifest.schemaVersion !== 5) {
    throw new Error('plugin manifest schema is unsupported')
  }
  const id = nonEmpty(manifest.id, 'plugin manifest.id', 96)
  if (!LOCAL_ID.test(id) || id !== expectedId) throw new Error('plugin manifest id does not match its Host identity')
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length > 24) {
    throw new Error('plugin manifest.capabilities must be an array of at most 24 items')
  }
  const seenCapabilities = new Set<CordisXPermissionCapabilityV5>()
  const capabilities = Object.freeze(manifest.capabilities.map((candidate, index) => {
    const declaration = normalizeAgentRuntimeDeclarationV5(candidate, `plugin manifest.capabilities[${index}]`)
      ?? normalizeCapabilityDeclarationV4(candidate, `plugin manifest.capabilities[${index}]`)
    if (seenCapabilities.has(declaration.name)) throw new Error(`duplicate capability declaration: ${declaration.name}`)
    seenCapabilities.add(declaration.name)
    if (!AGENT_RUNTIME_CAPABILITIES.has(declaration.name as AgentRuntimeCapability)) {
      catalog.assertScope(
        declaration.name as CordisXPermissionCapabilityV4,
        declaration.scope as CordisXPermissionScopeV4,
      )
    }
    return declaration
  }))
  if (!Array.isArray(manifest.services) || manifest.services.length > 16) {
    throw new Error('plugin manifest.services must be an array of at most 16 items')
  }
  const seenServices = new Set<string>()
  const services = Object.freeze(manifest.services.map((candidate, index) => {
    const service = serviceDeclaration(candidate, `plugin manifest.services[${index}]`)
    if (seenServices.has(service.id)) throw new Error(`duplicate service declaration: ${service.id}`)
    seenServices.add(service.id)
    return service
  }))
  return Object.freeze({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
    schemaVersion: 5,
    id,
    ...(manifest.name === undefined ? {} : { name: nonEmpty(manifest.name, 'plugin manifest.name', 200) }),
    capabilities,
    services,
  })
}

export function normalizePluginManifestV6(
  value: unknown,
  expectedId: string,
  catalog: PermissionCapabilityCatalogBoundaryV4,
): CordisXPluginManifestV6 {
  const manifest = object(value, 'plugin manifest')
  exact(manifest, ['$schema', 'schemaVersion', 'id', 'name', 'capabilities', 'services'], 'plugin manifest')
  if (manifest.$schema !== CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 || manifest.schemaVersion !== 6) {
    throw new Error('plugin manifest schema is unsupported')
  }
  const id = nonEmpty(manifest.id, 'plugin manifest.id', 96)
  if (!LOCAL_ID.test(id) || id !== expectedId) throw new Error('plugin manifest id does not match its Host identity')
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length > 36) {
    throw new Error('plugin manifest.capabilities must be an array of at most 36 items')
  }
  const seenCapabilities = new Set<string>()
  const capabilities = Object.freeze(manifest.capabilities.map((candidate, index) => {
    const declaration = normalizeAgentRuntimeDeclarationV6(candidate, `plugin manifest.capabilities[${index}]`)
      ?? normalizeLegacyCapabilityDeclarationV6(candidate, `plugin manifest.capabilities[${index}]`)
    if (seenCapabilities.has(declaration.name)) throw new Error(`duplicate capability declaration: ${declaration.name}`)
    seenCapabilities.add(declaration.name)
    if (!AGENT_RUNTIME_CAPABILITIES.has(declaration.name as AgentRuntimeCapability)) {
      catalog.assertScope(
        declaration.name as CordisXPermissionCapabilityV4,
        declaration.scope as CordisXPermissionScopeV4,
      )
    }
    return declaration
  }))
  if (!Array.isArray(manifest.services) || manifest.services.length > 16) {
    throw new Error('plugin manifest.services must be an array of at most 16 items')
  }
  const seenServices = new Set<string>()
  const services = Object.freeze(manifest.services.map((candidate, index) => {
    const service = serviceDeclaration(candidate, `plugin manifest.services[${index}]`)
    if (seenServices.has(service.id)) throw new Error(`duplicate service declaration: ${service.id}`)
    seenServices.add(service.id)
    return service
  }))
  return Object.freeze({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6,
    id,
    ...(manifest.name === undefined ? {} : { name: nonEmpty(manifest.name, 'plugin manifest.name', 200) }),
    capabilities,
    services,
  }) as CordisXPluginManifestV6
}

export function normalizePluginManifestV7(
  value: unknown,
  expectedId: string,
  catalog: PermissionCapabilityCatalogBoundaryV4,
): CordisXPluginManifestV7 {
  const manifest = object(value, 'plugin manifest')
  exact(
    manifest,
    ['$schema', 'schemaVersion', 'id', 'name', 'capabilities', 'services', 'execution'],
    'plugin manifest',
  )
  if (
    manifest.$schema
      !== 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v7.schema.json'
    || manifest.schemaVersion !== 7
  ) throw new Error('plugin manifest schema is unsupported')
  if (
    Array.isArray(manifest.capabilities)
    && manifest.capabilities.some(capability =>
      capability !== null && typeof capability === 'object' && !Array.isArray(capability)
      && isHostDomPermissionCapability((capability as Record<string, unknown>).name)
    )
  ) throw new Error('plugin manifest-v7 must not declare Host DOM capabilities')
  const { execution: _execution, ...baseManifest } = manifest
  const base = normalizePluginManifestV6(
    { ...baseManifest, $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6, schemaVersion: 6 },
    expectedId,
    catalog,
  )
  const execution = object(manifest.execution, 'plugin manifest.execution')
  exact(execution, ['realm', 'interfaces'], 'plugin manifest.execution')
  if (
    execution.realm !== 'isolated-worker' || !Array.isArray(execution.interfaces) || execution.interfaces.length !== 1
    || execution.interfaces[0] !== 'ui.transient-canvas/v1'
  ) throw new Error('plugin manifest.execution must select only ui.transient-canvas/v1 in isolated-worker')
  return Object.freeze({
    ...base,
    $schema:
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v7.schema.json' as const,
    schemaVersion: 7 as const,
    execution: Object.freeze({
      realm: 'isolated-worker' as const,
      interfaces: Object.freeze(['ui.transient-canvas/v1'] as const),
    }),
  }) as CordisXPluginManifestV7
}

/** Additive v8: only approval answer may bind a distinct authority to its requester route. */
export function normalizePluginManifestV8(
  value: unknown,
  expectedId: string,
  catalog: PermissionCapabilityCatalogBoundaryV4,
): CordisXPluginManifestV8 {
  const manifest = object(value, 'plugin manifest')
  exact(manifest, ['$schema', 'schemaVersion', 'id', 'name', 'capabilities', 'services'], 'plugin manifest')
  if (manifest.$schema !== CORDISX_PLUGIN_MANIFEST_SCHEMA_V8 || manifest.schemaVersion !== 8) {
    throw new Error('plugin manifest schema is unsupported')
  }
  const id = nonEmpty(manifest.id, 'plugin manifest.id', 96)
  if (!LOCAL_ID.test(id) || id !== expectedId) throw new Error('plugin manifest id does not match its Host identity')
  if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length > 36) {
    throw new Error('plugin manifest.capabilities must be an array of at most 36 items')
  }
  const seen = new Set<string>()
  const capabilities = Object.freeze(manifest.capabilities.map((candidate, index) => {
    const label = `plugin manifest.capabilities[${index}]`
    const declaration = object(candidate, label)
    let normalized: unknown
    if (
      declaration.name === 'approvals.answer' && declaration.scope !== null
      && typeof declaration.scope === 'object' && !Array.isArray(declaration.scope)
      && 'authorityRequester' in declaration.scope
    ) {
      exact(declaration, ['name', 'required', 'rationale', 'security', 'scope'], label)
      if (declaration.required !== false) throw new Error(`${label}.required is invalid`)
      const scope = object(declaration.scope, `${label}.scope`)
      exact(scope, ['authorityRequester'], `${label}.scope`)
      const authorityRequester = object(scope.authorityRequester, `${label}.scope.authorityRequester`)
      exact(authorityRequester, ['kind', 'requester'], `${label}.scope.authorityRequester`)
      const requester = object(authorityRequester.requester, `${label}.scope.authorityRequester.requester`)
      exact(requester, ['kind', 'routeId', 'param'], `${label}.scope.authorityRequester.requester`)
      if (
        authorityRequester.kind !== 'approval-authority-requester-route' || requester.kind !== 'host-route-param'
        || typeof requester.routeId !== 'string' || !LOCAL_ID.test(requester.routeId) || requester.param !== 'sessionId'
      ) throw new Error(`${label}.scope.authorityRequester is invalid`)
      normalized = Object.freeze({
        name: 'approvals.answer' as const,
        required: false as const,
        ...(declaration.rationale === undefined
          ? {}
          : { rationale: normalizePermissionRationaleV2(declaration.rationale, `${label}.rationale`) }),
        ...(declaration.security === undefined
          ? {}
          : { security: normalizePermissionSecurityV2(declaration.security, `${label}.security`) }),
        scope: Object.freeze({
          authorityRequester: Object.freeze({
            kind: 'approval-authority-requester-route' as const,
            requester: Object.freeze({
              kind: 'host-route-param' as const,
              routeId: requester.routeId,
              param: 'sessionId' as const,
            }),
          }),
        }),
      })
    } else {
      normalized = normalizeAgentRuntimeDeclarationV6(candidate, label)
        ?? normalizeLegacyCapabilityDeclarationV6(candidate, label)
    }
    const name = (normalized as { name: string }).name
    if (seen.has(name)) throw new Error(`duplicate capability declaration: ${name}`)
    seen.add(name)
    if (!AGENT_RUNTIME_CAPABILITIES.has(name as AgentRuntimeCapability)) {
      catalog.assertScope(name as CordisXPermissionCapabilityV4, (normalized as CordisXCapabilityDeclarationV4).scope)
    }
    return normalized
  }))
  if (!Array.isArray(manifest.services) || manifest.services.length > 16) {
    throw new Error('plugin manifest.services must be an array of at most 16 items')
  }
  const services = Object.freeze(
    manifest.services.map((candidate, index) => serviceDeclaration(candidate, `plugin manifest.services[${index}]`)),
  )
  if (new Set(services.map(item => item.id)).size !== services.length) throw new Error('duplicate service declaration')
  return Object.freeze({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V8,
    schemaVersion: 8,
    id,
    ...(manifest.name === undefined ? {} : { name: nonEmpty(manifest.name, 'plugin manifest.name', 200) }),
    capabilities,
    services,
  }) as CordisXPluginManifestV8
}

function serviceDeclarationV9(value: unknown, label: string): CordisXPluginServiceDeclarationV9 {
  const service = object(value, label)
  if (service.kind !== 'platform-provider') return serviceDeclaration(value, label)
  exact(service, ['id', 'kind', 'owner', 'schema', 'applicationMode', 'entry'], label)
  const id = nonEmpty(service.id, `${label}.id`, 96)
  const entry = nonEmpty(service.entry, `${label}.entry`, 512)
  const schema = nonEmpty(service.schema, `${label}.schema`, 512)
  if (
    !LOCAL_ID.test(id) || !SERVICE_ENTRY.test(entry) || entry.includes('..') || service.owner !== 'host'
    || !PROTOCOL_SCHEMA.test(schema)
    || (service.applicationMode !== 'service-restart' && service.applicationMode !== 'app-restart')
  ) throw new Error(`${label} is unsupported`)
  return Object.freeze({
    id,
    kind: 'platform-provider',
    owner: 'host',
    schema:
      schema as `https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/${string}.v${number}.schema.json`,
    applicationMode: service.applicationMode,
    entry,
  })
}

/** Additive v9: v8 capabilities plus Host-owned Platform provider services. */
export function normalizePluginManifestV9(
  value: unknown,
  expectedId: string,
  catalog: PermissionCapabilityCatalogBoundaryV4,
): CordisXPluginManifestV9 {
  const manifest = object(value, 'plugin manifest')
  exact(manifest, ['$schema', 'schemaVersion', 'id', 'name', 'capabilities', 'services'], 'plugin manifest')
  if (manifest.$schema !== CORDISX_PLUGIN_MANIFEST_SCHEMA_V9 || manifest.schemaVersion !== 9) {
    throw new Error('plugin manifest schema is unsupported')
  }
  if (!Array.isArray(manifest.services) || manifest.services.length > 16) {
    throw new Error('plugin manifest.services must be an array of at most 16 items')
  }
  const compatible = normalizePluginManifestV8(
    {
      ...manifest,
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V8,
      schemaVersion: 8,
      services: [],
    },
    expectedId,
    catalog,
  )
  const services = Object.freeze(
    manifest.services.map((candidate, index) => serviceDeclarationV9(candidate, `plugin manifest.services[${index}]`)),
  )
  if (new Set(services.map(item => item.id)).size !== services.length) throw new Error('duplicate service declaration')
  return Object.freeze({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V9,
    schemaVersion: 9,
    id: compatible.id,
    ...(compatible.name === undefined ? {} : { name: compatible.name }),
    capabilities: compatible.capabilities,
    services,
  })
}

function normalizedForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizedForFingerprint)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  }
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, normalizedForFingerprint(entry)]),
  )
}

export function permissionSecurityFingerprintV4(
  catalogVersion: string,
  declaration: CordisXCapabilityDeclarationV4,
): `sha256:${string}` {
  const normalized = normalizeCapabilityDeclarationV4(declaration)
  return `sha256:${
    sha256Hex(JSON.stringify(normalizedForFingerprint({
      catalogVersion,
      capability: normalized.name,
      rationale: normalized.rationale ?? null,
      scope: normalized.scope,
      security: normalized.security ?? null,
    })))
  }`
}

export function normalizePermissionPolicyRecordV4(
  value: unknown,
  label = 'permission policy v4',
): CordisXPermissionPolicyRecordV4 {
  const record = object(value, label)
  exact(record, ['$schema', 'schemaVersion', 'key', 'policy'], label)
  if (record.$schema !== CORDISX_PERMISSION_POLICY_SCHEMA_V4 || record.schemaVersion !== 4) {
    throw new Error(`${label} schema is unsupported`)
  }
  const key = object(record.key, `${label}.key`)
  exact(key, ['profileId', 'identity', 'capability', 'scope', 'securityFingerprint'], `${label}.key`)
  const agentCapability = AGENT_RUNTIME_CAPABILITIES.has(key.capability as AgentRuntimeCapability)
  if (!isHostDomPermissionCapability(key.capability) && !agentCapability) {
    throw new Error(`${label} capability is unsupported`)
  }
  if (typeof key.securityFingerprint !== 'string' || !FINGERPRINT.test(key.securityFingerprint)) {
    throw new Error(`${label}.key.securityFingerprint is invalid`)
  }
  if (record.policy !== 'ask' && record.policy !== 'allow-persistent' && record.policy !== 'deny-persistent') {
    throw new Error(`${label}.policy is unsupported`)
  }
  if (key.capability === 'ui.host-dom.modify' && record.policy === 'allow-persistent') {
    throw new Error('ui.host-dom.modify cannot persist allow')
  }
  return Object.freeze({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V4,
    schemaVersion: 4,
    key: Object.freeze({
      profileId: normalizePermissionLocalIdV2(key.profileId, `${label}.key.profileId`),
      identity: normalizePermissionIdentityV2(key.identity, `${label}.key.identity`),
      capability: key.capability as CordisXPermissionCapabilityV5,
      scope: agentCapability
        ? normalizeAgentRuntimePolicyScopeV4(key.scope, `${label}.key.scope`)
        : normalizeHostDomPermissionScopeV4(
          key.scope,
          key.capability as 'ui.host-dom.read' | 'ui.host-dom.modify',
          `${label}.key.scope`,
        ),
      securityFingerprint: key.securityFingerprint as `sha256:${string}`,
    }),
    policy: record.policy,
  })
}

/** Persisted Agent/Session policy records are always concrete: routes are resolved before policy lookup. */
function normalizeAgentRuntimePolicyScopeV4(value: unknown, label: string): CordisXPermissionScopeV5 {
  const scope = object(value, label)
  exact(scope, ['sessionIds'], label)
  return Object.freeze({
    sessionIds: uniqueSortedStrings(
      scope.sessionIds,
      `${label}.sessionIds`,
      1,
      item => item !== '*' && item.length <= 512,
    ),
  })
}

export function permissionRecordKeyV4(record: CordisXPermissionPolicyRecordV4): string {
  const normalized = normalizePermissionPolicyRecordV4(record)
  return JSON.stringify([
    normalized.key.profileId,
    normalized.key.identity.source,
    normalized.key.identity.pluginId,
    normalized.key.capability,
    normalized.key.scope,
    normalized.key.securityFingerprint,
  ])
}

export function hostDomPermissionAuthorizationKeyV4(input: {
  readonly profileId: string
  readonly identity: CordisXPermissionAuthorizationKeyV4['identity']
  readonly declaration: CordisXCapabilityDeclarationV4
  readonly catalogVersion: string
}): CordisXPermissionAuthorizationKeyV4 {
  const declaration = normalizeCapabilityDeclarationV4(input.declaration)
  if (!isHostDomPermissionCapability(declaration.name)) {
    throw new Error('Host DOM authorization key requires a Host DOM capability')
  }
  return Object.freeze({
    profileId: normalizePermissionLocalIdV2(input.profileId, 'Host DOM permission profile id'),
    identity: normalizePermissionIdentityV2(input.identity, 'Host DOM permission identity'),
    capability: declaration.name,
    scope: declaration.scope,
    securityFingerprint: permissionSecurityFingerprintV4(input.catalogVersion, declaration),
  })
}

export function isLegacyPermissionCapabilityV4(capability: CordisXPermissionCapabilityV4): boolean {
  return (CORDISX_PERMISSION_CAPABILITIES_V2 as readonly string[]).includes(capability)
}
