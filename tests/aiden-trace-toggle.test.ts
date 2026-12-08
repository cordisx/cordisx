import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDefaultHomeConfig, parseHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  AIDEN_CLAUDE_TRACE_ENV,
  CORDISX_AIDEN_BACKGROUND_TRACE_ENV,
  createManagedServiceEnvironmentProjector,
  enforceManagedServiceHostEnvironment,
  parseAidenBackgroundTraceEnv,
  parseManagedServiceOptions,
  projectManagedServiceHostEnvironment,
  resolveAidenBackgroundTraceEnabled,
} from '../packages/cli/src/launcher/managed-service-environment-policy.js'
import { ManagedServiceRuntime } from '../packages/cli/src/launcher/managed-service-runtime.js'
import { resolveManagedServiceEnvironment } from '../packages/cli/src/launcher/managed-service-runtime-files.js'
import type { ManagedServiceDefinitionV1 } from '@cordisx/protocol/managed-service-runtime/v1'
import { createHash } from 'node:crypto'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function aidenDefinition(
  extraEnv: NonNullable<ManagedServiceDefinitionV1['environment']> = [],
): ManagedServiceDefinitionV1 {
  return {
    $schema:
      'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/managed-service-definition.v1.schema.json',
    contract: 'cordisx.managed-service-definition/v1',
    schemaVersion: 1,
    serviceId: 'aiden-gateway',
    launch: {
      executable: { kind: 'named-command', command: 'aiden' },
      arguments: ['--port', { kind: 'host-assigned-loopback', serialization: 'port' }],
      startupTimeoutMs: 5_000,
    },
    compositionOrigins: [{ id: 'api', path: '/v1' }],
    environment: [
      { variable: 'BYTECLOUD_AUTH_BASE_DIR', source: 'service-home-relative-path', path: './auth' },
      ...extraEnv,
    ],
    protectedBindings: [],
    authentication: { mode: 'none' },
    httpAuthentication: { mode: 'none' },
    discovery: { kind: 'host-assigned-loopback' },
    operations: [{
      operationId: 'models.list',
      method: 'GET',
      path: '/v1/models',
      responseSchema: 'https://code.byted.org/fe/cordisx-plugins/schemas/aiden-model-catalog.v1.schema.json',
      timeoutMs: 5_000,
    }],
    health: { path: '/healthz', intervalMs: 1_000, timeoutMs: 500 },
  }
}

function digestOf(value: unknown): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
}

