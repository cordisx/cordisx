/** @jsxImportSource react */
import type { ReasoningSliderProps } from '../../ui.js'
import { ProviderReasoningSlider } from '../model-provider-reasoning.js'

export const PUBLIC_REASONING_SLIDER_STYLES = `
:is([data-cordisx-app-theme="light"],[data-theme="light"]) .cxmp-reasoning{color-scheme:light}
:is([data-cordisx-app-theme="dark"],[data-theme="dark"]) .cxmp-reasoning{color-scheme:dark}
.cxmp-reasoning{position:relative;display:flex;align-items:center;min-width:0;flex:1 1 auto;height:44px;cursor:pointer;touch-action:none}
.cxmp-reasoning-rail{position:absolute;z-index:1;top:50%;right:0;left:0;height:24px;overflow:hidden;border-radius:9999px;background:color-mix(in srgb,var(--cx-text) 10%,transparent);pointer-events:none;transform:translateY(-50%)}
.cxmp-reasoning-fill{position:absolute;inset:0 auto 0 0;width:var(--cxmp-reasoning-fill-x);overflow:hidden;border-radius:inherit;background:light-dark(#68b8ee,#5aa9e5)}
.cxmp-reasoning-base-gradient,.cxmp-reasoning-gradient,.cxmp-reasoning-particles,.cxmp-reasoning-still-particles{position:absolute;inset:0;pointer-events:none}
.cxmp-reasoning-base-gradient{border-radius:inherit;background:linear-gradient(90deg,light-dark(#68b8ee,#5aa9e5),light-dark(#aa96e8,#9b87dc));opacity:0}
.cxmp-reasoning-gradient{width:200%;background:linear-gradient(90deg,light-dark(#68b8ee,#5aa9e5) 0%,light-dark(#aa96e8,#9b87dc) 25%,light-dark(#68b8ee,#5aa9e5) 50%,light-dark(#aa96e8,#9b87dc) 75%,light-dark(#68b8ee,#5aa9e5) 100%);opacity:0;transform:translateX(-50%)}
.cxmp-reasoning-particles{overflow:hidden;opacity:0}
.cxmp-reasoning-particle{position:absolute;left:-18px;border-radius:9999px;pointer-events:none}
.cxmp-reasoning-particle[data-tone="navy"]{background:light-dark(#203f80,#243b79)}
.cxmp-reasoning-particle[data-tone="blue"]{background:light-dark(#2766bb,#bbdcff)}
.cxmp-reasoning-particle[data-tone="violet"]{background:light-dark(#623fa9,#4a328d)}
.cxmp-reasoning-particle[data-tone="lilac"]{background:light-dark(#9361bd,#e4caf6)}
.cxmp-reasoning-still-particles{z-index:1;opacity:0}
.cxmp-reasoning[data-particles="true"] .cxmp-reasoning-still-particles{opacity:1}
.cxmp-reasoning-still-particles>span{position:absolute;width:3px;height:3px;border-radius:50%;background:light-dark(#345691,#bfb9ef);opacity:.68}
.cxmp-reasoning-still-particles>span:nth-child(3n+2){background:light-dark(#744eaa,#d2b7f5)}
.cxmp-reasoning-still-particles>span:nth-child(3n){background:light-dark(#2a72aa,#a6d2f4)}
.cxmp-reasoning-still-particles>span:nth-child(1){top:35%;left:8%}
.cxmp-reasoning-still-particles>span:nth-child(2){top:70%;left:17%;width:2px;height:2px;opacity:.45}
.cxmp-reasoning-still-particles>span:nth-child(3){top:25%;left:28%}
.cxmp-reasoning-still-particles>span:nth-child(4){top:62%;left:39%;width:2px;height:2px;opacity:.52}
.cxmp-reasoning-still-particles>span:nth-child(5){top:30%;left:51%}
.cxmp-reasoning-still-particles>span:nth-child(6){top:72%;left:63%;width:2px;height:2px;opacity:.43}
.cxmp-reasoning-still-particles>span:nth-child(7){top:39%;left:74%}
.cxmp-reasoning-still-particles>span:nth-child(8){top:65%;left:85%;width:2px;height:2px;opacity:.48}
.cxmp-reasoning-marks{position:absolute;z-index:2;inset:0 8px;display:flex;align-items:center;justify-content:space-between;pointer-events:none}
.cxmp-reasoning-marks>span{width:4px;height:4px;border-radius:50%;background:color-mix(in srgb,var(--cx-text) 46%,var(--cx-surface))}
.cxmp-reasoning-marks>span[data-active="true"]{background:light-dark(#293e75,#2b376d)}
.cxmp-reasoning input{position:relative;z-index:3;appearance:none;width:100%;height:44px;margin:0;border:0;outline:none;background:transparent;cursor:pointer;opacity:0;pointer-events:none}
.cxmp-reasoning input::-webkit-slider-runnable-track{height:44px;border:0;background:transparent}
.cxmp-reasoning input::-webkit-slider-thumb{appearance:none;width:1px;height:1px;margin-top:21px;border:0}
.cxmp-reasoning-thumb{position:absolute;z-index:4;top:50%;left:var(--cxmp-reasoning-thumb-x);width:16px;height:16px;border-radius:50%;background:white;box-shadow:0 1px 3px color-mix(in srgb,var(--cx-text) 24%,transparent);pointer-events:none;transform:translate(-50%,-50%)}
.cxmp-reasoning[data-dragging="true"] .cxmp-reasoning-thumb{transform:translate(-50%,-50%) scale(1.08)}
.cxmp-reasoning:has(input:focus-visible) .cxmp-reasoning-thumb{box-shadow:inset 0 0 0 2px light-dark(#aa96e8,#9b87dc),0 1px 3px color-mix(in srgb,var(--cx-text) 24%,transparent)}
.cxmp-reasoning[data-peak="true"] .cxmp-reasoning-base-gradient{opacity:1}
.cxmp-reasoning[data-hot="true"][data-peak="true"] .cxmp-reasoning-gradient{opacity:.35}
.cxmp-reasoning[data-flowing="true"] .cxmp-reasoning-particles{opacity:1}
.cxmp-reasoning[data-flowing="true"] .cxmp-reasoning-still-particles{opacity:0}
.cxmp-reasoning input:disabled{cursor:default}
.cxmp-reasoning[data-disabled="true"] .cxmp-reasoning-rail,.cxmp-reasoning[data-disabled="true"] .cxmp-reasoning-marks,.cxmp-reasoning[data-disabled="true"] .cxmp-reasoning-thumb{opacity:var(--cx-disabled,.5)}
.cxmp-reasoning[data-disabled="true"]{cursor:default}
@keyframes cxmp-reasoning-gradient-flow{from{transform:translateX(-50%)}to{transform:translateX(0)}}
@media (prefers-reduced-motion:no-preference){
.cxmp-reasoning-thumb{transition:left 260ms cubic-bezier(.19,.82,.22,1),transform 120ms ease,background-color 160ms ease}
.cxmp-reasoning-fill{transition:width 260ms cubic-bezier(.19,.82,.22,1)}
.cxmp-reasoning[data-peak="true"] .cxmp-reasoning-base-gradient{transition:opacity 220ms ease}
.cxmp-reasoning-gradient{animation:cxmp-reasoning-gradient-flow 3600ms linear infinite paused}
.cxmp-reasoning[data-peak="true"] .cxmp-reasoning-gradient{transition:opacity 280ms ease}
.cxmp-reasoning[data-hot="true"][data-peak="true"] .cxmp-reasoning-gradient{animation-play-state:running}
.cxmp-reasoning-particles,.cxmp-reasoning-still-particles{transition:opacity 280ms ease}
.cxmp-reasoning[data-dragging="true"] .cxmp-reasoning-thumb,.cxmp-reasoning[data-dragging="true"] .cxmp-reasoning-fill{transition:none}
}
@media (prefers-reduced-motion:reduce){
.cxmp-reasoning[data-hot="true"][data-peak="true"] .cxmp-reasoning-gradient,.cxmp-reasoning[data-flowing="true"] .cxmp-reasoning-particles,.cxmp-reasoning-gradient,.cxmp-reasoning-particles{opacity:0}
.cxmp-reasoning[data-particles="true"] .cxmp-reasoning-still-particles{opacity:1}
}
`

function joinClassName(...values: (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

/** Public Host-owned Codex reasoning effort slider for plugin menus and composers. */
export function PublicReasoningSlider({
  className,
  'aria-label': ariaLabel,
  options,
  value,
  disabled = false,
  pending = false,
  fast = false,
  onChange,
}: ReasoningSliderProps) {
  const efforts = options.map(option => option.value)
  const labels = new Map(options.map(option => [option.value, option.label]))
  return (
    <ProviderReasoningSlider
      className={joinClassName('cxr-ui-reasoning-slider', className)}
      efforts={efforts}
      value={value}
      disabled={disabled}
      pending={pending}
      fast={fast}
      label={ariaLabel}
      labelFor={effort => (effort !== undefined ? (labels.get(effort) ?? effort) : '')}
      commit={next => Promise.resolve(onChange(next))}
    />
  )
}
