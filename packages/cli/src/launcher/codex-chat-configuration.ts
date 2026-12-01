import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { access, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { parseCodexCreationSettings } from '../codex-creation-settings.js'
import { callerThreadId, callerTurnId } from './agent-bridge-context.js'
import type { ChatExecutionPreferences } from './chat-execution-preferences.js'
import type { CodexChatSettingsGuard } from './codex-chat-settings.js'
import { codexCreationSelection } from './codex-creation-selection.js'
import type { NativeModelProviderCatalogEntry } from './native-model-provider-catalog.js'
import type { NativeBridgeMethod } from './native-submission-control-server.js'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const identity = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value)
interface ProjectSelection {
  projectId: string
  cwd: string
  roots: string[]
}
interface Configuration {
  revision: number
  fast?: boolean
  reviewer?: 'user' | 'auto_review'
  project?: ProjectSelection
  application: 'saved' | 'submitted' | 'applied' | 'unknown'
  projectAssociation?: 'pending'
}
function visibleConfiguration(value: Configuration, operation: string) {
  if (operation.startsWith('reviewer')) return value
  const { reviewer: _reviewer, ...otherSettings } = value
  return otherSettings
}
interface NativeToolInput {
  tool: string
  sourceThreadId: string
  sourceTurnId?: string | undefined
  arguments: Record<string, unknown>
}
export interface CodexConfigurationAuthority {
  preferences: ChatExecutionPreferences
  file: string
  catalog?(): Promise<readonly NativeModelProviderCatalogEntry[]>
  request(method: NativeBridgeMethod, params: Record<string, unknown>): Promise<unknown>
  tool?(input: NativeToolInput): Promise<unknown>
  guard?: CodexChatSettingsGuard | undefined
  headlessProjects?: import('./headless-project-catalog.js').HeadlessProjectCatalog | undefined
  sandboxAuxiliaryRoot?: string | undefined
}

