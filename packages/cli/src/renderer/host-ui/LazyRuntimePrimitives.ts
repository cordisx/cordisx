import * as React from 'react'
import type { MessageComposerProps, ShortcutRecorderProps, SplitWorkbenchProps } from '../../ui.js'

const LazySplitWorkbenchImpl = React.lazy(async () => ({
  default: (await import('./SplitWorkbench.js')).SplitWorkbench,
}))

export function LazySplitWorkbench(props: SplitWorkbenchProps): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('div', {
        className: ['cxr-ui-split-workbench', props.className].filter(Boolean).join(' '),
      }),
    },
    React.createElement(LazySplitWorkbenchImpl, props),
  )
}

const LazyMessageComposerImpl = React.lazy(async () => ({
  default: (await import('./MessageComposer.js')).MessageComposer,
}))

export function LazyMessageComposer(props: MessageComposerProps): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('div', {
        className: ['cxr-message-composer', props.className].filter(Boolean).join(' '),
        style: props.style,
      }),
    },
    React.createElement(LazyMessageComposerImpl, props),
  )
}

const LazyShortcutRecorderImpl = React.lazy(async () => ({
  default: (await import('./ShortcutRecorder.js')).ShortcutRecorder,
}))

export function LazyShortcutRecorder(props: ShortcutRecorderProps): React.ReactElement {
  return React.createElement(
    React.Suspense,
    {
      fallback: React.createElement('span', { className: 'cxh-shortcut-control' }),
    },
    React.createElement(LazyShortcutRecorderImpl, props),
  )
}
