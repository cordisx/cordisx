import { useCallback } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Switch } from 'tdesign-react/es/switch/index.js'
import type { SshDiscoveryCandidate, SshProbeReasonCode } from '../../../mesh/ssh-discovery.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { meshCopy, type MeshCopyKey } from '../mesh-copy.js'
import { DeviceGlyphSvg } from './MeshTopologyGraph.js'

export function resolveSshCandidateKey(candidate: SshDiscoveryCandidate): string {
  if (candidate.candidateId) return candidate.candidateId
  const servicePort = candidate.servicePort ?? candidate.probe.webPort
  if (servicePort !== undefined) return `${candidate.hostAlias}:${servicePort}`
  if (candidate.probe.nodeId) return `${candidate.hostAlias}:${candidate.probe.nodeId}`
  return candidate.hostAlias
}

export function resolveSshCandidateEndpoint(candidate: SshDiscoveryCandidate): string | undefined {
  if (candidate.endpointUrl) return candidate.endpointUrl
  if (candidate.probe.endpointUrl) return candidate.probe.endpointUrl
  const port = candidate.servicePort ?? candidate.probe.webPort
  if (port === undefined) return undefined
  const hostPart = candidate.hostName.includes(':') && !candidate.hostName.startsWith('[')
    ? `[${candidate.hostName}]`
    : candidate.hostName
  return `http://${hostPart}:${port}`
}

function localizedProbeReason(reasonCode: SshProbeReasonCode, locale: string): string {
  if (reasonCode === 'cordisx-stopped') return meshCopy(locale, 'mesh.add.sshReasonStopped')
  if (reasonCode === 'cordisx-not-found') return meshCopy(locale, 'mesh.add.sshReasonMissing')
  if (reasonCode === 'ssh-timeout') return meshCopy(locale, 'mesh.add.sshReasonTimeout')
  if (reasonCode === 'ssh-auth-failed') return meshCopy(locale, 'mesh.add.sshReasonAuth')
  return meshCopy(locale, 'mesh.add.sshReasonUnreachable')
}

function localizedUnavailableBadge(candidate: SshDiscoveryCandidate, locale: string): string {
  if (candidate.probe.probeState === 'service-stopped') return meshCopy(locale, 'mesh.add.sshStoppedBadge')
  if (candidate.probe.probeState === 'not-installed') return meshCopy(locale, 'mesh.add.sshMissingBadge')
  return meshCopy(locale, 'mesh.add.sshUnreachableBadge')
}

function formatSshTarget(candidate: SshDiscoveryCandidate): string {
  const userPart = candidate.user ? `${candidate.user}@` : ''
  return `${userPart}${candidate.hostName}:${candidate.port}`
}

export interface MeshSshDiscoveryListProps {
  readonly locale: string
  readonly verifiedOrConnected: readonly SshDiscoveryCandidate[]
  readonly unavailable: readonly SshDiscoveryCandidate[]
  readonly hostCandidateCounts: ReadonlyMap<string, number>
  readonly enablingKeys: ReadonlySet<string>
  readonly enablingAll: boolean
  readonly onEnableCandidate: (candidate: SshDiscoveryCandidate) => void
  readonly onPairWithInvite: (candidate: SshDiscoveryCandidate) => void
  readonly onOpenNode?: (nodeId: string, displayName?: string, tab?: 'overview' | 'sync') => void
}

