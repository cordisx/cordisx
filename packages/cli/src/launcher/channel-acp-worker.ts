import os from 'node:os'
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkTerminalClient } from '../cli/terminal-client-check.js'
import { assertAgyGatewayPolicy } from '../cli/terminal-agy-policy.js'
import { prepareAgyAcpGatewayAuth } from '../cli/terminal-agy-acp-auth.js'
import { prepareDshTerminalService } from '../cli/terminal-dsh-service.js'
import { prepareSharedTerminalService } from '../cli/terminal-shared-service.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import type { HomeConfig } from '../config/home-config.js'
import { AcpTransport, type AcpTransportHandlers } from './acp-transport.js'
import { channelAcpMcp } from './channel-acp-mcp.js'
import { channelAcpEnvironment } from './channel-acp-environment.js'
import { startAgyAcpGatewayRelay } from './agy-acp-gateway-relay.js'
import { startChannelClaudeRoute } from './channel-claude-route.js'
import type { ChannelExternalRuntime } from './channel-external-records.js'
import { applyChannelAcpEffort, type ChannelAcpEffort } from './channel-acp-effort.js'
import type { McpServer } from '@agentclientprotocol/sdk'
import { AGY_NATIVE_PROVIDER, agyNativeEnvironment } from './channel-agy-native.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function modelOption(options: unknown, runtime: ChannelExternalRuntime, route: string | undefined, model: string) {
  if (!Array.isArray(options)) throw new Error('ACP_MODEL_READBACK_UNAVAILABLE')
  const selector = options.map(object).find(option => option.id === 'model' && option.type === 'select')
  if (!selector || !Array.isArray(selector.options) || typeof selector.currentValue !== 'string') {
    throw new Error('ACP_MODEL_READBACK_UNAVAILABLE')
  }
  const candidates: string[] = []
  for (const item of selector.options.map(object)) {
    if ((runtime === 'agy' || runtime === 'claude-code') && item.value === model) candidates.push(model)
    if (runtime === 'dsh' && item.group === route && Array.isArray(item.options)) {
      for (const option of item.options.map(object)) {
        if (option.name === model && typeof option.value === 'string') candidates.push(option.value)
      }
    }
  }
  if (candidates.length !== 1) throw new Error('ACP_MODEL_NOT_ADVERTISED')
  return { current: selector.currentValue, desired: candidates[0]! }
}

/** Owns one selected service and an ACP process; it never modifies the native user's settings. */
export class ChannelAcpWorker {
  private constructor(
    readonly runtime: ChannelExternalRuntime,
    readonly transport: AcpTransport,
    private readonly route: string | undefined,
    private readonly model: string,
    private readonly effort: ChannelAcpEffort | undefined,
    private readonly capabilities: Record<string, unknown>,
    private readonly mcpServers: Awaited<ReturnType<typeof channelAcpMcp>>,
    private readonly cleanup: () => Promise<void>,
    private readonly isolatedPlatform = false,
    private readonly historyOnly = false,
    private readonly nativeAgy = false,
  ) {}

