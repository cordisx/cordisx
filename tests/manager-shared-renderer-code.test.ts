import { brotliDecompressSync } from 'node:zlib'
import { StandaloneRendererSource } from '../packages/cli/src/launcher/standalone-renderer-source.js'
import { describe, expect, it } from 'vitest'
import {
  managerBundleContains,
  ManagerHostCodeEncoder,
  ManagerHostCodeReader,
} from '../packages/cli/src/cli/manager-shared-renderer-code.js'

describe('owner-only immutable Manager runtime transfer', () => {
  it('shares only the compiler output, keeps per-renderer launches independent, and invalidates changed code', async () => {
    const encoder = new ManagerHostCodeEncoder()
    const reader = new ManagerHostCodeReader()
    const first = await reader.decode(
      await encoder.encodeSource(new StandaloneRendererSource('host-A', '\nlaunch-one'), ''),
      undefined,
    )
    if (!('shared' in first) || !first.shared) throw Error('expected split response')
    const cached = first.shared
    expect(cached.brotliPrefix?.byteLength).toBeGreaterThan(0)
    expect(first.brotli.byteLength).toBeGreaterThan(0)
    expect(brotliDecompressSync(Buffer.concat([cached.brotliPrefix!, first.brotli])).toString()).toBe(
      'host-A\nlaunch-one',
    )
    first.bundle.fill(0)
    first.brotli.fill(0)
    const second = await encoder.encodeSource(new StandaloneRendererSource('host-A', '\nlaunch-two'), cached.digest)
    expect(second).not.toHaveProperty('core')
    await expect(reader.decode(second, undefined)).rejects.toThrow('MANAGER_BUNDLE_INTEGRITY')
    await expect(reader.decode({ ...second, digest: '0'.repeat(64) }, cached)).rejects.toThrow(
      'MANAGER_BUNDLE_INTEGRITY',
    )
    const another = await reader.decode(second, cached)
    expect(another.shared).toBe(cached)
    expect(another.bundle.toString()).toBe('\nlaunch-two')
    expect(brotliDecompressSync(Buffer.concat([cached.brotliPrefix!, another.brotli])).toString()).toBe(
      'host-A\nlaunch-two',
    )
    expect(managerBundleContains(another, 't-A\nlaun')).toBe(true)
    const third = await encoder.encodeSource(new StandaloneRendererSource('host-B', '\nlaunch-three'), cached.digest)
    expect(third).toHaveProperty('core')
    const replaced = await reader.decode(third, cached)
    expect(replaced.shared?.bytes.toString()).toBe('host-B')
    expect(replaced.bundle.toString()).toBe('\nlaunch-three')
    expect(brotliDecompressSync(Buffer.concat([replaced.shared!.brotliPrefix!, replaced.brotli])).toString()).toBe(
      'host-B\nlaunch-three',
    )
    expect(cached.bytes.toString()).toBe('host-A')
  })

  it('verifies equivalent cold cores once and independently rejects inconsistent metadata', async () => {
    const encoder = new ManagerHostCodeEncoder()
    const reader = new ManagerHostCodeReader()
    const source = new StandaloneRendererSource('const 文 = "한국어";', '\n/*初期化*/')
    expect(source.includes('";\n/*初')).toBe(true)
    expect(source.includes('未設定')).toBe(false)
    const response = await encoder.encodeSource(source, '')
    if (!('core' in response) || !response.core) throw Error('expected a cold core')
    const changed = { ...response, core: { ...response.core, byteLength: response.core.byteLength + 1 } }
    const first = reader.decode(response, undefined)
    const second = reader.decode(structuredClone(response), undefined)
    const invalid = expect(reader.decode(changed, undefined)).rejects.toThrow('MANAGER_BUNDLE_INTEGRITY')
    const [left, right] = await Promise.all([first, second, invalid])
    expect(left.shared?.bytes).toBe(right.shared?.bytes)
    expect(left.shared?.brotliPrefix).toBe(right.shared?.brotliPrefix)
    expect(left.shared?.bytes.toString()).toBe(source.runtime)
    expect(left.bundle).not.toBe(right.bundle)
    expect(left.brotli).not.toBe(right.brotli)
    left.bundle.fill(0)
    left.brotli.fill(0)
    expect(right.bundle.toString()).toBe(source.launch)
    expect(brotliDecompressSync(Buffer.concat([right.shared!.brotliPrefix!, right.brotli])).toString()).toBe(
      source.runtime + source.launch,
    )
  })

  it('uses the compatible full envelope when the peer omits negotiation', async () => {
    const encoder = new ManagerHostCodeEncoder()
    const reader = new ManagerHostCodeReader()
    const source = new StandaloneRendererSource('host-A', '\nprivate-launch')
    const response = await encoder.encodeSource(source, undefined)
    expect(response.contract).toBe('cordisx.manager-renderer-bundle/v1')
    expect((await reader.decode(response, undefined)).bundle.toString()).toBe('host-A\nprivate-launch')
  })
})
