import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { prepareAgyDesktopShell } from '../packages/cli/src/cli/agy-desktop-shell.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it.skipIf(process.platform === 'win32')(
  'prevents shell output and multiline values from replacing a selected gateway',
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-shell-'))
    roots.push(root)
    const shell = path.join(root, 'fake-shell')
    await writeFile(
      shell,
      [
        '#!/bin/sh',
        'export AGY_LLM_GATEWAY_URL=https://stale.example',
        'export AGY_LLM_GATEWAY_MODELS=stale-model',
        'export HTTPS_PROXY=http://127.0.0.1:3128',
        "export MULTILINE='ordinary",
        "AGY_LLM_GATEWAY_URL=https://injected.example'",
        'exec /bin/sh "$@"',
      ].join('\n'),
      { mode: 0o700 },
    )
    const env = await prepareAgyDesktopShell(
      {
        HOME: root,
        PATH: '/usr/bin:/bin',
        SHELL: shell,
        AGY_LLM_GATEWAY_URL: 'https://selected.example',
        AGY_LLM_GATEWAY_API_KEY: 'SELECTED_KEY',
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      },
      root,
      root,
    )
    expect(env.AGY_LLM_GATEWAY_URL).toBe('https://selected.example')
    expect(env.AGY_LLM_GATEWAY_API_KEY).toBe('SELECTED_KEY')
    expect(env.AGY_LLM_GATEWAY_MODELS).toBeUndefined()
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128')
    expect(env.MULTILINE).toContain('AGY_LLM_GATEWAY_URL=https://injected.example')
    const command = 'echo -n "_AGY_SHELL_ENV_DELIMITER_"; /usr/bin/env; echo -n "_AGY_SHELL_ENV_DELIMITER_"; exit'
    const result = await promisify(execFile)(env.SHELL!, ['-ilc', command], {
      cwd: root,
      env: { ...env, ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1' },
    })
    expect(result.stdout).toContain(`SHELL=${shell}`)
    expect(result.stdout).toMatch(/^_AGY_SHELL_ENV_DELIMITER_.*\n_AGY_SHELL_ENV_DELIMITER_$/us)
    expect(result.stdout).not.toContain('AGY_LLM_GATEWAY_')
    expect(result.stdout).not.toContain('SELECTED_KEY')
  },
)