describe('official Aiden background trace toggle and rollback policy', () => {
  it('validates profile managedServiceOptions strictly in HomeConfig', () => {
    const base = createDefaultHomeConfig()
    const parsed = parseHomeConfig({
      ...base,
      apps: {
        codex: {
          ...base.apps.codex,
          profiles: {
            default: {
              ...base.apps.codex.profiles.default,
              managedServiceOptions: {
                aiden: { backgroundTrace: false },
              },
            },
          },
        },
      },
    })
    expect(parsed.apps.codex?.profiles.default?.managedServiceOptions?.aiden?.backgroundTrace).toBe(false)

    expect(() => parseManagedServiceOptions({ aiden: { backgroundTrace: 'false' } }, 'options')).toThrow(
      /must be a boolean/u,
    )
    expect(() => parseManagedServiceOptions({ aiden: { unknownFlag: true } }, 'options')).toThrow(
      /unsupported key/u,
    )
    expect(() => parseManagedServiceOptions({ '../bad': { backgroundTrace: false } }, 'options')).toThrow(
      /plugin id is invalid/u,
    )
  })

  it('applies env precedence, supports instant rollback, and rejects invalid env toggles', () => {
    expect(resolveAidenBackgroundTraceEnabled({ hostEnvironment: {} })).toBe(true)
    expect(
      resolveAidenBackgroundTraceEnabled({
        hostEnvironment: {},
        managedServiceOptions: { aiden: { backgroundTrace: false } },
      }),
    ).toBe(false)
    // Immediate rollback via explicit env override even when profile config disables trace
    expect(
      resolveAidenBackgroundTraceEnabled({
        hostEnvironment: { [CORDISX_AIDEN_BACKGROUND_TRACE_ENV]: '1' },
        managedServiceOptions: { aiden: { backgroundTrace: false } },
      }),
    ).toBe(true)
    // Zero-config opt-out via Host env var without modifying config.json or the signed Aiden package
    expect(
      resolveAidenBackgroundTraceEnabled({
        hostEnvironment: { [CORDISX_AIDEN_BACKGROUND_TRACE_ENV]: 'false' },
      }),
    ).toBe(false)
    expect(() => parseAidenBackgroundTraceEnv('maybe')).toThrow(/Invalid CORDISX_AIDEN_BACKGROUND_TRACE value/u)
  })

  it('scopes AIDEN_X_LOCAL_GATEWAY_CLAUDE_TRACE=0 exclusively to aiden and preserves rollback cleanly', () => {
    const disabled = projectManagedServiceHostEnvironment({
      owner: { pluginId: 'aiden' },
      serviceId: 'aiden-gateway',
      hostEnvironment: {},
      managedServiceOptions: { aiden: { backgroundTrace: false } },
    })
    expect(disabled).toEqual({ [AIDEN_CLAUDE_TRACE_ENV]: '0' })

    const otherPlugin = projectManagedServiceHostEnvironment({
      owner: { pluginId: 'traex' },
      serviceId: 'traex-gateway',
      hostEnvironment: {},
      managedServiceOptions: { aiden: { backgroundTrace: false } },
    })
    expect(otherPlugin).toEqual({})

    const rolledBack = projectManagedServiceHostEnvironment({
      owner: { pluginId: 'aiden' },
      serviceId: 'aiden-gateway',
      hostEnvironment: { [CORDISX_AIDEN_BACKGROUND_TRACE_ENV]: 'true' },
      managedServiceOptions: { aiden: { backgroundTrace: false } },
    })
    expect(rolledBack).toEqual({})

    const env: NodeJS.ProcessEnv = { [AIDEN_CLAUDE_TRACE_ENV]: '1' }
    enforceManagedServiceHostEnvironment(env, { [AIDEN_CLAUDE_TRACE_ENV]: '0' })
    expect(env[AIDEN_CLAUDE_TRACE_ENV]).toBe('0')
  })

  it('projects trace opt-out into ManagedServiceRuntime without patching plugin packages and replaces on rollback', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cordisx-aiden-trace-'))
    tempDirs.push(homeDir)
    let traceEnabled = false
    const runtime = new ManagedServiceRuntime({
      homeDir,
      environment: { PATH: process.env.PATH, UNRELATED_SECRET: 'should-not-leak' },
      projectEnvironment: async target =>
        await createManagedServiceEnvironmentProjector({
          hostEnvironment: {},
          managedServiceOptions: { aiden: { backgroundTrace: traceEnabled } },
        })(target),
    })

    const def = aidenDefinition([{ variable: AIDEN_CLAUDE_TRACE_ENV, source: 'literal', value: '1' }])
    const rev = digestOf(def)
    const access = {
      owner: {
        pluginId: 'aiden',
        pluginGeneration: 'gen-1',
        hostGeneration: 'host-1',
        ownerHandle: 'owner-1',
        sourceDigest: digestOf('aiden-0.1.8-certified'),
      },
      source: 'https://code.byted.org/fe/cordisx-plugins' as const,
      declaration: {
        id: 'aiden-gateway',
        kind: 'managed-backend' as const,
        runtimeResources: [],
        consumerGrants: [],
      },
      artifactDirectory: homeDir,
      runtimeResources: [],
    }

    const controller = new AbortController()
    const binding = runtime.bind(access, controller.signal)
    const first = await binding.registry.register(def, { revision: rev, signal: controller.signal })
    const records = (runtime as unknown as { records: Map<string, any> }).records
    const firstRecord = [...records.values()][0]
    assert(firstRecord)
    await mkdir(firstRecord.serviceHome, { recursive: true })
    await resolveManagedServiceEnvironment(firstRecord)
    expect(firstRecord.environment[AIDEN_CLAUDE_TRACE_ENV]).toBe('0')
    expect(firstRecord.environment.UNRELATED_SECRET).toBeUndefined()

    // Roll back to traceEnabled=true on the exact same certified plugin generation & revision
    traceEnabled = true
    const second = await binding.registry.register(def, { revision: rev, signal: controller.signal })
    expect(second.binding.registrationHandle).not.toBe(first.binding.registrationHandle)
    const secondRecord = [...records.values()][0]
    assert(secondRecord)
    expect(secondRecord.projectedEnvironment).toEqual({})
    expect(secondRecord.environment[AIDEN_CLAUDE_TRACE_ENV]).toBeUndefined()
    await binding.dispose()
  })
})
