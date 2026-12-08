import path from 'node:path'
import { ensureHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import {
  parseSshWorkspaces,
  readSshWorkspaces,
  type SshWorkspaceEntry,
  sshWorkspacesPath,
  toSshWorkspaceEntry,
  writeSshWorkspaces,
} from '../providers/ssh-workspace-config.js'
import {
  type SshWorkspaceTransportOptions,
  type SshWorkspaceVerificationResult,
  verifySshWorkspace,
} from '../providers/ssh-workspace-rpc.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'

const HELP = `Usage:
  cordisx ssh-workspace list [--app <id>] [--profile <id>] [--verify] [--json]
  cordisx ssh-workspace verify [--app <id>] [--profile <id>] [--id <id> | --label <label>] [--json]
  cordisx ssh-workspace add --label <name> --host <host> --user <user> --cwd <posix-path> \\
    --host-key "<ssh-ed25519 ...>" --client-public-key "<ssh-ed25519 ...>" \\
    [--port <22>] [--model-provider <openai>] [--agent-socket <path>] \\
    [--app <id>] [--profile <id>] [--skip-verify] [--json]
  cordisx ssh-workspace remove (--id <id> | --label <label>) [--app <id>] [--profile <id>] [--json]

Manage operator-paired SSH remote working directories for a CordisX profile.
Verification connects over OpenSSH with pinned Ed25519 keys, confirms the remote
directory and codex app-server, checks model_provider, and queries available models.`

function nextValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
  return value
}

function resolveProfileSegment(value: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)) {
    throw new Error(`Invalid ${name}: ${value}`)
  }
  return value
}

async function resolveStateDirectory(
  runtime: CordisXCliRuntime,
  appFlag?: string,
  profileFlag?: string,
): Promise<{ readonly appId: string; readonly profileId: string; readonly stateDirectory: string }> {
  const env = runtime.env ?? process.env
  const homeOptions = {
    env,
    ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
  }
  const configPath = resolveHomeConfigPath(homeOptions)
  const homeDir = rootFromConfigPath(configPath)
  const config = await ensureHomeConfig(homeOptions)
  const appId = resolveProfileSegment(appFlag ?? config.defaultApp, '--app')
  const appConfig = config.apps[appId]
  const profileId = resolveProfileSegment(profileFlag ?? appConfig?.defaultProfile ?? 'default', '--profile')
  return {
    appId,
    profileId,
    stateDirectory: path.join(homeDir, 'apps', appId, 'profiles', profileId, 'platform-runtime'),
  }
}

function summarizeConfig(config: ReturnType<typeof parseSshWorkspaces>[number]) {
  const remote = config.remoteWorkspace!
  return {
    id: config.id,
    label: config.displayName,
    host: remote.host,
    port: remote.port,
    user: remote.user,
    cwd: remote.cwd,
    modelProvider: config.sourceProviderId,
    ...(remote.agentSocket ? { agentSocket: remote.agentSocket } : {}),
  }
}

