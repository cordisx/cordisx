import { describe, expect, it } from 'vitest'
import { parseAgySubcommand } from '../packages/cli/src/cli/agy-provider-command.js'
import { HELP } from '../packages/cli/src/cli/help.js'
import { CordisXCliParseError, parseCordisXCli } from '../packages/cli/src/cli/parse.js'

describe('parseCordisXCli', () => {
  it('keeps profile shortcut maintenance separate from launch and app update', () => {
    expect(parseCordisXCli(['app', 'refresh-shortcut', 'codex', 'work', '--json'])).toEqual({
      action: 'app',
      subcommand: 'refresh-shortcut',
      app: 'codex',
      profile: 'work',
      json: true,
    })
    expect(parseCordisXCli(['app', 'refresh-shortcut', '--previous', '--json'])).toMatchObject({
      restorePrevious: true,
    })
    expect(parseCordisXCli(['app', 'refresh-shortcut', '--help'])).toEqual({ action: 'help' })
    for (const option of ['--debug-port', '--attach', '--provider', '../other', '--']) {
      expect(() => parseCordisXCli(['app', 'refresh-shortcut', option])).toThrow()
    }
  })

  it('accepts a conversation filter only for non-following App or service logs', () => {
    expect(parseCordisXCli(['logs', '--thread', 'thread-id', '--json'])).toMatchObject({
      action: 'logs',
      thread: 'thread-id',
      options: { json: true },
    })
    expect(() => parseCordisXCli(['start', '--thread', 'thread-id'])).toThrow('--thread supports cordisx logs')
    expect(() => parseCordisXCli(['logs', '--thread', 'thread-id', '--follow'])).toThrow(
      '--thread supports cordisx logs',
    )
    expect(parseCordisXCli(['logs', '--mode', 'service', '--thread', 'thread-id'])).toMatchObject({
      action: 'logs',
      mode: 'service',
      thread: 'thread-id',
    })
    expect(() => parseCordisXCli(['logs', '--thread', 'bad\nthread'])).toThrow('requires a valid ID')
  })
  it('treats -M as --mode while keeping lowercase -m for model selection', () => {
    const args = ['-s', 'aiden', '-m', 'gpt-6.1-sol']
    expect(parseCordisXCli(['start', '-M', 'cli', ...args])).toEqual(
      parseCordisXCli(['start', '--mode', 'cli', ...args]),
    )
    expect(parseCordisXCli(['start', '-M=cli', 'claude-code', ...args])).toEqual(
      parseCordisXCli(['start', '--mode=cli', 'claude-code', ...args]),
    )
    expect(parseCordisXCli(['start', '-M', 'app'])).toEqual(parseCordisXCli(['start']))
    expect(() => parseCordisXCli(['start', '-M', 'cli', '--mode', 'cli'])).toThrow(CordisXCliParseError)
    expect(parseCordisXCli(['start', '--', '-M', 'cli'])).toMatchObject({ action: 'start', hostArgs: ['-M', 'cli'] })
  })
  it('parses service lifecycle without accepting App or terminal arguments', () => {
    for (const action of ['start', 'status', 'logs', 'stop', 'restart']) {
      expect(parseCordisXCli([action, '-M', 'service', 'codex', 'work'])).toMatchObject({
        action,
        mode: 'service',
        profile: 'work',
      })
    }
    for (const args of [['--attach'], ['--debug-port', '9222'], ['--', '--version'], ['-s', 'test', '-m', 'test']]) {
      expect(() => parseCordisXCli(['start', '--mode=service', ...args])).toThrow('does not accept')
    }
  })

  it('selects a client-only restart without passing the mode to the Host', () => {
    for (const option of [['--mode', 'app'], ['--mode=app'], ['-M', 'app'], ['-M=app']]) {
      expect(parseCordisXCli(['restart', ...option, 'codex', 'work', '--json'])).toMatchObject({
        action: 'restart',
        clientOnly: true,
        app: 'codex',
        profile: 'work',
        options: { json: true },
        hostArgs: [],
      })
    }
    expect(parseCordisXCli(['restart'])).not.toHaveProperty('clientOnly')
    expect(parseCordisXCli(['start', '--mode', 'app'])).not.toHaveProperty('clientOnly')
    expect(() => parseCordisXCli(['status', '--mode', 'app'])).toThrow('restart --mode app')
  })

  it('describes all three restart scopes in help', () => {
    expect(HELP).toContain('cordisx restart                 Restart the Codex App and its service together')
    expect(HELP).toContain('cordisx restart --mode app      Restart only the App')
    expect(HELP).toContain('cordisx restart --mode service  Restart the service only')
  })

  it.each([
    ['restart', '--dry-run'],
    ['restart', '--mode', 'app', '--dry-run'],
    ['stop', '--dry-run'],
  ])('rejects dry-run for lifecycle mutations: %s', (...args) => {
    expect(() => parseCordisXCli(args)).toThrow('--dry-run does not support restart or stop')
  })

  it('unifies app and terminal launch without passing mode to the native client', () => {
    expect(parseCordisXCli(['start', '-s', 'aiden', '-m', 'gpt-6.1-sol'])).toMatchObject({
      action: 'start',
      options: { service: 'aiden', model: 'gpt-6.1-sol' },
      hostArgs: [],
    })
    expect(parseCordisXCli(['start', '--mode', 'cli', '-s', 'aiden', '-m', 'gpt-6.1-sol', '--', 'exec', 'hello']))
      .toMatchObject({
        action: 'terminal',
        service: 'aiden',
        model: 'gpt-6.1-sol',
        codexArgs: ['exec', 'hello'],
      })
    expect(parseCordisXCli(['start', '--mode=cli', 'claude-code', '-s', 'aiden', '-m', 'gpt-6.1-sol'])).toMatchObject({
      action: 'terminal',
      client: 'claude-code',
      service: 'aiden',
      model: 'gpt-6.1-sol',
    })
    expect(parseCordisXCli(['start', '--mode', 'app'])).toEqual(parseCordisXCli(['start']))
    for (
      const args of [['stop', '--mode', 'cli'], ['start', '--mode', 'unknown'], [
        'start',
        '-s',
        'a',
        '--service',
        'b',
        '-m',
        'm',
      ], ['start', '--mode', 'cli', 'claude']]
    ) {
      expect(() => parseCordisXCli(args)).toThrow(CordisXCliParseError)
    }
  })
  it('parses the bare command as the default background start without inventing an app or profile', () => {
    expect(parseCordisXCli([])).toEqual({
      action: 'start',
      options: {
        attach: false,
        system: false,
        isolated: false,
        onlineDevtools: false,
        dryRun: false,
        json: false,
      },
      hostArgs: [],
    })
  })

  it('parses an app, profile, data mode, and the preserved launcher options', () => {
    expect(parseCordisXCli([
      'codex',
      'work',
      '--data',
      'host-isolated',
      '--profile-dir=/profiles/work',
      '--executable',
      '/Applications/ChatGPT.app',
      '--debug-port',
      '43123',
      '--online-devtools',
      '--dry-run',
    ])).toEqual({
      action: 'start',
      app: 'codex',
      profile: 'work',
      dataMode: 'host-isolated',
      options: {
        attach: false,
        system: false,
        isolated: false,
        profileDir: '/profiles/work',
        executable: '/Applications/ChatGPT.app',
        debugPort: 43123,
        onlineDevtools: true,
        dryRun: true,
        json: false,
      },
      hostArgs: [],
    })
  })

  it('keeps every token after -- unchanged for the host', () => {
    expect(parseCordisXCli([
      'codex',
      '--',
      '--config',
      'host.json',
      '--',
      '-x',
    ])).toMatchObject({
      action: 'start',
      app: 'codex',
      options: { attach: false },
      hostArgs: ['--config', 'host.json', '--', '-x'],
    })
  })

  it.each(['setup', 'config', 'doctor'] as const)('parses %s as a command action', action => {
    expect(parseCordisXCli([action])).toEqual({ action })
  })

  it('reserves app for the native launcher while preserving an explicit host app named app', () => {
    expect(parseCordisXCli(['app'])).toEqual({ action: 'app' })
    expect(parseCordisXCli(['app', 'check'])).toEqual({ action: 'app', subcommand: 'check' })
    expect(parseCordisXCli(['app', 'update'])).toEqual({ action: 'app', subcommand: 'update' })
    expect(parseCordisXCli(['start', 'app'])).toMatchObject({ action: 'start', app: 'app' })
    for (const args of [['app', 'extra'], ['app', 'check', 'extra'], ['app', '--json'], ['app', '--', 'host-arg']]) {
      expect(() => parseCordisXCli(args)).toThrow(CordisXCliParseError)
    }
  })

  it('parses transient supervisor commands without confusing their app/profile target with a command', () => {
    expect(parseCordisXCli(['status', 'codex', 'work', '--json'])).toMatchObject({
      action: 'status',
      app: 'codex',
      profile: 'work',
      options: { json: true },
    })
    expect(parseCordisXCli(['logs', 'codex', 'work', '--follow'])).toMatchObject({
      action: 'logs',
      app: 'codex',
      profile: 'work',
      follow: true,
    })
    expect(parseCordisXCli(['run', 'codex', 'work'])).toMatchObject({
      action: 'run',
      app: 'codex',
      profile: 'work',
    })
    expect(parseCordisXCli(['restart', 'codex', 'work', '--recover-startup'])).toMatchObject({
      action: 'restart',
      app: 'codex',
      profile: 'work',
      recoverStartup: true,
    })
    expect(() => parseCordisXCli(['status', '--recover-startup'])).toThrow('--recover-startup')
  })

  it('parses bounded local feedback commands separately from launch options', () => {
    expect(
      parseCordisXCli([
        'feedback',
        'collect',
        'codex',
        'work',
        '--recent',
        '--since',
        '15m',
        '--max-bytes',
        '2048',
        '--json',
      ]),
    )
      .toEqual({
        action: 'feedback',
        feedbackAction: 'collect',
        app: 'codex',
        profile: 'work',
        recent: true,
        since: '15m',
        maxBytes: 2048,
        json: true,
      })
    expect(parseCordisXCli(['feedback', 'inspect', '/tmp/bundle', '--json']))
      .toEqual({ action: 'feedback', feedbackAction: 'inspect', input: '/tmp/bundle', json: true })
    expect(parseCordisXCli(['feedback', 'export', '/tmp/bundle', '--output', '/tmp/bundle.zip']))
      .toEqual({
        action: 'feedback',
        feedbackAction: 'export',
        input: '/tmp/bundle',
        output: '/tmp/bundle.zip',
        json: false,
      })
    expect(() => parseCordisXCli(['feedback', 'collect', '--from', '2026-09-21T00:00:00Z', '--since', '15m']))
      .toThrow('--from and --since cannot be combined')
    expect(() => parseCordisXCli(['feedback', 'inspect', '/tmp/bundle', '--recent']))
      .toThrow('selection options are only valid with feedback collect')
  })

  it('parses dev with one plugin path and preserved launcher options', () => {
    expect(parseCordisXCli([
      'dev',
      './plugins/demo.ts',
      '--system',
      '--',
      '--host-flag',
    ])).toEqual({
      action: 'dev',
      pluginPath: './plugins/demo.ts',
      options: {
        attach: false,
        system: true,
        isolated: false,
        onlineDevtools: false,
        dryRun: false,
        json: false,
      },
      hostArgs: ['--host-flag'],
    })
  })

  it('parses dev without an explicit path so project config discovery can run', () => {
    expect(parseCordisXCli(['dev'])).toEqual({
      action: 'dev',
      options: {
        attach: false,
        system: false,
        isolated: false,
        onlineDevtools: false,
        dryRun: false,
        json: false,
      },
      hostArgs: [],
    })
  })

  it('requires an explicitly selected development file for configuration writes', () => {
    expect(parseCordisXCli(['dev', '--config', './composition.json', '--write-config', '--attach']))
      .toMatchObject({ action: 'dev', configPath: './composition.json', options: { writeConfig: true } })
    for (
      const args of [
        ['dev', '--write-config'],
        ['dev', './plugin.ts', '--write-config'],
        ['--write-config'],
        ['setup', '--write-config'],
        ['config', '--write-config'],
        ['doctor', '--write-config'],
      ]
    ) expect(() => parseCordisXCli(args)).toThrow('--write-config')
    expect(parseCordisXCli(['dev', '--', '--write-config'])).toMatchObject({
      options: { dryRun: false },
      hostArgs: ['--write-config'],
    })
  })

  it('parses a development composition file without mixing it with a plugin path', () => {
    expect(parseCordisXCli(['dev', '--config', './cordisx.config.json'])).toMatchObject({
      action: 'dev',
      configPath: './cordisx.config.json',
    })
    expect(() => parseCordisXCli(['dev', './plugin.ts', '--config', './cordisx.config.json']))
      .toThrow('cordisx dev accepts either a plugin path or --config, not both')
    expect(() => parseCordisXCli(['dev', '--data', 'host-isolated']))
      .toThrow('--data is not valid with cordisx dev')
  })

  it.each(
    [
      [['--help'], { action: 'help' }],
      [['-h'], { action: 'help' }],
      [['help'], { action: 'help' }],
      [['codex', '--help'], { action: 'help' }],
    ] as const,
  )('returns help as an action for %j', (argv, expected) => {
    expect(parseCordisXCli(argv)).toEqual(expected)
  })

  it('rejects --config outside dev instead of loading a project config for ordinary launch', () => {
    expect(() => parseCordisXCli(['codex', '--config', './local.json'])).toThrowError(
      expect.objectContaining({
        code: 'unsupported-option',
        message: '--config is only valid with cordisx dev',
      }),
    )
    expect(() => parseCordisXCli(['setup', '-c', './local.json'])).toThrowError(
      '--config is only valid with cordisx dev',
    )
  })

  it('rejects a third launch positional and a second dev positional', () => {
    expect(() => parseCordisXCli(['codex', 'work', 'extra'])).toThrowError(
      'cordisx start accepts at most two positional arguments: [app] [profile]',
    )
    expect(() => parseCordisXCli(['dev', './one', './two'])).toThrowError(
      'cordisx dev accepts at most one plugin path',
    )
  })

  it('rejects positionals and host arguments on non-launch commands', () => {
    expect(() => parseCordisXCli(['doctor', 'codex'])).toThrowError(
      'cordisx doctor does not accept positional arguments',
    )
    expect(() => parseCordisXCli(['setup', '--', '--host-flag'])).toThrowError(
      'cordisx setup does not accept host arguments after --',
    )
  })

  it('reports unknown and duplicate CordisX options explicitly', () => {
    expect(() => parseCordisXCli(['--wat'])).toThrowError(
      expect.objectContaining({ code: 'unknown-option', message: 'unknown CordisX option: --wat' }),
    )
    expect(() => parseCordisXCli(['--dry-run', '--dry-run'])).toThrowError(
      expect.objectContaining({ code: 'duplicate-option' }),
    )
  })

  it('reports missing and invalid values without consuming another option', () => {
    expect(() => parseCordisXCli(['--data', '--dry-run'])).toThrowError(
      expect.objectContaining({ code: 'missing-option-value', message: '--data requires a value' }),
    )
    expect(() => parseCordisXCli(['--data', 'private'])).toThrowError(
      '--data must be either "shared" or "host-isolated"',
    )
    expect(() => parseCordisXCli(['--debug-port', '80'])).toThrowError(
      '--debug-port must be an integer between 1024 and 65535',
    )
  })

  it('preserves the legacy launcher incompatibility errors', () => {
    expect(() => parseCordisXCli(['--system', '--isolated'])).toThrowError(
      '--system and --isolated cannot be used together',
    )
    expect(() => parseCordisXCli(['--attach', '--profile-dir', '/tmp/profile'])).toThrowError(
      '--attach cannot be combined with --isolated or --profile-dir',
    )
    expect(() => parseCordisXCli(['--attach', '--system'])).toThrowError(
      '--attach and --system cannot be used together',
    )
    expect(() => parseCordisXCli(['--system', '--profile-dir', '/tmp/profile'])).toThrowError(
      '--system and --profile-dir cannot be used together',
    )
    expect(() => parseCordisXCli(['codex', '--system', '--online-devtools'])).toThrowError(
      '--online-devtools is only valid with an independent Chromium profile',
    )
    expect(() => parseCordisXCli(['dev', '--system', '--online-devtools'])).toThrowError(
      '--online-devtools is only valid with an independent Chromium profile',
    )
    expect(() => parseCordisXCli(['codex', '--isolated'])).toThrowError(
      '--isolated is only valid with cordisx dev; use --data host-isolated for a separate Host root',
    )
    expect(parseCordisXCli(['dev', '--isolated', '--dry-run'])).toMatchObject({
      action: 'dev',
      options: { isolated: true },
    })
    expect(() => parseCordisXCli(['codex', 'work', '--attach'])).toThrowError(
      '--attach cannot select a named profile',
    )
    expect(() => parseCordisXCli(['codex', '--attach', '--data', 'shared'])).toThrowError(
      '--attach cannot override a host-data profile',
    )
    expect(() => parseCordisXCli(['codex', '--attach', '--executable', '/tmp/host'])).toThrowError(
      '--executable is not valid with --attach because no host is launched',
    )
    expect(() => parseCordisXCli(['codex', '--attach', '--online-devtools'])).toThrowError(
      '--online-devtools is not valid with --attach because the endpoint already exists',
    )
    expect(() => parseCordisXCli(['codex', '--attach', '--', '--host-flag'])).toThrowError(
      '--attach does not launch a host and cannot accept host arguments',
    )
  })

  it('enforces the portable named-profile grammar', () => {
    expect(() => parseCordisXCli(['codex', '../escape'])).toThrowError(
      'profile must match [a-z0-9][a-z0-9._-]{0,63}',
    )
    expect(() => parseCordisXCli(['codex', 'Work'])).toThrowError(CordisXCliParseError)
    expect(() => parseCordisXCli(['../codex'])).toThrow(
      'app must match [a-z0-9][a-z0-9._-]{0,63}',
    )
  })

  it('parses managed agy lifecycle, agy provider hot-switch, and agy mcp-serve commands', () => {
    expect(parseCordisXCli(['start', 'agy', 'work', '--service', 'aiden', '--model', 'gpt-5.4', '--json']))
      .toMatchObject({
        action: 'start',
        app: 'agy',
        profile: 'work',
        options: { service: 'aiden', model: 'gpt-5.4', json: true },
      })
    expect(parseCordisXCli(['status', 'agy', '--json'])).toMatchObject({
      action: 'status',
      app: 'agy',
      options: { json: true },
    })
    expect(parseCordisXCli(['stop', 'agy', 'default', '--json'])).toMatchObject({
      action: 'stop',
      app: 'agy',
      profile: 'default',
      options: { json: true },
    })
    expect(parseCordisXCli(['restart', 'agy', 'default'])).toMatchObject({
      action: 'restart',
      app: 'agy',
      profile: 'default',
    })
    expect(parseCordisXCli(['agy', 'work'])).toMatchObject({
      action: 'start',
      app: 'agy',
      profile: 'work',
    })
    expect(parseAgySubcommand(['provider', 'get', '--profile', 'work', '--json'])).toEqual({
      kind: 'provider-get',
      profileId: 'work',
      json: true,
    })
    expect(parseAgySubcommand(['provider', 'list'])).toEqual({
      kind: 'provider-list',
      profileId: 'default',
      json: false,
    })
    expect(
      parseAgySubcommand(['provider', 'set', '--service', 'fm-ark', '--model', 'glm-5.1', '--json']),
    ).toEqual({
      kind: 'provider-set',
      profileId: 'default',
      serviceId: 'fm-ark',
      modelId: 'glm-5.1',
      json: true,
    })
    expect(parseAgySubcommand(['mcp-serve', '--profile', 'default'])).toEqual({
      kind: 'mcp-serve',
      profileId: 'default',
      json: false,
    })
    expect(() => parseAgySubcommand(['provider', 'set'])).toThrow('--service')
    expect(() => parseAgySubcommand(['provider', 'get', '--service', 'aiden'])).toThrow('unknown cordisx agy option')
  })
})
