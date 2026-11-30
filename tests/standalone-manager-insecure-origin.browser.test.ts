import type { ChildProcess } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import path from 'node:path'
import { expect, it } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { CdpClient, stopChrome } from './fixtures/native-browser-cdp.js'
import { launchChrome, waitForChromeTarget } from './fixtures/native-browser-launch.js'

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find(candidate => {
  if (!candidate || !path.isAbsolute(candidate)) return false
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
})

it.skipIf(chrome === undefined)(
  'explains insecure HTTP without consuming the one-time entry in a real browser',
  async () => {
    const publicOrigin = 'http://manager.example.test:28471'
    let web: Awaited<ReturnType<typeof startManagerWeb>> | undefined
    let profile: string | undefined
    let browser: ChildProcess | undefined
    let page: CdpClient | undefined
    let primaryFailed = false
    let primaryFailure: unknown
    const failures: Array<{ step: string; error: unknown }> = []
    try {
      web = await startManagerWeb({
        appId: 'codex',
        profileId: 'work',
        generation: 'owner-1',
        isCurrent: async () => true,
        request: async () => ({ status: 'unavailable' }),
      }, { publicOrigin })
      profile = await mkdtemp('/tmp/cx-insecure-manager-')
      const localPort = new URL(web.localOrigin).port
      const launched = launchChrome(chrome!, profile, [
        '--no-proxy-server',
        '--host-resolver-rules=MAP manager.example.test:28471 127.0.0.1:' + localPort,
      ])
      browser = launched.browser
      page = await CdpClient.connect(await waitForChromeTarget(profile, browser, launched.stderr))
      await page.send('Page.enable')
      const entry = new URL(web.url)
      entry.search = '?host=1'
      await page.send('Page.navigate', { url: entry.href })
      await expect.poll(
        () => page!.evaluate('document.querySelector("[data-cordisx-manager-startup] [role=status]")?.textContent'),
        { timeout: 15_000 },
      ).toContain('HTTPS')
      expect(await page.evaluate('isSecureContext')).toBe(false)
      expect(await page.evaluate('Boolean(navigator.serviceWorker)')).toBe(false)
      expect(await page.evaluate('location.hash')).toBe(entry.hash)
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const outgoing = request(web!.localOrigin + '/api/session', {
          method: 'POST',
          headers: { host: entry.host, origin: publicOrigin, 'content-type': 'application/json' },
        }, response => {
          response.resume()
          response.on('end', () => resolve(response.statusCode))
          response.on('error', reject)
        })
        outgoing.on('error', reject).end(JSON.stringify({ token: entry.hash.slice(1) }))
      })
      expect(status).toBe(200)
    } catch (error) {
      primaryFailed = true
      primaryFailure = error
    } finally {
      const cleanup = async (step: string, action: () => Promise<void>) => {
        try {
          await action()
        } catch (error) {
          failures.push({ step, error })
        }
      }
      await cleanup('CDP', async () => await page?.close())
      await cleanup('browser', async () => {
        if (browser) await stopChrome(browser)
      })
      await cleanup('web', async () => await web?.close())
      await cleanup('profile', async () => {
        if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      })
    }
    if (failures.length) {
      const details = failures.map(({ step, error }) => `${step}: ${error instanceof Error ? error.message : error}`)
      if (primaryFailed) {
        details.unshift(`test: ${primaryFailure instanceof Error ? primaryFailure.message : primaryFailure}`)
      }
      throw new AggregateError(
        [...(primaryFailed ? [primaryFailure] : []), ...failures.map(({ error }) => error)],
        `browser test cleanup failed: ${details.join('; ')}`,
      )
    }
    if (primaryFailed) throw primaryFailure
  },
  45_000,
)
