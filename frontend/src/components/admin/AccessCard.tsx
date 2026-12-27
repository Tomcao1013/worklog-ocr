import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { translateError } from '../../api/client'
import { systemApi } from '../../api/endpoints'
import type { AccessCardInfo } from '../../api/types'
import { Button } from '../ui/Button'

export interface AccessCardProps {
  compact?: boolean
  title?: string
  className?: string
}

// Only share the two service origins, never credentials, query strings or account details.
function serviceOrigin(value: string) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('访问地址无效，请联系部署管理员')
  return url.origin
}

export function AccessCard({ compact = false, title = '局域网访问名片', className = '' }: AccessCardProps) {
  const [card, setCard] = useState<Pick<AccessCardInfo, 'lan_url' | 'hostname_url' | 'is_mock_mode'>>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [copy, setCopy] = useState<'idle' | 'copying' | 'manual' | 'copied'>('idle')

  useEffect(() => {
    let active = true
    systemApi.getAccessCard().then(({ lan_url, hostname_url, is_mock_mode }) => {
      if (active) setCard({ lan_url: serviceOrigin(lan_url), hostname_url: serviceOrigin(hostname_url), is_mock_mode })
    }).catch(err => { if (active) setError(translateError(err)) })
    return () => { active = false }
  }, [attempt])

  useEffect(() => {
    if (copy !== 'copied') return
    const timer = window.setTimeout(() => setCopy('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [copy])

  const mode = card?.is_mock_mode ? '模拟识别，请勿用于正式计薪' : '真实识别'
  const text = card ? `工单识别系统（${mode}）\n请连接公司局域网，用浏览器打开 ${card.lan_url}\n备用地址：${card.hostname_url}\n请使用个人财务账号登录。` : ''

  async function copyCard() {
    setCopy('copying')
    try {
      if (!navigator.clipboard?.writeText) return setCopy('manual')
      await navigator.clipboard.writeText(text)
      setCopy('copied')
    } catch {
      setCopy('manual')
    }
  }

  return <section className={`${compact ? 'space-y-2' : 'wl-panel space-y-3'} min-w-0 text-sm text-slate-700 ${className}`}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className={`${compact ? 'font-medium' : 'wl-section-title'} text-slate-900`}>{title}</h3>
      {card && <Button type="button" variant="outline" size={compact ? 'sm' : 'md'} className="min-w-32"
        loading={copy === 'copying'} disabled={copy === 'copied'} aria-live="polite" onClick={copyCard}>
        {copy === 'copied' ? <><Check aria-hidden size={16} />已复制</> : <><Copy aria-hidden size={16} />复制访问名片</>}
      </Button>}
    </div>
    {error ? <div role="alert" className="flex flex-wrap items-center gap-2 text-wl-danger">
      名片读取失败：{error}
      <Button type="button" variant="outline" onClick={() => { setError(''); setAttempt(n => n + 1) }}>重试</Button>
    </div> : !card ? <p role="status">正在读取访问名片…</p> : <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt>局域网地址</dt><dd className="select-all break-all font-medium text-slate-900">{card.lan_url}</dd>
        <dt>备用主机名地址</dt><dd className="select-all break-all">{card.hostname_url}</dd>
      </dl>
      <p className="text-slate-600">请同事连接公司局域网，用浏览器打开地址并使用个人财务账号登录。打不开时可试用备用地址。</p>
      {card.is_mock_mode && <p className="font-medium text-wl-warning">{mode}</p>}
      {copy === 'manual' && <label className="block">
        <span role="status" className="text-wl-warning">浏览器无法自动复制，请手动复制下方名片（Ctrl/⌘ + C）。</span>
        <textarea autoFocus readOnly rows={5} value={text} aria-label="访问名片文本" onFocus={event => event.currentTarget.select()}
          className="mt-2 block w-full rounded-md border border-slate-300 bg-slate-50 p-2" />
      </label>}
    </>}
  </section>
}
