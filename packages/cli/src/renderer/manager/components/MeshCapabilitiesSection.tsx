import { useCallback, useMemo, useState } from 'react'
import { Select } from 'tdesign-react/es/select/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type {
  CapabilityAccessLevel,
  CapabilityAccessPolicyPatch,
  MeshNodeCapabilityEntry,
} from '../../../mesh/capabilities.js'
import type { MeshZoneId } from '../../../mesh/protocol-v1.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import { DeviceGlyphSvg } from './MeshTopologyGraph.js'
import { transportKindLabel } from './MeshTopologyInspector.js'

const ACCESS_LEVEL_ORDER: readonly CapabilityAccessLevel[] = [
  'disabled',
  'view-only',
  'comment-inspect',
  'interact',
  'full-control',
]

export interface MeshCapabilitiesSectionProps {
  readonly nodeId: string
  readonly locale: string
  readonly nodeZoneIds: readonly MeshZoneId[]
  readonly capabilities: readonly MeshNodeCapabilityEntry[]
  readonly cached?: boolean
  readonly canManage: boolean
  readonly onPolicyUpdated: (
    capabilityId: string,
    nextPolicy: MeshNodeCapabilityEntry['policy'],
    effectiveAccessLevel: CapabilityAccessLevel,
  ) => void
  readonly onNotify: (type: 'success' | 'error' | 'info', message: string) => void
}

function accessLevelCopyKey(level: CapabilityAccessLevel): MeshCopyKey {
  if (level === 'view-only') return 'mesh.capabilities.level.view-only'
  if (level === 'comment-inspect') return 'mesh.capabilities.level.comment-inspect'
  if (level === 'interact') return 'mesh.capabilities.level.interact'
  if (level === 'full-control') return 'mesh.capabilities.level.full-control'
  return 'mesh.capabilities.level.disabled'
}

function accessLevelTone(level: CapabilityAccessLevel): 'success' | 'warning' | 'primary' | undefined {
  if (level === 'disabled') return undefined
  if (level === 'full-control') return 'warning'
  if (level === 'interact') return 'primary'
  return 'success'
}

/**
 * Lazy-loaded "设备能力与远端授权" section inside `MeshNodeDetailPage`.
 * Uses Host TDesign primitives (`Select`, `Switch`), monochrome Host tokens,
 * and instant real-time auto-save (no manual save or refresh buttons).
 */
