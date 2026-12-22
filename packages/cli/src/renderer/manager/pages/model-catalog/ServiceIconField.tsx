import type { BrandIconV1 } from '@cordisx/protocol/brand-icon/v1'
import { useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
import { Select } from 'tdesign-react/es/select/index.js'
import {
  inferProviderBrand,
  PROVIDER_BRAND_KEYS,
  type ProviderBrandChoice,
} from '../../../../model-selector-branding.js'
import { HostBrandIcon } from '../../../host-ui/HostBrandIcon.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'

const RASTER_SCHEMA =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json'
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024
const TARGET_ICON_SIZE = 64
const MAX_BASE64_CHARS = 96 * 1024

const BRAND_LABELS: Readonly<Partial<Record<ProviderBrandChoice, string>>> = Object.freeze({
  anthropic: 'Anthropic',
  antigravity: 'Antigravity',
  ark: 'Ark / Agent Plan',
  'aws-bedrock': 'AWS Bedrock',
  'azure-foundry': 'Azure Foundry',
  'azure-openai': 'Azure OpenAI',
  cerebras: 'Cerebras',
  dashscope: 'DashScope',
  deepseek: 'DeepSeek',
  fireworks: 'Fireworks',
  gemini: 'Gemini',
  google: 'Google',
  'google-vertex': 'Google Vertex',
  groq: 'Groq',
  huggingface: 'Hugging Face',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  moonshot: 'Moonshot',
  opencode: 'OpenCode',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  siliconflow: 'SiliconFlow',
  together: 'Together',
  xai: 'xAI',
  zai: 'Z.AI',
  zhipu: 'Zhipu',
  generic: 'Generic',
})

function brandDisplayLabel(key: ProviderBrandChoice, zh: boolean): string {
  if (key === 'generic') return zh ? '通用图标' : 'Generic'
  return BRAND_LABELS[key] ?? key
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('READ_FAILED'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('READ_FAILED'))
    reader.readAsDataURL(file)
  })
}

function rasterizeImageToBrandIcon(file: File): Promise<BrandIconV1> {
  return new Promise((resolve, reject) => {
    void readFileAsDataUrl(file).then(src => {
      const img = new Image()
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = TARGET_ICON_SIZE
          canvas.height = TARGET_ICON_SIZE
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            reject(new Error('CANVAS_UNAVAILABLE'))
            return
          }
          const sw = img.naturalWidth || TARGET_ICON_SIZE
          const sh = img.naturalHeight || TARGET_ICON_SIZE
          const side = Math.min(sw, sh)
          const sx = Math.max(0, Math.floor((sw - side) / 2))
          const sy = Math.max(0, Math.floor((sh - side) / 2))
          ctx.clearRect(0, 0, TARGET_ICON_SIZE, TARGET_ICON_SIZE)
          ctx.drawImage(img, sx, sy, side, side, 0, 0, TARGET_ICON_SIZE, TARGET_ICON_SIZE)
          const dataUrl = canvas.toDataURL('image/png')
          const prefix = 'data:image/png;base64,'
          if (!dataUrl.startsWith(prefix)) {
            reject(new Error('ENCODE_FAILED'))
            return
          }
          const data = dataUrl.slice(prefix.length)
          if (!data || data.length > MAX_BASE64_CHARS) {
            reject(new Error('TOO_LARGE'))
            return
          }
          resolve(
            Object.freeze({
              kind: 'raster-image' as const,
              image: Object.freeze({
                $schema: RASTER_SCHEMA,
                contract: 'cordisx.raster-image-snapshot/v1' as const,
                schemaVersion: 1 as const,
                mediaType: 'image/png' as const,
                encoding: 'base64' as const,
                data,
                width: TARGET_ICON_SIZE,
                height: TARGET_ICON_SIZE,
              }),
            }),
          )
        } catch (error) {
          reject(error)
        }
      }
      img.onerror = () => reject(new Error('INVALID_IMAGE'))
      img.src = src
    }, reject)
  })
}

