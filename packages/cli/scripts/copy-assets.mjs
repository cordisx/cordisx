import { chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { verifyEmptyStateAssets } from './empty-state-assets.mjs'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../assets', import.meta.url))
const destination = fileURLToPath(new URL('../dist/assets', import.meta.url))
const channelRuntimeSource = fileURLToPath(new URL('../../channel-runtime/dist', import.meta.url))
const channelRuntimeDestination = fileURLToPath(new URL('../dist/channel-runtime', import.meta.url))
const cordisxSkillsSource = fileURLToPath(new URL('../../../skills', import.meta.url))
const cordisxSkillsDestination = fileURLToPath(new URL('../dist/skills', import.meta.url))
const bundledSkillNames = ['cordisx', 'cordisx-docs', 'cordisx-qa', 'cordisx-plugin-development', 'cordisx-feedback']
const preservedRendererStyles = [
  'renderer/host-ui/public-markdown-editor.css',
  'renderer/host-ui/public-markdown.css',
  'renderer/host-ui/markdown-table-block.css',
  'renderer/host-ui/message-composer.css',
  'renderer/host-ui/search.css',
  'renderer/host-ui/sidebar-search-bar.css',
  'renderer/host-ui/nav-tree.css',
  'renderer/host-ui/searchable-menu.css',
  'renderer/host-ui/empty-state.css',
  'renderer/host-ui/empty-state-illustration-theme.css',
  'renderer/host-ui/action-group.css',
  'renderer/host-ui/public-form-controls.css',
  'renderer/host-ui/row-actions.css',
  'renderer/host-ui/split-workbench.css',
  'renderer/host-ui/account-identity.css',
  'renderer/host-ui/brand-loader.css',
  'renderer/host-ui/resource-viewer.css',
  'renderer/host-ui/host-form.css',
  'renderer/host-ui/host-form-layered.css',
  'renderer/host-ui/shortcut-recorder.css',
  'renderer/model-providers.css',
  'renderer/page-header-actions.css',
  'renderer/native-logical-continuation-dialog.css',
  'renderer/manager/manager-navigation.css',
  'renderer/manager/manager-content.css',
  'renderer/manager/manager-chat-execution.css',
  'renderer/manager/manager-accounts.css',
  'renderer/manager/manager-api-keys.css',
  'renderer/manager/manager-rbac.css',
  'renderer/manager/manager-appearance.css',
  'renderer/manager/manager-shortcuts.css',
  'renderer/manager/manager-model-usage.css',
  'renderer/manager/manager-model-usage-toolbar.css',
  'renderer/manager/manager-model-usage-activity.css',
  'renderer/manager/manager-mesh-cluster.css',
  'renderer/manager/manager-mesh-topology.css',
  'renderer/manager/manager-mesh-add.css',
  'renderer/manager/manager-record-summary.css',
  'renderer/manager/manager-catalog.css',
  'renderer/manager/manager-details.css',
  'renderer/manager/manager-marketplace.css',
  'renderer/manager/manager-markdown.css',
  'renderer/manager/manager-plugin-details.css',
  'renderer/manager/manager-about.css',
  'renderer/manager/manager-collection.css',
  'renderer/manager/manager-compact-shell.css',
  'renderer/manager/manager-standalone.css',
  'renderer/manager/manager-app-titlebar.css',
  'renderer/manager/manager-nav-rail-position.css',
  'renderer/manager/manager-settings-search.css',
  'renderer/manager/manager-account-menu.css',
  'renderer/manager/manager-quota-popover.css',
  'renderer/manager/manager-quota-detail.css',
  'renderer/manager/manager-browse.css',
  'renderer/manager/manager-session-review.css',
  'renderer/manager/desktop-web-manager-modal.css',
  'renderer/manager/pages/model-services.css',
  'renderer/manager/pages/model-service-detail.css',
  'renderer/manager/pages/model-catalog/model-catalog.css',
  'renderer/manager/pages/model-catalog/model-service-editor.css',
  'renderer/manager/pages/model-catalog/model-service-devices.css',
  'renderer/manager/pages/model-catalog/layered-model-preferences.css',
  'renderer/manager/pages/pane-observability.css',
  'renderer/manager/pages/plugin-skills-panel.css',
  'pane-effects/ui/pane-action-overlay.css',
]

verifyEmptyStateAssets(source)
await mkdir(destination, { recursive: true })
await mkdir(fileURLToPath(new URL('../dist/src/launcher', import.meta.url)), { recursive: true })
await cp(source, destination, { recursive: true, force: true })
verifyEmptyStateAssets(destination)
// TypeScript preserves CSS imports used by the installed renderer graph. Keep
// each stylesheet beside its compiled module so Vite can resolve that graph.
for (const relative of preservedRendererStyles) {
  const styleSource = fileURLToPath(new URL(`../src/${relative}`, import.meta.url))
  const styleDestination = fileURLToPath(new URL(`../dist/src/${relative}`, import.meta.url))
  await mkdir(path.dirname(styleDestination), { recursive: true })
  await copyFile(styleSource, styleDestination)
}
// Channel runtime is private workspace infrastructure. Package the compiled
// launcher-only runtime beside the CLI and rewrite its compiled consumers
// so an installed `cordisx` tarball never relies on a workspace symlink.
await mkdir(channelRuntimeDestination, { recursive: true })
await cp(channelRuntimeSource, channelRuntimeDestination, { recursive: true, force: true })
// Bundle default standalone auth provider plugin packages so Host discovers them
// via the exact same `cordisx.auth-provider/v1` plugin loader when installed from npm.
const bundledAuthProvidersRoot = fileURLToPath(new URL('../dist/bundled-auth-providers/@cordisx', import.meta.url))
await rm(bundledAuthProvidersRoot, { recursive: true, force: true })
for (const authPluginName of ['plugin-auth-feishu', 'plugin-auth-github', 'plugin-auth-google', 'plugin-auth-oidc']) {
  const sourceDir = fileURLToPath(new URL(`../../${authPluginName}`, import.meta.url))
  const destinationDir = path.join(bundledAuthProvidersRoot, authPluginName)
  await mkdir(destinationDir, { recursive: true })
  for (
    const entry of [
      'package.json',
      'cordisx.plugin.json',
      'dist',
      'assets',
      'README.md',
      'LICENSE',
      'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
    ]
  ) {
    await cp(path.join(sourceDir, entry), path.join(destinationDir, entry), {
      recursive: true,
      force: true,
    })
  }
}
// Bundle the official Browser CDP server runtime beside CLI dist (outside
// `dist/bundled-plugins`, which `prepare-bundled-runtime-plugins.mjs` wipes on
// prepack) so installed `cordisx` packages serve `/api/browser-cdp/*` out of
// the box instead of returning 404 NOT_FOUND.
const bundledPaneRuntimesRoot = fileURLToPath(new URL('../dist/bundled-pane-runtimes/@cordisx', import.meta.url))
await rm(bundledPaneRuntimesRoot, { recursive: true, force: true })
for (const panePluginName of ['plugin-browser-cdp']) {
  const sourceDir = fileURLToPath(new URL(`../../${panePluginName}`, import.meta.url))
  const destinationDir = path.join(bundledPaneRuntimesRoot, panePluginName)
  await mkdir(destinationDir, { recursive: true })
  for (
    const entry of [
      'package.json',
      'cordisx.plugin.json',
      'dist',
      'assets',
      'extension',
      'README.md',
      'LICENSE',
      'CORDISX-INDEPENDENT-PLUGIN-EXCEPTION.md',
    ]
  ) {
    await cp(path.join(sourceDir, entry), path.join(destinationDir, entry), {
      recursive: true,
      force: true,
    })
  }
}
// Mirror every release-owned Skill into dist so the npm package and CLI
// launcher use the same immutable source trees without publishing source paths.
await rm(cordisxSkillsDestination, { recursive: true, force: true })
await mkdir(cordisxSkillsDestination, { recursive: true })
for (const skillName of bundledSkillNames) {
  await cp(
    path.join(cordisxSkillsSource, skillName),
    path.join(cordisxSkillsDestination, skillName),
    { recursive: true, force: false, errorOnExist: true },
  )
}

// npm bin linking can chmod an old output; fresh tsc output must pack identically.
await chmod(fileURLToPath(new URL('../dist/src/cli.js', import.meta.url)), 0o755)

const notificationStyles = '../src/renderer/notifications/styles.css'
const notificationDestination = new URL('../dist/src/renderer/notifications/styles.css', import.meta.url)
await mkdir(path.dirname(fileURLToPath(notificationDestination)), { recursive: true })
await copyFile(new URL(notificationStyles, import.meta.url), notificationDestination)

const dialogDestination = new URL('../dist/src/renderer/dialogs/styles.css', import.meta.url)
await mkdir(new URL('.', dialogDestination), { recursive: true })
await copyFile(new URL('../src/renderer/dialogs/styles.css', import.meta.url), dialogDestination)

// The adapter workspace releases independently; Host retains this exact built baseline offline.
const adapterDestination = fileURLToPath(new URL('../dist/codex-adapter', import.meta.url))
await rm(adapterDestination, { recursive: true, force: true })
await cp(new URL('../../codex-adapter/dist', import.meta.url), adapterDestination, { recursive: true })
async function bindBuiltinModules(directory) {
  const { readdir } = await import('node:fs/promises')
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) await bindBuiltinModules(file)
    else if (/\.(?:js|ts)$/u.test(entry.name)) {
      const source = await readFile(file, 'utf8')
      const target = path.relative(path.dirname(file), adapterDestination).split(path.sep).join('/')
      const channelTarget = path.relative(path.dirname(file), channelRuntimeDestination).split(path.sep).join('/')
      await writeFile(
        file,
        source.replace(
          /(['"])@cordisx\/channel-runtime\1/gu,
          (_all, quote) =>
            `${quote}${channelTarget.startsWith('.') ? channelTarget : `./${channelTarget}`}/index.js${quote}`,
        )
          .replace(
            /(['"])@cordisx\/codex-adapter(?:\/([^'"]+))?\1/gu,
            (_all, quote) => `${quote}${target.startsWith('.') ? target : `./${target}`}/adapter.mjs${quote}`,
          ),
      )
    }
  }
}
await bindBuiltinModules(fileURLToPath(new URL('../dist/src', import.meta.url)))
