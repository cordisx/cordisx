import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveHomeConfigPath } from '../config/home-config.js'
import { OwnerDocumentStore, type OwnerDocumentStoreScope } from '../launcher/owner-document-store.js'
import {
  applyAddSidebarRule,
  applyClearSidebarRules,
  applyRemoveSidebarRule,
  applySessionHiddenFlag,
  applySetRulesMode,
  applySetSidebarRuleEnabled,
  applyToggleGroupRule,
  applyUnhideAll,
  CONVERSATIONS_DEFAULT_SOURCE,
  CONVERSATIONS_ORG_DOC_ID,
  CONVERSATIONS_PLUGIN_ID,
  CUSTOM_UNGROUPED_SECTION_ID,
  defaultOrganizationDocValue,
  GLOBAL_RULES_SCOPE,
  MAX_ACTIVITY_RULE_DAYS,
  normalizeSidebarRulesState,
  PINNED_SECTION_ID,
  SIDEBAR_RULE_ACTIONS,
  SIDEBAR_RULE_MATCHES,
  SIDEBAR_RULE_MODES,
  SIDEBAR_RULE_TARGETS,
  type SidebarRuleAction,
  type SidebarRuleMatch,
  type SidebarRuleMode,
  type SidebarRuleTarget,
  summarizeConversationsOrg,
} from './conversations-org-rules.js'
import {
  applyCreateGroup,
  applyDeleteGroup,
  applyMoveSessionsToGroup,
  applyProjectPin,
  applyRenameGroup,
  applyRenameSession,
  applySessionPin,
  applySessionTags,
  applySetGroupMode,
  GROUP_MODES,
  listAllTagsFromDoc,
} from './conversations-org-mutations.js'
import { tryHandleConversationsViewCommand } from './conversations-view-commands.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'

const MAX_CONFLICT_RETRIES = 4

export const CONVERSATIONS_COMMAND_HELP = `Usage:
  cordisx conversations status [--profile <id>] [--source <url>] [--json]
  cordisx conversations sections [--profile <id>] [--source <url>] [--json]
  cordisx conversations group-mode <${GROUP_MODES.join('|')}> [--profile <id>] [--source <url>] [--json]
  cordisx conversations group list [--profile <id>] [--source <url>] [--json]
  cordisx conversations group create <name> [--id <id>] [--if-not-exists] [--profile <id>] [--source <url>] [--json]
  cordisx conversations group rename <id|name> <newName> [--profile <id>] [--source <url>] [--json]
  cordisx conversations group delete <id|name> [--profile <id>] [--source <url>] [--json]
  cordisx conversations move <session>... (--group <id|name> [--create-group] | --ungrouped [--override-native]) [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations tag list [--profile <id>] [--source <url>] [--json]
  cordisx conversations tag add <session>... --tag <tag> [--tag <tag2>...] [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations tag remove <session>... --tag <tag> [--tag <tag2>...] [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations tag set <session>... [--tag <tag>...] [--clear] [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations pin <session>... [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations unpin <session>... [--override-native] [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations pin-project <project> [--profile <id>] [--source <url>] [--json]
  cordisx conversations unpin-project <project> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rename <session> (<title> | --clear) [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations collapse <sectionId> [--profile <id>] [--source <url>] [--json]
  cordisx conversations expand <sectionId> [--profile <id>] [--source <url>] [--json]
  cordisx conversations collapse-all [--profile <id>] [--source <url>] [--json]
  cordisx conversations expand-all [--profile <id>] [--source <url>] [--json]
  cordisx conversations reorder --section <sectionId> <session>... [--up | --down | --top | --bottom | --replace] [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations reorder-sections [--mode <${
  GROUP_MODES.join('|')
}>] <sectionId>... [--up | --down | --top | --bottom | --replace] [--profile <id>] [--source <url>] [--json]
  cordisx conversations archive <session>... [--provider <id>] [--host-id <id>] [--model <id>] [--cwd <path>] [--title <text>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations restore <session>... [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations archived [list] [--profile <id>] [--source <url>] [--json]
  cordisx conversations hide <sessionKey|remoteSessionId> [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations unhide <sessionKey|remoteSessionId> [--provider <id>] [--source <url>] [--json]
  cordisx conversations unhide-all (--section <id> | --all) [--profile <id>] [--source <url>] [--json]
  cordisx conversations hide-group <groupLabel> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules mode <blacklist|whitelist> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules list [--global | --section <id> | --scope <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules add (--global | --section <id> | --scope <id>) --target <target> --match <match> [--pattern <text>] [--action <action>] [--disabled] [--id <ruleId>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules enable --id <ruleId> [--section <id> | --scope <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules disable --id <ruleId> [--section <id> | --scope <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules remove --id <ruleId> [--section <id> | --scope <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules clear (--global | --section <id> | --scope <id> | --all) [--profile <id>] [--source <url>] [--json]

Scopes: __global__ (or --global) | <sectionId> (e.g. __pinned__, custom:<id>, custom:, project:<name>)
Targets: ${
  SIDEBAR_RULE_TARGETS.join(' | ')
} (group valid only for --global; activity uses days 1-${MAX_ACTIVITY_RULE_DAYS})
Matches: ${
  SIDEBAR_RULE_MATCHES.join(' | ')
} (remote/local valid only for --target device; within_days/older_than_days valid only for --target activity)
Actions: ${SIDEBAR_RULE_ACTIONS.join(' | ')} (modes: ${
  SIDEBAR_RULE_MODES.join(' | ')
}; only allowed globally and on scoped rules)

Activity rule examples:
  cordisx conversations rules add --global --target activity --match within_days --pattern 7 --action only
  cordisx conversations rules add --scope custom:<groupId> --target activity --match older_than_days --pattern 14 --action subgroup`

