import { NativeDelegationEvidence } from './native-delegation-evidence.mjs'
import { prepareDirectDesktopSteer, settleDirectDesktopSteer } from './native-direct-steer.mjs'
import { nativeImageRequestInfo } from './native-image-wire.mjs'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { nativeLifecycleDiagnostics } from './native-lifecycle-diagnostics.mjs'
import { NativeTurnDiagnostics } from './native-turn-diagnostics.mjs'
import { observeNativeInput } from './native-diagnostic-input.mjs'
import { prepareObservedForward } from './native-observed-forward-prepare.mjs'
import { NativeRequestTracker } from './native-request-tracker.mjs'
import { createNativeManagedModelListRecovery } from './native-managed-model-list-recovery.mjs'
import { prepareManagedResume } from './native-managed-resume.mjs'
import { configuredOverrides, optionsAuthority } from './native-configured-overrides.mjs'
import { createNativeContinuationRecovery, prepareNativeResponsesRecovery } from './native-responses-recovery.mjs'
import { withStableComputerUseCli } from './native-computer-use-config.mjs'
import { nativeInput } from './native-app-server-input.mjs'
import { createNativeProviderTransport } from './native-provider-transport.mjs'
import {
  missingManagedProvider,
  nativeAdmissionError,
  nativeProviderFailure,
  unmarkedAdmissionError,
} from './native-provider-errors.mjs'
import { preparedSwitchResumeSucceeded, reconcileNativeSwitch, switchNativeThread } from './native-thread-switch.mjs'
import { createNativeProviderContinuation, dispatchNativeSelectionMutation } from './native-provider-continuation.mjs'
import { inheritNativeFork } from './native-session-fork.mjs'
import { createNativeChatControl } from './native-chat-control.mjs'
import { createNativeExecutionForward } from './native-execution-forward.mjs'
import { dispatchNativeSessionResponse } from './native-session-responses.mjs'
import { createDesktopNativeContextCapture } from './desktop-native-context-capture.mjs'
import { nativeLaunchConfiguration } from './native-launch-configuration.mjs'
import { dispatchNativeTaskTool, normalizeNativeTaskFirstTurn } from './native-task-dispatch.mjs'
import { dispatchLogicalHistory, forwardLogicalTurn } from './native-logical-history.mjs'
import { dispatchNativeBridgeRequest, dispatchNativeIdle, dispatchNativeQueueRoute } from './native-bridge-methods.mjs'
import { dispatchNativeOwnerIdentity, dispatchNativeRecoveryAccount } from './native-owner-account.mjs'
import { NativeLogicalDestinationReservations } from './native-logical-destination-reservations.mjs'
import { createLogicalTurnEvents } from './native-logical-turn-events.mjs'
import { prepareManagedNativeDispatch } from './native-managed-dispatch.mjs'
import { createNativeIntermediaryWriter } from './native-intermediary-writer.mjs'
import { createNativeQueueGate, dispatchNativeQueue, nativeQueueResponse } from './native-queue-dispatch.mjs'
import { createNativePrivateCalls } from './native-private-calls.mjs'
import {
  dispatchLogicalFence,
  forwardWithLogicalFence,
  NativeLogicalWriteFence,
} from './native-logical-write-fence.mjs'

const nativeOpenAiRecovery = process.env.CORDISX_EXPERIMENTAL_NATIVE_OPENAI_RECOVERY === '1'
const { socketPath, nonce, executable, nativeCliEntry, staticCatalog, nativeArgs, reviewRouting } =
  nativeLaunchConfiguration(
    process.env,
    process.argv.slice(2),
  )
