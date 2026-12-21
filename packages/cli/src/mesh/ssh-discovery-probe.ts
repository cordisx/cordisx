import { spawn } from 'node:child_process'
import { isValidMeshId, isValidMeshNodeId, isValidMeshPublicKey, type MeshArch, type MeshOs } from './protocol-v1.js'
import { isSafeSshHostAlias, type SshConfigHostEntry } from './ssh-config-parser.js'

const DEFAULT_CONNECT_TIMEOUT_SEC = 4
const MAX_OUTPUT_BYTES = 512 * 1024

export const RUNNING_STATUS_VALUES = new Set(['ready', 'running', 'healthy', 'online', 'active'])

/**
 * Static POSIX `sh` probe script executed on remote SSH hosts.
 * Never interpolates user input; discovers:
 *   1. Default `cordisx` CLI in PATH / common install locations
 *   2. Active `systemctl --user` CordisX units (Linux) with custom `CORDISX_HOME`
 *   3. Running `service-owner` processes (`/proc/<pid>/cmdline` + `environ` on Linux, `ps eww` on macOS)
 * and emits structured delimited sections for every discovered instance.
 */
export const REMOTE_CORDISX_BASE_PROBE_SCRIPT = [
  'PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.nvm/current/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'export PATH',
  'printf \'__CX_OS__=%s\\n\' "$(uname -s 2>/dev/null || true)"',
  'printf \'__CX_ARCH__=%s\\n\' "$(uname -m 2>/dev/null || true)"',
  'printf \'__CX_HOST__=%s\\n\' "$(hostname 2>/dev/null || true)"',
  'BIN="$(command -v cordisx 2>/dev/null || true)"',
  'printf \'__CX_BIN__=%s\\n\' "$BIN"',
  'printf \'__CX_HOME__=%s\\n\' "${CORDISX_HOME:-$HOME/.local/share/cordisx}"',
  'if [ -n "$BIN" ]; then',
  "  printf '__CX_SVC_START__\\n'",
  '  "$BIN" status --mode service --json 2>/dev/null || true',
  "  printf '\\n__CX_SVC_END__\\n'",
  "  printf '__CX_APP_START__\\n'",
  '  "$BIN" status --json 2>/dev/null || true',
  "  printf '\\n__CX_APP_END__\\n'",
  "  printf '__CX_MESH_START__\\n'",
  '  "$BIN" mesh status --json 2>/dev/null || true',
  "  printf '\\n__CX_MESH_END__\\n'",
  'fi',
].join('\n')

