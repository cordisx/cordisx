import { declaredImageSupport } from './model-image-support.js'
import type { CodexAppServerRpc } from './codex-app-server.js'

type TierModel = { additionalSpeedTiers?: unknown; serviceTiers?: unknown }

export function nativeModelHasFast(row: TierModel): boolean {
  return Array.isArray(row.serviceTiers)
      && row.serviceTiers.some(tier => tier?.id === 'priority' || tier?.id === 'fast')
    || Array.isArray(row.additionalSpeedTiers) && row.additionalSpeedTiers.includes('fast')
}

/** Resolve only model ids; account information never leaves the runtime owner. */
export async function nativeAccountModelCapabilities(server: CodexAppServerRpc) {
  const fast = new Set<string>()
  const imageInput = new Map<string, boolean>()
  try {
    const response = await server.request<{ account?: { type?: unknown; planType?: unknown } }>('account/read', {
      refreshToken: false,
    })
    const account = response.account
    if (account?.type === 'chatgpt' || account?.type === 'apiKey') {
      const paid = account.type === 'chatgpt' && typeof account.planType === 'string'
        && !['', 'free', 'unknown'].includes(account.planType)
      let cursor: string | undefined
      const seen = new Set<string>()
      const models = new Set<string>()
      for (;;) {
        const page = await server.request<
          {
            data: {
              model?: unknown
              hidden?: unknown
              inputModalities?: unknown
              serviceTiers?: unknown
              additionalSpeedTiers?: unknown
            }[]
            nextCursor?: unknown
          }
        >(
          'model/list',
          { modelProvider: 'openai', includeHidden: false, limit: 100, ...(cursor ? { cursor } : {}) },
        )
        if (!Array.isArray(page.data) || page.data.length > 100) throw Error('invalid native catalog')
        for (const model of page.data) {
          if (model.hidden !== false) continue
          if (typeof model.model !== 'string' || !model.model || models.has(model.model)) {
            throw Error('ambiguous native model')
          }
          models.add(model.model)
          if (paid && nativeModelHasFast(model)) fast.add(model.model)
          const images = declaredImageSupport(model.inputModalities)
          if (images !== undefined) imageInput.set(model.model, images)
        }
        if (page.nextCursor == null) break
        if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor) || seen.size >= 7) {
          throw Error('unverified catalog')
        }
        cursor = page.nextCursor
        seen.add(cursor)
      }
    }
  } catch {
    fast.clear()
    imageInput.clear()
  }
  return { fast, imageInput }
}

export async function nativeAccountFastModels(server: CodexAppServerRpc) {
  return (await nativeAccountModelCapabilities(server)).fast
}