export class CordisXConversationsCommandError extends Error {
  readonly code: string
  constructor(message: string, code = 'invalid-request') {
    super(message)
    this.name = 'CordisXConversationsCommandError'
    this.code = code
  }
}

function takeFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CordisXConversationsCommandError(`Missing value for ${flag}.`)
  }
  return value
}

interface ParsedCommonFlags {
  readonly profileId: string
  readonly source?: string
  readonly json: boolean
  readonly rest: string[]
}

function parseCommonFlags(argv: readonly string[]): ParsedCommonFlags {
  let profileId = 'default'
  let source: string | undefined
  let json = false
  const rest: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--json') json = true
    else if (arg === '--profile') {
      profileId = takeFlagValue(argv, i, '--profile')
      i += 1
    } else if (arg === '--source') {
      source = takeFlagValue(argv, i, '--source')
      i += 1
    } else rest.push(arg)
  }
  return { profileId, ...(source ? { source } : {}), json, rest }
}

async function resolveConversationsPluginSource(
  homeDir: string,
  profileId: string,
  override?: string,
): Promise<string> {
  if (override && override.trim()) return override.trim()
  const activePath = path.join(homeDir, 'state', 'profiles', profileId, 'plugins', 'active.json')
  try {
    const parsed = JSON.parse(await readFile(activePath, 'utf8')) as {
      plugins?: Array<{ id?: unknown; canonicalSource?: unknown }>
    }
    const match = parsed.plugins?.find(p => p.id === CONVERSATIONS_PLUGIN_ID)
    if (typeof match?.canonicalSource === 'string' && match.canonicalSource.trim()) {
      return match.canonicalSource.trim()
    }
  } catch {
    // Fall back to canonical GitHub source when active.json is missing or unreadable.
  }
  return CONVERSATIONS_DEFAULT_SOURCE
}

async function loadCurrentOrgDoc(
  store: OwnerDocumentStore,
  scope: OwnerDocumentStoreScope,
): Promise<{ readonly revision: number; readonly schemaVersion: number; readonly doc: Record<string, unknown> }> {
  const result = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
  if (result.status === 'unavailable') throw new CordisXConversationsCommandError(result.diagnostic, result.code)
  if (result.status === 'missing') return { revision: 0, schemaVersion: 1, doc: defaultOrganizationDocValue() }
  if (result.snapshot.schemaVersion !== 1) {
    throw new CordisXConversationsCommandError(
      `Unsupported conversations-org-v1 schemaVersion: ${result.snapshot.schemaVersion}.`,
      'unsupported-schema',
    )
  }
  return {
    revision: result.snapshot.revision,
    schemaVersion: result.snapshot.schemaVersion,
    doc: result.snapshot.value as Record<string, unknown>,
  }
}

