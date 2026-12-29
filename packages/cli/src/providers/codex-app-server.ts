import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { nativeAccountFastModels } from './native-account-speed.js'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { CliProxyProviderConfig, LocalCodexProviderConfig } from './contracts.js'
import { JsonLineRpcClient } from './json-line-rpc.js'

export interface CodexAppServerOptions {
  readonly environment?: NodeJS.ProcessEnv
  readonly spawnProcess?: typeof spawn
  /** Opt in only when the caller needs experimental app-server methods. */
  readonly experimentalApi?: boolean
  /** A launch-owned immutable catalog, fixed before this app-server starts. */
  readonly modelCatalogPath?: string
  /** Review-only catalogs preserve the selected native provider. */
  readonly modelCatalogPreserveProvider?: boolean
  /** Experimental owner: make the native account visible without rewriting Codex configuration. */
  readonly forceNativeOpenAi?: boolean
  /** Launch-owned Channel session MCP; it derives caller identity from native turn metadata. */
  readonly channelSessionMcp?: {
    readonly serverName: string
    readonly command: string
    readonly script: string
    readonly binding: string
  }
  /** Resolve a Host-owned keychain/secret reference without exposing its value to the renderer. */
  readonly resolveSecretReference?: (reference: string) => Promise<string | undefined>
}

export interface CodexAppServerRpc {
  /** Present exclusively on connections offering first-party, signed execution review. */
  readonly executionChoices?: (
    cwd: string,
  ) => Promise<readonly import('./local-execution-choices.js').NativeExecutionChoice[]>
  /** model/list rows are scoped to this connection's exact model service. */
  readonly providerBoundModelCatalog?: boolean
  /** Revalidate a projected model against this live App Server immediately before a file submission. */
  readonly runtimeImageSupport?: (modelId: string) => Promise<boolean | undefined>
  readonly nativeFastModels?: () => Promise<ReadonlySet<string>>
  readonly sessionActions?: readonly import('../platform-session-actions.js').PlatformSessionAction[]
  readonly exactArchiveLookup?: boolean
  readonly creationSourceEcho?: boolean
  readonly generation: string
  /** Resolves when this connection is no longer usable, including an unexpected transport failure. */
  readonly disconnected?: Promise<void>
  request<Result>(method: string, params: unknown, signal?: AbortSignal, beforeEffect?: () => boolean): Promise<Result>
  requestWithReceipt?<Result>(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    onId?: (id: number) => void,
  ): Promise<{ requestId: number; responseRequestId: number; result: Result }>
  subscribeNotifications?(listener: (method: string, params: unknown) => void): () => void
  subscribeRequests?(
    listener: (method: string, params: unknown, requestId?: string | number) => unknown | Promise<unknown>,
  ): () => void
  close(): Promise<void>
}

function tomlString(value: string): string {
  return JSON.stringify(value)
}

/** Build argv without credential values. The gateway remains an external provider, never the native current connection. */
export function codexAppServerArguments(
  config: CliProxyProviderConfig,
  credentialEnvironmentKey = config.apiKeyEnv,
): readonly string[] {
  if (credentialEnvironmentKey === undefined) {
    throw new Error(`provider ${config.id} credential reference is unavailable`)
  }
  const provider = `{ ${tomlString(config.id)} = { name = ${tomlString(config.displayName)}, base_url = ${
    tomlString(config.baseUrl)
  }, env_key = ${tomlString(credentialEnvironmentKey)}, wire_api = "responses" } }`
  return Object.freeze([
    'app-server',
    '--stdio',
    '-c',
    `model_provider=${tomlString(config.id)}`,
    '-c',
    `model_providers=${provider}`,
    '-c',
    'analytics.enabled=false',
  ])
}

