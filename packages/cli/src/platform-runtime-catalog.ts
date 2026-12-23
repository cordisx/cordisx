import type { CordisXRuntimeModelCatalog } from './contracts.js'
import { isValidRuntimeDefaultExecutionPolicy } from './providers/runtime-default-execution-policy-contract.js'

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every(key => keys.includes(key))
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max
  && !/[\u0000-\u001f\u007f]/u.test(value)
const id = (value: unknown): value is string => text(value, 128) && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(value)

export const MAX_RUNTIME_CATALOG_TARGETS = 10_000

/** Reject ambiguous or malformed owner data before it enters the plugin-facing catalog. */
export function validRuntimeCatalog(value: unknown): value is CordisXRuntimeModelCatalog {
  if (
    !object(value) || !exact(value, ['contract', 'schemaVersion', 'targets', 'runtimeDefaultPolicies'])
    || value.contract !== 'cordisx.platform-runtime-catalog/v1' || value.schemaVersion !== 1
    || !Array.isArray(value.targets) || value.targets.length > MAX_RUNTIME_CATALOG_TARGETS
  ) return false
  if (value.runtimeDefaultPolicies !== undefined) {
    if (!object(value.runtimeDefaultPolicies)) return false
    const policyEntries = Object.entries(value.runtimeDefaultPolicies)
    if (policyEntries.length > 32) return false
    for (const [runtimeKey, policy] of policyEntries) {
      if (!id(runtimeKey) || !isValidRuntimeDefaultExecutionPolicy(policy)) return false
    }
  }
  const seen = new Set<string>()
  for (const target of value.targets) {
    if (
      !object(target)
      || !exact(target, [
        'runtimeId',
        'runtimeLabel',
        'serviceId',
        'serviceLabel',
        'canonicalServiceId',
        'nodeId',
        'model',
        'workspace',
      ])
      || !id(target.runtimeId) || !text(target.runtimeLabel, 256) || !id(target.serviceId)
      || !text(target.serviceLabel, 256)
      || target.canonicalServiceId !== undefined && !id(target.canonicalServiceId)
      || target.nodeId !== undefined && !id(target.nodeId)
      || !object(target.model)
    ) return false
    if (
      target.workspace !== undefined && (!object(target.workspace) || !exact(target.workspace, ['kind', 'cwd'])
        || target.workspace.kind !== 'ssh' || !text(target.workspace.cwd, 4096)
        || !target.workspace.cwd.startsWith('/'))
    ) return false
    const model = target.model
    if (
      !exact(model, ['contract', 'schemaVersion', 'ref', 'hostId', 'accountId', 'label', 'isDefault', 'features'])
      || model.contract !== 'cordisx.platform-model/v1' || model.schemaVersion !== 1
      || !object(model.ref) || !exact(model.ref, ['providerId', 'modelId']) || !id(model.ref.providerId)
      || !text(model.ref.modelId, 512) || !text(model.hostId, 512) || !text(model.label, 256)
      || model.accountId !== undefined && !text(model.accountId, 512)
      || model.isDefault !== undefined && typeof model.isDefault !== 'boolean'
      || model.features !== undefined && (!Array.isArray(model.features) || model.features.length > 64
          || model.features.some(feature => !text(feature, 128))
          || new Set(model.features).size !== model.features.length)
    ) return false
    const key = JSON.stringify([model.ref.providerId, model.ref.modelId])
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}
