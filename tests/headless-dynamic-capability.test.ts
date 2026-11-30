import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  headlessDynamicSchemaSupported,
  headlessDynamicToolsAvailable,
} from '../packages/cli/src/launcher/headless-dynamic-capability.js'

it('requires the experimental start, request and response schema before enabling tools', () => {
  const start = {
    properties: { dynamicTools: {} },
    definitions: {
      DynamicToolSpec: {
        oneOf: [{
          properties: {
            type: { enum: ['function'] },
            name: {},
            description: {},
            inputSchema: {},
          },
        }],
      },
    },
  }
  const call = { properties: { threadId: {}, turnId: {}, tool: {}, arguments: {} } }
  const response = { properties: { success: {}, contentItems: {} } }
  expect(headlessDynamicSchemaSupported(start, call, response)).toBe(true)
  expect(headlessDynamicSchemaSupported(start, { properties: { tool: {} } }, response)).toBe(false)
  expect(headlessDynamicSchemaSupported({}, call, response)).toBe(false)
})

it('checks the executable in a temporary directory without forwarding unrelated environment values', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-dynamic-capability-'))
  const executable = path.join(root, 'codex-fixture')
  try {
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
if (process.env.UNRELATED_SECRET) process.exit(2)
const out = process.argv[process.argv.indexOf('--out') + 1]
fs.mkdirSync(path.join(out, 'v2'), { recursive: true })
const write = (name, value) => fs.writeFileSync(path.join(out, name), JSON.stringify(value))
write('v2/ThreadStartParams.json', { properties: { dynamicTools: {} }, definitions: { DynamicToolSpec: { oneOf: [{
  properties: { type: { enum: ['function'] }, name: {}, description: {}, inputSchema: {} }
}] } } })
write('DynamicToolCallParams.json', { properties: { threadId: {}, turnId: {}, tool: {}, arguments: {} } })
write('DynamicToolCallResponse.json', { properties: { success: {}, contentItems: {} } })
`,
    )
    await chmod(executable, 0o700)
    expect(
      await headlessDynamicToolsAvailable({
        executable,
        cwd: root,
        home: root,
        environment: { PATH: process.env.PATH, UNRELATED_SECRET: 'sentinel' },
      }),
    ).toBe(true)
    expect(
      await headlessDynamicToolsAvailable({
        executable: path.join(root, 'missing'),
        cwd: root,
        home: root,
        environment: { PATH: process.env.PATH },
      }),
    ).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
