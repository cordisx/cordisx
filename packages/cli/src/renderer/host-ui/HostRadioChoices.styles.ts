/** Shared Host controls retain native radio behavior; icons are decorative. */
export const HOST_RADIO_CHOICE_STYLES = String.raw`
  .cxf-segmented-option-label,
  .cxf-choice-label { display: inline-flex; min-width: 0; align-items: center; gap: 5px; line-height: 1; }
  :is(.cxf-segmented-option-label, .cxf-choice-label) .cordisx-host-icon { flex: none; width: 14px; height: 14px; }
  .cxf-choice-text { min-width: 0; overflow-wrap: anywhere; }
`
