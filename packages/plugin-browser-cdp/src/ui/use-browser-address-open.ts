import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  BrowserMeshNodeSummary,
  BrowserViewportMode,
  CdpTargetInfo,
  PublicBrowserProfile,
  PublicBrowserSessionSummary,
  PublicDiscoveredChromeEndpoint,
} from '../types.js'
import { type NavigableUrlErrorReason, parseNavigableUrl, urlsEffectivelyMatch } from '../url-utils.js'
import type { BrowserCdpApiClient } from './browser-cdp-api.js'
import {
  loadAutoConnectDefaultBrowser,
  saveAutoConnectDefaultBrowser,
  subscribeAutoConnectDefaultBrowser,
} from './browser-cdp-pane-utils.js'
import type { BrowserAddressBannerState } from './BrowserAddressBanner.js'

interface ErrorWithCode {
  readonly code?: unknown
  readonly status?: unknown
  readonly message?: unknown
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as ErrorWithCode).code
    if (typeof code === 'string' && code.trim()) return code.trim().toUpperCase()
  }
  return ''
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim()
  if (err && typeof err === 'object' && typeof (err as ErrorWithCode).message === 'string') {
    return ((err as ErrorWithCode).message as string).trim()
  }
  return ''
}

export function findManagedFallbackProfile(
  nodeFilteredProfiles: readonly PublicBrowserProfile[],
  allProfiles: readonly PublicBrowserProfile[],
): PublicBrowserProfile | undefined {
  const pickFrom = (list: readonly PublicBrowserProfile[]) =>
    list.find(p => p.enabled && p.mode === 'managed-launch' && p.id === 'managed-isolated-chrome')
      ?? list.find(p => p.enabled && p.mode === 'managed-launch')
  return pickFrom(nodeFilteredProfiles) ?? pickFrom(allProfiles)
}

export function findDefaultAutoDiscoverProfile(
  nodeFilteredProfiles: readonly PublicBrowserProfile[],
  allProfiles: readonly PublicBrowserProfile[],
): PublicBrowserProfile | undefined {
  const pickFrom = (list: readonly PublicBrowserProfile[]) =>
    list.find(p => p.enabled && p.mode === 'auto-discover' && p.id === 'local-chrome-discover')
      ?? list.find(p => p.enabled && p.mode === 'auto-discover')
  return pickFrom(nodeFilteredProfiles) ?? pickFrom(allProfiles)
}

export function buildInvalidUrlBanner(
  reason: NavigableUrlErrorReason,
  zh: boolean,
): BrowserAddressBannerState {
  if (reason === 'empty') {
    return {
      kind: 'invalid-url',
      title: zh ? '请输入要打开的网址' : 'Enter a URL to open',
      detail: zh
        ? '可输入域名（如 github.com、baidu.com/s?wd=1）、本地地址（如 localhost:57870）或完整链接。'
        : 'Type a domain (e.g. github.com), local address (e.g. localhost:57870), or full http(s) URL.',
    }
  }
  if (reason === 'unsupported-scheme') {
    return {
      kind: 'invalid-url',
      title: zh ? '暂不支持此链接协议' : 'Unsupported URL scheme',
      detail: zh
        ? '仅支持 http://、https:// 或 about: 地址，请检查输入后重试。'
        : 'Only http://, https://, and about: URLs are supported.',
    }
  }
  return {
    kind: 'invalid-url',
    title: zh ? '无法识别该网址格式' : 'Invalid URL format',
    detail: zh
      ? '请输入有效域名或链接，例如 github.com、localhost:57870 或 https://example.com。'
      : 'Enter a valid hostname or URL, such as github.com, localhost:57870, or https://example.com.',
  }
}

