import type { IncomingMessage, ServerResponse } from 'node:http'

export function managerWebJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

export async function managerWebBody(request: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    length += chunk.length
    if (length > maxBytes) throw new Error('REQUEST_TOO_LARGE')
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
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
}

export const MANAGER_WEB_PWA_FILES: Readonly<Record<string, string>> = {
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/pwa-icon-192.png': 'pwa-icon-192.png',
  '/pwa-icon-512.png': 'pwa-icon-512.png',
  '/pwa-icon-maskable-512.png': 'pwa-icon-maskable-512.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
}

export function applyManagerWebAssetHeaders(pathname: string, response: ServerResponse): void {
  if (
    pathname === '/manifest.webmanifest'
    || pathname === '/manager-resource-worker.js'
    || pathname === '/manager/manager-resource-worker.js'
  ) {
    response.setHeader('cache-control', 'no-cache')
  } else if (Object.hasOwn(MANAGER_WEB_PWA_FILES, pathname)) {
    response.setHeader('cache-control', 'private, max-age=3600')
  }
  if (pathname === '/manager-resource-worker.js') {
    response.setHeader('service-worker-allowed', '/')
  } else if (pathname === '/manager/manager-resource-worker.js') {
    response.setHeader('service-worker-allowed', '/manager/')
  }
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
