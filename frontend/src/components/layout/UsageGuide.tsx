import { useState } from 'react'
import type { Role } from '../../api/types'
import { formatShortcutKeys, useShortcuts } from '../../utils/keyboard'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'

export interface UsageGuideProps {
  open: boolean
  role: Role
  onClose: () => void
  onReplayGuide?: () => void
}

const steps = {
  finance: [
    '选好记账日期，选择、拖入或粘贴工单图片，也可以用手机扫码上传。',
    '按「纸面顺序」逐行对照原图，再切到「分类小计」核对数量和金额。',
    '点击「下一处问题」，改正错误并核实提醒。确认已保存后提交审核。',
  ],
  admin: [
    '首次上线请初始管理员修改密码，再到「基础资料」导入正式员工和工价。',
    '创建财务账号，配置真实识别并请财务上传工单实测。模拟识别不算实测。',
    '在「审核总览」打开待审核工单，先看金额变动，再核实异常。确认无误后通过，否则写清原因并退回修改。',
    '结束工作前核对待审核和待导出工单。没有待审核工单时，等待财务提交即可。',
  ],
}

function GuideChapters({ role, onClose, onReplayGuide }: Omit<UsageGuideProps, 'open'>) {
  const [chapter, setChapter] = useState('快速上手')
  const shortcuts = useShortcuts()
  const admin = role === 'admin'
  const chapters = ['快速上手', '常见问题', '金额与工价', '快捷键']
  if (admin) chapters.push('数据安全')

  return <>
    <nav aria-label="指南章节" className="mb-5 flex flex-wrap gap-2 border-b border-wl-border pb-3">
      {chapters.map(name => <Button key={name} type="button" aria-pressed={chapter === name}
        variant={chapter === name ? 'primary' : 'ghost'} onClick={() => setChapter(name)}>{name}</Button>)}
    </nav>
    <section aria-label={chapter} className="space-y-4 leading-6 [&_h4]:font-semibold [&_h4]:text-slate-900">
      {chapter === '快速上手' && <>
        <ol className="list-decimal space-y-3 pl-5 marker:font-semibold marker:text-wl-strong">
          {steps[role].map(step => <li className="pl-1" key={step}>{step}</li>)}
        </ol>
        {onReplayGuide && <div className="space-y-2 border-t border-wl-border pt-4">
          <Button type="button" variant="outline" size="md" onClick={() => { onClose(); onReplayGuide() }}>
            重新打开本角色上手提示
          </Button>
          <p className="text-xs text-slate-600">仅回看提示，不会重置进度或更改业务记录。</p>
        </div>}
      </>}
      {chapter === '常见问题' && <>
        <div><h4>怎么拍才清楚？</h4>铺平纸张，镜头正对，四角留白，避开反光和阴影。拍全表头、日期、红字和底部工序，上传前核对记账日期。</div>
        <div><h4>识别失败怎么办？</h4>请财务检查清晰度和方向，必要时旋转后重试。仍失败可选「转为手工录入」，保留原图，逐行新增明细并核准工号、数量和单价。</div>
        <div><h4>这张工单已被其他人修改</h4>不要刷新页面。对照本地和服务器上的内容，不冲突的修改可自动合并。双方都改过的项目，逐项选择要保留的值，再合并保存。</div>
        <div><h4>找不到工价怎么办？</h4>核对品名、工序和车间，{admin ? '在审核页补录工价' : '请管理员补录工价'}，再回到工单复查金额。无法确认时，由管理员写清原因并退回修改。</div>
        <div><h4>已导出的工单撤销重开后，旧表还能用吗？</h4>旧表已失效，不能用于发薪。看到「数据已变更，请重新导出」时，等工单重新审核通过，再由管理员从「审核总览」查看「需重导」，导出新表替换旧文件。</div>
      </>}
      {chapter === '金额与工价' && <>
        <div><h4>红字单价不计产量</h4>对照原图确认红字对应的规格和行。标为「红字·单价」的数字是价格，不要再加进当日产量。</div>
        <div><h4>当前单价和参考价不同</h4>先核对原图、品名、工序和车间。参考价来自工价库，不一定适用于这张单。按权限使用参考价或保留核实后的当前价，再检查金额。缺价时先补录，不要按零元估算。</div>
        <div><h4>审核时怎么看金额变动？</h4>比较识别原金额和核对后金额，筛选「人工修正」和「异常提醒」。差额较大或识别结果不确定时，展开日明细，逐项对照原图检查数量和单价。</div>
      </>}
      {chapter === '快捷键' && <>
        <p>关闭指南后，可用鼠标点击页面上的对应按钮，也可使用下列快捷键。在{admin ? '审核' : '核对'}页点击键盘图标，随时查看当前可用的操作。</p>
        {shortcuts.length ? <dl className="divide-y divide-wl-border">
          {shortcuts.map(({ id, keys, label }) => <div key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <dt>{label}</dt><dd><kbd className="rounded border border-wl-border bg-slate-50 px-2 py-1 text-xs">{formatShortcutKeys(keys)}</kbd></dd>
          </div>)}
        </dl> : <p className="text-slate-600">当前页面没有可用快捷键，请打开工单后查看。</p>}
      </>}
      {admin && chapter === '数据安全' && <>
        <div><h4>数据库和原图分开备份</h4>「系统设置 → 数据与备份」中的「立即备份数据库」只在线备份数据库，不含原图。完整备份请在部署电脑运行「备份全部数据.bat」，并确认备份成功。</div>
        <div><h4>退出登录不会停服</h4>只有主动进入「系统设置 → 服务维护」才会检查停服条件。请通知同事保存并退出，在部署电脑上暂停新上传，等正在识别和正在保存的任务完成后再确认停服。不再停服时请点击「恢复上传」，关闭浏览器不会自动恢复。</div>
      </>}
    </section>
  </>
}

export function UsageGuide({ open, ...props }: UsageGuideProps) {
  return <Modal open={open} onClose={props.onClose} title={`使用指南 · ${props.role === 'admin' ? '管理员' : '财务'}`}
    maxWidthClass="absolute inset-y-0 right-0 max-w-lg rounded-none!">
    <GuideChapters key={props.role} {...props} />
  </Modal>
}
