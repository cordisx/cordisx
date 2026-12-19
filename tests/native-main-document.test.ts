import { describe, expect, it } from 'vitest'
import { nativeMainDocumentUrl } from '../packages/cli/src/native-main-document.js'

describe('native main document identity', () => {
  it.each([
    'app://-/index.html',
    'app://-/index.html?startup=opaque',
    'app://-/index.html#conversation',
    'app://-/index.html?initialRoute=%2F',
    'app://-/index.html#initialRoute=%2F',
    'app://-/index.html?initialRoute=%2Flocal%2Ffixture#conversation',
    'app://-/index.html#initialRoute=%2Flocal%2Ffixture',
    'app://-/index.html#initialRoute=%2Fspace%2Flocal-page-1%3Fwindow%3Dpage',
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
    'app://-/index.html?initialRoute=%2Fspotlight',
    'app://-/index.html?initialRoute=%2Fglobal-dictation',
    'app://-/index.html?initialRoute=%2Fglobal-dictation%2Fsetup',
    'app://-/index.html?initialRoute=%2F&initialRoute=%2Favatar-overlay',
    'app://-/index.html#initialRoute=%2Fspotlight',
    'app://-/index.html#initialRoute=%2Fspotlight%2F',
    'app://-/index.html#initialRoute=%2Fglobal-dictation',
    'app://-/index.html#initialRoute=%2Fglobal-dictation%2Fsetup',
    'app://-/index.html#initialRoute=%2Favatar-overlay',
    'app://-/index.html#initialRoute=%2Fdetached-window',
    'app://-/index.html#foo=1&initialRoute=%2Fspotlight',
    'app://-/index.html#initialRoute=%2F&initialRoute=%2Fspotlight',
    'app://-/index.html#/avatar-overlay',
    'app://-/index.html#/spotlight',
    'app://-/index.html#/global-dictation',
    'app://-/index.html#/global-dictation/setup?step=1',
    'not a URL',
  ])('rejects an unrelated or overlay document %s', url => {
    expect(nativeMainDocumentUrl(url)).toBe(false)
  })

  it('remains self-contained when serialized via Function.prototype.toString for Runtime.evaluate', () => {
    const serialized = new Function('value', `return (${nativeMainDocumentUrl.toString()})(value)`) as (
      value: string,
    ) => boolean
    expect(serialized('app://-/index.html')).toBe(true)
    expect(serialized('app://-/index.html#initialRoute=%2F')).toBe(true)
    expect(serialized('app://-/index.html#initialRoute=%2Fspotlight')).toBe(false)
    expect(serialized('app://-/index.html#initialRoute=%2Fglobal-dictation%2Fsetup')).toBe(false)
    expect(serialized('app://-/index.html#/spotlight')).toBe(false)
  })
})
