import { cloneBrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import type { BrandIconProps } from '../../ui.js'
import {
  inferModelBrand,
  inferProviderBrand,
  type ModelBrandChoice,
  type ProviderBrandChoice,
} from '../../model-selector-branding.js'
import { CodexBrandIcon } from './CodexBrandIcon.js'
import { HostBrandIcon } from './HostBrandIcon.js'
import { HostIcon } from './HostIcon.js'
import { ModelBrandIcon } from './ModelBrandIcon.js'

type BrandChoice = ProviderBrandChoice | ModelBrandChoice

const RUNTIME_ASSET_BRANDS: Readonly<Record<string, BrandChoice>> = Object.freeze({
  agy: 'antigravity',
  'agy-local': 'antigravity',
  antigravity: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  deepseek: 'deepseek',
  dsh: 'deepseek',
  opencode: 'opencode',
})

const PROVIDER_ASSET_BRANDS: Readonly<Record<string, BrandChoice>> = Object.freeze({
  'agent-plan': 'ark',
  agy: 'google',
  'agy-local': 'google',
  'agy-native': 'google',
  anthropic: 'claude',
  antigravity: 'antigravity',
  ark: 'ark',
  'ark-connector': 'ark',
  'aws-bedrock': 'aws-bedrock',
  'azure-foundry': 'azure-foundry',
  'azure-openai': 'azure-openai',
  bedrock: 'aws-bedrock',
  bigmodel: 'zai',
  'bytedance-ark': 'ark',
  cerebras: 'cerebras',
  claude: 'claude',
  dashscope: 'dashscope',
  deepseek: 'deepseek',
  doubao: 'doubao',
  fireworks: 'fireworks',
  gemini: 'gemini',
  google: 'google',
  'google-vertex': 'google-vertex',
  huggingface: 'huggingface',
  kimi: 'kimi',
  minimax: 'minimax',
  moonshot: 'moonshot',
  moonshotai: 'moonshot',
  'native:agy': 'google',
  openai: 'openai',
  opencode: 'opencode',
  'opencode-go': 'opencode',
  'opencode-zen': 'opencode',
  openrouter: 'openrouter',
  siliconflow: 'siliconflow',
  together: 'together',
  vertex: 'google-vertex',
  'volcengine-ark': 'ark',
  xai: 'xai',
  'x-ai': 'xai',
  zai: 'zai',
  'z-ai': 'zai',
  zhipu: 'zai',
})

function validateBrandIcon(icon: BrandIconV1 | undefined): BrandIconV1 | undefined {
  if (icon === undefined) return undefined
  try {
    return cloneBrandIconV1(icon)
  } catch {
    return undefined
  }
}

function normalizedId(id: string | undefined): string | undefined {
  if (typeof id !== 'string') return undefined
  const value = id.trim().toLowerCase()
  return value || undefined
}

function resolveModelChoice(id: string | undefined, label: string | undefined): ModelBrandChoice | undefined {
  const exact = normalizedId(id)
  if (exact !== undefined) {
    const inferred = inferModelBrand(exact, label)
    if (inferred !== undefined) return inferred
    if (/^(?:openai[/:])?(?:chatgpt|codex-mini)(?:[-_.]|$)/u.test(exact)) return 'openai'
    return undefined
  }
  return inferModelBrand('', label)
}

function resolveBrandGlyph(
  kind: BrandIconProps['kind'],
  id: string | undefined,
  label: string | undefined,
  icon: BrandIconV1 | undefined,
) {
  const validatedIcon = validateBrandIcon(icon)
  const key = normalizedId(id)

  if (kind === 'runtime') {
    if (key === 'codex') return <CodexBrandIcon />
    if (key !== undefined && Object.hasOwn(RUNTIME_ASSET_BRANDS, key)) {
      return <ModelBrandIcon brand={RUNTIME_ASSET_BRANDS[key]} kind="provider" />
    }
    if (validatedIcon !== undefined && validatedIcon !== 'host:settings') {
      return <HostBrandIcon icon={validatedIcon} />
    }
    return <HostIcon token="navigation.runtime" />
  }

  if (kind === 'provider') {
    if (validatedIcon !== undefined && typeof validatedIcon !== 'string') {
      return <HostBrandIcon icon={validatedIcon} />
    }
    if (key !== undefined && Object.hasOwn(PROVIDER_ASSET_BRANDS, key)) {
      return <ModelBrandIcon brand={PROVIDER_ASSET_BRANDS[key]} kind="provider" />
    }
    const inferred = inferProviderBrand({
      ...(id === undefined ? {} : { providerId: id }),
      ...(label === undefined ? {} : { title: label }),
    })
    if (inferred !== undefined) {
      return <ModelBrandIcon brand={inferred} kind="provider" />
    }
    if (validatedIcon !== undefined) {
      return <HostBrandIcon icon={validatedIcon} />
    }
    return <HostIcon token="action.settings" />
  }

  const modelBrand = resolveModelChoice(id, label)
  return <ModelBrandIcon brand={modelBrand} kind="model" />
}

/** Public Host-owned brand icon wrapper reusing Host's bundled assets and theme projection. */
export function PublicBrandIcon({
  kind,
  id,
  label,
  icon,
  size = 16,
  className,
  ...props
}: BrandIconProps) {
  return (
    <span
      {...props}
      className={['cxr-ui-brand-icon', className].filter(Boolean).join(' ')}
      data-brand-kind={kind}
      data-size={size}
      aria-hidden="true"
      draggable={false}
    >
      {resolveBrandGlyph(kind, id, label, icon)}
    </span>
  )
}
