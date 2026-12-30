import { randomUUID } from 'node:crypto'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import {
  controlPlaneError,
  type ControlPlaneErrorCodeV1,
  type ControlPlaneErrorEnvelopeV1,
  type ControlPlaneReasoningEffortV1,
  type ControlPlaneRuntimeIdV1,
  type ControlPlaneRuntimesListResultV1,
  type ControlPlaneTaskDetailV1,
  type ControlPlaneTaskLookupV1,
  type ControlPlaneTaskSummaryV1,
  createControlPlaneHttpClient,
  discoverControlPlaneEndpoint,
  isControlPlaneEffort,
  isControlPlaneRuntimeId,
  isValidOperationId,
  parseTaskId,
} from '../control-plane/index.js'
import { MeshIdentityStore } from '../mesh/identity-store.js'
import { MeshPeerRegistry } from '../mesh/peer-registry.js'
import { MESH_DEFAULT_ZONE_ID, type MeshNodeDescriptor, parseMeshProviderId } from '../mesh/protocol-v1.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'

export const TASK_COMMAND_HELP = `Usage:
  cordisx task list [--node <all|local|nodeId|name>] [--runtime <id>] [--provider <id>] [--cwd <path>] [--search <text>] [--cursor <token>] [--limit <n>] [--json]
  cordisx task get (<task-id|session-id> | --task <id> | --session <id>) [--node <nodeId|name>] [--provider <id>] [--runtime <id>] [--json]
  cordisx task create [--node <nodeId|name>] [--runtime <codex|claude-code|agy|dsh|aiden>] [--provider <id>] [--service <id>] [--model <id>] \\
    [--cwd <path> | --ssh-workspace <id>] [--message <text>] [--effort <minimal|low|medium|high|xhigh|max>] \\
    [--fast [true|false]] [--title <text>] [--operation <id>] [--json]
  cordisx task send (<task-id|session-id> | --task <id> | --session <id>) [--node <nodeId|name>] --message <text> [--operation <id>] [--provider <id>] [--runtime <id>] [--json]
  cordisx task steer (<task-id|session-id> | --task <id> | --session <id>) [--node <nodeId|name>] [--turn <turn-id>] --message <text> [--operation <id>] [--provider <id>] [--json]
  cordisx task interrupt (<task-id|session-id> | --task <id> | --session <id>) [--node <nodeId|name>] [--turn <turn-id>] [--operation <id>] [--provider <id>] [--runtime <id>] [--json]
  cordisx task resume (<task-id|session-id> | --task <id> | --session <id>) [--node <nodeId|name>] [--operation <id>] [--provider <id>] [--runtime <id>] [--json]
  cordisx task events [<task-id|session-id> | --task <id> | --session <id>] [--node <nodeId|name>] [--after <seq>] [--count <n>] [--json]
  cordisx task runtimes [--node <all|local|nodeId|name>] [--json]

Unified Agent Control Plane CLI across Codex, Claude Code, AGY, DSH, and Aiden runtimes.
All subcommands accept --app <id>, --profile <id>, --node <nodeId|displayName>, and --json.`

const SUBCOMMANDS = [
  'list',
  'get',
  'create',
  'send',
  'steer',
  'interrupt',
  'resume',
  'events',
  'runtimes',
] as const
type TaskSubcommand = typeof SUBCOMMANDS[number]

export class CordisXTaskCommandError extends Error {
  readonly code: ControlPlaneErrorCodeV1
  readonly reported: boolean
  readonly exitCode: number

  constructor(
    message: string,
    options: {
      readonly code?: ControlPlaneErrorCodeV1
      readonly reported?: boolean
      readonly exitCode?: number
    } = {},
  ) {
    super(message)
    this.name = 'CordisXTaskCommandError'
    this.code = options.code ?? 'invalid-request'
    this.reported = options.reported ?? false
    this.exitCode = options.exitCode ?? 1
  }
}

function nextValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CordisXTaskCommandError(`Missing value for ${flag}`, { code: 'invalid-request' })
  }
  return value
}

function resolveProfileSegment(value: string, flag: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)) {
    throw new CordisXTaskCommandError(`Invalid ${flag}: ${value}`, { code: 'invalid-request' })
  }
  return value
}

function buildTaskLookup(input: {
  readonly positionalTarget?: string | undefined
  readonly taskFlag?: string | undefined
  readonly sessionFlag?: string | undefined
  readonly providerId?: string | undefined
  readonly runtimeId?: ControlPlaneRuntimeIdV1 | undefined
  readonly required: boolean
}): ControlPlaneTaskLookupV1 {
  const candidates = [input.positionalTarget, input.taskFlag, input.sessionFlag].filter(
    (item): item is string => item !== undefined,
  )
  if (candidates.length > 1) {
    throw new CordisXTaskCommandError(
      'Specify target task once via positional <id>, --task <id>, or --session <id>',
      { code: 'invalid-request' },
    )
  }

  let taskId: string | undefined
  let sessionId: string | undefined
  if (input.sessionFlag !== undefined) {
    if (!input.sessionFlag.trim()) {
      throw new CordisXTaskCommandError('--session must be non-empty', { code: 'invalid-request' })
    }
    sessionId = input.sessionFlag
  } else {
    const raw = input.taskFlag ?? input.positionalTarget
    if (raw !== undefined) {
      if (!raw.trim()) {
        throw new CordisXTaskCommandError('Task target must be non-empty', { code: 'invalid-request' })
      }
      if (parseTaskId(raw)) {
        taskId = raw
      } else {
        sessionId = raw
      }
    }
  }

  if (input.required && !taskId && !sessionId) {
    throw new CordisXTaskCommandError(
      'Target task is required (pass <task-id|session-id>, --task <id>, or --session <id>)',
      { code: 'invalid-request' },
    )
  }

  return {
    ...(taskId ? { taskId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.runtimeId ? { runtimeId: input.runtimeId } : {}),
  }
}

function formatTaskSummaryLine(task: ControlPlaneTaskSummaryV1): string {
  const turnBadge = task.turnState === 'in-progress'
    ? `in-progress${task.activeTurnId ? `(${task.activeTurnId})` : ''}`
    : task.turnState ?? task.state
  const title = task.title ? `  "${task.title}"` : ''
  const meshPeer = parseMeshProviderId(task.providerId)
  const nodeBadge = meshPeer ? `  [node=${meshPeer.nodeId}]` : ''
  const workspace = task.workspace.kind === 'ssh'
    ? `ssh:${task.workspace.workspaceId}:${task.workspace.cwd}`
    : task.cwd
  return `${task.taskId}  [${task.runtimeId}]${nodeBadge}  model=${
    task.modelId || '-'
  }  state=${turnBadge}  cwd=${workspace}${title}`
}

export async function resolveMeshNodeSelection(
  homeDir: string,
  nodeSelector: string,
): Promise<
  | { readonly mode: 'all' }
  | { readonly mode: 'local' }
  | { readonly mode: 'peers'; readonly nodeIds: readonly string[] }
> {
  const selector = nodeSelector.trim()
  if (!selector || selector === 'all') return { mode: 'all' }
  if (selector === 'local' || selector === 'self') return { mode: 'local' }

  const identityStore = new MeshIdentityStore(homeDir)
  const self = await identityStore.load()

  if (self && (self.nodeId === selector || self.displayName.toLowerCase() === selector.toLowerCase())) {
    return { mode: 'local' }
  }

  const zoneIds = self?.zoneIds?.length
    ? [...new Set([MESH_DEFAULT_ZONE_ID, ...self.zoneIds])]
    : [MESH_DEFAULT_ZONE_ID]
  const peerMap = new Map<string, MeshNodeDescriptor>()
  for (const zoneId of zoneIds) {
    const peerRegistry = zoneId === MESH_DEFAULT_ZONE_ID
      ? new MeshPeerRegistry(homeDir)
      : new MeshPeerRegistry(homeDir, { zoneId })
    const zonePeers = await peerRegistry.listPeers()
    for (const peer of zonePeers) {
      if (peer.nodeId === self?.nodeId) continue
      if (!peerMap.has(peer.nodeId)) peerMap.set(peer.nodeId, peer)
    }
  }
  const peers = [...peerMap.values()]

  const matched = peers.filter(
    peer =>
      peer.nodeId === selector
      || peer.displayName.toLowerCase() === selector.toLowerCase()
      || peer.groups.includes(selector.toLowerCase()),
  )
  if (matched.length === 0) {
    if (/^node_[0-9a-f]{24}$/u.test(selector)) {
      return { mode: 'peers', nodeIds: [selector] }
    }
    throw new CordisXTaskCommandError(`Unknown Mesh peer node or group "${selector}"`, {
      code: 'provider-unavailable',
    })
  }
  return { mode: 'peers', nodeIds: matched.map(p => p.nodeId) }
}

function filterRuntimesListForNode(
  result: ControlPlaneRuntimesListResultV1,
  options: {
    readonly nodeSelection:
      | { readonly mode: 'local' }
      | { readonly mode: 'peers'; readonly nodeIds: readonly string[] }
    readonly matchedProviders: readonly string[]
    readonly nodeLabel: string
    readonly runtimeId?: ControlPlaneRuntimeIdV1 | undefined
  },
): ControlPlaneRuntimesListResultV1 {
  const matchedSet = new Set(options.matchedProviders)
  const filteredTargets = result.targets.filter(target => {
    if (!matchedSet.has(target.providerId)) return false
    if (options.runtimeId && target.runtimeId !== options.runtimeId) return false
    const parsed = parseMeshProviderId(target.providerId)
    if (options.nodeSelection.mode === 'local') {
      return parsed === null
    }
    return parsed !== null && options.nodeSelection.nodeIds.includes(parsed.nodeId)
  })
  const activeRuntimeIds = new Set(filteredTargets.map(target => target.runtimeId))
  const filteredRuntimes = result.runtimes.map(item => {
    if (activeRuntimeIds.has(item.runtimeId)) {
      return {
        runtimeId: item.runtimeId,
        label: item.label,
        state: 'ready' as const,
        capabilities: item.capabilities,
      }
    }
    const diagnostic = options.nodeSelection.mode === 'local'
      ? (item.state === 'unavailable' && item.diagnostic
        ? item.diagnostic
        : `No active local ${item.label} target`)
      : `No active ${item.label} target on Mesh node "${options.nodeLabel}"`
    return {
      runtimeId: item.runtimeId,
      label: item.label,
      state: 'unavailable' as const,
      capabilities: item.capabilities,
      diagnostic,
    }
  })
  return {
    ...result,
    runtimes: filteredRuntimes,
    targets: filteredTargets,
    sshWorkspaces: options.nodeSelection.mode === 'peers' ? [] : result.sshWorkspaces,
  }
}

function printTaskDetail(detail: ControlPlaneTaskDetailV1, stdout: (line: string) => void): void {
  stdout(formatTaskSummaryLine(detail))
  if (detail.connectionState) {
    stdout(`  connection: ${detail.connectionState}`)
  }
  stdout(`  turns: ${detail.turns.length}`)
  for (const turn of detail.turns) {
    stdout(`  - turn ${turn.id} [${turn.state}] (${turn.items.length} item(s))`)
    for (const item of turn.items) {
      if (item.text) {
        const preview = item.text.replace(/\s+/gu, ' ').trim().slice(0, 140)
        stdout(`      ${item.kind}: ${preview}`)
      }
    }
  }
}

function rejectEnvelope(
  envelope: ControlPlaneErrorEnvelopeV1,
  json: boolean,
  stdout: (line: string) => void,
): never {
  if (json) {
    stdout(JSON.stringify(envelope, null, 2))
    throw new CordisXTaskCommandError(envelope.error.message, {
      code: envelope.error.code,
      reported: true,
    })
  }
  throw new CordisXTaskCommandError(`[${envelope.error.code}] ${envelope.error.message}`, {
    code: envelope.error.code,
    reported: false,
  })
}

async function resolveScope(
  runtime: CordisXCliRuntime,
  appFlag?: string,
  profileFlag?: string,
): Promise<{
  readonly homeDir: string
  readonly configPath: string
  readonly appId: string
  readonly profileId: string
}> {
  const env = runtime.env ?? process.env
  const homeOptions = {
    env,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  }
  const configPath = resolveHomeConfigPath(homeOptions)
  const homeDir = rootFromConfigPath(configPath)
  let defaultApp = 'codex'
  let defaultProfile = 'default'
  try {
    const config = await loadHomeConfig(configPath)
    defaultApp = config.defaultApp
    const candidateApp = appFlag ?? defaultApp
    defaultProfile = config.apps[candidateApp]?.defaultProfile ?? 'default'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new CordisXTaskCommandError(
        error instanceof Error ? error.message : String(error),
        { code: 'invalid-request' },
      )
    }
  }
  return {
    homeDir,
    configPath,
    appId: resolveProfileSegment(appFlag ?? defaultApp, '--app'),
    profileId: resolveProfileSegment(profileFlag ?? defaultProfile, '--profile'),
  }
}