export function classifyBrowserOpenError(
  err: unknown,
  options: {
    readonly zh: boolean
    readonly pendingUrl?: string | undefined
    readonly managedFallback?: PublicBrowserProfile | undefined
    readonly usedProfileId?: string | undefined
    readonly isAutoDiscover?: boolean | undefined
  },
): BrowserAddressBannerState {
  const { zh, pendingUrl, managedFallback, usedProfileId, isAutoDiscover = false } = options
  const code = extractErrorCode(err)
  const message = extractErrorMessage(err)
  const canUseManagedFallback = Boolean(managedFallback && managedFallback.id !== usedProfileId)

  if (
    code === 'CDP_APPROVAL_DECLINED'
    || /CDP_APPROVAL_DECLINED|declined|approval|rejected.*debug|timed?\s*out/iu.test(message)
  ) {
    return {
      kind: 'approval-declined',
      title: zh ? '本机 Chrome 远程调试未获允许' : 'Local Chrome remote debugging was not allowed',
      detail: zh
        ? 'Chrome 的「要允许远程调试吗？」授权被拒绝或已超时。可重试并在弹窗中点击「允许」，或改用隔离托管 Chrome。'
        : 'Chrome declined or timed out the remote debugging prompt. Retry and click Allow, or switch to managed Chrome.',
      pendingUrl,
      canRetry: true,
      canUseManagedFallback,
      managedProfileName: managedFallback?.name,
      showManageAction: true,
    }
  }

  if (
    code === 'NO_RUNNING_CHROME_FOUND'
    || code === 'DISCOVERED_ENDPOINT_NOT_FOUND'
    || (isAutoDiscover && /no running chrome|remote-debugging|endpoint not found|not discovered/iu.test(message))
  ) {
    return {
      kind: 'no-chrome-found',
      title: zh ? '未检测到可连接的本机 Chrome' : 'No connectable local Chrome detected',
      detail: zh
        ? '请先在 Chrome 打开 chrome://inspect/#remote-debugging 启用远程调试，或直接使用隔离托管 Chrome。'
        : 'Enable chrome://inspect/#remote-debugging in Chrome first, or use managed isolated Chrome.',
      pendingUrl,
      canRetry: true,
      canUseManagedFallback,
      managedProfileName: managedFallback?.name,
      showManageAction: true,
    }
  }

  return {
    kind: 'connect-error',
    title: zh ? '无法连接浏览器' : 'Unable to connect browser',
    detail: message || (zh ? '连接浏览器失败，请重试或前往管理账号。' : 'Failed to connect browser.'),
    pendingUrl,
    canRetry: true,
    canUseManagedFallback,
    managedProfileName: managedFallback?.name,
    showManageAction: true,
  }
}

export interface UseBrowserAddressOpenOptions {
  readonly api: BrowserCdpApiClient
  readonly zh: boolean
  readonly initialSession: PublicBrowserSessionSummary | undefined
  readonly session: PublicBrowserSessionSummary | undefined
  readonly paneParams: Readonly<Record<string, unknown>>
  readonly targets: readonly CdpTargetInfo[]
  readonly profiles: readonly PublicBrowserProfile[]
  readonly nodeFilteredProfiles: readonly PublicBrowserProfile[]
  readonly nodes: readonly BrowserMeshNodeSummary[]
  readonly selectedNode: BrowserMeshNodeSummary | undefined
  readonly localNodeId: string | undefined
  readonly selectedSource: string
  readonly urlInput: string
  readonly setProfiles: (next: readonly PublicBrowserProfile[]) => void
  readonly setDiscovered: (next: readonly PublicDiscoveredChromeEndpoint[]) => void
  readonly setSelectedSource: (next: string) => void
  readonly setSelectedNodeId: (next: string) => void
  readonly setTargets: (next: readonly CdpTargetInfo[]) => void
  readonly setSession: (next: PublicBrowserSessionSummary) => void
  readonly setViewportMode: (next: BrowserViewportMode) => void
  readonly setUrlInput: (next: string) => void
  readonly syncBoundPane: (
    boundSession: PublicBrowserSessionSummary,
    boundTarget?: {
      readonly targetId?: string | undefined
      readonly title?: string | undefined
      readonly url?: string | undefined
    },
    viewportModeOverride?: BrowserViewportMode,
  ) => void
}

