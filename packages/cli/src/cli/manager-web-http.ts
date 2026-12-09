import type { IncomingMessage, ServerResponse } from 'node:http'

export function managerWebJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

export async function managerWebBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    length += chunk.length
    if (length > 1_048_576) throw new Error('REQUEST_TOO_LARGE')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

export function managerWebObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export const MANAGER_WEB_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

export const MANAGER_WEB_MANAGEMENT_KINDS = new Set([
  'source-add',
  'source-edit',
  'source-set-enabled',
  'source-remove',
  'catalog-hide',
  'catalog-unhide',
  'plugin-plan-local',
  'plugin-plan-marketplace',
  'plugin-enable',
  'plugin-disable',
  'plugin-uninstall',
  'plugin-execute-plan',
])
