export function nativeQueueCanonicalPayload(text: unknown, metadata: unknown): string | undefined
export function nativeQueueCanonicalContext(value: unknown, kind?: 'queue' | 'steer'): string | undefined
export function nativeQueueExecutionFromRow(
  cwd: unknown,
  context: unknown,
  options: unknown,
  submissionOptions: unknown,
): string | undefined
export function nativeQueueExecutionFromWire(params: unknown): string | undefined
export function nativeQueueCombinedContext(
  context: string,
  execution?: string,
  annotations?: string,
  enrichment?: string,
): string