export async function runTaskCommand(
  args: readonly string[],
  runtime: CordisXCliRuntime = {},
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const jsonRequested = args.includes('--json')

  try {
    const subcommandRaw = args[0]
    if (
      !subcommandRaw
      || subcommandRaw === 'help'
      || subcommandRaw === '--help'
      || subcommandRaw === '-h'
      || (!jsonRequested && (args.includes('--help') || args.includes('-h')))
    ) {
      stdout(TASK_COMMAND_HELP)
      return
    }
    if (!(SUBCOMMANDS as readonly string[]).includes(subcommandRaw)) {
      throw new CordisXTaskCommandError(`Unknown task subcommand: ${subcommandRaw}`, {
        code: 'invalid-request',
      })
    }
    const subcommand = subcommandRaw as TaskSubcommand

    let appFlag: string | undefined
    let profileFlag: string | undefined
    let json = false
    let positionalTarget: string | undefined
    let taskFlag: string | undefined
    let sessionFlag: string | undefined
    let runtimeId: ControlPlaneRuntimeIdV1 | undefined
    const providerIds: string[] = []
    let serviceId: string | undefined
    let modelId: string | undefined
    let cwd: string | undefined
    let sshWorkspaceId: string | undefined
    let searchTerm: string | undefined
    let cursor: string | undefined
    let limit: number | undefined
    let message: string | undefined
    let effort: ControlPlaneReasoningEffortV1 | undefined
    let fastMode: boolean | undefined
    let title: string | undefined
    let turnId: string | undefined
    let explicitOperationId: string | undefined
    let afterSequence: number | undefined
    let maxEvents: number | undefined
    let nodeFlag: string | undefined

    const acceptsPositionalTarget = ['get', 'send', 'steer', 'interrupt', 'resume', 'events'].includes(subcommand)

    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i]!
      if (!arg.startsWith('-')) {
        if (acceptsPositionalTarget && positionalTarget === undefined) {
          positionalTarget = arg
          continue
        }
        throw new CordisXTaskCommandError(`Unexpected positional argument: ${arg}`, {
          code: 'invalid-request',
        })
      }
      if (arg === '--json') {
        json = true
      } else if (arg === '--help' || arg === '-h') {
        stdout(TASK_COMMAND_HELP)
        return
      } else if (arg === '--app') {
        appFlag = nextValue(args, i++, arg)
      } else if (arg === '--profile') {
        profileFlag = nextValue(args, i++, arg)
      } else if (arg === '--task') {
        taskFlag = nextValue(args, i++, arg)
      } else if (arg === '--session') {
        sessionFlag = nextValue(args, i++, arg)
      } else if (arg === '--runtime') {
        const raw = nextValue(args, i++, arg)
        if (!isControlPlaneRuntimeId(raw)) {
          throw new CordisXTaskCommandError(
            `Unsupported --runtime "${raw}" (expected codex, claude-code, agy, dsh, or aiden)`,
            { code: 'invalid-request' },
          )
        }
        runtimeId = raw
      } else if (arg === '--provider') {
        const raw = nextValue(args, i++, arg).trim()
        if (!raw) throw new CordisXTaskCommandError('--provider must be non-empty', { code: 'invalid-request' })
        providerIds.push(raw)
      } else if (arg === '--service') {
        serviceId = nextValue(args, i++, arg)
      } else if (arg === '--model') {
        modelId = nextValue(args, i++, arg)
      } else if (arg === '--cwd') {
        cwd = nextValue(args, i++, arg)
      } else if (arg === '--ssh-workspace') {
        sshWorkspaceId = nextValue(args, i++, arg)
      } else if (arg === '--search') {
        searchTerm = nextValue(args, i++, arg)
      } else if (arg === '--cursor') {
        cursor = nextValue(args, i++, arg)
      } else if (arg === '--limit') {
        const raw = nextValue(args, i++, arg)
        if (!/^\d+$/u.test(raw) || Number(raw) < 1 || Number(raw) > 200) {
          throw new CordisXTaskCommandError(`Invalid --limit "${raw}" (expected 1..200)`, {
            code: 'invalid-request',
          })
        }
        limit = Number(raw)
      } else if (arg === '--message' || arg === '--prompt') {
        message = nextValue(args, i++, arg)
      } else if (arg === '--effort') {
        const raw = nextValue(args, i++, arg)
        if (!isControlPlaneEffort(raw)) {
          throw new CordisXTaskCommandError(
            `Invalid --effort "${raw}" (expected minimal, low, medium, high, xhigh, or max)`,
            { code: 'invalid-request' },
          )
        }
        effort = raw
      } else if (arg === '--fast') {
        const next = args[i + 1]
        if (next === 'true' || next === 'false') {
          fastMode = next === 'true'
          i += 1
        } else if (next === undefined || next.startsWith('--')) {
          fastMode = true
        } else {
          throw new CordisXTaskCommandError(`Invalid --fast "${next}" (expected true or false)`, {
            code: 'invalid-request',
          })
        }
      } else if (arg === '--title') {
        title = nextValue(args, i++, arg)
      } else if (arg === '--turn') {
        turnId = nextValue(args, i++, arg)
      } else if (arg === '--operation') {
        const raw = nextValue(args, i++, arg)
        if (!isValidOperationId(raw)) {
          throw new CordisXTaskCommandError(`Invalid --operation "${raw}"`, { code: 'invalid-request' })
        }
        explicitOperationId = raw
      } else if (arg === '--after') {
        const raw = nextValue(args, i++, arg)
        if (!/^\d+$/u.test(raw)) {
          throw new CordisXTaskCommandError(`Invalid --after "${raw}"`, { code: 'invalid-request' })
        }
        afterSequence = Number(raw)
      } else if (arg === '--count') {
        const raw = nextValue(args, i++, arg)
        if (!/^\d+$/u.test(raw) || Number(raw) < 1) {
          throw new CordisXTaskCommandError(`Invalid --count "${raw}"`, { code: 'invalid-request' })
        }
        maxEvents = Number(raw)
      } else if (arg === '--node') {
        nodeFlag = nextValue(args, i++, arg)
      } else {
        throw new CordisXTaskCommandError(`Unknown option: ${arg}`, { code: 'invalid-request' })
      }
    }

    if (subcommand !== 'list' && providerIds.length > 1) {
      throw new CordisXTaskCommandError('--provider may only be specified multiple times on `task list`', {
        code: 'invalid-request',
      })
    }
    const singleProviderId = providerIds[0]

    const scope = await resolveScope(runtime, appFlag, profileFlag)
    const discovered = await discoverControlPlaneEndpoint({
      homeDir: scope.homeDir,
      configPath: scope.configPath,
      appId: scope.appId,
      profileId: scope.profileId,
    })
    if (!discovered) {
      rejectEnvelope(
        controlPlaneError(
          'runtime-unavailable',
          `CordisX Control Plane is not running for ${scope.appId}/${scope.profileId}; start it with: cordisx start ${scope.appId} ${scope.profileId} --mode service`,
          { retryable: true },
        ),
        json,
        stdout,
      )
    }

    const client = createControlPlaneHttpClient({
      baseUrl: discovered.baseUrl,
      token: discovered.token,
    })

    let resolvedNodeSelection: Awaited<ReturnType<typeof resolveMeshNodeSelection>> | undefined
    let prefetchedRuntimes: ControlPlaneRuntimesListResultV1 | undefined
    let nodeMatchedProviders: readonly string[] | undefined

    if (nodeFlag !== undefined && providerIds.length === 0) {
      const nodeSelection = await resolveMeshNodeSelection(scope.homeDir, nodeFlag)
      resolvedNodeSelection = nodeSelection
      if (nodeSelection.mode !== 'all') {
        const runtimesRes = await client.runtimes.list()
        if (!runtimesRes.ok) rejectEnvelope(runtimesRes, json, stdout)
        prefetchedRuntimes = runtimesRes
        const allTargetProviders = [...new Set(runtimesRes.targets.map(t => t.providerId))]
        const matchedProviders = nodeSelection.mode === 'local'
          ? allTargetProviders.filter(id =>
            parseMeshProviderId(id) === null
            && (!runtimeId || runtimesRes.targets.some(t => t.providerId === id && t.runtimeId === runtimeId))
          )
          : allTargetProviders.filter(id => {
            const parsed = parseMeshProviderId(id)
            return parsed !== null
              && nodeSelection.nodeIds.includes(parsed.nodeId)
              && (!runtimeId || runtimesRes.targets.some(t => t.providerId === id && t.runtimeId === runtimeId))
          })
        if (matchedProviders.length === 0 && nodeSelection.mode === 'peers') {
          rejectEnvelope(
            controlPlaneError(
              'provider-unavailable',
              `No online runtime provider is available on Mesh peer "${nodeFlag}"`,
              { retryable: true },
            ),
            json,
            stdout,
          )
        }
        nodeMatchedProviders = matchedProviders
        if (subcommand === 'list' || subcommand === 'runtimes') {
          providerIds.push(...matchedProviders)
        } else if (matchedProviders[0]) {
          providerIds.push(matchedProviders[0])
        }
      }
    }
    const effectiveSingleProviderId = providerIds[0] ?? singleProviderId

    if (subcommand === 'runtimes') {
      const rawResult = prefetchedRuntimes ?? await client.runtimes.list()
      if (!rawResult.ok) rejectEnvelope(rawResult, json, stdout)
      const result = resolvedNodeSelection && resolvedNodeSelection.mode !== 'all'
        ? filterRuntimesListForNode(rawResult, {
          nodeSelection: resolvedNodeSelection,
          matchedProviders: nodeMatchedProviders ?? [],
          nodeLabel: nodeFlag ?? '',
          runtimeId,
        })
        : rawResult
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      for (const item of result.runtimes) {
        const diag = item.diagnostic ? ` (${item.diagnostic})` : ''
        stdout(`${item.runtimeId}  ${item.label}  [${item.state}]${diag}`)
      }
      for (const target of result.targets) {
        const efforts = target.model.reasoningEfforts?.length
          ? ` efforts=${target.model.reasoningEfforts.join(',')}`
          : ''
        stdout(`  target: ${target.runtimeId}  provider=${target.providerId}  model=${target.model.modelId}${efforts}`)
      }
      return
    }

    if (subcommand === 'list') {
      const result = await client.tasks.list({
        ...(runtimeId ? { runtimeId } : {}),
        ...(providerIds.length > 0 ? { providerIds } : {}),
        ...(cwd ? { cwd } : {}),
        ...(searchTerm ? { searchTerm } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      if (result.tasks.length === 0) {
        stdout('[cordisx] No tasks matched.')
        return
      }
      for (const task of result.tasks) {
        stdout(formatTaskSummaryLine(task))
      }
      if (result.nextCursor) {
        stdout(`nextCursor: ${result.nextCursor}`)
      }
      return
    }

    if (subcommand === 'get') {
      const lookup = buildTaskLookup({
        positionalTarget,
        taskFlag,
        sessionFlag,
        providerId: effectiveSingleProviderId,
        runtimeId,
        required: true,
      })
      const result = await client.tasks.get(lookup)
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      printTaskDetail(result.task, stdout)
      return
    }

    if (subcommand === 'create') {
      if (cwd && sshWorkspaceId) {
        throw new CordisXTaskCommandError('Cannot combine --cwd and --ssh-workspace on `task create`', {
          code: 'invalid-request',
        })
      }
      const operationId = explicitOperationId ?? `op_${randomUUID()}`
      const result = await client.tasks.create({
        operationId,
        ...(runtimeId ? { runtimeId } : {}),
        ...(effectiveSingleProviderId ? { providerId: effectiveSingleProviderId } : {}),
        ...(serviceId ? { serviceId } : {}),
        ...(modelId ? { modelId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(sshWorkspaceId ? { sshWorkspaceId } : {}),
        ...(message !== undefined ? { prompt: message } : {}),
        ...(effort ? { effort } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(title ? { title } : {}),
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        if (result.status === 'created-initial-turn-failed') {
          throw new CordisXTaskCommandError(
            result.initialTurnError?.message ?? 'Initial turn failed after task creation',
            { code: result.initialTurnError?.code ?? 'internal-error', reported: true },
          )
        }
        return
      }
      stdout(
        `[cordisx] Created task ${result.task.taskId} [${result.task.runtimeId}]${
          result.turnId ? ` turn=${result.turnId}` : ''
        }`,
      )
      if (result.status === 'created-initial-turn-failed') {
        throw new CordisXTaskCommandError(
          `Task ${result.task.taskId} created, but initial turn failed: ${
            result.initialTurnError?.message ?? 'unknown error'
          }`,
          { code: result.initialTurnError?.code ?? 'internal-error', reported: false },
        )
      }
      return
    }

    if (subcommand === 'send') {
      if (!message?.trim()) {
        throw new CordisXTaskCommandError('`task send` requires a non-empty --message <text>', {
          code: 'invalid-request',
        })
      }
      const lookup = buildTaskLookup({
        positionalTarget,
        taskFlag,
        sessionFlag,
        providerId: effectiveSingleProviderId,
        runtimeId,
        required: true,
      })
      const operationId = explicitOperationId ?? `op_${randomUUID()}`
      const result = await client.tasks.send({
        ...lookup,
        operationId,
        message,
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      stdout(
        `[cordisx] Sent message to ${result.taskId} [${result.runtimeId}] turn=${result.turnId}${
          result.repeated ? ' (replayed)' : ''
        }`,
      )
      return
    }

    if (subcommand === 'steer') {
      if (!message?.trim()) {
        throw new CordisXTaskCommandError('`task steer` requires a non-empty --message <text>', {
          code: 'invalid-request',
        })
      }
      const lookup = buildTaskLookup({
        positionalTarget,
        taskFlag,
        sessionFlag,
        providerId: effectiveSingleProviderId,
        runtimeId,
        required: true,
      })
      const operationId = explicitOperationId ?? `op_${randomUUID()}`
      const result = await client.tasks.steer({
        ...lookup,
        ...(turnId ? { turnId } : {}),
        operationId,
        message,
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      stdout(
        `[cordisx] Steered active turn ${result.turnId} on ${result.taskId} [${result.runtimeId}]${
          result.repeated ? ' (replayed)' : ''
        }`,
      )
      return
    }

    if (subcommand === 'interrupt') {
      const lookup = buildTaskLookup({
        positionalTarget,
        taskFlag,
        sessionFlag,
        providerId: effectiveSingleProviderId,
        runtimeId,
        required: true,
      })
      const result = await client.tasks.interrupt({
        ...lookup,
        ...(turnId ? { turnId } : {}),
        ...(explicitOperationId ? { operationId: explicitOperationId } : {}),
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      stdout(`[cordisx] Interrupted turn ${result.turnId} on ${result.taskId} [${result.runtimeId}]`)
      return
    }

    if (subcommand === 'resume') {
      const lookup = buildTaskLookup({
        positionalTarget,
        taskFlag,
        sessionFlag,
        providerId: effectiveSingleProviderId,
        runtimeId,
        required: true,
      })
      const result = await client.tasks.resume({
        ...lookup,
        ...(explicitOperationId ? { operationId: explicitOperationId } : {}),
      })
      if (!result.ok) rejectEnvelope(result, json, stdout)
      if (json) {
        stdout(JSON.stringify(result, null, 2))
        return
      }
      stdout(`[cordisx] Resumed task ${result.task.taskId} [${result.task.runtimeId}]`)
      return
    }

    // events
    const lookup = buildTaskLookup({
      positionalTarget,
      taskFlag,
      sessionFlag,
      providerId: effectiveSingleProviderId,
      runtimeId,
      required: false,
    })
    await new Promise<void>(resolve => {
      let received = 0
      let finished = false
      let subscription: { close(): void } | undefined
      const finish = () => {
        if (finished) return
        finished = true
        process.off('SIGINT', finish)
        process.off('SIGTERM', finish)
        subscription?.close()
        resolve()
      }
      process.once('SIGINT', finish)
      process.once('SIGTERM', finish)
      subscription = client.tasks.events(
        {
          ...lookup,
          ...(afterSequence !== undefined ? { afterSequence } : {}),
        },
        event => {
          if (finished) return
          if (json) {
            stdout(JSON.stringify(event))
          } else {
            const turnInfo = event.turnId ? ` turn=${event.turnId}` : ''
            const textInfo = event.outputText
              ? ` ${event.outputText.replace(/\s+/gu, ' ').trim().slice(0, 120)}`
              : ''
            stdout(`[#${event.sequence}] ${event.type} ${event.taskId}${turnInfo}${textInfo}`)
          }
          received += 1
          if (maxEvents !== undefined && received >= maxEvents) {
            finish()
          }
        },
      )
    })
  } catch (error) {
    if (error instanceof CordisXTaskCommandError) {
      if (jsonRequested && !error.reported) {
        stdout(JSON.stringify(controlPlaneError(error.code, error.message), null, 2))
        throw new CordisXTaskCommandError(error.message, {
          code: error.code,
          reported: true,
          exitCode: error.exitCode,
        })
      }
      throw error
    }
    const msg = error instanceof Error ? error.message : String(error)
    if (jsonRequested) {
      stdout(JSON.stringify(controlPlaneError('internal-error', msg), null, 2))
      throw new CordisXTaskCommandError(msg, { code: 'internal-error', reported: true })
    }
    throw error
  }
}