export const REMOTE_CORDISX_PROCESS_PROBE_SCRIPT = [
  'CX_SEEN_HOMES=""',
  'CX_INST_COUNT=0',
  'cx_resolve_exec() {',
  '  _cmd="$1"',
  '  case "$_cmd" in',
  '    "") echo "" ;;',
  '    /*) [ -x "$_cmd" ] && echo "$_cmd" || echo "" ;;',
  '    *) command -v "$_cmd" 2>/dev/null || true ;;',
  '  esac',
  '}',
  'cx_probe_inst() {',
  '  _home="$1"; _label="$2"; _node="$3"; _cli="$4"',
  '  [ -n "$_home" ] || return 0',
  '  [ "$CX_INST_COUNT" -lt 16 ] || return 0',
  '  case ":$CX_SEEN_HOMES:" in *":$_home:"*) return 0 ;; esac',
  '  CX_SEEN_HOMES="${CX_SEEN_HOMES:+$CX_SEEN_HOMES:}$_home"',
  '  CX_INST_COUNT=$((CX_INST_COUNT + 1))',
  '  _resolved_node="$(cx_resolve_exec "$_node")"',
  "  printf '__CX_INST_START__\\n'",
  '  printf \'__CX_INST_HOME__=%s\\n\' "$_home"',
  '  printf \'__CX_INST_LABEL__=%s\\n\' "$_label"',
  '  printf \'__CX_INST_NODE__=%s\\n\' "${_resolved_node:-$_node}"',
  '  printf \'__CX_INST_CLI__=%s\\n\' "$_cli"',
  "  printf '__CX_INST_SVC_START__\\n'",
  '  if [ -n "$_cli" ] && [ -f "$_cli" ] && [ -n "$_resolved_node" ]; then',
  '    CORDISX_HOME="$_home" "$_resolved_node" "$_cli" status --mode service --json 2>/dev/null || true',
  '  elif [ -z "$_cli" ] && [ -n "$_resolved_node" ]; then',
  '    CORDISX_HOME="$_home" "$_resolved_node" status --mode service --json 2>/dev/null || true',
  '  elif [ -n "$BIN" ]; then',
  '    CORDISX_HOME="$_home" "$BIN" status --mode service --json 2>/dev/null || true',
  '  fi',
  "  printf '\\n__CX_INST_SVC_END__\\n'",
  "  printf '__CX_INST_MESH_START__\\n'",
  '  if [ -n "$_cli" ] && [ -f "$_cli" ] && [ -n "$_resolved_node" ]; then',
  '    CORDISX_HOME="$_home" "$_resolved_node" "$_cli" mesh status --json 2>/dev/null || true',
  '  elif [ -z "$_cli" ] && [ -n "$_resolved_node" ]; then',
  '    CORDISX_HOME="$_home" "$_resolved_node" mesh status --json 2>/dev/null || true',
  '  elif [ -n "$BIN" ]; then',
  '    CORDISX_HOME="$_home" "$BIN" mesh status --json 2>/dev/null || true',
  '  fi',
  "  printf '\\n__CX_INST_MESH_END__\\n'",
  "  printf '__CX_INST_END__\\n'",
  '}',
  'if command -v systemctl >/dev/null 2>&1; then',
  "  for _unit in $(systemctl --user list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk 'tolower($1) ~ /cordisx/ {print $1}'); do",
  '    _mpid="$(systemctl --user show "$_unit" --property=MainPID --value 2>/dev/null || true)"',
  '    _u_home=""',
  '    _u_node=""; _u_cli=""',
  '    if [ -n "$_mpid" ] && [ "$_mpid" != "0" ] && [ -r "/proc/$_mpid/cmdline" ]; then',
  '      _cmd_lines="$(tr \'\\0\' \'\\n\' < "/proc/$_mpid/cmdline" 2>/dev/null || true)"',
  '      _u_node="$(printf \'%s\\n\' "$_cmd_lines" | sed -n \'1p\')"',
  '      _arg1="$(printf \'%s\\n\' "$_cmd_lines" | sed -n \'2p\')"',
  '      case "$_arg1" in *.js|*.mjs|*.cjs|*.ts) _u_cli="$_arg1" ;; esac',
  '      if [ -r "/proc/$_mpid/environ" ]; then',
  "        _u_home=\"$(tr '\\0' '\\n' < \"/proc/$_mpid/environ\" 2>/dev/null | sed -n 's/^CORDISX_HOME=//p' | head -n 1)\"",
  '      fi',
  '    fi',
  '    if [ -z "$_u_home" ]; then',
  '      _env_prop="$(systemctl --user show "$_unit" --property=Environment --value 2>/dev/null || true)"',
  '      for _tok in $_env_prop; do',
  '        _tok="${_tok#\\"}"; _tok="${_tok%\\"}"',
  '        case "$_tok" in CORDISX_HOME=*) _u_home="${_tok#CORDISX_HOME=}" ;; esac',
  '      done',
  '    fi',
  '    [ -n "$_u_home" ] || _u_home="$HOME/.local/share/cordisx"',
  '    _u_label="${_unit%.service}"',
  '    cx_probe_inst "$_u_home" "$_u_label" "$_u_node" "$_u_cli"',
  '  done',
  'fi',
  'if [ -d /proc ]; then',
  '  for _cmdfile in /proc/[0-9]*/cmdline; do',
  '    [ -r "$_cmdfile" ] || continue',
  '    _cmd_lines="$(tr \'\\0\' \'\\n\' < "$_cmdfile" 2>/dev/null || true)"',
  '    case "$_cmd_lines" in *service-owner*) ;; *) continue ;; esac',
  '    case "$_cmd_lines" in *cordisx*|*cli.js*|*cli.ts*) ;; *) continue ;; esac',
  '    _pid_dir="${_cmdfile%/cmdline}"',
  '    [ -r "$_pid_dir/environ" ] || continue',
  "    _p_home=\"$(tr '\\0' '\\n' < \"$_pid_dir/environ\" 2>/dev/null | sed -n 's/^CORDISX_HOME=//p' | head -n 1)\"",
  '    if [ -z "$_p_home" ]; then',
  "      _p_user_home=\"$(tr '\\0' '\\n' < \"$_pid_dir/environ\" 2>/dev/null | sed -n 's/^HOME=//p' | head -n 1)\"",
  '      [ -n "$_p_user_home" ] && _p_home="$_p_user_home/.local/share/cordisx"',
  '    fi',
  '    [ -n "$_p_home" ] || continue',
  '    _p_node="$(printf \'%s\\n\' "$_cmd_lines" | sed -n \'1p\')"',
  '    _p_arg1="$(printf \'%s\\n\' "$_cmd_lines" | sed -n \'2p\')"',
  '    _p_cli=""',
  '    case "$_p_arg1" in *.js|*.mjs|*.cjs|*.ts) _p_cli="$_p_arg1" ;; esac',
  '    _p_label=""',
  '    if [ -r "$_pid_dir/cgroup" ]; then',
  '      _p_label="$(sed -n \'s/.*\\/\\([^\\/]*cordisx[^\\/]*\\)\\.service.*/\\1/p\' "$_pid_dir/cgroup" 2>/dev/null | head -n 1)"',
  '    fi',
  '    cx_probe_inst "$_p_home" "$_p_label" "$_p_node" "$_p_cli"',
  '  done',
  'else',
  '  ps eww -axo command= 2>/dev/null | while IFS= read -r _line; do',
  '    case "$_line" in *service-owner*) ;; *) continue ;; esac',
  '    case "$_line" in *cordisx*|*cli.js*|*cli.ts*) ;; *) continue ;; esac',
  '    _p_home="$(printf \'%s\\n\' "$_line" | sed -n \'s/.*CORDISX_HOME=\\([^ ]*\\).*/\\1/p\')"',
  '    if [ -z "$_p_home" ]; then if [ -d "$HOME/.cordisx" ]; then _p_home="$HOME/.cordisx"; else _p_home="$HOME/.local/share/cordisx"; fi; fi',
  '    _p_node="$(printf \'%s\\n\' "$_line" | awk \'{print $1}\')"',
  '    _p_arg1="$(printf \'%s\\n\' "$_line" | awk \'{print $2}\')"',
  '    _p_cli=""',
  '    case "$_p_arg1" in *.js|*.mjs|*.cjs|*.ts) _p_cli="$_p_arg1" ;; esac',
  '    cx_probe_inst "$_p_home" "" "$_p_node" "$_p_cli"',
  '  done',
  'fi',
].join('\n')

