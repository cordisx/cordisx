export function prepareResponsesRecoveryRequest(
  method: string,
  params: Readonly<Record<string, unknown>>,
  ports: {
    readThread(threadId: string): Promise<{ thread?: { modelProvider?: unknown } }>
    readAccount?(): Promise<unknown>
    prepare(providerId?: string, nativeAccount?: unknown): Promise<Readonly<Record<string, unknown>>>
  },
): Promise<Readonly<Record<string, unknown>>>
export function accountRouting(value: unknown): unknown
export function prepareNativeResponsesRecovery(
  method: string,
  params: Readonly<Record<string, unknown>>,
  ports: {
    nativeCall(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown>
    controlCall(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown>
    nativeOpenAiRecovery: boolean
  },
): Promise<Readonly<Record<string, unknown>>>
export function prepareNativeContinuationRecovery(
  params: Readonly<Record<string, unknown>>,
  sourceProvider: unknown,
  ports: {
    nativeCall(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown>
    controlCall(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown>
  },
): Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>
export function createNativeContinuationRecovery(
  nativeCall: Parameters<typeof prepareNativeContinuationRecovery>[2]['nativeCall'],
  controlCall: Parameters<typeof prepareNativeContinuationRecovery>[2]['controlCall'],
): (
  params: Readonly<Record<string, unknown>>,
  sourceProvider: unknown,
) => ReturnType<typeof prepareNativeContinuationRecovery>
