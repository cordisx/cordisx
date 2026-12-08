import { valid } from './native-control-validation.js'
import type { NativeSubmissionControlServer } from './native-submission-control-contracts.js'
import type { NativeUnmarkedProviderGuard } from './native-remote-provider-source.js'

type Scope = NativeSubmissionControlServer
type Start = Parameters<Scope['bindDirectStartScope']>[0]
type Steer = Parameters<Scope['bindDirectSteerScope']>[0]
type Target = Parameters<NonNullable<Scope['bindDirectTargetScope']>>[0]

/** One owner binds each direct scope once for the control connection. */
export function createNativeDirectScopes() {
  let start: Start | undefined, steer: Steer | undefined, target: Target | undefined
  return {
    get start() {
      return start
    },
    get steer() {
      return steer
    },
    get target() {
      return target
    },
    bindStart(value: Start) {
      if (start) throw new Error('Direct start scope already bound')
      start = value
    },
    bindSteer(value: Steer) {
      if (steer) throw new Error('Direct steer scope already bound')
      steer = value
    },
    bindTarget(value: Target) {
      if (target) throw new Error('Direct target scope already bound')
      target = value
    },
  }
}
type Ports = {
  directTarget?: Parameters<NonNullable<Scope['bindDirectTargetScope']>>[0] | undefined
  directStart?: Parameters<Scope['bindDirectStartScope']>[0] | undefined
  directSteer?: Parameters<Scope['bindDirectSteerScope']>[0] | undefined
  delegated?: Parameters<Scope['bindDelegatedScope']>[0] | undefined
  unmarked?: NativeUnmarkedProviderGuard | undefined
  image?: Parameters<Scope['bindUnmarkedImageGuard']>[0] | undefined
  current(value: Readonly<Record<string, unknown>>): boolean
}

/** Evaluate scope on the authenticated owner connection, without handling its lifecycle. */
export async function nativeSubmissionScopeResult(value: Record<string, unknown>, ports: Ports) {
  let allowed: boolean | string | undefined = value.type === 'direct-target-scope'
    ? valid(value.threadId, 512) && valid(value.turn, 512)
      && (value.source === undefined || valid(value.source, 512) && value.source !== value.threadId)
      && await ports.directTarget?.({
        threadId: String(value.threadId),
        turn: String(value.turn),
        ...(value.source === undefined ? {} : { source: String(value.source) }),
      })
    : value.type === 'direct-steer-scope' || value.type === 'direct-start-scope'
    ? valid(value.threadId, 512) && valid(value.providerId, 128)
      && (value.model === undefined || valid(value.model, 512)) && valid(value.turn, 512)
      && (value.type !== 'direct-start-scope' || value.source === undefined
        || valid(value.source, 512) && value.source !== value.threadId)
      && await (value.type === 'direct-start-scope' ? ports.directStart : ports.directSteer)?.({
        threadId: String(value.threadId),
        providerId: String(value.providerId),
        ...(value.model === undefined ? {} : { model: String(value.model) }),
        ...(value.type === 'direct-start-scope' && value.source !== undefined ? { source: String(value.source) } : {}),
        turn: String(value.turn),
      })
    : value.type === 'delegated-scope'
    ? valid(value.threadId, 512) && valid(value.providerId, 128)
      && valid(value.source, 512) && valid(value.turn, 512)
      && (value.checkRef === undefined || ports.current(value))
      && (value.model === undefined || valid(value.model, 512))
      && await ports.delegated?.({
        threadId: String(value.threadId),
        providerId: String(value.providerId),
        source: String(value.source),
        turn: String(value.turn),
        ...(value.model === undefined ? {} : { model: String(value.model) }),
      })
    : await ports.unmarked?.({
      ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
      ...(typeof value.providerId === 'string' ? { providerId: value.providerId } : {}),
    }) ?? true
  if (value.type === 'unmarked-provider' && allowed === true && value.hasImage === true) {
    const imageAllowed = await ports.image?.({
      ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
      ...(typeof value.providerId === 'string' ? { providerId: value.providerId } : {}),
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
    }) ?? false
    if (!imageAllowed) allowed = 'image-unavailable'
  }
  const current = value.type !== 'delegated-scope' || value.checkRef === undefined || ports.current(value)
  return current && allowed
}
