import { managementMailboxPath, requestManagementMailbox, startManagementMailbox } from './management-mailbox.js'
import { readlink } from 'node:fs/promises'
import type { ModelExportRequest } from '../cli/model-export-parse.js'
import type { CliModelExportResult } from './model-catalog/cli-export.js'
import {
  parseTerminalProviderRequest,
  type TerminalProviderRequest,
  type TerminalProviderResult,
} from './terminal-provider.js'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type {
  PluginManagementCatalogLookup,
  PluginManagementCatalogQuery,
  PluginManagementConfigRequest,
  PluginManagementLegacySourceMigration,
  PluginManagementRequest,
  PluginManagementSnapshot,
} from '../management/contracts.js'
import type { PluginManagementService } from '../management/service.js'
import {
  parseRendererConfigOperation,
  type RendererConfigOperation,
  type RendererConfigResult,
} from './renderer-config-management.js'
import { parsePermissionReviewOperation, type PermissionReviewOperation } from './permission-review-management.js'
import { type ManagerServiceAuthOperation, parseManagerServiceAuthOperation } from './manager-service-auth.js'
import {
  type ManagerChannelCredentialOperation,
  parseManagerChannelCredentialOperation,
} from './manager-channel-credentials.js'
import { type ManagerRendererOperation, parseManagerRendererOperation } from '../cli/manager-renderer-rpc.js'
import { permittedTaskBindingSize } from '../platform-turn-files.js'
import { canonicalManagedConsoleBrowserOrigins } from './managed-console-browser-gateway.js'
import { type OwnerAdapterRpcOperation, parseOwnerAdapterRpcOperation } from '../cli/owner-adapter-rpc.js'

export const MANAGEMENT_BINDING = '__cordisxPluginManagementRequestV1'
export const MANAGEMENT_RECEIVER = '__cordisxPluginManagementReceiveV1'
export const MAX_MANAGEMENT_REQUEST_BYTES = 256 * 1024
// The largest supported operation is an escaped owner document. Task files have a lower, validated limit.
const MAX_ADAPTER_DOCUMENT_REQUEST_BYTES = 2 * 1024 * 1024
const MAX_MANAGEMENT_RESPONSE_BYTES = 8 * 1024 * 1024
// SEP-1865 MCP App HTML resources may be up to 10 MiB raw (up to ~16 MiB JSON-escaped).
const MAX_MCP_APP_MANAGEMENT_RESPONSE_BYTES = 16 * 1024 * 1024

export type PluginManagementRpcOperation =
  | ManagerRendererOperation
  | OwnerAdapterRpcOperation
  | ManagerServiceAuthOperation
  | ManagerChannelCredentialOperation
  | PermissionReviewOperation
  | RendererConfigOperation
  | { readonly kind: 'query' }
  | {
    readonly kind: 'codex'
    readonly operation: string
    readonly input: unknown
    readonly context?: string
    readonly callerThreadId?: string
    readonly callerTurnId?: string
  }
  | { readonly kind: 'model-export'; readonly request: ModelExportRequest }
  | { readonly kind: 'terminal-provider'; readonly request: TerminalProviderRequest }
  | {
    readonly kind: 'channel'
    readonly operation: string
    readonly input: unknown
    readonly context?: string
    readonly callerThreadId?: string
    readonly callerTurnId?: string
    readonly callerProviderId?: string
    readonly callerMessageId?: string
  }
  | { readonly kind: 'refresh-catalog'; readonly sourceUrl?: string }
  | { readonly kind: 'query-catalog'; readonly query?: PluginManagementCatalogQuery }
  | {
    readonly kind: 'plugin-info'
    readonly query: PluginManagementCatalogLookup
  }
  | { readonly kind: 'permission-history'; readonly pluginId: string }
  | { readonly kind: 'plugin-authorization-history'; readonly pluginId: string }
  | {
    readonly kind: 'plugin-review-apply'
    readonly reviewToken: string
    readonly decision: unknown
    readonly proof: unknown
  }
  | { readonly kind: 'plan'; readonly request: PluginManagementRequest }
  | { readonly kind: 'execute'; readonly request: PluginManagementRequest; readonly expectedRevision?: number }
  | {
    readonly kind: 'plugin-operation-submit'
    readonly operationId: string
    readonly executionToken: string
    readonly expectedRevision: number
  }
  | { readonly kind: 'plugin-operation-status'; readonly operationId: string }
  | { readonly kind: 'plugin-operation-review'; readonly operationId: string }
  | { readonly kind: 'migrate-legacy-sources'; readonly input: PluginManagementLegacySourceMigration }

