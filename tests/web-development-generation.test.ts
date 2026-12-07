import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { startPluginGenerationArtifactServer } from '../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { WebDevelopmentGeneration } from '../packages/cli/src/launcher/web-development-generation.js'

it('publishes only owner-selected source graphs and retires replaced or discarded generations', async () => {
  const graphRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-test-'))
  const server = await startPluginGenerationArtifactServer()
  let ownerCurrent = true
  const entry = path.resolve('tests/fixtures/send-confetti-plugin/src/send-confetti.ts')
  const development = new WebDevelopmentGeneration({
    pluginId: 'send-confetti',
    profileId: 'test',
    ownerGeneration: 'owner',
    entry,
    graphRoot,
    server,
    isOwnerCurrent: () => ownerCurrent,
  })
  try {
    const first = await development.prepare()
    expect(server.isActiveLease(first.lease)).toBe(true)
    expect(development.isCurrent(first)).toBe(false)
    development.publish(first)
    expect(development.isCurrent(first)).toBe(true)
    const firstDocument = await development.leaseFor(first)
    const secondDocument = await development.leaseFor(first)
    development.releaseRendererLease(first, firstDocument)
    expect(server.isActiveLease(firstDocument)).toBe(false)
    expect(server.isActiveLease(secondDocument)).toBe(true)
    const rejected = await development.prepare()
    development.discard(rejected)
    expect(server.isActiveLease(rejected.lease)).toBe(false)
    expect(development.isCurrent(first)).toBe(true)
    const second = await development.prepare()
    development.publish(second)
    expect(development.isCurrent(first)).toBe(false)
    expect(server.isActiveLease(first.lease)).toBe(false)
    expect(server.isActiveLease(secondDocument)).toBe(false)
    expect(development.isCurrent(second)).toBe(true)
    ownerCurrent = false
    expect(development.isCurrent(second)).toBe(false)
    await expect(development.prepare()).rejects.toThrow('web-development-unavailable')
  } finally {
    development.close()
    await server.close()
  }
})

it('does not give a selected source another plugin identity', async () => {
  const graphRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-web-development-test-'))
  const server = await startPluginGenerationArtifactServer()
  const development = new WebDevelopmentGeneration({
    pluginId: 'other-plugin',
    profileId: 'test',
    ownerGeneration: 'owner',
    entry: path.resolve('tests/fixtures/send-confetti-plugin/src/send-confetti.ts'),
    graphRoot,
    server,
    isOwnerCurrent: () => true,
  })
  try {
    await expect(development.prepare()).rejects.toThrow('web-development-build-invalid')
  } finally {
    development.close()
    await server.close()
  }
})