export const REMOTE_CORDISX_PROBE_SCRIPT = [
  REMOTE_CORDISX_BASE_PROBE_SCRIPT,
  REMOTE_CORDISX_PROCESS_PROBE_SCRIPT,
].join('\n')

export function getRemoteCordisxProbeScript(enableProcessDiscovery = true): string {
  return enableProcessDiscovery ? REMOTE_CORDISX_PROBE_SCRIPT : REMOTE_CORDISX_BASE_PROBE_SCRIPT
}

export type SshProbeState = 'ready' | 'service-stopped' | 'not-installed' | 'ssh-unreachable'

export type SshProbeReasonCode =
  | 'ok'
  | 'cordisx-stopped'
  | 'cordisx-not-found'
  | 'ssh-timeout'
  | 'ssh-auth-failed'
  | 'ssh-unreachable'
  | 'invalid-host-alias'

export type SshDiscoverySource = 'ssh-cli' | 'ssh-process' | 'http-probe'

export interface SshCordisxProbeResult {
  readonly hostAlias: string
  readonly reachable: boolean
  readonly verified: boolean
  readonly probeState: SshProbeState
  readonly reasonCode: SshProbeReasonCode
  readonly reason: string
  readonly status?: string
  readonly version?: string
  readonly meshId?: string
  readonly nodeId?: string
  readonly nodeName?: string
  readonly publicKey?: string
  readonly webPort?: number
  readonly apiPort?: number
  readonly platform?: MeshOs
  readonly arch?: MeshArch
  readonly cordisxHome?: string
  readonly instanceLabel?: string
  readonly runtimeNodePath?: string
  readonly runtimeCliPath?: string
  readonly endpointUrl?: string
  readonly discoverySource?: SshDiscoverySource
  readonly httpReachable?: boolean
  readonly probeDurationMs: number
}

export interface SshProbeExecOutput {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type SshProbeRunner = (input: {
  readonly hostAlias: string
  readonly entry: SshConfigHostEntry
  readonly args: readonly string[]
  readonly script: string
  readonly timeoutMs: number
}) => Promise<SshProbeExecOutput>

export function buildHttpEndpointUrl(hostName: string, port: number): string {
  const hostPart = hostName.includes(':') && !hostName.startsWith('[')
    ? `[${hostName}]`
    : hostName
  return `http://${hostPart}:${port}`
}

function normalizePlatform(raw: unknown): MeshOs | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower.includes('darwin') || lower.includes('macos')) return 'darwin'
  if (lower.includes('linux') || lower.includes('android')) return 'linux'
  if (lower.includes('win') || lower.includes('mingw') || lower.includes('msys')) return 'win32'
  return undefined
}

