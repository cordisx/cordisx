import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// Resolve from the exact adapter entry, not a different globally installed SDK.
try {
  const [adapter, cwd] = process.argv.slice(2)
  const require = createRequire(adapter)
  const sdk = await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href)
  if (typeof sdk.resolveSettings !== 'function') throw new Error('unavailable')
  const result = await sdk.resolveSettings({ cwd, settingSources: [] })
  if (result.machinePolicy?.didNotLoad !== false || !Array.isArray(result.sources)) throw new Error('unavailable')
  const managed = result.sources.filter(source => source.source === 'managed')
  const routeEnv =
    /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN|AWS_BEARER_TOKEN_BEDROCK|GOOGLE_CLOUD_PROJECT|CLOUD_ML_REGION)/u
  if (
    managed.some(({ settings }) =>
      settings.policyHelper !== undefined || settings.apiKeyHelper !== undefined
      || settings.forceLoginMethod !== undefined || settings.forceLoginGatewayUrl !== undefined
      || settings.forceLoginOrgUUID !== undefined || settings.disableSideloadFlags === true
      || Object.keys(settings.env ?? {}).some(key => routeEnv.test(key))
    )
  ) {
    process.stdout.write('conflict')
  } else {
    process.stdout.write('safe')
  }
} catch {
  // Paths, settings and credentials are intentionally not printed.
  process.exitCode = 1
}
