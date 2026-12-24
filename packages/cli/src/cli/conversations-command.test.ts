import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { OwnerDocumentStore } from '../launcher/owner-document-store.js'
import { reconcilePluginSkills } from '../launcher/plugin-skills.js'
import { CordisXConversationsCommandError, executeConversationsCommand } from './conversations-command.js'
import {
  CONVERSATIONS_DEFAULT_SOURCE,
  CONVERSATIONS_ORG_DOC_ID,
  CONVERSATIONS_PLUGIN_ID,
} from './conversations-org-rules.js'

test('cordisx conversations CLI manages hide flags and per-group rules while preserving unknown fields', async () => {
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
      },
    })

    // status
    const status1 = JSON.parse((await executeConversationsCommand(['status', '--json'], { homeDir: tempRoot })).output)
    assert.equal(status1.revision, 1)
    assert.equal(status1.manuallyHiddenCount, 0)
    assert.equal(status1.totalRules, 0)

    // sections
    const sections = JSON.parse(
      (await executeConversationsCommand(['sections', '--json'], { homeDir: tempRoot })).output,
    )
    assert.ok(sections.sections.some((s: { id: string }) => s.id === '__pinned__'))
    assert.ok(sections.sections.some((s: { id: string }) => s.id === 'custom:grp-work'))
    assert.ok(sections.sections.some((s: { id: string }) => s.id === 'custom:'))

    // hide by bare remoteSessionId
    const hideOut = JSON.parse(
      (await executeConversationsCommand(['hide', 'sess-1', '--json'], { homeDir: tempRoot })).output,
    )
    assert.equal(hideOut.ok, true)
    assert.equal(hideOut.sessionKey, 'openai::sess-1')
    assert.equal(hideOut.hidden, true)

    // unhide with --override (sets hidden=false)
    const unhideOverride = JSON.parse(
      (await executeConversationsCommand(['unhide', 'openai::sess-1', '--override', '--json'], { homeDir: tempRoot }))
        .output,
    )
    assert.equal(unhideOverride.hidden, false)

    // rules add (device remote)
    const addRemote = JSON.parse(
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
          '--id',
          'r-remote',
          '--json',
        ],
        { homeDir: tempRoot },
      )).output,
    )
    assert.equal(addRemote.ok, true)
    assert.equal(addRemote.rule.id, 'r-remote')
    assert.equal(addRemote.rule.pattern, '')

    // rules add (device exact yijie-mac)
    await executeConversationsCommand(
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
        '--id',
        'r-yijie',
        '--json',
      ],
      { homeDir: tempRoot },
    )

    // rules disable & enable
    const disabled = JSON.parse(
      (await executeConversationsCommand(
        ['rules', 'disable', '--section', '__pinned__', '--id', 'r-remote', '--json'],
        { homeDir: tempRoot },
      )).output,
    )
    assert.equal(disabled.rule.enabled, false)

    // rules list
    const listed = JSON.parse(
      (await executeConversationsCommand(['rules', 'list', '--section', '__pinned__', '--json'], { homeDir: tempRoot }))
        .output,
    )
    assert.equal(listed.sectionHideRules.__pinned__.length, 2)

    // invalid regex rejected
    await assert.rejects(
      () =>
        executeConversationsCommand(
          ['rules', 'add', '--section', 'custom:', '--target', 'title', '--match', 'regex', '--pattern', '[bad'],
          { homeDir: tempRoot },
        ),
      CordisXConversationsCommandError,
    )

    // invalid match for non-device target rejected
    await assert.rejects(
      () =>
        executeConversationsCommand(
          ['rules', 'add', '--section', 'custom:', '--target', 'title', '--match', 'remote'],
          { homeDir: tempRoot },
        ),
      CordisXConversationsCommandError,
    )

    // rules remove & clear
    await executeConversationsCommand(
      ['rules', 'remove', '--section', '__pinned__', '--id', 'r-yijie', '--json'],
      { homeDir: tempRoot },
    )
    const cleared = JSON.parse(
      (await executeConversationsCommand(['rules', 'clear', '--section', '__pinned__', '--json'], {
        homeDir: tempRoot,
      }))
        .output,
    )
    assert.equal(cleared.removedCount, 1)

    // Verify unknown fields preserved intact
    const loaded = await store.load(scope, CONVERSATIONS_ORG_DOC_ID)
    assert.equal(loaded.status, 'loaded')
    const val = loaded.snapshot.value as Record<string, unknown>
    assert.equal(val.futureField, 'preserve-me')
    assert.equal((val.groups as Array<Record<string, unknown>>)[0]!.groupExtra, 42)
    assert.equal(((val.sessions as Record<string, Record<string, unknown>>)['openai::sess-1']!).sessionExtra, 'keep')
    assert.equal(val.sectionHideRules, undefined)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('reconcilePluginSkills discovers and installs conversations plugin skill', async () => {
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
      '---\nname: conversations\ndescription: Manage Conversations sidebar hiding and per-group rules.\n---\n# Conversations\n',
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
