import React, { act } from 'react'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it, vi } from 'vitest'
import { buildManagerStyles } from '../packages/cli/scripts/build-manager-styles.mjs'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { PERMISSION_AUTHORIZATION_STYLES } from '../packages/cli/src/renderer/permission-authorization-styles.js'
import { SHARED_REACT_STYLES } from '../packages/cli/src/renderer/react-runtime.js'
import { HOST_FORM_REACT_STYLES } from '../packages/cli/src/renderer/host-ui/HostForm.js'
import {
  hasExternalHostStyles,
  HOST_TDESIGN_THEME_OVERRIDES,
} from '../packages/cli/src/renderer/host-ui/tdesign-styles.js'
import { managerModel, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))

it('builds the Host and model-service styles in their existing cascade order', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cx-manager-style-test-'))
  try {
    const output = path.join(directory, 'manager-host.css')
    await buildManagerStyles(output)
    const actual = await readFile(output, 'utf8')
    expect(actual.startsWith(SHARED_REACT_STYLES + '\n')).toBe(true)
    const root = 'packages/cli/src/renderer/manager'
    const ordered = await Promise.all([
      'manager-navigation.css',
      'manager-content.css',
      'manager-compact-shell.css',
      'manager-browse.css',
      '../page-header-actions.css',
      '../host-ui/empty-state-illustration-theme.css',
      '../../../assets/illustrations/empty-state/v4-flat/plugins.css',
      '../host-ui/empty-state.css',
      'manager-standalone.css',
      'manager-nav-rail-position.css',
      '../model-providers.css',
      'pages/model-services.css',
      'pages/model-catalog/model-catalog.css',
      'pages/model-catalog/model-service-editor.css',
    ].map(file => readFile(path.join(root, file), 'utf8')))
    let previous = -1
    for (const css of ordered) {
      const position = actual.indexOf(css, previous + 1)
      expect(position).toBeGreaterThan(previous)
      previous = position
    }
    const notifications = await readFile('packages/cli/src/renderer/notifications/styles.css', 'utf8')
    expect(actual.indexOf(notifications)).toBeGreaterThan(previous)
    expect(actual.indexOf(PERMISSION_AUTHORIZATION_STYLES)).toBeGreaterThan(actual.indexOf(notifications))
    expect(actual.indexOf(HOST_FORM_REACT_STYLES)).toBeGreaterThan(0)
    expect(actual.indexOf(HOST_FORM_REACT_STYLES)).toBeLessThan(actual.indexOf(notifications))
    expect(actual.indexOf(HOST_TDESIGN_THEME_OVERRIDES)).toBeGreaterThan(actual.indexOf(notifications))
    expect(actual.indexOf(HOST_TDESIGN_THEME_OVERRIDES)).toBeLessThan(actual.indexOf(PERMISSION_AUTHORIZATION_STYLES))
    expect(actual).toContain(".cxh-tdesign-root[data-cordisx-app-theme='dark']")
    expect(actual).not.toContain('@scope (.cxh-tdesign-root)')
    expect(actual.endsWith(PERMISSION_AUTHORIZATION_STYLES)).toBe(true)
    await buildManagerStyles(output)
    expect(await readFile(output, 'utf8')).toBe(actual)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

it('detects external manager-host.css links and tree-shakes tdesign.css when external styles are defined', async () => {
  const fixture = reactManagerFixture()
  try {
    expect(hasExternalHostStyles(fixture.document)).toBe(false)
    const inlineStyle = fixture.document.createElement('style')
    inlineStyle.id = 'cordisx-react-manager-style'
    fixture.document.head.append(inlineStyle)
    expect(hasExternalHostStyles(fixture.document)).toBe(false)
    inlineStyle.remove()

    const link = fixture.document.createElement('link')
    link.id = 'cordisx-manager-startup-style'
    link.rel = 'stylesheet'
    link.href = '/manager-host.css'
    fixture.document.head.append(link)
    expect(hasExternalHostStyles(fixture.document)).toBe(true)
    link.remove()
  } finally {
    await fixture.dispose()
  }

  const root = path.dirname(fileURLToPath(new URL('../packages/cli/package.json', import.meta.url)))
  const bundled = await build({
    stdin: {
      contents:
        `export { HOST_TDESIGN_REACT_STYLES, HOST_TDESIGN_THEME_OVERRIDES } from './src/renderer/host-ui/tdesign-styles.ts';
export { REACT_MANAGER_CORE_STYLES } from './src/renderer/manager/styles.ts';`,
      resolveDir: root,
      loader: 'ts',
    },
    absWorkingDir: root,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minifySyntax: true,
    define: { __CORDISX_STANDALONE_EXTERNAL_STYLES__: 'true' },
    loader: { '.css': 'text', '.svg': 'text', '.png': 'dataurl' },
    write: false,
    metafile: true,
  })
  const outputMeta = Object.values(bundled.metafile.outputs)[0]!
  const tdesignEntry = Object.entries(outputMeta.inputs).find(([file]) =>
    file.includes('tdesign-react/dist/tdesign.css')
  )
  expect(tdesignEntry?.[1].bytesInOutput ?? 0).toBe(0)
})

it('uses only the fixed same-origin stylesheet for an external standalone shell', async () => {
  const fixture = reactManagerFixture()
  let dispose: (() => void) | undefined
  try {
    expect(() =>
      installStandaloneManager(fixture.document, managerModel(), {
        standaloneStyleHref: 'https://example.test/unsafe.css' as '/manager-host.css',
      })
    ).toThrow('fixed same-origin asset')
    await act(async () => {
      dispose = installStandaloneManager(fixture.document, managerModel(), { standaloneStyleHref: '/manager-host.css' })
    })
    const asset = fixture.document.getElementById('cordisx-react-manager-style') as HTMLLinkElement
    expect(asset.tagName).toBe('LINK')
    expect(asset.getAttribute('rel')).toBe('stylesheet')
    expect(asset.getAttribute('href')).toBe('/manager-host.css')
    await vi.waitFor(() =>
      expect(fixture.document.querySelector('[data-manager-surface="standalone"] .cxr-about-identity'))
        .not.toBeNull()
    )
    await act(async () => dispose?.())
    dispose = undefined
    expect(fixture.document.getElementById('cordisx-react-manager-style')).toBeNull()
  } finally {
    await act(async () => dispose?.())
    await fixture.dispose()
  }
})
