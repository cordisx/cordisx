import { describe, expect, it } from 'vitest'
import { channelReplyGuidance } from '../packages/cli/src/launcher/channel-reply-guidance.js'

describe('Channel proactive reply guidance', () => {
  it.each([false, true])('allows selected multiple sends without exporting local reasoning, auto=%s', enabled => {
    const prompt = channelReplyGuidance(enabled).join('\n')
    expect(prompt).toContain('Reply naturally via the Channel CLI')
    expect(prompt).toContain('multiple sends allowed')
    expect(prompt).toContain('reliability disclaimers')
    expect(prompt).toContain('private reasoning/tool data/credentials')
    expect(prompt).toContain('distinct stable operationId')
    expect(prompt).toContain('never blindly retry')
    expect(prompt).toContain('No automatic background wakeup is scheduled')
  })

  it('preserves opt-in defaults and limits none to the exact eligible turn', () => {
    const manualPrompt = channelReplyGuidance(false).join('\n')
    expect(manualPrompt).toContain('Automatic final-response delivery is disabled')
    expect(manualPrompt).toContain('Keep your local final assistant response concise and factual')
    expect(manualPrompt).toContain('rather than repeating the outward reply verbatim')
    expect(manualPrompt).not.toContain('channel_reply_mode')

    const prompt = channelReplyGuidance(true).join('\n')
    expect(prompt).not.toContain('Keep your local final assistant response concise and factual')
    expect(prompt).not.toContain('Automatic final-response delivery is disabled')
    expect(prompt).toContain('as a fallback')
    expect(prompt).toContain('a progress message must NOT select none')
    expect(prompt).toContain('Host reconciles terminal-intent receipts and fences automatic delivery while uncertain')
    expect(prompt).toContain('legacy sends without terminal intent')
    expect(prompt).toContain('explicit silence')
    expect(prompt).toContain('for this turn only')
    expect(prompt).toContain('never change global forwarding settings')
  })
})
