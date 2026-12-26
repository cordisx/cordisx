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
  isActivityRuleMatch,
  MAX_ACTIVITY_RULE_DAYS,
  normalizeSidebarRule,
  parseActivityRuleDays,
  SIDEBAR_RULE_MATCHES,
  SIDEBAR_RULE_TARGETS,
  validateSidebarRule,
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
      assert.equal(
        ((val.sessions as Record<string, Record<string, unknown>>)['["openai","sess-1"]']!).sessionExtra,
        'keep',
      )
      assert.equal((val.sessions as Record<string, unknown>)['openai::sess-1'], undefined)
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
          ['move', 's1', '["openai","s2"]', '--group', 'Backend', '--create-group', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(moved.createdGroup, true)
      assert.deepEqual(moved.movedKeys, ['["openai","s1"]', '["openai","s2"]'])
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
      const s1 = (val.sessions as Record<string, Record<string, unknown>>)['["openai","s1"]']!
      assert.equal(s1.sessionExtra, 'keep-s1')
      assert.equal((val.sessions as Record<string, unknown>)['openai::s1'], undefined)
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

  it('supports collapse/expand, collapse-all/expand-all, reorder, and local archive/restore', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-parity-'))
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
          groups: [{ id: 'grp-a', name: 'Alpha' }],
          sessions: {
            'openai::s1': { ref: { providerId: 'openai', remoteSessionId: 's1' }, groupId: 'grp-a' },
            'openai::s2': { ref: { providerId: 'openai', remoteSessionId: 's2' }, groupId: 'grp-a' },
            'openai::s3': { ref: { providerId: 'openai', remoteSessionId: 's3' }, groupId: 'grp-a' },
          },
          order: {},
          collapsedSections: {},
        },
      })

      // collapse / expand custom group, built-in section, and hidden subgroup
      await executeConversationsCommand(['collapse', 'custom:grp-a', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['collapse', '__pinned__', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['expand', '__pinned__::__hidden__', '--json'], { homeDir: tempRoot })
      let doc = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      assert.equal(doc.status, 'loaded')
      if (doc.status === 'loaded') {
        const val = doc.snapshot.value as Record<string, unknown>
        assert.equal((val.groups as Array<Record<string, unknown>>)[0]!.collapsed, true)
        const cs = val.collapsedSections as Record<string, boolean>
        assert.equal(cs.__pinned__, true)
        assert.equal(cs['__pinned__::__hidden__'], false)
      }
      await executeConversationsCommand(['expand', 'custom:grp-a', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['collapse', '__pinned__::__hidden__', '--json'], { homeDir: tempRoot })
      await executeConversationsCommand(['collapse-all', '--json'], { homeDir: tempRoot })
      doc = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      if (doc.status === 'loaded') {
        const val = doc.snapshot.value as Record<string, unknown>
        assert.equal(val.defaultCollapsed, true)
        assert.equal((val.groups as Array<Record<string, unknown>>)[0]!.collapsed, true)
      }
      await executeConversationsCommand(['expand-all', '--json'], { homeDir: tempRoot })
      doc = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      if (doc.status === 'loaded') {
        const val = doc.snapshot.value as Record<string, unknown>
        assert.equal(val.defaultCollapsed, undefined)
        assert.equal((val.groups as Array<Record<string, unknown>>)[0]!.collapsed, false)
      }

      // reorder: explicit sequence + directional moves + replace
      const r1 = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', 's1', 's2', 's3', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(r1.order, ['["openai","s1"]', '["openai","s2"]', '["openai","s3"]'])
      const rUp = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', 's2', '--up', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rUp.order, ['["openai","s2"]', '["openai","s1"]', '["openai","s3"]'])
      const rDown = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', 's2', '--down', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rDown.order, ['["openai","s1"]', '["openai","s2"]', '["openai","s3"]'])
      const rTop = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', 's3', '--top', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rTop.order, ['["openai","s3"]', '["openai","s1"]', '["openai","s2"]'])
      const rBot = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', 's3', '--bottom', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rBot.order, ['["openai","s1"]', '["openai","s2"]', '["openai","s3"]'])
      const rRep = JSON.parse(
        (await executeConversationsCommand(
          ['reorder', '--section', 'custom:grp-a', '["openai","s3"]', 'openai::s1', '--replace', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rRep.order, ['["openai","s3"]', '["openai","s1"]'])

      // reorder-sections: explicit order, directional moves, replace, mode isolation, __pinned__ guard, group delete pruning
      const rs1 = JSON.parse(
        (await executeConversationsCommand(
          ['reorder-sections', '--mode', 'custom', 'custom:grp-a', 'native-group:game', 'custom:', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(rs1.mode, 'custom')
      assert.deepEqual(rs1.order, ['custom:grp-a', 'native-group:game', 'custom:'])
      const rsUp = JSON.parse(
        (await executeConversationsCommand(
          ['reorder-sections', 'native-group:game', '--up', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rsUp.order, ['native-group:game', 'custom:grp-a', 'custom:'])
      const rsBot = JSON.parse(
        (await executeConversationsCommand(
          ['reorder-sections', 'native-group:game', '--bottom', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.deepEqual(rsBot.order, ['custom:grp-a', 'custom:', 'native-group:game'])
      const rsRep = JSON.parse(
        (await executeConversationsCommand(
          ['reorder-sections', '--mode', 'project', 'project:b', 'project:a', '--replace', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(rsRep.mode, 'project')
      assert.deepEqual(rsRep.order, ['project:b', 'project:a'])
      await assert.rejects(
        executeConversationsCommand(['reorder-sections', '__pinned__', '--top', '--json'], { homeDir: tempRoot }),
        /cannot be reordered/i,
      )
      await assert.rejects(
        executeConversationsCommand(['reorder-sections', '--mode', 'invalid', 'custom:', '--json'], {
          homeDir: tempRoot,
        }),
        /Invalid group mode/i,
      )

      // local archive / archived list / status archivedCount / restore
      const arch = JSON.parse(
        (await executeConversationsCommand(
          ['archive', 's1', '--title', 'Done chat', '--cwd', '/tmp/demo', '--json'],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(arch.localOnly, true)
      assert.deepEqual(arch.archivedKeys, ['["openai","s1"]'])
      const archList = JSON.parse(
        (await executeConversationsCommand(['archived', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(archList.count, 1)
      assert.equal(archList.archived[0].title, 'Done chat')
      assert.equal(archList.archived[0].localOnly, true)
      const st = JSON.parse((await executeConversationsCommand(['status', '--json'], { homeDir: tempRoot })).output)
      assert.equal(st.archivedCount, 1)

      const rest = JSON.parse(
        (await executeConversationsCommand(['restore', 's1', '--json'], { homeDir: tempRoot })).output,
      )
      assert.deepEqual(rest.restoredKeys, ['["openai","s1"]'])
      const archAfter = JSON.parse(
        (await executeConversationsCommand(['archived', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(archAfter.count, 0)

      // group delete prunes deleted custom section from sectionOrder.custom without touching other modes
      await executeConversationsCommand(['group', 'delete', 'grp-a', '--json'], { homeDir: tempRoot })
      doc = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
      if (doc.status === 'loaded') {
        const so = (doc.snapshot.value as Record<string, unknown>).sectionOrder as Record<string, string[]>
        assert.deepEqual(so.custom, ['custom:', 'native-group:game'])
        assert.deepEqual(so.project, ['project:b', 'project:a'])
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('supports global and scoped activity recency rules and rejects invalid inputs', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-conv-activity-'))
    try {
      assert.equal(MAX_ACTIVITY_RULE_DAYS, 3650)
      assert.ok(SIDEBAR_RULE_TARGETS.includes('activity'))
      assert.ok(SIDEBAR_RULE_MATCHES.includes('within_days'))
      assert.ok(SIDEBAR_RULE_MATCHES.includes('older_than_days'))
      assert.equal(isActivityRuleMatch('within_days'), true)
      assert.equal(isActivityRuleMatch('older_than_days'), true)
      assert.equal(isActivityRuleMatch('contains'), false)
      assert.equal(parseActivityRuleDays('1'), 1)
      assert.equal(parseActivityRuleDays('3650'), 3650)
      assert.equal(parseActivityRuleDays(' 7 '), 7)
      for (const badDays of ['0', '07', '-1', 'abc', '9999', '3.5', '7d', '']) {
        assert.equal(parseActivityRuleDays(badDays), undefined, `expected "${badDays}" to be rejected`)
      }

      // Valid global & scoped activity rules across within_days / older_than_days / only / subgroup / hide
      const globalWithinOnly = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--global',
            '--target',
            'activity',
            '--match',
            'within_days',
            '--pattern',
            '7',
            '--action',
            'only',
            '--id',
            'act-global-only',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(globalWithinOnly.rule.scope, GLOBAL_RULES_SCOPE)
      assert.equal(globalWithinOnly.rule.target, 'activity')
      assert.equal(globalWithinOnly.rule.match, 'within_days')
      assert.equal(globalWithinOnly.rule.pattern, '7')
      assert.equal(globalWithinOnly.rule.action, 'only')

      const scopedWithinOnly = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--scope',
            'custom:grp-work',
            '--target',
            'activity',
            '--match',
            'within_days',
            '--pattern',
            '3',
            '--action',
            'only',
            '--id',
            'act-scoped-only',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(scopedWithinOnly.rule.scope, 'custom:grp-work')
      assert.equal(scopedWithinOnly.rule.action, 'only')
      assert.equal(scopedWithinOnly.rule.pattern, '3')

      const scopedOlderSubgroup = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--section',
            'custom:grp-work',
            '--target',
            'activity',
            '--match',
            'older_than_days',
            '--pattern',
            '14',
            '--action',
            'subgroup',
            '--id',
            'act-scoped-subgroup',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(scopedOlderSubgroup.rule.match, 'older_than_days')
      assert.equal(scopedOlderSubgroup.rule.action, 'subgroup')

      const globalOlderHide = JSON.parse(
        (await executeConversationsCommand(
          [
            'rules',
            'add',
            '--global',
            '--target',
            'activity',
            '--match',
            'older_than_days',
            '--pattern',
            '30',
            '--action',
            'hide',
            '--id',
            'act-global-hide',
            '--json',
          ],
          { homeDir: tempRoot },
        )).output,
      )
      assert.equal(globalOlderHide.rule.match, 'older_than_days')
      assert.equal(globalOlderHide.rule.action, 'hide')
      assert.equal(globalOlderHide.rule.pattern, '30')

      // Invalid day values rejected
      for (const badDays of ['0', '-1', 'abc', '9999']) {
        await assert.rejects(
          () =>
            executeConversationsCommand(
              [
                'rules',
                'add',
                '--global',
                '--target',
                'activity',
                '--match',
                'within_days',
                '--pattern',
                badDays,
              ],
              { homeDir: tempRoot },
            ),
          CordisXConversationsCommandError,
        )
        assert.equal(
          normalizeSidebarRule({
            id: 'bad',
            enabled: true,
            scope: GLOBAL_RULES_SCOPE,
            target: 'activity',
            match: 'within_days',
            pattern: badDays,
            action: 'only',
          }),
          undefined,
        )
      }

      // Wrong match on activity rejected
      for (const badMatch of ['contains', 'prefix', 'exact', 'regex', 'remote', 'local']) {
        await assert.rejects(
          () =>
            executeConversationsCommand(
              [
                'rules',
                'add',
                '--global',
                '--target',
                'activity',
                '--match',
                badMatch,
                '--pattern',
                '7',
              ],
              { homeDir: tempRoot },
            ),
          CordisXConversationsCommandError,
        )
      }

      // Activity match on non-activity target rejected
      for (const badMatch of ['within_days', 'older_than_days']) {
        await assert.rejects(
          () =>
            executeConversationsCommand(
              [
                'rules',
                'add',
                '--section',
                'custom:grp-work',
                '--target',
                'title',
                '--match',
                badMatch,
                '--pattern',
                '7',
              ],
              { homeDir: tempRoot },
            ),
          CordisXConversationsCommandError,
        )
        assert.equal(
          validateSidebarRule({
            scope: GLOBAL_RULES_SCOPE,
            target: 'title',
            match: badMatch as 'within_days' | 'older_than_days',
            pattern: '7',
            action: 'hide',
          }).valid,
          false,
        )
        assert.equal(
          normalizeSidebarRule({
            id: 'bad-target',
            enabled: true,
            scope: GLOBAL_RULES_SCOPE,
            target: 'title',
            match: badMatch,
            pattern: '7',
            action: 'hide',
          }),
          undefined,
        )
      }

      const listed = JSON.parse(
        (await executeConversationsCommand(['rules', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(listed.rules.length, 4)

      // Leading-zero integer rejected (strict /^[1-9]\d*$/u parity with plugin-engine)
      assert.equal(
        normalizeSidebarRule({
          id: 'act-leading-zero',
          enabled: true,
          scope: 'custom:grp-work',
          target: 'activity',
          match: 'within_days',
          pattern: '07',
          action: 'only',
        }),
        undefined,
      )

      // Switching rules mode preserves explicit action on global activity rules
      await executeConversationsCommand(['rules', 'mode', 'whitelist', '--json'], { homeDir: tempRoot })
      const afterWhitelist = JSON.parse(
        (await executeConversationsCommand(['rules', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(
        afterWhitelist.rules.find((r: { id: string }) => r.id === 'act-global-hide').action,
        'hide',
      )
      assert.equal(
        afterWhitelist.rules.find((r: { id: string }) => r.id === 'act-global-only').action,
        'only',
      )
      await executeConversationsCommand(['rules', 'mode', 'blacklist', '--json'], { homeDir: tempRoot })
      const afterBlacklist = JSON.parse(
        (await executeConversationsCommand(['rules', 'list', '--json'], { homeDir: tempRoot })).output,
      )
      assert.equal(
        afterBlacklist.rules.find((r: { id: string }) => r.id === 'act-global-only').action,
        'only',
      )
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
