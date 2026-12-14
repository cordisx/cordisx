import emptyStateCss from './empty-state.css?inline'
import themeCss from './empty-state-illustration-theme.css?inline'
import { emptyStateIllustrations } from './empty-state-illustrations.js'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

/** Reuse the Host's existing artwork and status styles in both presentations. */
export const EMPTY_STATE_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : emptyStateCss
export const EMPTY_STATE_ILLUSTRATION_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : themeCss + '\n' + Object.values(emptyStateIllustrations).map(asset => asset.styles).join('\n')
