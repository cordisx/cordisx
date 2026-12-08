import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type CodexAppServerRpc, SpawnedCodexAppServer } from './codex-app-server.js'
import type { LocalCodexProviderConfig } from './contracts.js'
import type { SshWorkspace } from './ssh-workspace-config.js'

export type SshWorkspaceErrorCode =
  | 'invalid-workspace'
  | 'ssh-agent-unavailable'
  | 'ssh-host-key-mismatch'
  | 'ssh-auth-failed'
  | 'ssh-unreachable'
  | 'remote-cwd-unavailable'
  | 'remote-codex-unavailable'
  | 'remote-provider-mismatch'
  | 'ssh-protocol-failed'

export class SshWorkspaceError extends Error {
  constructor(
    readonly code: SshWorkspaceErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'SshWorkspaceError'
  }
}

export interface SshWorkspaceTransportOptions {
  readonly spawnProcess?: typeof spawn
  readonly sshExecutable?: string
}

export type SshWorkspaceVerificationResult =
  | {
    readonly ok: true
    readonly id: string
    readonly label: string
    readonly host: string
    readonly port: number
    readonly user: string
    readonly cwd: string
    readonly modelProvider: string
    readonly modelIds: readonly string[]
  }
  | {
    readonly ok: false
    readonly id: string
    readonly label: string
    readonly host: string
    readonly port: number
    readonly user: string
    readonly cwd: string
    readonly modelProvider: string
    readonly code: SshWorkspaceErrorCode
    readonly message: string
    readonly detail?: string
  }

export const REMOTE_CWD_UNAVAILABLE_MARKER = 'CORDISX_REMOTE_CWD_UNAVAILABLE'
export const REMOTE_CODEX_UNAVAILABLE_MARKER = 'CORDISX_REMOTE_CODEX_UNAVAILABLE'

const MAX_STDERR_BYTES = 4096

const denied = () => Error('SSH workspace request is unavailable')
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

function posixSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function sanitizeDetail(raw: string): string | undefined {
  const cleaned = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned
}

/** Verify the remote POSIX directory and codex executable before launching Codex app-server over stdio. */
export function buildSshRemoteCommand(cwd: string): string {
  if (
    !path.posix.isAbsolute(cwd)
    || /[\u0000-\u001f\u007f]/u.test(cwd)
    || path.posix.normalize(cwd) !== cwd
    || cwd.length > 4096
    || (cwd !== '/' && cwd.endsWith('/'))
  ) {
    throw new SshWorkspaceError(
      'invalid-workspace',
      'Remote working directory must be a normalized absolute POSIX path',
    )
  }
  const script = [
    `cd -- "$1" 2>/dev/null || { printf '%s\\n' ${REMOTE_CWD_UNAVAILABLE_MARKER} >&2; exit 66; }`,
    `command -v codex >/dev/null 2>&1 || { printf '%s\\n' ${REMOTE_CODEX_UNAVAILABLE_MARKER} >&2; exit 67; }`,
    'exec codex app-server --listen stdio://',
  ].join('; ')
  return `/bin/sh -c ${posixSingleQuote(script)} _ ${posixSingleQuote(cwd)}`
}

