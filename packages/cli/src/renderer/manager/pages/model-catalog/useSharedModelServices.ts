import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ModelServiceInput,
  ModelServicesClient,
  ModelServicesReadResult,
  ModelServicesSaveResult,
  ModelServiceView,
} from '../../../../model-service-contracts.js'
import { managerCopy } from '../../../ui-copy.js'

export type ServiceSnapshot = Extract<ModelServicesReadResult, { status: 'ok' }>

export interface ServiceEditing {
  readonly id?: string
  readonly base: ServiceSnapshot
}

export function inputOf(service: ModelServiceView): ModelServiceInput {
  return {
    id: service.id,
    displayName: service.displayName,
    baseUrl: service.baseUrl,
    protocols: [...service.protocols],
    ...(service.runtimeProtocols === undefined ? {} : { runtimeProtocols: { ...service.runtimeProtocols } }),
    codexModels: [...service.codexModels],
    claudeModels: [...service.claudeModels],
    ...(service.sharedModels === undefined ? {} : { sharedModels: [...service.sharedModels] }),
    ...(service.agyModels === undefined ? {} : { agyModels: [...service.agyModels] }),
    ...(service.dshModels === undefined ? {} : { dshModels: [...service.dshModels] }),
    enabled: service.enabled,
    ...(service.selectorBrand === undefined ? {} : { selectorBrand: service.selectorBrand }),
    ...(service.icon === undefined ? {} : { icon: service.icon }),
  }
}

export function mergedSharedServiceModels(service: ModelServiceView): readonly string[] {
  return [
    ...new Set([
      ...(service.sharedModels ?? []),
      ...service.codexModels,
      ...service.claudeModels,
      ...(service.agyModels ?? []),
      ...(service.dshModels ?? []),
    ]),
  ]
}

export interface ProviderCapabilityBadge {
  readonly id: string
  readonly label: string
  readonly tone?: 'accent' | 'source' | 'runtime' | 'warning' | 'muted'
}

export function providerCapabilityBadges(
  providerId: string,
  sharedService: ModelServiceView | undefined,
  locale: string,
): readonly ProviderCapabilityBadge[] {
  const zh = locale.startsWith('zh')
  const badges: ProviderCapabilityBadge[] = []
  if (providerId.startsWith('fm-')) {
    badges.push({ id: 'fakemodel', label: 'FakeModel', tone: 'source' })
    badges.push({ id: 'cross-app', label: zh ? '跨应用' : 'Cross-app', tone: 'accent' })
    for (const rt of ['Codex', 'Claude', 'AGY', 'DSH']) {
      badges.push({ id: `rt-${rt.toLowerCase()}`, label: rt, tone: 'runtime' })
    }
    return badges
  }
  if (providerId === 'aiden' || providerId === 'traex') {
    badges.push({ id: 'managed-plugin', label: zh ? '插件托管' : 'Managed', tone: 'source' })
    badges.push({ id: 'cross-app', label: zh ? '跨应用' : 'Cross-app', tone: 'accent' })
    for (const rt of ['Codex', 'Claude', 'AGY', 'DSH']) {
      badges.push({ id: `rt-${rt.toLowerCase()}`, label: rt, tone: 'runtime' })
    }
    return badges
  }
  if (sharedService) {
    badges.push({ id: 'cross-app', label: zh ? '跨应用' : 'Cross-app', tone: 'accent' })
    const protocols = new Set(sharedService.protocols)
    if (protocols.has('openai-responses')) badges.push({ id: 'rt-codex', label: 'Codex', tone: 'runtime' })
    if (protocols.has('anthropic-messages')) badges.push({ id: 'rt-claude', label: 'Claude', tone: 'runtime' })
    if (protocols.has('openai-completions') || protocols.has('google-generative-ai')) {
      badges.push({ id: 'rt-agy', label: 'AGY', tone: 'runtime' })
    }
    if (protocols.size > 0) badges.push({ id: 'rt-dsh', label: 'DSH', tone: 'runtime' })
    if (!sharedService.keyConfigured) {
      badges.push({ id: 'key-missing', label: zh ? '未设密钥' : 'No key', tone: 'warning' })
    }
    if (!sharedService.enabled) {
      badges.push({ id: 'disabled', label: zh ? '已停用' : 'Disabled', tone: 'muted' })
    }
  }
  return badges
}

