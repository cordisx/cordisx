import type { CoordinatorOptions } from '../launcher/plugin-lifecycle-model.js'
import { normalizeCertifiedPermissionProjectionV1 } from '../permission-model-v4.js'
import type { ManagerRendererChannel } from './manager-renderer-sessions.js'
import type { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import type { createCertifiedWebSigner } from './certified-web-signer.js'

/** Project only the current renderer's owner-verified aliases and exact certified artifacts. */
export function createServiceRendererCertified(input: {
  readonly bootstrap: ServiceRendererBootstrap
  readonly lookup: NonNullable<CoordinatorOptions['certifiedPermissionForArtifact']>
  readonly signer: ReturnType<typeof createCertifiedWebSigner>
}): ManagerRendererChannel {
  const sequences = new WeakMap<AbortSignal, number>()
  return {
    prepare(payload, context) {
      if (typeof payload !== 'string' || payload.length > 512 || context.admitted !== true) {
        throw new Error('renderer-certification-unavailable')
      }
      const request = JSON.parse(payload) as Record<string, unknown>
      if (
        !request || Object.keys(request).length !== 1 || typeof request.requestId !== 'string'
        || !/^[A-Za-z0-9._:-]{1,160}$/u.test(request.requestId)
      ) throw new Error('renderer-certification-unavailable')
      const requestId = request.requestId
      return {
        mode: 'read',
        channelConfigurationIndependent: true,
        dispatch: async () => {
          const access = input.bootstrap.permissionAccess
          const artifacts: Array<{
            alias: string
            reference: {
              kind: 'host-verified-certified-artifact'
              pluginId: string
              version: string
              integrity: `sha256:${string}`
              fingerprint: `sha256:${string}`
              revision: string
              expiresAt: string
            }
          }> = []
          const checks: Array<() => Promise<boolean>> = []
          for (const pluginId of access.certifiedCandidateIds(context)) {
            let evidence: ReturnType<typeof access.evidence>
            try {
              evidence = access.evidence(context, pluginId)
            } catch {
              continue
            }
            if (evidence.policyOnly || !access.isCurrentEvidence(evidence)) continue
            const target = { source: evidence.ownerIdentity.source, pluginId, ...evidence.artifact }
            const projection = normalizeCertifiedPermissionProjectionV1(
              await input.lookup(target),
              target,
              target,
              new Date(),
            )
            if (!projection) continue
            const current = normalizeCertifiedPermissionProjectionV1(
              await input.lookup(target),
              target,
              target,
              new Date(),
            )
            if (
              !access.isCurrentEvidence(evidence) || current?.fingerprint !== projection.fingerprint
              || current.revision !== projection.revision
            ) throw new Error('renderer-certification-unavailable')
            artifacts.push({
              alias: evidence.identity.source,
              reference: {
                kind: 'host-verified-certified-artifact',
                pluginId,
                version: projection.version,
                integrity: projection.integrity,
                fingerprint: projection.fingerprint,
                revision: projection.revision,
                expiresAt: projection.expiresAt,
              },
            })
            checks.push(async () => {
              const latest = normalizeCertifiedPermissionProjectionV1(
                await input.lookup(target),
                target,
                target,
                new Date(),
              )
              return access.isCurrentEvidence(evidence) && latest?.fingerprint === projection.fingerprint
                && latest.revision === projection.revision
            })
          }
          for (const candidate of await access.candidateCertification(context) ?? []) {
            const projection = normalizeCertifiedPermissionProjectionV1(
              await input.lookup(candidate.target),
              candidate.target,
              candidate.target,
              new Date(),
            )
            if (!projection) continue
            const reference = {
              kind: 'host-verified-certified-artifact' as const,
              pluginId: candidate.target.pluginId,
              version: projection.version,
              integrity: projection.integrity,
              fingerprint: projection.fingerprint,
              revision: projection.revision,
              expiresAt: projection.expiresAt,
            }
            const existing = artifacts.find(item => item.alias === candidate.alias)
            if (existing && JSON.stringify(existing.reference) !== JSON.stringify(reference)) {
              throw new Error('renderer-certification-unavailable')
            }
            if (!existing) artifacts.push({ alias: candidate.alias, reference })
            checks.push(async () => {
              const latest = normalizeCertifiedPermissionProjectionV1(
                await input.lookup(candidate.target),
                candidate.target,
                candidate.target,
                new Date(),
              )
              return candidate.current() && latest?.fingerprint === projection.fingerprint
                && latest.revision === projection.revision
            })
          }
          for (const check of checks) if (!await check()) throw new Error('renderer-certification-unavailable')
          if (context.signal.aborted) throw new Error('renderer-certification-unavailable')
          artifacts.sort((a, b) => a.alias.localeCompare(b.alias))
          const sequence = (sequences.get(context.signal) ?? 0) + 1
          sequences.set(context.signal, sequence)
          const issuedAt = Date.now()
          return {
            requestId,
            ok: true,
            value: input.signer.sign({
              contract: 'cordisx.certified-web-snapshot/v1',
              rendererId: context.rendererId,
              profileId: context.profileId,
              ownerGeneration: context.ownerGeneration,
              sequence,
              issuedAt,
              expiresAt: issuedAt + 120_000,
              artifacts,
            }),
          }
        },
      }
    },
  }
}
