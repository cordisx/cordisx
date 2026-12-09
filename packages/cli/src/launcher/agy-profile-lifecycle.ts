import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareAgyDesktopShell } from '../cli/agy-desktop-shell.js'
import type { CordisXDataMode } from '../cli/parse.js'
import type { CordisXCliRuntime } from '../cli/run-runtime.js'
import { supervisorEntryArgs } from '../cli/supervisor-entry.js'
import {
  processIdentityStatus,
  processStartIdentity,
  readSupervisorState,
  supervisorPaths,
} from '../cli/supervisor-state.js'
import { assertAgyGatewayPolicy } from '../cli/terminal-agy-policy.js'
import { ensureHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { startAgyCdpInjection } from './agy-cdp-injection.js'
import {
  agyGatewayBindingPath,
  type AgyGatewayPublicState,
  readPersistedAgyActiveSelection,
  startAgyGatewayServer,
} from './agy-gateway-server.js'
import { createAgyMcpHttpHandler, createGatewayHttpMcpStateProvider, stageCordisXAgyMcpPlugin } from './agy-mcp-app.js'
import {
  acquireAgyProfileLock,
  agyProfileDataDir,
  agyProfileGeminiDir,
  agyProfileLeasePath,
  type AgyProfileLeaseRecord,
  agyProfileRoot,
  allocateFreeLoopbackPort,
  assertAgyAppArchiveContract,
  findUnmanagedAgyPids,
  readAgyProfileLease,
  readLiveAgyGatewayBinding,
  resolveAgyDesktopExecutable,
  supportsAgyAppGatewayVersion,
  supportsAgyAppShellCaptureContract,
  terminateVerifiedProcess,
  verifyOwnedLeaseHostAlive,
  verifyOwnedLeaseSupervisorAlive,
  writeAgyLeaseAtomic,
} from './agy-profile-lease.js'
import { CORDISX_ACTIVE_GATEWAY_MODEL } from './agy-provider-catalog.js'
import { applyAgyTlsTrustEnvironment } from './agy-tls-ca.js'
import { resolveOwningPackageVersion } from './package-version.js'

export {
  agyProfileDataDir,
  agyProfileGeminiDir,
  agyProfileLeasePath,
  type AgyProfileLeaseRecord,
  agyProfileRoot,
  assertAgyAppArchiveContract,
  findUnmanagedAgyPids,
  readAgyProfileLease,
  readLiveAgyGatewayBinding,
  resolveAgyDesktopExecutable,
  supportsAgyAppGatewayVersion,
  supportsAgyAppShellCaptureContract,
}

const VERSION = await resolveOwningPackageVersion(import.meta.url, 'cordisx')

function resolveAgyCliEntryArgs(): string[] {
  const base = supervisorEntryArgs()
  const entry = base.at(-1)
  if (entry?.endsWith('.ts') && !base.some(arg => arg.includes('tsx'))) {
    const distEntry = path.resolve(path.dirname(entry), '../dist/src/cli.js')
    if (existsSync(distEntry)) return [distEntry]
  }
  return base
}

async function resolveLiveServiceOwnerWebOrigin(
  cordisxHomeDir: string,
  profileId: string,
): Promise<string | undefined> {
  for (const appCandidate of ['codex', 'agy']) {
    for (const profileCandidate of [profileId, ...(profileId === 'default' ? [] : ['default'])]) {
      const state = await readSupervisorState(supervisorPaths(cordisxHomeDir, appCandidate, profileCandidate))
      if (
        state?.mode === 'service'
        && state.phase === 'ready'
        && state.managerPublicOrigin
        && await processIdentityStatus(state.pid, state.processStartedAt) === 'alive'
      ) {
        return state.managerPublicOrigin
      }
    }
  }
  return undefined
}

async function ensurePairedServiceOwner(
  configPath: string,
  profileId: string,
  runtime: CordisXCliRuntime,
): Promise<string | undefined> {
  const cordisxHomeDir = path.dirname(configPath)
  const existing = await resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId)
  if (existing) return existing
  if (runtime.env?.CORDISX_AGY_SKIP_SERVICE_OWNER === '1') return undefined

  const config = await ensureHomeConfig(configPath)
  const targetAppId = Object.hasOwn(config.apps, 'codex') ? 'codex' : config.defaultApp
  const appConfig = config.apps[targetAppId]
  const targetProfileId = appConfig && Object.hasOwn(appConfig.profiles, profileId)
    ? profileId
    : appConfig?.defaultProfile
  if (!appConfig || !targetProfileId) return undefined

  try {
    const { runSupervisorCommand } = await import('../cli/supervisor-command.js')
    const ready = await runSupervisorCommand(
      {
        action: 'start',
        mode: 'service',
        app: targetAppId,
        profile: targetProfileId,
        options: {
          attach: false,
          system: false,
          isolated: false,
          onlineDevtools: false,
          dryRun: false,
          json: true,
        },
        hostArgs: [],
      },
      { ...runtime, stdout: () => {} },
    )
    return ready?.state.managerPublicOrigin ?? await resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId)
  } catch {
    return await resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId)
  }
}

