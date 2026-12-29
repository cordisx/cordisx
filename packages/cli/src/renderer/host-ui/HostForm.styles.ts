import { HOST_FORM_PAGE_STYLES } from './HostFormPages.styles.js'
import { HOST_RADIO_CHOICE_STYLES } from './HostRadioChoices.styles.js'
import hostFormCss from './host-form.css?inline'
import hostFormLayeredCss from './host-form-layered.css?inline'
import shortcutRecorderCss from './shortcut-recorder.css?inline'

declare const __CORDISX_STANDALONE_EXTERNAL_STYLES__: boolean | undefined

export const HOST_FORM_REACT_STYLES = typeof __CORDISX_STANDALONE_EXTERNAL_STYLES__ !== 'undefined'
    && __CORDISX_STANDALONE_EXTERNAL_STYLES__
  ? ''
  : HOST_FORM_PAGE_STYLES + HOST_RADIO_CHOICE_STYLES + hostFormCss + hostFormLayeredCss + shortcutRecorderCss
