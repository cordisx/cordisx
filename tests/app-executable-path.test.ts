import path from 'node:path'
import { expect, it } from 'vitest'
import {
  appExecutablePath,
  capturedAppExecutablePath,
  mergedCapturedAppExecutablePath,
} from '../packages/cli/src/app-launcher/executable-path.js'
import { validAppLauncherRuntime } from '../packages/cli/src/app-launcher/model.js'

it('captures absolute unique directories without relative/current-directory lookup', () => {
  expect(
    capturedAppExecutablePath(
      ['/opt/tools/bin', '', '.', './relative', '/opt/tools/bin', '/usr/bin'].join(path.delimiter),
    ),
  )
    .toBe(['/opt/tools/bin', '/usr/bin'].join(path.delimiter))
})
it('uses captured PATH for Dock, pins the installed Node directory first and retains system tools', () => {
  expect(appExecutablePath('/runtime/bin/node', '/tools/bin', '/wrong/bin').split(path.delimiter))
    .toEqual(['/runtime/bin', '/tools/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
})
it('accepts a maximum-length saved PATH when adding the installed Node and system directories', () => {
  const saved = '/' + 'x'.repeat(32767)
  expect(capturedAppExecutablePath(saved)).toBe(saved)
  expect(appExecutablePath('/runtime/bin/node', saved, undefined).split(path.delimiter))
    .toEqual(['/runtime/bin', saved, '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
})
it('merges only validated unique current and saved command directories', () => {
  expect(mergedCapturedAppExecutablePath('/usr/bin:.:/tools/bin', '/tools/bin:/home/user/bin'))
    .toBe('/usr/bin:/tools/bin:/home/user/bin')
  expect(mergedCapturedAppExecutablePath(undefined, '/tools/bin')).toBe('/tools/bin')
  expect(mergedCapturedAppExecutablePath(undefined, undefined)).toBeUndefined()
  expect(mergedCapturedAppExecutablePath('/' + 'x'.repeat(32767), '/' + 'x'.repeat(32767)))
    .toBe('/' + 'x'.repeat(32767))
  expect(() => mergedCapturedAppExecutablePath('/usr/bin', '/bad\npath')).toThrow('Invalid')
})
it.each(['line\nbreak', 'null\0byte', 'x'.repeat(32769)])('rejects malformed PATH', value => {
  expect(() => capturedAppExecutablePath(value)).toThrow('Invalid')
})
it('keeps older runtime descriptors valid and rejects unsafe saved paths', () => {
  const runtime = {
    schemaVersion: 1,
    node: '/runtime/bin/node',
    entryScript: '/entry.js',
    cordisxHome: '/home',
    cwd: '/home',
    cacheDirectory: '/cache',
    cacheRegistry: '/records',
  }
  expect(validAppLauncherRuntime(runtime)).toBe(true)
  expect(validAppLauncherRuntime({ ...runtime, executablePath: '/tools/bin' })).toBe(true)
  for (const executablePath of ['', '.', '/usr/bin:', '/usr/bin\nother']) {
    expect(validAppLauncherRuntime({ ...runtime, executablePath })).toBe(false)
  }
})
