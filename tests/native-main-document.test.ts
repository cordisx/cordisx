import { describe, expect, it } from 'vitest'
import { nativeMainDocumentUrl } from '../packages/cli/src/launcher/native-main-document.js'

describe('native main document identity', () => {
  it.each([
    'app://-/index.html',
    'app://-/index.html?startup=opaque',
    'app://-/index.html#conversation',
    'app://-/index.html?initialRoute=%2Flocal%2Ffixture#conversation',
  ])('accepts the native workspace %s', url => {
    expect(nativeMainDocumentUrl(url)).toBe(true)
  })
  it.each([
    'https://-/index.html',
    'app://other/index.html',
    'app://-/detached-window.html?initialRoute=%2Fdetached-window',
    'app://-/index.html?initialRoute=%2Fdetached-window',
    'app://-/index.html?initialRoute=%2Favatar-overlay',
    'app://-/index.html?initialRoute=%2favatar-overlay%3Fview%3D1',
    'app://-/index.html?initialRoute=%2F&initialRoute=%2Favatar-overlay',
    'app://-/index.html#/avatar-overlay',
    'not a URL',
  ])('rejects an unrelated or overlay document %s', url => {
    expect(nativeMainDocumentUrl(url)).toBe(false)
  })
})
