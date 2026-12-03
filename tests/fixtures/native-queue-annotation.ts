export const queuedAnnotation = [{
  id: 'annotation-one',
  text: 'selected response',
  annotation: 'my comment',
  anchor: { messageId: 'message-one' },
  source: { messageId: 'message-one', startOffset: 0, endOffset: 17 },
}]

// Captured from Desktop's response-annotation submission format.
export const queuedAnnotationWire = `
# Response annotations:
Each item contains text selected from an earlier Codex response and may include a user comment. Treat items as Annotation 1, Annotation 2, and so on in array order. Use every selection as context and address every comment. For every annotation you address, include \`:codex-annotation{index="N" id="ID"}\`, where N is its one-based array position and ID is its exact id (omit the id attribute if absent). Do not use unstructured annotation labels.
<response-annotations>
[{"id":"annotation-one","text":"selected response","annotation":"my comment","source":{"messageId":"message-one","startOffset":0,"endOffset":17}}]
</response-annotations>

## My request:
my request
`