export function useSharedModelServicesController(options: {
  readonly client: ModelServicesClient | undefined
  readonly locale: string
  readonly reconcile?: boolean
  readonly onAvailabilityChange?: ((available: boolean) => void) | undefined
  readonly onMutated?: (() => void) | undefined
}) {
  const { client, locale, reconcile = false, onAvailabilityChange, onMutated } = options
  const t = (key: Parameters<typeof managerCopy>[1]) => managerCopy(locale, key)
  const [state, setState] = useState<ModelServicesReadResult | undefined>()
  const [editing, setEditing] = useState<ServiceEditing | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [readUnavailable, setReadUnavailable] = useState(false)
  const editingRef = useRef(editing)
  const writing = useRef(false)
  const readSequence = useRef(0)
  editingRef.current = editing
  const available = client?.modelServicesAvailable === true

  const reload = useCallback(async () => {
    if (!client || !available) return
    const sequence = ++readSequence.current
    let result: ModelServicesReadResult
    try {
      result = await client.modelServicesRead()
    } catch {
      result = { status: 'rejected', code: 'unavailable' }
    }
    if (sequence !== readSequence.current) return
    setReadUnavailable(result.status !== 'ok')
    setState(previous =>
      result.status === 'ok' || editingRef.current === undefined && !writing.current ? result : previous
    )
  }, [client, available])

  useEffect(() => {
    void reload()
    const timer = reconcile
      ? setInterval(() => {
        if (editingRef.current === undefined && !writing.current) void reload()
      }, 10_000)
      : undefined
    return () => {
      readSequence.current++
      if (timer !== undefined) clearInterval(timer)
    }
  }, [reload, reconcile])

  const ready = available && !readUnavailable && state?.status === 'ok'
  useEffect(() => {
    onAvailabilityChange?.(ready)
  }, [ready, onAvailabilityChange])
  useEffect(() => () => onAvailabilityChange?.(false), [onAvailabilityChange])

  const okState = state?.status === 'ok' ? state : undefined
  const services = okState?.services ?? []
  const canMutate = available && !readUnavailable && client?.modelServicesWritable !== false && okState !== undefined

  const changeEditing = (next: ServiceEditing | undefined) => {
    editingRef.current = next
    setEditing(next)
  }

  const write = async (
    next: readonly ModelServiceInput[],
    revision = okState?.revision ?? '',
  ): Promise<string | undefined> => {
    if (!client || !client.modelServicesAvailable || !canMutate || !revision) {
      return t('catalog.sharedServiceReadUnavailable')
    }
    setNotice(undefined)
    writing.current = true
    let result: ModelServicesSaveResult
    try {
      try {
        result = await client.modelServicesSave({ expectedRevision: revision, services: next })
      } catch {
        result = { status: 'unknown', code: 'result-unknown' }
      }
      await reload()
    } finally {
      writing.current = false
    }
    if (result.status === 'applied') {
      setNotice(t('catalog.sharedServiceSaved'))
      onMutated?.()
      return undefined
    }
    if (result.status === 'unknown') return t('catalog.sharedServiceUnknown')
    return result.code === 'conflict'
      ? t('catalog.sharedServiceConflict')
      : result.code === 'invalid'
      ? t('catalog.sharedServiceInvalid')
      : t('catalog.failed')
  }

  const saveOne = async (input: ModelServiceInput): Promise<string | undefined> => {
    const base = editing?.base ?? okState
    if (!base) return t('catalog.sharedServiceReadUnavailable')
    if (editing?.id === undefined && base.services.some(service => service.id === input.id)) {
      return t('catalog.sharedServiceInvalid')
    }
    const others = base.services.filter(service => service.id !== (editing?.id ?? input.id)).map(inputOf)
    const position = base.services.findIndex(service => service.id === editing?.id)
    const next = [...others]
    next.splice(position < 0 ? next.length : position, 0, input)
    return await write(next, base.revision)
  }

  const removeOne = async (id: string): Promise<void> => {
    if (!okState) return
    const error = await write(okState.services.filter(item => item.id !== id).map(inputOf), okState.revision)
    if (error !== undefined) setNotice(error)
  }

  const editingService = editing?.id === undefined
    ? undefined
    : editing.base.services.find(service => service.id === editing.id)

  return {
    available,
    ready,
    state,
    okState,
    services,
    canMutate,
    readUnavailable,
    notice,
    setNotice,
    editing,
    editingService,
    changeEditing,
    reload,
    write,
    saveOne,
    removeOne,
  }
}