it.skipIf(process.platform === 'win32' || !existsSync('/bin/zsh'))(
  'retains login-shell tools and proxy while pinning the selected gateway',
  async () => {
    await access('/bin/zsh')
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-shell-'))
    roots.push(root)
    const rc = [
      'export AGY_LLM_GATEWAY_URL=https://stale.example',
      'export AGY_LLM_GATEWAY_API_KEY=STALE_KEY',
      'export AGY_LLM_GATEWAY_MODELS=stale-model',
      'export AGY_LLM_GATEWAY_HEADERS=stale-header',
      'export GOOGLE_GEMINI_BASE_URL=https://stale.example',
      'export HTTPS_PROXY=http://127.0.0.1:3128',
      'export CORDISX_TEST_SHELL_LOADED=yes',
    ].join('\n')
    await writeFile(path.join(root, '.zshrc'), rc)
    const selected = {
      HOME: root,
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/zsh',
      AGY_LLM_GATEWAY_URL: 'https://selected.example',
      AGY_LLM_GATEWAY_API_KEY: 'SELECTED_KEY',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      AGY_LLM_GATEWAY_MODELS: 'selected-model',
    }
    const env = await prepareAgyDesktopShell(selected, root, root)
    expect(env).toMatchObject({
      AGY_LLM_GATEWAY_URL: selected.AGY_LLM_GATEWAY_URL,
      AGY_LLM_GATEWAY_API_KEY: selected.AGY_LLM_GATEWAY_API_KEY,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: selected.AGY_LLM_GATEWAY_WIRE_PROTOCOL,
      AGY_LLM_GATEWAY_MODELS: selected.AGY_LLM_GATEWAY_MODELS,
      SHELL: expect.stringContaining('agy-desktop-shell'),
      CORDISX_AGY_ORIGINAL_SHELL: '/bin/zsh',
      HTTPS_PROXY: 'http://127.0.0.1:3128',
      CORDISX_TEST_SHELL_LOADED: 'yes',
    })
    expect(env.PATH).toContain('/usr/bin')
    expect(env).not.toHaveProperty('AGY_LLM_GATEWAY_HEADERS')
    expect(env).not.toHaveProperty('GOOGLE_GEMINI_BASE_URL')
    const shim = env.SHELL!
    const command = 'echo -n "_AGY_SHELL_ENV_DELIMITER_"; /usr/bin/env; echo -n "_AGY_SHELL_ENV_DELIMITER_"; exit'
    const result = await promisify(execFile)(shim, ['-ilc', command], {
      cwd: root,
      env: { ...env, ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1' },
    })
    expect(result.stdout).toContain('SHELL=/bin/zsh')
    expect(result.stdout).toMatch(/^_AGY_SHELL_ENV_DELIMITER_.*\n_AGY_SHELL_ENV_DELIMITER_$/us)
    expect(result.stdout).not.toContain('AGY_LLM_GATEWAY_')
    expect(result.stdout).not.toContain('SELECTED_KEY')
    expect(await readFile(path.join(root, '.zshrc'), 'utf8')).toBe(rc)
  },
)

it.skipIf(process.platform === 'win32' || !existsSync('/bin/zsh'))(
  'does not restore a stale model catalog when the selected service has none',
  async () => {
    await access('/bin/zsh')
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-shell-'))
    roots.push(root)
    await writeFile(path.join(root, '.zshrc'), 'export AGY_LLM_GATEWAY_MODELS=stale-model\n')
    const env = await prepareAgyDesktopShell(
      {
        HOME: root,
        PATH: '/usr/bin:/bin',
        SHELL: '/bin/zsh',
        AGY_LLM_GATEWAY_URL: 'https://selected.example',
        AGY_LLM_GATEWAY_API_KEY: 'SELECTED_KEY',
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      },
      root,
      root,
    )
    expect(env).not.toHaveProperty('AGY_LLM_GATEWAY_MODELS')
  },
)

it.skipIf(process.platform === 'win32' || !existsSync('/bin/zsh'))(
  'preserves loopback CA trust variables and merges NO_PROXY across login-shell capture',
  async () => {
    await access('/bin/zsh')
    const root = await mkdtemp(path.join(os.tmpdir(), 'cx-agy-shell-'))
    roots.push(root)
    await writeFile(
      path.join(root, '.zshrc'),
      [
        'export SSL_CERT_FILE=/stale/cert.pem',
        'export NODE_EXTRA_CA_CERTS=/stale/node-ca.pem',
        'export NO_PROXY=corp.internal',
      ].join('\n'),
    )
    const env = await prepareAgyDesktopShell(
      {
        HOME: root,
        PATH: '/usr/bin:/bin',
        SHELL: '/bin/zsh',
        AGY_LLM_GATEWAY_URL: 'https://127.0.0.1:49999',
        AGY_LLM_GATEWAY_API_KEY: 'LOCAL_GW_TOKEN',
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
        AGY_LLM_GATEWAY_MODELS: 'cordisx/active,fm-ark/glm-5.1',
        AGY_LLM_GATEWAY_CA_CERT: '/managed/ca.pem',
        SSL_CERT_FILE: '/managed/ca-bundle.pem',
        NODE_EXTRA_CA_CERTS: '/managed/ca.pem',
        ANTIGRAVITY_GEMINI_DIR: '/managed/gemini',
        NO_PROXY: 'localhost,127.0.0.1,::1',
        no_proxy: 'localhost,127.0.0.1,::1',
      },
      root,
      root,
    )
    expect(env.AGY_LLM_GATEWAY_CA_CERT).toBe('/managed/ca.pem')
    expect(env.SSL_CERT_FILE).toBe('/managed/ca-bundle.pem')
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/managed/ca.pem')
    expect(env.ANTIGRAVITY_GEMINI_DIR).toBe('/managed/gemini')
    expect(env.NO_PROXY).toContain('corp.internal')
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
  },
)
