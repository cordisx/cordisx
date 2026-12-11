import { parseModelServicesSaveRequest, readModelServices, saveModelServices } from './model-service-store.js'
import {
  parseModelPreferencesSaveRequest,
  readModelPreferences,
  saveModelPreferences,
} from './model-preferences-store.js'
import {
  MODEL_SERVICE_SAFE_WRITE_CONTRACT,
  type ModelPreferencesReadResult,
  type ModelPreferencesSaveRequest,
  type ModelPreferencesSaveResult,
  type ModelServicesReadResult,
  type ModelServicesSaveRequest,
  type ModelServicesSaveResult,
} from '../model-service-contracts.js'

export type CodexModelServicesOperation = 'read' | 'save' | 'preferences-read' | 'preferences-save'

/** The Manager, CLI and MCP use the same write-only credential store and revision. */
export function createCodexModelServices(input: {
  readonly configPath: string
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly guard?: (
    operation: string,
    args: Record<string, unknown>,
    metadata?: unknown,
  ) => Promise<unknown | undefined>
}) {
  return async (operation: CodexModelServicesOperation, value: unknown, metadata?: unknown): Promise<unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return operation === 'preferences-read'
        ? { status: 'unavailable', revision: 0, preferences: {} }
        : operation === 'preferences-save'
        ? { status: 'invalid', message: 'Invalid model preferences request' }
        : { status: 'rejected', code: 'INVALID_REQUEST' }
    }
    const args = value as Record<string, unknown>
    if (operation === 'read') {
      if (Object.keys(args).length) return { status: 'rejected', code: 'INVALID_REQUEST' }
      const result = await readModelServices(input.configPath, input.environment)
      return result.status === 'ok' ? { ...result, managerSafeWrite: MODEL_SERVICE_SAFE_WRITE_CONTRACT } : result
    }
    if (operation === 'preferences-read') {
      if (Object.keys(args).length) return { status: 'unavailable', revision: 0, preferences: {} }
      return await readModelPreferences(input.configPath)
    }
    // Channel-originated tasks cannot mutate profile/global settings through a generic tool.
    const guarded = await input.guard?.('execution-defaults-set', {}, metadata)
    if (guarded !== undefined) {
      return operation === 'preferences-save'
        ? { status: 'unavailable', message: 'Model preferences cannot be mutated from this context' }
        : guarded
    }
    if (operation === 'preferences-save') {
      const request = parseModelPreferencesSaveRequest(args)
      return request
        ? await saveModelPreferences(input.configPath, request)
        : { status: 'invalid', message: 'Invalid model preferences request' }
    }
    if (Object.keys(args).some(key => !['expectedRevision', 'services'].includes(key))) {
      return { status: 'rejected', code: 'INVALID_REQUEST' }
    }
    const request = parseModelServicesSaveRequest(args)
    return request
      ? saveModelServices(
        input.configPath,
        request,
        input.environment === undefined ? {} : { environment: input.environment },
      )
      : { status: 'rejected', code: 'INVALID_REQUEST' }
  }
}

export interface NativeCdpModelServicesBridge {
  read(): Promise<ModelServicesReadResult>
  save?(request: ModelServicesSaveRequest): Promise<ModelServicesSaveResult>
  preferencesRead?(): Promise<ModelPreferencesReadResult>
  preferencesSave?(request: ModelPreferencesSaveRequest): Promise<ModelPreferencesSaveResult>
}

export type NativeCdpModelServicesOperation =
  | 'modelServicesRead'
  | 'modelServicesSave'
  | 'modelPreferencesRead'
  | 'modelPreferencesSave'

export function isNativeCdpModelServicesOperation(operation: unknown): operation is NativeCdpModelServicesOperation {
  return operation === 'modelServicesRead' || operation === 'modelServicesSave'
    || operation === 'modelPreferencesRead' || operation === 'modelPreferencesSave'
}

export async function dispatchNativeCdpModelServices(
  bridge: NativeCdpModelServicesBridge | undefined,
  operation: NativeCdpModelServicesOperation,
  request: unknown,
): Promise<unknown> {
  if (!bridge) throw new Error('Model services unavailable')
  if (operation === 'modelServicesRead') return await bridge.read()
  if (operation === 'modelServicesSave') {
    if (!bridge.save) throw new Error('Model services unavailable')
    return await bridge.save(request as ModelServicesSaveRequest)
  }
  if (operation === 'modelPreferencesRead') {
    if (!bridge.preferencesRead) throw new Error('Model services unavailable')
    return await bridge.preferencesRead()
  }
  if (!bridge.preferencesSave) throw new Error('Model services unavailable')
  return await bridge.preferencesSave(request as ModelPreferencesSaveRequest)
}

export function nativeCdpModelServicesChannelScript(bridge: NativeCdpModelServicesBridge | undefined): string {
  if (!bridge) return ''
  return `modelServicesRead:()=>call('modelServicesRead',{generation}),${
    bridge.save ? "modelServicesSave:request=>call('modelServicesSave',{generation,request})," : ''
  }${bridge.preferencesRead ? "modelPreferencesRead:()=>call('modelPreferencesRead',{generation})," : ''}${
    bridge.preferencesSave
      ? "modelPreferencesSave:request=>call('modelPreferencesSave',{generation,request}),"
      : ''
  }`
}

/** Direct Host-side model-services and model-preferences bridge for Desktop CDP. */
export function createNativeModelServicesBridge(
  configPath: string,
  environment: Readonly<Record<string, string | undefined>>,
): NativeCdpModelServicesBridge {
  return {
    read: () => readModelServices(configPath, environment),
    save: async (request: ModelServicesSaveRequest) => {
      const parsed = parseModelServicesSaveRequest(request)
      return parsed === undefined
        ? { status: 'rejected' as const, code: 'invalid' as const }
        : await saveModelServices(configPath, parsed)
    },
    preferencesRead: () => readModelPreferences(configPath),
    preferencesSave: async (request: ModelPreferencesSaveRequest) => {
      const parsed = parseModelPreferencesSaveRequest(request)
      return parsed === undefined
        ? { status: 'invalid' as const, message: 'Invalid model preferences request' }
        : await saveModelPreferences(configPath, parsed)
    },
  }
}
