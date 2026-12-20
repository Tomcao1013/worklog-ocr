import type { SettingsItemOut, SettingsUpdateRequest, SettingUpdateItem } from '../api/types'

export interface SettingDraftState {
  values: Record<string, unknown>
  cleared: Record<string, boolean>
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
    const num = typeof rawValue === 'number' ? rawValue : Number(String(rawValue ?? '').trim())
    if (String(rawValue ?? '').trim() === '' || Number.isNaN(num)) {
      return `${item.label}必须为有效数字`
    }
    if (item.value_type === 'int' && !Number.isInteger(num)) {
      return `${item.label}必须为整数`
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

    let nextValue: unknown = rawDraft
    if (item.value_type === 'int') {
      nextValue = parseInt(String(rawDraft ?? ''), 10)
    } else if (item.value_type === 'float') {
      nextValue = parseFloat(String(rawDraft ?? ''))
    } else if (item.value_type === 'bool') {
      nextValue = Boolean(rawDraft)
    } else {
      nextValue = String(rawDraft ?? '').trim()
    }

    if (nextValue !== item.value) {
      updates.push({
        key: item.key,
        value: nextValue,
        version: item.version,
      })
    }
  }

  return { items: updates }
}
