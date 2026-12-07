import { unmarkedAdmissionError } from './native-provider-errors.mjs'

/** Only these native methods are available to the authenticated Host bridge. */
export const BRIDGE_NATIVE_METHODS = new Set([
  'model/list',
  'thread/settings/update',
  'thread/list',
  'thread/loaded/list',
  'thread/read',
  'thread/turns/list',
  'thread/items/list',
  'thread/start',
  'thread/fork',
  'thread/resume',
  'thread/name/set',
  'thread/archive',
  'thread/unarchive',
  'thread/delete',
  'thread/compact/start',
  'thread/revert',
  'thread/goal/get',
  'thread/goal/set',
  'thread/goal/clear',
  'thread/metadata/update',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'turn/settings/update',
  'threadSection/list',
  'threadSection/create',
  'thread/section/move',
])

const OPTIONAL_SESSION_METHODS = new Set([
  'thread/loaded/list',
  'thread/archive',
  'thread/unarchive',
  'thread/delete',
  'thread/compact/start',
  'thread/revert',
  'thread/goal/get',
  'thread/goal/set',
  'thread/goal/clear',
  'turn/settings/update',
])

export function dispatchNativeIdle(message, { nativeCall, write, control, stop }) {
  if (message.type !== 'idle' || typeof message.id !== 'string' || typeof message.threadId !== 'string') return false
  void nativeCall('thread/read', { threadId: message.threadId, includeTurns: false }).then(result => {
    const status = result?.thread?.status?.type
    return write(control, {
      id: message.id,
      ok: true,
      value: status === 'idle' || status === 'notLoaded' || status === 'systemError',
    })
  }).catch(() => write(control, { id: message.id, ok: false }).catch(stop))
  return true
}

export function dispatchNativeQueueRoute(message, { nativeTransport, write, control, stop }) {
  if (message.type !== 'queue-route' || typeof message.id !== 'string') return false
  const valid = typeof message.threadId === 'string' && typeof message.providerId === 'string'
    && nativeTransport.hasRemoteThread(message.threadId, message.providerId)
  void write(control, { id: message.id, ok: true, value: valid }).catch(stop)
  return true
}

/** Only authenticated Host requests enter this bridge; validate their native scope again. */
export function dispatchNativeBridgeRequest(message, ports) {
  if (
    !['native-request', 'native-create-fenced', 'native-delegated-turn'].includes(message.type)
    || typeof message.id !== 'string'
  ) return false
  const {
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
  } = ports
  const params = object(message.params)
  if (
    !BRIDGE_NATIVE_METHODS.has(message.method) || params === undefined
    || message.type === 'native-delegated-turn' && (!['turn/start', 'turn/steer'].includes(message.method)
        || typeof params.threadId !== 'string' || !params.threadId
        || message.configuredProviderOverrides !== undefined || message.logicalFenceLease !== undefined)
    || message.type === 'native-create-fenced' && !['thread/start', 'thread/fork'].includes(message.method)
    || message.type === 'native-create-fenced'
      && (!logicalWriteFence.owns(message.logicalSourceThreadId, message.logicalFenceLease)
        || message.method === 'thread/fork' && params.threadId !== message.logicalSourceThreadId)
  ) {
    void write(control, { id: message.id, ok: false }).catch(stop)
    return true
  }
  if (message.type === 'native-delegated-turn') {
    const blocked = delegatedSwitchRefusal(params.threadId, ports)
    if (blocked) {
      void write(control, { id: message.id, ok: true, value: blocked }).catch(stop)
      return true
    }
  }
  if (uncertainSwitches.has(params.threadId) && ['turn/start', 'turn/steer'].includes(message.method)) {
    void write(control, { id: message.id, ok: false, reason: 'provider-switch-reconciliation-required' }).catch(stop)
    return true
  }
  if (message.method === 'turn/steer' && (switching?.has(params.threadId) || recoveringTurns?.has(params.threadId))) {
    void write(control, { id: message.id, ok: false, reason: 'thread-recovery-in-progress' }).catch(stop)
    return true
  }
  if (uncertainSwitches.has(params.threadId) && ['thread/resume', 'turn/interrupt'].includes(message.method)) {
    uncertainSwitches.set(params.threadId, undefined)
  }
  const overrides = object(message.configuredProviderOverrides)
  const request = overrides ? { ...params, config: configuredOverrides(object(params.config), overrides) } : params
  const dispatch = beforeWrite =>
    nativeCall(
      message.method,
      request,
      message.logicalFenceLease,
      message.type === 'native-create-fenced',
      message.logicalSourceThreadId,
      beforeWrite,
    )
  const result = message.type === 'native-delegated-turn'
    ? authorizeDelegatedTurn(message, ports, dispatch)
    : dispatch()
  void result.then(value => write(control, { id: message.id, ok: true, value }))
    .catch(error => {
      const native = error?.nativeError
      const expected = params.expectedTurnId
      const rejected = message.method === 'turn/steer' && native?.code === -32600
        && typeof native.message === 'string' && typeof expected === 'string'
        && (native.message === 'no active turn to steer'
          || native.message.startsWith(
            'expected active turn id ' + String.fromCharCode(96) + expected
              + String.fromCharCode(96) + ' but found ',
          ))
      return write(
        control,
        rejected
          ? { id: message.id, ok: true, value: { cordisxSteerRejected: true } }
          : native?.code === -32601 && OPTIONAL_SESSION_METHODS.has(message.method)
          ? { id: message.id, ok: true, value: { cordisxMethodUnavailable: true } }
          : { id: message.id, ok: false },
      ).catch(stop)
    })
  return true
}

