import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'vitest'
import { OwnerDocumentStore } from '../launcher/owner-document-store.js'
import { reconcilePluginSkills } from '../launcher/plugin-skills.js'
import { CordisXConversationsCommandError, executeConversationsCommand } from './conversations-command.js'
import {
  CONVERSATIONS_DEFAULT_SOURCE,
  CONVERSATIONS_ORG_DOC_ID,
  CONVERSATIONS_PLUGIN_ID,
  GLOBAL_RULES_SCOPE,
} from './conversations-org-rules.js'

describe('cordisx conversations CLI', () => {
  it('manages unified sidebarRules, legacy migration, and hide flags', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-cli-'))
    try {
      const scope = {
        profileId: 'default',
        identity: { pluginId: CONVERSATIONS_PLUGIN_ID, source: CONVERSATIONS_DEFAULT_SOURCE },
      }
      const store = new OwnerDocumentStore(tempRoot)
      await store.replace({
        scope,
        documentId: CONVERSATIONS_ORG_DOC_ID,
        expectedRevision: 0,
        schemaVersion: 1,
        value: {
          groupMode: 'custom',
          listCollapsed: false,
          futureField: 'preserve-me',
          groups: [{ id: 'grp-work', name: 'Work', groupExtra: 42 }],
          sessions: {
            'openai::sess-1': {
              ref: { providerId: 'openai', remoteSessionId: 'sess-1' },
              pinned: true,
              sessionExtra: 'keep',
            },
          },
          order: {},
          collapsedSections: {},
          sectionHideRules: {
            __pinned__: [{ id: 'legacy-1', enabled: true, target: 'device', match: 'remote', pattern: '' }],
          },
        },
      })

      // status auto-reads legacy sectionHideRules as unified sidebarRules
      const status1 = JSON.parse(
        (await executeConversationsCommand(['status', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(status1.revision, 1)
      assert.equal(status1.rulesMode, 'blacklist')
      assert.equal(status1.totalRules, 1)
      assert.equal(status1.sidebarRules.rules[0].scope, '__pinned__')
      assert.equal(status1.sidebarRules.rules[0].action, 'subgroup')

      // sections includes __global__ + pinned + custom + recent
      const sections = JSON.parse(
        (await executeConversationsCommand(['sections', '--json'], { homeDir: tempRoot })).output,
      )
      assert.ok(sections.sections.some((s: { id: string }) => s.id === GLOBAL_RULES_SCOPE))
      assert.ok(sections.sections.some((s: { id: string }) => s.id === '__pinned__'))
      assert.ok(sections.sections.some((s: { id: string }) => s.id === 'custom:grp-work'))
      assert.ok(sections.sections.some((s: { id: string }) => s.id === 'custom:'))

      // hide & unhide --override
      const hideOut = JSON.parse(
        (await executeConversationsCommand(['hide', 'sess-1', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(hideOut.ok, true)
      assert.equal(hideOut.hidden, true)
      const unhideOverride = JSON.parse(
        (await executeConversationsCommand(['unhide', 'openai::sess-1', '--override', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.equal(unhideOverride.hidden, false)

      // hide-group adds a global exact group hide rule and removes legacy sectionHideRules
      const hideGrp = JSON.parse(
        (await executeConversationsCommand(['hide-group', 'tmp', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(hideGrp.action, 'added')
      assert.equal(hideGrp.rule.scope, GLOBAL_RULES_SCOPE)
      assert.equal(hideGrp.rule.target, 'group')
      assert.equal(hideGrp.rule.action, 'hide')

      // rules mode switch flips global filter rules while preserving subgroup rules
      const modeOut = JSON.parse(
        (await executeConversationsCommand(['rules', 'mode', 'whitelist', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(modeOut.mode, 'whitelist')
      assert.equal(modeOut.updatedFilterRules, 1)

      const listed = JSON.parse(
        (await executeConversationsCommand(['rules', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(listed.mode, 'whitelist')
      assert.equal(listed.rules.length, 2)
      assert.equal(listed.rules.find((r: { id: string }) => r.id === 'legacy-1').action, 'subgroup')
      assert.equal(listed.rules.find((r: { target: string }) => r.target === 'group').action, 'only')

      // switch back to blacklist and add scoped device exact rule
      await executeConversationsCommand(['rules', 'mode', 'blacklist', '--json'], { homeDir: tempRoot })
      const added = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--section',
            '__pinned__',
            '--target',
            'device',
            '--match',
            'exact',
            '--pattern',
            'yijie-mac',
            '--action',
            'subgroup',
            '--id',
            'r-yijie',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(added.rule.id, 'r-yijie')
      assert.equal(added.rule.scope, '__pinned__')

      // disable / enable / remove / clear
      const disabled = JSON.parse(
        (await executeConversationsCommand(['rules', 'disable', '--id', 'r-yijie', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.equal(disabled.rule.enabled, false)

      // validation rejects invalid combos
      await assert.rejects(
        () =>
          executeConversationsCommand([
            'rules',
            'add',
            '--section',
            '__pinned__',
            '--target',
            'group',
            '--match',
            'exact',
            '--pattern',
            'x',
          ], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )
      await assert.rejects(
        () =>
          executeConversationsCommand([
            'rules',
            'add',
            '--global',
            '--target',
            'group',
            '--match',
            'exact',
            '--pattern',
            'x',
            '--action',
            'subgroup',
          ], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )
      await assert.rejects(
        () =>
          executeConversationsCommand([
            'rules',
            'add',
            '--section',
            'custom:',
            '--target',
            'title',
            '--match',
            'regex',
            '--pattern',
            '[bad',
          ], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )
      await assert.rejects(
        () =>
          executeConversationsCommand(
            ['rules', 'add', '--section', 'custom:', '--target', 'title', '--match', 'remote'],
            { homeDir: tempRoot },
          ),
        CordisXConversationsCommandError,
      )

      // Built-in default groups and hidden subgroups cannot be hidden or targeted as rule scopes
      for (const protectedName of ['置顶', '项目', '最近', '已隐藏']) {
        await assert.rejects(
          () => executeConversationsCommand(['hide-group', protectedName], { homeDir: tempRoot }),
          CordisXConversationsCommandError,
        )
      }
      await assert.rejects(
        () =>
          executeConversationsCommand([
            'rules',
            'add',
            '--global',
            '--target',
            'group',
            '--match',
            'exact',
            '--pattern',
            '置顶',
          ], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )
      await assert.rejects(
        () =>
          executeConversationsCommand([
            'rules',
            'add',
            '--section',
            '__pinned__::__hidden__',
            '--target',
            'title',
            '--match',
            'contains',
            '--pattern',
            'x',
          ], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )
      // Scoped session rules inside __pinned__ still succeed
      const pinnedRuleOut = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--section',
            '__pinned__',
            '--target',
            'device',
            '--match',
            'remote',
            '--action',
            'subgroup',
            '--id',
            'r-pinned-remote',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(pinnedRuleOut.rule.scope, '__pinned__')
      await executeConversationsCommand(['rules', 'remove', '--id', 'r-pinned-remote', '--json'], { homeDir: tempRoot })

      await executeConversationsCommand(['rules', 'remove', '--id', 'r-yijie', '--json'], { homeDir: tempRoot })
      const cleared = JSON.parse(
        (await executeConversationsCommand(['rules', 'clear', '--all', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(cleared.removedCount, 2)

      // Unknown fields preserved, legacy sectionHideRules removed, empty sidebarRules omitted
      const loaded = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      assert.equal(loaded.status, 'loaded')
      const val = loaded.snapshot.value as Record<string, unknown>
      assert.equal(val.futureField, 'preserve-me')
      assert.equal((val.groups as Array<Record<string, unknown>>)[0]!.groupExtra, 42)
      assert.equal(((val.sessions as Record<string, Record<string, unknown>>)['openai::sess-1']!).sessionExtra, 'keep')
      assert.equal(val.sectionHideRules, undefined)
      assert.equal(val.sidebarRules, undefined)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('reconcilePluginSkills discovers and installs conversations plugin skill', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-skill-'))
    const userHome = path.join(tempRoot, 'user-home')
    const digestHex = 'a'.repeat(64)
    try {
      const stagedDir = path.join(tempRoot, 'packages', 'sha256', digestHex)
      const skillDir = path.join(stagedDir, 'skills', 'conversations')
      const activeDir = path.join(tempRoot, 'state', 'profiles', 'default', 'plugins')
      await mkdir(skillDir, { recursive: true })
      await mkdir(activeDir, { recursive: true })
      await writeFile(
        path.join(stagedDir, 'runtime-manifest.json'),
        JSON.stringify({ id: 'conversations', name: 'Conversations' }),
        'utf8',
      )
      await writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: conversations\ndescription: Manage unified Conversations sidebar rules.\n---\n# Conversations\n',
        'utf8',
      )
      await writeFile(
        path.join(activeDir, 'active.json'),
        JSON.stringify({
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-activation.v1.schema.json',
          schemaVersion: 1,
          recordKind: 'active',
          profileId: 'default',
          revision: 1,
          lastGoodRevision: 1,
          runtimeGeneration: 'gen-1',
          plugins: [
            {
              id: 'conversations',
              version: '1.2.6',
              digest: `sha256:${digestHex}`,
              moduleGeneration: 'conversations-gen-1',
              enabled: true,
              dependencies: [],
            },
          ],
        }),
        'utf8',
      )

      const items = await reconcilePluginSkills({
        homeDir: tempRoot,
        profileId: 'default',
        userHomeDir: userHome,
      })
      assert.equal(items.length, 1)
      assert.equal(items[0]!.key, 'conversations:conversations')
      assert.equal(items[0]!.status, 'installed')
      assert.equal(items[0]!.targetPath, path.join(userHome, '.agents', 'skills', 'conversations'))
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('manages group-mode, groups, move, tags, pins, project pins, and local rename with cascade cleanup', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-org-'))
    try {
      const scope = {
        profileId: 'default',
        identity: { pluginId: CONVERSATIONS_PLUGIN_ID, source: CONVERSATIONS_DEFAULT_SOURCE },
      }
      const store = new OwnerDocumentStore(tempRoot)
      await store.replace({
        scope,
        documentId: CONVERSATIONS_ORG_DOC_ID,
        expectedRevision: 0,
        schemaVersion: 1,
        value: {
          groupMode: 'custom',
          listCollapsed: false,
          futureTop: 'keep-top',
          groups: [{ id: 'grp-existing', name: 'Existing', groupExtra: 7 }],
          sessions: {
            'openai::s1': { ref: { providerId: 'openai', remoteSessionId: 's1' }, sessionExtra: 'keep-s1' },
          },
          order: {},
          collapsedSections: {},
        },
      })

      // group-mode
      const gm = JSON.parse(
        (await executeConversationsCommand(['group-mode', 'project', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(gm.groupMode, 'project')
      assert.equal(gm.changed, true)
      await assert.rejects(
        () => executeConversationsCommand(['group-mode', 'invalid'], { homeDir: tempRoot }),
        CordisXConversationsCommandError,
      )

      // group create (+ --if-not-exists) & rename
      const g1 = JSON.parse(
        (await executeConversationsCommand(['group', 'create', 'Frontend', '--id', 'grp-fe', '--json'], {
          homeDir: tempRoot,
        })).output,
      )
      assert.equal(g1.created, true)
      assert.equal(g1.group.id, 'grp-fe')
      const g1Dup = JSON.parse(
        (await executeConversationsCommand(['group', 'create', 'frontend', '--if-not-exists', '--json'], {
          homeDir: tempRoot,
        })).output,
      )
      assert.equal(g1Dup.created, false)
      assert.equal(g1Dup.group.id, 'grp-fe')
      const renamed = JSON.parse(
        (await executeConversationsCommand(['group', 'rename', 'grp-fe', 'Web UI', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.equal(renamed.group.name, 'Web UI')

      // batch move with --create-group
      const moved = JSON.parse(
        (await executeConversationsCommand(
          ['move', 's1', 'openai::s2', '--group', 'Backend', '--create-group', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(moved.createdGroup, true)
      assert.deepEqual(moved.movedKeys, ['openai::s1', 'openai::s2'])
      const backendId = moved.targetGroup.id

      // add scoped rule & collapsed state so delete cascades cleanly
      await executeConversationsCommand(
        [
          'rules',
          'add',
          '--section',
          `custom:${backendId}`,
          '--target',
          'device',
          '--match',
          'remote',
          '--action',
          'subgroup',
          '--json',
        ],
        { homeDir: tempRoot },
      )

      // move --ungrouped --override-native
      const ungrouped = JSON.parse(
        (await executeConversationsCommand(['move', 'openai::s2', '--ungrouped', '--override-native', '--json'], {
          homeDir: tempRoot,
        })).output,
      )
      assert.equal(ungrouped.ungrouped, true)

      // tags add / list / remove / set --clear
      await executeConversationsCommand(
        ['tag', 'add', 'openai::s1', 'openai::s2', '--tag', 'release', '--tag', 'Urgent', '--json'],
        { homeDir: tempRoot },
      )
      const tagList = JSON.parse(
        (await executeConversationsCommand(['tag', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.deepEqual(tagList.tags, [{ tag: 'release', count: 2 }, { tag: 'Urgent', count: 2 }])
      await executeConversationsCommand(['tag', 'remove', 'openai::s1', '--tag', 'urgent', '--json'], {
        homeDir: tempRoot,
      })
      const tagSet = JSON.parse(
        (await executeConversationsCommand(['tag', 'set', 'openai::s2', '--clear', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.deepEqual(tagSet.updated[0].tags, [])

      // pin / unpin --override-native & pin-project / unpin-project
      await executeConversationsCommand(['pin', 'openai::s1', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['pin-project', 'project:CordisXMono', '--json'], { homeDir: tempRoot })
      const st = JSON.parse((await executeConversationsCommand(['status', '--json'], { homeDir: tempRoot })).output)
      assert.equal(st.pinnedSessionCount, 1)
      assert.deepEqual(st.pinnedProjects, ['cordisxmono'])
      await executeConversationsCommand(['unpin', 'openai::s1', '--override-native', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['unpin-project', 'cordisxmono', '--json'], { homeDir: tempRoot })

      // rename / --clear
      const ren = JSON.parse(
        (await executeConversationsCommand(['rename', 'openai::s1', 'Release Prep', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.equal(ren.customTitle, 'Release Prep')
      const renClear = JSON.parse(
        (await executeConversationsCommand(['rename', 'openai::s1', '--clear', '--json'], { homeDir: tempRoot }))
          .output,
      )
      assert.equal(renClear.customTitle, null)

      // delete Backend group cascades sessions, order, and sidebarRules
      const del = JSON.parse(
        (await executeConversationsCommand(['group', 'delete', backendId, '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(del.clearedSessions, 1)
      assert.equal(del.removedRules, 1)

      const loaded = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      assert.equal(loaded.status, 'loaded')
      const val = loaded.snapshot.value as Record<string, unknown>
      assert.equal(val.futureTop, 'keep-top')
      assert.equal((val.groups as Array<Record<string, unknown>>).find(g => g.id === 'grp-existing')!.groupExtra, 7)
      const s1 = (val.sessions as Record<string, Record<string, unknown>>)['openai::s1']!
      assert.equal(s1.sessionExtra, 'keep-s1')
      assert.equal(s1.groupId, undefined)
      assert.deepEqual(s1.tags, ['release'])
      assert.equal(s1.pinned, false)
      assert.equal(s1.customTitle, undefined)
      assert.equal((val.order as Record<string, unknown>)[`custom:${backendId}`], undefined)
      assert.equal(val.sidebarRules, undefined)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
