import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { startPluginGenerationArtifactServer } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { WebDevelopmentGeneration } from '../packages/cli/src/launcher/web-development-generation.js'
import { captureWebDevelopmentRuntime } from '../packages/cli/src/cli/service-web-development-permission.js'
import { ownerTaskPolicy, parseServiceTaskRequest } from '../packages/cli/src/cli/service-renderer-task-operations.js'
import type { CordisXPersistedPermissionPolicyRecord } from '../packages/cli/src/permission-persistence.js'

it('binds declared development scope to the live owner generation and respects an explicit denial', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-policy-'))
  const fixture = path.resolve('examples/plugins/permission-v2-smoke')
  const runtime = JSON.parse(await readFile(path.join(fixture, 'runtime.json'), 'utf8'))
  runtime.$schema =
    'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v8.schema.json'
  runtime.schemaVersion = 8
  const runtimeText = JSON.stringify(runtime)
  const descriptor = {
    $schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-package.v8.schema.json',
    schemaVersion: 8,
    id: runtime.id,
    dependencies: [],
    runtimeManifest: {
      path: './runtime.json',
      schema: runtime.$schema,
      digest: `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`,
    },
  }
  await writeFile(path.join(root, 'cordisx-package.json'), JSON.stringify(descriptor))
  await writeFile(path.join(root, 'runtime.json'), runtimeText)
  await writeFile(path.join(root, 'package.json'), '{"name":"web-development-fixture","version":"1.0.0"}')
  await writeFile(path.join(root, 'index.ts'), 'export default { name: "fixture", apply() {} }')
  const graphRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-graphs-'))
  const server = await startPluginGenerationArtifactServer()
  const owner = new WebDevelopmentGeneration({
    pluginId: 'permission-v2-smoke',
    profileId: 'test',
    ownerGeneration: 'owner',
    entry: path.join(root, 'index.ts'),
    graphRoot,
    server,
    isOwnerCurrent: () => true,
  })
  try {
    const candidate = await owner.prepare()
    owner.publish(candidate)
    const context = {
      profileId: 'test',
      rendererId: 'test-renderer',
      ownerGeneration: 'owner',
      admitted: true,
      signal: new AbortController().signal,
    }
    const principal = {
      pluginId: candidate.build.id,
      source: candidate.build.identitySource,
      moduleGeneration: candidate.generation,
    }
    const request = parseServiceTaskRequest('list', { providerIds: ['codex'] })
    let policies: readonly CordisXPersistedPermissionPolicyRecord[] = []
    const input = {
      owner,
      candidate,
      context,
      principal,
      request,
      current: () => true,
      loadPolicies: async () => policies,
    }
    const allow = await captureWebDevelopmentRuntime(input)
    expect(await allow?.()).toBe(true)
    expect(await captureWebDevelopmentRuntime({ ...input, principal: { ...principal, pluginId: 'other' } }))
      .toBeUndefined()
    expect(await captureWebDevelopmentRuntime({ ...input, context: { ...context, profileId: 'other' } }))
      .toBeUndefined()
    expect(await captureWebDevelopmentRuntime({ ...input, context: { ...context, ownerGeneration: 'other' } }))
      .toBeUndefined()
    expect(
      await captureWebDevelopmentRuntime({
        ...input,
        request: parseServiceTaskRequest('list', { providerIds: ['other'] }),
      }),
    ).toBeUndefined()
    const record = ownerTaskPolicy({
      request,
      manifest: candidate.build.manifest,
      identity: { id: principal.pluginId, source: principal.source },
      profileId: context.profileId,
    })
    policies = [{ ...record, policy: 'deny-persistent' }]
    expect(await allow?.()).toBe(false)
    expect(await captureWebDevelopmentRuntime(input)).toBeUndefined()
    policies = []
    owner.close()
    expect(await allow?.()).toBe(false)
  } finally {
    owner.close()
    await server.close()
  }
})
