import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SchemaFormFieldV1 } from '../../ui.js'
import { DialogCenter, type DialogEntry } from './model.js'

const LazySchemaForm = lazy(async () => ({
  default: (await import('../host-ui/SchemaForm.js')).SchemaForm,
}))

function FormBody({ entry, center }: { entry: DialogEntry; center: DialogCenter }) {
  const form = entry.form!
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() =>
    Object.fromEntries(
      form.fields.map(
        field => [
          field.id,
          field.initialValue ?? (field.type === 'boolean' ? false : field.type === 'number' ? 0 : ''),
        ],
      ),
    )
  )
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  useEffect(() => {
    entry.handle.update({
      ...form,
      footer: {
        secondaryActions: [{
          id: 'cancel',
          label: center.copy.cancel,
          onAction: async () => {
            await entry.handle.close('cancel')
          },
        }],
        primaryAction: {
          id: 'submit',
          label: form.submitLabel,
          onAction: async signal => {
            const next: Record<string, string> = {}
            for (const field of form.fields) {
              const value = values[field.id]
              const measure = typeof value === 'string' ? value.trim().length : value
              if (
                typeof value !== field.type || typeof value === 'number' && !Number.isFinite(value)
                || field.required && (value === '' || value === false || typeof value === 'string' && !value.trim())
                || typeof measure === 'number'
                  && (field.min !== undefined && measure < field.min || field.max !== undefined && measure > field.max)
              ) next[field.id] = center.copy.cancel === '取消' ? '请检查此项' : 'Please check this value'
            }
            setErrors(next)
            if (Object.keys(next).length > 0) return
            await form.submit(values, signal)
            if (!signal.aborted) center.finish(entry, { status: 'completed', actionId: 'submit' })
          },
        },
      },
    })
  }, [values, form, entry, center])
  const locale = center.copy.cancel === '取消' ? 'zh-CN' : 'en-US'
  const fields = useMemo<readonly SchemaFormFieldV1[]>(
    () =>
      form.fields.map(field => ({
        key: field.id,
        type: field.type,
        label: field.label,
        required: field.required ?? false,
        ...(field.min === undefined ? {} : { min: field.min }),
        ...(field.max === undefined ? {} : { max: field.max }),
      })),
    [form.fields],
  )
  return (
    <Suspense fallback={null}>
      <LazySchemaForm
        identity={`dialog-form-${entry.options.kind}`}
        fields={fields}
        value={values}
        locale={locale}
        fieldErrors={errors}
        onChange={next => {
          const updated: Record<string, string | number | boolean> = {}
          const cleared: string[] = []
          for (const field of form.fields) {
            const candidate = next.value[field.id]
            const resolved = typeof candidate === 'string' || typeof candidate === 'number'
                || typeof candidate === 'boolean'
              ? candidate
              : values[field.id]!
            updated[field.id] = resolved
            if (resolved !== values[field.id]) cleared.push(field.id)
          }
          setValues(updated)
          if (cleared.length > 0) {
            setErrors(current => {
              let changed = false
              const copy = { ...current }
              for (const id of cleared) {
                if (id in copy) {
                  delete copy[id]
                  changed = true
                }
              }
              return changed ? copy : current
            })
          }
        }}
      />
    </Suspense>
  )
}
export function mountDialogForm(container: HTMLElement, entry: DialogEntry, center: DialogCenter) {
  const seat = container.ownerDocument.createElement('div')
  container.append(seat)
  const root = createRoot(seat)
  root.render(<FormBody entry={entry} center={center} />)
  return () => {
    root.unmount()
    seat.remove()
  }
}