/** Supplemental settings share the production app-server; paths and secrets never become plugin contracts. */
export class CodexChatConfiguration {
  private records: Record<string, Configuration> = {}
  private persistedRecords: Record<string, Configuration> = {}
  private readonly observations = new Map<string, { revision: number; value: Record<string, unknown> }>()
  private observationGeneration = 0
  private readonly active = new Set<string>()
  private readonly confirmingProjects = new Set<string>()
  private readonly nativeWriters = new Map<string, number>()
  private readonly uncertainNativeWrites = new Set<string>()
  private readonly hydrating = new Set<string>()
  private tail: Promise<void> = Promise.resolve()
  private closed = false
  private readonly pending = new Set<Promise<unknown>>()
  private readonly revalidation = new AsyncLocalStorage<{
    threadId: string
    active: boolean
    reads: Set<Promise<void>>
  }>()
  private constructor(private readonly authority: CodexConfigurationAuthority) {}
  private async revalidate(threadId: string, beforeEffect: () => Promise<boolean>) {
    const scope = { threadId, active: true, reads: new Set<Promise<void>>() }
    try {
      return await this.revalidation.run(scope, beforeEffect)
    } finally {
      scope.active = false
      await Promise.all(scope.reads)
    }
  }
  private hasUncertainNativeWrite(threadId: string) {
    return this.uncertainNativeWrites.has(threadId)
      || this.authority.preferences.hasUncertainNativeEffect('local', threadId)
  }
  catalog() {
    return this.authority.catalog?.() ?? Promise.resolve([])
  }
  private async projectCaller(caller?: string) {
    if (caller) return caller
    const page = object(
      await this.authority.request('thread/list', { limit: 1, modelProviders: [], sortKey: 'updated_at' }),
    )
    const id = Array.isArray(page.data) ? object(page.data[0]).id : undefined
    if (!identity(id)) throw new Error('PROJECT_CONTEXT_UNAVAILABLE')
    return id
  }
  async projects(caller?: string) {
    if (this.authority.headlessProjects) {
      return (await this.authority.headlessProjects.projects()).map(({ projectId, name }) => ({ projectId, name }))
    }
    if (!this.authority.tool) throw new Error('PROJECT_AUTHORITY_UNAVAILABLE')
    const result = toolResult(
      await this.authority.tool({
        tool: 'list_projects',
        sourceThreadId: await this.projectCaller(caller),
        arguments: {},
      }),
    )
    if (!Array.isArray(result.projects)) throw new Error('PROJECT_CATALOG_UNAVAILABLE')
    return result.projects.map(object)
      .filter(row => row.projectKind === 'local' && row.hostId === 'local' && identity(row.projectId))
      .map(row => ({
        projectId: String(row.projectId),
        name: String(row.label ?? row.name ?? row.title ?? row.projectId),
      }))
  }
  async validateProject(projectId: string, caller?: string) {
    await this.project(projectId, undefined, this.authority.headlessProjects ? '' : await this.projectCaller(caller))
  }
  async prepareProject(projectId: string, readOnly = false, caller?: string, turn?: string) {
    const project = await this.project(
      projectId,
      undefined,
      this.authority.headlessProjects ? '' : await this.projectCaller(caller),
      turn,
    )
    return projectResume(
      project,
      projectSandbox(
        project,
        { type: readOnly ? 'readOnly' : 'workspaceWrite', networkAccess: false },
        this.authority.sandboxAuxiliaryRoot,
      ),
    )
  }
  /** Read a completed source's project without resuming or otherwise changing its native session. */
  async observedProjectForHandoff(threadId: string) {
    if (this.closed || this.confirmingProjects.has(threadId) || this.hasUncertainNativeWrite(threadId)) return undefined
    const saved = this.records[threadId] && structuredClone(this.records[threadId])
    if (saved && saved.application !== 'applied') return undefined
    const result = object(await this.authority.request('thread/read', { threadId, includeTurns: false }))
    const thread = object(result.thread)
    if (thread.id !== threadId || !['idle', 'notLoaded'].includes(String(object(thread.status).type))) return undefined
    if (!identity(thread.cwd)) return undefined
    const projectId = saved?.project?.projectId ?? thread.projectId
    if (!identity(projectId)) return undefined
    if (
      saved?.project && (
        saved.project.cwd !== thread.cwd || !await this.membership(threadId, projectId)
      )
    ) return undefined
    if (this.hasUncertainNativeWrite(threadId) || !isDeepStrictEqual(this.records[threadId], saved)) return undefined
    return { projectId, cwd: thread.cwd }
  }
  async bindAgentCreatedProject(
    threadId: string,
    projectId: string,
    source: string,
    turn: string,
    beforeEffect: () => Promise<boolean>,
  ) {
    if (
      this.confirmingProjects.has(threadId) || this.active.has(threadId) || this.nativeWriters.has(threadId)
      || this.hasUncertainNativeWrite(threadId)
    ) return false
    this.confirmingProjects.add(threadId)
    this.active.add(threadId)
    try {
      return await this.bindAgentCreatedProjectFenced(threadId, projectId, source, turn, beforeEffect)
    } finally {
      this.confirmingProjects.delete(threadId)
      this.active.delete(threadId)
    }
  }
  private async bindAgentCreatedProjectFenced(
    threadId: string,
    projectId: string,
    source: string,
    turn: string,
    beforeEffect: () => Promise<boolean>,
  ) {
    if (!this.records[threadId]) {
      const acceptObservation = this.captureObservation(threadId)
      const project = await this.project(projectId, undefined, this.authority.headlessProjects ? '' : source, turn)
      const observed = this.authority.preferences.read('local', threadId)
      const native = object(await this.authority.request('thread/read', { threadId, includeTurns: false }))
      const thread = object(native.thread)
      if (
        !observed?.effective || observed.application !== 'applied' || thread.id !== threadId
        || object(thread.status).type !== 'idle' || thread.cwd !== project.cwd
        || !projectMatches(project, observed.effective, this.authority.sandboxAuxiliaryRoot)
        || !await beforeEffect()
      ) return false
      const pending: Configuration = { revision: 1, project, application: 'submitted', projectAssociation: 'pending' }
      const applied: Configuration = { revision: 1, project, application: 'applied' }
      const metadata = { 'openai/threadId': source, 'openai/turnId': turn }
      try {
        // Reserve before changing any native or desktop project membership.
        await this.save(
          threadId,
          pending,
          async () =>
            !this.records[threadId] && isDeepStrictEqual(this.authority.preferences.read('local', threadId), observed)
            && await beforeEffect(),
        )
        if (!this.authority.headlessProjects) {
          if (!this.authority.tool || !await beforeEffect()) return false
          toolResult(
            await this.authority.tool({
              tool: 'move_thread_to_project',
              sourceThreadId: source,
              sourceTurnId: turn,
              arguments: { threadId, hostId: 'local', projectId },
            }),
          )
          if (!await beforeEffect()) return false
        }
        if (!await acceptObservation(observed.effective)) return false
        const observation = this.observations.get(threadId)
        const same = () =>
          isDeepStrictEqual(this.records[threadId], pending)
          && this.observations.get(threadId) === observation
          && isDeepStrictEqual(this.authority.preferences.read('local', threadId), observed)
        const current = async () =>
          same() && await beforeEffect() && await this.membership(threadId, projectId, metadata)
          && await beforeEffect() && same()
        if (!await current()) return false
        await this.save(threadId, applied, current)
        return true
      } catch {
        return false
      }
    }
    return false
  }
  async verifyAgentCreatedProject(
    threadId: string,
    projectId: string,
    cwd: string,
    source: string,
    turn: string,
    selection: { providerId: string; model: string },
    beforeResume: () => Promise<boolean>,
  ) {
    const saved = this.records[threadId]
    if (
      this.confirmingProjects.has(threadId) || this.hasUncertainNativeWrite(threadId)
      || saved?.projectAssociation === 'pending'
      || !saved?.project || !['applied', 'unknown'].includes(saved.application) || saved.project.projectId !== projectId
      || saved.project.cwd !== cwd
    ) return false
    const project = await this.project(projectId, cwd, this.authority.headlessProjects ? '' : source, turn)
    const native = await this.nativeThread(threadId, beforeResume)
    const read = object(await this.authority.request('thread/read', { threadId, includeTurns: false }))
    const thread = object(read.thread), observed = this.observations.get(threadId)?.value ?? {}
    return isDeepStrictEqual(project.roots, saved.project.roots) && native.cwd === cwd
      && thread.id === threadId && (thread.modelProvider ?? observed.modelProvider) === selection.providerId
      && (thread.model ?? observed.model) === selection.model
      && projectMatches(project, native, this.authority.sandboxAuxiliaryRoot)
      && await this.membership(threadId, projectId, { 'openai/threadId': source, 'openai/turnId': turn })
      && !this.hasUncertainNativeWrite(threadId) && isDeepStrictEqual(this.records[threadId], saved)
  }
  async bindCreatedProject(
    threadId: string,
    projectId: string,
    beforeEffect: () => Promise<boolean> = async () => true,
  ) {
    if (this.hasUncertainNativeWrite(threadId)) return false
    // A newly created headless thread may not have a rollout until its first
    // turn. If thread/start already confirmed the exact project and sandbox,
    // adopt that observation instead of changing the still-empty thread.
    if (
      this.authority.headlessProjects && !this.records[threadId]
      && this.authority.preferences.read('local', threadId)?.effective?.activePermissionProfile === null
    ) {
      return await this.bindAgentCreatedProject(threadId, projectId, threadId, '', beforeEffect).catch(() => false)
    }
    const current = object(await this.call('project', { sessionId: threadId }))
    if (current.status !== 'ok') return false
    const result = object(
      await this.applyChannel('project-set', {
        sessionId: threadId,
        projectId,
        expectedRevision: current.revision,
      }, beforeEffect),
    )
    return result.status === 'applied'
  }
  hasHeadlessProject(threadId: string) {
    return !!this.authority.headlessProjects && !!this.records[threadId]?.project
  }
  /** Verify the persisted headless project still matches its native sandbox. */
  async verifiedProjectSandbox(threadId: string, effective: Record<string, unknown>) {
    const saved = this.records[threadId] && structuredClone(this.records[threadId])
    if (
      this.confirmingProjects.has(threadId) || this.hasUncertainNativeWrite(threadId)
      || saved?.projectAssociation === 'pending'
      || !saved?.project || !this.authority.headlessProjects
      || !projectMatches(saved.project, effective, this.authority.sandboxAuxiliaryRoot)
    ) return false
    return await this.membership(threadId, saved.project.projectId)
      && !this.hasUncertainNativeWrite(threadId) && isDeepStrictEqual(this.records[threadId], saved)
      && isDeepStrictEqual(this.authority.preferences.read('local', threadId)?.effective, effective)
  }
  /** Preserve a verified project on a confirmed, still-unbound continuation. */
  async inheritVerifiedProject(
    source: string,
    destination: string,
    effective: { cwd: unknown; sandbox: unknown },
    available: () => boolean,
  ) {
    if (this.hasUncertainNativeWrite(source) || this.hasUncertainNativeWrite(destination)) return false
    const saved = this.records[source] && structuredClone(this.records[source])
    if (!saved?.project || !this.authority.headlessProjects) return true
    const actual = this.authority.preferences.read('local', source)?.effective
    const target = this.authority.preferences.read('local', destination)
    if (
      !actual || actual.cwd !== effective.cwd || !isDeepStrictEqual(actual.sandbox, effective.sandbox)
      || !target?.effective || target.effective.cwd !== effective.cwd
      || !isDeepStrictEqual(target.effective.sandbox, effective.sandbox)
      || actual.activePermissionProfile !== null || target.effective.activePermissionProfile !== null
      || !await this.verifiedProjectSandbox(source, actual)
    ) return false
    if (
      saved.fast !== undefined && ![null, 'default', 'priority'].includes(target.effective.serviceTier as string | null)
    ) {
      return false
    }
    if (saved.reviewer !== undefined && target.effective.approvalsReviewer !== saved.reviewer) return false
    try {
      await this.save(
        destination,
        {
          revision: 0,
          project: saved.project,
          application: 'applied',
          ...(saved.fast === undefined ? {} : { fast: target.effective.serviceTier === 'priority' }),
          ...(saved.reviewer === undefined ? {} : { reviewer: saved.reviewer }),
        },
        () =>
          available() && !this.records[destination] && isDeepStrictEqual(this.records[source], saved)
          && !this.hasUncertainNativeWrite(source) && !this.hasUncertainNativeWrite(destination)
          && isDeepStrictEqual(this.authority.preferences.read('local', source)?.effective, actual)
          && isDeepStrictEqual(this.authority.preferences.read('local', destination), target),
      )
      return available() && !this.hasUncertainNativeWrite(source) && !this.hasUncertainNativeWrite(destination)
        && isDeepStrictEqual(this.records[source], saved)
        && isDeepStrictEqual(this.authority.preferences.read('local', source)?.effective, actual)
        && isDeepStrictEqual(this.authority.preferences.read('local', destination), target)
    } catch {
      return false
    }
  }
  /** Host-only authorization seam for the exact approval pump and first-turn project binding. */
  async applyChannel(
    operation: 'fast-set' | 'project-set',
    input: Record<string, unknown>,
    beforeEffect: () => Promise<boolean>,
  ) {
    if (this.closed) return { status: 'unavailable', code: 'CHAT_CONFIGURATION_CLOSED' }
    const pending = this.run(operation, input, { 'openai/threadId': input.sessionId }, beforeEffect)
    this.pending.add(pending)
    try {
      return await pending
    } finally {
      this.pending.delete(pending)
    }
  }
  async close() {
    this.closed = true
    await Promise.allSettled([...this.pending])
    await this.tail
  }
  static async open(authority: CodexConfigurationAuthority) {
    const service = new CodexChatConfiguration(authority)
    try {
      const document = JSON.parse(await readFile(authority.file, 'utf8'))
      if (!['cordisx.codex-chat-configuration/v1', 'cordisx.codex-chat-configuration/v2'].includes(document.schema)) {
        throw new Error('INVALID_CHAT_CONFIGURATION')
      }
      for (const [id, record] of Object.entries(object(document.records))) {
        const row = object(record), project = object(row.project)
        if (
          !identity(id) || !Number.isSafeInteger(row.revision) || Number(row.revision) < 0
          || row.fast !== undefined && typeof row.fast !== 'boolean'
          || row.reviewer !== undefined && !['user', 'auto_review'].includes(String(row.reviewer))
          || row.projectAssociation !== undefined
            && (row.projectAssociation !== 'pending' || document.schema !== 'cordisx.codex-chat-configuration/v2'
              || row.project === undefined)
          || row.project !== undefined && (!identity(project.projectId) || !path.isAbsolute(String(project.cwd))
              || !Array.isArray(project.roots) || !project.roots.length
              || project.roots.some(root => typeof root !== 'string' || !path.isAbsolute(root)))
        ) {
          throw new Error('INVALID_CHAT_CONFIGURATION')
        }
        service.persistedRecords[id] = structuredClone(row) as unknown as Configuration
        service.records[id] = { ...row, application: 'unknown' } as unknown as Configuration
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    authority.preferences.bindConfiguration(
      (method, params) => service.prepare(method, params),
      (threadId, value) => service.observe(threadId, value),
      (method, params) => service.finalize(method, params),
      (method, params) => service.reserveNativeWrite(method, params),
    )
    return service
  }
  private reserveNativeWrite(method: string, params: Record<string, unknown>) {
    if (!['turn/start', 'thread/resume'].includes(method) || !identity(params.threadId)) return undefined
    const id = params.threadId
    // The owning configuration call may hydrate an idle thread. Count all
    // resumes during hydration, including concurrent callers, so project
    // association remains fenced until every native request finishes.
    const hydrating = method === 'thread/resume' && this.hydrating.has(id)
    if (
      this.active.has(id) && !hydrating || this.confirmingProjects.has(id)
      || this.records[id]?.projectAssociation === 'pending'
    ) {
      throw new Error('PROJECT_ASSOCIATION_UNCONFIRMED')
    }
    this.nativeWriters.set(id, (this.nativeWriters.get(id) ?? 0) + 1)
    let released = false
    return (outcome: 'accepted' | 'rejected' | 'abandoned') => {
      if (released) return
      released = true
      const count = this.nativeWriters.get(id) ?? 0
      if (count <= 1) this.nativeWriters.delete(id)
      else this.nativeWriters.set(id, count - 1)
      if (outcome === 'rejected') this.uncertainNativeWrites.add(id)
    }
  }
  private async save(id: string, value: Configuration, guard?: () => boolean | Promise<boolean>) {
    const task = this.tail.then(async () => {
      if (guard && !await guard()) throw new Error('CHAT_CONFIGURATION_CHANGED')
      const next = { ...this.records, [id]: value }
      // Reloaded records are untrusted in memory, but writing another session
      // must not rewrite their persisted reconciliation state.
      const persisted = { ...this.persistedRecords, [id]: structuredClone(value) }
      const temporary = `${this.authority.file}.${randomUUID()}.tmp`
      const schema = Object.values(persisted).some(record => record.projectAssociation === 'pending')
        ? 'cordisx.codex-chat-configuration/v2'
        : 'cordisx.codex-chat-configuration/v1'
      await mkdir(path.dirname(temporary), { recursive: true, mode: 0o700 })
      let committed = false
      try {
        await writeFile(
          temporary,
          JSON.stringify({ schema, records: persisted }) + '\n',
          { mode: 0o600, flag: 'wx' },
        )
        if (guard && !await guard()) throw new Error('CHAT_CONFIGURATION_CHANGED')
        await rename(temporary, this.authority.file)
        this.records = next
        this.persistedRecords = persisted
        committed = true
      } finally {
        // Once rename succeeded the association is committed; a temporary-file
        // cleanup failure must not turn that success into a false rollback.
        await rm(temporary, { force: true }).catch(error => {
          if (!committed) throw error
        })
      }
    })
    this.tail = task.catch(() => undefined)
    await task
  }
  async observe(threadId: string, value: unknown) {
    this.observationGeneration++
    this.observations.set(threadId, {
      revision: (this.observations.get(threadId)?.revision ?? 0) + 1,
      value: object(value),
    })
    if (this.observations.size > 512) this.observations.delete(this.observations.keys().next().value!)
  }
  /** Accept a native readback only if no newer observation can have replaced it. */
  captureObservation(threadId: string) {
    const previous = this.observations.get(threadId), generation = this.observationGeneration
    return async (value: unknown) => {
      if (
        this.observations.get(threadId) !== previous
        || !previous && this.observationGeneration !== generation
      ) return false
      await this.observe(threadId, value)
      return true
    }
  }
  private async observed(id: string, after: number) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = this.observations.get(id)
      if (current && current.revision > after) return current.value
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return undefined
  }
  private async nativeThread(id: string, beforeResume?: () => Promise<boolean>): Promise<Record<string, unknown>> {
    const result = object(await this.authority.request('thread/read', { threadId: id, includeTurns: false }))
    const thread = object(result.thread)
    if (thread.id !== id) throw new Error('SESSION_NOT_FOUND')
    let settings = this.observations.get(id)?.value ?? {}
    if (
      !this.hydrating.has(id) && !this.hasUncertainNativeWrite(id) && object(thread.status).type === 'idle'
      && (!this.observations.has(id) && this.records[id] !== undefined
          && (thread.model === undefined || thread.sandbox === undefined)
        || settings.model === undefined && thread.model === undefined
          && this.authority.preferences.read('local', id)?.effective?.model === undefined
        || settings.sandboxPolicy === undefined && settings.sandbox === undefined && thread.sandbox === undefined
          && this.authority.preferences.read('local', id)?.effective?.sandbox === undefined)
    ) {
      // Older chats may predate this store. Resume the same loaded idle thread without changing selections.
      const before = this.observations.get(id)?.revision ?? 0
      this.hydrating.add(id)
      try {
        if (beforeResume && !await beforeResume()) throw new Error('SESSION_AUTHORITY_CHANGED')
        const resumed = object(await this.authority.request('thread/resume', { threadId: id, excludeTurns: true }))
        if (object(resumed.thread).id !== id) throw new Error('CHAT_SETTINGS_UNAVAILABLE')
        if (beforeResume && !await beforeResume()) throw new Error('SESSION_AUTHORITY_CHANGED')
        const fresh = this.observations.get(id)
        settings = { ...resumed, ...(fresh && fresh.revision > before ? fresh.value : {}) }
        await this.observe(id, settings)
      } finally {
        this.hydrating.delete(id)
      }
    }
    return {
      ...this.authority.preferences.read('local', id)?.effective,
      ...thread,
      ...settings,
      id: thread.id,
      status: thread.status,
    }
  }
  async prepare(method: string, params: Record<string, unknown>) {
    if (this.closed) throw new Error('CHAT_CONFIGURATION_CLOSED')
    if (method === 'thread/start') {
      const defaults = (await this.authority.preferences.creationDefaults()).settings
      if (!Object.keys(defaults).length) return params
      const explicit = {
        ...(typeof params.modelProvider === 'string' ? { providerId: params.modelProvider } : {}),
        ...(typeof params.model === 'string' ? { model: params.model } : {}),
        ...(params.serviceTier === undefined ? {} : { fast: params.serviceTier === 'priority' }),
      }
      const selected = codexCreationSelection(defaults, explicit, await this.catalog())
      return {
        ...params,
        ...(selected.providerId ? { modelProvider: selected.providerId } : {}),
        ...(selected.model ? { model: selected.model } : {}),
        ...(selected.fast === undefined ? {} : { serviceTier: selected.fast ? 'priority' : null }),
      }
    }
    if (!['thread/resume', 'turn/start'].includes(method) || !identity(params.threadId)) return params
    if (
      this.confirmingProjects.has(params.threadId) || this.records[params.threadId]?.projectAssociation === 'pending'
    ) {
      throw new Error('PROJECT_ASSOCIATION_UNCONFIRMED')
    }
    if (this.hydrating.has(params.threadId)) return params
    const record = this.records[params.threadId]
    if (!record) return params
    let selected = { ...params }
    if (record.project) {
      const project = await this.project(record.project.projectId, record.project.cwd, params.threadId)
      if (JSON.stringify(project.roots) !== JSON.stringify(record.project.roots)) {
        throw new Error('PROJECT_ROOTS_CHANGED')
      }
      selected.cwd = project.cwd
      selected.permissions = null
    }
    if (record.fast !== undefined) {
      if (record.fast && !this.hydrating.has(params.threadId)) {
        const native = await this.nativeThread(params.threadId)
        await this.fastSupported({
          ...native,
          ...(typeof params.model === 'string' ? { model: params.model } : {}),
          ...(typeof params.modelProvider === 'string' ? { modelProvider: params.modelProvider } : {}),
        })
      }
      selected.serviceTier = record.fast ? 'priority' : null
    }
    return selected
  }
  private async finalize(method: string, params: Record<string, unknown>) {
    if (!['thread/resume', 'turn/start'].includes(method) || !identity(params.threadId)) return params
    if (
      this.confirmingProjects.has(params.threadId) || this.records[params.threadId]?.projectAssociation === 'pending'
    ) {
      throw new Error('PROJECT_ASSOCIATION_UNCONFIRMED')
    }
    if (this.hydrating.has(params.threadId)) return params
    const project = this.records[params.threadId]?.project
    if (!project) return params
    const native = await this.nativeThread(params.threadId)
    const currentSandbox = params.sandboxPolicy ?? native.sandboxPolicy ?? native.sandbox
    const currentPolicy = object(currentSandbox)
    const knownWorkspacePolicy = currentPolicy.type !== 'workspaceWrite'
      || Object.keys(currentPolicy).every(key =>
          ['type', 'writableRoots', 'networkAccess', 'excludeTmpdirEnvVar', 'excludeSlashTmp'].includes(key)
        ) && typeof currentPolicy.networkAccess === 'boolean'
    const sandbox = this.authority.headlessProjects && knownWorkspacePolicy && projectMatches(
        project,
        { ...native, sandboxPolicy: currentSandbox, sandbox: currentSandbox },
        this.authority.sandboxAuxiliaryRoot,
      )
      ? object(currentSandbox)
      : projectSandbox(project, currentSandbox, this.authority.sandboxAuxiliaryRoot)
    const selected: Record<string, unknown> = method === 'thread/resume'
      ? {
        ...params,
        ...projectResume(project, sandbox),
        config: { ...object(params.config), ...projectResume(project, sandbox).config },
      }
      : { ...params, cwd: project.cwd, permissions: null, sandboxPolicy: sandbox }
    const mode = object(selected.collaborationMode)
    if (mode.mode && object(mode.settings).model && typeof selected.model === 'string') {
      selected.collaborationMode = { ...mode, settings: { ...object(mode.settings), model: selected.model } }
    }
    return selected
  }
  private async fastSupported(native: Record<string, unknown>) {
    const catalog = await this.catalog()
    const provider = String(native.modelProvider ?? 'openai'), model = String(native.model ?? '')
    const supported = catalog.find(row => row.providerId === provider)?.models.some(row =>
      row.id === model && row.supportsFastMode === true
    )
    if (!supported) throw new Error('FAST_NOT_SUPPORTED')
  }
  private async project(
    projectId: string,
    cwd: string | undefined,
    caller: string,
    turn?: string,
  ): Promise<ProjectSelection> {
    if (this.authority.headlessProjects) return this.authority.headlessProjects.project(projectId, cwd)
    if (!this.authority.tool) throw new Error('PROJECT_AUTHORITY_UNAVAILABLE')
    const result = toolResult(
      await this.authority.tool({
        tool: 'list_projects',
        sourceThreadId: caller,
        ...(turn ? { sourceTurnId: turn } : {}),
        arguments: {},
      }),
    )
    const entry = Array.isArray(result.projects)
      ? result.projects.map(object).find(row => row.projectId === projectId)
      : undefined
    if (!entry || entry.projectKind !== 'local' || entry.hostId !== 'local') throw new Error('PROJECT_UNAVAILABLE')
    const paths = Array.isArray(entry.rootPaths) ? entry.rootPaths : [entry.path]
    if (!paths.length || paths.some(root => typeof root !== 'string' || !path.isAbsolute(root))) {
      throw new Error('PROJECT_ROOTS_UNAVAILABLE')
    }
    const roots = await Promise.all((paths as string[]).map(async root => {
      const resolved = await realpath(root)
      if (!(await stat(resolved)).isDirectory()) throw new Error('PROJECT_ROOTS_UNAVAILABLE')
      await access(resolved, constants.R_OK | constants.X_OK)
      return resolved
    }))
    const directory = await realpath(cwd ?? roots[0]!)
    if (
      !roots.some(root => directory === root || directory.startsWith(root.endsWith('/') ? root : root + '/'))
      || !(await stat(directory)).isDirectory()
    ) throw new Error('CWD_OUTSIDE_PROJECT')
    return { projectId, cwd: directory, roots }
  }
  async call(operation: string, input: unknown, metadata?: unknown): Promise<unknown> {
    if (this.closed) return { status: 'unavailable', code: 'CHAT_CONFIGURATION_CLOSED' }
    const pending = this.run(operation, input, metadata)
    this.pending.add(pending)
    try {
      return await pending
    } finally {
      this.pending.delete(pending)
    }
  }
  private async run(
    operation: string,
    input: unknown,
    metadata?: unknown,
    beforeEffect?: () => Promise<boolean>,
  ): Promise<unknown> {
    let id: string | undefined, claimed = false, releaseRevalidationRead: (() => void) | undefined
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_REQUEST')
      const args = object(input), defaults = operation.startsWith('model-defaults')
      if (
        ![
          'model-defaults',
          'model-defaults-set',
          'fast',
          'fast-set',
          'project',
          'project-set',
          'reviewer',
          'reviewer-set',
        ].includes(operation)
      ) {
        throw new Error('INVALID_REQUEST')
      }
      // This operation is deliberately local-management-only; an agent or Channel
      // caller cannot change who reviews its own requests.
      if (
        operation.startsWith('reviewer') && (callerThreadId(metadata)
          || object(metadata)['cordisx/channelContext'] !== undefined)
      ) throw new Error('LOCAL_USER_REQUIRED')
      const allowed = defaults
        ? operation.endsWith('-set') ? ['settings', 'expectedRevision'] : []
        : operation === 'project-set'
        ? ['sessionId', 'projectId', 'cwd', 'expectedRevision']
        : operation === 'fast-set'
        ? ['sessionId', 'fast', 'expectedRevision']
        : operation === 'reviewer-set'
        ? ['sessionId', 'reviewer', 'expectedRevision']
        : ['sessionId']
      if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('INVALID_REQUEST')
      id = defaults
        ? undefined
        : args.sessionId === undefined
        ? callerThreadId(metadata)
        : typeof args.sessionId === 'string'
        ? args.sessionId
        : undefined
      if (!defaults && !identity(id)) throw new Error('SESSION_REQUIRED')
      const guard = beforeEffect
        ? undefined
        : await this.authority.guard?.(operation, { ...args, ...(id ? { sessionId: id } : {}) }, metadata)
      if (guard !== undefined) return guard
      if (id && this.confirmingProjects.has(id)) throw new Error('PROJECT_ASSOCIATION_UNCONFIRMED')
      if (id && operation.endsWith('-set') && this.hasUncertainNativeWrite(id)) {
        throw new Error('NATIVE_EFFECT_UNCERTAIN')
      }
      if (id && this.records[id]?.projectAssociation === 'pending') {
        if (operation === 'project') {
          return { status: 'ok', sessionId: id, ...visibleConfiguration(this.records[id]!, operation), effective: {} }
        }
        throw new Error('PROJECT_ASSOCIATION_UNCONFIRMED')
      }
      if (
        operation.endsWith('-set')
        && (!Number.isSafeInteger(args.expectedRevision) || Number(args.expectedRevision) < 0)
      ) throw new Error('INVALID_REVISION')
      if (operation === 'reviewer-set' && !['user', 'auto_review'].includes(String(args.reviewer))) {
        throw new Error('INVALID_REVIEWER')
      }
      if (defaults) {
        if (operation === 'model-defaults') {
          return { status: 'ok', ...await this.authority.preferences.creationDefaults() }
        }
        const settings = parseCodexCreationSettings(args.settings)
        if (this.authority.catalog) codexCreationSelection(settings, {}, await this.catalog())
        return {
          status: 'ok',
          ...await this.authority.preferences.setCreationDefaults(settings, Number(args.expectedRevision)),
          validation: this.authority.catalog ? 'catalog' : 'deferred-until-creation',
        }
      }
      const scope = this.revalidation.getStore()
      const reentrantRead = !operation.endsWith('-set') && scope?.active && scope.threadId === id
      if (this.nativeWriters.has(id!) || !reentrantRead && this.active.has(id!)) throw new Error('CHAT_SETTINGS_BUSY')
      if (reentrantRead) {
        let release!: () => void
        const finished = new Promise<void>(resolve => release = resolve)
        scope.reads.add(finished)
        releaseRevalidationRead = () => {
          scope.reads.delete(finished)
          release()
        }
      } else {
        this.active.add(id!)
        claimed = true
      }
      let native = await this.nativeThread(id!)
      const current = structuredClone(this.records[id!] ?? { revision: 0, application: 'unknown' as const })
      if (!operation.endsWith('-set')) {
        return {
          status: 'ok',
          sessionId: id,
          ...visibleConfiguration(current, operation),
          effective: {
            ...(native.serviceTier === undefined ? {} : { fast: native.serviceTier === 'priority' }),
            ...(operation !== 'reviewer' || native.approvalsReviewer === undefined
              ? {}
              : { reviewer: native.approvalsReviewer }),
            ...(operation === 'reviewer' ? { threadStatus: object(native.status).type } : {}),
            cwd: native.cwd,
            ...(current.project && await this.membership(id!, current.project.projectId, metadata)
              ? { projectId: current.project.projectId }
              : native.projectId === undefined
              ? {}
              : { projectId: native.projectId }),
            sandbox: native.sandboxPolicy ?? native.sandbox,
          },
        }
      }
      if (current.revision !== args.expectedRevision) throw new Error('REVISION_CONFLICT')
      // An unloaded thread cannot have an active turn in this backend. Resume it
      // through the existing configuration pipeline before changing its reviewer.
      if (operation === 'reviewer-set' && object(native.status).type === 'notLoaded') {
        this.hydrating.add(id!)
        try {
          const resumed = object(await this.authority.request('thread/resume', { threadId: id, excludeTurns: true }))
          if (object(resumed.thread).id !== id) throw new Error('SESSION_NOT_FOUND')
          native = await this.nativeThread(id!)
        } finally {
          this.hydrating.delete(id!)
        }
      }
      if (object(native.status).type !== 'idle') throw new Error('THREAD_NOT_IDLE')
      let next: Configuration = { ...current, revision: current.revision + 1, application: 'saved' }
      const params: Record<string, unknown> = { threadId: id }
      if (operation === 'reviewer-set') {
        next.reviewer = args.reviewer as 'user' | 'auto_review'
        params.approvalsReviewer = args.reviewer
      } else if (operation === 'fast-set') {
        if (typeof args.fast !== 'boolean') throw new Error('INVALID_FAST')
        if (args.fast) await this.fastSupported(native)
        next.fast = args.fast
        params.serviceTier = args.fast ? 'priority' : null
      } else {
        if (
          !identity(args.projectId)
          || args.cwd !== undefined && (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd))
        ) throw new Error('INVALID_PROJECT')
        const project = await this.project(
          args.projectId,
          args.cwd as string | undefined,
          callerThreadId(metadata) ?? id!,
          callerTurnId(metadata),
        )
        params.cwd = project.cwd
        params.sandboxPolicy = projectSandbox(
          project,
          native.sandboxPolicy ?? native.sandbox,
          this.authority.sandboxAuxiliaryRoot,
        )
        params.permissions = null
        next.project = project
      }
      // Persist before native effects; uncertainty must not silently revert to the old directory or tier.
      const latest = await this.nativeThread(id!)
      if (object(latest.status).type !== 'idle') throw new Error('THREAD_NOT_IDLE')
      if (operation === 'fast-set' && args.fast === true) await this.fastSupported(latest)
      if (beforeEffect && !await this.revalidate(id!, beforeEffect)) throw new Error('CHANNEL_CHANGE_REVOKED')
      await this.save(
        id!,
        next,
        async () =>
          this.active.has(id!) && !this.confirmingProjects.has(id!) && !this.nativeWriters.has(id!)
          && !this.hasUncertainNativeWrite(id!)
          && isDeepStrictEqual(this.records[id!] ?? { revision: 0, application: 'unknown' }, current)
          && (!beforeEffect || await this.revalidate(id!, beforeEffect)),
      )
      const before = this.observations.get(id!)?.revision ?? 0
      try {
        if (beforeEffect && !await this.revalidate(id!, beforeEffect)) throw new Error('CHANNEL_CHANGE_REVOKED')
        if (this.hasUncertainNativeWrite(id!)) throw new Error('NATIVE_EFFECT_UNCERTAIN')
        if (operation === 'project-set' && !this.authority.headlessProjects) {
          toolResult(
            await this.authority.tool!({
              tool: 'move_thread_to_project',
              sourceThreadId: callerThreadId(metadata) ?? id!,
              ...(callerTurnId(metadata) ? { sourceTurnId: callerTurnId(metadata) } : {}),
              arguments: { threadId: id, hostId: 'local', projectId: next.project!.projectId },
            }),
          )
        }
        await this.authority.request('thread/settings/update', params)
        const effective = await this.observed(id!, before)
        const confirmed = effective && (operation === 'reviewer-set'
          ? effective.approvalsReviewer === args.reviewer
          : operation === 'fast-set'
          ? args.fast === true
            ? effective.serviceTier === 'priority'
            : effective.serviceTier === null || effective.serviceTier === 'default'
          : projectMatches(next.project!, effective, this.authority.sandboxAuxiliaryRoot)
            && await this.membership(id!, next.project!.projectId, metadata))
        next = { ...next, application: confirmed ? 'applied' : 'submitted' }
        await this.save(id!, next)
        return {
          status: next.application === 'applied' ? 'applied' : 'pending',
          sessionId: id,
          ...visibleConfiguration(next, operation),
        }
      } catch {
        await this.save(id!, { ...next, application: 'unknown' })
        return {
          status: 'reconciliation-required',
          sessionId: id,
          ...visibleConfiguration(next, operation),
          application: 'unknown',
        }
      }
    } catch (error) {
      return {
        status: 'rejected',
        code: error instanceof Error && /^[A-Z_]+$/u.test(error.message)
          ? error.message
          : 'CHAT_CONFIGURATION_UNAVAILABLE',
      }
    } finally {
      releaseRevalidationRead?.()
      if (id && claimed) this.active.delete(id)
    }
  }
  private async membership(id: string, projectId: string, metadata?: unknown) {
    if (this.authority.headlessProjects) {
      const saved = this.records[id]?.project
      if (!saved || saved.projectId !== projectId) return false
      try {
        const current = await this.authority.headlessProjects.project(projectId, saved.cwd)
        const native = object(await this.authority.request('thread/read', { threadId: id, includeTurns: false }))
        const thread = object(native.thread)
        return thread.id === id && thread.cwd === saved.cwd
          && JSON.stringify(current.roots) === JSON.stringify(saved.roots)
      } catch {
        return false
      }
    }
    if (!this.authority.tool) return false
    let cursor: string | undefined
    const cursors = new Set<string>()
    for (let page = 0; page < 20; page++) {
      const result = toolResult(
        await this.authority.tool({
          tool: 'list_threads',
          sourceThreadId: callerThreadId(metadata) ?? id,
          ...(callerTurnId(metadata) ? { sourceTurnId: callerTurnId(metadata) } : {}),
          arguments: { mode: 'history', source: 'codex', hostId: 'local', limit: 50, ...(cursor ? { cursor } : {}) },
        }),
      )
      const thread = Array.isArray(result.threads)
        ? result.threads.map(object).find(row => row.id === id && row.hostId === 'local')
        : undefined
      if (thread) return thread.projectId === projectId
      if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor)) return false
      cursor = result.nextCursor
      cursors.add(cursor)
    }
    return false
  }
}
function toolResult(value: unknown): Record<string, unknown> {
  const raw = object(value)
  if (raw.isError === true) throw new Error('NATIVE_TOOL_REJECTED')
  const block = Array.isArray(raw.content) ? raw.content.map(object).find(row => row.type === 'text') : undefined
  const result = raw.structuredContent
    ? object(raw.structuredContent)
    : typeof block?.text === 'string'
    ? object(JSON.parse(block.text))
    : undefined
  if (result) {
    if (result.error || ['rejected', 'failed', 'unavailable'].includes(String(result.status))) {
      throw new Error('NATIVE_TOOL_REJECTED')
    }
    return result
  }
  throw new Error('NATIVE_TOOL_UNCONFIRMED')
}
function projectSandbox(project: ProjectSelection, value: unknown, auxiliaryRoot?: string) {
  const sandbox = object(value)
  if (sandbox.type === 'readOnly') return { ...sandbox, type: 'readOnly' }
  // Selecting a repository establishes a write boundary even for an old full-access chat.
  if (!['workspaceWrite', 'dangerFullAccess'].includes(String(sandbox.type))) {
    throw new Error('SANDBOX_CONTEXT_UNAVAILABLE')
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [...project.roots, ...(auxiliaryRoot ? [auxiliaryRoot] : [])],
    networkAccess: sandbox.networkAccess === true,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  }
}
function projectResume(project: ProjectSelection, sandbox: Record<string, unknown>) {
  return {
    cwd: project.cwd,
    runtimeWorkspaceRoots: project.roots,
    permissions: null,
    sandbox: sandbox.type === 'readOnly' ? 'read-only' : 'workspace-write',
    config: {
      'sandbox_workspace_write.writable_roots': sandbox.writableRoots ?? project.roots,
      'sandbox_workspace_write.network_access': sandbox.networkAccess === true,
      'sandbox_workspace_write.exclude_tmpdir_env_var': true,
      'sandbox_workspace_write.exclude_slash_tmp': true,
    },
  }
}
function projectMatches(project: ProjectSelection, effective: Record<string, unknown>, auxiliaryRoot?: string) {
  const sandbox = object(effective.sandboxPolicy ?? effective.sandbox)
  const actual = Array.isArray(sandbox.writableRoots)
    ? [...new Set([effective.cwd, ...sandbox.writableRoots])].sort()
    : []
  const expected = [...new Set([project.cwd, ...project.roots, ...(auxiliaryRoot ? [auxiliaryRoot] : [])])].sort()
  return effective.cwd === project.cwd && (sandbox.type === 'readOnly' || sandbox.type === 'workspaceWrite'
      && JSON.stringify(actual) === JSON.stringify(expected)
      && sandbox.excludeTmpdirEnvVar === true && sandbox.excludeSlashTmp === true)
}
