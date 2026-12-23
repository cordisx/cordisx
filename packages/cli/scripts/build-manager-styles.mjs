import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

/** Produce the exact Host Manager stylesheet without adding a second styling implementation. */
export async function buildManagerStyles(output = path.join(root, 'dist/assets/manager/manager-host.css')) {
  const result = await build({
    stdin: {
      contents: `export { REACT_MANAGER_CORE_STYLES } from './src/renderer/manager/styles.ts';
export { SHARED_REACT_STYLES } from './src/renderer/react-runtime.ts';
export { EMPTY_STATE_ILLUSTRATION_STYLES, EMPTY_STATE_STYLES } from './src/renderer/host-ui/empty-state-styles.ts';
export { HOST_TDESIGN_THEME_OVERRIDES } from './src/renderer/host-ui/tdesign-styles.ts';
export { PERMISSION_AUTHORIZATION_STYLES } from './src/renderer/permission-authorization-styles.ts';`,
      resolveDir: root,
      loader: 'ts',
    },
    absWorkingDir: root,
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'text', '.svg': 'text', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`
  const {
    REACT_MANAGER_CORE_STYLES,
    SHARED_REACT_STYLES,
    EMPTY_STATE_ILLUSTRATION_STYLES,
    EMPTY_STATE_STYLES,
    HOST_TDESIGN_THEME_OVERRIDES,
    PERMISSION_AUTHORIZATION_STYLES,
  } = await import(moduleUrl)
  if (
    typeof REACT_MANAGER_CORE_STYLES !== 'string' || typeof SHARED_REACT_STYLES !== 'string'
    || typeof EMPTY_STATE_ILLUSTRATION_STYLES !== 'string'
    || typeof EMPTY_STATE_STYLES !== 'string' || typeof HOST_TDESIGN_THEME_OVERRIDES !== 'string'
    || typeof PERMISSION_AUTHORIZATION_STYLES !== 'string'
  ) throw new Error('Host Manager stylesheet is unavailable')
  const pageHeaderActions = await readFile(path.join(root, 'src/renderer/page-header-actions.css'), 'utf8')
  const standalone = await readFile(path.join(root, 'src/renderer/manager/manager-standalone.css'), 'utf8')
  const appTitlebar = await readFile(path.join(root, 'src/renderer/manager/manager-app-titlebar.css'), 'utf8')
  const navRailPosition = await readFile(path.join(root, 'src/renderer/manager/manager-nav-rail-position.css'), 'utf8')
  const settingsSearch = await readFile(path.join(root, 'src/renderer/manager/manager-settings-search.css'), 'utf8')
  const accountMenu = await readFile(path.join(root, 'src/renderer/manager/manager-account-menu.css'), 'utf8')
  const quotaPopover = await readFile(path.join(root, 'src/renderer/manager/manager-quota-popover.css'), 'utf8')
  const quotaDetail = await readFile(path.join(root, 'src/renderer/manager/manager-quota-detail.css'), 'utf8')
  const notifications = await readFile(path.join(root, 'src/renderer/notifications/styles.css'), 'utf8')
  const paneActionOverlay = await readFile(path.join(root, 'src/pane-effects/ui/pane-action-overlay.css'), 'utf8')
  // ModelServicesPage normally inserts these after the Manager shell. Keep
  // that cascade order when strict CSP requires the same-origin asset.
  const modelStyles = await Promise.all([
    'src/renderer/model-providers.css',
    'src/renderer/manager/pages/model-services.css',
    'src/renderer/manager/pages/model-catalog/model-catalog.css',
    'src/renderer/manager/pages/model-catalog/model-service-editor.css',
    'src/renderer/manager/pages/model-catalog/model-service-devices.css',
    'src/renderer/manager/pages/model-service-detail.css',
  ].map(file => readFile(path.join(root, file), 'utf8')))
  await mkdir(path.dirname(output), { recursive: true })
  await writeFile(
    output,
    [
      SHARED_REACT_STYLES,
      REACT_MANAGER_CORE_STYLES,
      pageHeaderActions,
      EMPTY_STATE_ILLUSTRATION_STYLES,
      EMPTY_STATE_STYLES,
      standalone,
      appTitlebar,
      navRailPosition,
      settingsSearch,
      accountMenu,
      quotaPopover,
      quotaDetail,
      ...modelStyles,
      notifications,
      paneActionOverlay,
      // Authorization and other overlays live outside the Manager root and reuse
      // the single TDesign stylesheet above with Host-owned `.cxh-tdesign-root` tokens.
      HOST_TDESIGN_THEME_OVERRIDES,
      PERMISSION_AUTHORIZATION_STYLES,
    ].join('\n'),
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildManagerStyles()
}
