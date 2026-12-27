export const TOKEN_STORAGE_KEY = 'worklog_ocr_token'

type UnauthorizedHandler = () => Promise<string> | void
let unauthorizedHandler: UnauthorizedHandler | null = null
// Pin requests to this tab's account even before a storage event is delivered.
let sessionToken: string | null | undefined

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  unauthorizedHandler = handler
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY)
}

export function setRequestToken(token: string | null) {
  sessionToken = token
}

export function setStoredToken(token: string | null) {
  setRequestToken(token)
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token)
  else localStorage.removeItem(TOKEN_STORAGE_KEY)
}

export class ApiError extends Error {
  status: number
  data: unknown
  retryAfterSeconds?: number
  mockExportConfirmRequired = false

  constructor(message: string, status: number, data?: unknown, retryAfterSeconds?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.data = data
    this.retryAfterSeconds = retryAfterSeconds
  }
}

const fields: Record<string, string> = {
  quantity: '数量', unit_price: '单价', amount: '金额', staff_name: '姓名', staff_code: '工号',
  work_date: '工作日期', product_spec: '规格', process_type: '工序', unit: '单位', note: '备注',
  username: '账号', password: '密码', records: '明细', workshop: '车间', review_comment: '审核意见',
}

export function extractErrorDetail(data: unknown, fallback: string): string {
  if (typeof data === 'string') return data.trim() || fallback
  if (!data || typeof data !== 'object') return fallback
  const detail = 'detail' in data ? data.detail : data
  if (typeof detail === 'string') return detail.trim() || fallback
  if (Array.isArray(detail)) {
    return detail.map(item => {
      if (typeof item === 'string') return item
      const loc = Array.isArray(item?.loc) ? item.loc.join('.') : String(item?.loc ?? '')
      const row = loc.match(/(?:^|\.)records\.(\d+)(?:\.|$)/)
      const prefix = row ? `第 ${Number(row[1]) + 1} 行` : ''
      const field = fields[loc.split('.').pop() ?? ''] ?? '输入内容'
      const reason = item?.type === 'missing' ? '不能为空'
        : /[\u4e00-\u9fff]/.test(item?.msg) ? `：${item.msg}` : '格式有误'
      return `${prefix}${field}${reason}，请修改后重试`
    }).join('；') || fallback
  }
  if (detail && typeof detail === 'object') {
    if ('detail' in detail && typeof detail.detail === 'string') return detail.detail
    if ('message' in detail && typeof detail.message === 'string') return detail.message
  }
  return fallback
}

export function displaySystemText(text: string): string {
  return text.replace(/主数据/g, '基础资料')
    .replace(/排水(?:模式)?/g, '暂停新上传')
    .replace(/在途(?:写请求|写入)/g, '正在保存的修改')
}

export function translateError(err: unknown): string {
  if (err instanceof ApiError && err.status === 422) return displaySystemText(extractErrorDetail(err.data, '提交内容有误，请检查后重试'))
  if (err instanceof ApiError) {
    if (err.status === 409 && /(?:提交单|单据|工单)已被(?:其他(?:窗口|人))?修改/.test(err.message)) {
      return '这张工单已被其他人修改，请先对比差异再保存'
    }
    if (err.message.includes('在途写请求或识别任务')) return '仍有数据正在保存或图片正在识别，暂时无法停止服务'
    return displaySystemText(err.message)
  }
  if (err instanceof TypeError) return '无法连接服务器，请检查网络后重试'
  return err instanceof Error ? err.message : '请求失败，请稍后重试'
}

function retryDelay(header: string | null) {
  if (!header) return undefined
  if (/^\d+$/.test(header)) return Number(header)
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : undefined
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown
  skipAuthRedirect?: boolean
  timeoutMs?: number
}

async function readData(response: Response) {
  if (response.status === 204) return null
  return response.headers.get('content-type')?.includes('application/json') ? response.json() : response.text()
}