export interface PluginManagementRpcRequest {
  readonly version: 1
  readonly requestId: string
  readonly token: string
  readonly profileId: string
  readonly operation: PluginManagementRpcOperation
}

export interface PluginManagementBridgeHandler {
  readonly token: string
  readonly profileId: string
  readonly generation: string
  readonly service: PluginManagementService
  /** Profile home root used by Desktop CDP to resolve the live Web Manager gateway. */
  readonly homeDir?: string
  /** The independent service coordinates this client through its own lifecycle fleet. */
  readonly ownerCoordinated?: true
}

export interface PluginManagementRpcEndpoint {
  readonly schemaVersion: 1
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly pid: number
  readonly processStartedAt: string
  readonly token: string
  readonly generation: string
  readonly managerConsoleOrigins?: readonly string[]
  readonly mailboxId?: string
  readonly pidNamespace?: string
}

export interface PluginManagementRpcPaths {
  readonly directory: string
  readonly socketDirectory: string
  readonly socket: string
  readonly state: string
}

export interface PluginManagementRpcServer {
  close(): Promise<void>
}

/** Manager observation waits are bounded by the owning renderer session, not the ordinary RPC deadline. */
function managementRpcDeadline(operation: PluginManagementRpcOperation): number {
  // Historical downloads have an inactivity deadline in the Channel owner.
  // Do not cut off a transfer that is still making progress at the RPC layer.
  if (operation.kind === 'channel' && operation.operation === 'resource-refetch') return Infinity
  if (
    operation.kind === 'owner-adapter'
    && (operation.action === 'lifecycle' || operation.action === 'management' || operation.action === 'artifact')
  ) {
    return 180_000
  }
  if (
    operation.kind === 'manager-renderer' && operation.action === 'call'
    && operation.channel === 'plugin-management' && typeof operation.payload === 'string'
    && Buffer.byteLength(operation.payload) <= MAX_MANAGEMENT_REQUEST_BYTES
  ) {
    try {
      const value = JSON.parse(operation.payload) as { operation?: { kind?: unknown; request?: { kind?: unknown } } }
      if (
        value.operation?.kind === 'plugin-review-apply'
        || value.operation?.kind === 'execute' && value.operation.request?.kind === 'plugin-execute-plan'
      ) {
        return 210_000
      }
    } catch { /* Malformed requests retain the ordinary deadline. */ }
  }
  if (
    operation.kind === 'manager-renderer' && operation.action === 'call'
    && operation.channel === 'managed-service-ui' && typeof operation.payload === 'string'
    && Buffer.byteLength(operation.payload) <= MAX_MANAGEMENT_REQUEST_BYTES
  ) {
    try {
      const value = JSON.parse(operation.payload) as { operation?: unknown }
      if (value && ['next', 'pull', 'closed', 'startupNext'].includes(String(value.operation))) {
        return 8 * 60 * 60_000
      }
      if (value?.operation === 'authenticate' || value?.operation === 'logout') return 310_000
    } catch { /* Malformed requests retain the ordinary deadline. */ }
  }
  return operation.kind === 'execute' ? 180_000 : 60_000
}

export function managementMailboxRoot(paths: PluginManagementRpcPaths): string {
  return path.join(paths.socketDirectory, `${path.basename(paths.socket, '.sock')}-mailbox`)
}