function normalizeArch(raw: unknown): MeshArch | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'arm64' || lower === 'aarch64') return 'arm64'
  if (lower === 'x64' || lower === 'x86_64' || lower === 'amd64') return 'x64'
  return undefined
}

export function extractPortFromUrl(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 65_535) return raw
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.port) {
      const port = Number.parseInt(parsed.port, 10)
      if (Number.isSafeInteger(port) && port >= 1 && port <= 65_535) return port
    }
    return parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : undefined
  } catch {
    return undefined
  }
}

export function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : null
      } catch {
        return null
      }
    }
    return null
  }
}

function extractDelimitedSection(stdout: string, startMarker: string, endMarker: string): string {
  const startIdx = stdout.indexOf(startMarker)
  if (startIdx < 0) return ''
  const contentStart = startIdx + startMarker.length
  const endIdx = stdout.indexOf(endMarker, contentStart)
  if (endIdx < 0) return ''
  return stdout.slice(contentStart, endIdx).trim()
}

function extractAllDelimitedSections(stdout: string, startMarker: string, endMarker: string): string[] {
  const sections: string[] = []
  let cursor = 0
  while (cursor < stdout.length) {
    const startIdx = stdout.indexOf(startMarker, cursor)
    if (startIdx < 0) break
    const contentStart = startIdx + startMarker.length
    const endIdx = stdout.indexOf(endMarker, contentStart)
    if (endIdx < 0) break
    sections.push(stdout.slice(contentStart, endIdx).trim())
    cursor = endIdx + endMarker.length
  }
  return sections
}

function extractLineMarker(stdout: string, prefix: string): string {
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim()
  }
  return ''
}

function classifySshFailure(stderr: string, timedOut: boolean): {
  readonly reasonCode: SshProbeReasonCode
  readonly reason: string
} {
  if (timedOut) return { reasonCode: 'ssh-timeout', reason: 'SSH connection timed out' }
  const lower = stderr.toLowerCase()
  if (
    lower.includes('permission denied')
    || lower.includes('authentication failed')
    || lower.includes('host key verification failed')
    || lower.includes('no such identity')
    || lower.includes('publickey')
  ) {
    return { reasonCode: 'ssh-auth-failed', reason: 'SSH non-interactive authentication not ready' }
  }
  if (lower.includes('timed out') || lower.includes('operation timed out')) {
    return { reasonCode: 'ssh-timeout', reason: 'SSH connection timed out' }
  }
  return { reasonCode: 'ssh-unreachable', reason: 'SSH host unreachable' }
}

function deriveLabelFromHome(cordisxHome: string): string | undefined {
  const cleaned = cordisxHome.replace(/\/+$/u, '')
  const segments = cleaned.split('/').filter(Boolean)
  const last = segments[segments.length - 1]
  if (!last || last === 'cordisx' || last === '.cordisx') return undefined
  return last
}

function extractMeshEndpointPort(meshSelf: Record<string, unknown> | null): number | undefined {
  if (!meshSelf || !Array.isArray(meshSelf.endpoints)) return undefined
  for (const ep of meshSelf.endpoints) {
    if (ep && typeof ep === 'object' && typeof (ep as { url?: unknown }).url === 'string') {
      const port = extractPortFromUrl((ep as { url: string }).url)
      if (port !== undefined) return port
    }
  }
  return undefined
}