/** Internal background supervisor process entry: `cordisx agy-supervisor`. */
export async function runAgySupervisorDaemon(runtime: CordisXCliRuntime): Promise<void> {
  const env = runtime.env ?? process.env
  const cordisxHomeDir = env.CORDISX_AGY_SUPERVISOR_HOME
  const configPath = env.CORDISX_AGY_SUPERVISOR_CONFIG
  const profileId = env.CORDISX_AGY_SUPERVISOR_PROFILE
  const instanceToken = env.CORDISX_AGY_SUPERVISOR_TOKEN
  const executable = env.CORDISX_AGY_SUPERVISOR_EXECUTABLE
  const dataMode =
    (env.CORDISX_AGY_SUPERVISOR_DATAMODE === 'host-isolated' ? 'host-isolated' : 'shared') as CordisXDataMode
  const debugPort = Number.parseInt(env.CORDISX_AGY_SUPERVISOR_DEBUG_PORT ?? '', 10)
  const explicitProfileDir = env.CORDISX_AGY_SUPERVISOR_PROFILE_DIR
  const initialServiceId = env.CORDISX_AGY_SUPERVISOR_SERVICE || undefined
  const initialModelId = env.CORDISX_AGY_SUPERVISOR_MODEL || undefined
  const hostArgs: readonly string[] = env.CORDISX_AGY_SUPERVISOR_HOST_ARGS
    ? JSON.parse(env.CORDISX_AGY_SUPERVISOR_HOST_ARGS) as string[]
    : []

  if (
    !cordisxHomeDir || !configPath || !profileId || !instanceToken || !executable
    || !Number.isInteger(debugPort) || debugPort < 1024
  ) {
    throw new Error('cordisx agy-supervisor is an internal entry; use `cordisx start agy`')
  }

  const supervisorStartedAt = await processStartIdentity(process.pid)
  if (!supervisorStartedAt) {
    throw new Error('Unable to capture CordisX AGY supervisor process start identity')
  }

  const profileRoot = agyProfileRoot(cordisxHomeDir, profileId)
  const userDataDir = explicitProfileDir
    ? path.resolve(explicitProfileDir)
    : dataMode === 'host-isolated'
    ? agyProfileDataDir(cordisxHomeDir, profileId)
    : undefined
  const geminiDir = dataMode === 'host-isolated'
    ? agyProfileGeminiDir(cordisxHomeDir, profileId)
    : path.join(env.HOME ?? os.homedir(), '.gemini')

  const createdAt = new Date().toISOString()
  let currentWebOrigin = env.CORDISX_AGY_SUPERVISOR_WEB_ORIGIN || null

  let currentLease: AgyProfileLeaseRecord = {
    schemaVersion: 1,
    instanceToken,
    appId: 'agy',
    profileId,
    dataMode,
    phase: 'starting',
    supervisorPid: process.pid,
    supervisorStartedAt,
    executable,
    ...(userDataDir === undefined ? {} : { userDataDir }),
    geminiDir,
    debugPort,
    cdpEndpoint: `http://127.0.0.1:${debugPort}`,
    webOrigin: currentWebOrigin,
    version: VERSION,
    createdAt,
  }
  await writeAgyLeaseAtomic(cordisxHomeDir, profileId, currentLease)

  let gateway: Awaited<ReturnType<typeof startAgyGatewayServer>> | undefined
  let cdp: Awaited<ReturnType<typeof startAgyCdpInjection>> | undefined
  let child: ReturnType<typeof spawn> | undefined
  let shuttingDown = false

  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await cdp?.dispose().catch(() => undefined)
    if (currentLease.hostPid !== undefined && currentLease.hostStartedAt !== undefined) {
      await terminateVerifiedProcess(currentLease.hostPid, currentLease.hostStartedAt, 8_000).catch(() => undefined)
    } else if (child?.pid && child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch { /* Already exited. */ }
    }
    await gateway?.close().catch(() => undefined)
    const latest = await readAgyProfileLease(cordisxHomeDir, profileId)
    if (latest?.instanceToken === instanceToken) {
      await rm(agyProfileLeasePath(cordisxHomeDir, profileId), { force: true }).catch(() => undefined)
    }
  }

  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0))
  })
  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0))
  })

  try {
    if (userDataDir) await mkdir(userDataDir, { recursive: true, mode: 0o700 })
    if (dataMode === 'host-isolated') await mkdir(geminiDir, { recursive: true, mode: 0o700 })

    gateway = await startAgyGatewayServer({
      profileRoot,
      profileId,
      configPath,
      environment: env,
      ...(initialServiceId === undefined ? {} : { initialServiceId }),
      ...(initialModelId === undefined ? {} : { initialModelId }),
      getWebOrigin: () => currentWebOrigin ?? undefined,
      onActiveChanged: nextState => {
        if (shuttingDown) return
        currentLease = {
          ...currentLease,
          ...(nextState.active
            ? {
              activeServiceId: nextState.active.serviceId,
              activeModelId: nextState.active.modelId,
              activeServiceLabel: nextState.active.serviceLabel,
              activeModelLabel: nextState.active.modelLabel,
              activeBrand: nextState.active.brand,
            }
            : {}),
        }
        void writeAgyLeaseAtomic(cordisxHomeDir, profileId, currentLease).catch(() => undefined)
      },
    })
    gateway.setMcpHttpHandler(createAgyMcpHttpHandler(gateway))

    const cliInvocation = [process.execPath, ...resolveAgyCliEntryArgs()] as const
    if (env.CORDISX_AGY_SKIP_MCP_STAGE !== '1') {
      await stageCordisXAgyMcpPlugin({
        geminiRoot: geminiDir,
        cordisxHomeDir,
        profileId,
        cliInvocation,
      }).catch(() => undefined)
    }

    const initialState = await gateway.getState()
    const cleanBaseEnv: NodeJS.ProcessEnv = { ...env }
    for (const key of Object.keys(cleanBaseEnv)) {
      if (
        key.startsWith('CORDISX_AGY_SUPERVISOR_')
        || key.startsWith('AGY_LLM_GATEWAY_')
        || key === 'GOOGLE_GEMINI_BASE_URL'
        || key === 'GEMINI_API_KEY'
      ) {
        delete cleanBaseEnv[key]
      }
    }

    let launchEnv = applyAgyTlsTrustEnvironment(cleanBaseEnv, gateway.tls)
    launchEnv.AGY_LLM_GATEWAY_URL = gateway.binding.gatewayUrl
    launchEnv.AGY_LLM_GATEWAY_API_KEY = gateway.gatewayToken
    launchEnv.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai'
    launchEnv.AGY_LLM_GATEWAY_MODELS = initialState.advertisedModels.length > 0
      ? initialState.advertisedModels.join(',')
      : CORDISX_ACTIVE_GATEWAY_MODEL
    if (dataMode === 'host-isolated') {
      launchEnv.ANTIGRAVITY_GEMINI_DIR = geminiDir
    }
    if (env.CORDISX_AGY_SKIP_SHELL_SHIM !== '1') {
      launchEnv = await prepareAgyDesktopShell(launchEnv, runtime.cwd ?? process.cwd(), cordisxHomeDir)
    }

    const launchArgs = [
      `--remote-debugging-port=${debugPort}`,
      ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
      ...hostArgs,
    ]
    child = spawn(executable, launchArgs, {
      cwd: runtime.cwd ?? process.cwd(),
      env: launchEnv,
      shell: false,
      detached: false,
      stdio: 'ignore',
    })
    const hostPid = await new Promise<number>((resolve, reject) => {
      child!.once('error', reject)
      child!.once('spawn', () => (child!.pid ? resolve(child!.pid) : reject(new Error('Antigravity exposed no pid'))))
    })
    const hostStartedAt = await processStartIdentity(hostPid)
    if (!hostStartedAt) {
      throw new Error('Unable to capture Antigravity Host process start identity')
    }

    currentLease = {
      ...currentLease,
      phase: 'ready',
      hostPid,
      hostStartedAt,
      gatewayUrl: gateway.binding.gatewayUrl,
      gatewayPort: gateway.binding.gatewayPort,
      embedHttpOrigin: gateway.binding.embedHttpOrigin,
      ...(initialState.active
        ? {
          activeServiceId: initialState.active.serviceId,
          activeModelId: initialState.active.modelId,
          activeServiceLabel: initialState.active.serviceLabel,
          activeModelLabel: initialState.active.modelLabel,
          activeBrand: initialState.active.brand,
        }
        : {}),
    }
    await writeAgyLeaseAtomic(cordisxHomeDir, profileId, currentLease)

    cdp = await startAgyCdpInjection({
      debugPort,
      getState: async force => {
        const refreshedOrigin = await resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId)
        if (refreshedOrigin) currentWebOrigin = refreshedOrigin
        return await gateway!.getState(force)
      },
      setActiveProvider: selection => gateway!.setActiveProvider(selection),
      subscribeState: listener => gateway!.subscribe(listener),
      onHubOrigin: origin => gateway!.allowEmbedFrameAncestor(origin),
      verifyOwnership: async () => await verifyOwnedLeaseHostAlive(currentLease),
      onExternalOpen: url => {
        if (!/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/u.test(url)) return
        const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open'
        spawn(opener, [url], { detached: true, stdio: 'ignore' }).unref()
      },
    })

    const webOriginTimer = setInterval(() => {
      void resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId).then(origin => {
        if (origin && origin !== currentWebOrigin) {
          currentWebOrigin = origin
          currentLease = { ...currentLease, webOrigin: origin }
          void writeAgyLeaseAtomic(cordisxHomeDir, profileId, currentLease).catch(() => undefined)
          void gateway?.getState().then(state => cdp?.pushState(state)).catch(() => undefined)
        }
      })
    }, 3_000)
    webOriginTimer.unref()

    await new Promise<void>(resolve => {
      child!.once('exit', () => resolve())
    })
    clearInterval(webOriginTimer)
  } catch (error) {
    currentLease = {
      ...currentLease,
      phase: 'failed',
      failure: error instanceof Error ? error.message : String(error),
    }
    await writeAgyLeaseAtomic(cordisxHomeDir, profileId, currentLease).catch(() => undefined)
    throw error
  } finally {
    await shutdown()
  }
}