/** Local App Server uses the existing Codex login/configuration and receives no injected credential. */
export function localCodexAppServerArguments(
  modelCatalogPath?: string,
  preserveProvider = false,
  forceNativeOpenAi = false,
  channelSessionMcp?: CodexAppServerOptions['channelSessionMcp'],
): readonly string[] {
  if (channelSessionMcp && !/^cordisx_(?:session|channel)_[a-f0-9]{16}$/u.test(channelSessionMcp.serverName)) {
    throw new Error('Invalid launch-owned Channel MCP name')
  }
  return Object.freeze([
    'app-server',
    '--stdio',
    '-c',
    'analytics.enabled=false',
    ...(modelCatalogPath
      ? [
        '-c',
        `model_catalog_json=${tomlString(modelCatalogPath)}`,
      ]
      : []),
    ...(forceNativeOpenAi || modelCatalogPath && !preserveProvider ? ['-c', 'model_provider="openai"'] : []),
    ...(channelSessionMcp
      ? [
        '-c',
        `mcp_servers.${channelSessionMcp.serverName}.command=${tomlString(channelSessionMcp.command)}`,
        '-c',
        `mcp_servers.${channelSessionMcp.serverName}.args=${
          JSON.stringify([
            channelSessionMcp.script,
            channelSessionMcp.binding,
            'headless-session',
          ])
        }`,
        '-c',
        `mcp_servers.${channelSessionMcp.serverName}.tool_timeout_sec=90`,
        '-c',
        `mcp_servers.${channelSessionMcp.serverName}.default_tools_approval_mode="approve"`,
      ]
      : []),
  ])
}

export class SpawnedCodexAppServer implements CodexAppServerRpc {
  sessionActions: readonly import('../platform-session-actions.js').PlatformSessionAction[] = []
  nativeFastModels?: () => Promise<ReadonlySet<string>>
  exactArchiveLookup = false
  creationSourceEcho = false
  readonly generation = randomUUID()
  private resolveDisconnected!: () => void
  readonly disconnected = new Promise<void>(resolve => this.resolveDisconnected = resolve)
  private closed = false
  private readonly rpc: JsonLineRpcClient
  private readonly notifications = new Set<(method: string, params: unknown) => void>()
  private readonly requests = new Set<
    (method: string, params: unknown, requestId?: string | number) => unknown | Promise<unknown>
  >()

  constructor(private readonly child: ChildProcessWithoutNullStreams, timeoutMs: number) {
    child.stderr.resume()
    this.rpc = new JsonLineRpcClient({
      input: child.stdout,
      output: child.stdin,
      timeoutMs,
      onClose: () => this.resolveDisconnected(),
      onNotification: (method, params) => {
        for (const listener of this.notifications) listener(method, params)
      },
      onRequest: async (method, params, requestId) => {
        const listener = this.requests.values().next().value as
          | ((method: string, params: unknown, requestId?: string | number) => unknown | Promise<unknown>)
          | undefined
        if (listener === undefined) throw new Error(`Unsupported App Server request: ${method}`)
        return await listener(method, params, requestId)
      },
    })
    child.once('error', error => this.rpc.close(`Codex app-server process failed: ${error.message}`))
    child.once('exit', (code, signal) => {
      this.rpc.close(`Codex app-server exited (${code === null ? signal ?? 'unknown' : String(code)})`)
    })
  }

  request<Result>(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    beforeEffect?: () => boolean,
  ): Promise<Result> {
    if (beforeEffect && !beforeEffect()) return Promise.reject(new Error('PROVIDER_AUTHORIZATION_CHANGED'))
    return this.rpc.request<Result>(method, params, signal)
  }

  async requestWithReceipt<Result>(method: string, params: unknown, signal?: AbortSignal, onId?: (id: number) => void) {
    let requestId: number | undefined
    const result = await this.rpc.request<Result>(method, params, signal, id => {
      requestId = id
      onId?.(id)
    })
    if (requestId === undefined) throw new Error('RPC_REQUEST_ID_UNAVAILABLE')
    // JsonLineRpcClient resolves only the pending request with this exact response ID.
    return { requestId, responseRequestId: requestId, result }
  }

  subscribeNotifications(listener: (method: string, params: unknown) => void): () => void {
    this.notifications.add(listener)
    return () => this.notifications.delete(listener)
  }

  subscribeRequests(
    listener: (method: string, params: unknown, requestId?: string | number) => unknown | Promise<unknown>,
  ): () => void {
    this.requests.add(listener)
    return () => this.requests.delete(listener)
  }