function buildProbeFromStatusAndMesh(input: {
  readonly hostAlias: string
  readonly hostName?: string
  readonly svcJson: Record<string, unknown> | null
  readonly appJson?: Record<string, unknown> | null
  readonly meshJson: Record<string, unknown> | null
  readonly detectedPlatform?: MeshOs
  readonly detectedArch?: MeshArch
  readonly remoteHostName?: string
  readonly cordisxHome?: string
  readonly instanceLabel?: string
  readonly runtimeNodePath?: string
  readonly runtimeCliPath?: string
  readonly discoverySource: SshDiscoverySource
  readonly probeDurationMs: number
}): SshCordisxProbeResult {
  const svcStatus = typeof input.svcJson?.status === 'string' ? input.svcJson.status.trim().toLowerCase() : ''
  const appStatus = typeof input.appJson?.status === 'string' ? input.appJson.status.trim().toLowerCase() : ''
  const primaryJson = RUNNING_STATUS_VALUES.has(svcStatus)
    ? input.svcJson
    : RUNNING_STATUS_VALUES.has(appStatus)
    ? input.appJson
    : (input.svcJson ?? input.appJson ?? null)
  const effectiveStatus = RUNNING_STATUS_VALUES.has(svcStatus)
    ? svcStatus
    : RUNNING_STATUS_VALUES.has(appStatus)
    ? appStatus
    : (svcStatus || appStatus || 'stopped')

  const meshSelf = input.meshJson && typeof input.meshJson.self === 'object' && input.meshJson.self !== null
    ? input.meshJson.self as Record<string, unknown>
    : null
  const meshCaps = meshSelf && typeof meshSelf.capabilities === 'object' && meshSelf.capabilities !== null
    ? meshSelf.capabilities as Record<string, unknown>
    : null

  const version = typeof primaryJson?.version === 'string' && primaryJson.version.trim()
    ? primaryJson.version.trim()
    : typeof meshSelf?.cordisxVersion === 'string' && meshSelf.cordisxVersion.trim()
    ? meshSelf.cordisxVersion.trim()
    : undefined
  const rawMeshId = typeof input.meshJson?.meshId === 'string'
    ? input.meshJson.meshId.trim()
    : typeof meshSelf?.meshId === 'string'
    ? meshSelf.meshId.trim()
    : undefined
  const meshId = rawMeshId && isValidMeshId(rawMeshId) ? rawMeshId : undefined
  const nodeId = typeof meshSelf?.nodeId === 'string' && isValidMeshNodeId(meshSelf.nodeId.trim())
    ? meshSelf.nodeId.trim()
    : undefined
  const publicKey = typeof meshSelf?.publicKey === 'string' && isValidMeshPublicKey(meshSelf.publicKey.trim())
    ? meshSelf.publicKey.trim()
    : undefined
  const label = input.instanceLabel?.trim()
    || (input.cordisxHome ? deriveLabelFromHome(input.cordisxHome) : undefined)
  const nodeName = typeof meshSelf?.displayName === 'string' && meshSelf.displayName.trim()
    ? meshSelf.displayName.trim()
    : label || input.remoteHostName || undefined
  const webPort = extractPortFromUrl(primaryJson?.webPort ?? primaryJson?.webOrigin)
    ?? extractMeshEndpointPort(meshSelf)
  const apiPort = extractPortFromUrl(primaryJson?.apiPort ?? primaryJson?.modelApiUrl)
  const platform = normalizePlatform(meshCaps?.os) ?? input.detectedPlatform
  const arch = normalizeArch(meshCaps?.arch) ?? input.detectedArch
  const verified = RUNNING_STATUS_VALUES.has(effectiveStatus)
  const endpointUrl = webPort !== undefined && input.hostName
    ? buildHttpEndpointUrl(input.hostName, webPort)
    : undefined

  return {
    hostAlias: input.hostAlias,
    reachable: true,
    verified,
    probeState: verified ? 'ready' : 'service-stopped',
    reasonCode: verified ? 'ok' : 'cordisx-stopped',
    reason: verified ? 'CordisX service is running' : 'CordisX is installed but service is not running',
    status: effectiveStatus,
    ...(version ? { version } : {}),
    ...(meshId ? { meshId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(publicKey ? { publicKey } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
    ...(apiPort !== undefined ? { apiPort } : {}),
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(input.cordisxHome ? { cordisxHome: input.cordisxHome } : {}),
    ...(label ? { instanceLabel: label } : {}),
    ...(input.runtimeNodePath ? { runtimeNodePath: input.runtimeNodePath } : {}),
    ...(input.runtimeCliPath ? { runtimeCliPath: input.runtimeCliPath } : {}),
    ...(endpointUrl ? { endpointUrl } : {}),
    discoverySource: input.discoverySource,
    probeDurationMs: input.probeDurationMs,
  }
}

export function normalizeCordisxHome(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/')
  if (!trimmed) return undefined
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, '') : trimmed
}

function mergeTwoProbes(base: SshCordisxProbeResult, incoming: SshCordisxProbeResult): SshCordisxProbeResult {
  const preferIncoming = incoming.verified && !base.verified
  const primary = preferIncoming ? incoming : base
  const secondary = preferIncoming ? base : incoming
  const instanceLabel = primary.instanceLabel ?? secondary.instanceLabel
  const cordisxHome = normalizeCordisxHome(primary.cordisxHome) ?? normalizeCordisxHome(secondary.cordisxHome)
  const runtimeSource = primary.runtimeCliPath
    ? primary
    : secondary.runtimeCliPath
    ? secondary
    : primary.runtimeNodePath
    ? primary
    : secondary
  const runtimeNodePath = runtimeSource.runtimeNodePath ?? primary.runtimeNodePath ?? secondary.runtimeNodePath
  const runtimeCliPath = primary.runtimeCliPath ?? secondary.runtimeCliPath
  const endpointUrl = primary.endpointUrl ?? secondary.endpointUrl
  const webPort = primary.webPort ?? secondary.webPort
  const apiPort = primary.apiPort ?? secondary.apiPort
  const version = primary.version ?? secondary.version
  const meshId = primary.meshId ?? secondary.meshId
  const nodeId = primary.nodeId ?? secondary.nodeId
  const primaryNodeNameIsFallback = !primary.nodeName
    || primary.nodeName === primary.instanceLabel
    || primary.nodeName === primary.hostAlias
  const secondaryNodeNameIsRicher = Boolean(
    secondary.nodeName
      && secondary.nodeName !== secondary.instanceLabel
      && secondary.nodeName !== secondary.hostAlias,
  )
  const nodeName = primaryNodeNameIsFallback && secondaryNodeNameIsRicher
    ? secondary.nodeName
    : primary.nodeName ?? secondary.nodeName
  const publicKey = primary.publicKey ?? secondary.publicKey
  const platform = primary.platform ?? secondary.platform
  const arch = primary.arch ?? secondary.arch
  const httpReachable = primary.httpReachable ?? secondary.httpReachable
  const discoverySource = primary.discoverySource === 'http-probe' && secondary.discoverySource
      && secondary.discoverySource !== 'http-probe'
    ? secondary.discoverySource
    : cordisxHome && (primary.discoverySource === 'ssh-process' || secondary.discoverySource === 'ssh-process')
    ? 'ssh-process'
    : primary.discoverySource ?? secondary.discoverySource

  return {
    ...primary,
    ...(version ? { version } : {}),
    ...(meshId ? { meshId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(publicKey ? { publicKey } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
    ...(apiPort !== undefined ? { apiPort } : {}),
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(cordisxHome ? { cordisxHome } : {}),
    ...(instanceLabel ? { instanceLabel } : {}),
    ...(runtimeNodePath ? { runtimeNodePath } : {}),
    ...(runtimeCliPath ? { runtimeCliPath } : {}),
    ...(endpointUrl ? { endpointUrl } : {}),
    ...(discoverySource ? { discoverySource } : {}),
    ...(httpReachable !== undefined ? { httpReachable } : {}),
  }
}

function probesMatchSameInstance(a: SshCordisxProbeResult, b: SshCordisxProbeResult): boolean {
  const nodeIdA = a.nodeId?.trim() || undefined
  const nodeIdB = b.nodeId?.trim() || undefined
  if (nodeIdA && nodeIdB) return nodeIdA === nodeIdB
  const homeA = normalizeCordisxHome(a.cordisxHome)
  const homeB = normalizeCordisxHome(b.cordisxHome)
  if (homeA && homeB && homeA === homeB) return true
  if (a.webPort !== undefined && b.webPort !== undefined && a.webPort === b.webPort) return true
  if (homeA && homeB && homeA !== homeB) return false
  if (a.webPort !== undefined && b.webPort !== undefined && a.webPort !== b.webPort) return false
  return a.webPort === undefined && b.webPort === undefined && (!homeA || !homeB)
}

/**
 * Deduplicate multi-instance probe results for one SSH host by nodeId, normalized
 * cordisxHome, webPort, and portless default-instance fallback, merging richer metadata.
 */
export function deduplicateSshHostProbes(
  probes: readonly SshCordisxProbeResult[],
): readonly SshCordisxProbeResult[] {
  const result: SshCordisxProbeResult[] = []
  for (const raw of probes) {
    const normalizedHome = normalizeCordisxHome(raw.cordisxHome)
    const probe = normalizedHome && normalizedHome !== raw.cordisxHome
      ? { ...raw, cordisxHome: normalizedHome }
      : raw
    const matchingIndices: number[] = []
    for (let i = 0; i < result.length; i += 1) {
      if (probesMatchSameInstance(result[i]!, probe)) matchingIndices.push(i)
    }
    if (matchingIndices.length === 0) {
      result.push(probe)
    } else {
      let merged = mergeTwoProbes(result[matchingIndices[0]!]!, probe)
      for (let j = matchingIndices.length - 1; j >= 1; j -= 1) {
        const idx = matchingIndices[j]!
        merged = mergeTwoProbes(merged, result[idx]!)
        result.splice(idx, 1)
      }
      result[matchingIndices[0]!] = merged
    }
  }
  return result
}

/**
 * Parse remote SSH probe stdout into one or more `SshCordisxProbeResult` entries
 * (supporting default PATH `cordisx` + multiple systemd/process custom-`CORDISX_HOME` instances).
 */
export function parseRemoteCordisxProbeInstances(
  hostAlias: string,
  execOutput: SshProbeExecOutput,
  probeDurationMs: number,
  hostName?: string,
): readonly SshCordisxProbeResult[] {
  if (execOutput.timedOut || execOutput.exitCode !== 0) {
    const failure = classifySshFailure(execOutput.stderr, Boolean(execOutput.timedOut))
    return [{
      hostAlias,
      reachable: false,
      verified: false,
      probeState: 'ssh-unreachable',
      reasonCode: failure.reasonCode,
      reason: failure.reason,
      probeDurationMs,
    }]
  }

  const stdout = execOutput.stdout.trim()
  const hasMarkers = stdout.includes('__CX_BIN__=')
    || stdout.includes('__CX_SVC_START__')
    || stdout.includes('__CX_INST_START__')

  if (!hasMarkers) {
    const direct = tryParseJsonObject(stdout)
    if (!direct) {
      return [{
        hostAlias,
        reachable: true,
        verified: false,
        probeState: 'not-installed',
        reasonCode: 'cordisx-not-found',
        reason: 'CordisX CLI not detected on remote host',
        probeDurationMs,
      }]
    }
    const rawStatus = typeof direct.status === 'string' ? direct.status.trim().toLowerCase() : ''
    const installed = direct.installed !== false && rawStatus !== 'not-installed'
    const platform = normalizePlatform(direct.platform)
    const arch = normalizeArch(direct.arch)
    if (!installed) {
      return [{
        hostAlias,
        reachable: true,
        verified: false,
        probeState: 'not-installed',
        reasonCode: 'cordisx-not-found',
        reason: 'CordisX CLI not detected on remote host',
        ...(platform ? { platform } : {}),
        ...(arch ? { arch } : {}),
        probeDurationMs,
      }]
    }
    const verified = RUNNING_STATUS_VALUES.has(rawStatus)
    const webPort = extractPortFromUrl(direct.webPort ?? direct.webOrigin)
    const apiPort = extractPortFromUrl(direct.apiPort ?? direct.modelApiUrl)
    const version = typeof direct.version === 'string' && direct.version.trim() ? direct.version.trim() : undefined
    const meshId = typeof direct.meshId === 'string' && isValidMeshId(direct.meshId.trim())
      ? direct.meshId.trim()
      : undefined
    const nodeId = typeof direct.nodeId === 'string' && isValidMeshNodeId(direct.nodeId.trim())
      ? direct.nodeId.trim()
      : undefined
    const nodeName = typeof direct.nodeName === 'string' && direct.nodeName.trim()
      ? direct.nodeName.trim()
      : typeof direct.displayName === 'string' && direct.displayName.trim()
      ? direct.displayName.trim()
      : undefined
    const publicKey = typeof direct.publicKey === 'string' && isValidMeshPublicKey(direct.publicKey.trim())
      ? direct.publicKey.trim()
      : undefined
    const cordisxHome = typeof direct.cordisxHome === 'string' && direct.cordisxHome.trim()
      ? direct.cordisxHome.trim()
      : undefined
    const instanceLabel = typeof direct.instanceLabel === 'string' && direct.instanceLabel.trim()
      ? direct.instanceLabel.trim()
      : undefined
    const endpointUrl = webPort !== undefined && hostName
      ? buildHttpEndpointUrl(hostName, webPort)
      : undefined

    return [{
      hostAlias,
      reachable: true,
      verified,
      probeState: verified ? 'ready' : 'service-stopped',
      reasonCode: verified ? 'ok' : 'cordisx-stopped',
      reason: verified ? 'CordisX service is running' : 'CordisX is installed but service is not running',
      ...(rawStatus ? { status: rawStatus } : {}),
      ...(version ? { version } : {}),
      ...(meshId ? { meshId } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(nodeName ? { nodeName } : {}),
      ...(publicKey ? { publicKey } : {}),
      ...(webPort !== undefined ? { webPort } : {}),
      ...(apiPort !== undefined ? { apiPort } : {}),
      ...(platform ? { platform } : {}),
      ...(arch ? { arch } : {}),
      ...(cordisxHome ? { cordisxHome } : {}),
      ...(instanceLabel ? { instanceLabel } : {}),
      ...(endpointUrl ? { endpointUrl } : {}),
      discoverySource: 'ssh-cli',
      probeDurationMs,
    }]
  }

  const detectedPlatform = normalizePlatform(extractLineMarker(stdout, '__CX_OS__='))
  const detectedArch = normalizeArch(extractLineMarker(stdout, '__CX_ARCH__='))
  const remoteHostName = extractLineMarker(stdout, '__CX_HOST__=')
  const binPath = extractLineMarker(stdout, '__CX_BIN__=')
  const defaultHome = normalizeCordisxHome(extractLineMarker(stdout, '__CX_HOME__='))

  const collected: SshCordisxProbeResult[] = []

  // 1. Parse multi-instance process/systemd blocks first (they carry CORDISX_HOME & unit label).
  const instanceBlocks = extractAllDelimitedSections(stdout, '__CX_INST_START__', '__CX_INST_END__')
  for (const block of instanceBlocks) {
    const instHome = normalizeCordisxHome(extractLineMarker(block, '__CX_INST_HOME__='))
    const instLabel = extractLineMarker(block, '__CX_INST_LABEL__=')
    const instNode = extractLineMarker(block, '__CX_INST_NODE__=')
    const instCli = extractLineMarker(block, '__CX_INST_CLI__=')
    const instSvc = tryParseJsonObject(extractDelimitedSection(block, '__CX_INST_SVC_START__', '__CX_INST_SVC_END__'))
    const instMesh = tryParseJsonObject(
      extractDelimitedSection(block, '__CX_INST_MESH_START__', '__CX_INST_MESH_END__'),
    )
    if (!instSvc && !instMesh) continue
    collected.push(buildProbeFromStatusAndMesh({
      hostAlias,
      ...(hostName ? { hostName } : {}),
      svcJson: instSvc,
      meshJson: instMesh,
      ...(detectedPlatform ? { detectedPlatform } : {}),
      ...(detectedArch ? { detectedArch } : {}),
      ...(remoteHostName ? { remoteHostName } : {}),
      ...(instHome ? { cordisxHome: instHome } : {}),
      ...(instLabel ? { instanceLabel: instLabel } : {}),
      ...(instNode ? { runtimeNodePath: instNode } : {}),
      ...(instCli ? { runtimeCliPath: instCli } : {}),
      discoverySource: 'ssh-process',
      probeDurationMs,
    }))
  }

  // 2. Parse default PATH `cordisx` block if present.
  if (binPath) {
    const svcJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_SVC_START__', '__CX_SVC_END__'))
    const appJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_APP_START__', '__CX_APP_END__'))
    const meshJson = tryParseJsonObject(extractDelimitedSection(stdout, '__CX_MESH_START__', '__CX_MESH_END__'))
    collected.push(buildProbeFromStatusAndMesh({
      hostAlias,
      ...(hostName ? { hostName } : {}),
      svcJson,
      appJson,
      meshJson,
      ...(detectedPlatform ? { detectedPlatform } : {}),
      ...(detectedArch ? { detectedArch } : {}),
      ...(remoteHostName ? { remoteHostName } : {}),
      ...(defaultHome ? { cordisxHome: defaultHome } : {}),
      runtimeNodePath: binPath,
      discoverySource: 'ssh-cli',
      probeDurationMs,
    }))
  }

  const deduped = deduplicateSshHostProbes(collected)
  const verified = deduped.filter(item => item.verified)
  if (verified.length > 0) return verified
  if (deduped.length > 0) return [deduped[0]!]

  return [{
    hostAlias,
    reachable: true,
    verified: false,
    probeState: 'not-installed',
    reasonCode: 'cordisx-not-found',
    reason: 'CordisX CLI not detected on remote host',
    ...(detectedPlatform ? { platform: detectedPlatform } : {}),
    ...(detectedArch ? { arch: detectedArch } : {}),
    probeDurationMs,
  }]
}

export function buildSshProbeArgs(
  hostAlias: string,
  connectTimeoutSec = DEFAULT_CONNECT_TIMEOUT_SEC,
  enableProcessDiscovery = true,
): readonly string[] {
  if (!isSafeSshHostAlias(hostAlias)) {
    throw new Error(`Unsafe SSH host alias "${hostAlias}"`)
  }
  const timeoutSec = Math.max(1, Math.min(30, Math.trunc(connectTimeoutSec)))
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeoutSec}`,
    '-o',
    'NumberOfPasswordPrompts=0',
    '--',
    hostAlias,
    getRemoteCordisxProbeScript(enableProcessDiscovery),
  ]
}

export async function spawnSshCommand(input: {
  readonly args: readonly string[]
  readonly timeoutMs: number
}): Promise<SshProbeExecOutput> {
  return await new Promise<SshProbeExecOutput>(resolve => {
    const child = spawn('ssh', [...input.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr, timedOut })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill races.
      }
      finish(null)
    }, input.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_OUTPUT_BYTES - stdout.length))
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8', 0, Math.min(chunk.length, MAX_OUTPUT_BYTES - stderr.length))
      }
    })
    child.on('error', err => {
      stderr += err.message
      finish(1)
    })
    child.on('close', code => finish(code))
  })
}
