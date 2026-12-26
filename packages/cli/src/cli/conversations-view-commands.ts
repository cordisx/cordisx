import type { OwnerDocumentStore, OwnerDocumentStoreScope } from '../launcher/owner-document-store.js'
import {
  applyArchiveSessions,
  applyReorderSection,
  applyReorderSections,
  applyRestoreArchivedSessions,
  applySetAllSectionsCollapsed,
  applySetSectionCollapsed,
  listArchivedFromDoc,
  type ReorderDirection,
} from './conversations-org-mutations.js'

export interface ConversationsViewCommandContext {
  readonly subcommand: string
  readonly args: readonly string[]
  readonly profileId: string
  readonly store: OwnerDocumentStore
  readonly scope: OwnerDocumentStoreScope
  readonly helpText: string
  readonly takeFlagValue: (argv: readonly string[], index: number, flag: string) => string
  readonly emit: (payload: Record<string, unknown>, text: string) => { readonly output: string }
  readonly loadCurrentOrgDoc: () => Promise<{ readonly revision: number; readonly doc: Record<string, unknown> }>
  readonly mutateOrgDocWithRetry: <T>(
    edit: (doc: Record<string, unknown>) => { readonly nextDoc: Record<string, unknown>; readonly result: T },
  ) => Promise<{ readonly revision: number; readonly result: T }>
  readonly makeError: (message: string) => Error
}

export async function tryHandleConversationsViewCommand(
  ctx: ConversationsViewCommandContext,
): Promise<{ readonly output: string } | undefined> {
  const {
    subcommand,
    args,
    profileId,
    helpText,
    takeFlagValue,
    emit,
    loadCurrentOrgDoc,
    mutateOrgDocWithRetry,
    makeError,
  } = ctx

  if (subcommand === 'collapse' || subcommand === 'expand') {
    const sectionId = args[0]
    if (!sectionId) throw makeError(`${subcommand} requires <sectionId>.`)
    const collapsed = subcommand === 'collapse'
    const outcome = await mutateOrgDocWithRetry(doc => {
      try {
        const applied = applySetSectionCollapsed(doc, sectionId, collapsed)
        return {
          nextDoc: applied.nextDoc,
          result: { sectionId: applied.sectionId, collapsed: applied.collapsed },
        }
      } catch (error) {
        throw makeError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] ${subcommand} ${outcome.result.sectionId} (revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'collapse-all' || subcommand === 'expand-all') {
    const collapsed = subcommand === 'collapse-all'
    const outcome = await mutateOrgDocWithRetry(doc => {
      const applied = applySetAllSectionsCollapsed(doc, collapsed)
      return {
        nextDoc: applied.nextDoc,
        result: { collapsed: applied.collapsed, updatedGroups: applied.updatedGroups },
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] ${subcommand} updated ${outcome.result.updatedGroups} group(s) (revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'reorder') {
    let sectionId = ''
    let direction: ReorderDirection | undefined
    let replace = false
    let provider: string | undefined
    const selectors: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--section') {
        sectionId = takeFlagValue(args, i, '--section')
        i += 1
      } else if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else if (arg === '--replace') replace = true
      else if (arg === '--up') direction = 'up'
      else if (arg === '--down') direction = 'down'
      else if (arg === '--top') direction = 'top'
      else if (arg === '--bottom') direction = 'bottom'
      else selectors.push(arg)
    }
    if (!sectionId) throw makeError('reorder requires --section <sectionId>.')
    const outcome = await mutateOrgDocWithRetry(doc => {
      try {
        const applied = applyReorderSection(doc, sectionId, selectors, {
          ...(direction ? { direction } : {}),
          replace,
          ...(provider ? { provider } : {}),
        })
        return {
          nextDoc: applied.nextDoc,
          result: { sectionId: applied.sectionId, order: applied.order },
        }
      } catch (error) {
        throw makeError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] reordered ${outcome.result.sectionId} (${outcome.result.order.length} item(s))`,
    )
  }

  if (subcommand === 'reorder-sections') {
    let mode: string | undefined
    let direction: ReorderDirection | undefined
    let replace = false
    const sectionIds: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--mode') {
        mode = takeFlagValue(args, i, '--mode')
        i += 1
      } else if (arg === '--replace') replace = true
      else if (arg === '--up') direction = 'up'
      else if (arg === '--down') direction = 'down'
      else if (arg === '--top') direction = 'top'
      else if (arg === '--bottom') direction = 'bottom'
      else sectionIds.push(arg)
    }
    const outcome = await mutateOrgDocWithRetry(doc => {
      try {
        const applied = applyReorderSections(doc, sectionIds, {
          ...(mode ? { mode } : {}),
          ...(direction ? { direction } : {}),
          replace,
        })
        return {
          nextDoc: applied.nextDoc,
          result: { mode: applied.mode, order: applied.order },
        }
      } catch (error) {
        throw makeError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] reordered sections for mode=${outcome.result.mode} (${outcome.result.order.length} section(s))`,
    )
  }

  if (subcommand === 'archive') {
    let provider: string | undefined
    let hostId: string | undefined
    let modelId: string | undefined
    let cwd: string | undefined
    let title: string | undefined
    const selectors: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else if (arg === '--host-id') {
        hostId = takeFlagValue(args, i, '--host-id')
        i += 1
      } else if (arg === '--model') {
        modelId = takeFlagValue(args, i, '--model')
        i += 1
      } else if (arg === '--cwd') {
        cwd = takeFlagValue(args, i, '--cwd')
        i += 1
      } else if (arg === '--title') {
        title = takeFlagValue(args, i, '--title')
        i += 1
      } else selectors.push(arg)
    }
    const outcome = await mutateOrgDocWithRetry(doc => {
      try {
        const applied = applyArchiveSessions(doc, selectors, {
          ...(provider ? { provider } : {}),
          ...(hostId ? { hostId } : {}),
          ...(modelId ? { modelId } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(title !== undefined ? { title } : {}),
        })
        return { nextDoc: applied.nextDoc, result: { archivedKeys: applied.archivedKeys } }
      } catch (error) {
        throw makeError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, localOnly: true, ...outcome.result },
      `[conversations] locally archived ${outcome.result.archivedKeys.length} session(s)`,
    )
  }

  if (subcommand === 'restore') {
    let provider: string | undefined
    const selectors: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else selectors.push(arg)
    }
    const outcome = await mutateOrgDocWithRetry(doc => {
      try {
        const applied = applyRestoreArchivedSessions(doc, selectors, provider)
        return {
          nextDoc: applied.nextDoc,
          result: { restoredKeys: applied.restoredKeys, notFoundKeys: applied.notFoundKeys },
        }
      } catch (error) {
        throw makeError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] restored ${outcome.result.restoredKeys.length} session(s)`,
    )
  }

  if (subcommand === 'archived') {
    const action = args[0]
    if (action && action !== 'list') {
      throw makeError(`Unknown archived subcommand: ${action}\n\n${helpText}`)
    }
    const { revision, doc } = await loadCurrentOrgDoc()
    const archived = listArchivedFromDoc(doc)
    const text = archived.length === 0
      ? 'No archived sessions.'
      : `Archived sessions (${archived.length}):\n${
        archived.map(item => `  - ${item.sessionKey}${item.title ? ` (${item.title})` : ''} [${item.archivedAt}]`).join(
          '\n',
        )
      }`
    return emit({ profileId, revision, count: archived.length, archived }, text)
  }

  return undefined
}