export function pluginManagementRpcPaths(homeDir: string, appId: string, profileId: string): PluginManagementRpcPaths {
  const directory = path.join(homeDir, 'run', appId, profileId)
  const scope = createHash('sha256').update(`${path.resolve(homeDir)}\0${appId}\0${profileId}`).digest('hex').slice(
    0,
    24,
  )
  const tempRoot = process.platform === 'android' ? os.tmpdir() : '/tmp'
  const socketDirectory = path.join(
    tempRoot,
    `cordisx-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`,
  )
  return {
    directory,
    socketDirectory,
    socket: path.join(socketDirectory, `management-${scope}.sock`),
    state: path.join(directory, 'management.json'),
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

export function parsePluginManagementRpcRequest(
  value: unknown,
  scope: Pick<PluginManagementBridgeHandler, 'token' | 'profileId'>,
): PluginManagementRpcRequest {
  const request = record(value, 'plugin management request')
  if (request.version !== 1 || request.token !== scope.token || request.profileId !== scope.profileId) {
    throw new Error('plugin management request scope is invalid')
  }
  if (typeof request.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(request.requestId)) {
    throw new Error('plugin management request id is invalid')
  }
  const operation = record(request.operation, 'plugin management operation')
  if (
    ![
      'query',
      'manager-renderer',
      'owner-adapter',
      'manager-service-auth',
      'manager-channel-credentials',
      'plugin-configuration',
      'permission-review-apply',
      'model-export',
      'terminal-provider',
      'channel',
      'codex',
      'refresh-catalog',
      'query-catalog',
      'plugin-info',
      'permission-history',
      'plugin-authorization-history',
      'plugin-review-apply',
      'plan',
      'execute',
      'plugin-operation-submit',
      'plugin-operation-status',
      'plugin-operation-review',
      'migrate-legacy-sources',
    ].includes(String(operation.kind))
  ) throw new Error('plugin management operation is unsupported')
  if (operation.kind === 'manager-renderer') parseManagerRendererOperation(operation)
  if (operation.kind === 'owner-adapter') parseOwnerAdapterRpcOperation(operation)
  if (
    (operation.kind === 'permission-history' || operation.kind === 'plugin-authorization-history')
    && (Object.keys(operation).length !== 2
      || typeof operation.pluginId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(operation.pluginId))
  ) throw new Error('permission history request is invalid')
  if (operation.kind === 'plugin-configuration') parseRendererConfigOperation(operation, scope.profileId)
  if (operation.kind === 'manager-service-auth') parseManagerServiceAuthOperation(operation)
  if (operation.kind === 'manager-channel-credentials') parseManagerChannelCredentialOperation(operation)
  if (operation.kind === 'permission-review-apply') parsePermissionReviewOperation(operation, scope.profileId)
  if (operation.kind === 'terminal-provider') parseTerminalProviderRequest(operation.request)
  if (
    operation.kind === 'plugin-operation-submit' || operation.kind === 'plugin-operation-status'
    || operation.kind === 'plugin-operation-review'
  ) {
    const allowed = operation.kind === 'plugin-operation-submit'
      ? ['kind', 'operationId', 'executionToken', 'expectedRevision']
      : ['kind', 'operationId']
    if (
      Object.keys(operation).length !== allowed.length || Object.keys(operation).some(key => !allowed.includes(key))
      || typeof operation.operationId !== 'string' || !/^plugin-operation-[a-f0-9-]{36}$/u.test(operation.operationId)
      || operation.kind === 'plugin-operation-submit' && (
          typeof operation.executionToken !== 'string'
          || !/^(?:management|renderer-management)-execution-[a-f0-9-]{36}$/u.test(operation.executionToken)
          || !Number.isSafeInteger(operation.expectedRevision) || (operation.expectedRevision as number) < 0
        )
    ) throw new Error('invalid plugin operation request')
  }
  if (
    operation.kind === 'channel' && (typeof operation.operation !== 'string'
      || !/^[a-z][a-z-]{0,48}$/u.test(operation.operation)
      || operation.context !== undefined
        && (typeof operation.context !== 'string' || !/^[a-f0-9]{48}$/u.test(operation.context))
      || [operation.callerThreadId, operation.callerTurnId, operation.callerProviderId, operation.callerMessageId]
        .some(value => value !== undefined && (typeof value !== 'string' || !/^[a-zA-Z0-9._:-]{1,512}$/u.test(value))))
  ) throw new Error('invalid Channel operation')
  if (
    operation.kind === 'codex' && (typeof operation.operation !== 'string'
      || !/^[a-z][a-z:_-]{0,64}$/u.test(operation.operation)
      || operation.context !== undefined
        && (typeof operation.context !== 'string' || !/^[a-f0-9]{48}$/u.test(operation.context))
      || [operation.callerThreadId, operation.callerTurnId].some(value =>
        value !== undefined && (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,512}$/u.test(value))
      ))
  ) throw new Error('invalid Codex operation')
  return request as unknown as PluginManagementRpcRequest
}

export async function handlePluginManagementRpcRequest(
  service: PluginManagementService,
  request: PluginManagementRpcRequest,
  context: { readonly source?: 'web' | 'cli' } = {},
): Promise<unknown> {
  const operation = request.operation
  if (operation.kind === 'manager-renderer') throw new Error('Manager renderer requires the local owner')
  if (operation.kind === 'owner-adapter') throw new Error('Native adapter requires the local owner')
  if (operation.kind === 'manager-service-auth') {
    throw new Error('Local manager authentication requires the lifecycle owner')
  }
  if (operation.kind === 'manager-channel-credentials') {
    throw new Error('Local manager credentials require the service owner')
  }
  if (operation.kind === 'terminal-provider') throw new Error('Terminal providers require the native catalog owner')
  if (operation.kind === 'plugin-configuration') throw new Error('Plugin configuration requires the renderer owner')
  if (operation.kind === 'permission-review-apply') throw new Error('Permission review requires the lifecycle owner')
  if (operation.kind === 'plugin-review-apply') throw new Error('Plugin review requires the admitted renderer owner')
  if (operation.kind === 'plugin-operation-submit') {
    if (!service.submitPluginOperation) throw new Error('Service-owned plugin operations are unavailable')
    return await service.submitPluginOperation(operation, context.source ?? 'cli')
  }
  if (operation.kind === 'plugin-operation-status') {
    if (!service.queryPluginOperation) throw new Error('Service-owned plugin operations are unavailable')
    return await service.queryPluginOperation(operation.operationId)
  }
  if (operation.kind === 'plugin-operation-review') {
    if (!service.queryPluginOperationReview) throw new Error('Service-owned plugin review is unavailable')
    return await service.queryPluginOperationReview(operation.operationId)
  }
  if (operation.kind === 'channel') throw new Error('Channel requires the configured runtime owner')
  if (operation.kind === 'codex') throw new Error('Codex requires the native runtime owner')
  if (operation.kind === 'model-export') throw new Error('Model export requires the native catalog owner')
  if (operation.kind === 'query') return await service.query()
  if (operation.kind === 'refresh-catalog') return await service.refreshCatalog(operation.sourceUrl)
  if (operation.kind === 'query-catalog') return await service.queryCatalog(operation.query)
  if (operation.kind === 'plugin-info') return await service.pluginInfo(operation.query)
  if (operation.kind === 'permission-history') {
    if (!service.permissionHistory) throw new Error('permission history is unavailable')
    return await service.permissionHistory(operation.pluginId)
  }
  if (operation.kind === 'plugin-authorization-history') {
    if (!service.pluginAuthorizationHistory) throw new Error('plugin authorization history is unavailable')
    return await service.pluginAuthorizationHistory(operation.pluginId)
  }
  if (operation.kind === 'plan') return await service.plan(operation.request)
  if (operation.kind === 'execute') return await service.execute(operation.request, operation.expectedRevision)
  return await service.migrateLegacySources(operation.input)
}

function validEndpoint(value: unknown): value is PluginManagementRpcEndpoint {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  try {
    if (item.managerConsoleOrigins !== undefined) canonicalManagedConsoleBrowserOrigins(item.managerConsoleOrigins)
  } catch {
    return false
  }
  return item.schemaVersion === 1
    && typeof item.appId === 'string'
    && typeof item.profileId === 'string'
    && typeof item.configPath === 'string'
    && Number.isSafeInteger(item.pid) && (item.pid as number) > 0
    && typeof item.processStartedAt === 'string'
    && typeof item.token === 'string' && /^[a-f0-9]{64}$/u.test(item.token)
    && typeof item.generation === 'string'
    && (item.mailboxId === undefined || typeof item.mailboxId === 'string' && /^[a-f0-9]{32}$/u.test(item.mailboxId))
    && (item.pidNamespace === undefined
      || typeof item.pidNamespace === 'string' && /^pid:\[\d+\]$/u.test(item.pidNamespace))
}

export async function readPluginManagementRpcEndpoint(
  paths: PluginManagementRpcPaths,
): Promise<PluginManagementRpcEndpoint | undefined> {
  try {
    const value = JSON.parse(await readFile(paths.state, 'utf8')) as unknown
    return validEndpoint(value) ? value : undefined
  } catch {
    return undefined
  }
}

async function publishEndpoint(paths: PluginManagementRpcPaths, endpoint: PluginManagementRpcEndpoint): Promise<void> {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  await chmod(paths.directory, 0o700)
  const temporary = path.join(paths.directory, `.management-${randomBytes(12).toString('hex')}.tmp`)
  await writeFile(temporary, `${JSON.stringify(endpoint)}\n`, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, paths.state)
}

function respond(socket: Socket, value: Record<string, unknown>, maxBytes = MAX_MANAGEMENT_RESPONSE_BYTES): void {
  const payload = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(payload) > maxBytes) {
    socket.end('{"ok":false,"error":"plugin management response is too large"}\n')
    return
  }
  socket.end(payload)
}