function formatStatusProjection(
  profileId: string,
  lease: AgyProfileLeaseRecord | undefined,
  liveState: AgyGatewayPublicState | undefined,
  webOriginFallback: string | undefined,
) {
  if (!lease || lease.phase === 'failed') {
    return {
      app: 'agy',
      profile: profileId,
      status: lease?.phase === 'failed' ? 'failed' : 'stopped',
      pid: null,
      hostPid: null,
      uptime: 0,
      version: VERSION,
      cdpEndpoint: null,
      gatewayUrl: null,
      webOrigin: webOriginFallback ?? null,
      ...(lease?.failure ? { failure: lease.failure } : {}),
    }
  }
  const active = liveState?.active
    ?? (lease.activeServiceId && lease.activeModelId
      ? {
        serviceId: lease.activeServiceId,
        modelId: lease.activeModelId,
        serviceLabel: lease.activeServiceLabel ?? lease.activeServiceId,
        modelLabel: lease.activeModelLabel ?? lease.activeModelId,
        brand: lease.activeBrand ?? 'generic',
      }
      : null)
  return {
    app: 'agy',
    profile: profileId,
    status: lease.phase,
    pid: lease.supervisorPid,
    hostPid: lease.hostPid ?? null,
    uptime: Math.max(0, Date.now() - Date.parse(lease.createdAt)),
    version: lease.version,
    cdpEndpoint: lease.cdpEndpoint,
    gatewayUrl: lease.gatewayUrl ?? null,
    embedOrigin: lease.embedHttpOrigin ?? null,
    webOrigin: liveState?.webOrigin ?? lease.webOrigin ?? webOriginFallback ?? null,
    activeProvider: active,
  }
}