  static async start(input: {
    readonly runtime: ChannelExternalRuntime
    readonly config: HomeConfig
    readonly providerId: string
    readonly model: string
    readonly effort?: ChannelAcpEffort
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly handlers: AcpTransportHandlers
    readonly isolatedPlatform?: boolean
    readonly agySkipPermissions?: boolean
    readonly agyAppDataDir?: string
    readonly previousSelection?: { readonly providerId: string; readonly model: string }
    readonly additionalMcp?: McpServer
    readonly continuationPolicy?: 'claude-history-only/v1'
    readonly continuationEgressCurrent?: () => Promise<boolean>
    readonly preparationProgress?: (phase: 'route' | 'initialize') => void
  }) {
    const historyOnly = input.continuationPolicy === 'claude-history-only/v1'
    if (
      historyOnly && (input.runtime !== 'claude-code' || !input.isolatedPlatform
        || input.additionalMcp?.name !== 'cordisx-continuation' || !input.continuationEgressCurrent)
    ) {
      throw new Error('CONTINUATION_POLICY_UNAVAILABLE')
    }
    const nativeAgy = input.runtime === 'agy' && input.providerId === AGY_NATIVE_PROVIDER
    const selected = nativeAgy ? undefined : prepareSharedTerminalService(
      input.config,
      input.runtime,
      input.providerId,
      input.model,
      input.env,
      'acp',
    )
    if (!nativeAgy && !selected) throw new Error('MODEL_SERVICE_UNAVAILABLE')
    const service = input.config.providers.find(item => item.kind === 'model-service' && item.id === input.providerId)
    if (!nativeAgy && (!service || service.kind !== 'model-service')) throw new Error('MODEL_SERVICE_UNAVAILABLE')
    const env = nativeAgy
      ? agyNativeEnvironment(mergeHomeEnvironment(input.env, input.config.environmentVariables))
      : channelAcpEnvironment(selected!.environment, input.runtime, service!.apiKeyEnv)
    let claudeRoute: { baseUrl: string; key: string } | undefined
    if (input.runtime === 'claude-code') {
      const key = selected!.environment.ANTHROPIC_AUTH_TOKEN
      if (
        !service || service.kind !== 'model-service' || !key || /[\r\n\0]/u.test(key)
        || ['PATH', 'HOME'].includes(service.apiKeyEnv)
      ) {
        throw new Error('MODEL_SERVICE_UNAVAILABLE')
      }
      claudeRoute = { baseUrl: selected!.environment.ANTHROPIC_BASE_URL ?? service.baseUrl, key }
      delete env[service.apiKeyEnv]
      for (
        const name of [
          'ANTHROPIC_BASE_URL',
          'ANTHROPIC_AUTH_TOKEN',
          'ANTHROPIC_API_KEY',
          'ANTHROPIC_CUSTOM_HEADERS',
          'CLAUDE_CODE_OAUTH_TOKEN',
          'CLAUDE_CODE_EXECUTABLE',
          'CLAUDE_AGENT_LOGS',
          'CLAUDECODE',
          'CLAUDE_CODE_SESSION_ID',
          'CLAUDE_CODE_PLUGIN_DIRS',
          'CLAUDE_CODE_USE_BEDROCK',
          'CLAUDE_CODE_USE_VERTEX',
        ]
      ) delete env[name]
      env.ANTHROPIC_MODEL = input.model
      env.ANTHROPIC_CUSTOM_MODEL_OPTION = input.model
      env.CLAUDE_AGENT_ACP_PROTOCOL = 'v1'
      if (historyOnly) {
        env.ENABLE_TOOL_SEARCH = 'false'
        env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'
      }
    }
    if (input.runtime === 'agy' && !nativeAgy) {
      await assertAgyGatewayPolicy({
        platform: process.platform,
        homeDir: env.HOME ?? os.homedir(),
        env,
        surface: 'acp',
      })
    }
    let executable: string
    try {
      executable = await checkTerminalClient(input.runtime === 'claude-code' ? 'claude-agent-acp' : input.runtime, {
        cwd: input.cwd,
        env,
        client: input.runtime,
        ...(input.runtime === 'agy' && !nativeAgy
          ? { requireAgyAcpGateway: true }
          : input.runtime === 'dsh'
          ? { requireDshProjection: true }
          : {}),
      })
    } catch {
      throw new Error(
        input.runtime === 'claude-code'
          ? 'CLAUDE_ACP_ADAPTER_UNAVAILABLE'
          : input.runtime === 'agy'
          ? 'AGY_ACP_UNAVAILABLE'
          : 'DSH_ACP_UNAVAILABLE',
      )
    }
    if (claudeRoute) {
      let status: string
      try {
        const result = await promisify(execFile)(process.execPath, [
          fileURLToPath(new URL('../../assets/launcher/channel-claude-policy.mjs', import.meta.url)),
          await realpath(executable),
          input.cwd,
        ], { cwd: input.cwd, env, timeout: 10_000, maxBuffer: 1024, encoding: 'utf8' })
        status = result.stdout
      } catch {
        throw new Error('CLAUDE_ACP_MANAGED_POLICY_UNAVAILABLE')
      }
      if (status === 'conflict') throw new Error('CLAUDE_ACP_MANAGED_POLICY_CONFLICT')
      if (status !== 'safe') throw new Error('CLAUDE_ACP_MANAGED_POLICY_UNAVAILABLE')
    }
    let dsh: Awaited<ReturnType<typeof prepareDshTerminalService>> | undefined
    let auth: Awaited<ReturnType<typeof prepareAgyAcpGatewayAuth>> | undefined
    let agyRelay: Awaited<ReturnType<typeof startAgyAcpGatewayRelay>> | undefined
    let relay: Awaited<ReturnType<typeof startChannelClaudeRoute>> | undefined
    const dshRelays: Awaited<ReturnType<typeof startChannelClaudeRoute>>[] = []
    const cleanup = async () => {
      await dsh?.close()
      await auth?.close()
      await agyRelay?.close()
      await relay?.close()
      for (const route of dshRelays.splice(0)) await route.close()
    }
    try {
      if (input.runtime === 'dsh') {
        if (!selected?.dsh) throw new Error('MODEL_SERVICE_UNAVAILABLE')
        const previous = input.previousSelection
          ? prepareSharedTerminalService(
            input.config,
            'dsh',
            input.previousSelection.providerId,
            input.previousSelection.model,
            input.env,
            'acp',
          )
          : undefined
        if (input.previousSelection && !previous?.dsh) throw new Error('PREVIOUS_MODEL_SERVICE_UNAVAILABLE')
        if (previous?.dsh) env.CORDISX_DSH_PREVIOUS_KEY = previous.environment.CORDISX_DSH_SERVICE_KEY
        const scopedDsh = async (
          service: NonNullable<typeof selected.dsh>,
          key: string | undefined,
        ) => {
          if (!service.headers || !Object.keys(service.headers).length) return service
          if (!key) throw new Error('MODEL_SERVICE_UNAVAILABLE')
          const route = await startChannelClaudeRoute(service.baseUrl, key, service.headers)
          dshRelays.push(route)
          return { ...service, baseUrl: route.baseUrl }
        }
        const activeDsh = await scopedDsh(selected.dsh, selected.environment.CORDISX_DSH_SERVICE_KEY)
        const previousDsh = previous?.dsh
          ? await scopedDsh(previous.dsh, previous.environment.CORDISX_DSH_SERVICE_KEY)
          : undefined
        dsh = await prepareDshTerminalService(
          activeDsh,
          'acp',
          previousDsh
            ? { service: previousDsh, keyEnv: 'CORDISX_DSH_PREVIOUS_KEY' }
            : undefined,
        )
      } else if (input.runtime === 'agy' && !nativeAgy) {
        if (!selected?.agyAcp) throw new Error('MODEL_SERVICE_UNAVAILABLE')
        const allowedModels = [input.model]
        if (input.previousSelection && input.previousSelection.model !== input.model) {
          if (input.previousSelection.model.includes(',')) throw new Error('ACP_PREVIOUS_MODEL_UNAVAILABLE')
          env.AGY_LLM_GATEWAY_MODELS = `${input.previousSelection.model},${input.model}`
          if (input.previousSelection.providerId === input.providerId) {
            allowedModels.push(input.previousSelection.model)
          }
        }
        if (selected.agyAcp.needsRelay || (input.effort !== undefined && input.effort !== 'inherit')) {
          agyRelay = await startAgyAcpGatewayRelay({
            protocol: selected.agyAcp.protocol,
            baseUrl: selected.agyAcp.baseUrl,
            apiKey: selected.agyAcp.apiKey,
            ...(selected.agyAcp.headers ? { headers: selected.agyAcp.headers } : {}),
            ...(input.effort && input.effort !== 'inherit' ? { reasoningEffort: input.effort } : {}),
            allowedModels,
          })
          env.AGY_LLM_GATEWAY_URL = agyRelay.baseUrl
          env.AGY_LLM_GATEWAY_API_KEY = agyRelay.apiKey
          env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = agyRelay.wireProtocol
        }
        auth = await prepareAgyAcpGatewayAuth(env.HOME ?? os.homedir(), env)
        env.GEMINI_HOME = auth.directory
      } else if (claudeRoute) {
        const recipient = input.continuationEgressCurrent && historyOnly
          ? { kind: 'reviewed-history' as const, model: input.model, current: input.continuationEgressCurrent }
          : input.isolatedPlatform
          ? { kind: 'platform-session' as const, model: input.model }
          : undefined
        relay = await startChannelClaudeRoute(claudeRoute.baseUrl, claudeRoute.key, {}, recipient)
      }
      if (input.agyAppDataDir !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(input.agyAppDataDir)) {
        throw new Error('ACP_APP_DATA_DIRECTORY_INVALID')
      }
      input.preparationProgress?.('initialize')
      const { transport, initialization } = await AcpTransport.start({
        executable,
        args: input.runtime === 'dsh'
          ? ['--profile', 'acp', '--patch', dsh!.file]
          : input.runtime === 'agy'
          ? [
            'acp',
            '--stdio',
            ...(input.isolatedPlatform
              ? ['--sandbox', '--include-default-customizations=false', '--disable-telemetry']
              : input.agySkipPermissions
              ? ['--dangerously-skip-permissions']
              : []),
            ...(!nativeAgy && input.agyAppDataDir ? ['--app-data-dir', input.agyAppDataDir] : []),
          ]
          : [],
        cwd: input.cwd,
        env,
        handlers: input.handlers,
        ...(claudeRoute ? { clientCapabilities: { auth: { _meta: { gateway: true } } } } : {}),
      })
      try {
        const capabilities = object(initialization.agentCapabilities)
        if (claudeRoute) {
          const info = object(initialization.agentInfo)
          const version = typeof info.version === 'string' ? /^(\d+)\.(\d+)\.(\d+)/u.exec(info.version) : undefined
          if (
            info.name !== '@agentclientprotocol/claude-agent-acp' || !version
            || Number(version[1]) === 0 && Number(version[2]) < 113
            || !initialization.authMethods?.some(method => method.id === 'gateway')
          ) {
            throw new Error('CLAUDE_ACP_ADAPTER_UNSUPPORTED')
          }
          if (historyOnly && info.version !== '0.113.0') throw new Error('CONTINUATION_POLICY_UNVERIFIED')
          input.preparationProgress?.('route')
          await transport.request('authenticate', {
            methodId: 'gateway',
            _meta: {
              gateway: {
                baseUrl: relay!.baseUrl,
                headers: {},
              },
            },
          }, 15_000)
          const listing = object(await transport.request('providers/list', {}, 15_000))
          const routes = Array.isArray(listing.providers) ? listing.providers.map(object) : []
          const current = object(routes.find(item => item.providerId === 'main')?.current)
          if (current.apiType !== 'anthropic' || current.baseUrl !== relay!.baseUrl) {
            throw new Error('CLAUDE_ACP_ROUTE_READBACK_MISMATCH')
          }
        }
        const mcpServers = await channelAcpMcp(
          input.config.mcp,
          input.runtime,
          mergeHomeEnvironment(input.env, input.config.environmentVariables),
          input.cwd,
          object(capabilities.mcpCapabilities),
        )
        if (historyOnly && mcpServers.length) throw new Error('CONTINUATION_UNEXPECTED_TOOLS')
        if (input.additionalMcp) {
          if (mcpServers.some(server => server.name === input.additionalMcp!.name)) {
            throw new Error('ACP_MCP_RESERVED_NAME')
          }
          mcpServers.push(input.additionalMcp)
        }
        return new ChannelAcpWorker(
          input.runtime,
          transport,
          dsh?.route,
          input.model,
          input.effort,
          capabilities,
          mcpServers,
          cleanup,
          input.isolatedPlatform === true,
          historyOnly,
          nativeAgy,
        )
      } catch (error) {
        await transport.close()
        throw error
      }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  supportsImageInput(): boolean {
    return object(this.capabilities.promptCapabilities).image === true
  }

  private async verifySelection(sessionId: string, response: unknown) {
    let options = object(response).configOptions
    const selection = modelOption(options, this.runtime, this.route, this.model)
    if (selection.current !== selection.desired) {
      const changed = await this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: selection.desired,
      }, 15_000)
      options = object(changed).configOptions
    }
    if (modelOption(options, this.runtime, this.route, this.model).current !== selection.desired) {
      throw new Error('ACP_MODEL_READBACK_MISMATCH')
    }
    if (this.runtime === 'dsh') {
      await applyChannelAcpEffort({
        runtime: this.runtime,
        effort: this.effort,
        options,
        dshReasoningEffort: this.isolatedPlatform,
        set: value =>
          this.transport.request('session/set_config_option', {
            sessionId,
            configId: 'reasoning_effort',
            value,
          }, 15_000),
      })
      return
    }
    const mode = (items: unknown) =>
      Array.isArray(items)
        ? items.map(object).find(option => option.id === 'mode' && option.type === 'select')
        : undefined
    let current = mode(options)
    if (
      !current || !Array.isArray(current.options)
      || !current.options.map(object).some(option => option.value === 'default')
    ) {
      throw new Error('ACP_PERMISSION_MODE_UNAVAILABLE')
    }
    if (current.currentValue !== 'default') {
      const changed = await this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'mode',
        value: 'default',
      }, 15_000)
      options = object(changed).configOptions
      current = mode(options)
    }
    const agyAdvertisesThoughtLevel = Array.isArray(options)
      && options.map(object).some(option => option.id === 'thought_level' && option.type === 'select')
    if (
      this.runtime !== 'agy' || this.nativeAgy || !this.isolatedPlatform || agyAdvertisesThoughtLevel
    ) {
      options = await applyChannelAcpEffort({
        platformThoughtLevel: this.isolatedPlatform && this.runtime === 'agy',
        runtime: this.runtime,
        effort: this.effort,
        options,
        set: value =>
          this.transport.request('session/set_config_option', {
            sessionId,
            configId: this.isolatedPlatform && this.runtime === 'agy' ? 'thought_level' : 'effort',
            value,
          }, 15_000),
      })
    }
    current = mode(options)
    if (
      current?.currentValue !== 'default'
      || modelOption(options, this.runtime, this.route, this.model).current !== selection.desired
    ) {
      throw new Error('ACP_PERMISSION_MODE_MISMATCH')
    }
  }

  private sessionOptions(cwd: string) {
    return {
      cwd,
      mcpServers: this.mcpServers,
      ...(this.historyOnly
        ? {
          _meta: {
            claudeCode: {
              options: {
                tools: [],
                // This session exposes only the Host-owned history reader, whose
                // source, target and active turn are checked again on each call.
                allowedTools: ['mcp__cordisx-continuation__cordisx_continuation_history'],
                settingSources: [],
                strictMcpConfig: true,
                allowDangerouslySkipPermissions: false,
                agents: {},
                plugins: [],
              },
            },
          },
        }
        : {}),
    }
  }

  async create(cwd: string): Promise<string> {
    const response = object(await this.transport.request('session/new', this.sessionOptions(cwd), 30_000))
    if (typeof response.sessionId !== 'string' || !response.sessionId || response.sessionId.length > 512) {
      throw new Error('ACP_SESSION_ID_UNAVAILABLE')
    }
    await this.verifySelection(response.sessionId, response)
    return response.sessionId
  }

  async resume(cwd: string, nativeId: string): Promise<void> {
    const sessionCapabilities = object(this.capabilities.sessionCapabilities)
    const method = sessionCapabilities.resume !== undefined && sessionCapabilities.resume !== null
        && sessionCapabilities.resume !== false
      ? 'session/resume'
      : this.capabilities.loadSession === true
      ? 'session/load'
      : undefined
    if (!method) throw new Error('ACP_RESUME_UNAVAILABLE')
    const response = await this.transport.request(
      method,
      { ...this.sessionOptions(cwd), sessionId: nativeId },
      30_000,
    )
    await this.verifySelection(nativeId, response)
  }

  async close() {
    try {
      await this.transport.close()
    } finally {
      await this.cleanup()
    }
  }
}