export function ServiceIconField({
  providerId,
  displayName,
  baseUrl,
  selectorBrand,
  icon,
  disabled,
  locale,
  onChange,
}: {
  readonly providerId: string
  readonly displayName: string
  readonly baseUrl: string
  readonly selectorBrand: ProviderBrandChoice | ''
  readonly icon: BrandIconV1 | undefined
  readonly disabled: boolean
  readonly locale: string
  readonly onChange: (
    next: { readonly selectorBrand: ProviderBrandChoice | ''; readonly icon: BrandIconV1 | undefined },
  ) => void
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | undefined>()
  const [uploading, setUploading] = useState(false)

  const hasCustomRaster = icon !== undefined && typeof icon !== 'string'
  const effectiveBrand = selectorBrand !== ''
    ? selectorBrand
    : inferProviderBrand({ providerId, title: displayName, baseUrl })
  const hasOverride = hasCustomRaster || selectorBrand !== ''

  const options = [
    { label: zh ? '自动识别' : 'Auto detect', value: '' },
    ...PROVIDER_BRAND_KEYS.map(key => ({ label: brandDisplayLabel(key, zh), value: key })),
    { label: brandDisplayLabel('generic', zh), value: 'generic' },
  ]

  const handleFile = async (file: File | undefined) => {
    if (!file) return
    setError(undefined)
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(zh ? '图片大小不能超过 2 MB' : 'Image must be smaller than 2 MB')
      return
    }
    setUploading(true)
    try {
      const nextIcon = await rasterizeImageToBrandIcon(file)
      onChange({ selectorBrand, icon: nextIcon })
    } catch {
      setError(zh ? '无法解析该图片，请选择 PNG/WebP/SVG/JPEG 文件' : 'Unable to parse image (PNG/WebP/SVG/JPEG)')
    } finally {
      setUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return (
    <div className="cxf-custom-field-control cxms-icon-field" data-service-icon-field="true">
      <div className="cxms-icon-field-row">
        <span className="cxms-icon-field-preview" aria-hidden="true" data-service-icon-preview="true">
          {hasCustomRaster
            ? <HostBrandIcon icon={icon} />
            : effectiveBrand !== undefined
            ? <ModelBrandIcon brand={effectiveBrand} kind="provider" />
            : <HostIcon token="action.settings" />}
        </span>
        <div className="cxms-icon-field-select">
          <Select
            value={selectorBrand}
            disabled={disabled || uploading}
            options={options}
            filterable
            placeholder={zh ? '自动识别' : 'Auto detect'}
            onChange={value => {
              setError(undefined)
              const next = (typeof value === 'string' ? value : '') as ProviderBrandChoice | ''
              onChange({ selectorBrand: next, icon: next !== '' ? undefined : icon })
            }}
          />
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/webp,image/svg+xml,image/jpeg,.png,.webp,.svg,.jpg,.jpeg"
          className="cxms-icon-field-file"
          data-service-icon-input="true"
          onChange={event => void handleFile(event.target.files?.[0])}
        />
        <Button
          tag="button"
          size="small"
          variant="outline"
          disabled={disabled || uploading}
          loading={uploading}
          data-service-icon-upload="true"
          onClick={() => fileInputRef.current?.click()}
        >
          {zh ? '上传图标' : 'Upload icon'}
        </Button>
        {hasOverride
          ? (
            <Button
              tag="button"
              size="small"
              variant="outline"
              disabled={disabled || uploading}
              data-service-icon-reset="true"
              onClick={() => {
                setError(undefined)
                onChange({ selectorBrand: '', icon: undefined })
              }}
            >
              {zh ? '恢复自动' : 'Reset auto'}
            </Button>
          )
          : null}
      </div>
      {error ? <p className="cxms-icon-field-error" role="alert">{error}</p> : null}
    </div>
  )
}