export async function runSshWorkspaceCommand(
  args: readonly string[],
  runtime: CordisXCliRuntime = {},
  transport?: SshWorkspaceTransportOptions,
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  const env = runtime.env ?? process.env
  const subcommand = args[0]
  if (
    !subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help' || args.includes('--help')
  ) {
    stdout(HELP)
    return
  }
  if (!['list', 'verify', 'add', 'remove'].includes(subcommand)) {
    throw new Error(`Unknown ssh-workspace subcommand: ${subcommand}\n\n${HELP}`)
  }

  let appId: string | undefined
  let profileId: string | undefined
  let id: string | undefined
  let label: string | undefined
  let host: string | undefined
  let port = 22
  let user: string | undefined
  let cwd: string | undefined
  let hostKey: string | undefined
  let clientPublicKey: string | undefined
  let modelProvider = 'openai'
  let agentSocket: string | undefined
  let verifyFlag = false
  let skipVerify = false
  let json = false

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--app') appId = nextValue(args, i++, arg)
    else if (arg === '--profile') profileId = nextValue(args, i++, arg)
    else if (arg === '--id') id = nextValue(args, i++, arg)
    else if (arg === '--label') label = nextValue(args, i++, arg)
    else if (arg === '--host') host = nextValue(args, i++, arg)
    else if (arg === '--port') {
      const raw = nextValue(args, i++, arg)
      if (!/^\d+$/u.test(raw)) throw new Error(`Invalid --port: ${raw}`)
      port = Number(raw)
    } else if (arg === '--user') user = nextValue(args, i++, arg)
    else if (arg === '--cwd') cwd = nextValue(args, i++, arg)
    else if (arg === '--host-key') hostKey = nextValue(args, i++, arg)
    else if (arg === '--client-public-key') clientPublicKey = nextValue(args, i++, arg)
    else if (arg === '--model-provider') modelProvider = nextValue(args, i++, arg)
    else if (arg === '--agent-socket') agentSocket = nextValue(args, i++, arg)
    else if (arg === '--verify') verifyFlag = true
    else if (arg === '--skip-verify') skipVerify = true
    else if (arg === '--json') json = true
    else throw new Error(`Unknown option: ${arg}`)
  }

  const target = await resolveStateDirectory(runtime, appId, profileId)
  const filePath = sshWorkspacesPath(target.stateDirectory)

  if (subcommand === 'list') {
    const configs = await readSshWorkspaces(target.stateDirectory)
    const verifications = verifyFlag
      ? await Promise.all(configs.map(c => verifySshWorkspace(c, env, transport)))
      : undefined
    const items = configs.map((config, index) => ({
      ...summarizeConfig(config),
      ...(verifications ? { verification: verifications[index] } : {}),
    }))
    if (json) {
      stdout(JSON.stringify(
        {
          appId: target.appId,
          profileId: target.profileId,
          configPath: filePath,
          workspaces: items,
        },
        null,
        2,
      ))
    } else if (!items.length) {
      stdout(`[cordisx] No paired SSH workspaces configured (${filePath})`)
    } else {
      for (const item of items) {
        const status = item.verification
          ? item.verification.ok
            ? ` [connected: ${item.verification.modelIds.length} model(s)]`
            : ` [unreachable: ${item.verification.code} - ${item.verification.message}]`
          : ''
        stdout(
          `${item.id}  ${item.label}  ${item.user}@${item.host}:${item.port}  ${item.cwd}  (${item.modelProvider})${status}`,
        )
      }
    }
    return
  }

  if (subcommand === 'verify') {
    const configs = await readSshWorkspaces(target.stateDirectory)
    const selected = configs.filter(c =>
      (id === undefined || c.id === id) && (label === undefined || c.displayName === label)
    )
    if (!selected.length) {
      const message = configs.length
        ? 'No configured SSH workspace matched the requested filter'
        : `No paired SSH workspaces configured (${filePath})`
      if (json) {
        stdout(
          JSON.stringify(
            { ok: false, appId: target.appId, profileId: target.profileId, results: [], error: message },
            null,
            2,
          ),
        )
      }
      throw new Error(message)
    }
    const results: SshWorkspaceVerificationResult[] = await Promise.all(
      selected.map(config => verifySshWorkspace(config, env, transport)),
    )
    const failed = results.filter(r => !r.ok)
    if (json) {
      stdout(JSON.stringify(
        {
          ok: failed.length === 0,
          appId: target.appId,
          profileId: target.profileId,
          results,
        },
        null,
        2,
      ))
    } else {
      for (const result of results) {
        if (result.ok) {
          stdout(
            `[ok] ${result.label} (${result.id}) ${result.user}@${result.host}:${result.port} ${result.cwd} (${result.modelIds.length} model(s))`,
          )
        } else {
          stdout(
            `[failed:${result.code}] ${result.label} (${result.id}) ${result.user}@${result.host}:${result.port} ${result.cwd}: ${result.message}`,
          )
        }
      }
    }
    if (failed.length > 0) {
      const first = failed[0]!
      throw new Error(`SSH workspace verification failed [${first.code}]: ${first.message}`)
    }
    return
  }

  if (subcommand === 'add') {
    if (!label || !host || !user || !cwd || !hostKey || !clientPublicKey) {
      throw new Error('ssh-workspace add requires --label, --host, --user, --cwd, --host-key, and --client-public-key')
    }
    const existing = await readSshWorkspaces(target.stateDirectory)
    const entry: SshWorkspaceEntry = {
      label: label.trim(),
      host,
      port,
      user,
      cwd,
      hostKey,
      clientPublicKey,
      modelProvider,
      ...(agentSocket ? { agentSocket } : {}),
    }
    const candidate = parseSshWorkspaces({ version: 1, workspaces: [entry] }, target.stateDirectory)[0]!
    let verification: SshWorkspaceVerificationResult | undefined
    if (!skipVerify) {
      verification = await verifySshWorkspace(candidate, env, transport)
      if (!verification.ok) {
        if (json) {
          stdout(JSON.stringify({ ok: false, saved: false, verification }, null, 2))
        }
        throw new Error(
          `SSH workspace verification failed [${verification.code}]: ${verification.message}`,
        )
      }
    }
    const mergedEntries = [
      ...existing.filter(item => item.id !== candidate.id).map(toSshWorkspaceEntry),
      toSshWorkspaceEntry(candidate),
    ]
    await writeSshWorkspaces(target.stateDirectory, { version: 1, workspaces: mergedEntries })
    const summary = summarizeConfig(candidate)
    if (json) {
      stdout(JSON.stringify(
        {
          ok: true,
          saved: true,
          configPath: filePath,
          workspace: summary,
          ...(verification ? { verification } : {}),
        },
        null,
        2,
      ))
    } else {
      stdout(
        `[cordisx] Saved paired SSH workspace ${summary.label} (${summary.id}) -> ${summary.user}@${summary.host}:${summary.port} ${summary.cwd}`,
      )
    }
    return
  }

  // remove
  if (!id && !label) {
    throw new Error('ssh-workspace remove requires --id <id> or --label <label>')
  }
  const existing = await readSshWorkspaces(target.stateDirectory)
  const kept = existing.filter(c =>
    !(
      (id !== undefined && c.id === id) || (label !== undefined && c.displayName === label)
    )
  )
  const removedCount = existing.length - kept.length
  if (removedCount === 0) {
    throw new Error('No configured SSH workspace matched the requested --id or --label')
  }
  await writeSshWorkspaces(target.stateDirectory, {
    version: 1,
    workspaces: kept.map(toSshWorkspaceEntry),
  })
  if (json) {
    stdout(JSON.stringify({ ok: true, removed: removedCount, remaining: kept.length, configPath: filePath }, null, 2))
  } else {
    stdout(`[cordisx] Removed ${removedCount} paired SSH workspace(s)`)
  }
}
