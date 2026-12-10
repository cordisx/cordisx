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

  it('associates empty composer text with one or more annotations and exposes directText only on single-comment steer', () => {
    const direct = wire.replace('my request\n', '\n')
    expect(nativeQueueAnnotatedText(direct)).toEqual({ text: '', annotations: nativeQueueAnnotations(row) })
    expect(nativeQueueAnnotatedText(direct, true))
      .toEqual({ text: '', annotations: nativeQueueAnnotations(row), directText: 'my comment' })
    const noComment = [{ ...row[0], annotation: '' }]
    expect(nativeQueueAnnotatedText(direct.replace('my comment', ''), true))
      .toEqual({ text: '', annotations: nativeQueueAnnotations(noComment) })
    const multi = [
      row[0],
      {
        id: 'annotation-two',
        text: 'second selection',
        source: { messageId: 'message-one', startOffset: 20, endOffset: 36 },
      },
    ]
    const multiWire = direct.replace(
      /\[.*\]/u,
      JSON.stringify(multi.map(({ id, text, annotation, source }) => ({ id, text, annotation, source }))),
    )
    expect(nativeQueueAnnotatedText(multiWire)).toEqual({ text: '', annotations: nativeQueueAnnotations(multi) })
    expect(nativeQueueAnnotatedText(multiWire, true)).toEqual({ text: '', annotations: nativeQueueAnnotations(multi) })
    expect(nativeQueueAnnotatedText(direct.replace(/\[.*\]/u, '[]'), true)).toBeNull()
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
