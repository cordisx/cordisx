import type { AuditRecord } from './platform-permission-types.js'

/** Remove stale certification provenance without deleting unrelated audit data. */
export function clearCertifiedAudit(audits: Map<string, AuditRecord>, prefix: string): void {
  for (const [key, audit] of audits) {
    if (!key.startsWith(prefix)) continue
    if (audit.authorizationOrigin !== 'certified-implicit' && audit.authorizationOrigin !== 'certified-policy') continue
    delete audit.authorizationOrigin
    delete audit.authorizationReason
    delete audit.certification
  }
}
