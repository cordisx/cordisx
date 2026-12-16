import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'
import ReactDOM from 'react-dom'
import ReactDOMClient from 'react-dom/client'
import * as jsxDevRuntime from 'react/jsx-dev-runtime'
import * as jsxRuntime from 'react/jsx-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import type { CordisXPageMetadata, CordisXRouteDefinition, CordisXSurfaceName } from '../packages/cli/src/contracts.js'
import { inspectServiceRendererInitialPackage } from '../packages/cli/src/cli/service-renderer-projection.js'
import { isServiceRendererVisualManifest } from '../packages/cli/src/cli/service-renderer-visual-manifest.js'
import { isOfficialCordisXCanonicalSource } from '../packages/cli/src/launcher/official-plugin-provenance.js'
import { stagePluginPackageSourceV1 } from '../packages/cli/src/launcher/packages/index.js'
import { readStoredBrowserArtifact } from '../packages/cli/src/launcher/plugin-package-artifact.js'
import {
  removeStagedPluginPackage,
  stagedPluginBrowserArtifactDirectory,
} from '../packages/cli/src/launcher/plugin-package.js'
import {
  assertPageMetadataVersion,
  assertRouteDefinitionVersion,
  PageRegistry,
  ROUTE_PATH_PATTERN,
} from '../packages/cli/src/renderer/navigation-pages.js'
import {
  assertPresentationOptions,
  CORDISX_HOST_ICON_TOKENS,
  managerSettingsNavigationSurfaceProvenance,
  validateItem,
} from '../packages/cli/src/renderer/surface-validation.js'
import { assertLocalId, assertLocalizedText } from '../packages/cli/src/renderer/validation.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
  normalizePluginManifestV13,
} from '../packages/cli/src/runtime-exact-request-permissions.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PANE_PLUGINS = [
  {
    packageName: '@cordisx/plugin-browser-cdp',
    dirName: 'plugin-browser-cdp',
    pluginId: 'browser-cdp',
    paneType: 'browser-cdp',
    expectsSettingsPage: true,
  },
  {
    packageName: '@cordisx/plugin-desktop-cua',
    dirName: 'plugin-desktop-cua',
    pluginId: 'desktop-cua',
    paneType: 'desktop-cua',
    expectsSettingsPage: false,
  },
  {
    packageName: '@cordisx/plugin-mobile-adb',
    dirName: 'plugin-mobile-adb',
    pluginId: 'mobile-adb',
    paneType: 'mobile-adb',
    expectsSettingsPage: false,
  },
] as const

const temporaryDirs = new Set<string>()
const originalSharedRuntime = (globalThis as Record<string, unknown>).__cordisxSharedReactRuntime

afterEach(async () => {
  if (originalSharedRuntime === undefined) {
    delete (globalThis as Record<string, unknown>).__cordisxSharedReactRuntime
  } else {
    ;(globalThis as Record<string, unknown>).__cordisxSharedReactRuntime = originalSharedRuntime
  }
  delete (globalThis as Record<string, unknown>).__CORDISX_CONVERSATION_PANE_REGISTRY_V1__
  delete (globalThis as Record<string, unknown>).__CORDISX_CONVERSATION_PANE_QUEUE_V1__

  await Promise.all([...temporaryDirs].map(async root => {
    const homeDir = path.join(root, 'home')
    const digests = await readdir(path.join(homeDir, 'packages', 'sha256')).catch(() => [])
    await Promise.all(digests.map(digest => removeStagedPluginPackage(homeDir, `sha256:${digest}`)))
    await rm(root, { recursive: true, force: true })
  }))
  temporaryDirs.clear()
})

function installMinimalSharedReactRuntime(): void {
  ;(globalThis as Record<string, unknown>).__cordisxSharedReactRuntime = {
    React,
    reactDom: ReactDOM,
    reactDomClient: ReactDOMClient,
    jsxRuntime,
    jsxDevRuntime,
    ui: {},
    defineReactPage: (component: unknown) => component,
    defineReactVisual: (component: unknown) => component,
  }
}