export function MeshSshDiscoveryList({
  locale,
  verifiedOrConnected,
  unavailable,
  hostCandidateCounts,
  enablingKeys,
  enablingAll,
  onEnableCandidate,
  onPairWithInvite,
  onOpenNode,
}: MeshSshDiscoveryListProps) {
  const t = useCallback((key: MeshCopyKey) => meshCopy(locale, key), [locale])

  return (
    <>
      {verifiedOrConnected.length > 0
        ? (
          <div className="cxm-discovery-group" data-mesh-ssh-group="verified">
            <div className="cxm-discovery-group-label">
              <HostIcon token="host:success" surfaceToken="host:success" size={14} />
              <span>{t('mesh.add.sshVerifiedGroup')}</span>
            </div>
            <div className="cxm-discovery-list" role="list">
              {verifiedOrConnected.map(item => {
                const candidateKey = resolveSshCandidateKey(item)
                const isMultiOnHost = (hostCandidateCounts.get(item.hostAlias) ?? 1) > 1
                const controlAttrId = isMultiOnHost ? candidateKey : item.hostAlias
                const isEnabling = enablingKeys.has(candidateKey)
                const isInviteRequired = item.pairingMode === 'invite-required' && !item.alreadyConnected
                const servicePort = item.servicePort ?? item.probe.webPort
                const instanceLabel = item.instanceLabel ?? item.probe.instanceLabel
                const platformText = item.probe.platform && item.probe.arch
                  ? `${item.probe.platform}/${item.probe.arch}`
                  : item.probe.platform
                const endpoint = resolveSshCandidateEndpoint(item)

                return (
                  <div
                    key={candidateKey}
                    className="cxm-discovery-row"
                    role="listitem"
                    data-mesh-ssh-candidate={controlAttrId}
                    data-mesh-ssh-candidate-id={candidateKey}
                    data-ssh-verified="true"
                    data-ssh-connected={item.alreadyConnected ? 'true' : 'false'}
                    data-ssh-pairing-mode={item.pairingMode ?? 'ssh-auto'}
                  >
                    <div className="cxm-discovery-row-lead">
                      <div className="cxm-node-row-icon">
                        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                          <DeviceGlyphSvg
                            kind={item.probe.platform === 'darwin' ? 'desktop' : 'server'}
                          />
                        </svg>
                        <span
                          className="cxm-node-row-status-dot"
                          style={{
                            backgroundColor: isInviteRequired
                              ? 'var(--cx-warning, #e37318)'
                              : 'var(--cx-success, #2ba471)',
                          }}
                        />
                      </div>
                      <div className="cxm-node-row-main">
                        <div className="cxm-card-title-row">
                          <span className="cxm-card-title">
                            {isMultiOnHost && servicePort !== undefined
                              ? `${item.hostAlias} :${servicePort}`
                              : item.hostAlias}
                          </span>
                          {item.alreadyConnected
                            ? (
                              <span
                                className="cxm-pill"
                                data-tone="success"
                                data-mesh-ssh-connected-badge={controlAttrId}
                              >
                                {t('mesh.add.sshConnectedBadge')}
                              </span>
                            )
                            : isInviteRequired
                            ? (
                              <span
                                className="cxm-pill"
                                data-tone="warning"
                                data-mesh-ssh-invite-badge={controlAttrId}
                              >
                                {t('mesh.add.sshInviteRequiredBadge')}
                              </span>
                            )
                            : (
                              <span className="cxm-pill" data-tone="success">
                                {item.probe.version
                                  ? `CordisX v${item.probe.version}`
                                  : t('mesh.add.sshReadyBadge')}
                              </span>
                            )}
                          <span className="cxm-tag">{isInviteRequired ? 'HTTP' : 'SSH'}</span>
                          {instanceLabel && instanceLabel !== item.hostAlias
                            ? <span className="cxm-tag">{instanceLabel}</span>
                            : null}
                          {item.probe.nodeName
                              && item.probe.nodeName !== item.hostAlias
                              && item.probe.nodeName !== instanceLabel
                            ? <span className="cxm-tag">{item.probe.nodeName}</span>
                            : null}
                        </div>
                        <div className="cxm-node-row-sub">
                          <code className="cxm-code">
                            {isInviteRequired && endpoint ? endpoint : formatSshTarget(item)}
                          </code>
                          {platformText ? <span>{platformText}</span> : null}
                          {servicePort !== undefined
                            ? <span className="cxm-tag">{`Web :${servicePort}`}</span>
                            : null}
                          {item.proxyJump
                            ? <span className="cxm-tag">{`via ${item.proxyJump}`}</span>
                            : null}
                          {isInviteRequired
                            ? (
                              <span className="cxm-discovery-reason">
                                {t('mesh.add.sshInviteRequiredReason')}
                              </span>
                            )
                            : null}
                        </div>
                      </div>
                    </div>
                    <div className="cxm-discovery-row-control">
                      {item.alreadyConnected
                        ? item.connectedNodeId && onOpenNode
                          ? (
                            <Button
                              tag="button"
                              type="button"
                              className="cxm-action-btn"
                              variant="outline"
                              theme="default"
                              data-mesh-ssh-open-node={controlAttrId}
                              onClick={() =>
                                onOpenNode(
                                  item.connectedNodeId!,
                                  item.probe.nodeName ?? instanceLabel ?? item.hostAlias,
                                  'overview',
                                )}
                            >
                              {t('mesh.detail.openNode')}
                            </Button>
                          )
                          : null
                        : isInviteRequired
                        ? (
                          <Button
                            tag="button"
                            type="button"
                            className="cxm-action-btn"
                            variant="outline"
                            theme="default"
                            data-mesh-ssh-invite-action={controlAttrId}
                            onClick={() => onPairWithInvite(item)}
                          >
                            {t('mesh.add.sshPairWithInvite')}
                          </Button>
                        )
                        : (
                          <Switch
                            size="small"
                            value={false}
                            loading={isEnabling}
                            disabled={enablingAll}
                            aria-label={`${t('mesh.add.enableSwitchLabel')} ${controlAttrId}`}
                            data-mesh-ssh-enable-switch={controlAttrId}
                            onChange={checked => {
                              if (checked) onEnableCandidate(item)
                            }}
                          />
                        )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
        : null}

      {unavailable.length > 0
        ? (
          <div className="cxm-discovery-group" data-mesh-ssh-group="unavailable">
            <div className="cxm-discovery-group-label">
              <HostIcon token="host:info" surfaceToken="host:info" size={14} />
              <span>{t('mesh.add.sshUnavailableGroup')}</span>
            </div>
            <div className="cxm-discovery-list" role="list">
              {unavailable.map(item => {
                const candidateKey = resolveSshCandidateKey(item)
                const controlAttrId = (hostCandidateCounts.get(item.hostAlias) ?? 1) > 1
                  ? candidateKey
                  : item.hostAlias
                const reasonText = localizedProbeReason(item.probe.reasonCode, locale)
                return (
                  <div
                    key={candidateKey}
                    className="cxm-discovery-row"
                    role="listitem"
                    data-state="unavailable"
                    data-mesh-ssh-candidate={controlAttrId}
                    data-mesh-ssh-candidate-id={candidateKey}
                    data-ssh-verified="false"
                  >
                    <div className="cxm-discovery-row-lead">
                      <div className="cxm-node-row-icon">
                        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
                          <DeviceGlyphSvg kind="server" />
                        </svg>
                        <span
                          className="cxm-node-row-status-dot"
                          style={{ backgroundColor: 'var(--cx-muted)' }}
                        />
                      </div>
                      <div className="cxm-node-row-main">
                        <div className="cxm-card-title-row">
                          <span className="cxm-card-title">{item.hostAlias}</span>
                          <span className="cxm-pill">
                            {localizedUnavailableBadge(item, locale)}
                          </span>
                          <span className="cxm-tag">SSH</span>
                        </div>
                        <div className="cxm-node-row-sub">
                          <code className="cxm-code">{formatSshTarget(item)}</code>
                          <span className="cxm-discovery-reason">{reasonText}</span>
                        </div>
                      </div>
                    </div>
                    <div className="cxm-discovery-row-control">
                      <Switch
                        size="small"
                        value={false}
                        disabled
                        aria-label={`${item.hostAlias}: ${reasonText}`}
                        data-mesh-ssh-disabled-switch={controlAttrId}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
        : null}
    </>
  )
}