export function classifySshFailure(
  error: unknown,
  stderr: string,
  target: Pick<SshWorkspace, 'host' | 'port' | 'user' | 'cwd'>,
): SshWorkspaceError {
  if (error instanceof SshWorkspaceError) return error
  const detail = sanitizeDetail(stderr || (error instanceof Error ? error.message : String(error)))
  const combined = `${stderr}\n${error instanceof Error ? error.message : String(error)}`
  if (combined.includes(REMOTE_CWD_UNAVAILABLE_MARKER)) {
    return new SshWorkspaceError(
      'remote-cwd-unavailable',
      `Remote working directory does not exist or is inaccessible: ${target.cwd}`,
      detail,
    )
  }
  if (combined.includes(REMOTE_CODEX_UNAVAILABLE_MARKER)) {
    return new SshWorkspaceError(
      'remote-codex-unavailable',
      `Remote host ${target.host} does not have codex on its non-interactive PATH`,
      detail,
    )
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key/iu.test(combined)) {
    return new SshWorkspaceError(
      'ssh-host-key-mismatch',
      `SSH host key verification failed for ${target.host}:${target.port}`,
      detail,
    )
  }
  if (/Permission denied|publickey|Too many authentication failures|sign_and_send_pubkey/iu.test(combined)) {
    return new SshWorkspaceError(
      'ssh-auth-failed',
      `SSH public-key authentication failed for ${target.user}@${target.host}:${target.port}`,
      detail,
    )
  }
  if (
    /Connection refused|Could not resolve hostname|Operation timed out|Connection timed out|No route to host|Network is unreachable|Connection closed by|kex_exchange_identification|banner exchange|ENOENT/iu
      .test(combined)
  ) {
    return new SshWorkspaceError(
      'ssh-unreachable',
      `SSH remote host ${target.host}:${target.port} is unreachable`,
      detail,
    )
  }
  return new SshWorkspaceError(
    'ssh-protocol-failed',
    `SSH remote workspace ${target.user}@${target.host}:${target.port} (${target.cwd}) failed to initialize`,
    detail,
  )
}
const sessionMethods = new Set([
  'thread/read',
  'thread/resume',
  'thread/archive',
  'thread/unarchive',
  'thread/delete',
  'thread/name/set',
  'thread/settings/update',
  'turn/start',
  'turn/interrupt',
  'turn/steer',
])

/** Only sessions created in this Host profile against this pinned account, service and cwd can be addressed. */
export function scopeSshWorkspace(config: LocalCodexProviderConfig, native: CodexAppServerRpc): CodexAppServerRpc {
  const cwd = config.remoteWorkspace!.cwd
  const directory = path.join(config.codexHome, 'issued-sessions-v1')
  const verified = new Set<string>()
  const receipt = (id: string) => path.join(directory, createHash('sha256').update(id).digest('hex'))
  const validThread = (value: unknown, id?: string) => {
    const thread = record(value)
    return typeof thread.id === 'string' && thread.id.length > 0 && thread.id.length <= 256
      && (id === undefined || id === thread.id) && thread.cwd === cwd
      && thread.modelProvider === config.sourceProviderId
  }
  const owned = async (id: unknown) => {
    if (typeof id !== 'string' || !id || id.length > 256) return false
    if (verified.has(id)) return true
    const value = await readFile(receipt(id), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (value !== id) return false
    verified.add(id)
    return true
  }
  return {
    generation: native.generation,
    exactArchiveLookup: native.exactArchiveLookup === true,
    sessionActions: (native.sessionActions ?? []).filter(action => action !== 'fork'),
    ...(native.disconnected ? { disconnected: native.disconnected } : {}),
    async request<R>(method: string, raw: unknown, signal?: AbortSignal, beforeEffect?: () => boolean): Promise<R> {
      const params = record(raw)
      const request = (p: unknown) => native.request<Record<string, unknown>>(method, p, signal, beforeEffect)
      if (method === 'model/list') return await request(params) as R
      if (method === 'thread/list') {
        if (params.cwd !== undefined && params.cwd !== cwd) return { data: [], nextCursor: null } as R
        const cursors = new Set<string>()
        let cursor = params.cursor
        for (;;) {
          const page = await request({ ...params, cursor, cwd, modelProviders: [config.sourceProviderId] })
          if (!Array.isArray(page.data)) throw denied()
          const data = []
          for (const item of page.data) {
            if (validThread(item) && await owned(record(item).id)) data.push(item)
          }
          if (data.length || page.nextCursor == null) return { data, nextCursor: page.nextCursor ?? null } as R
          if (
            typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)
            || cursors.size >= 1000
          ) throw denied()
          cursor = page.nextCursor
          cursors.add(page.nextCursor)
        }
      }
      if (method === 'thread/start') {
        if (params.cwd !== cwd || params.modelProvider !== config.sourceProviderId) throw denied()
        const result = await request({ ...params, sandbox: 'read-only', approvalPolicy: 'never' })
        if (!validThread(result.thread)) throw denied()
        const id = record(result.thread).id as string
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(receipt(id), id, { flag: 'wx', mode: 0o600 })
        verified.add(id)
        return result as R
      }
      const id = params.threadId
      if (!sessionMethods.has(method) || typeof id !== 'string' || !await owned(id)) throw denied()
      if (method === 'thread/read') {
        const result = await request(params)
        if (!validThread(result.thread, id)) throw denied()
        return result as R
      }
      const meta = await native.request<{ thread?: unknown }>(
        'thread/read',
        { threadId: id, includeTurns: false },
        signal,
      )
      if (!validThread(meta.thread, id)) throw denied()
      const result = await request(
        method === 'thread/resume'
          ? { ...params, cwd, sandbox: 'read-only', approvalPolicy: 'never' }
          : method === 'turn/start'
          ? { ...params, cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }
          : params,
      )
      if (result.thread && !validThread(result.thread, id)) throw denied()
      return result as R
    },
    ...(native.subscribeNotifications
      ? {
        subscribeNotifications: (listener: (method: string, value: unknown) => void) =>
          native.subscribeNotifications!((method, value) => {
            const params = record(value)
            const id = params.threadId ?? record(params.thread).id
            if (typeof id === 'string' && verified.has(id)) listener(method, value)
          }),
      }
      : {}),
    close: () => native.close(),
  }
}

