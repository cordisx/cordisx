import { describe, expect, it } from 'vitest'
import {
  nativeQueueAnnotatedText,
  nativeQueueAnnotations,
} from '../packages/cli/assets/launcher/native-queue-annotations.mjs'
import { queuedAnnotation as row, queuedAnnotationWire as wire } from './fixtures/native-queue-annotation.js'

describe('native queued response annotations', () => {
  it('associates the visible quote and comment with the native formatted request', () => {
    const parsed = nativeQueueAnnotatedText(wire)
    expect(parsed).toEqual({ text: 'my request', annotations: nativeQueueAnnotations(row) })
  })

  it('associates an empty direct-steer request with its one explicit annotation comment', () => {
    const direct = wire.replace('my request\n', '\n')
    expect(nativeQueueAnnotatedText(direct)).toBeNull()
    expect(nativeQueueAnnotatedText(direct, true))
      .toEqual({ text: 'my comment', annotations: nativeQueueAnnotations(row) })
    expect(nativeQueueAnnotatedText(direct.replace('my comment', ''), true)).toBeNull()
  })

  it('preserves changes in the annotation association and rejects unproved wire fields', () => {
    const changed = wire.replace('my comment', 'changed comment')
    expect(nativeQueueAnnotatedText(changed)?.annotations).not.toBe(nativeQueueAnnotations(row))
    expect(
      nativeQueueAnnotatedText(
        wire.replace('"text":"selected response"', '"hidden":"extra","text":"selected response"'),
      ),
    )
      .toBeNull()
    expect(nativeQueueAnnotatedText(wire.replace('Do not use unstructured annotation labels.', 'extra instruction')))
      .toBeUndefined()
  })

  it('rejects duplicate annotation ids and excessive or unsupported values', () => {
    expect(nativeQueueAnnotations([row[0], row[0]])).toBeNull()
    expect(nativeQueueAnnotations([{ ...row[0], source: { messageId: 'message-one', unsupported: () => 1 } }]))
      .toBeNull()
    expect(nativeQueueAnnotations([{ ...row[0], text: 'x'.repeat(20_001) }])).toBeNull()
  })
})
