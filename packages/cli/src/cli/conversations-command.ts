import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveHomeConfigPath } from '../config/home-config.js'
import { OwnerDocumentStore, type OwnerDocumentStoreScope } from '../launcher/owner-document-store.js'
import {
  applyAddSectionHideRule,
  applyClearSectionHideRules,
  applyRemoveSectionHideRule,
  applySessionHiddenFlag,
  applySetSectionHideRuleEnabled,
  applyUnhideAll,
  CONVERSATIONS_DEFAULT_SOURCE,
  CONVERSATIONS_ORG_DOC_ID,
  CONVERSATIONS_PLUGIN_ID,
  CUSTOM_UNGROUPED_SECTION_ID,
  defaultOrganizationDocValue,
  normalizeSectionHideRulesMap,
  PINNED_SECTION_ID,
  SECTION_HIDE_RULE_MATCHES,
  SECTION_HIDE_RULE_TARGETS,
  type SectionHideRuleMatch,
  type SectionHideRuleTarget,
  summarizeConversationsOrg,
} from './conversations-org-rules.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { rootFromConfigPath } from './run-support.js'

const MAX_CONFLICT_RETRIES = 4

export const CONVERSATIONS_COMMAND_HELP = `Usage:
  cordisx conversations status [--profile <id>] [--source <url>] [--json]
  cordisx conversations sections [--profile <id>] [--source <url>] [--json]
  cordisx conversations hide <sessionKey|remoteSessionId> [--provider <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations unhide <sessionKey|remoteSessionId> [--provider <id>] [--override] [--profile <id>] [--source <url>] [--json]
  cordisx conversations unhide-all (--section <id> | --all) [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules list [--section <id>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules add --section <id> --target <target> --match <match> [--pattern <text>] [--disabled] [--id <ruleId>] [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules enable --section <id> --id <ruleId> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules disable --section <id> --id <ruleId> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules remove --section <id> --id <ruleId> [--profile <id>] [--source <url>] [--json]
  cordisx conversations rules clear --section <id> [--profile <id>] [--source <url>] [--json]

Targets: ${SECTION_HIDE_RULE_TARGETS.join(' | ')}
Matches: ${SECTION_HIDE_RULE_MATCHES.join(' | ')} (remote/local valid only for --target device)

Section IDs:
  __pinned__                           Pinned (置顶)
  custom:<groupId>                     Custom group
  custom:                              Recent / ungrouped (最近)
  native-group:<lowercase-name>        Native folder/group
  project:<lowercase-name>             Project group
  runtime:<runtimeId>                  Runtime group
  model:["<providerId>","<modelId>"]   Model group
  tag:<tagName>                        Tag group`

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
    if (arg === '--json') {
      json = true
    } else if (arg === '--profile') {
      profileId = takeFlagValue(argv, i, '--profile')
      i += 1
    } else if (arg === '--source') {
      source = takeFlagValue(argv, i, '--source')
      i += 1
    } else {
      rest.push(arg)
    }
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
  if (result.status === 'unavailable') {
    throw new CordisXConversationsCommandError(result.diagnostic, result.code)
  }
  if (result.status === 'missing') {
    return { revision: 0, schemaVersion: 1, doc: defaultOrganizationDocValue() }
  }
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
    if (replaceResult.status === 'accepted') {
      return { revision: replaceResult.snapshot.revision, result }
    }
    if (replaceResult.status === 'conflict' && attempt < MAX_CONFLICT_RETRIES) {
      continue
    }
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
      `Conversations org (profile=${common.profileId}, revision=${revision}, mode=${summary.groupMode})`,
      `  Manually hidden: ${summary.manuallyHiddenCount}`,
      `  Explicitly shown (rule override): ${summary.manuallyShownCount}`,
      `  Hide rules: ${summary.totalRules} across ${summary.ruleSectionCount} section(s)`,
    ].join('\n')
    return emit(payload, text)
  }

  if (subcommand === 'sections') {
    const { revision, doc } = await loadCurrentOrgDoc(store, scope)
    const summary = summarizeConversationsOrg(doc)
    const sections = [
      {
        id: PINNED_SECTION_ID,
        kind: 'pinned',
        label: 'Pinned (置顶)',
        ruleCount: summary.sectionHideRules[PINNED_SECTION_ID]?.length ?? 0,
      },
      ...summary.groups.map(group => ({
        id: group.sectionId,
        kind: 'custom',
        label: group.name,
        groupId: group.id,
        ruleCount: summary.sectionHideRules[group.sectionId]?.length ?? 0,
      })),
      {
        id: CUSTOM_UNGROUPED_SECTION_ID,
        kind: 'ungrouped',
        label: 'Recent (最近)',
        ruleCount: summary.sectionHideRules[CUSTOM_UNGROUPED_SECTION_ID]?.length ?? 0,
      },
      ...Object.entries(summary.sectionHideRules)
        .filter(([id]) =>
          id !== PINNED_SECTION_ID && id !== CUSTOM_UNGROUPED_SECTION_ID
          && !summary.groups.some(g => g.sectionId === id)
        )
        .map(([id, rules]) => ({ id, kind: 'rule-only', label: id, ruleCount: rules.length })),
    ]
    const payload = { profileId: common.profileId, revision, sections }
    const text = sections.map(s => `  - ${s.id} (${s.label}, rules=${s.ruleCount})`).join('\n')
    return emit(payload, `Known sections (${sections.length}):\n${text}`)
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
      } else if (arg === '--override' && subcommand === 'unhide') {
        override = true
      } else {
        positionals.push(arg)
      }
    }
    const selector = positionals[0]
    if (!selector) {
      throw new CordisXConversationsCommandError(`Missing session identifier for "${subcommand}".`)
    }
    const hiddenValue = subcommand === 'hide' ? true : (override ? false : undefined)
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      try {
        const applied = applySessionHiddenFlag(doc, selector, hiddenValue, provider)
        return { nextDoc: applied.nextDoc, result: { sessionKey: applied.sessionKey, changed: applied.changed } }
      } catch (error) {
        throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
      }
    })
    const payload = {
      ok: true,
      profileId: common.profileId,
      revision: outcome.revision,
      action: subcommand,
      sessionKey: outcome.result.sessionKey,
      hidden: hiddenValue ?? null,
      changed: outcome.result.changed,
    }
    return emit(
      payload,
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
      } else if (arg === '--all') {
        all = true
      }
    }
    if (!all && !sectionId) {
      throw new CordisXConversationsCommandError('Specify either --section <sectionId> or --all.')
    }
    const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
      const applied = applyUnhideAll(doc, { ...(sectionId ? { sectionId } : {}), all })
      return { nextDoc: applied.nextDoc, result: applied.clearedCount }
    })
    const payload = {
      ok: true,
      profileId: common.profileId,
      revision: outcome.revision,
      ...(sectionId ? { sectionId } : { all: true }),
      clearedCount: outcome.result,
    }
    return emit(
      payload,
      `[conversations] unhide-all cleared ${outcome.result} session(s) (revision=${outcome.revision})`,
    )
  }

  if (subcommand === 'rules') {
    const [action, ...ruleArgs] = args
    if (!action || action === 'list') {
      let sectionId: string | undefined
      for (let i = 0; i < ruleArgs.length; i += 1) {
        if (ruleArgs[i] === '--section') {
          sectionId = takeFlagValue(ruleArgs, i, '--section')
          i += 1
        }
      }
      const { revision, doc } = await loadCurrentOrgDoc(store, scope)
      const map = normalizeSectionHideRulesMap(doc.sectionHideRules)
      const filtered = sectionId ? (map[sectionId] ? { [sectionId]: map[sectionId] } : {}) : map
      const payload = {
        profileId: common.profileId,
        revision,
        ...(sectionId ? { sectionId } : {}),
        sectionHideRules: filtered,
      }
      const entries = Object.entries(filtered)
      const text = entries.length === 0
        ? 'No section hide rules configured.'
        : entries.map(([sec, rules]) =>
          `Section ${sec}:\n`
          + (rules ?? []).map(r =>
            `  - [${r.enabled ? 'on' : 'off'}] ${r.id}: ${r.target} ${r.match}${r.pattern ? ` "${r.pattern}"` : ''}`
          ).join('\n')
        ).join('\n')
      return emit(payload, text)
    }

    if (action === 'add') {
      let sectionId = ''
      let target = ''
      let match = ''
      let pattern = ''
      let id: string | undefined
      let enabled = true
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--section') {
          sectionId = takeFlagValue(ruleArgs, i, '--section')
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
        } else if (arg === '--id') {
          id = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        } else if (arg === '--disabled') {
          enabled = false
        }
      }
      if (!sectionId || !target || !match) {
        throw new CordisXConversationsCommandError('rules add requires --section, --target, and --match.')
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applyAddSectionHideRule(doc, sectionId, {
            ...(id ? { id } : {}),
            enabled,
            target: target as SectionHideRuleTarget,
            match: match as SectionHideRuleMatch,
            pattern,
          })
          return {
            nextDoc: applied.nextDoc,
            result: { rule: applied.rule, replacedExisting: applied.replacedExisting },
          }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      const payload = {
        ok: true,
        profileId: common.profileId,
        revision: outcome.revision,
        sectionId,
        rule: outcome.result.rule,
        replacedExisting: outcome.result.replacedExisting,
      }
      const r = outcome.result.rule
      return emit(
        payload,
        `[conversations] rule saved in ${sectionId}: ${r.id} (${r.target} ${r.match}${
          r.pattern ? ` "${r.pattern}"` : ''
        }, enabled=${r.enabled})`,
      )
    }

    if (action === 'enable' || action === 'disable') {
      let sectionId = ''
      let ruleId = ''
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--section') {
          sectionId = takeFlagValue(ruleArgs, i, '--section')
          i += 1
        } else if (arg === '--id') {
          ruleId = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        }
      }
      if (!sectionId || !ruleId) {
        throw new CordisXConversationsCommandError(`rules ${action} requires --section and --id.`)
      }
      const enabled = action === 'enable'
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        try {
          const applied = applySetSectionHideRuleEnabled(doc, sectionId, ruleId, enabled)
          return { nextDoc: applied.nextDoc, result: applied.rule }
        } catch (error) {
          throw new CordisXConversationsCommandError(error instanceof Error ? error.message : String(error))
        }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, sectionId, rule: outcome.result },
        `[conversations] rule ${action}d: ${sectionId} / ${ruleId}`,
      )
    }

    if (action === 'remove') {
      let sectionId = ''
      let ruleId = ''
      for (let i = 0; i < ruleArgs.length; i += 1) {
        const arg = ruleArgs[i]!
        if (arg === '--section') {
          sectionId = takeFlagValue(ruleArgs, i, '--section')
          i += 1
        } else if (arg === '--id') {
          ruleId = takeFlagValue(ruleArgs, i, '--id')
          i += 1
        }
      }
      if (!sectionId || !ruleId) {
        throw new CordisXConversationsCommandError('rules remove requires --section and --id.')
      }
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        const applied = applyRemoveSectionHideRule(doc, sectionId, ruleId)
        return { nextDoc: applied.nextDoc, result: applied.removed }
      })
      return emit(
        {
          ok: true,
          profileId: common.profileId,
          revision: outcome.revision,
          sectionId,
          id: ruleId,
          removed: outcome.result,
        },
        `[conversations] rule ${outcome.result ? 'removed' : 'not found'}: ${sectionId} / ${ruleId}`,
      )
    }

    if (action === 'clear') {
      let sectionId = ''
      for (let i = 0; i < ruleArgs.length; i += 1) {
        if (ruleArgs[i] === '--section') {
          sectionId = takeFlagValue(ruleArgs, i, '--section')
          i += 1
        }
      }
      if (!sectionId) throw new CordisXConversationsCommandError('rules clear requires --section.')
      const outcome = await mutateOrgDocWithRetry(store, scope, doc => {
        const applied = applyClearSectionHideRules(doc, sectionId)
        return { nextDoc: applied.nextDoc, result: applied.removedCount }
      })
      return emit(
        { ok: true, profileId: common.profileId, revision: outcome.revision, sectionId, removedCount: outcome.result },
        `[conversations] cleared ${outcome.result} rule(s) from ${sectionId}`,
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
