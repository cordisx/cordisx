import { createMcpAppsHost, type McpAppsHost, type McpAppsHostOptions } from '../launcher/mcp-apps-host.js'
import { attachmentEqual } from '../launcher/renderer-lifecycle-peer.js'
import type { CordisXMcpAppCallToolInput, CordisXMcpAppResolveInput } from '../platform-mcp-apps.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { ServiceRendererDocuments } from './service-renderer-documents.js'

const MAX_REQUEST_BYTES = 256 * 1024
const MAX_RESPONSE_BYTES = 15 * 1024 * 1024
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/u
const TOKEN_PATTERN = /^[a-f0-9]{64}$/u

type McpAppsOperation = 'resolve-tool-ui' | 'call-tool' | 'list-app-tools'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function raceReadAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('renderer-mcp-apps-aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('renderer-mcp-apps-aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function parseOperation(raw: unknown): McpAppsOperation {
  if (raw === 'resolve-tool-ui' || raw === 'call-tool' || raw === 'list-app-tools') {
    return raw
  }
  throw new Error('renderer-mcp-apps-unavailable')
}

function parseResolveInput(raw: unknown): CordisXMcpAppResolveInput {
  const rec = asRecord(raw)
  if (!rec) throw new Error('renderer-mcp-apps-unavailable')
  if (Object.keys(rec).some(key => !['serverName', 'toolName', 'resourceUri'].includes(key))) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (typeof rec.toolName !== 'string' || rec.toolName.trim().length === 0 || rec.toolName.length > 256) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (
    rec.serverName !== undefined
    && (typeof rec.serverName !== 'string' || rec.serverName.trim().length === 0 || rec.serverName.length > 256)
  ) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (
    rec.resourceUri !== undefined
    && (typeof rec.resourceUri !== 'string' || rec.resourceUri.length > 2048)
  ) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  return {
    toolName: rec.toolName,
    ...(rec.serverName !== undefined ? { serverName: rec.serverName } : {}),
    ...(rec.resourceUri !== undefined ? { resourceUri: rec.resourceUri } : {}),
  }
}

function parseCallToolInput(raw: unknown): CordisXMcpAppCallToolInput {
  const rec = asRecord(raw)
  if (!rec) throw new Error('renderer-mcp-apps-unavailable')
  if (Object.keys(rec).some(key => !['serverName', 'toolName', 'arguments'].includes(key))) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (typeof rec.serverName !== 'string' || rec.serverName.trim().length === 0 || rec.serverName.length > 256) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (typeof rec.toolName !== 'string' || rec.toolName.trim().length === 0 || rec.toolName.length > 256) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  if (rec.arguments !== undefined && asRecord(rec.arguments) === undefined) {
    throw new Error('renderer-mcp-apps-unavailable')
  }
  return {
    serverName: rec.serverName,
    toolName: rec.toolName,
    ...(rec.arguments !== undefined ? { arguments: rec.arguments as Record<string, unknown> } : {}),
  }
}

function fallbackValue(operation: McpAppsOperation): unknown {
  if (operation === 'resolve-tool-ui') {
    return { supported: false, reason: 'mcp-apps-unavailable' }
  }
  if (operation === 'call-tool') {
    return { ok: false, error: 'MCP Apps host unavailable', code: 'unavailable' }
  }
  return []
}

/**
 * Expose SEP-1865 MCP Apps Host operations (`resolve-tool-ui`, `call-tool`, `list-app-tools`)
 * to admitted, active Web/Manager renderer plugins over the authenticated `platform-mcp-apps` channel.
 */
export function createServiceRendererMcpApps(input: {
  readonly homeDir: string
  readonly profileId: string
  readonly documents: ServiceRendererDocuments
  readonly bootstrap?: ServiceRendererBootstrap
  readonly host?: McpAppsHost
  readonly hostOptions?: McpAppsHostOptions
}): ManagerRendererChannel & { dispose(): Promise<void> } {
  const ownsHost = input.host === undefined
  const host = input.host ?? createMcpAppsHost({
    homeDir: input.homeDir,
    profileId: input.profileId,
    ...input.hostOptions,
  })

  return {
    prepare(payload, context) {
      if (context.admitted !== true || context.profileId !== input.profileId) {
        throw new Error('renderer-mcp-apps-unavailable')
      }
      if (typeof payload !== 'string' || Buffer.byteLength(payload, 'utf8') > MAX_REQUEST_BYTES) {
        throw new Error('renderer-mcp-apps-unavailable')
      }
      const raw: unknown = JSON.parse(payload)
      const value = asRecord(raw)
      if (
        !value
        || Object.keys(value).some(key => !['version', 'requestId', 'token', 'operation', 'input'].includes(key))
        || value.version !== 1
        || typeof value.requestId !== 'string' || !REQUEST_ID_PATTERN.test(value.requestId)
        || typeof value.token !== 'string' || !TOKEN_PATTERN.test(value.token)
      ) {
        throw new Error('renderer-mcp-apps-unavailable')
      }

      const operation = parseOperation(value.operation)
      const parsedResolve = operation === 'resolve-tool-ui' ? parseResolveInput(value.input) : undefined
      const parsedCall = operation === 'call-tool' ? parseCallToolInput(value.input) : undefined
      if (operation === 'list-app-tools' && value.input !== undefined && asRecord(value.input) === undefined) {
        throw new Error('renderer-mcp-apps-unavailable')
      }

      const principal = input.documents.principal(context, value.token)
      if (principal.kind !== 'active') {
        throw new Error('renderer-mcp-apps-unavailable')
      }
      const evidence = input.bootstrap?.permissionAccess.evidence(context, principal.identity.id)
      const current = () =>
        principal.isCurrent()
        && (evidence === undefined || input.bootstrap!.permissionAccess.isCurrentEvidence(evidence))
      if (
        !current() || evidence?.policyOnly === true
        || evidence && (
            !attachmentEqual(principal.identity, evidence.identity)
            || !attachmentEqual(principal.ownerIdentity, evidence.ownerIdentity)
            || principal.moduleGeneration !== evidence.moduleGeneration
          )
      ) {
        throw new Error('renderer-mcp-apps-unavailable')
      }

      const requestId = value.requestId
      const isReadOnly = operation !== 'call-tool'
      return {
        mode: isReadOnly ? 'read' : 'write',
        requiresIdleMutationFence: true as const,
        channelConfigurationIndependent: true,
        dispatch: async () => {
          const run = async () => {
            if (!current()) throw new Error('renderer-mcp-apps-unavailable')
            let result: unknown
            if (operation === 'resolve-tool-ui') {
              result = await host.resolveToolUi(parsedResolve!)
            } else if (operation === 'call-tool') {
              result = await host.callTool(parsedCall!)
            } else {
              result = await host.listAppTools()
            }
            if (!current()) throw new Error('renderer-mcp-apps-unavailable')
            const serializedBytes = Buffer.byteLength(JSON.stringify(result), 'utf8')
            if (serializedBytes > MAX_RESPONSE_BYTES) {
              throw new Error('renderer-mcp-apps-response-too-large')
            }
            return { requestId, ok: true, value: result }
          }
          try {
            return isReadOnly ? await raceReadAbort(run(), context.signal) : await run()
          } catch {
            return { requestId, ok: true, value: fallbackValue(operation) }
          }
        },
      }
    },

    async dispose(): Promise<void> {
      if (ownsHost) await host.dispose()
    },
  }
}
