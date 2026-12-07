import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: message.id, result: { userAgent: 'synthetic' } }) + '\n')
  } else if (message.method === 'turn/start') {
    appendFileSync(process.env.FIXTURE_WIRE_PATH, 'one synthetic native write\n')
    // Deliberately never acknowledge this synthetic operation.
  }
})