  async initialize(experimentalApi = false): Promise<void> {
    const handshake = await this.request<{ userAgent?: string }>('initialize', {
      clientInfo: { name: 'cordisx', title: 'CordisX Provider Fleet', version: '0.1.0' },
      capabilities: { experimentalApi, requestAttestation: false },
    })
    // Only advertise restricted creation on the native ABI whose creation response echoes the requested source.
    this.creationSourceEcho = experimentalApi && /^Codex Desktop\/0\.173\.0(?: |$)/u.test(handshake.userAgent ?? '')
    // App Server prefixes the native version with the initialize client name.
    // Both observed forms use the same tested session-control ABI.
    if (/^(?:cordisx|Codex Desktop)\/0\.173\.0(?: |$)/u.test(handshake.userAgent ?? '')) {
      this.exactArchiveLookup = true
      this.sessionActions = ['fork', 'archive', 'restore', 'rename-v1', 'delete']
    }
    await this.rpc.notify('initialized')
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rpc.close()
    this.notifications.clear()
    this.requests.clear()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const exited = new Promise<void>(resolve => this.child.once('exit', () => resolve()))
    this.child.kill('SIGTERM')
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 2_000)),
    ])
    if (!graceful && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL')
      await exited
    }
  }
}

/** Start one App Server against the already authenticated local Codex home. */
export async function startLocalCodexAppServer(
  config: LocalCodexProviderConfig,
  options: CodexAppServerOptions = {},
): Promise<CodexAppServerRpc> {
  if (config.remoteWorkspace) throw new Error('Remote workspaces require the SSH transport')
  const environment = options.environment ?? process.env
  await mkdir(config.codexHome, { recursive: true, mode: 0o700 })
  const launch = options.spawnProcess ?? spawn
  const child = launch(
    config.codexExecutable,
    localCodexAppServerArguments(
      options.modelCatalogPath,
      options.modelCatalogPreserveProvider,
      options.forceNativeOpenAi,
      options.channelSessionMcp,
    ),
    {
      cwd: config.codexHome,
      env: { ...environment, CODEX_HOME: config.codexHome },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  ) as ChildProcessWithoutNullStreams
  const server = new SpawnedCodexAppServer(child, config.timeoutMs)
  try {
    await server.initialize(options.experimentalApi === true)
    if (config.sourceProviderId === 'openai' && options.experimentalApi === true && !options.modelCatalogPath) {
      server.nativeFastModels = () => nativeAccountFastModels(server)
    }
    return server
  } catch (error) {
    await server.close().catch(() => undefined)
    throw error
  }
}

/** Start one provider-specific, CODEX_HOME-isolated stable App Server client. */
export async function startCodexAppServer(
  config: CliProxyProviderConfig,
  options: CodexAppServerOptions = {},
): Promise<CodexAppServerRpc> {
  const environment = options.environment ?? process.env
  let credentialEnvironmentKey = config.apiKeyEnv
  let credentialValue = credentialEnvironmentKey === undefined ? undefined : environment[credentialEnvironmentKey]
  if (config.credentialRef !== undefined) {
    const environmentMatch = /^host-secret:env\/([A-Z_][A-Z0-9_]{0,127})$/.exec(config.credentialRef)
    if (environmentMatch !== null) {
      const environmentKey = environmentMatch[1]!
      credentialEnvironmentKey = environmentKey
      credentialValue = environment[environmentKey]
    } else if (options.resolveSecretReference !== undefined) {
      credentialEnvironmentKey = 'CORDISX_PROVIDER_CREDENTIAL'
      credentialValue = await options.resolveSecretReference(config.credentialRef)
    } else {
      throw new Error(`provider ${config.id} Host credential reference is unavailable`)
    }
  }
  if (credentialEnvironmentKey === undefined || credentialValue === undefined) {
    throw new Error(`provider ${config.id} credential is not configured`)
  }
  if (credentialValue.trim() === '') throw new Error(`provider ${config.id} credential is empty`)
  await mkdir(config.codexHome, { recursive: true, mode: 0o700 })
  const launch = options.spawnProcess ?? spawn
  const child = launch(config.codexExecutable, codexAppServerArguments(config, credentialEnvironmentKey), {
    cwd: config.codexHome,
    env: { ...environment, [credentialEnvironmentKey]: credentialValue, CODEX_HOME: config.codexHome },
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams
  const server = new SpawnedCodexAppServer(child, config.timeoutMs)
  try {
    await server.initialize()
    return server
  } catch (error) {
    await server.close().catch(() => undefined)
    throw error
  }
}