async function request<T>(path: string, options: RequestOptions, read: (response: Response) => Promise<T>, retried = false): Promise<T> {
  const { body, headers: customHeaders, skipAuthRedirect, timeoutMs = 30_000, signal, ...rest } = options
  const headers = new Headers(customHeaders)
  const token = sessionToken === undefined ? getStoredToken() : sessionToken
  const expired = new ApiError('登录已过期，请重新登录后重试', 401)
  if (!skipAuthRedirect && (sessionToken === null || token !== getStoredToken())) throw expired
  if (token && path !== '/api/auth/login') headers.set('Authorization', `Bearer ${token}`)
  let requestBody: BodyInit | undefined
  if (body instanceof FormData) requestBody = body
  else if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    requestBody = JSON.stringify(body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const abort = () => controller.abort(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    const response = await fetch(path, { ...rest, headers, body: requestBody, signal: controller.signal })
    if (response.ok) return await read(response)
    if (response.status !== 401 || skipAuthRedirect) {
      const data = await readData(response).catch(() => null)
      const fallback = response.status === 429 ? '请求过于频繁，请稍后重试'
        : response.status === 409 ? '数据已变更，请核对最新内容后重试' : '请求失败，请稍后重试'
      if (response.status >= 500 && typeof data === 'string') throw new ApiError(fallback, response.status, data)
      const delay = response.status === 429 ? retryDelay(response.headers.get('Retry-After')) : undefined
      const error = new ApiError(extractErrorDetail(data, fallback), response.status, data, delay)
      error.mockExportConfirmRequired = response.headers.get('X-Mock-Export-Confirm-Required') === '1'
      throw error
    }
  } catch (err) {
    if (signal?.aborted) throw err
    if (controller.signal.aborted) {
      const readOnly = ['GET', 'HEAD'].includes(options.method?.toUpperCase() ?? 'GET')
      throw new ApiError(readOnly ? '请求超时，请检查网络后重试' : '请求超时，暂不确定服务器是否已收到，请先同步最新状态', 408)
    }
    if (err instanceof TypeError) throw new ApiError(translateError(err), 0)
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }

  // Only replay an explicit 401, never a timeout or an ambiguous write failure.
  if (!token || token !== getStoredToken()) throw expired
  const renewed = await unauthorizedHandler?.()
  if (retried || !renewed || renewed !== getStoredToken() || signal?.aborted) throw expired
  return request(path, options, read, true)
}

export function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return request<T>(path, options, readData)
}

export function fetchAuthenticatedBlobUrl(path: string, signal?: AbortSignal): Promise<string> {
  return request(path, { signal }, async response => URL.createObjectURL(await response.blob()))
}

export type ExportPurpose = 'formal' | 'mock_demo' | 'non_approved_preview'

export interface ExportDownloadReceipt {
  filename: string
  submissionCount: number | null
  employeeCount: number | null
  totalAmount: number | null
  purpose: ExportPurpose | null
  reexport: boolean
}

export function parseExportReceiptHeaders(
  headers: Headers | Record<string, string | null | undefined>,
  fallbackFilename: string,
): ExportDownloadReceipt {
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers)
  const values = new Map<string, string>()
  for (const [name, value] of entries) {
    if (value != null) values.set(name.toLowerCase(), value.trim())
  }
  const disposition = values.get('content-disposition') ?? ''
  const encoded = disposition.match(/(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\s]+)/i)?.[1]
  const plain = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i)
  let filename = plain?.[1]?.replace(/\\(.)/g, '$1') || plain?.[2]?.trim() || fallbackFilename
  if (encoded) {
    try {
      filename = decodeURIComponent(encoded)
    } catch {
      // 无效的 UTF-8 编码不应阻止使用普通文件名下载。
    }
  }
  function count(name: string) {
    const raw = values.get(name) ?? ''
    return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
  }
  const amount = values.get('x-export-total-amount') ?? ''
  const purpose = values.get('x-export-purpose')
  return {
    filename,
    submissionCount: count('x-export-submission-count'),
    employeeCount: count('x-export-employee-count'),
    totalAmount: /^-?\d+\.\d{2}$/.test(amount) && Number.isFinite(Number(amount)) ? Number(amount) : null,
    purpose: purpose === 'formal' || purpose === 'mock_demo' || purpose === 'non_approved_preview' ? purpose : null,
    reexport: values.get('x-export-reexport') === '1',
  }
}

export async function downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<ExportDownloadReceipt> {
  const { blob, receipt } = await request(path, { timeoutMs: 120_000 }, async response => ({
    blob: await response.blob(), receipt: parseExportReceiptHeaders(response.headers, fallbackFilename),
  }))
  if (!blob.size) throw new Error('下载文件为空，请重试')
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = receipt.filename
  document.body.appendChild(link)
  try {
    link.click()
    return receipt
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
