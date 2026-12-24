import { createHash } from 'node:crypto'
import { artifactDigest } from './plugin-package-artifact.js'
import type { PluginGenerationArtifactV1 } from './plugin-generation-artifact-server.js'

type Inputs = Parameters<typeof artifactDigest>
type Digest = ReturnType<typeof artifactDigest>

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function graphKey(graph: PluginGenerationArtifactV1): string {
  return hash(JSON.stringify(graph))
}

/** Only immutable package inputs whose current bytes have already passed the stored-file readers. */
export class PluginPackageReadbackProof {
  private verified?: { fingerprint: string; digest: Digest; graph: string | undefined }

  matchesGraph(graph: PluginGenerationArtifactV1): boolean {
    return this.verified?.graph === graphKey(graph)
  }

  verify(expected: Digest, inputs: Inputs): (() => void) | undefined {
    const [
      manifest,
      module,
      artifact,
      services = [],
      resources = [],
      entities,
      browser,
      documents,
      agentTools,
      skillFiles = [],
    ] = inputs
    const graph = browser === undefined ? undefined : graphKey(browser.manifest)
    // The graph reader checked the exact current file set, sizes, and per-file SHA-256.
    // The resource reader also checked each current byte digest against its service declaration.
    // Freshly hash all other bytes. JSON arrays bind field boundaries, absence and order.
    const fingerprint = hash(JSON.stringify([
      hash(manifest),
      hash(module),
      hash(artifact),
      services.map(service => [service.declaration, hash(service.moduleSource)]),
      resources.map(resource => [resource.path, resource.mode, resource.byteLength, resource.digest]),
      entities === undefined ? null : hash(entities),
      graph,
      documents === undefined ? null : hash(documents),
      agentTools === undefined ? null : hash(agentTools),
      skillFiles.length === 0
        ? null
        : skillFiles.map(file => [
          file.path,
          file.executable,
          createHash('sha256').update(file.contents).digest('hex'),
        ]),
    ]))
    if (this.verified?.digest === expected && this.verified.fingerprint === fingerprint) return () => {}
    if (artifactDigest(...inputs) !== expected) return undefined
    return () => {
      this.verified = { fingerprint, digest: expected, graph }
    }
  }
}