export function MeshCapabilitiesSection({
  nodeId,
  locale,
  nodeZoneIds,
  capabilities,
  cached,
  canManage,
  onPolicyUpdated,
  onNotify,
}: MeshCapabilitiesSectionProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])
  const [savingId, setSavingId] = useState<string | null>(null)

  const accessLevelOptions = useMemo(
    () =>
      ACCESS_LEVEL_ORDER.map(level => ({
        value: level,
        label: t(accessLevelCopyKey(level)),
      })),
    [t],
  )

  const persistPolicy = useCallback(async (
    entry: MeshNodeCapabilityEntry,
    patch: CapabilityAccessPolicyPatch,
  ) => {
    if (!canManage) return
    const capabilityId = entry.descriptor.id
    setSavingId(capabilityId)

    const optimisticAccessLevel: CapabilityAccessLevel = patch.accessLevel ?? entry.policy.accessLevel
    const optimisticEnabled: boolean = patch.enabled !== undefined
      ? patch.enabled
      : optimisticAccessLevel !== 'disabled'
    const optimisticZones = patch.allowedSourceZones === null
      ? undefined
      : (patch.allowedSourceZones ?? entry.policy.allowedSourceZones)
    const optimisticPolicy: MeshNodeCapabilityEntry['policy'] = {
      ...entry.policy,
      enabled: optimisticEnabled && optimisticAccessLevel !== 'disabled',
      accessLevel: optimisticEnabled ? optimisticAccessLevel : 'disabled',
      ...(optimisticZones && optimisticZones.length > 0 ? { allowedSourceZones: optimisticZones } : {}),
    }
    if (patch.allowedSourceZones === null && 'allowedSourceZones' in optimisticPolicy) {
      delete (optimisticPolicy as { allowedSourceZones?: readonly MeshZoneId[] }).allowedSourceZones
    }
    const optimisticEffective: CapabilityAccessLevel = optimisticPolicy.enabled
      ? optimisticPolicy.accessLevel
      : 'disabled'

    // Optimistic update for responsive real-time auto-save UX.
    onPolicyUpdated(capabilityId, optimisticPolicy, optimisticEffective)

    try {
      const res = await fetch(
        `/api/mesh/nodes/${encodeURIComponent(nodeId)}/capabilities/${encodeURIComponent(capabilityId)}/policy`,
        {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        },
      )
      const data = await res.json().catch(() => ({ ok: false })) as {
        ok?: boolean
        message?: string
        policy?: MeshNodeCapabilityEntry['policy']
        effectiveAccessLevel?: CapabilityAccessLevel
      }
      if (!res.ok || !data.ok || !data.policy) {
        // Rollback optimistic update on failure.
        onPolicyUpdated(capabilityId, entry.policy, entry.effectiveAccessLevel)
        onNotify('error', data.message ?? t('mesh.capabilities.policyFailed'))
        return
      }
      onPolicyUpdated(capabilityId, data.policy, data.effectiveAccessLevel ?? optimisticEffective)
      onNotify('success', t('mesh.capabilities.policySaved'))
    } catch {
      onPolicyUpdated(capabilityId, entry.policy, entry.effectiveAccessLevel)
      onNotify('error', t('mesh.capabilities.policyFailed'))
    } finally {
      setSavingId(prev => (prev === capabilityId ? null : prev))
    }
  }, [canManage, nodeId, onNotify, onPolicyUpdated, t])

  return (
    <section className="cxm-section" data-mesh-detail-capabilities="true">
      <header className="cxm-section-head">
        <div className="cxm-section-heading">
          <div className="cxm-card-title-row">
            <h3 className="cxm-section-title">{t('mesh.capabilities.title')}</h3>
            {cached
              ? <span className="cxm-pill" data-tone="warning">{t('mesh.capabilities.cachedHint')}</span>
              : null}
          </div>
          <p className="cxm-section-subtitle">{t('mesh.capabilities.subtitle')}</p>
        </div>
      </header>

      {capabilities.length === 0
        ? (
          <div className="cxm-empty-inline">
            <HostIcon token="permissions" size={16} />
            <span>{t('mesh.capabilities.empty')}</span>
          </div>
        )
        : (
          <div className="cxm-node-list" data-mesh-capabilities-list="true">
            {capabilities.map(entry => {
              const { descriptor, policy, effectiveAccessLevel } = entry
              const isSaving = savingId === descriptor.id
              const zoneRestricted = Boolean(policy.allowedSourceZones && policy.allowedSourceZones.length > 0)
              const previewActions = descriptor.actions.filter(action => !action.includes('_')).slice(0, 6)
              const remainingActions = Math.max(
                0,
                descriptor.actions.filter(action => !action.includes('_')).length - previewActions.length,
              )

              return (
                <article
                  key={descriptor.id}
                  className="cxm-cap-row"
                  data-mesh-capability-row={descriptor.id}
                  data-capability-available={descriptor.available ? 'true' : 'false'}
                  data-capability-level={effectiveAccessLevel}
                >
                  <div className="cxm-cap-row-main">
                    <div className="cxm-cap-icon" aria-hidden="true">
                      <svg width="18" height="18" viewBox="0 0 20 20">
                        <DeviceGlyphSvg kind={descriptor.kind} />
                      </svg>
                    </div>
                    <div className="cxm-cap-copy">
                      <div className="cxm-card-title-row">
                        <span className="cxm-card-title">{descriptor.label}</span>
                        <span
                          className="cxm-pill"
                          data-tone={descriptor.available ? 'success' : 'warning'}
                          data-mesh-capability-availability={descriptor.id}
                        >
                          {descriptor.available ? t('mesh.capabilities.available') : t('mesh.capabilities.unavailable')}
                        </span>
                        <span
                          className="cxm-pill"
                          data-tone={accessLevelTone(effectiveAccessLevel)}
                          data-mesh-capability-level-badge={descriptor.id}
                        >
                          {t(accessLevelCopyKey(effectiveAccessLevel))}
                        </span>
                      </div>

                      <div className="cxm-cap-meta-row">
                        <code className="cxm-code">{descriptor.id}</code>
                        {descriptor.deviceClass
                          ? (
                            <span className="cxm-tag">
                              {descriptor.deviceClass === 'abstract'
                                ? t('mesh.deviceClass.abstract')
                                : t('mesh.deviceClass.physical')}
                            </span>
                          )
                          : null}
                        {descriptor.carrier
                          ? <span className="cxm-tag">{transportKindLabel(descriptor.carrier, locale)}</span>
                          : null}
                        {descriptor.version && descriptor.version !== '0.0.0'
                          ? <span className="cxm-tag">{`v${descriptor.version}`}</span>
                          : null}
                      </div>

                      {descriptor.description || descriptor.unavailableReason
                        ? (
                          <p className="cxm-cap-desc">
                            {descriptor.available
                              ? descriptor.description
                              : (descriptor.unavailableReason ?? descriptor.description)}
                          </p>
                        )
                        : null}

                      {previewActions.length > 0
                        ? (
                          <div className="cxm-tags" aria-label={t('mesh.capabilities.actions')}>
                            {previewActions.map(action => (
                              <span key={action} className="cxm-tag">
                                {action}
                              </span>
                            ))}
                            {remainingActions > 0 ? <span className="cxm-tag">{`+${remainingActions}`}</span> : null}
                          </div>
                        )
                        : null}

                      {descriptor.endpoints && descriptor.endpoints.length > 0
                        ? (
                          <div className="cxm-cap-endpoints">
                            <span className="cxm-meta-label">{t('mesh.capabilities.endpoints')}</span>
                            <div className="cxm-tags">
                              {descriptor.endpoints.map(ep => (
                                <span key={ep.id} className="cxm-tag" data-mesh-capability-endpoint={ep.id}>
                                  {ep.label}
                                </span>
                              ))}
                            </div>
                          </div>
                        )
                        : null}
                    </div>
                  </div>

                  <div className="cxm-cap-controls">
                    <div className="cxm-cap-control-group">
                      <span className="cxm-meta-label">{t('mesh.capabilities.accessLevel')}</span>
                      <Select
                        size="small"
                        className="cxm-cap-level-select"
                        aria-label={`${descriptor.label} ${t('mesh.capabilities.accessLevel')}`}
                        data-mesh-capability-select={descriptor.id}
                        value={effectiveAccessLevel}
                        disabled={!canManage || isSaving}
                        options={accessLevelOptions}
                        onChange={value => {
                          const nextLevel = String(value) as CapabilityAccessLevel
                          void persistPolicy(entry, {
                            enabled: nextLevel !== 'disabled',
                            accessLevel: nextLevel,
                          })
                        }}
                      />
                    </div>

                    <label className="cxm-cap-zone-toggle">
                      <span className="cxm-meta-label">{t('mesh.capabilities.zoneRestriction')}</span>
                      <Switch
                        size="small"
                        aria-label={`${descriptor.label} ${t('mesh.capabilities.zoneRestriction')}`}
                        data-mesh-capability-zone-switch={descriptor.id}
                        value={zoneRestricted}
                        disabled={!canManage || isSaving || effectiveAccessLevel === 'disabled'}
                        onChange={checked => {
                          const enabled = Boolean(checked)
                          void persistPolicy(entry, {
                            allowedSourceZones: enabled
                              ? (nodeZoneIds.length > 0 ? nodeZoneIds : ['zone:default'])
                              : null,
                          })
                        }}
                      />
                    </label>
                  </div>
                </article>
              )
            })}
          </div>
        )}
    </section>
  )
}
