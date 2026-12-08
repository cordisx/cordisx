import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reportNativeModelSelectionUnavailable } from '../packages/cli/src/renderer/native-model-availability-notice.js'

interface MockBinding {
  readonly key: string
  readonly pluginId: string
  active(): boolean
  presentation(): { readonly name: string }
}

interface MockNotice {
  readonly kind: string
  readonly type: string
  readonly message: string
  readonly description: string
}

const show = vi.fn((_notice: MockNotice) => undefined)
const dispose = vi.fn()
const bind = vi.fn((_owner: MockBinding) => ({ api: { show }, dispose }))
const notificationCenterForDocument = vi.fn((_document: Document) => ({ bind }))
vi.mock('../packages/cli/src/renderer/notifications/host.js', () => ({
  notificationCenterForDocument: (document: Document) => notificationCenterForDocument(document),
}))

const documentAt = (href?: string) => (href === undefined ? {} : { location: { href } }) as Document

describe('native model availability notice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(
    [
      ['app://-/index.html', 'en', 'unsupported', false],
      ['app://-/index.html', 'zh-CN', 'unsupported', false],
      ['app://-/index.html', 'en', 'unsupported', true],
      ['app://-/index.html', 'zh-CN', 'unsupported', true],
      ['app://-/index.html?initialRoute=%2Fchat', 'en', 'unsupported', false],
      ['app://-/index.html?initialRoute=%2Fchat', 'zh-CN', 'unsupported', true],
      ['app://-/index.html#/settings', 'en', 'unsupported', false],
      ['app://-/index.html#/settings', 'zh-CN', 'unsupported', false],
      ['app://-/index.html?thread=1#/workspace', 'en', 'unsupported', true],
      ['app://-/index.html?thread=1#/workspace', 'zh-CN', 'unsupported', false],
      ['app://-/index.html', 'en', undefined, true],
      ['app://-/index.html', 'zh-CN', undefined, true],
    ] as const,
  )(
    'reports %s (%s) notice once under Host ownership for compatibility=%s channel=%s and releases it',
    (href, locale, compatibility, hasCommandChannel) => {
      const stop = reportNativeModelSelectionUnavailable(documentAt(href), locale, {
        compatibility,
        hasCommandChannel,
      })
      expect(notificationCenterForDocument).toHaveBeenCalledTimes(1)
      expect(bind).toHaveBeenCalledTimes(1)
      expect(bind).toHaveBeenLastCalledWith(expect.objectContaining({
        key: 'host/native-model-selection',
        pluginId: 'cordisx',
      }))
      expect(show).toHaveBeenCalledTimes(1)
      const notice = show.mock.calls[0]![0]
      expect(notice).toMatchObject({ kind: 'native.model-selection.unavailable', type: 'warning' })
      if (compatibility === 'unsupported') {
        if (locale === 'en') {
          expect(notice.message).toMatch(/model provider switching.*incompatible/i)
          expect(notice.message).not.toMatch(/^cordisx is incompatible/i)
          expect(notice.description).toMatch(/native codex model selector/i)
          expect(notice.description).toMatch(/cordisx model services/i)
          expect(notice.description).toMatch(/compatible version/i)
          expect(notice.description).not.toMatch(/authoriz|permission|resend|retry/i)
        } else {
          expect(notice.message).toContain('模型服务商切换不兼容')
          expect(notice.message).not.toContain('CordisX')
          expect(notice.description).toContain('原生模型选择')
          expect(notice.description).toContain('CordisX 模型服务页')
          expect(notice.description).toContain('兼容版本')
          expect(notice.description).not.toMatch(/授权|重发|重试/)
        }
      } else {
        expect(notice.message).toBe(
          locale === 'en' ? 'Enhanced model switching is unavailable' : '增强模型切换暂不可用',
        )
        expect(notice.description).toMatch(locale === 'en' ? /adapter update/i : /更新适配/)
      }
      const binding = bind.mock.calls[0]![0]
      expect(binding.presentation()).toEqual({ name: 'CordisX' })
      expect(binding.active()).toBe(true)
      stop()
      expect(binding.active()).toBe(false)
      expect(dispose).toHaveBeenCalledTimes(1)
      stop()
      expect(dispose).toHaveBeenCalledTimes(1)
    },
  )

  it.each(
    [
      ['app://-/index.html', undefined, false],
      ['app://-/index.html?initialRoute=%2Fchat', undefined, false],
      ['app://-/index.html?initialRoute=%2Fchat', undefined, true],
      ['app://-/index.html#/settings', undefined, true],
      ['app://-/index.html?thread=1#/workspace', undefined, true],
      ['app://-/index.html?initialRoute=%2Favatar-overlay', 'unsupported', true],
      ['app://-/index.html#/avatar-overlay', 'unsupported', true],
      ['app://-/index.html?initialRoute=%2Fdetached-window', 'unsupported', true],
      ['app://-/index.html#/detached-window', 'unsupported', true],
      ['app://-/other.html', 'unsupported', true],
      ['about:blank', 'unsupported', false],
      ['not a valid url', 'unsupported', true],
      [undefined, 'unsupported', true],
    ] as const,
  )(
    'stays silent without touching notifications for url=%s compatibility=%s channel=%s',
    (href, compatibility, hasCommandChannel) => {
      for (const locale of ['en', 'zh-CN']) {
        const stop = reportNativeModelSelectionUnavailable(documentAt(href), locale, {
          compatibility,
          hasCommandChannel,
        })
        stop()
      }
      expect(notificationCenterForDocument).not.toHaveBeenCalled()
      expect(bind).not.toHaveBeenCalled()
      expect(show).not.toHaveBeenCalled()
      expect(dispose).not.toHaveBeenCalled()
    },
  )
})
