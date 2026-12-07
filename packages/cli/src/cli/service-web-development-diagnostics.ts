import { diagnostic, diagnosticError } from '../diagnostics/context.js'

const known = new Set([
  'renderer-bootstrap-unavailable',
  'renderer-bootstrap-stale',
  'renderer-bootstrap-plugin-unsupported',
  'renderer-bootstrap-graphs-invalid',
  'renderer-development-plugin-unavailable',
  'renderer-identity-unavailable',
  'renderer-identity-lifecycle-unavailable',
  'renderer-documents-unavailable',
  'renderer-permission-handoff-unavailable',
  'web-development-unavailable',
  'web-development-build-invalid',
])

/** Never log source paths, configuration, plugin content, or exception stacks. */
export function webDevelopmentBootstrapFailure(phase: 'prepare' | 'complete', error: unknown): void {
  const code = error instanceof Error && known.has(error.message) ? error.message : 'other'
  diagnostic({ event: 'web-development-bootstrap-failed', phase, code, ...diagnosticError(error) })
}
