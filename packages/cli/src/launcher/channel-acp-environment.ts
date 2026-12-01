import type { ChannelExternalRuntime } from './channel-external-records.js'

// ACP workers inherit only operating-system and transport settings. Provider and
// Channel credentials must not follow the host's entire environment into them.
const inherited = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'CORDISX_HOME',
  'CORDISX_PROFILE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_TELEMETRY',
  'DISABLE_AUTOUPDATER',
])

/** Project only settings needed by the selected worker; MCP values travel separately. */
export function channelAcpEnvironment(
  source: NodeJS.ProcessEnv,
  runtime: ChannelExternalRuntime,
  apiKeyEnv?: string,
): NodeJS.ProcessEnv {
  if (apiKeyEnv && inherited.has(apiKeyEnv)) throw new Error('MODEL_SERVICE_KEY_ENV_INVALID')
  if (runtime === 'agy' && apiKeyEnv === 'GEMINI_HOME' || runtime === 'dsh' && apiKeyEnv === 'DSH_HOME') {
    throw new Error('MODEL_SERVICE_KEY_ENV_INVALID')
  }
  const names = new Set(inherited)
  if (runtime === 'agy') {
    for (
      const name of [
        'GEMINI_HOME',
        'AGY_LLM_GATEWAY_URL',
        'AGY_LLM_GATEWAY_API_KEY',
        'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
        'AGY_LLM_GATEWAY_MODELS',
      ]
    ) names.add(name)
  }
  if (runtime === 'dsh') {
    names.add('DSH_HOME')
    names.add('CORDISX_DSH_SERVICE_KEY')
  }
  return Object.fromEntries(Object.entries(source).filter(([name]) => names.has(name)))
}
