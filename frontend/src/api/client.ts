const TOKEN_STORAGE_KEY = 'worklog_ocr_token'

type UnauthorizedHandler = () => void
let unauthorizedHandler: UnauthorizedHandler | null = null

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  unauthorizedHandler = handler
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY)
}

export function setStoredToken(token: string | null) {
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token)
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
  }
}

export class ApiError extends Error {
  status: number
  data: unknown

  constructor(message: string, status: number, data?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.data = data
  }
}

export function extractErrorDetail(data: unknown, fallback: string): string {
  if (typeof data === 'string' && data.trim()) {
    return data.trim()
  }
  if (data && typeof data === 'object' && 'detail' in data) {
    const detail = (data as { detail: unknown }).detail
    if (typeof detail === 'string' && detail.trim()) {
      return detail.trim()
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const messages = detail
        .map((item) => {
          if (typeof item === 'string') return item
          if (item && typeof item === 'object') {
            const msg = 'msg' in item && typeof item.msg === 'string' ? item.msg : ''
            const loc =
              'loc' in item && Array.isArray(item.loc)
                ? item.loc
                    .filter((part: unknown) => part !== 'body')
                    .map(String)
                    .join('.')
                : ''
            if (loc && msg) return `${loc}: ${msg}`
            return msg
          }
          return ''
        })
        .filter(Boolean)
      if (messages.length > 0) {
        return messages.join('；')
      }
    }
    if (detail && typeof detail === 'object') {
      if ('detail' in detail && typeof (detail as { detail: unknown }).detail === 'string') {
        return (detail as { detail: string }).detail
      }
      if ('message' in detail && typeof (detail as { message: unknown }).message === 'string') {
        return (detail as { message: string }).message
      }
    }
  }
  return fallback
}

async function parseErrorResponse(response: Response, fallback: string): Promise<{ detail: string; data: unknown }> {
  const contentType = response.headers.get('content-type') || ''
  const isJson = contentType.includes('application/json')
  const data = isJson ? await response.json().catch(() => null) : await response.text().catch(() => null)
  return {
    detail: extractErrorDetail(data, fallback),
    data,
  }
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown
  skipAuthRedirect?: boolean
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, headers: customHeaders, skipAuthRedirect, ...rest } = options
  const headers = new Headers(customHeaders)
  const token = getStoredToken()
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }

  let requestBody: BodyInit | undefined
  if (body instanceof FormData) {
    requestBody = body
  } else if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    requestBody = JSON.stringify(body)
  }

  const response = await fetch(path, {
    ...rest,
    headers,
    body: requestBody,
  })

  if (response.status === 401 && !skipAuthRedirect) {
    setStoredToken(null)
    unauthorizedHandler?.()
    throw new ApiError('登录已过期，请重新登录', 401)
  }

  const contentType = response.headers.get('content-type') || ''
  const isJson = contentType.includes('application/json')
  const data = isJson ? await response.json().catch(() => null) : await response.text().catch(() => null)

  if (!response.ok) {
    const detail = extractErrorDetail(data, `请求失败 (${response.status})`)
    throw new ApiError(detail, response.status, data)
  }

  return data as T
}

export async function fetchAuthenticatedBlobUrl(path: string, signal?: AbortSignal): Promise<string> {
  const token = getStoredToken()
  const headers = new Headers()
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  const response = await fetch(path, { headers, signal })
  if (response.status === 401) {
    setStoredToken(null)
    unauthorizedHandler?.()
    throw new ApiError('登录已过期，请重新登录', 401)
  }
  if (!response.ok) {
    const { detail, data } = await parseErrorResponse(response, `图片加载失败 (${response.status})`)
    throw new ApiError(detail, response.status, data)
  }
  const blob = await response.blob()
  return URL.createObjectURL(blob)
}

export async function downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<void> {
  const token = getStoredToken()
  const headers = new Headers()
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  const response = await fetch(path, { headers })
  if (response.status === 401) {
    setStoredToken(null)
    unauthorizedHandler?.()
    throw new ApiError('登录已过期，请重新登录', 401)
  }
  if (!response.ok) {
    const { detail, data } = await parseErrorResponse(response, `导出失败 (${response.status})`)
    throw new ApiError(detail, response.status, data)
  }
  const blob = await response.blob()
  const disposition = response.headers.get('content-disposition') || ''
  let filename = fallbackFilename
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  const plainMatch = disposition.match(/filename="?([^";]+)"?/i)
  if (utf8Match?.[1]) {
    filename = decodeURIComponent(utf8Match[1])
  } else if (plainMatch?.[1]) {
    filename = decodeURIComponent(plainMatch[1])
  }

  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