async function mutateOrgDocWithRetry<T>(
  store: OwnerDocumentStore,
  scope: OwnerDocumentStoreScope,
  edit: (doc: Record<string, unknown>) => { readonly nextDoc: Record<string, unknown>; readonly result: T },
): Promise<{ readonly revision: number; readonly result: T }> {
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    const current = await loadCurrentOrgDoc(store, scope)
    const { nextDoc, result } = edit(current.doc)
    const replaceResult = await store.replace({
      scope,
      documentId: CONVERSATIONS_ORG_DOC_ID,
      expectedRevision: current.revision,
      schemaVersion: current.schemaVersion,
      value: nextDoc,
    })
    if (replaceResult.status === 'accepted') return { revision: replaceResult.snapshot.revision, result }
    if (replaceResult.status === 'conflict' && attempt < MAX_CONFLICT_RETRIES) continue
    if (replaceResult.status === 'unavailable') {
      throw new CordisXConversationsCommandError(replaceResult.diagnostic, replaceResult.code)
    }
    throw new CordisXConversationsCommandError('Conflict while saving conversations-org-v1. Please retry.', 'conflict')
  }
  throw new CordisXConversationsCommandError('Failed to save conversations-org-v1 after retries.', 'conflict')
}

export interface ExecuteConversationsCommandOptions {
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly homedir?: string
}

function formatRuleLine(r: {
  enabled: boolean
  id: string
  scope: string
  target: string
  match: string
  pattern: string
  action: string
}): string {
  return `  - [${r.enabled ? 'on' : 'off'}] ${r.id}: (${r.scope}) ${r.target} ${r.match}${
    r.pattern ? ` "${r.pattern}"` : ''
  } -> ${r.action}`
}