const marker = 'cordisx.operation_token'
const maxControlLineBytes = 8 * 1024 * 1024
const child = spawn(executable, nativeArgs, { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
const logicalWriteFence = new NativeLogicalWriteFence()
const destinationReservations = new NativeLogicalDestinationReservations(logicalWriteFence)
const nativeTransport = createNativeProviderTransport(child, {
  executable,
  args: nativeArgs,
  env: process.env,
  reviewRouting,
  diagnostic: details => nativeLifecycle(details.phase, details),
  uncertain: id => logicalWriteFence.uncertain(id),
})
const control = net.connect(socketPath)
const controlCalls = new Map()
const privateCalls = new Map()
const desktopCalls = new Map()
const controlCall = (type, input = {}) => call(control, controlCalls, { type, ...input })
const resumeCalls = new NativeRequestTracker()
const managedModelLists = createNativeManagedModelListRecovery({
  controlCall,
  writeDesktop: value => write(process.stdout, value),
  emitDiagnostic: event => emitDiagnostic(event),
  stop,
})
const preparedResumes = new Map()
const unmarkedTurns = new NativeRequestTracker()
// An unacknowledged lifecycle mutation stays uncertain; retain its fence, not its payload.
const lifecycleCalls = new Map()
const uncertainSwitches = new Map()
const switchReconciliations = new NativeRequestTracker()
// If the bounded map loses a mutation, its safety fence lasts until this process restarts.
// Ordinary native requests still pass through; only automatic recovery/Host switching stops.
let lifecycleUncertain = false
const recoveringTurns = new Set()
const cancelledRecovery = new Set()
const switching = new Set()
const delegationEvidence = new NativeDelegationEvidence({
  nativeCall,
  controlCall,
  remoteThreadGeneration: (target, provider) => nativeTransport.remoteThreadGeneration(target, provider),
})
const queueGate = createNativeQueueGate({
  logicalWriteFence,
  switching,
  recoveringTurns,
  lifecyclePending: threadId => lifecyclePending(threadId),
})
const firstTurns = new Map()
const agentFirstTurns = new Map()
const privatePrefix = `cordisx-private-${nonce}-`
let sequence = 0
let closed = false
const chatControl = createNativeChatControl({
  controlCall,
  readNative: (method, params) => call(nativeTransport.stdin, privateCalls, { method, params }),
  writeNative: value => write(nativeTransport.stdin, value),
  emit: value => ready.then(() => write(control, value)),
  closed: () => closed,
})
let droppedDiagnostics = 0
let pendingDiagnostics = 0
const emitDiagnostic = event => {
  if (!closed && !control.destroyed && control.writableLength < 256 * 1024 && pendingDiagnostics < 256) {
    pendingDiagnostics++
    void ready.then(async () => {
      if (closed || control.destroyed || control.writableLength >= 256 * 1024) {
        droppedDiagnostics++
        return
      }
      if (droppedDiagnostics) {
        const dropped = droppedDiagnostics
        droppedDiagnostics = 0
        await write(control, {
          type: 'diagnostic',
          id: `diagnostic-${++sequence}`,
          event: 'model-evidence-gap',
          reason: 'control-backpressure',
          dropped,
        })
      }
      await write(control, { type: 'diagnostic', id: `diagnostic-${++sequence}`, ...event })
    }).catch(() => undefined).finally(() => pendingDiagnostics--)
  } else if (!closed) droppedDiagnostics++
}
const turnDiagnostics = new NativeTurnDiagnostics(emitDiagnostic)
const nativeInvocationId = randomUUID()
const nativeLifecycle = nativeLifecycleDiagnostics(nativeInvocationId, () => child.pid, emitDiagnostic)
const contextCapture = createDesktopNativeContextCapture({
  ...staticCatalog,
  serverId: nativeInvocationId,
  read: (method, params) => call(nativeTransport.stdin, privateCalls, { method, params }),
  emit: async (method, params) => {
    await ready
    await write(control, { type: 'continuation-event', method, params })
  },
})
let initializeRequestId
const nativeErrorCode = error =>
  ['ENOENT', 'EACCES', 'EPERM', 'EPIPE', 'ECONNRESET', 'ECONNREFUSED'].includes(error?.code) ? error.code : 'unknown'
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const validToken = value => typeof value === 'string' && /^[^\0\r\n]{16,256}$/u.test(value)
const lifecyclePending = threadId =>
  lifecycleUncertain || uncertainSwitches.has(threadId)
  || [...lifecycleCalls.values()].includes(threadId)
let logicalHandoffGuard = false
const write = createNativeIntermediaryWriter({
  desktopStream: process.stdout,
  rejected: message => turnDiagnostics.rejected(message),
  queueGate,
  nativeStream: () => nativeTransport.stdin,
  fence: logicalWriteFence,
  initializing: message => {
    initializeRequestId = message.id
    nativeLifecycle('initialize-issued')
  },
  issued: message => turnDiagnostics.issued(message),
  handoffEnabled: () => logicalHandoffGuard,
  controlCall,
})

const { call, readLines, rejectAll, settle } = createNativePrivateCalls({
  closed: () => closed,
  nextId: () => `${privatePrefix}${++sequence}`,
  write,
  stop,
})

function stop(reason = 'transport-closed') {
  if (closed) return
  turnDiagnostics.close()
  closed = true
  if (typeof reason === 'string' && reason !== 'transport-closed') {
    process.stderr.write(`[cordisx] Native intermediary stopped: ${reason}\n`)
  }
  rejectAll(controlCalls)
  rejectAll(privateCalls)
  desktopCalls.clear()
  resumeCalls.clear()
  managedModelLists.clear()
  preparedResumes.clear()
  unmarkedTurns.clear()
  recoveringTurns.clear()
  cancelledRecovery.clear()
  lifecycleCalls.clear()
  uncertainSwitches.clear()
  switchReconciliations.clear()
  switchRequests.clear()
  firstTurns.clear()
  agentFirstTurns.clear()
  chatControl.dispose()
  control.destroy()
  nativeInput.destroy()
  nativeTransport.stdin.destroy()
  nativeTransport.close()
  if (child.exitCode === null) child.kill('SIGTERM')
}
async function nativeCall(
  method,
  params,
  logicalLease,
  reserveDestination = false,
  logicalSourceThreadId,
  beforeWrite,
) {
  const prepared = await chatControl.prepare(method, params)
  let dispatched = false
  try {
    params = prepared.params
    if (object(params?.config)?.[optionsAuthority] !== undefined) {
      params = { ...params, config: configuredOverrides(undefined, params.config) }
    }
    await contextCapture?.invalidate(method, params)
    const preflight = await contextCapture?.prepare(method, params)
    let requestId, handle, destinationReservation
    const result = await call(
      nativeTransport.stdin,
      privateCalls,
      { method, params },
      30_000,
      id => {
        if (reserveDestination) {
          if (!logicalWriteFence.owns(logicalSourceThreadId, logicalLease)) throw new Error('Native source lease lost')
          destinationReservation = destinationReservations.register(id)
        }
        requestId = id
        handle = contextCapture?.bind(preflight, id, params)
        dispatched = true
      },
      logicalLease,
      reserveDestination ? logicalSourceThreadId : undefined,
      beforeWrite,
    )
    await contextCapture?.finish(handle, requestId, params, result)
    await chatControl.complete(prepared.captureId, true, result)
    if (reserveDestination && !destinationReservation?.lease) {
      throw new Error('Native destination reservation unavailable')
    }
    return reserveDestination ? { result, destinationLease: destinationReservation.lease } : result
  } catch (error) {
    if (dispatched) await chatControl.uncertainCapture(prepared.captureId).catch(() => undefined)
    else await chatControl.abandonCapture(prepared.captureId).catch(() => undefined)
    throw error
  }
}
const reconcileSwitch = (message, expected, hostAdmitted = false) =>
  reconcileNativeSwitch(message, expected, { uncertainSwitches, lifecycleUncertain, lifecycleCalls }, hostAdmitted)
let authenticate
const ready = new Promise((resolve, reject) => {
  authenticate = { resolve, reject }
})
const logicalTurnEvents = createLogicalTurnEvents({ ready, writeControl: value => write(control, value) })
// A rejected readiness promise must also be observed when no desktop request is queued.
void ready.catch(() => undefined)
child.once('spawn', () => nativeLifecycle('child-spawned'))
control.once('connect', () => {
  nativeLifecycle('control-connected')
  void controlCall('hello', { nonce, sourcePid: process.pid, parentPid: process.ppid, method: 'app-server-stdio' })
    .then(value => {
      logicalHandoffGuard = value?.logicalHandoffGuard === true
      nativeLifecycle('control-authenticated')
      authenticate.resolve(value)
    }, error => {
      nativeLifecycle('control-authentication-failed')
      authenticate.reject(error)
      stop()
    })
})
control.on('error', error => {
  nativeLifecycle('control-error', { errorCode: nativeErrorCode(error) })
  authenticate.reject(new Error('Native control unavailable'))
  stop()
})
control.on('close', () => {
  nativeLifecycle('control-closed')
  stop()
})
child.on('error', error => {
  nativeLifecycle('child-spawn-failed', { errorCode: nativeErrorCode(error) })
  stop(error)
})
nativeTransport.stdin.on('error', error => {
  nativeLifecycle('child-input-error', { errorCode: nativeErrorCode(error) })
  stop(error)
})
process.stdout.on('error', error => {
  nativeLifecycle('desktop-output-error', { errorCode: nativeErrorCode(error) })
  stop(error)
})
child.on('exit', (code, signal) => {
  nativeLifecycle('child-exited', { exitCode: code, signal: signal ?? undefined })
  process.exitCode = code ?? (signal ? 1 : 0)
  stop()
})
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

const forward = createNativeExecutionForward(chatControl, nativeTransport.stdin, write, forwardPrepared)
async function forwardPrepared(line, tracking) {
  const forwardNative = tracking.send
  if (closed) return
  const observed = await prepareObservedForward(line, {
    forwardNative,
    tracking,
    chatControl,
    contextCapture,
    diagnostics: turnDiagnostics,
    writeDesktop: value => write(process.stdout, value),
  })
  if (!observed) return
  const { message, originalQueueMessage } = observed
  let { params } = observed
  line = observed.line
  const clientMetadata = object(params?.responsesapiClientMetadata)
  if (clientMetadata && Object.hasOwn(clientMetadata, marker)) {
    const carried = clientMetadata[marker]
    const originalConfig = object(params.config)
    if (
      !['thread/start', 'turn/start'].includes(message.method) || !validToken(carried)
      || (originalConfig && Object.hasOwn(originalConfig, marker) && originalConfig[marker] !== carried)
    ) {
      await write(process.stdout, {
        id: message.id,
        error: { code: -32000, message: 'Invalid managed Send association' },
      })
      return
    }
    // The main-process first-turn builder retains metadata but drops config.
    // This is the original Send token, not authority inferred from a thread ID.
    params.config = { ...originalConfig, [marker]: carried }
    const nextMetadata = { ...clientMetadata }
    delete nextMetadata[marker]
    if (Object.keys(nextMetadata).length === 0) delete params.responsesapiClientMetadata
    else params.responsesapiClientMetadata = nextMetadata
  }
  if (
    message?.method === 'turn/start' && agentFirstTurns.has(params?.threadId)
    && params.config?.[marker] !== agentFirstTurns.get(params.threadId)
  ) {
    await write(process.stdout, {
      id: message.id,
      error: { code: -32000, message: 'Native task first turn association unavailable' },
    })
    return
  }
  const config = object(params?.config)
  const managed = config !== undefined && Object.hasOwn(config, marker)
  if (message?.method === 'turn/interrupt' && typeof params?.threadId === 'string') {
    unmarkedTurns.retireThread(params.threadId)
    if (recoveringTurns.has(params.threadId) || switching.has(params.threadId)) cancelledRecovery.add(params.threadId)
  }
  const queueWrite = ['thread/queue/add', 'thread/queue/update', 'thread/queue/start'].includes(message?.method)
  const mutatesThread = queueWrite
    || ['turn/start', 'turn/addUserMessage', 'turn/steer', 'thread/resume', 'thread/unsubscribe']
      .includes(message?.method)
  if (
    uncertainSwitches.has(params?.threadId)
    && ['thread/resume', 'thread/unsubscribe', 'turn/interrupt'].includes(message?.method)
  ) uncertainSwitches.set(params.threadId, undefined)
  if (
    uncertainSwitches.has(params?.threadId)
    && (queueWrite || ['turn/start', 'turn/addUserMessage', 'turn/steer'].includes(message?.method))
  ) {
    await write(process.stdout, {
      id: message.id,
      error: { code: -32000, message: 'Provider switch status is uncertain. Reopen this conversation before sending.' },
    })
    return
  }
  if (
    mutatesThread && (recoveringTurns.has(params?.threadId) || switching.has(params?.threadId))
  ) {
    await write(process.stdout, {
      id: message.id,
      error: { code: -32000, message: 'Thread recovery is in progress. Wait before sending another message.' },
    })
    return
  }
  if (
    await turnDiagnostics.measure(
      message,
      'queue-dispatch',
      () =>
        dispatchNativeQueue(
          message,
          turnDiagnostics.queuePorts(message, {
            originalMessage: originalQueueMessage,
            gate: queueGate,
            controlCall,
            desktopCalls,
            tracking,
            forwardNative,
            reject: (text, code) =>
              write(process.stdout, {
                id: message.id,
                error: code ? nativeAdmissionError(code) : { code: -32000, message: text },
              }),
          }),
        ),
    )
  ) return
  if (!managed) {
    const fork = await inheritNativeFork(message, { nativeCall, controlCall, nativeOpenAiRecovery })
    if (fork.handled) {
      await write(
        process.stdout,
        fork.error ? { id: message.id, error: fork.error } : { id: message.id, result: fork.result },
      )
      return
    }
    let directSteer
    if (queueWrite || ['thread/start', 'turn/start', 'turn/steer', 'turn/addUserMessage'].includes(message?.method)) {
      const image = nativeImageRequestInfo(params)
      if (image.conflictingModels) {
        await write(process.stdout, { id: message.id, error: nativeAdmissionError('CX-SEND-IMAGE') })
        return
      }
      const allowed = await turnDiagnostics.measure(
        message,
        'unmarked-provider',
        () =>
          controlCall('unmarked-provider', {
            ...(typeof params?.threadId === 'string' ? { threadId: params.threadId } : {}),
            ...(typeof params?.modelProvider === 'string'
              ? { providerId: params.modelProvider }
              : typeof params?.config?.model_provider === 'string'
              ? { providerId: params.config.model_provider }
              : {}),
            ...(image.model === undefined ? {} : { model: image.model }),
            ...(image.hasImage ? { hasImage: true } : {}),
          }),
      ).catch(() => 'provider-unavailable')
      const admissionError = unmarkedAdmissionError(allowed)
      if (admissionError) {
        if (admissionError === 'CX-SEND-EXACT-AUTH' && message.method === 'turn/steer') {
          directSteer = await prepareDirectDesktopSteer(message, {
            nativeCall,
            controlCall,
            remoteThreadGeneration: (threadId, providerId) =>
              nativeTransport.remoteThreadGeneration(threadId, providerId),
          })
        }
        if (!directSteer) {
          const code = admissionError === 'CX-SEND-EXACT-AUTH' && message.method === 'turn/steer'
            ? 'CX-SEND-SCOPE'
            : admissionError
          await write(process.stdout, { id: message.id, error: nativeAdmissionError(code) })
          return
        }
      }
    }
    if (message?.method === 'turn/start' && firstTurns.has(params?.threadId)) {
      await write(process.stdout, {
        id: message.id,
        error: nativeAdmissionError('CX-SEND-ADMISSION'),
      })
      return
    }
    if (typeof message?.id === 'string' && message.id.startsWith(privatePrefix)) throw new Error('Reserved request id')
    let trackedResume = false
    if (
      message?.method === 'thread/resume' && typeof params?.threadId === 'string'
      && ['string', 'number'].includes(typeof message.id)
    ) {
      trackedResume = resumeCalls.track(message.id, params)
      if (uncertainSwitches.has(params.threadId)) {
        let expected
        try {
          const before = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
          const thread = before?.thread
          if (
            thread?.id === params.threadId && typeof thread.modelProvider === 'string'
            && typeof thread.model === 'string'
            && ['idle', 'notLoaded', 'systemError'].includes(thread.status?.type)
            && params.path == null && params.history == null
            && (params.modelProvider == null || params.modelProvider === thread.modelProvider)
            && (params.config?.model_provider === undefined || params.config.model_provider === thread.modelProvider)
            && (params.model == null || params.model === thread.model)
          ) expected = { threadId: params.threadId, providerId: thread.modelProvider, model: thread.model }
        } catch {}
        if (!expected || !switchReconciliations.track(message.id, expected)) {
          resumeCalls.take(message.id)
          await write(process.stdout, {
            id: message.id,
            error: {
              code: -32000,
              message: 'Provider switch status is uncertain. Reopen the original conversation and service.',
            },
          })
          return
        }
        uncertainSwitches.set(params.threadId, expected)
      }
    }
    if (
      message?.method === 'turn/start' && typeof params?.threadId === 'string'
      && ['string', 'number'].includes(typeof message.id)
    ) unmarkedTurns.track(message.id, params)
    managedModelLists.issued(message)
    if (
      ['thread/resume', 'thread/unsubscribe'].includes(message?.method)
      && typeof params?.threadId === 'string' && ['string', 'number'].includes(typeof message.id)
    ) {
      if (lifecycleCalls.size >= 64 || lifecycleCalls.has(message.id)) {
        // Continue the native request; uncertain correlation disables only automatic recovery/switching.
        lifecycleUncertain = true
      } else lifecycleCalls.set(message.id, params.threadId)
      if (message.method === 'thread/unsubscribe') unmarkedTurns.retireThread(params.threadId)
    }
    if (
      trackedResume && preparedResumes.size < 64 && !lifecycleUncertain
      && [...lifecycleCalls.values()].filter(id => id === params.threadId).length === 1
      && !recoveringTurns.has(params.threadId) && !switching.has(params.threadId)
    ) {
      let prepared
      try {
        prepared = await prepareManagedResume(message, {
          nativeCall,
          controlCall,
          allowConfigured: uncertainSwitches.has(params.threadId),
        })
      } catch {}
      if (prepared) {
        preparedResumes.set(message.id, { threadId: prepared.threadId, resumeToken: prepared.resumeToken })
        // A failed native write must not cause a second attempt with the original request.
        await forwardNative(prepared.message)
        return
      }
    }
    const reconciliation = uncertainSwitches.get(params?.threadId)
    if (message?.method === 'thread/resume' && reconciliation && reconciliation.providerId !== 'openai') {
      resumeCalls.take(message.id)
      switchReconciliations.take(message.id)
      lifecycleCalls.delete(message.id)
      uncertainSwitches.set(params.threadId, undefined)
      await write(process.stdout, {
        id: message.id,
        error: {
          code: -32000,
          message: 'Provider switch status is uncertain. Original service preparation was not admitted.',
        },
      })
      return
    }
    if (['thread/start', 'thread/resume', 'thread/fork'].includes(message?.method) && params) {
      try {
        const recovered = await prepareNativeResponsesRecovery(message.method, params, {
          nativeCall,
          controlCall,
          nativeOpenAiRecovery,
        })
        if (recovered !== params) {
          message.params = recovered
          await forwardNative(message)
          return
        }
      } catch {}
    }
    const forwarded = withStableComputerUseCli(message, nativeCliEntry, executable)
    try {
      await forwardNative(forwarded === message ? line : forwarded, undefined, undefined, directSteer)
    } catch (error) {
      if (directSteer && error?.code === 'DELEGATED_SEND_NOT_WRITTEN') {
        await write(process.stdout, { id: message.id, error: nativeAdmissionError('CX-SEND-PROVIDER') })
        return
      }
      throw error
    }
    return
  }
  let admitted = false, logicalTurn = false
  const token = config[marker]
  try {
    if (
      !validToken(token) || !['thread/start', 'turn/start'].includes(message.method)
      || !['string', 'number'].includes(typeof message.id) || desktopCalls.has(message.id)
    ) throw new Error('Invalid managed request')
    const dispatch = await turnDiagnostics.measure(message, 'consume', () =>
      controlCall('consume', {
        token,
        method: message.method,
        requestId: message.id,
        ...(typeof params.threadId === 'string' ? { threadId: params.threadId } : {}),
      }))
    if (dispatch?.kind === 'logical-turn' && message.method === 'turn/start' && typeof params.threadId === 'string') {
      admitted = true
      logicalTurn = true
      const forwarded = await forwardLogicalTurn(message, params, config, token, {
        controlCall,
        desktopCalls,
        writeNative: forwardNative,
        transform: value => withStableComputerUseCli(value, nativeCliEntry, executable),
      })
      if (forwarded === false) {
        await controlCall('complete', { token, requestId: message.id, succeeded: false }).catch(() => undefined)
        await write(process.stdout, { id: message.id, error: nativeAdmissionError('CX-SEND-IMAGE') })
      }
      return
    }
    if (
      dispatch?.kind !== 'dispatch' || typeof dispatch.model !== 'string' || typeof dispatch.providerId !== 'string'
    ) throw new Error('Managed request rejected')
    admitted = true
    turnDiagnostics.selected(message.id, dispatch)
    prepareManagedNativeDispatch(message, params, config, dispatch, marker, { object, configuredOverrides })
    if (message.method === 'thread/start' && dispatch.providerId === 'openai') {
      try {
        const recovered = await prepareNativeResponsesRecovery(message.method, params, {
          nativeCall,
          controlCall,
          nativeOpenAiRecovery,
        })
        if (recovered !== params) message.params = params = recovered
      } catch {}
    }
    const authorized = await turnDiagnostics.measure(
      message,
      'authorize',
      () =>
        controlCall('authorize', {
          token,
          requestId: message.id,
          ...(nativeImageRequestInfo(params).hasImage ? { hasImage: true } : {}),
        }),
    )
    if (authorized === 'image-unavailable') {
      await controlCall('complete', { token, requestId: message.id, succeeded: false }).catch(() => undefined)
      await write(process.stdout, { id: message.id, error: nativeAdmissionError('CX-SEND-IMAGE') })
      return
    }
    if (authorized !== true) throw new Error('Managed request authorization expired')
    if (message.method === 'turn/start' && dispatch.agentTask && dispatch.providerId !== 'openai') {
      normalizeNativeTaskFirstTurn(params)
    }
    desktopCalls.set(message.id, {
      token,
      method: message.method,
      agentTask: dispatch.agentTask === true,
      ...(dispatch.logicalAttached === true ? { logicalAttached: true, threadId: params.threadId } : {}),
    })
    if (message.method === 'turn/start') {
      firstTurns.delete(params.threadId)
      agentFirstTurns.delete(params.threadId)
    }
    if (message.method === 'turn/start') continuation.dispatched(token, params.threadId)
    await forwardNative(JSON.stringify(message))
  } catch {
    await tracking.uncertain()
    desktopCalls.delete(message?.id)
    if (admitted) {
      await controlCall('complete', { token, requestId: message?.id, succeeded: false }).catch(() => undefined)
    }
    if (message?.id !== undefined) {
      await write(process.stdout, {
        id: message.id,
        error: {
          code: -32000,
          message: logicalTurn
            ? 'Conversation request could not be confirmed. Check thread history before retrying.'
            : 'Provider switch could not be applied. Original request was not sent.',
        },
      })
    }
  }
}

// A restarted app-server no longer knows a launch-scoped managed provider that a persisted thread still names.
async function recoverResume(id, params, providerId, failureLine) {
  if (
    recoveringTurns.has(params.threadId) || switching.has(params.threadId)
    || lifecyclePending(params.threadId)
  ) {
    await write(process.stdout, failureLine)
    return
  }
  recoveringTurns.add(params.threadId)
  try {
    const read = await nativeCall('thread/read', { threadId: params.threadId, includeTurns: false })
    const persistedProviderId = read?.thread?.modelProvider
    const model = read?.thread?.model
    if (
      persistedProviderId !== providerId || providerId === 'openai'
      || typeof model !== 'string' || model === ''
    ) throw new Error('Native thread is not managed')
    const prepared = await controlCall('resume', { threadId: params.threadId, providerId, model })
    const overrides = object(prepared?.configOverrides)
    if (prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || overrides === undefined) {
      throw new Error('Managed resume rejected')
    }
    let result
    try {
      const config = overrides[optionsAuthority] === undefined
        ? { ...object(params.config), ...overrides, model_provider: providerId, model }
        : configuredOverrides(object(params.config), {
          ...overrides,
          model_provider: providerId,
          model,
        })
      result = await nativeCall('thread/resume', {
        ...params,
        modelProvider: providerId,
        model,
        config,
      })
      if (result?.thread?.id !== params.threadId) throw new Error('Managed resume returned another thread')
    } catch (error) {
      await controlCall('resume-complete', {
        threadId: params.threadId,
        resumeToken: prepared.resumeToken,
        succeeded: false,
      }).catch(() => undefined)
      throw error
    }
    const completed = await controlCall('resume-complete', {
      threadId: params.threadId,
      resumeToken: prepared.resumeToken,
      succeeded: true,
    })
    if (completed !== true) throw new Error('Managed resume completion rejected')
    // Recovery restores the persisted provider; it does not prepare a Send or
    // provider change. Unchanged-provider sends/retries have no operation token.
    // Only thread/start creates a first-turn association fence; retain any
    // existing fence rather than introducing one for a historical thread.
    await write(process.stdout, { id, result })
  } catch {
    // The original native failure stays authoritative whenever the Host cannot vouch for the provider.
    await write(process.stdout, failureLine)
  } finally {
    recoveringTurns.delete(params.threadId)
    cancelledRecovery.delete(params.threadId)
  }
}

// A persisted history can exist after its executable session has been unloaded.
// Replay only the exact missing-thread rejection, never a timeout or failed turn.
async function recoverUnloadedTurn(id, params, failureLine, expectedProvider) {
  const threadId = params.threadId
  if (recoveringTurns.has(threadId) || switching.has(threadId) || lifecyclePending(threadId)) {
    await write(process.stdout, failureLine)
    return
  }
  recoveringTurns.add(threadId)
  let resumeToken
  let committed = false
  let replayAttempted = false
  try {
    const read = await nativeCall('thread/read', { threadId, includeTurns: false })
    const thread = object(read?.thread)
    if (
      thread?.id !== threadId
      || !(expectedProvider === undefined ? ['notLoaded'] : ['idle', 'notLoaded', 'systemError']).includes(
        thread.status?.type,
      )
      || typeof thread.modelProvider !== 'string' || thread.modelProvider === 'openai'
      || (expectedProvider !== undefined && expectedProvider !== thread.modelProvider)
      || typeof thread.model !== 'string' || thread.model === ''
      || thread.ephemeral === true
    ) throw new Error('Missing thread is not an unloaded managed session')
    const prepared = await controlCall('resume', {
      threadId,
      providerId: thread.modelProvider,
      model: thread.model,
    })
    if (prepared?.kind !== 'resume' || !validToken(prepared.resumeToken) || !object(prepared.configOverrides)) {
      throw new Error('Managed recovery rejected')
    }
    resumeToken = prepared.resumeToken
    if (expectedProvider !== undefined && thread.status.type !== 'notLoaded') {
      await nativeCall('thread/unsubscribe', { threadId })
    }
    const resumed = await nativeCall('thread/resume', {
      threadId,
      modelProvider: thread.modelProvider,
      model: thread.model,
      config: prepared.configOverrides,
      excludeTurns: true,
    })
    if (
      resumed?.thread?.id !== threadId || resumed.modelProvider !== thread.modelProvider
      || resumed.model !== thread.model || resumed.thread.status?.type !== 'idle'
    ) throw new Error('Recovery did not acknowledge the same idle thread and provider')
    committed = await controlCall('resume-complete', { threadId, resumeToken, succeeded: true }) === true
    if (!committed) throw new Error('Managed recovery completion rejected')
    const current = await nativeCall('thread/read', { threadId, includeTurns: false })
    if (
      cancelledRecovery.has(threadId) || current?.thread?.id !== threadId
      || current.thread.status?.type !== 'idle' || current.thread.modelProvider !== thread.modelProvider
      || current.thread.model !== thread.model
    ) {
      throw new Error('Recovered thread changed before replay')
    }
    // The replay uses a private id but preserves all original parameters and
    // native permission checks. Its result is delivered once under the original id.
    replayAttempted = true
    const result = await nativeCall('turn/start', params)
    await write(process.stdout, { id, result })
  } catch (error) {
    if (resumeToken !== undefined && !committed) {
      await controlCall('resume-complete', { threadId, resumeToken, succeeded: false }).catch(() => undefined)
    }
    // Once replay was attempted, the original missing-thread failure is no
    // longer authoritative. Preserve a native rejection or report uncertainty
    // rather than falsely telling Desktop that the message was never sent.
    await write(
      process.stdout,
      replayAttempted
        ? {
          id,
          error: error.nativeError ?? {
            code: -32000,
            message: 'Recovered turn result is unknown. Check thread history before retrying.',
          },
        }
        : failureLine,
    )
  } finally {
    recoveringTurns.delete(threadId)
    cancelledRecovery.delete(threadId)
  }
}

observeNativeInput({
  input: nativeInput,
  readLines,
  diagnostics: turnDiagnostics,
  ready,
  stop,
  forward: line => forwardWithLogicalFence(line, forward, value => write(process.stdout, value)),
  ended: { observe: () => nativeLifecycle('desktop-input-ended'), close: () => nativeTransport.stdin.end() },
})

readLines(nativeTransport.stdout, line => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    void write(process.stdout, line).catch(stop)
    return
  }
  if (initializeRequestId !== undefined && message.id === initializeRequestId && message.method === undefined) {
    nativeLifecycle('initialize-response', { verified: message.error === undefined })
    initializeRequestId = undefined
  }
  turnDiagnostics.received(message)
  if (message.method === 'turn/completed') settleDirectDesktopSteer(message)
  delegationEvidence.observe(message)
  const present = chatControl.received(message)
  if (present) {
    void present.then(current => current && write(process.stdout, line)).catch(stop)
    return
  }
  logicalTurnEvents.observe(message)
  logicalWriteFence.complete(message)
  destinationReservations.observe(message)
  if (
    dispatchLogicalHistory(message, {
      controlCall: async (...args) => {
        await logicalTurnEvents.beforeHistory()
        return await controlCall(...args)
      },
      writeNative: value => write(nativeTransport.stdin, value),
      stop,
    })
  ) return
  if (settle(privateCalls, message, false)) return
  // Late private responses must never escape into the Desktop's request table.
  if (typeof message?.id === 'string' && message.id.startsWith(privatePrefix)) return
  if (managedModelLists.received(message, line)) return
  if (message.method === undefined) lifecycleCalls.delete(message.id)
  const reconciliation = message.method === undefined ? switchReconciliations.take(message.id) : undefined
  const turnParams = message.method === undefined ? unmarkedTurns.take(message.id) : undefined
  if (turnParams !== undefined) {
    const providerId = nativeProviderFailure(message)
    if (providerId !== undefined && providerId !== 'openai') {
      void recoverUnloadedTurn(message.id, turnParams, line, providerId).catch(stop)
      return
    }
    if (message.error?.code === -32600 && message.error.message === `thread not found: ${turnParams.threadId}`) {
      void recoverUnloadedTurn(message.id, turnParams, line).catch(stop)
      return
    }
  }
  const preparedResume = message.method === undefined ? preparedResumes.get(message.id) : undefined
  if (preparedResume !== undefined) {
    preparedResumes.delete(message.id)
    resumeCalls.take(message.id)
    const succeeded = preparedSwitchResumeSucceeded(message, preparedResume, reconciliation, uncertainSwitches)
    void controlCall('resume-complete', { ...preparedResume, succeeded })
      .then(completed => {
        if (completed === true) reconcileSwitch(message, reconciliation, true)
        return write(process.stdout, line)
      }).catch(stop)
    return
  }
  const resumeParams = message.method === undefined ? resumeCalls.take(message?.id) : undefined
  if (resumeParams !== undefined) {
    const providerId = missingManagedProvider(message)
    if (providerId !== undefined) {
      void recoverResume(message.id, resumeParams, providerId, line).catch(stop)
      return
    }
  }
  reconcileSwitch(message, reconciliation)
  const operation = desktopCalls.get(message?.id)
  if (!operation || message.method !== undefined) {
    void write(process.stdout, line).then(() => settleDirectDesktopSteer(message)).catch(stop)
    return
  }
  desktopCalls.delete(message.id)
  if (operation.queue) {
    const reply = nativeQueueResponse(message, operation, line)
    void controlCall('queue-complete', { requestId: message.id }).then(() => write(process.stdout, reply)).catch(stop)
    return
  }
  if (
    operation.method === 'thread/start' && message.error === undefined && typeof message.result?.thread?.id === 'string'
  ) {
    firstTurns.set(message.result.thread.id, operation.token)
    if (operation.agentTask) agentFirstTurns.set(message.result.thread.id, operation.token)
  }
  void controlCall('complete', {
    token: operation.token,
    requestId: message.id,
    succeeded: message.error === undefined,
    ...(typeof message.result?.thread?.id === 'string' ? { threadId: message.result.thread.id } : {}),
    ...(operation.logicalTurn || operation.logicalAttached
      ? { threadId: operation.threadId, turnId: message.result?.turn?.id }
      : {}),
    ...(operation.agentTask && operation.method === 'thread/start'
      ? {
        providerId: message.result?.modelProvider ?? message.result?.thread?.modelProvider,
        model: message.result?.model ?? message.result?.thread?.model,
      }
      : {}),
  }).then(() => write(process.stdout, line)).catch(stop)
})