/** The operator pairs both public keys. OpenSSH can sign only with the selected agent identity and never forwards it. */
export async function startSshWorkspace(
  config: LocalCodexProviderConfig,
  environment = process.env,
  options?: SshWorkspaceTransportOptions,
): Promise<CodexAppServerRpc> {
  const target = config.remoteWorkspace
  if (!target) {
    throw new SshWorkspaceError('invalid-workspace', 'SSH workspace target configuration is missing')
  }
  const agentSocket = target.agentSocket ?? environment.SSH_AUTH_SOCK
  if (!agentSocket) {
    throw new SshWorkspaceError(
      'ssh-agent-unavailable',
      'SSH agent socket is unavailable (set SSH_AUTH_SOCK or configure agentSocket)',
    )
  }
  const socketInfo = await stat(agentSocket).catch(() => undefined)
  if (!socketInfo || !socketInfo.isSocket() || (process.getuid && socketInfo.uid !== process.getuid())) {
    throw new SshWorkspaceError(
      'ssh-agent-unavailable',
      'SSH agent socket is missing, invalid, or not owned by the current user',
    )
  }
  const remoteCommand = buildSshRemoteCommand(target.cwd)
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cordisx-ssh-'))
  let server: SpawnedCodexAppServer | undefined
  let child: ChildProcessWithoutNullStreams | undefined
  let stderrText = ''
  const onStderr = (chunk: Buffer | string) => {
    if (stderrText.length >= MAX_STDERR_BYTES) return
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    stderrText += text.slice(0, MAX_STDERR_BYTES - stderrText.length)
  }
  try {
    if (/["%\$\r\n\\]/u.test(temporary)) {
      throw new SshWorkspaceError('invalid-workspace', 'Temporary SSH control directory path is unsupported')
    }
    const hosts = path.join(temporary, 'known_hosts')
    const identity = path.join(temporary, 'identity.pub')
    await writeFile(hosts, 'cordisx-workspace ' + target.hostKey + '\n', { mode: 0o600 })
    await writeFile(identity, target.clientPublicKey + '\n', { mode: 0o600 })
    const args = [
      '-F',
      '/dev/null',
      '-T',
      '-oBatchMode=yes',
      '-oIdentitiesOnly=yes',
      '-oForwardAgent=no',
      '-oClearAllForwardings=yes',
      '-oStrictHostKeyChecking=yes',
      '-oGlobalKnownHostsFile=/dev/null',
      '-oHostKeyAlias=cordisx-workspace',
      '-oUpdateHostKeys=no',
      '-oHostKeyAlgorithms=ssh-ed25519',
      '-oConnectTimeout=4',
      '-oServerAliveInterval=10',
      '-oServerAliveCountMax=2',
      '-oControlMaster=no',
      '-oUserKnownHostsFile="' + hosts + '"',
      '-i',
      identity,
      '-p',
      String(target.port),
      '-l',
      target.user,
      '--',
      target.host,
      remoteCommand,
    ]
    const launch = options?.spawnProcess ?? spawn
    child = launch(options?.sshExecutable ?? 'ssh', args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', SSH_AUTH_SOCK: agentSocket },
    }) as ChildProcessWithoutNullStreams
    child.stderr.on('data', onStderr)
    server = new SpawnedCodexAppServer(child, config.timeoutMs)
    await server.initialize(true)
    const result = await server.request<{ config?: { model_provider?: unknown } }>('config/read', {
      includeLayers: false,
    })
    const actualProvider = typeof result.config?.model_provider === 'string' && result.config.model_provider.trim()
      ? result.config.model_provider
      : 'openai'
    if (!result.config || actualProvider !== config.sourceProviderId) {
      throw new SshWorkspaceError(
        'remote-provider-mismatch',
        `Remote Codex model_provider is '${actualProvider}', expected '${config.sourceProviderId}'`,
      )
    }
    child.stderr.off('data', onStderr)
    return scopeSshWorkspace(config, server)
  } catch (error) {
    if (child && !child.stderr.destroyed && !child.stderr.readableEnded) {
      await Promise.race([
        new Promise<void>(resolve => child!.stderr.once('end', resolve)),
        new Promise<void>(resolve => setTimeout(resolve, 100)),
      ])
    }
    child?.stderr.off('data', onStderr)
    await server?.close().catch(() => undefined)
    throw classifySshFailure(error, stderrText, target)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** Perform real end-to-end SSH connection, remote cwd, Codex app-server, provider, and model catalog verification. */
export async function verifySshWorkspace(
  config: LocalCodexProviderConfig,
  environment = process.env,
  options?: SshWorkspaceTransportOptions,
): Promise<SshWorkspaceVerificationResult> {
  const target = config.remoteWorkspace
  const base = {
    id: config.id,
    label: config.displayName,
    host: target?.host ?? '',
    port: target?.port ?? 0,
    user: target?.user ?? '',
    cwd: target?.cwd ?? '',
    modelProvider: config.sourceProviderId,
  }
  let rpc: CodexAppServerRpc | undefined
  try {
    rpc = await startSshWorkspace(config, environment, options)
    const listed = await rpc.request<{ data?: unknown[] }>('model/list', { includeHidden: false })
    const modelIds: string[] = []
    if (Array.isArray(listed?.data)) {
      for (const item of listed.data) {
        const entry = record(item)
        const id = typeof entry.id === 'string' && entry.id.trim()
          ? entry.id.trim()
          : typeof entry.model === 'string' && entry.model.trim()
          ? entry.model.trim()
          : undefined
        if (id && !modelIds.includes(id)) modelIds.push(id)
      }
    }
    return { ok: true, ...base, modelIds }
  } catch (error) {
    const classified = error instanceof SshWorkspaceError
      ? error
      : new SshWorkspaceError(
        'ssh-protocol-failed',
        error instanceof Error ? error.message : String(error),
      )
    return {
      ok: false,
      ...base,
      code: classified.code,
      message: classified.message,
      ...(classified.detail ? { detail: classified.detail } : {}),
    }
  } finally {
    await rpc?.close().catch(() => undefined)
  }
}
