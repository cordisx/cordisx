type MaybePromise<T> = T | Promise<T>

export interface NativeQueueSelection {
  readonly threadId: string
  readonly providerId: string
  readonly model: string
  /** Must change when the selection or any relevant pending state changes. */
  readonly revision: string
  readonly pending: boolean
}

export interface NativeQueueOwner {
  /** Stable identity of the remote service owner, not an individual lease ID. */
  readonly id: string
  /** Changes whenever the owner, authority, credentials, or relevant catalog changes. */
  readonly generation: string
}

export interface NativeQueueReplaySelection {
  readonly threadId: string
  readonly providerId: string
  readonly model: string
}

export interface NativeQueueAuthorityDependencies<Scope, Lease> {
  /** Except prepare/dispose, these checks must be side-effect-free and independently current. */
  /** A scope identity must include the relevant renderer and navigation generations. */
  scopeIdentity(scope: Scope): string
  checkScope(scope: Scope): MaybePromise<boolean>
  selectionSnapshot(scope: Scope): MaybePromise<NativeQueueSelection | null>
  /** Must validate the current remote catalog and return a stable, trusted owner. */
  resolveRemote(
    selection: Pick<NativeQueueReplaySelection, 'providerId' | 'model'>,
  ): MaybePromise<NativeQueueOwner | null>
  /** Synchronous owner snapshot after a lease check; it must not refresh unrelated catalogs. */
  currentRemote?(selection: Pick<NativeQueueReplaySelection, 'providerId' | 'model'>): NativeQueueOwner | null
  /** On failure this function must dispose any lease that it did not return. */
  prepareLease(input: {
    selection: NativeQueueReplaySelection
    owner: NativeQueueOwner
  }): MaybePromise<Lease>
  validateLease(lease: Lease, input: {
    selection: NativeQueueReplaySelection
    owner: NativeQueueOwner
  }): MaybePromise<boolean>
  /** Late check for the same pinned owner and model; older implementations use validateLease. */
  validateLeaseForWrite?(
    lease: Lease,
    input: { selection: NativeQueueReplaySelection; owner: NativeQueueOwner },
  ): MaybePromise<boolean>
  currentLeaseForWrite?(
    lease: Lease,
    input: { selection: NativeQueueReplaySelection; owner: NativeQueueOwner },
  ): boolean
  /** Must settle and report failures; completion may be retried after rejection. */
  disposeLease(lease: Lease): MaybePromise<void>
  /** Read without resuming or sending. Provider/model/idle must be current native readback. */
  readThread(threadId: string): MaybePromise<
    {
      threadId: string
      exists: boolean
      providerId?: string
      model?: string
      idle?: boolean
      activeTurnId?: string
    } | null
  >
  /** Checks Host authority and any global pending state without an old renderer. */
  canReplay(input: {
    threadId: string
    selection: NativeQueueReplaySelection
    owner: NativeQueueOwner
    serviceFingerprint: string
  }): MaybePromise<boolean>
  /** Check the exact selected route against its current, authoritative model catalog. */
  validateImage?(selection: NativeQueueReplaySelection): MaybePromise<boolean>
  onDisposeError?(error: Error): void
}

export interface NativeQueueAuthorityOptions<
  Scope,
  Lease extends { serviceFingerprint: string },
> {
  readonly directory: string
  readonly dependencies: NativeQueueAuthorityDependencies<Scope, Lease>
  readonly admissionLifetimeMs?: number
  readonly ticketLifetimeMs?: number
  readonly reservationLifetimeMs?: number
  readonly operationTimeoutMs?: number
}

export class NativeQueueAuthority<Scope, Lease extends { serviceFingerprint: string }> {
  constructor(options: NativeQueueAuthorityOptions<Scope, Lease>)
  prepare(
    scope: Scope,
    action: {
      readonly kind: 'queue' | 'steer'
      readonly threadId: string
      readonly textDigest: string
      readonly payloadDigest: string
    },
  ): Promise<{
    admission: string
    expiresAt: number
  }>
  bind(
    scope: Scope,
    admission: string,
    threadId: string,
    queueId: string,
    payloadDigest: string,
    textDigest: string,
    contextDigest?: string,
    previous?: { readonly ticket: string; readonly contextDigest: string },
    diagnostic?: (check: 'admission' | 'text' | 'payload', valid: boolean) => void,
    compactImage?: { readonly shape: string; readonly bytes: string },
  ): Promise<{
    ticket: string
    expiresAt: number
  }>
  reserve(input: {
    readonly ticket: string
    readonly threadId: string
    readonly queueId: string
    readonly payloadDigest: string
    readonly contextDigest?: string
    readonly compactContextDigests?: readonly string[]
    readonly directPayloadDigest?: string
    readonly newlinePayloadDigest?: string
    readonly requestId: string | number
    readonly kind?: 'queue' | 'steer'
    readonly expectedTurnId?: string
    readonly hasImage?: boolean
    readonly compactImageDigest?: string
  }): Promise<
    {
      selection: NativeQueueReplaySelection
      abandonToken: string
      stripFinalNewline?: true
      compactImage?: true
      compactExecution?: true
    }
  >
  /** A true result is only valid for the immediate dispatch of this request. */
  authorize(requestId: string | number, imageBytesDigest?: string): Promise<boolean | 'image-unavailable'>
  /** Validate the existing authorized lease without claiming or consuming the queue row again. */
  validateForWrite(requestId: string | number): Promise<boolean>
  /** Only the authenticated intermediary may attest that it attempted no native write. */
  abandonUnsent(requestId: string | number, abandonToken: string): Promise<boolean>
  complete(requestId: string | number): Promise<void>
  close(): Promise<void>
}