/** A source label is attribution. Admission comes from the same Host policy as the native composer. */
async function authorizeDelegatedTurn(message, ports, dispatch) {
  const p = message.params
  const providerId = typeof p.modelProvider === 'string' ? p.modelProvider : p.config?.model_provider
  const allowed = await ports.controlCall('unmarked-provider', {
    threadId: p.threadId,
    ...(typeof providerId === 'string' ? { providerId } : {}),
  }).catch(() => 'provider-unavailable')
  const error = unmarkedAdmissionError(allowed)
  if (error) {
    if (error !== 'CX-SEND-EXACT-AUTH') return { cordisxSendRejected: error }
    let detail = 'evidence-unavailable'
    const verify = await ports.delegationEvidence?.claimSameOwner(
      message.witness,
      p.threadId,
      message.method,
      value => {
        detail = value
      },
      p.model,
    )
    if (!verify) {
      return {
        cordisxSendRejected: detail === 'same-owner-or-provider-unavailable' ? 'CX-SEND-PROVIDER' : error,
        cordisxSendRejectedDetail: detail,
      }
    }
    let refusal = error
    try {
      return await dispatch(async () => {
        const current = await verify()
        const blocked = delegatedSwitchRefusal(p.threadId, ports)
        if (current === true && !blocked) return true
        refusal = blocked?.cordisxSendRejected ?? current
        return false
      })
    } catch (cause) {
      if (cause?.code === 'NATIVE_ROUTE_CHANGED' && cause.nativeNotWritten) {
        return { cordisxSendRejected: 'CX-SEND-PROVIDER' }
      }
      if (cause?.code !== 'DELEGATED_SEND_NOT_WRITTEN') throw cause
      return { cordisxSendRejected: refusal }
    }
  }
  const blocked = delegatedSwitchRefusal(p.threadId, ports)
  return blocked ?? await dispatch()
}

function delegatedSwitchRefusal(threadId, ports) {
  if (ports.uncertainSwitches.has(threadId)) return { cordisxSendRejected: 'CX-SEND-CONFIRM' }
  if (ports.switching?.has(threadId) || ports.recoveringTurns?.has(threadId)) {
    return { cordisxSendRejected: 'CX-SEND-BUSY' }
  }
}