export async function runManagedAgyProfileCommand(
  invocation: {
    readonly action: 'start' | 'stop' | 'restart' | 'status'
    readonly profile?: string
    readonly dataMode?: CordisXDataMode
    readonly options: {
      readonly executable?: string
      readonly debugPort?: number
      readonly profileDir?: string
      readonly service?: string
      readonly model?: string
      readonly dryRun: boolean
      readonly json: boolean
    }
    readonly hostArgs: readonly string[]
  },
  runtime: CordisXCliRuntime,
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const cwd = runtime.cwd ?? process.cwd()
  const env = runtime.env ?? process.env
  const configPath = resolveHomeConfigPath({
    env,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  })
  await ensureHomeConfig(configPath)
  const cordisxHomeDir = path.dirname(configPath)
  const profileId = invocation.profile ?? 'default'
  const dataMode: CordisXDataMode = invocation.dataMode ?? 'shared'

  const output = (payload: Record<string, unknown>, textLine: string) => {
    stdout(invocation.options.json ? JSON.stringify(payload) : textLine)
  }

  if (invocation.action === 'status') {
    const lease = await readAgyProfileLease(cordisxHomeDir, profileId)
    const supervisorAlive = lease ? await verifyOwnedLeaseSupervisorAlive(lease) : false
    const hostAlive = lease ? await verifyOwnedLeaseHostAlive(lease) : false
    const liveOrigin = await resolveLiveServiceOwnerWebOrigin(cordisxHomeDir, profileId)
    if (!lease || !supervisorAlive || !hostAlive) {
      const persisted = await readPersistedAgyActiveSelection(agyProfileRoot(cordisxHomeDir, profileId))
      const proj = {
        ...formatStatusProjection(profileId, undefined, undefined, liveOrigin),
        ...(persisted ? { configuredProvider: { serviceId: persisted.serviceId, modelId: persisted.modelId } } : {}),
      }
      output(proj, `[cordisx] agy/${profileId} is stopped`)
      return
    }
    let liveState: AgyGatewayPublicState | undefined
    const liveBinding = await readLiveAgyGatewayBinding(cordisxHomeDir, profileId)
    if (liveBinding) {
      const client = createGatewayHttpMcpStateProvider({
        gatewayUrl: liveBinding.binding.gatewayUrl,
        controlToken: liveBinding.controlToken,
        caCertPem: liveBinding.caCertPem,
      })
      liveState = await client.getState().catch(() => undefined)
    }
    const proj = formatStatusProjection(profileId, lease, liveState, liveOrigin)
    const activeSummary = proj.activeProvider
      ? `; active: ${proj.activeProvider.serviceLabel} / ${proj.activeProvider.modelLabel}`
      : ''
    output(
      proj,
      `[cordisx] agy/${profileId} is ${proj.status} (pid ${proj.hostPid}, gateway ${proj.gatewayUrl}${activeSummary})`,
    )
    return
  }

  const releaseLock = await acquireAgyProfileLock(cordisxHomeDir, profileId)
  try {
    const stopOwnedIfRunning = async (): Promise<boolean> => {
      const lease = await readAgyProfileLease(cordisxHomeDir, profileId)
      const supervisorAlive = lease ? await verifyOwnedLeaseSupervisorAlive(lease) : false
      const hostAlive = lease ? await verifyOwnedLeaseHostAlive(lease) : false

      if (lease && (supervisorAlive || hostAlive)) {
        if (supervisorAlive) {
          await terminateVerifiedProcess(lease.supervisorPid, lease.supervisorStartedAt, 12_000)
        }
        if (lease.hostPid !== undefined && lease.hostStartedAt !== undefined) {
          await terminateVerifiedProcess(lease.hostPid, lease.hostStartedAt, 10_000)
        }
        await rm(agyProfileLeasePath(cordisxHomeDir, profileId), { force: true }).catch(() => undefined)
        await rm(agyGatewayBindingPath(agyProfileRoot(cordisxHomeDir, profileId)), { force: true }).catch(() =>
          undefined
        )
        return true
      }

      const checkExe = await resolveAgyDesktopExecutable(invocation.options.executable, cwd, env).catch(() => undefined)
      if (checkExe) {
        const unmanaged = await findUnmanagedAgyPids(checkExe, undefined)
        if (unmanaged.length > 0) {
          throw new Error(
            `Refusing to stop unmanaged Antigravity App process (pid ${unmanaged.join(', ')}); `
              + 'quit it in the App or launch it under a managed CordisX profile',
          )
        }
      }
      await rm(agyProfileLeasePath(cordisxHomeDir, profileId), { force: true }).catch(() => undefined)
      await rm(agyGatewayBindingPath(agyProfileRoot(cordisxHomeDir, profileId)), { force: true }).catch(() => undefined)
      return false
    }

    if (invocation.action === 'stop') {
      const stopped = await stopOwnedIfRunning()
      output(
        { app: 'agy', profile: profileId, status: 'stopped', stopped },
        stopped ? `[cordisx] stopped agy/${profileId}` : `[cordisx] agy/${profileId} was not running`,
      )
      return
    }

    if (invocation.action === 'restart') {
      await stopOwnedIfRunning()
    } else {
      const existingLease = await readAgyProfileLease(cordisxHomeDir, profileId)
      if (
        existingLease
        && existingLease.phase === 'ready'
        && await verifyOwnedLeaseSupervisorAlive(existingLease)
        && await verifyOwnedLeaseHostAlive(existingLease)
      ) {
        let liveState: AgyGatewayPublicState | undefined
        const liveBinding = await readLiveAgyGatewayBinding(cordisxHomeDir, profileId)
        if (liveBinding) {
          const client = createGatewayHttpMcpStateProvider({
            gatewayUrl: liveBinding.binding.gatewayUrl,
            controlToken: liveBinding.controlToken,
            caCertPem: liveBinding.caCertPem,
          })
          liveState = invocation.options.service
            ? await client.setActiveProvider({
              serviceId: invocation.options.service,
              ...(invocation.options.model === undefined ? {} : { modelId: invocation.options.model }),
            })
            : await client.getState().catch(() => undefined)
        }
        const proj = formatStatusProjection(profileId, existingLease, liveState, undefined)
        output(
          proj,
          `[cordisx] agy/${profileId} is already running (pid ${proj.hostPid}, gateway ${proj.gatewayUrl})`,
        )
        return
      }
    }

    const executable = await resolveAgyDesktopExecutable(invocation.options.executable, cwd, env)
    await assertAgyAppArchiveContract(executable, Boolean(invocation.options.executable))
    await (runtime.internalAgyGatewayPolicy ?? assertAgyGatewayPolicy)({
      platform: process.platform,
      homeDir: runtime.homedir ?? env.HOME ?? os.homedir(),
      env,
    })

    if (dataMode === 'shared' && !invocation.options.profileDir) {
      const unmanaged = await findUnmanagedAgyPids(executable, undefined)
      if (unmanaged.length > 0) {
        throw new Error(
          `Unmanaged Antigravity App is already running (pid ${unmanaged.join(', ')}); `
            + 'quit it before starting a managed shared profile, or use --data host-isolated',
        )
      }
    }

    const debugPort = invocation.options.debugPort ?? await allocateFreeLoopbackPort()
    if (invocation.options.dryRun) {
      output(
        {
          app: 'agy',
          profile: profileId,
          status: 'dry-run',
          dataMode,
          executable,
          debugPort,
          ...(invocation.options.service === undefined ? {} : { serviceId: invocation.options.service }),
          ...(invocation.options.model === undefined ? {} : { modelId: invocation.options.model }),
        },
        `[cordisx] Antigravity App managed profile agy/${profileId} launch configuration is ready`,
      )
      return
    }

    const webOrigin = await ensurePairedServiceOwner(configPath, profileId, runtime)
    const instanceToken = randomBytes(16).toString('hex')
    const profileRoot = agyProfileRoot(cordisxHomeDir, profileId)
    await mkdir(profileRoot, { recursive: true, mode: 0o700 })
    const logHandle = await open(path.join(profileRoot, 'supervisor.log'), 'a', 0o600)

    let supervisorPid: number
    try {
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        CORDISX_HOME: cordisxHomeDir,
        CORDISX_AGY_SUPERVISOR_HOME: cordisxHomeDir,
        CORDISX_AGY_SUPERVISOR_CONFIG: configPath,
        CORDISX_AGY_SUPERVISOR_PROFILE: profileId,
        CORDISX_AGY_SUPERVISOR_TOKEN: instanceToken,
        CORDISX_AGY_SUPERVISOR_EXECUTABLE: executable,
        CORDISX_AGY_SUPERVISOR_DATAMODE: dataMode,
        CORDISX_AGY_SUPERVISOR_DEBUG_PORT: String(debugPort),
        ...(invocation.options.profileDir === undefined
          ? {}
          : { CORDISX_AGY_SUPERVISOR_PROFILE_DIR: invocation.options.profileDir }),
        ...(invocation.options.service === undefined
          ? {}
          : { CORDISX_AGY_SUPERVISOR_SERVICE: invocation.options.service }),
        ...(invocation.options.model === undefined
          ? {}
          : { CORDISX_AGY_SUPERVISOR_MODEL: invocation.options.model }),
        ...(webOrigin === undefined ? {} : { CORDISX_AGY_SUPERVISOR_WEB_ORIGIN: webOrigin }),
        ...(invocation.hostArgs.length === 0
          ? {}
          : { CORDISX_AGY_SUPERVISOR_HOST_ARGS: JSON.stringify(invocation.hostArgs) }),
      }
      const entryArgs = [...resolveAgyCliEntryArgs(), 'agy-supervisor']
      const spawned = spawn(process.execPath, entryArgs, {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logHandle.fd, logHandle.fd],
      })
      supervisorPid = await new Promise<number>((resolve, reject) => {
        spawned.once('error', reject)
        spawned.once(
          'spawn',
          () => spawned.pid ? resolve(spawned.pid) : reject(new Error('AGY supervisor exposed no pid')),
        )
      })
      spawned.unref()
    } finally {
      await logHandle.close()
    }

    const timeoutMs = runtime.internalSupervisorReadinessTimeoutMs ?? 30_000
    const deadline = Date.now() + timeoutMs
    let readyLease: AgyProfileLeaseRecord | undefined
    while (Date.now() < deadline) {
      const lease = await readAgyProfileLease(cordisxHomeDir, profileId)
      if (lease?.instanceToken === instanceToken) {
        if (lease.phase === 'failed') {
          throw new Error(lease.failure ?? 'CordisX AGY supervisor failed during startup')
        }
        if (lease.phase === 'ready' && lease.hostPid !== undefined) {
          readyLease = lease
          break
        }
      }
      try {
        process.kill(supervisorPid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          const finalLease = await readAgyProfileLease(cordisxHomeDir, profileId)
          if (finalLease?.instanceToken === instanceToken && finalLease.failure) {
            throw new Error(finalLease.failure)
          }
          throw new Error('CordisX AGY supervisor exited before Antigravity became ready')
        }
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }

    if (!readyLease) {
      throw new Error('Timed out waiting for CordisX managed Antigravity profile readiness')
    }

    const proj = formatStatusProjection(profileId, readyLease, undefined, webOrigin)
    output(
      proj,
      `[cordisx] launched managed Antigravity App agy/${profileId} (pid ${readyLease.hostPid}, gateway ${readyLease.gatewayUrl}); `
        + `select "${CORDISX_ACTIVE_GATEWAY_MODEL}" or use the CordisX switcher`,
    )
  } finally {
    await releaseLock()
  }
}
