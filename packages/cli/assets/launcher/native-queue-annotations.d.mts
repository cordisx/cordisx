export function nativeQueueAnnotations(value: unknown, wire?: boolean): string | null | undefined
export function nativeQueueAssociatedAnnotations(
  kind: 'queue' | 'steer' | undefined,
  context: Record<string, unknown> | undefined,
): string | null | undefined
export function nativeQueueAnnotatedText(
  value: unknown,
  allowDirect?: boolean,
): { text: string; annotations: string; directText?: string } | null | undefined
export function nativeQueueAnnotatedPrefix(
  value: unknown,
): { annotations: string; rest: string } | null | undefined