export async function startPluginManagementRpcServer(input: {
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly generation: string
  readonly processStartedAt: string
  readonly managerConsoleOrigins?: readonly string[]
  readonly service: PluginManagementService
  readonly modelExport?: (request: ModelExportRequest) => Promise<CliModelExportResult>
  readonly terminalProvider?: (request: TerminalProviderRequest) => Promise<TerminalProviderResult>
  readonly channel?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
  readonly codex?: (operation: string, input: unknown, metadata?: unknown) => Promise<unknown>
  readonly rendererConfiguration?: (operation: RendererConfigOperation) => Promise<RendererConfigResult>
  readonly permissionReview?: (operation: PermissionReviewOperation) => Promise<unknown>
  readonly managerServiceAuth?: (operation: ManagerServiceAuthOperation) => Promise<unknown>
  readonly managerChannelCredentials?: (operation: ManagerChannelCredentialOperation) => Promise<unknown>
  readonly managerRenderer?: (operation: ManagerRendererOperation) => Promise<unknown>
  readonly ownerAdapter?: (operation: OwnerAdapterRpcOperation) => Promise<unknown>
  readonly sandboxMailbox?: boolean
}): Promise<PluginManagementRpcServer> {
  if (input.managerConsoleOrigins !== undefined) canonicalManagedConsoleBrowserOrigins(input.managerConsoleOrigins)
  const paths = pluginManagementRpcPaths(input.homeDir, input.appId, input.profileId)
  const token = randomBytes(32).toString('hex')
  await mkdir(paths.directory, { recursive: true, mode: 0o700 })
  await mkdir(paths.socketDirectory, { recursive: true, mode: 0o700 })
  const socketDirHandle = await open(
    paths.socketDirectory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  )
  try {
    await socketDirHandle.chmod(0o700)
  } finally {
    await socketDirHandle.close()
  }
  await rm(paths.socket, { force: true })
  const dispatch = async (parsed: unknown, wireBytes = 0): Promise<unknown> => {
    const request = parsePluginManagementRpcRequest(parsed, { token, profileId: input.profileId })
    if (wireBytes > MAX_MANAGEMENT_REQUEST_BYTES) {
      const op = request.operation
      const document = op.kind === 'owner-adapter' && op.action === 'document'
      const tasks = (op.kind === 'manager-renderer' && op.action === 'call' && op.channel === 'platform-tasks')
        || (op.kind === 'owner-adapter' && op.action === 'platform-tasks')
      if (
        !document && !(tasks && typeof op.payload === 'string'
          && permittedTaskBindingSize(op.payload, wireBytes, MAX_MANAGEMENT_REQUEST_BYTES))
      ) {
        throw new Error('plugin management request exceeds maximum size')
      }
    }
    return request.operation.kind === 'manager-renderer'
      ? await (input.managerRenderer?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable' }))
      : request.operation.kind === 'owner-adapter'
      ? await (input.ownerAdapter?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable' }))
      : request.operation.kind === 'manager-channel-credentials'
      ? await (input.managerChannelCredentials?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable', code: 'CHANNEL_OWNER_UNAVAILABLE' }))
      : request.operation.kind === 'manager-service-auth'
      ? await (input.managerServiceAuth?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable', code: 'OWNER_UNAVAILABLE' }))
      : request.operation.kind === 'permission-review-apply'
      ? await (input.permissionReview?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable', reason: 'lifecycle-unavailable' }))
      : request.operation.kind === 'plugin-configuration'
      ? await (input.rendererConfiguration?.(request.operation)
        ?? Promise.resolve({ status: 'unavailable', reason: 'renderer-unavailable' }))
      : request.operation.kind === 'codex'
      ? await (input.codex?.(request.operation.operation, request.operation.input, {
        ...(request.operation.context ? { 'cordisx/channelContext': request.operation.context } : {}),
        ...(request.operation.callerThreadId ? { 'openai/threadId': request.operation.callerThreadId } : {}),
        ...(request.operation.callerTurnId ? { 'openai/turnId': request.operation.callerTurnId } : {}),
        'openai/toolCallId': request.requestId,
      }) ?? Promise.resolve({ status: 'unavailable', code: 'CODEX_RUNTIME_UNAVAILABLE' }))
      : request.operation.kind === 'channel'
      ? await (input.channel?.(
        request.operation.operation,
        request.operation.input,
        request.operation.context || request.operation.callerThreadId || request.operation.callerTurnId
          || request.operation.callerProviderId || request.operation.callerMessageId
          ? {
            ...(request.operation.context ? { 'cordisx/channelContext': request.operation.context } : {}),
            ...(request.operation.callerThreadId
              ? { 'openai/threadId': request.operation.callerThreadId }
              : {}),
            ...(request.operation.callerTurnId
              ? { 'openai/turnId': request.operation.callerTurnId }
              : {}),
            ...(request.operation.callerProviderId
              ? { 'cordisx/providerId': request.operation.callerProviderId }
              : {}),
            ...(request.operation.callerMessageId
              ? { 'cordisx/messageId': request.operation.callerMessageId }
              : {}),
          }
          : undefined,
      )
        ?? Promise.resolve({ status: 'unavailable', code: 'CHANNEL_NOT_CONFIGURED' }))
      : request.operation.kind === 'terminal-provider'
      ? await (input.terminalProvider?.(request.operation.request)
        ?? Promise.reject(new Error('Terminal provider unavailable; update the running CordisX Host')))
      : request.operation.kind === 'model-export'
      ? await (input.modelExport?.(request.operation.request)
        ?? Promise.reject(
          new Error('Model export unavailable; this runtime needs compatible native catalog support'),
        ))
      : await handlePluginManagementRpcRequest(input.service, request)
  }
  const sockets = new Set<Socket>()
  const server: Server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    let payload = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      payload += chunk
      if (Buffer.byteLength(payload) > MAX_ADAPTER_DOCUMENT_REQUEST_BYTES) return socket.destroy()
      const newline = payload.indexOf('\n')
      if (newline < 0) return
      const line = payload.slice(0, newline)
      payload = ''
      void (async () => {
        let requestId = 'invalid'
        try {
          const parsed = JSON.parse(line) as {
            requestId?: unknown
            operation?: { kind?: unknown; action?: unknown; channel?: unknown }
          }
          if (typeof parsed.requestId === 'string') requestId = parsed.requestId
          const maxResponseBytes = parsed.operation?.kind === 'manager-renderer' && parsed.operation?.action === 'call'
              && parsed.operation?.channel === 'platform-mcp-apps'
            ? MAX_MCP_APP_MANAGEMENT_RESPONSE_BYTES
            : MAX_MANAGEMENT_RESPONSE_BYTES
          respond(
            socket,
            { requestId, ok: true, value: await dispatch(parsed, Buffer.byteLength(line)) },
            maxResponseBytes,
          )
        } catch (error) {
          respond(socket, {
            requestId,
            ok: false,
            error: error instanceof Error ? error.message : 'plugin management request was rejected',
          })
        }
      })()
    })
  })
  const mailboxRoot = managementMailboxRoot(paths)
  let mailboxParent: Awaited<ReturnType<typeof open>> | undefined
  if (input.sandboxMailbox && process.platform === 'linux') {
    const socketDirectory = await open(
      paths.socketDirectory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      const anchoredRoot = `/proc/self/fd/${socketDirectory.fd}/${path.basename(mailboxRoot)}`
      await mkdir(anchoredRoot, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      })
      mailboxParent = await open(anchoredRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      await mailboxParent.chmod(0o700)
    } catch (error) {
      await mailboxParent?.close().catch(() => undefined)
      throw error
    } finally {
      await socketDirectory.close()
    }
  } else if (input.sandboxMailbox) {
    await mkdir(mailboxRoot, { recursive: true, mode: 0o700 })
    await chmod(mailboxRoot, 0o700)
  }
  const mailboxId = input.sandboxMailbox ? randomBytes(16).toString('hex') : undefined
  const mailbox = mailboxId
    ? await startManagementMailbox({
      directory: managementMailboxPath(mailboxRoot, mailboxId),
      token,
      ...(mailboxParent ? { parentHandle: mailboxParent } : {}),
      dispatch: async parsed => {
        const request = parsePluginManagementRpcRequest(parsed, { token, profileId: input.profileId })
        const operation = request.operation
        // A process in the sandbox is never a local administrator merely because it can
        // read the endpoint. The live Channel source token remains mandatory.
        if (operation.kind !== 'channel' && operation.kind !== 'codex' || !operation.context) {
          throw new Error('CHANNEL_CONTEXT_REQUIRED')
        }
        if (operation.kind === 'channel' && operation.operation.startsWith('admin-')) {
          throw new Error('LOCAL_USER_REQUIRED')
        }
        if (
          operation.kind === 'codex' && ![
            'capabilities',
            'list',
            'select',
            'execution:execution-settings',
            'execution:execution-settings-set',
            'configuration:fast',
            'configuration:fast-set',
            'configuration:project',
            'configuration:project-set',
          ].includes(operation.operation)
        ) throw new Error('LOCAL_USER_REQUIRED')
        return dispatch(parsed)
      },
    })
    : undefined
  const pidNamespace = process.platform === 'linux'
    ? await readlink('/proc/self/ns/pid').catch(() => undefined)
    : undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(paths.socket, () => resolve())
    })
    await chmod(paths.socket, 0o600)
    await publishEndpoint(paths, {
      schemaVersion: 1,
      appId: input.appId,
      profileId: input.profileId,
      configPath: path.resolve(input.configPath),
      pid: process.pid,
      processStartedAt: input.processStartedAt,
      token,
      generation: input.generation,
      ...(input.managerConsoleOrigins === undefined ? {} : { managerConsoleOrigins: input.managerConsoleOrigins }),
      ...(mailboxId ? { mailboxId } : {}),
      ...(mailboxId && pidNamespace ? { pidNamespace } : {}),
    })
  } catch (error) {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await Promise.allSettled([mailbox?.close(), rm(paths.socket, { force: true }), rm(paths.state, { force: true })])
    throw error
  }
  return {
    async close(): Promise<void> {
      await mailbox?.close()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
      const current = await readPluginManagementRpcEndpoint(paths)
      if (current?.token === token) await rm(paths.state, { force: true })
      await rm(paths.socket, { force: true })
    },
  }
}