export function useBrowserAddressOpen(options: UseBrowserAddressOpenOptions) {
  const {
    api,
    zh,
    initialSession,
    session,
    paneParams,
    targets,
    profiles,
    nodeFilteredProfiles,
    nodes,
    selectedNode,
    localNodeId,
    selectedSource,
    urlInput,
    setProfiles,
    setDiscovered,
    setSelectedSource,
    setSelectedNodeId,
    setTargets,
    setSession,
    setViewportMode,
    setUrlInput,
    syncBoundPane,
  } = options

  const [connecting, setConnecting] = useState(false)
  const [addressBanner, setAddressBanner] = useState<BrowserAddressBannerState | undefined>(undefined)
  const [autoConnectDefault, setAutoConnectDefault] = useState<boolean>(() => loadAutoConnectDefaultBrowser())
  const attemptIdRef = useRef(0)
  const autoConnectAttemptedRef = useRef(false)

  useEffect(() => {
    return subscribeAutoConnectDefaultBrowser(() => {
      setAutoConnectDefault(loadAutoConnectDefaultBrowser())
    })
  }, [])

  const handleToggleAutoConnectDefault = useCallback(() => {
    setAutoConnectDefault(current => {
      const next = !current
      saveAutoConnectDefaultBrowser(next)
      return next
    })
  }, [])

  const bindConnectedSession = useCallback(
    async (
      baseSession: PublicBrowserSessionSummary,
      attemptId: number,
      targetUrl?: string,
      preferNewTarget = false,
    ): Promise<boolean> => {
      let nextTargets: readonly CdpTargetInfo[]
      let createdNewTarget = false
      if (!targetUrl) {
        nextTargets = await api.listTargets(baseSession.sessionId).catch(() => [])
      } else if (!preferNewTarget && urlsEffectivelyMatch(baseSession.activeUrl, targetUrl)) {
        nextTargets = await api.listTargets(baseSession.sessionId).catch(() => [])
      } else {
        nextTargets = await api.createTarget(baseSession.sessionId, targetUrl).then(list => {
          createdNewTarget = true
          return list
        }).catch(async () => {
          await api.navigate(baseSession.sessionId, {
            action: 'goto',
            url: targetUrl,
            targetId: baseSession.activeTargetId,
          })
          return await api.listTargets(baseSession.sessionId).catch(() => [])
        })
      }
      if (attemptIdRef.current !== attemptId) return false
      const matchedByUrl = targetUrl ? nextTargets.find(t => urlsEffectivelyMatch(t.url, targetUrl)) : undefined
      const activeTarget = createdNewTarget
        ? (nextTargets.find(t => t.active)
          ?? matchedByUrl
          ?? nextTargets[nextTargets.length - 1]
          ?? nextTargets.find(t => t.targetId === baseSession.activeTargetId))
        : (matchedByUrl
          ?? nextTargets.find(t => t.targetId === baseSession.activeTargetId)
          ?? nextTargets.find(t => t.active)
          ?? nextTargets[nextTargets.length - 1])
      const resolvedUrl = activeTarget?.url && activeTarget.url !== 'about:blank'
        ? activeTarget.url
        : (targetUrl ?? activeTarget?.url ?? baseSession.activeUrl)
      const boundSession: PublicBrowserSessionSummary = {
        ...baseSession,
        activeTargetId: activeTarget?.targetId ?? baseSession.activeTargetId,
        activeUrl: resolvedUrl,
        activeTitle: activeTarget?.title ?? baseSession.activeTitle,
      }
      setTargets(nextTargets)
      setSession(boundSession)
      if (boundSession.viewportMode) setViewportMode(boundSession.viewportMode)
      setUrlInput(boundSession.activeUrl ?? targetUrl ?? '')
      syncBoundPane(boundSession, activeTarget, boundSession.viewportMode)
      setAddressBanner(undefined)
      return true
    },
    [api, setSession, setTargets, setUrlInput, setViewportMode, syncBoundPane],
  )

  const connectOrOpenWithoutSession = useCallback(
    async (
      targetUrl: string | undefined,
      opts: {
        readonly overrideProfile?: PublicBrowserProfile | undefined
        readonly forceRetry?: boolean | undefined
        readonly silentWhenNoChrome?: boolean | undefined
        readonly skipIfAlreadyConnected?: boolean | undefined
      } = {},
    ) => {
      const { overrideProfile, forceRetry = true, silentWhenNoChrome = false, skipIfAlreadyConnected = false } = opts
      const attemptId = ++attemptIdRef.current
      setConnecting(true)

      let effectiveProfiles = profiles
      let effectiveNodeProfiles = nodeFilteredProfiles
      if (!overrideProfile && effectiveProfiles.length === 0 && !selectedSource) {
        const loaded = await api.listProfiles().catch(() => undefined)
        if (attemptIdRef.current !== attemptId) return
        if (loaded && loaded.profiles.length > 0) {
          effectiveProfiles = loaded.profiles
          effectiveNodeProfiles = loaded.profiles
          setProfiles(loaded.profiles)
        }
      }

      const managedFallback = findManagedFallbackProfile(effectiveNodeProfiles, effectiveProfiles)

      const targetSource = overrideProfile
        ? `profile:${overrideProfile.id}`
        : selectedSource
          || (effectiveNodeProfiles.find(p => p.enabled) ?? effectiveNodeProfiles[0]
            ? `profile:${(effectiveNodeProfiles.find(p => p.enabled) ?? effectiveNodeProfiles[0]!).id}`
            : '')

      if (!targetSource) {
        setConnecting(false)
        if (!silentWhenNoChrome) {
          setAddressBanner({
            kind: 'connect-error',
            title: zh ? '尚未配置可用的浏览器实例' : 'No browser profile available',
            detail: zh
              ? '请前往「管理账号」启用或添加浏览器配置，然后再重试连接。'
              : 'Open "Manage accounts" to enable or add a browser profile first.',
            pendingUrl: targetUrl,
            canRetry: true,
            canUseManagedFallback: Boolean(managedFallback),
            managedProfileName: managedFallback?.name,
            showManageAction: true,
          })
        }
        return
      }

      const isDiscoveredSource = targetSource.startsWith('discovered:')
      const targetProfileId = isDiscoveredSource ? undefined : targetSource.replace(/^profile:/u, '')
      const targetProfile = overrideProfile
        ?? (targetProfileId ? effectiveProfiles.find(p => p.id === targetProfileId) : undefined)

      if (targetProfile && !targetProfile.enabled) {
        setConnecting(false)
        if (!silentWhenNoChrome) {
          setAddressBanner({
            kind: 'connect-error',
            title: zh ? `「${targetProfile.name}」当前未启用` : `"${targetProfile.name}" is disabled`,
            detail: zh
              ? '你可以在「管理账号」中启用该配置，或直接使用隔离托管 Chrome。'
              : 'Enable this profile in "Manage accounts", or use managed Chrome instead.',
            pendingUrl: targetUrl,
            canRetry: false,
            canUseManagedFallback: Boolean(managedFallback && managedFallback.id !== targetProfile.id),
            managedProfileName: managedFallback?.name,
            showManageAction: true,
          })
        }
        return
      }

      const isAutoDiscover = !isDiscoveredSource && targetProfile?.mode === 'auto-discover'

      try {
        if (isAutoDiscover && targetProfile) {
          // 1. Check existing active connected auto-discover session
          const existingSessions = await api.listSessions().catch(() => [])
          if (attemptIdRef.current !== attemptId) return
          const reusable = existingSessions.find(
            item =>
              item.status === 'connected' && (item.profileId === targetProfile.id || item.mode === 'auto-discover'),
          )
          if (reusable) {
            if (skipIfAlreadyConnected && !targetUrl) {
              // On blank New Tab mount, Chrome is already connected — keep New Tab ready without hijacking an open page
              return
            }
            setAddressBanner({
              kind: 'loading',
              title: targetUrl
                ? (zh ? '正在已连接的本机 Chrome 中打开页面' : 'Opening page in connected Chrome')
                : (zh ? '正在连接已打开的本机 Chrome' : 'Connecting to active Chrome'),
              pendingUrl: targetUrl,
              showManageAction: false,
            })
            await bindConnectedSession(reusable, attemptId, targetUrl, Boolean(targetUrl))
            return
          }

          // 2. Discover running local Chrome endpoints before dialing
          let discoveredEndpointId: string | undefined
          if (typeof api.discoverLocal === 'function') {
            if (!silentWhenNoChrome) {
              setAddressBanner({
                kind: 'loading',
                title: zh ? '正在检测本机 Chrome' : 'Detecting local Chrome',
                detail: zh
                  ? '正在查找已开启远程调试的默认 Chrome 实例…'
                  : 'Scanning for local Chrome with remote debugging…',
                pendingUrl: targetUrl,
                canUseManagedFallback: Boolean(managedFallback),
                managedProfileName: managedFallback?.name,
                showManageAction: true,
              })
            }
            const foundEndpoints = await api.discoverLocal().catch(() => [])
            if (attemptIdRef.current !== attemptId) return
            setDiscovered(foundEndpoints)
            discoveredEndpointId = foundEndpoints[0]?.id

            const hasCustomDiscoverPaths = Boolean(targetProfile.autoDiscoverPaths?.length)
            if (!discoveredEndpointId && (!hasCustomDiscoverPaths || silentWhenNoChrome)) {
              if (!silentWhenNoChrome) {
                setAddressBanner({
                  kind: 'no-chrome-found',
                  title: zh ? '未检测到可连接的本机 Chrome' : 'No connectable local Chrome detected',
                  detail: zh
                    ? '请先在 Chrome 打开 chrome://inspect/#remote-debugging 启用远程调试，或直接使用隔离托管 Chrome。'
                    : 'Enable chrome://inspect/#remote-debugging in Chrome first, or use managed isolated Chrome.',
                  pendingUrl: targetUrl,
                  canRetry: true,
                  canUseManagedFallback: Boolean(managedFallback),
                  managedProfileName: managedFallback?.name,
                  showManageAction: true,
                })
              }
              return
            }
          } else if (silentWhenNoChrome) {
            return
          }

          // 3. Connect to discovered endpoint while showing centered full-pane Chrome approval guidance
          setAddressBanner({
            kind: 'approval-pending',
            title: zh ? '正在连接默认 Chrome' : 'Connecting to default Chrome',
            detail: zh
              ? '检测到已打开的本机 Chrome，请在弹出的「要允许远程调试吗？」中点击「允许」。'
              : 'Local Chrome detected. Click "Allow" in Chrome\'s "Allow remote debugging?" dialog.',
            statusHint: zh ? '允许后自动继续' : 'Continues automatically once allowed',
            pendingUrl: targetUrl,
            canUseManagedFallback: Boolean(managedFallback),
            managedProfileName: managedFallback?.name,
            showManageAction: true,
          })
          const created = await api.startSession({
            ...(discoveredEndpointId ? { discoveredEndpointId } : {}),
            profileId: targetProfile.id,
            forceRetry,
            ...(targetUrl ? { initialUrl: targetUrl } : {}),
          })
          if (attemptIdRef.current !== attemptId) return
          await bindConnectedSession(created, attemptId, targetUrl, false)
          return
        }

        // Managed / remote / static profile OR explicit discovered endpoint
        const profileLabel = targetProfile?.name
          ?? (isDiscoveredSource ? (zh ? '本机 Chrome' : 'Local Chrome') : targetProfileId ?? 'Chrome')
        setAddressBanner({
          kind: isDiscoveredSource ? 'approval-pending' : 'loading',
          title: zh ? `正在启动/连接「${profileLabel}」` : `Starting/connecting "${profileLabel}"`,
          detail: isDiscoveredSource
            ? (zh
              ? '请在 Chrome 弹出的「要允许远程调试吗？」中点击「允许」。'
              : 'Click "Allow" in Chrome\'s "Allow remote debugging?" dialog.')
            : (targetUrl
              ? (zh ? '启动完成后将自动打开目标页面。' : 'Target page will open automatically once ready.')
              : undefined),
          statusHint: isDiscoveredSource ? (zh ? '允许后自动继续' : 'Continues automatically once allowed') : undefined,
          pendingUrl: targetUrl,
          canUseManagedFallback: isDiscoveredSource ? Boolean(managedFallback) : false,
          managedProfileName: managedFallback?.name,
          showManageAction: isDiscoveredSource,
        })

        const created = isDiscoveredSource
          ? await api.startSession({
            discoveredEndpointId: targetSource.slice('discovered:'.length),
            forceRetry,
            ...(targetUrl ? { initialUrl: targetUrl } : {}),
          })
          : await api.startSession({
            profileId: targetProfileId,
            forceRetry,
            ...(targetUrl ? { initialUrl: targetUrl } : {}),
          })
        if (attemptIdRef.current !== attemptId) return
        await bindConnectedSession(created, attemptId, targetUrl, false)
      } catch (err) {
        if (attemptIdRef.current !== attemptId) return
        setAddressBanner(
          classifyBrowserOpenError(err, {
            zh,
            pendingUrl: targetUrl,
            managedFallback,
            usedProfileId: targetProfile?.id,
            isAutoDiscover: isAutoDiscover || isDiscoveredSource,
          }),
        )
      } finally {
        if (attemptIdRef.current === attemptId) {
          setConnecting(false)
        }
      }
    },
    [
      api,
      bindConnectedSession,
      nodeFilteredProfiles,
      profiles,
      selectedSource,
      setDiscovered,
      setProfiles,
      zh,
    ],
  )

  // Strictly 1-shot default auto-connect when enabled (default true):
  // - Only fires when a local Chrome instance is discovered and no session/explicit-attach is active.
  // - Uses `forceRetry: false` so CdpConnectionPool's 60s decline cooldown blocks any popup storm.
  // - Never loops on failure or React re-renders (`autoConnectAttemptedRef`).
  const isSpecialView = paneParams.view === 'manage'
    || paneParams.view === 'manage-pages'
    || paneParams.view === 'manage-accounts'
    || paneParams.view === 'manage-devices'
    || paneParams.view === 'history'
  const hasAttachParam = typeof paneParams.sessionId === 'string'
    || typeof paneParams.discoveredEndpointId === 'string'
  const isLocalNodeSelected = !selectedNode || selectedNode.isSelf
  const defaultAutoProfile = findDefaultAutoDiscoverProfile(nodeFilteredProfiles, profiles)
  const isDefaultAutoSelected = Boolean(
    defaultAutoProfile
      && isLocalNodeSelected
      && (!selectedSource || selectedSource === `profile:${defaultAutoProfile.id}`),
  )

  useEffect(() => {
    if (!autoConnectDefault) return
    if (initialSession || session || isSpecialView || hasAttachParam) return
    if (autoConnectAttemptedRef.current) return
    if (!isDefaultAutoSelected || !defaultAutoProfile) return
    if (typeof api.discoverLocal !== 'function') return

    autoConnectAttemptedRef.current = true
    void connectOrOpenWithoutSession(undefined, {
      overrideProfile: defaultAutoProfile,
      forceRetry: false,
      silentWhenNoChrome: true,
      skipIfAlreadyConnected: true,
    })
  }, [
    api.discoverLocal,
    autoConnectDefault,
    connectOrOpenWithoutSession,
    defaultAutoProfile,
    hasAttachParam,
    initialSession,
    isDefaultAutoSelected,
    isSpecialView,
    session,
  ])

  const handleNavigate = useCallback(
    async (action: 'goto' | 'back' | 'forward' | 'reload', url?: string, ignoreCache?: boolean) => {
      if (!session) {
        if (action !== 'goto') return
        const parsed = parseNavigableUrl(url ?? urlInput)
        if (!parsed.ok) {
          setAddressBanner(buildInvalidUrlBanner(parsed.reason, zh))
          return
        }
        setUrlInput(parsed.url)
        await connectOrOpenWithoutSession(parsed.url, { forceRetry: true })
        return
      }

      let normalizedUrl = url
      if (action === 'goto') {
        const parsed = parseNavigableUrl(url ?? urlInput)
        if (!parsed.ok) {
          setAddressBanner(buildInvalidUrlBanner(parsed.reason, zh))
          return
        }
        normalizedUrl = parsed.url
        setUrlInput(parsed.url)
      }

      const resolvedTargetId = (
          session.activeTargetId
          && (targets.length === 0 || targets.some(t => t.targetId === session.activeTargetId))
        )
        ? session.activeTargetId
        : (targets.find(t => t.active)?.targetId ?? targets[0]?.targetId ?? session.activeTargetId)

      setAddressBanner(undefined)
      try {
        const res = await api.navigate(session.sessionId, {
          action,
          url: normalizedUrl,
          targetId: resolvedTargetId,
          ...(ignoreCache !== undefined ? { ignoreCache } : {}),
        })
        const refreshed = await api.listTargets(session.sessionId).catch(() => targets)
        setTargets(refreshed)
        const activeTarget = refreshed.find(t => t.targetId === resolvedTargetId)
          ?? refreshed.find(t => t.active)
          ?? refreshed[0]
        const nextUrl = res.activeUrl ?? activeTarget?.url ?? normalizedUrl ?? session.activeUrl
        const nextTitle = activeTarget?.title ?? session.activeTitle
        if (nextUrl) setUrlInput(nextUrl)
        const nextSession: PublicBrowserSessionSummary = {
          ...session,
          activeTargetId: activeTarget?.targetId ?? session.activeTargetId,
          activeUrl: nextUrl,
          activeTitle: nextTitle,
        }
        setSession(nextSession)
        syncBoundPane(nextSession, { targetId: nextSession.activeTargetId, title: nextTitle, url: nextUrl })
      } catch (err) {
        const managedFallback = findManagedFallbackProfile(nodeFilteredProfiles, profiles)
        setAddressBanner(
          classifyBrowserOpenError(err, {
            zh,
            pendingUrl: normalizedUrl,
            managedFallback,
            usedProfileId: session.profileId,
          }),
        )
      }
    },
    [
      api,
      connectOrOpenWithoutSession,
      nodeFilteredProfiles,
      profiles,
      session,
      setSession,
      setTargets,
      setUrlInput,
      syncBoundPane,
      targets,
      urlInput,
      zh,
    ],
  )

  const handleUseManagedFallback = useCallback(() => {
    const managedFallback = findManagedFallbackProfile(nodeFilteredProfiles, profiles)
    if (!managedFallback) return
    const pendingRaw = (addressBanner?.pendingUrl ?? urlInput).trim()
    let targetUrl: string | undefined
    if (pendingRaw) {
      const parsed = parseNavigableUrl(pendingRaw)
      if (!parsed.ok) {
        setAddressBanner(buildInvalidUrlBanner(parsed.reason, zh))
        return
      }
      targetUrl = parsed.url
      setUrlInput(parsed.url)
    }
    setSelectedSource(`profile:${managedFallback.id}`)
    if (
      !managedFallback.targetNodeId
      || managedFallback.targetNodeId === 'self'
      || managedFallback.targetNodeId === localNodeId
    ) {
      const selfNode = nodes.find(node => node.isSelf)
      if (selfNode) setSelectedNodeId(selfNode.nodeId)
    } else if (nodes.some(node => node.nodeId === managedFallback.targetNodeId)) {
      setSelectedNodeId(managedFallback.targetNodeId)
    }
    void connectOrOpenWithoutSession(targetUrl, { overrideProfile: managedFallback, forceRetry: true })
  }, [
    addressBanner?.pendingUrl,
    connectOrOpenWithoutSession,
    localNodeId,
    nodeFilteredProfiles,
    nodes,
    profiles,
    setSelectedNodeId,
    setSelectedSource,
    setUrlInput,
    urlInput,
    zh,
  ])

  const handleRetryAddressOpen = useCallback(() => {
    const target = (addressBanner?.pendingUrl ?? urlInput).trim()
    if (target) {
      void handleNavigate('goto', target)
      return
    }
    void connectOrOpenWithoutSession(undefined, { forceRetry: true })
  }, [addressBanner?.pendingUrl, connectOrOpenWithoutSession, handleNavigate, urlInput])

  const handleDismissAddressBanner = useCallback(() => {
    // Supersede any in-flight open/connect attempt when dismissing back to New Tab
    attemptIdRef.current += 1
    setConnecting(false)
    setAddressBanner(undefined)
  }, [])

  const handleUrlInputChange = useCallback(
    (nextValue: string) => {
      setUrlInput(nextValue)
      setAddressBanner(current => (current?.kind === 'invalid-url' ? undefined : current))
    },
    [setUrlInput],
  )

  const reportAttachError = useCallback(
    (err: unknown, fallbackUrl?: string) => {
      const managedFallback = findManagedFallbackProfile(nodeFilteredProfiles, profiles)
      setAddressBanner(
        classifyBrowserOpenError(err, {
          zh,
          pendingUrl: fallbackUrl,
          managedFallback,
          isAutoDiscover: true,
        }),
      )
    },
    [nodeFilteredProfiles, profiles, zh],
  )

  return {
    connecting,
    setConnecting,
    autoConnectDefault,
    handleToggleAutoConnectDefault,
    addressBanner,
    setAddressBanner,
    handleNavigate,
    handleUseManagedFallback,
    handleRetryAddressOpen,
    handleDismissAddressBanner,
    handleUrlInputChange,
    reportAttachError,
  }
}