describe('official pane plugins v13 packaging, exports, and Host UI validation', () => {
  it('exports ./package.json cleanly for createRequire.resolve across all 3 pane plugins', async () => {
    const req = createRequire(path.join(REPO_ROOT, 'packages/cli/src/cli/browser-cdp-runtime-loader.ts'))
    for (const plugin of PANE_PLUGINS) {
      const resolvedPkgPath = req.resolve(`${plugin.packageName}/package.json`)
      const pkg = JSON.parse(await readFile(resolvedPkgPath, 'utf8')) as {
        readonly name: string
        readonly exports?: Readonly<Record<string, unknown>>
      }
      expect(pkg.name).toBe(plugin.packageName)
      expect(pkg.exports?.['./package.json']).toBe('./package.json')
    }
  })

  it('passes Host strict page, route, icon, and surface validation when activating all 3 built browser ESM plugins', async () => {
    installMinimalSharedReactRuntime()

    for (const plugin of PANE_PLUGINS) {
      const modulePath = path.join(REPO_ROOT, 'packages', plugin.dirName, 'dist/runtime/module.js')
      const mod = await import(`${pathToFileURL(modulePath).href}?v=${Date.now()}`) as {
        readonly name?: unknown
        readonly inject?: unknown
        readonly apply?: (ctx: Record<string, unknown>) => (() => void) | void
      }

      expect(mod.name).toBe(plugin.pluginId)
      expect(Array.isArray(mod.inject)).toBe(true)
      expect(typeof mod.apply).toBe('function')

      const pageRegistry = new PageRegistry()
      const registeredPages: CordisXPageMetadata[] = []
      const registeredRoutes: CordisXRouteDefinition[] = []
      const registeredSlots: Array<{ readonly surface: string; readonly item: unknown }> = []
      const registeredPanes: Array<{ readonly type: string }> = []
      const effectCleanups: Array<() => void> = []
      ;(globalThis as Record<string, unknown>).__CORDISX_CONVERSATION_PANE_REGISTRY_V1__ = {
        register: (provider: { readonly type: string }) => {
          registeredPanes.push(provider)
          return () => {
            const index = registeredPanes.indexOf(provider)
            if (index >= 0) registeredPanes.splice(index, 1)
          }
        },
      }

      const dispose = mod.apply!({
        effect: (callback: () => (() => void) | void) => {
          const cleanup = callback()
          if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        },
        pages: {
          register: (metadata: CordisXPageMetadata, mount: Parameters<PageRegistry['register']>[2]) => {
            assertPageMetadataVersion(metadata)
            if (typeof metadata.icon === 'string') {
              expect((CORDISX_HOST_ICON_TOKENS as readonly string[]).includes(metadata.icon)).toBe(true)
            }
            const unregister = pageRegistry.register(plugin.pluginId, metadata, mount)
            registeredPages.push(metadata)
            return () => {
              unregister()
              const index = registeredPages.indexOf(metadata)
              if (index >= 0) registeredPages.splice(index, 1)
            }
          },
        },
        routes: {
          register: (definition: CordisXRouteDefinition) => {
            assertRouteDefinitionVersion(definition)
            assertLocalId(definition.id, 'route id')
            assertLocalId(definition.page, 'route page')
            expect(ROUTE_PATH_PATTERN.test(definition.path)).toBe(true)
            if (definition.title !== undefined) assertLocalizedText(definition.title, 'route title')
            if (definition.description !== undefined) assertLocalizedText(definition.description, 'route description')
            registeredRoutes.push(definition)
            return () => {
              const index = registeredRoutes.indexOf(definition)
              if (index >= 0) registeredRoutes.splice(index, 1)
            }
          },
        },
        slots: {
          register: (
            options: {
              readonly name: CordisXSurfaceName
              readonly id: string
              readonly group?: string
              readonly order?: number
              readonly $schema?: unknown
              readonly schemaVersion?: unknown
            },
            item: unknown,
          ) => {
            const { $schema: _s, schemaVersion: _sv, name: _n, id: _i, ...presentation } = options
            assertLocalId(options.id, 'slot id')
            assertPresentationOptions(options.name, presentation)
            managerSettingsNavigationSurfaceProvenance(options, item)
            const validated = validateItem(options.name, item)
            const record = { surface: options.name, item: validated }
            registeredSlots.push(record)
            return () => {
              const index = registeredSlots.indexOf(record)
              if (index >= 0) registeredSlots.splice(index, 1)
            }
          },
        },
      })

      expect(registeredPanes.map(item => item.type)).toEqual([plugin.paneType])
      if (plugin.expectsSettingsPage) {
        expect(registeredPages).toHaveLength(1)
        expect(registeredPages[0]?.title).toMatchObject({ key: 'browser-cdp.settings.title' })
        expect(registeredPages[0]?.description).toMatchObject({ key: 'browser-cdp.settings.description' })
        expect(registeredPages[0]?.icon).toBe('host:open')
        expect(registeredRoutes).toHaveLength(1)
        expect(registeredSlots).toHaveLength(1)
        expect(registeredSlots[0]?.surface).toBe('manager.settings.navigation-items')
      } else {
        expect(registeredPages).toHaveLength(0)
        expect(registeredRoutes).toHaveLength(0)
        expect(registeredSlots).toHaveLength(0)
      }

      if (typeof dispose === 'function') dispose()
      expect(registeredPanes).toHaveLength(0)
      expect(registeredPages).toHaveLength(0)
      expect(registeredRoutes).toHaveLength(0)
      expect(registeredSlots).toHaveLength(0)
    }
  })

  it('packs valid v13 tarballs that stage cleanly through standard CordisX package installation', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cordisx-pane-v13-install-'))
    temporaryDirs.add(tempRoot)
    const homeDir = path.join(tempRoot, 'home')

    for (const plugin of PANE_PLUGINS) {
      const packOutput = execFileSync(
        'npm',
        ['pack', '--json', `--workspace=${plugin.packageName}`, '--ignore-scripts', '--pack-destination', tempRoot],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      )
      const packReport = JSON.parse(packOutput) as readonly { readonly filename: string }[]
      const tarballPath = path.join(tempRoot, packReport[0]!.filename)

      const staged = await stagePluginPackageSourceV1(
        { kind: 'local-package', location: pathToFileURL(tarballPath).href },
        {
          homeDir,
          runtimeValidators: {
            [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13]: value => {
              const id = (value as { readonly id?: unknown })?.id
              if (typeof id !== 'string') throw new Error('runtime manifest id is invalid')
              return normalizePluginManifestV13(value, id)
            },
          },
        },
      )

      expect(staged.manifest.id).toBe(plugin.pluginId)
      const expectedCanonicalSource = `https://github.com/cordisx/cordisx/tree/main/packages/${plugin.dirName}`
      expect(staged.manifest.canonicalSource).toBe(expectedCanonicalSource)
      expect(staged.manifest.canonicalSource).not.toBe('https://github.com/cordisx/cordisx')
      expect(isOfficialCordisXCanonicalSource(staged.manifest.canonicalSource)).toBe(true)
      expect(isServiceRendererVisualManifest(staged.manifest.runtimeManifest, plugin.pluginId)).toBe(true)

      const serviceInspected = await inspectServiceRendererInitialPackage(
        homeDir,
        {
          id: plugin.pluginId,
          version: staged.manifest.version,
          digest: staged.digest,
          canonicalSource: expectedCanonicalSource,
          dependencies: [],
          enabled: true,
          state: 'active',
          updatedAt: '2026-12-16T00:00:00.000Z',
        } as Parameters<typeof inspectServiceRendererInitialPackage>[1],
      )
      expect(serviceInspected.supported).toBe(true)
      expect(serviceInspected.safeToOmit).toBe(true)

      const browserArtifact = await readStoredBrowserArtifact(
        stagedPluginBrowserArtifactDirectory(homeDir, staged.digest),
      )
      expect(browserArtifact).toBeDefined()
      expect(browserArtifact!.manifest.format).toBe('browser-esm-graph')
      expect(browserArtifact!.manifest.entry).toBe('./module.js')
      expect(browserArtifact!.manifest.initialStyles).toEqual(['./assets/styles.css'])
      expect(browserArtifact!.manifest.sharedImports).toContain('cordisx/react')

      const cssBytes = browserArtifact!.files.get('./assets/styles.css')
      expect(cssBytes).toBeDefined()
      const cssWithoutComments = Buffer.from(cssBytes!).toString('utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
      expect(cssWithoutComments.toLowerCase()).not.toContain('#0052d9')

      const runtimeManifest = staged.manifest.runtimeManifest as {
        readonly schemaVersion: number
        readonly capabilities: readonly {
          readonly name: string
          readonly scope?: { readonly extensionPoints?: readonly string[] }
        }[]
      }
      expect(runtimeManifest.schemaVersion).toBe(13)
      if (plugin.expectsSettingsPage) {
        expect(runtimeManifest.capabilities).toEqual([
          {
            name: 'ui.extension-points.render',
            required: false,
            scope: {
              extensionPoints: ['manager.content', 'manager.settings.navigation-items'],
            },
          },
        ])
      } else {
        expect(runtimeManifest.capabilities).toEqual([])
      }
    }
  }, 60_000)
})