export async function executeConversationsCommand(
  argv: readonly string[],
  options: ExecuteConversationsCommandOptions = {},
): Promise<{ readonly output: string }> {
  const first = argv[0]
  if (!first || first === 'help' || first === '--help' || first === '-h') {
    return { output: CONVERSATIONS_COMMAND_HELP }
  }
  const common = parseCommonFlags(argv)
  const [subcommand, ...args] = common.rest
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return { output: CONVERSATIONS_COMMAND_HELP }
  }
  const homeDir = options.homeDir ?? rootFromConfigPath(
    resolveHomeConfigPath({
      env: options.env ?? process.env,
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
    }),
  )
  const source = await resolveConversationsPluginSource(homeDir, common.profileId, common.source)
  const scope: OwnerDocumentStoreScope = {
    profileId: common.profileId,
    identity: { pluginId: CONVERSATIONS_PLUGIN_ID, source },
  }
  const store = new OwnerDocumentStore(homeDir)

  const emit = (payload: Record<string, unknown>, text: string) => ({
    output: common.json ? JSON.stringify(payload, null, 2) : text,
  })

  if (subcommand === 'status') {
    const { revision, doc } = await loadCurrentOrgDoc(store, scope)
    const summary = summarizeConversationsOrg(doc)
    const payload = { profileId: common.profileId, source, revision, ...summary }
    const text = [
      `Conversations org (profile=${common.profileId}, revision=${revision}, groupMode=${summary.groupMode}, rulesMode=${summary.rulesMode})`,
      `  Groups: ${summary.groups.length}, Pinned projects: ${summary.pinnedProjects.length}, Pinned chats: ${summary.pinnedSessionCount}, Grouped chats: ${summary.groupedSessionCount}, Tags: ${summary.tagCount}, Archived: ${summary.archivedCount}`,
      `  Manually hidden: ${summary.manuallyHiddenCount}`,
      `  Explicitly shown (rule override): ${summary.manuallyShownCount}`,
      `  Unified rules: ${summary.totalRules} (${summary.globalRuleCount} global, ${summary.ruleScopeCount} scope(s))`,
    ].join('\n')
    return emit(payload, text)
  }

  if (subcommand === 'group-mode') {
    const mode = args[0]
    if (!mode) throw new CordisXConversationsCommandError(`group-mode requires one of: ${GROUP_MODES.join(', ')}`)
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applySetGroupMode(doc, mode)
        return { nextDoc: applied.nextDoc, result: { groupMode: applied.groupMode, changed: applied.changed } }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] group-mode set to ${outcome.result.groupMode} (revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'group') {
    const [action, ...groupArgs] = args
    if (!action || action === 'list') {
      const { revision, doc } = await loadCurrentOrgDoc(store, scope)
      const summary = summarizeConversationsOrg(doc)
      const text = summary.groups.length === 0
        ? 'No custom groups configured.'
        : `Custom groups (${summary.groups.length}):\n${summary.groups.map(g => `  - ${g.id} (${g.name})`).join('\n')}`
      return emit({ profileId: common.profileId, revision, groups: summary.groups }, text)
    }
    if (action === 'create') {
      let id: string | undefined
      let ifNotExists = false
      const positionals: string[] = []
      for (let i = 0; i < groupArgs.length; i += 1) {
        const arg = groupArgs[i]!
        if (arg === '--id') {
          id = takeFlagValue(groupArgs, i, '--id')
          i += 1
        } else if (arg === '--if-not-exists') ifNotExists = true
        else positionals.push(arg)
      }
      const name = positionals[0]
      if (!name) throw new CordisXConversationsCommandError('group create requires <name>.')
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applyCreateGroup(doc, name, { ...(id ? { id } : {}), ifNotExists })
          return { nextDoc: applied.nextDoc, result: { group: applied.group, created: applied.created } }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
        `[conversations] group ${
          outcome.result.created ? 'created' : 'exists'
        }: ${outcome.result.group.id} (${outcome.result.group.name})`,
      )
    }
    if (action === 'rename') {
      const [selector, newName] = groupArgs
      if (!selector || !newName) {
        throw new CordisXConversationsCommandError('group rename requires <id|name> <newName>.')
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applyRenameGroup(doc, selector, newName)
          return { nextDoc: applied.nextDoc, result: { group: applied.group, changed: applied.changed } }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
        `[conversations] group renamed: ${outcome.result.group.id} -> ${outcome.result.group.name}`,
      )
    }
    if (action === 'delete') {
      const selector = groupArgs[0]
      if (!selector) throw new CordisXConversationsCommandError('group delete requires <id|name>.')
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applyDeleteGroup(doc, selector)
          return {
            nextDoc: applied.nextDoc,
            result: {
              deleted: applied.deleted,
              clearedSessions: applied.clearedSessions,
              removedRules: applied.removedRules,
            },
          }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
        `[conversations] group deleted: ${outcome.result.deleted.id} (cleared=${outcome.result.clearedSessions} session(s), removed=${outcome.result.removedRules} rule(s))`,
      )
    }
    throw new CordisXConversationsCommandError(`Unknown group subcommand: ${action}\n\n${CONVERSATIONS_COMMAND_HELP}`)
  }

  if (subcommand === 'move') {
    let groupSelector: string | undefined
    let createGroup = false
    let ungrouped = false
    let overrideNative = false
    let provider: string | undefined
    const selectors: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--group') {
        groupSelector = takeFlagValue(args, i, '--group')
        i += 1
      } else if (arg === '--create-group') createGroup = true
      else if (arg === '--ungrouped') ungrouped = true
      else if (arg === '--override-native') overrideNative = true
      else if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else selectors.push(arg)
    }
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applyMoveSessionsToGroup(doc, selectors, {
          ...(groupSelector ? { groupSelector } : {}),
          createGroup,
          ungrouped,
          overrideNative,
          ...(provider ? { provider } : {}),
        })
        return {
          nextDoc: applied.nextDoc,
          result: {
            ...(applied.targetGroup ? { targetGroup: applied.targetGroup } : { ungrouped: true }),
            createdGroup: applied.createdGroup,
            movedKeys: applied.movedKeys,
          },
        }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    const targetLabel = 'targetGroup' in outcome.result && outcome.result.targetGroup
      ? `${outcome.result.targetGroup.id} (${outcome.result.targetGroup.name})`
      : 'ungrouped'
    return emit(
      { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] moved ${outcome.result.movedKeys.length} session(s) -> ${targetLabel}`,
    )
  }

  if (subcommand === 'tag') {
    const [action, ...tagArgs] = args
    if (!action || action === 'list') {
      const { revision, doc } = await loadCurrentOrgDoc(store, scope)
      const tags = listAllTagsFromDoc(doc)
      const text = tags.length === 0
        ? 'No tags configured.'
        : `Tags (${tags.length}):\n${tags.map(t => `  - ${t.tag} (${t.count})`).join('\n')}`
      return emit({ profileId: common.profileId, revision, tags }, text)
    }
    if (action === 'add' || action === 'remove' || action === 'set') {
      const rawTags: string[] = []
      let provider: string | undefined
      let clear = false
      const selectors: string[] = []
      for (let i = 0; i < tagArgs.length; i += 1) {
        const arg = tagArgs[i]!
        if (arg === '--tag') {
          rawTags.push(takeFlagValue(tagArgs, i, '--tag'))
          i += 1
        } else if (arg === '--provider') {
          provider = takeFlagValue(tagArgs, i, '--provider')
          i += 1
        } else if (arg === '--clear' && action === 'set') clear = true
        else selectors.push(arg)
      }
      if (action === 'set' && !clear && rawTags.length === 0) {
        throw new CordisXConversationsCommandError('tag set requires at least one --tag value or --clear.')
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applySessionTags(doc, selectors, action, clear ? [] : rawTags, provider)
          return { nextDoc: applied.nextDoc, result: applied.updated }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, action, updated: outcome.result },
        `[conversations] tag ${action} updated ${outcome.result.length} session(s)`,
      )
    }
    throw new CordisXConversationsCommandError(`Unknown tag subcommand: ${action}\n\n${CONVERSATIONS_COMMAND_HELP}`)
  }

  if (subcommand === 'pin' || subcommand === 'unpin') {
    let provider: string | undefined
    let overrideNative = false
    const selectors: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else if (arg === '--override-native' && subcommand === 'unpin') overrideNative = true
      else selectors.push(arg)
    }
    const pinnedValue = subcommand === 'pin' ? true : (overrideNative ? false : undefined)
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applySessionPin(doc, selectors, pinnedValue, provider)
        return { nextDoc: applied.nextDoc, result: applied.updatedKeys }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      {
        ok: true,
        profileId: common.profileId,
        revision: outcome.revision,
        action: subcommand,
        pinned: pinnedValue ?? null,
        updatedKeys: outcome.result,
      },
      `[conversations] ${subcommand} updated ${outcome.result.length} session(s)`,
    )
  }

  if (subcommand === 'pin-project' || subcommand === 'unpin-project') {
    const projectInput = args[0]
    if (!projectInput) throw new CordisXConversationsCommandError(`${subcommand} requires <project>.`)
    const pinned = subcommand === 'pin-project'
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applyProjectPin(doc, projectInput, pinned)
        return {
          nextDoc: applied.nextDoc,
          result: { projectKey: applied.projectKey, pinnedProjects: applied.pinnedProjects },
        }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId: common.profileId, revision: outcome.revision, pinned, ...outcome.result },
      `[conversations] ${subcommand} "${outcome.result.projectKey}" (total=${outcome.result.pinnedProjects.length})`,
    )
  }

  if (subcommand === 'rename') {
    let provider: string | undefined
    let clear = false
    const positionals: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else if (arg === '--clear') clear = true
      else positionals.push(arg)
    }
    const [selector, title] = positionals
    if (!selector) throw new CordisXConversationsCommandError('rename requires <session> (<title> | --clear).')
    if (!clear && title === undefined) {
      throw new CordisXConversationsCommandError('rename requires <title> or --clear.')
    }
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applyRenameSession(doc, selector, clear ? undefined : title, provider)
        return {
          nextDoc: applied.nextDoc,
          result: { sessionKey: applied.sessionKey, customTitle: applied.customTitle },
        }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] renamed ${outcome.result.sessionKey} -> ${outcome.result.customTitle ?? '(cleared)'}`,
    )
  }

  const viewResult = await tryHandleConversationsViewCommand({
    subcommand,
    args,
    profileId: common.profileId,
    store,
    scope,
    helpText: CONVERSATIONS_COMMAND_HELP,
    takeFlagValue,
    emit,
    loadCurrentOrgDoc: () => loadCurrentOrgDoc(store, scope),
    mutateOrgDocWithRetry: edit => mutateOrgDocWithRetry(store, scope, edit),
    makeError: message => new CordisXConversationsCommandError(message),
  })
  if (viewResult) return viewResult

  if (subcommand === 'sections') {
    const { revision, doc } = await loadCurrentOrgDoc(store, scope)
    const summary = summarizeConversationsOrg(doc)
    const sections = [
      {
        id: GLOBAL_RULES_SCOPE,
        kind: 'global',
        label: 'Global (全局)',
        ruleCount: summary.countsByScope[GLOBAL_RULES_SCOPE] ?? 0,
      },
      {
        id: PINNED_SECTION_ID,
        kind: 'pinned',
        label: 'Pinned (置顶)',
        ruleCount: summary.countsByScope[PINNED_SECTION_ID] ?? 0,
      },
      ...summary.groups.map(group => ({
        id: group.sectionId,
        kind: 'custom',
        label: group.name,
        groupId: group.id,
        ruleCount: summary.countsByScope[group.sectionId] ?? 0,
      })),
      {
        id: CUSTOM_UNGROUPED_SECTION_ID,
        kind: 'ungrouped',
        label: 'Recent (最近)',
        ruleCount: summary.countsByScope[CUSTOM_UNGROUPED_SECTION_ID] ?? 0,
      },
      ...Object.entries(summary.countsByScope)
        .filter(([id]) =>
          id !== GLOBAL_RULES_SCOPE
          && id !== PINNED_SECTION_ID
          && id !== CUSTOM_UNGROUPED_SECTION_ID
          && !summary.groups.some(g => g.sectionId === id)
        )
        .map(([id, ruleCount]) => ({ id, kind: 'rule-only', label: id, ruleCount })),
    ]
    const payload = { profileId: common.profileId, revision, rulesMode: summary.rulesMode, sections }
    const text = sections.map(s => `  - ${s.id} (${s.label}, rules=${s.ruleCount})`).join('\n')
    return emit(payload, `Known scopes (${sections.length}):\n${text}`)
  }

  if (subcommand === 'hide' || subcommand === 'unhide') {
    let provider: string | undefined
    let override = false
    const positionals: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--provider') {
        provider = takeFlagValue(args, i, '--provider')
        i += 1
      } else if (arg === '--override' && subcommand === 'unhide') override = true
      else positionals.push(arg)
    }
    const selector = positionals[0]
    if (!selector) throw new CordisXConversationsCommandError(`Missing session identifier for "${subcommand}".`)
    const hiddenValue = subcommand === 'hide' ? true : (override ? false : undefined)
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applySessionHiddenFlag(doc, selector, hiddenValue, provider)
        return { nextDoc: applied.nextDoc, result: { sessionKey: applied.sessionKey, changed: applied.changed } }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      {
        ok: true,
        profileId: common.profileId,
        revision: outcome.revision,
        action: subcommand,
        sessionKey: outcome.result.sessionKey,
        hidden: hiddenValue ?? null,
        changed: outcome.result.changed,
      },
      `[conversations] ${subcommand} ${outcome.result.sessionKey} (hidden=${
        String(hiddenValue ?? 'default')
      }, revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'unhide-all') {
    let sectionId: string | undefined
    let all = false
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!
      if (arg === '--section') {
        sectionId = takeFlagValue(args, i, '--section')
        i += 1
      } else if (arg === '--all') all = true
    }
    if (!all && !sectionId) throw new CordisXConversationsCommandError('Specify either --section <sectionId> or --all.')
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      const applied = applyUnhideAll(doc, { ...(sectionId ? { sectionId } : {}), all })
      return { nextDoc: applied.nextDoc, result: applied.clearedCount }
    })
    return emit(
      {
        ok: true,
        profileId: common.profileId,
        revision: outcome.revision,
        ...(sectionId ? { sectionId } : { all: true }),
        clearedCount: outcome.result,
      },
      `[conversations] unhide-all cleared ${outcome.result} session(s) (revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'hide-group') {
    const label = args[0]
    if (!label) throw new CordisXConversationsCommandError('Missing group label for "hide-group".')
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applyToggleGroupRule(doc, label)
        return { nextDoc: applied.nextDoc, result: { mode: applied.mode, action: applied.action, rule: applied.rule } }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    return emit(
      { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
      `[conversations] hide-group "${label}" ${outcome.result.action} (mode=${outcome.result.mode}, revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'rules') {
    const [action, ...ruleArgs] = args
    if (action === 'mode') {
      const nextMode = ruleArgs[0]
      if (!nextMode) {
        throw new CordisXConversationsCommandError(`rules mode requires one of: ${SIDEBAR_RULE_MODES.join(', ')}`)
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applySetRulesMode(doc, nextMode as SidebarRuleMode)
          return {
            nextDoc: applied.nextDoc,
            result: { mode: applied.mode, updatedFilterRules: applied.updatedFilterRules },
          }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, ...outcome.result },
        `[conversations] rules mode set to ${outcome.result.mode} (updated ${outcome.result.updatedFilterRules} rule(s))`,
      )
    }

    if (!action || action === 'list') {
      let scopeFilter: string | undefined
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--global') scopeFilter = GLOBAL_RULES_SCOPE
        else if (arg === '--section' || arg === '--scope') {
          scopeFilter = takeFlagValue(ruleArgs, i, arg)
          i += 1
        }
      }
      const { revision, doc } = await loadCurrentOrgDoc(store, scope)
      const state = normalizeSidebarRulesState(doc.sidebarRules, doc.sectionHideRules)
      const rules = scopeFilter ? state.rules.filter(r => r.scope === scopeFilter) : state.rules
      const payload = {
        profileId: common.profileId,
        revision,
        ...(scopeFilter ? { scope: scopeFilter } : {}),
        mode: state.mode,
        rules,
      }
      const text = rules.length === 0
        ? `No sidebar rules configured (mode=${state.mode}).`
        : `Sidebar rules (mode=${state.mode}, count=${rules.length}):\n${rules.map(formatRuleLine).join('\n')}`
      return emit(payload, text)
    }

    if (action === 'add') {
      let ruleScope = ''
      let target = ''
      let match = ''
      let pattern = ''
      let ruleAction: SidebarRuleAction | undefined
      let id: string | undefined
      let enabled = true
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--global') ruleScope = GLOBAL_RULES_SCOPE
        else if (arg === '--section' || arg === '--scope') {
          ruleScope = takeFlagValue(ruleArgs, i, arg)
          i += 1
        } else if (arg === '--target') {
          target = takeFlagValue(ruleArgs, i, '--target')
          i += 1
        } else if (arg === '--match') {
          match = takeFlagValue(ruleArgs, i, '--match')
          i += 1
        } else if (arg === '--pattern') {
          pattern = takeFlagValue(ruleArgs, i, '--pattern')
          i += 1
        } else if (arg === '--action') {
          ruleAction = takeFlagValue(ruleArgs, i, '--action') as SidebarRuleAction
          i += 1
        } else if (arg === '--id') {
          id = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        } else if (arg === '--disabled') enabled = false
      }
      if (!ruleScope || !target || !match) {
        throw new CordisXConversationsCommandError(
          'rules add requires (--global | --section <id> | --scope <id>), --target, and --match.',
        )
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applyAddSidebarRule(doc, {
            ...(id ? { id } : {}),
            enabled,
            scope: ruleScope,
            target: target as SidebarRuleTarget,
            match: match as SidebarRuleMatch,
            pattern,
            ...(ruleAction ? { action: ruleAction } : {}),
          })
          return {
            nextDoc: applied.nextDoc,
            result: { rule: applied.rule, replacedExisting: applied.replacedExisting },
          }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      const r = outcome.result.rule
      return emit(
        {
          ok: true,
          profileId: common.profileId,
          revision: outcome.revision,
          scope: r.scope,
          rule: r,
          replacedExisting: outcome.result.replacedExisting,
        },
        `[conversations] rule saved: ${formatRuleLine(r).trim()}`,
      )
    }

    if (action === 'enable' || action === 'disable') {
      let scopeFilter: string | undefined
      let ruleId = ''
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--global') scopeFilter = GLOBAL_RULES_SCOPE
        else if (arg === '--section' || arg === '--scope') {
          scopeFilter = takeFlagValue(ruleArgs, i, arg)
          i += 1
        } else if (arg === '--id') {
          ruleId = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        }
      }
      if (!ruleId) throw new CordisXConversationsCommandError(`rules ${action} requires --id.`)
      const enabled = action === 'enable'
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applySetSidebarRuleEnabled(doc, ruleId, enabled, scopeFilter)
          return { nextDoc: applied.nextDoc, result: applied.rule }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, rule: outcome.result },
        `[conversations] rule ${action}d: ${outcome.result.scope} / ${ruleId}`,
      )
    }

    if (action === 'remove') {
      let scopeFilter: string | undefined
      let ruleId = ''
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--global') scopeFilter = GLOBAL_RULES_SCOPE
        else if (arg === '--section' || arg === '--scope') {
          scopeFilter = takeFlagValue(ruleArgs, i, arg)
          i += 1
        } else if (arg === '--id') {
          ruleId = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        }
      }
      if (!ruleId) throw new CordisXConversationsCommandError('rules remove requires --id.')
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        const applied = applyRemoveSidebarRule(doc, ruleId, scopeFilter)
        return { nextDoc: applied.nextDoc, result: applied.removed }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, id: ruleId, removed: outcome.result },
        `[conversations] rule ${outcome.result ? 'removed' : 'not found'}: ${ruleId}`,
      )
    }

    if (action === 'clear') {
      let scopeFilter: string | undefined
      let all = false
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--global') scopeFilter = GLOBAL_RULES_SCOPE
        else if (arg === '--section' || arg === '--scope') {
          scopeFilter = takeFlagValue(ruleArgs, i, arg)
          i += 1
        } else if (arg === '--all') all = true
      }
      if (!all && !scopeFilter) {
        throw new CordisXConversationsCommandError(
          'rules clear requires --global, --section <id>, --scope <id>, or --all.',
        )
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        const applied = applyClearSidebarRules(doc, { ...(scopeFilter ? { scope: scopeFilter } : {}), all })
        return { nextDoc: applied.nextDoc, result: applied.removedCount }
      })
      return emit(
        {
          ok: true,
          profileId: common.profileId,
          revision: outcome.revision,
          ...(all ? { all: true } : { scope: scopeFilter }),
          removedCount: outcome.result,
        },
        `[conversations] cleared ${outcome.result} rule(s)`,
      )
    }

    throw new CordisXConversationsCommandError(`Unknown rules subcommand: ${action}\n\n${CONVERSATIONS_COMMAND_HELP}`)
  }

  throw new CordisXConversationsCommandError(
    `Unknown conversations subcommand: ${subcommand}\n\n${CONVERSATIONS_COMMAND_HELP}`,
  )
}

export async function runConversationsCommand(
  argv: readonly string[],
  runtime: CordisXCliRuntime,
): Promise<void> {
  const stdout = runtime.stdout ?? console.log
  try {
    const result = await executeConversationsCommand(argv, {
      env: runtime.env ?? process.env,
      ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
    })
    stdout(result.output)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stdout(message)
    throw error
  }
}
