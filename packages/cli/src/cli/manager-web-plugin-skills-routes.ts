import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  PluginSkillNotFoundError,
  PluginSkillValidationError,
  reconcilePluginSkills,
  setPluginSkillEnabled,
} from '../launcher/plugin-skills.js'
import { isGuestPrincipal, type ManagerPrincipal } from './manager-auth-principal.js'
import { handleAuthenticatedAgentPlanRoutes, handlePublicAgentPlanRoutes } from './manager-web-agent-plan-routes.js'

const MAX_BODY_BYTES = 8 * 1024
const PUT_ROUTE_RE = /^\/api\/plugin-skills\/([^/]+)\/([^/]+)$/u

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new PluginSkillValidationError('Request body too large.')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) {
    throw new PluginSkillValidationError('Request body is required.')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new PluginSkillValidationError('Request body must be valid JSON.')
  }
}

export async function handlePluginSkillsRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly homeDir: string
  readonly profileId: string
  readonly userHomeDir: string
  readonly principal: ManagerPrincipal
}): Promise<boolean> {
  const { request, response, url, homeDir, profileId, userHomeDir, principal } = input
  const pathname = url.pathname
  if (pathname !== '/api/plugin-skills' && !pathname.startsWith('/api/plugin-skills/')) {
    return false
  }
  if (isGuestPrincipal(principal)) {
    sendJson(response, 403, { error: { code: 'FORBIDDEN', message: 'Guest sessions cannot access plugin skills.' } })
    return true
  }
  const method = (request.method ?? 'GET').toUpperCase()

  if (pathname === '/api/plugin-skills') {
    if (method !== 'GET') {
      sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only GET is allowed.' } })
      return true
    }
    try {
      const skills = await reconcilePluginSkills({ homeDir, profileId, userHomeDir })
      sendJson(response, 200, { skills })
    } catch {
      sendJson(response, 500, {
        error: { code: 'PLUGIN_SKILLS_READ_FAILED', message: 'Failed to read plugin skills.' },
      })
    }
    return true
  }

  const match = PUT_ROUTE_RE.exec(pathname)
  if (!match?.[1] || !match[2]) {
    sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Unsupported plugin skills API path.' } })
    return true
  }
  if (method !== 'PUT') {
    sendJson(response, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Only PUT is allowed.' } })
    return true
  }

  let pluginId: string
  let skillName: string
  try {
    pluginId = decodeURIComponent(match[1])
    skillName = decodeURIComponent(match[2])
  } catch {
    sendJson(response, 400, { error: { code: 'INVALID_PLUGIN_SKILL', message: 'Malformed pluginId or skillName.' } })
    return true
  }

  try {
    const body = await readJsonBody(request)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new PluginSkillValidationError('Request body must be a JSON object.')
    }
    const enabled = (body as { enabled?: unknown }).enabled
    if (typeof enabled !== 'boolean') {
      throw new PluginSkillValidationError('Field "enabled" must be a boolean.')
    }
    const result = await setPluginSkillEnabled({
      homeDir,
      profileId,
      userHomeDir,
      pluginId,
      skillName,
      enabled,
    })
    sendJson(response, 200, result)
  } catch (error) {
    if (error instanceof PluginSkillValidationError) {
      sendJson(response, 400, { error: { code: error.code, message: error.message } })
      return true
    }
    if (error instanceof PluginSkillNotFoundError) {
      sendJson(response, 404, { error: { code: error.code, message: error.message } })
      return true
    }
    sendJson(response, 500, {
      error: { code: 'PLUGIN_SKILLS_UPDATE_FAILED', message: 'Failed to update plugin skill.' },
    })
  }
  return true
}

/** Handle authenticated Host extension routes (Agent Plan proxy + Plugin Skills). */
export async function handleManagerWebExtensionRoutes(input: {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly homeDir: string
  readonly profileId: string
  readonly userHomeDir: string
  readonly principal: ManagerPrincipal
}): Promise<boolean> {
  if (
    await handleAuthenticatedAgentPlanRoutes({
      request: input.request,
      response: input.response,
      url: input.url,
      homeDir: input.homeDir,
      principal: input.principal,
    })
  ) return true
  return await handlePluginSkillsRoutes(input)
}

export { handlePublicAgentPlanRoutes }