export async function requestPluginManagementRpc(
  paths: PluginManagementRpcPaths,
  endpoint: PluginManagementRpcEndpoint,
  operation: PluginManagementRpcOperation,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<unknown> {
  if (options.signal?.aborted) throw new Error('MANAGER_SESSION_REVOKED')
  const requestId = `management-${randomBytes(12).toString('hex')}`
  return await new Promise((resolve, reject) => {
    const socket = connect(paths.socket)
    let response = ''
    let settled = false
    const settle = (operation: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      operation()
    }
    const normalDeadline = managementRpcDeadline(operation)
    const deadline = options.timeoutMs === undefined || !Number.isFinite(options.timeoutMs)
      ? normalDeadline
      : Math.max(1, Math.min(normalDeadline, options.timeoutMs))
    const timer = Number.isFinite(deadline)
      ? setTimeout(() => socket.destroy(new Error('plugin management request timed out')), deadline)
      : undefined
    const abort = () => socket.destroy(new Error('MANAGER_SESSION_REVOKED'))
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    socket.setEncoding('utf8')
    socket.once('error', error => settle(() => reject(error)))
    const maxResponseBytes = operation.kind === 'manager-renderer' && operation.action === 'call'
        && operation.channel === 'platform-mcp-apps'
      ? MAX_MCP_APP_MANAGEMENT_RESPONSE_BYTES
      : MAX_MANAGEMENT_RESPONSE_BYTES
    socket.on('data', chunk => {
      response += chunk
      if (Buffer.byteLength(response) > maxResponseBytes) {
        socket.destroy(new Error('plugin management response is too large'))
      }
    })
    socket.once('end', () => {
      try {
        const value = JSON.parse(response.trim()) as {
          readonly ok?: unknown
          readonly value?: unknown
          readonly error?: unknown
        }
        if (value.ok === true) settle(() => resolve(value.value))
        else {settle(() =>
            reject(new Error(typeof value.error === 'string' ? value.error : 'plugin management request failed'))
          )}
      } catch (error) {
        settle(() => reject(error))
      }
    })
    socket.once('connect', () => {
      if (options.signal?.aborted) return abort()
      socket.write(`${
        JSON.stringify({
          version: 1,
          requestId,
          token: endpoint.token,
          profileId: endpoint.profileId,
          operation,
        })
      }\n`)
    })
  })
}

/** Only an explicitly recorded, different Linux PID namespace permits the mailbox path. */
export async function usesNamespacedManagementRpc(endpoint: PluginManagementRpcEndpoint): Promise<boolean> {
  if (!endpoint.mailboxId || !endpoint.pidNamespace || process.platform !== 'linux') return false
  const current = await readlink('/proc/self/ns/pid').catch(() => undefined)
  return current !== undefined && current !== endpoint.pidNamespace
}

/** Host identity may be invisible only when the endpoint proves a different Linux PID namespace. */
export async function requestNamespacedManagementRpc(
  paths: PluginManagementRpcPaths,
  endpoint: PluginManagementRpcEndpoint,
  operation: PluginManagementRpcOperation,
): Promise<unknown> {
  if (!endpoint.mailboxId || !await usesNamespacedManagementRpc(endpoint)) throw new Error('MAILBOX_UNAVAILABLE')
  return requestManagementMailbox({
    directory: managementMailboxPath(managementMailboxRoot(paths), endpoint.mailboxId),
    token: endpoint.token,
    ...(operation.kind === 'channel' && operation.operation === 'resource-refetch'
      ? { timeoutMs: Infinity }
      : {}),
    value: {
      version: 1,
      requestId: `management-${randomBytes(12).toString('hex')}`,
      token: endpoint.token,
      profileId: endpoint.profileId,
      operation,
    },
  })
}

export function managementMutationOperation(
  request: PluginManagementConfigRequest,
  expectedRevision: number,
): PluginManagementRpcOperation {
  return { kind: 'execute', request, expectedRevision }
}

export interface PluginManagementSnapshotEvent {
  readonly version: 1
  readonly kind: 'snapshot'
  readonly profileId: string
  readonly generation: string
  readonly snapshot: PluginManagementSnapshot
}
