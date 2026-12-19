import { afterEach, describe, expect, it, vi } from 'vitest'
import { nativeAccountCapability } from '../packages/cli/src/native-account-capability.js'
import { nativeAccountResource } from './fixtures/native-account-resource.js'
import {
  discoverNativeAccountCapability,
  discoverNativeAccountCapabilityFromSyntax,
} from '../packages/cli/src/launcher/native-account-structure.js'
import { parseNativeSource } from '../packages/cli/src/launcher/native-source-structure.js'

afterEach(() => vi.unstubAllGlobals())
function environment(names = ['app://-/assets/app-initial-future.js']) {
  vi.stubGlobal('location', { href: 'app://-/index.html' })
  vi.stubGlobal('document', nativeAccountResource.document)
  vi.stubGlobal('performance', { getEntriesByType: () => names.map(name => ({ name })) })
}
describe('native account structural capability', () => {
  it('discovers a query-owned Rspack account service and reads only its already-loaded module', async () => {
    const query = {
      url: 'app://-/assets/async/111.abcdef1234.js',
      source: `export const __webpack_modules__={query:function(module,exports,load){
        var services=load('account1');
        async function read(){let account=services.appServices?.accountInfo;return account.readAccountInfo()}
      }};`,
    }
    const definition = {
      url: 'app://-/assets/async/222.abcdef1234.js',
      source: `export const __webpack_modules__={account1:function(module,exports,load){
        let value;load.d(exports,{appServices:()=>value},{setAppServices:function(next){value=next}})
      }};`,
    }
    const runtime = {
      url: 'app://-/assets/333.abcdef1234.js',
      source: 'let runtime;export {runtime as __webpack_require__};',
    }
    const resources = [query, definition, runtime]
    const descriptor = discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), resources)
    expect(descriptor).toEqual({
      module: runtime.url,
      exportName: '__webpack_require__',
      readerProperty: 'accountInfo',
      rspack: { moduleId: 'account1', definitionModule: definition.url },
    })
    expect(() => discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [query, runtime]))
      .toThrow('native-account-service')
    expect(discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
      ...resources,
      { ...definition, url: 'app://-/assets/async/444.abcdef1234.js' },
    ])).toEqual(descriptor)
    expect(() =>
      discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
        ...resources,
        {
          ...definition,
          url: 'app://-/assets/async/444.abcdef1234.js',
          source: definition.source.replace('value=next', 'other=next'),
        },
      ])
    ).toThrow('native-account-service')
    environment([runtime.url])
    const readAccountInfo = vi.fn(), executeModule = vi.fn(), unrelated = vi.fn()
    const exports = {
      get appServices() {
        return { accountInfo: { readAccountInfo } }
      },
    }
    Object.defineProperty(exports, 'unrelated', { get: unrelated })
    Object.assign(executeModule, { c: { account1: { exports } } })
    const load = vi.fn(async () => ({ __webpack_require__: executeModule }))
    const result = await nativeAccountCapability(load, descriptor)
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(executeModule).not.toHaveBeenCalled()
    expect(readAccountInfo).not.toHaveBeenCalled()
    expect(unrelated).not.toHaveBeenCalled()
    await expect(
      nativeAccountCapability(async () => ({ __webpack_require__: Object.assign(vi.fn(), { c: {} }) }), descriptor),
    )
      .rejects.toThrow('typed reader missing')
    await expect(nativeAccountCapability(load, {
      ...descriptor,
      rspack: { ...descriptor.rspack!, definitionModule: 'https://foreign.example/222.abcdef1234.js' },
    })).rejects.toThrow('invalid resource')
  })
  it('discovers an Rspack account service defined inline in the runtime entry chunk (Codex 26.1215+)', async () => {
    const query = {
      url: 'app://-/assets/async/749749.7467f067ef.js',
      source: `export const __webpack_modules__={qMod(e,t,n){
        var s=n('GaA7');
        async function read(){let d=s.appServices?.accountInfo;return d.readAccountInfo()}
      }};`,
    }
    const runtime = {
      url: 'app://-/assets/348410.5489b060c7.js',
      source:
        `var o={GaA7(e,a,d){let c,f;d.r(a),d.d(a,{appHost:()=>c,appServices:()=>f},{setAppHost:function(e){c=e},setAppServices:function(e){f=e}})}},l={};
        function u(e){return l[e].exports}
        u.m=o,u.c=l;
        var p=u;
        export {p as __webpack_require__};`,
    }
    const descriptor = discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
      query,
      runtime,
    ])
    expect(descriptor).toEqual({
      module: runtime.url,
      exportName: '__webpack_require__',
      readerProperty: 'accountInfo',
      rspack: { moduleId: 'GaA7', definitionModule: runtime.url },
    })
    // Fails closed if `.m = o` binding is missing or setter is tampered
    expect(() =>
      discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
        query,
        { ...runtime, source: runtime.source.replace('u.m=o,', '') },
      ])
    ).toThrow('native-account-service')
    expect(() =>
      discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
        query,
        { ...runtime, source: runtime.source.replace('f=e', 'c=e') },
      ])
    ).toThrow('native-account-service')
    environment([runtime.url])
    const readAccountInfo = vi.fn()
    const exports = {
      get appServices() {
        return { accountInfo: { readAccountInfo } }
      },
    }
    const runtimeFn = Object.assign(vi.fn(), { c: { GaA7: { exports } } })
    const result = await nativeAccountCapability(async () => ({ __webpack_require__: runtimeFn }), descriptor)
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(runtimeFn).not.toHaveBeenCalled()
    expect(readAccountInfo).not.toHaveBeenCalled()
  })
  it('follows a query-owned named import to the local shared service export', async () => {
    const query = {
      url: 'app://-/assets/app-initial-future.js',
      source:
        'import { Service as services } from "./app-shared-future.js";async function read(){let info=services?.accountInfo;return info.readAccountInfo()}',
    }
    const service = { url: 'app://-/assets/app-shared-future.js', source: 'let native;export {native as Service};' }
    const descriptor = discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [
      query,
      service,
    ])
    expect(descriptor).toEqual({ module: service.url, exportName: 'Service', readerProperty: 'accountInfo' })
    expect(() => discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [query])).toThrow()
    expect(() =>
      discoverNativeAccountCapabilityFromSyntax(query, parseNativeSource(query.source), [query, {
        ...service,
        source: 'export {}',
      }])
    ).toThrow()
    environment([query.url, service.url])
    const readAccountInfo = vi.fn()
    const load = vi.fn(async () => ({ Service: { accountInfo: { readAccountInfo } } }))
    const result = await nativeAccountCapability(load, descriptor)
    expect(load).toHaveBeenCalledWith(service.url)
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(readAccountInfo).not.toHaveBeenCalled()
    await expect(
      nativeAccountCapability(load, {
        ...descriptor,
        module: 'https://foreign.example.test/assets/app-shared-future.js',
      }),
    ).rejects.toThrow('invalid resource')
  })
  it('discovers the split account reader independently of the access-input subscription', async () => {
    const resource = {
      url: 'app://-/assets/app-initial-future.js',
      source:
        'let services;function subscribe(){let input=services?.accessInputs;input.subscribe()}async function read(){let account=services?.accountInfo;return account.readAccountInfo()}export {services as Renamed};',
    }
    const descriptor = discoverNativeAccountCapability(resource)
    expect(descriptor).toEqual({ module: resource.url, exportName: 'Renamed', readerProperty: 'accountInfo' })
    environment()
    const readAccountInfo = vi.fn()
    const subscription = vi.fn()
    const result = await nativeAccountCapability(
      async () => ({ Renamed: { accountInfo: { readAccountInfo }, accessInputs: { subscribe: subscription } } }),
      descriptor,
    )
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(readAccountInfo).not.toHaveBeenCalled()
    expect(subscription).not.toHaveBeenCalled()
  })
  it('rejects ambiguous split readers and missing descriptor-selected readers', async () => {
    const resource = {
      url: 'app://-/assets/app-initial-future.js',
      source:
        'let services;function old(){let a=services.accessInputs;return a.readAccountInfo()}function next(){let b=services.accountInfo;return b.readAccountInfo()}export {services as Reader};',
    }
    expect(() => discoverNativeAccountCapability(resource)).toThrow('native-account-service')
    environment()
    const readAccountInfo = vi.fn()
    await expect(
      nativeAccountCapability(async () => ({ Reader: { accessInputs: { readAccountInfo } } }), {
        module: resource.url,
        exportName: 'Reader',
        readerProperty: 'accountInfo',
      }),
    ).rejects.toThrow('typed reader missing')
    await expect(
      nativeAccountCapability(async () => ({
        Reader: { accessInputs: { readAccountInfo }, accountInfo: { readAccountInfo } },
      })),
    ).rejects.toThrow('ambiguous')
    expect(readAccountInfo).not.toHaveBeenCalled()
  })
  it('discovers split readers at runtime without invoking access-input getters', async () => {
    environment()
    const readAccountInfo = vi.fn(), getter = vi.fn()
    const service = { accountInfo: { readAccountInfo } }
    Object.defineProperty(service, 'accessInputs', { get: getter })
    const result = await nativeAccountCapability(async () => ({ Reader: service }))
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(getter).not.toHaveBeenCalled()
    expect(readAccountInfo).not.toHaveBeenCalled()
  })
  it('resolves the export used by the native account query, not a build-specific symbol', () => {
    const resource = {
      url: 'app://-/assets/app-initial-future.js',
      source:
        'let services;async function read(){let input=services?.accessInputs;return input.readAccountInfo()}export {services as Renamed};',
    }
    expect(discoverNativeAccountCapability(resource)).toEqual({ module: resource.url, exportName: 'Renamed' })
    expect(discoverNativeAccountCapabilityFromSyntax(resource, parseNativeSource(resource.source))).toEqual({
      module: resource.url,
      exportName: 'Renamed',
    })
    expect(() =>
      discoverNativeAccountCapability({ ...resource, source: resource.source.replace('readAccountInfo', 'readOther') })
    ).toThrow('native-account-service')
  })
  it('uses only the structurally discovered service export and verifies its runtime method', async () => {
    environment()
    const readAccountInfo = vi.fn()
    const result = await nativeAccountCapability(async () => ({ renamed: { accessInputs: { readAccountInfo } } }), {
      module: 'app://-/assets/app-initial-future.js',
      exportName: 'renamed',
    })
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    await expect(nativeAccountCapability(async () => ({}), { module: result.module, exportName: 'missing' })).rejects
      .toThrow('typed reader missing')
  })
  it('accepts renamed typed exports without consulting version/build metadata', async () => {
    environment()
    const readAccountInfo = vi.fn()
    const load = vi.fn(async () => ({ ArbitraryExport: { accessInputs: { readAccountInfo } } }))
    const result = await nativeAccountCapability(load)
    expect(result.native.TW.accessInputs.readAccountInfo).toBe(readAccountInfo)
    expect(readAccountInfo).not.toHaveBeenCalled()
    expect(load).toHaveBeenCalledWith('app://-/assets/app-initial-future.js')
  })
  it.each(
    [[], ['https://evil.example/assets/app-initial-future.js'], ['app://other/assets/app-initial-future.js'], [
      'app://-/assets/app-initial-a.js',
      'app://-/assets/app-initial-b.js',
    ]].map(names => [names]),
  )('rejects missing, foreign and ambiguous resource identities: %j', async names => {
    environment(names)
    const load = vi.fn()
    await expect(nativeAccountCapability(load)).rejects.toThrow('resource missing or ambiguous')
    expect(load).not.toHaveBeenCalled()
  })
  it('does not invoke arbitrary export getters or fall back to legacy POST', async () => {
    environment()
    const getter = vi.fn(), post = vi.fn()
    const module = { legacy: { getInstance: () => ({ post }) } }
    Object.defineProperty(module, 'getter', { get: getter })
    await expect(nativeAccountCapability(async () => module)).rejects.toThrow('typed reader missing or ambiguous')
    expect(getter).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })
})
