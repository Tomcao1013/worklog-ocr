import type { SettingsItemOut, SettingsUpdateRequest, SettingUpdateItem } from '../api/types'

export interface SettingDraftState {
  resaveUrl?: boolean
  values: Record<string, unknown>
  cleared: Record<string, boolean>
}

function parseSettingNumber(raw: unknown, type: 'int' | 'float'): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  if (type === 'int') {
    const rawText = typeof raw === 'number' ? String(raw) : raw
    if (!/^-?\d+$/.test(rawText)) return null
    const value = Number(rawText)
    return Number.isSafeInteger(value) ? value : null
  }
  const text = String(raw).trim()
  if (!text) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

export function validateSettingField(item: SettingsItemOut, rawValue: unknown, clear = false): string | null {
  if (clear) return null

  if (item.is_secret) {
    // Blank secret means preserve existing value
    return null
  }

  if (item.value_type === 'bool') {
    return null
  }

  if (item.value_type === 'int' || item.value_type === 'float') {
    const num = parseSettingNumber(rawValue, item.value_type)
    if (num === null) {
      return item.value_type === 'int' ? `${item.label}必须为整数` : `${item.label}必须为有效数字`
    }
    if (item.constraints.min !== undefined && num < item.constraints.min) {
      return `${item.label}不能小于 ${item.constraints.min}`
    }
    if (item.constraints.max !== undefined && num > item.constraints.max) {
      return `${item.label}不能大于 ${item.constraints.max}`
    }
    return null
  }

  const strVal = String(rawValue ?? '').trim()
  if (item.constraints.choices && item.constraints.choices.length > 0) {
    if (!item.constraints.choices.includes(strVal)) {
      return `${item.label}必须为以下值之一：${item.constraints.choices.join(' / ')}`
    }
  }
  return null
}

export function buildSettingsUpdatePayload(
  originalItems: SettingsItemOut[],
  draft: SettingDraftState,
): SettingsUpdateRequest {
  const updates: SettingUpdateItem[] = []

  for (const item of originalItems) {
    const isCleared = Boolean(draft.cleared[item.key])
    const rawDraft = draft.values[item.key]

    if (item.is_secret) {
      if (isCleared) {
        updates.push({ key: item.key, clear: true, version: item.version })
      } else {
        const secretStr = String(rawDraft ?? '').trim()
        if (secretStr.length > 0) {
          updates.push({ key: item.key, value: secretStr, version: item.version })
        }
      }
      continue
    }

    if (isCleared) {
      updates.push({ key: item.key, clear: true, version: item.version })
      continue
    }

    if (rawDraft === undefined) continue
    let nextValue: unknown = rawDraft
    if (item.value_type === 'int' || item.value_type === 'float') {
      nextValue = parseSettingNumber(rawDraft, item.value_type)
      if (nextValue === null) continue
    } else if (item.value_type === 'bool') {
      nextValue = Boolean(rawDraft)
    } else {
      nextValue = String(rawDraft ?? '').trim()
    }

    if (nextValue !== item.value || (item.key === 'ocr.api_base_url' && item.needs_url_resave && draft.resaveUrl)) {
      updates.push({
        key: item.key,
        value: nextValue,
        version: item.version,
      })
    }
  }

  if (updates.some(item => item.key === 'ocr.api_key' && !item.clear)
    && !updates.some(item => item.key === 'ocr.api_base_url')) {
    const url = originalItems.find(item => item.key === 'ocr.api_base_url')
    if (url) updates.push({ key: url.key, value: url.value, version: url.version })
  }
  return { items: updates }
}
