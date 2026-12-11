import { brotliDecompressSync } from 'node:zlib'
import {
  packStandaloneHostArchive,
  unpackStandaloneHostArchive,
} from '../packages/cli/src/launcher/standalone-host-archive.js'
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

  it('transfers split ESM Host chunks once, keeps per-session launches compressed and independent, and validates integrity', async () => {
    const encoder = new ManagerHostCodeEncoder()
    const reader = new ManagerHostCodeReader()
    const hostA = packStandaloneHostArchive(
      'host-AAAA1111.js',
      new Map([
        ['host-AAAA1111.js', Buffer.from('import{x}from"./chunk-1111.js";export const installCordisX=()=>x;')],
        ['chunk-1111.js', Buffer.from('export const x="host-chunk-secret-probe";')],
      ]),
    )
    const hostB = packStandaloneHostArchive(
      'host-BBBB2222.js',
      new Map([['host-BBBB2222.js', Buffer.from('export const installCordisX=()=>2;')]]),
    )
    const launchOne =
      `import{installCordisX}from"/api/renderer/host/${hostA.digest}/host-AAAA1111.js";export const session="one";export const run=()=>installCordisX();`
    const launchTwo =
      `import{installCordisX}from"/api/renderer/host/${hostA.digest}/host-AAAA1111.js";export const session="two";`
    const launchThree =
      `import{installCordisX}from"/api/renderer/host/${hostB.digest}/host-BBBB2222.js";export const session="three";`

    // Non-negotiating peers (knownDigest === undefined) receive a self-contained single-envelope ESM bundle.
    const inlineEnvelope = await encoder.encodeSource(StandaloneRendererSource.fromHost(hostA, launchOne), undefined)
    expect(inlineEnvelope.contract).toBe('cordisx.manager-renderer-bundle/v1')
    const decodedInline = await reader.decode(inlineEnvelope, undefined)
    expect(decodedInline.shared).toBeUndefined()
    const inlineText = decodedInline.bundle.toString('utf8')
    expect(inlineText).toContain('host-chunk-secret-probe')
    expect(inlineText).toContain('session="one"')
    expect(inlineText).not.toContain('/api/renderer/host/')
    expect(brotliDecompressSync(decodedInline.brotli).toString('utf8')).toBe(inlineText)
    decodedInline.bundle.fill(0)
    decodedInline.brotli.fill(0)

    // Inline bundling preserves dynamic browser-origin graph imports while rejecting arbitrary/mismatched imports.
    const graphLaunch =
      `import{installCordisX}from"/api/renderer/host/${hostA.digest}/host-AAAA1111.js";export const load=()=>import("http://127.0.0.1:43123/api/renderer/graphs/abc/main.js").then(()=>installCordisX());`
    const graphInline = await encoder.encodeSource(StandaloneRendererSource.fromHost(hostA, graphLaunch), undefined)
    expect(graphInline.contract).toBe('cordisx.manager-renderer-bundle/v1')
    const decodedGraph = await reader.decode(graphInline, undefined)
    expect(decodedGraph.bundle.toString('utf8')).toContain('http://127.0.0.1:43123/api/renderer/graphs/abc/main.js')
    expect(decodedGraph.bundle.toString('utf8')).toContain('host-chunk-secret-probe')
    decodedGraph.bundle.fill(0)
    decodedGraph.brotli.fill(0)

    await expect(
      encoder.encodeSource(
        StandaloneRendererSource.fromHost(hostA, 'import{x}from"node:fs";export const bad=x;'),
        undefined,
      ),
    ).rejects.toThrow('MANAGER_BUNDLE_INVALID')
    await expect(
      encoder.encodeSource(
        StandaloneRendererSource.fromHost(
          hostA,
          `import{installCordisX}from"/api/renderer/host/${hostB.digest}/host-AAAA1111.js";export const bad=installCordisX;`,
        ),
        undefined,
      ),
    ).rejects.toThrow('MANAGER_BUNDLE_INVALID')
    await expect(
      encoder.encodeSource(
        StandaloneRendererSource.fromHost({ ...hostA, digest: '0'.repeat(64) }, launchOne),
        undefined,
      ),
    ).rejects.toThrow('MANAGER_BUNDLE_INTEGRITY')

    const coldEnvelope = await encoder.encodeSource(StandaloneRendererSource.fromHost(hostA, launchOne), '')
    expect(coldEnvelope.contract).toBe('cordisx.manager-renderer-esm-host/v1')
    expect(coldEnvelope).toHaveProperty('core')
    const [first, concurrent] = await Promise.all([
      reader.decode(coldEnvelope, undefined),
      reader.decode(structuredClone(coldEnvelope), undefined),
    ])
    expect(first.shared?.esm).toBeDefined()
    expect(first.shared?.esm).toBe(concurrent.shared?.esm)
    expect(first.shared?.digest).toBe(hostA.digest)
    expect(first.shared?.esm?.entry).toBe('host-AAAA1111.js')
    expect(first.shared?.esm?.chunks.get('chunk-1111.js')?.raw.toString()).toBe(
      'export const x="host-chunk-secret-probe";',
    )
    expect(first.bundle.toString()).toBe(launchOne)
    expect(brotliDecompressSync(first.brotli).toString()).toBe(launchOne)
    expect(managerBundleContains(first, 'host-chunk-secret-probe')).toBe(true)
    expect(managerBundleContains(first, 'session="one"')).toBe(true)
    expect(managerBundleContains(first, 'not-present')).toBe(false)

    // Retiring session 1 clears its private launch without corrupting shared ESM chunks or concurrent session.
    first.bundle.fill(0)
    first.brotli.fill(0)
    expect(concurrent.bundle.toString()).toBe(launchOne)
    expect(concurrent.shared?.esm?.chunks.get('host-AAAA1111.js')?.raw.toString()).toContain('chunk-1111.js')

    const warmEnvelope = await encoder.encodeSource(StandaloneRendererSource.fromHost(hostA, launchTwo), hostA.digest)
    expect(warmEnvelope).not.toHaveProperty('core')
    await expect(reader.decode(warmEnvelope, undefined)).rejects.toThrow('MANAGER_BUNDLE_INTEGRITY')
    const second = await reader.decode(warmEnvelope, concurrent.shared)
    expect(second.shared).toBe(concurrent.shared)
    expect(second.bundle.toString()).toBe(launchTwo)
    expect(brotliDecompressSync(second.brotli).toString()).toBe(launchTwo)

    const updatedEnvelope = await encoder.encodeSource(
      StandaloneRendererSource.fromHost(hostB, launchThree),
      hostA.digest,
    )
    expect(updatedEnvelope).toHaveProperty('core')
    const third = await reader.decode(updatedEnvelope, concurrent.shared)
    expect(third.shared?.digest).toBe(hostB.digest)
    expect(third.shared?.esm?.entry).toBe('host-BBBB2222.js')
    expect(third.bundle.toString()).toBe(launchThree)

    // Reject corrupted or traversal archives.
    expect(() => unpackStandaloneHostArchive(Buffer.from('invalid'))).toThrow('MANAGER_BUNDLE_INVALID')
    expect(() => packStandaloneHostArchive('../escape.js', new Map([['../escape.js', Buffer.from('x')]])))
      .toThrow('standalone-runtime-bundle-unavailable')
  })
})
