import { describe, expect, it, vi } from 'vitest'
import { isolatedCodexEnvironment } from '../packages/cli/src/adapters/codex.js'
import { openManagerBrowser } from '../packages/cli/src/cli/manager-command.js'
import { isHardLinkUnsupportedError } from '../packages/cli/src/launcher/exclusive-file-publish.js'
import {
  kernelOperationLockSupported,
  resolveKernelLockBackend,
} from '../packages/cli/src/launcher/kernel-operation-lock.js'
import {
  environmentGeneratorSupported,
} from '../packages/cli/src/launcher/model-catalog/environment-generator-executor.js'
import { scriptExecutionSupported } from '../packages/cli/src/launcher/model-catalog/script-executor.js'
import {
  type LauncherKeychainBackend,
  LauncherKeychainError,
  LauncherSecretStore,
} from '../packages/cli/src/launcher/secret-store.js'
import { detectLocalMeshCapabilities } from '../packages/cli/src/mesh/identity-store.js'

class MemorySecretBackend implements LauncherKeychainBackend {
  readonly values = new Map<string, string>()
  private key(service: string, account: string): string {
    return `${service}\u0000${account}`
  }
  async read(service: string, account: string): Promise<string> {
    const value = this.values.get(this.key(service, account))
    if (value === undefined) throw new LauncherKeychainError('MISSING')
    return value
  }
  async upsert(service: string, account: string, value: string): Promise<void> {
    this.values.set(this.key(service, account), value)
  }
  async remove(service: string, account: string): Promise<void> {
    this.values.delete(this.key(service, account))
  }
  async status(service: string, account: string): Promise<'set' | 'unset'> {
    return this.values.has(this.key(service, account)) ? 'set' : 'unset'
  }
}

describe('Android/Termux platform support', () => {
  it('supports kernel operation locking on darwin, linux, and android only', () => {
    expect(kernelOperationLockSupported('darwin')).toBe(true)
    expect(kernelOperationLockSupported('linux')).toBe(true)
    expect(kernelOperationLockSupported('android')).toBe(true)
    expect(kernelOperationLockSupported('win32')).toBe(false)
    expect(kernelOperationLockSupported('freebsd')).toBe(false)
  })

  it('resolves flock backend via $PREFIX/bin/flock, /usr/bin/flock, then PATH fallback', () => {
    const termuxPrefix = '/data/data/com.termux/files/usr'
    const termuxFlock = `${termuxPrefix}/bin/flock`
    const flockArgs = ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3']

    expect(resolveKernelLockBackend('darwin', {}, () => false)).toEqual({
      command: '/usr/bin/lockf',
      args: ['-s', '-t', '0', '3'],
    })

    expect(
      resolveKernelLockBackend(
        'android',
        { PREFIX: termuxPrefix },
        candidate => candidate === termuxFlock,
      ),
    ).toEqual({
      command: termuxFlock,
      args: flockArgs,
    })

    expect(
      resolveKernelLockBackend(
        'android',
        { PREFIX: termuxPrefix },
        candidate => candidate === '/usr/bin/flock',
      ),
    ).toEqual({
      command: '/usr/bin/flock',
      args: flockArgs,
    })

    expect(
      resolveKernelLockBackend(
        'android',
        { PREFIX: termuxPrefix },
        () => false,
      ),
    ).toEqual({
      command: 'flock',
      args: flockArgs,
    })

    expect(
      resolveKernelLockBackend(
        'android',
        { PREFIX: 'relative/prefix' },
        candidate => candidate === 'relative/prefix/bin/flock' || candidate === '/usr/bin/flock',
      ),
    ).toEqual({
      command: '/usr/bin/flock',
      args: flockArgs,
    })

    expect(
      resolveKernelLockBackend(
        'linux',
        {},
        candidate => candidate === '/usr/bin/flock',
      ),
    ).toEqual({
      command: '/usr/bin/flock',
      args: flockArgs,
    })

    expect(resolveKernelLockBackend('linux', {}, () => false)).toEqual({
      command: 'flock',
      args: flockArgs,
    })

    expect(() => resolveKernelLockBackend('win32', {}, () => false)).toThrow(
      'CordisX operation locking is unsupported on win32: no kernel lock backend',
    )
  })

  it('uses host-secret file backend semantics on android', async () => {
    const backend = new MemorySecretBackend()
    const store = new LauncherSecretStore({ platform: 'android', backend })
    const capture = store.beginCapture({ profileId: 'phone', connectionId: 'feishu-mobile' })
    const reference = store.referenceFor(capture.captureId)
    expect(reference).toBe('host-secret:channel/phone/feishu-mobile')
    const written = await store.capture({ captureId: capture.captureId, secret: 'mobile-secret' })
    expect(written.state).toBe('set')
    await expect(store.readChannelReference(reference!, 'phone')).resolves.toBe('mobile-secret')
    await expect(store.readChannelReference(reference!, 'other')).rejects.toThrow('CREDENTIAL_UNAVAILABLE')
  })

  it('enables POSIX script/environment generators and XDG env on android', () => {
    expect(scriptExecutionSupported('android')).toBe(true)
    expect(environmentGeneratorSupported('android')).toBe(true)
    expect(isolatedCodexEnvironment('/profiles/work', 'android')).toMatchObject({
      HOME: '/profiles/work/host-home',
      XDG_CONFIG_HOME: '/profiles/work/host-home/.config',
      XDG_DATA_HOME: '/profiles/work/host-home/.local/share',
      XDG_CACHE_HOME: '/profiles/work/host-home/.cache',
      CODEX_HOME: '/profiles/work/codex-home',
    })
  })

  it('opens manager URLs with termux-open-url on android', async () => {
    const launch = vi.fn(async () => undefined)
    await openManagerBrowser('http://127.0.0.1:12345/', 'android', launch)
    expect(launch).toHaveBeenCalledWith('termux-open-url', ['http://127.0.0.1:12345/'])
  })

  it('maps android mesh capabilities onto linux wire OS without changing MeshOs', () => {
    expect(detectLocalMeshCapabilities({ platform: 'android', arch: 'arm64', env: {} })).toMatchObject({
      os: 'linux',
      arch: 'arm64',
      hasDesktopUi: false,
    })
  })

  it('treats SELinux EACCES/EPERM hard-link errors as unsupported only on android', () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    const enotsup = Object.assign(new Error('not supported'), { code: 'ENOTSUP' })
    const eexist = Object.assign(new Error('exists'), { code: 'EEXIST' })

    expect(isHardLinkUnsupportedError(eacces, 'android')).toBe(true)
    expect(isHardLinkUnsupportedError(eperm, 'android')).toBe(true)
    expect(isHardLinkUnsupportedError(eacces, 'linux')).toBe(false)
    expect(isHardLinkUnsupportedError(eperm, 'darwin')).toBe(false)
    expect(isHardLinkUnsupportedError(enotsup, 'linux')).toBe(true)
    expect(isHardLinkUnsupportedError(eexist, 'android')).toBe(false)
  })
})