const switchRequests = new Map()
const continuation = createNativeProviderContinuation({
  nativeCall,
  prepareFork: createNativeContinuationRecovery(nativeCall, controlCall),
  lifecyclePending,
  current: threadId => !closed && !cancelledRecovery.has(threadId) && !lifecyclePending(threadId),
})
readLines(control, line => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    stop()
    return
  }
  if (settle(controlCalls, message, true)) return
  if (dispatchNativeSessionResponse(message, { chatControl, write, control, stop })) return
  if (dispatchNativeQueueRoute(message, { nativeTransport, write, control, stop })) return
  if (
    message.type === 'switch-cancel' && typeof message.switchId === 'string'
    && switchRequests.get(message.switchId) === message.threadId
  ) {
    cancelledRecovery.add(message.threadId)
    uncertainSwitches.set(message.threadId, undefined)
    return
  }
  if (['task-create', 'codex-tool'].includes(message.type) && typeof message.id === 'string') {
    dispatchNativeTaskTool({ message, nativeCall, write, control, stop, emitDiagnostic })
    return
  }
  if (dispatchLogicalFence(message, logicalWriteFence, value => write(control, value), stop)) return
  if (dispatchNativeOwnerIdentity(message, { nativeCall, write, control, stop })) return
  if (dispatchNativeRecoveryAccount(message, { nativeCall, write, control, stop })) return
  if (
    dispatchNativeBridgeRequest(message, {
      delegationEvidence,
      controlCall,
      object,
      logicalWriteFence,
      uncertainSwitches,
      switching,
      recoveringTurns,
      configuredOverrides,
      nativeCall,
      write,
      control,
      stop,
    })
  ) return
  if (dispatchNativeIdle(message, { nativeCall, write, control, stop })) return
  dispatchNativeSelectionMutation(message, {
    switching,
    switchRequests,
    recoveringTurns,
    lifecyclePending,
    cancelledRecovery,
    uncertainSwitches,
    nativeCall,
    controlCall,
    switchNativeThread,
    continuation,
    write,
    control,
    closed: () => closed,
    stop,
  })
}, maxControlLineBytes)
