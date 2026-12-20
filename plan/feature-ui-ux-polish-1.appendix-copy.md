# Appendix A — Copy Inventory (feature-ui-ux-polish-1)

> Generated 2026-12-20 by read-only scout; line numbers are as of commit 93ea35f. Executors MUST re-locate strings by text, not by line.

# Copy cleanup inventory

**Categories:** (a) system internals · (b) marketing/cute · (c) customer-service tone · (d) traffic-light metaphor · (e) leaked enums/jargon · (f) long helper / subtitle · (g) decorative icons. Multiple letters = multiple categories.

**Premise corrections:** (1) AppShell nav only icons on 2 of 7 items (`系统设置`, `操作日志`), not all. (2) ValidationBar's `下一处` button has its icon **after** the label, not before. (3) SheetHeaderCard flag chips use a dynamic `<Icon>` variable, not a fixed icon. (4) No occurrences of `轻松`/`快速` in `frontend/src`.

---

## frontend/index.html
| path:line | current string | cat |
|---|---|---|
| `frontend/index.html:6` | `<title>Worklog OCR - 工作量单据识别与核对系统</title>` | brand |

## frontend/src/App.tsx
| path:line | current string | cat |
|---|---|---|
| `frontend/src/App.tsx:32` | `正在验证登录状态...` | e (`登录状态`; borderline) |

## frontend/src/components/layout/AppShell.tsx
| path:line | current string | cat |
|---|---|---|
| `AppShell.tsx:78` | `密码已修改，其他终端登录态已失效` (toast) | e |
| `AppShell.tsx:80` | `修改密码失败，请稍后重试` | c |
| `AppShell.tsx:155` | `Worklog OCR` (brand) | brand |
| `AppShell.tsx:132`, `:140` | `icon: <Settings .../>`, `icon: <ScrollText .../>` on nav items only | g |
| `AppShell.tsx:170-171` | `{item.icon}` rendered before `<span>{item.label}</span>` | g |
| `AppShell.tsx:153` | `<FileScan .../>` brand glyph before `Worklog OCR`; `:199` `KeyRound` before `修改密码`, `:207` `LogOut` before `退出` | g |

## frontend/src/components/ui/EmptyState.tsx
| path:line | current string | cat |
|---|---|---|
| `EmptyState.tsx:54` | `建议在宽度 ≥ 1024px 的桌面浏览器中对照原图核对，以获得完整的左图右表体验。` | c+f |

## frontend/src/components/workbench/ImageViewer.tsx
| path:line | current string | cat |
|---|---|---|
| `ImageViewer.tsx:397` | `title="全部绿灯"` | d |
| `ImageViewer.tsx:434` | `title={`图 ${idx + 1}: ${label} (${img.original_filename})`}` | e (raw filename in tooltip) |
| `ImageViewer.tsx:636` | `title="使用最新规则与主数据重新识别此单"` | a |
| `ImageViewer.tsx:642` | `<Sparkles className="h-3 w-3" />` before `重新识别` (`:644`) | g |

## frontend/src/components/workbench/RecordTable.tsx
| path:line | current string | cat |
|---|---|---|
| `RecordTable.tsx:320` | `行合计为空，已自动采用日格求和` | a |
| `RecordTable.tsx:420` | ``title={`OCR 置信度 ${...}% < ${...}%`}`` | a |
| `RecordTable.tsx:741` | `图片「...」等待 OCR 返回已超过预期时长，可立即重新触发识别。` | a+f |
| `RecordTable.tsx:777` | `正在智能识别单据，请稍候...` | a+b+c |
| `RecordTable.tsx:1034,1055,1080,1104,1135,1154,1180,1216,1245,1276` | ``title={`OCR 原值: ${snapshotValueText(...)}`}`` | a+e |
| `RecordTable.tsx:1479` | `title="恢复为 OCR 原始识别结果"` | a |
| `RecordTable.tsx:1490` | `确认恢复为 OCR 原始值？` | a |
| `RecordTable.tsx:1326` `<AlertCircle>`, `:1342` `<Info>`, `:1362` `<Check>` / `:1364` `<AlertTriangle>` | flag-chip icons before `{label}` (`:1369`) and `{flag.message}` | g |
| `RecordTable.tsx:313` | `<AlertTriangle>` before `差值 ...` | g |

## frontend/src/components/workbench/SheetHeaderCard.tsx
| path:line | current string | cat |
|---|---|---|
| `SheetHeaderCard.tsx:20` | `green: { label: '绿灯', ... }` | d |
| `SheetHeaderCard.tsx:21` | `yellow: { label: '黄灯待核', ... }` | d |
| `SheetHeaderCard.tsx:22` | `red: { label: '红灯阻断', ... }` | d |
| `SheetHeaderCard.tsx:296` | `<Icon className="h-3 w-3 shrink-0" />` before label (`:298`) | g |
| `SheetHeaderCard.tsx:315` / `:320` | `<Undo2>` before `撤销确认` (`:316`), `<Check>` before `确认无误` (`:321`) | g |

## frontend/src/components/workbench/ValidationBar.tsx
| path:line | current string | cat |
|---|---|---|
| `ValidationBar.tsx:129` | `{allVerified ? '取消全标' : '一键全标'}` | b |
| `ValidationBar.tsx:137` | `title="存在阻断提交的错误"` | a? (`阻断`; systemic) |
| `ValidationBar.tsx:151` | ``title={`待确认提醒 ${unresolvedWarningCount} / 总提醒 ${warningCount}`}`` | f-lite |
| `ValidationBar.tsx:108` `<Filter>` before `仅看异常` (`:109`); `:128` `<CheckCheck>` before `一键全标` (`:129`); `:139` `<AlertCircle>` before `{errorCount} 错误`; `:153` `<AlertTriangle>` before `N 待确认`; `:170` `<ChevronUp>` before `上一处` (`:171`); `:183` `<ChevronDown>` **after** `下一处` (`:182`) | g |

## frontend/src/components/workbench/ReviewTimeline.tsx
| path:line | current string | cat |
|---|---|---|
| `ReviewTimeline.tsx:70-71` | ``parts.push(`图#${ann.image_id}`)`` / ``记录#${ann.record_id}`` | e |
| `ReviewTimeline.tsx:93` | `<Clock .../>` before `暂无审核流转记录` (`:94`) | g |
| `ReviewTimeline.tsx:123` | `<ActionIcon action={ev.action} />` inside Badge before `{actionMeta.label}` (`:124`) | g |
| `ReviewTimeline.tsx:144` | `<MessageSquare .../>` before review comment | g |

## frontend/src/pages/login/LoginPage.tsx
| path:line | current string | cat |
|---|---|---|
| `LoginPage.tsx:58` | `Worklog OCR` (h1 brand) | brand |
| `LoginPage.tsx:59` | `工作量单据识别与核对系统` (subtitle under h1) | f |

## frontend/src/pages/admin/AdminAuditLogsPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminAuditLogsPage.tsx:42-47` | `用户 (user)`, `系统配置 (app_setting)`, `工资单 (submission)`, `员工 (employee)`, `工价 (piece_rate)`, `规格词库 (spec_vocabulary)` | e |
| `AdminAuditLogsPage.tsx:206` | `<ScrollText>` inside h1 before `操作审计日志` (`:207`) | g |
| `AdminAuditLogsPage.tsx:209-211` | `记录登录认证、系统配置修改、工资单复核与导出、账号及主数据维护等关键操作轨迹。` (subtitle under h1) | f |
| `AdminAuditLogsPage.tsx:227` | `placeholder="如 settings.update"` | e |
| `AdminAuditLogsPage.tsx:315-316` | `暂无符合条件的审计日志` / `可调整筛选条件或点击重置查看全部记录` | f-lite |
| `AdminAuditLogsPage.tsx:432` | `复制 JSON` | e-lite |

## frontend/src/pages/admin/AdminMasterDataPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminMasterDataPage.tsx:461` | `已物理删除记录` (toast) | e |
| `AdminMasterDataPage.tsx:466` | `物理删除失败` (toast) | e |
| `AdminMasterDataPage.tsx:560-562` | h1 `主数据管理`; subtitle `维护员工花名册、标准工价库与规格词表，OCR 提取与校验引擎将自动应用最新启用配置。` | a+f |
| `AdminMasterDataPage.tsx:646-647` | `提示词 (hint_term)`, `别名规则 (alias_rule)` | e |
| `AdminMasterDataPage.tsx:813,912,1011` | `物理删除` (table buttons) | e |
| `AdminMasterDataPage.tsx:829` | `description="可新增标准工价或批量导入，校验引擎将自动比对图面单价与工价库差异。"` | a+f |
| `AdminMasterDataPage.tsx:928` | `description="维护高频识别提示词 (hint_term) 及规格别名映射规则 (alias_rule)。"` | e |
| `AdminMasterDataPage.tsx:1111` | `启用（参与 OCR 自动带出姓名）` | a+e |
| `AdminMasterDataPage.tsx:1153-1155` | `主加工 (main)`, `车毛 (chemao)`, `称毛 (chengmao)` | e |
| `AdminMasterDataPage.tsx:1229-1230` | `提示词 (hint_term)`, `别名规则 (alias_rule)` | e |
| `AdminMasterDataPage.tsx:1240-1243` | `品名 (product)`, `工艺 (craft)`, `单位 (unit)`, `工序 (process)` | e |
| `AdminMasterDataPage.tsx:1298,1305` | `确认物理删除` (modal title/button) | e |
| `AdminMasterDataPage.tsx:1312` | `确定永久物理删除 ... 吗？此操作不可撤销；若该记录已被历史单据引用，系统将拒绝删除。` | e+f |
| `AdminMasterDataPage.tsx:1316` | `确定停用 ... 吗？停用后不再参与新单据匹配，历史记录不受影响。` | f |
| `AdminMasterDataPage.tsx:1391` | `预检通过，无格式错误。点击「确认导入」即可写入数据。` | c |
| `AdminMasterDataPage.tsx:543-545` | tab icons `Users`, `Coins`, `BookOpen` before labels | g |

## frontend/src/pages/admin/AdminReviewPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminReviewPage.tsx:59-62` | `数量与原图不符`, `单价与工价标准不符`, `存在重复记录`, `图片模糊请重拍` | (none; phrase chips) |
| `AdminReviewPage.tsx:710` | `{conflictError}（已保留您输入的审核意见）` | c |
| `AdminReviewPage.tsx:964` | `附带定位批注（可选，财务可一键跳转）` | b |
| `AdminReviewPage.tsx:1089-1091` | `高风险提示：该单据已导出` / `该单据已于 ... 导出，撤销重开可能导致已导出数据与系统不一致。请确认已同步通知相关财务人员。` | f |
| `AdminReviewPage.tsx:1098-1099` | `撤销后，单据 ... 将恢复为「待复核」状态并记录到审核流转时间线。` | f |
| `AdminReviewPage.tsx:1143-1144` | `系统默认仅导出已复核通过的单据。强制导出未通过单据（include_non_approved=true）可能导致导出的表格与最终审核结果不一致，确定继续吗？` | e+f |

## frontend/src/pages/admin/AdminSettingsPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminSettingsPage.tsx:48` | `title: 'OCR 引擎配置'` | a |
| `AdminSettingsPage.tsx:49` | `description: '配置多模态视觉识别服务地址、模型、密钥与调用策略'` | a |
| `AdminSettingsPage.tsx:54` | `description: '控制低置信度提醒、高工作量预警、工价与数量容差及自动核验行为'` | a |
| `AdminSettingsPage.tsx:71-72` | `mock: 'mock（离线联调）'`, `vision_api: 'vision_api（多模态接口）'` | e |
| `AdminSettingsPage.tsx:75-77` | `auto（自动协商）`, `json_schema（严格 Schema）`, `json_object（JSON 对象）` | a+e |
| `AdminSettingsPage.tsx:80-81` | `xlsx（Excel 工作簿）`, `csv（UTF-8 CSV）` | e-lite |
| `AdminSettingsPage.tsx:284,286,289` | `OCR 连接测试通过` / `OCR 连接测试失败：${res.message}` / `OCR 连接测试请求失败` | a+e |
| `AdminSettingsPage.tsx:306,315` | `'已配置' : '未配置'`; placeholder `保存后将清空已存密钥` | — |
| `AdminSettingsPage.tsx:437-443` | h1 `<Sliders>` before `系统配置`; subtitle `支持在线调整 OCR 引擎、校验对账阈值与上传导出默认项；数据库覆盖优先于环境变量和默认值。` | a+f+g (h1 icon) |
| `AdminSettingsPage.tsx:507` (button `:533`) | `<Zap className="h-3.5 w-3.5 text-amber-500" />` before `测试 OCR 连接` | a+g |
| `AdminSettingsPage.tsx:556` | `OCR 连接测试{成功/失败}` | a |
| `AdminSettingsPage.tsx:560` | `{ocrTestResult.ok ? 'OK' : 'FAILED'}` | e |
| `AdminSettingsPage.tsx:570` | `<dt ...>Provider</dt>` | e |
| `AdminSettingsPage.tsx:590` | `<dt ...>JSON Schema</dt>` | e-lite |
| `AdminSettingsPage.tsx:618,725` | `{item.key}` / `{envItem.key}` rendered monospace badge | e |
| `AdminSettingsPage.tsx:705` | `以下安全与基础设施配置仅在服务启动时通过环境变量读取，不可在网页端修改` | a+f |
| `AdminSettingsPage.tsx:520,625,728` | render sites for `{group.description}`, `{item.description}`, `{envItem.description}` | — |

## frontend/src/pages/admin/AdminSubmissionsPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminSubmissionsPage.tsx:94` | ``title={`绿灯单据 ${green} 张`}`` | d |
| `AdminSubmissionsPage.tsx:100` | ``title={`黄灯单据 ${yellow} 张`}`` | d |
| `AdminSubmissionsPage.tsx:106` | ``title={`红灯单据 ${red} 张`}`` | d |
| `AdminSubmissionsPage.tsx:414` | `（近 {7 天/30 天} · OCR 调用 {n} 次）` | a+e |
| `AdminSubmissionsPage.tsx:428,439` | `近 7 天 (7d)`, `近 30 天 (30d)` | e |
| `AdminSubmissionsPage.tsx:462` | `OCR 失败 / 识别中` | a+e |
| `AdminSubmissionsPage.tsx:486` | `OCR 成功率 / 耗时` | a+e |
| `AdminSubmissionsPage.tsx:649` | `placeholder="搜提交单号 / No单号 / 员工"` | e-lite |
| `AdminSubmissionsPage.tsx:702` | `导出 Excel (.xlsx)（共 {total} 笔）` | e-lite |
| `AdminSubmissionsPage.tsx:926-931` | `当前筛选状态并非“已通过”`; `系统默认仅导出已通过复核 (approved) 的单据。`; `如不勾选下方选项...` / `当前筛选下没有已通过单据，如需导出未通过单据请勾选下方确认项。` | e+f |
| `AdminSubmissionsPage.tsx:945` | `包含未通过复核的单据（include_non_approved）` | e |
| `AdminSubmissionsPage.tsx:948` | `勾选后将按当前筛选条件导出包含待复核/已退回状态的单据，数据可能尚未最终定稿。` | f |
| `AdminSubmissionsPage.tsx:989` | `该单据尚未复核通过，导出的表格数据可能仍需财务修正。确定要强制导出 Excel (.xlsx) 吗？` | e+f |

## frontend/src/pages/admin/AdminUsersPage.tsx
| path:line | current string | cat |
|---|---|---|
| `AdminUsersPage.tsx:145` | `密码已重置，该用户旧登录态已失效` (toast) | e |
| `AdminUsersPage.tsx:189` | `icon={<Users .../>}` on `EmptyState` `暂无账号` | g |

## frontend/src/pages/finance/FinanceSubmissionsPage.tsx
| path:line | current string | cat |
|---|---|---|
| `FinanceSubmissionsPage.tsx:276` | `description="点击右上角「新建上传」，上传工作量单据图片即可开始核对。"` | c+f |
| `FinanceSubmissionsPage.tsx:353` | `OCR 失败 ×{item.ocr_failed_count}` | a+e |

## frontend/src/pages/finance/FinanceWorkbenchPage.tsx
| path:line | current string | cat |
|---|---|---|
| `FinanceWorkbenchPage.tsx:610` | `该提交单已被其他窗口或管理员更新，当前编辑与最新版本存在冲突` | f |
| `FinanceWorkbenchPage.tsx:1083` | `已提交重新识别任务，请稍候...` | c |
| `FinanceWorkbenchPage.tsx:1374` | `` `还有 ${n} 处红灯阻断错误未修正，已为您定位第一处` `` | c+d+f |
| `FinanceWorkbenchPage.tsx:1557` | `支持 JPG / PNG / WEBP，一次可上传多张；支持自动转正与红字单价识别，也可 直接粘贴截图` | a+f |
| `FinanceWorkbenchPage.tsx:1759` | `您的本地修改已保留，尚未丢失。` | c |
| `FinanceWorkbenchPage.tsx:1989,1993` | `绿灯 {submitSummary.greenSheets}`, `黄灯 {submitSummary.yellowSheets}` | d |
| `FinanceWorkbenchPage.tsx:2017` | `以下黄灯提醒不阻断提交，请确认已核对无误：` | d |
| `FinanceWorkbenchPage.tsx:2025` | `处未点击「确认无误」的黄灯提醒（共 {n} 处提醒）` | d |
| `FinanceWorkbenchPage.tsx:2049` | `提交后单据将进入管理员复验队列，复验期间不可编辑。金额最终以后端校验结算值为准。` | a+e+f |

## frontend/src/stores/auth.tsx / utils/format.ts / api/client.ts
- `stores/auth.tsx:60` `登录已过期，请重新登录` (warning toast) — standard, no `登录态`. No other category hits.
- `utils/format.ts:34-37` status labels `草稿/待复核/已通过/已退回` — clean.

---

## Backend settings descriptions (rendered in Settings UI at `AdminSettingsPage.tsx:625,728`)

| path:line | current string |
|---|---|
| `backend/app/services/settings_service.py:44` | `选择 OCR 识别后端（mock 用于离线联调，vision_api 调用多模态接口）` |
| `:54` | `兼容 OpenAI Chat Completions 协议的基础地址` |
| `:63` | `加密存储于数据库，页面仅展示掩码；留空保存保持原值` |
| `:73` | `多模态视觉模型 ID（如 gpt-4o-mini / deepseek-v4.1-flash）` |
| `:82` | `单次 OCR API 调用超时时间（5–300 秒）` |
| `:93` | `auto 自动协商 json_schema / json_object；也可强制指定` |
| `:103` | `网络错误或 5xx 时的重试次数（0–5）` |
| `:114` | `预处理缩放上限（800–4096）` |
| `:125` | `新建记录或识别未提供单位时的默认单位` |
| `:135` | `低于该置信度的行与单元格将标记为低置信度提醒（0–1）` |
| `:146` | `单张工资单上部合计数量超过该值时触发 WORKLOAD_HIGH_WARNING（> 0）` |
| `:157` | `工价仲裁判定异常高价的上限（元）` |
| `:168` | `票面工价与主数据工价比对允许误差` |
| `:179` | `日累计与行合计/总计比对允许误差` |
| `:190` | `图片短边低于该像素时标记低分辨率提醒` |
| `:201` | `开启后，无异常且高置信度的绿灯记录自动标记已核验` |
| `:211` | `单张图片允许上传的最大字节数（1MB–100MB）` |
| `:222` | `工资单与主数据默认导出格式` |
| `:232` | `通过环境变量设置（development / production）` |
| `:233` | `SQLite 文件路径，启动时加载` |
| `:234` | `本地原图与缩略图存储根目录` |
| `:235` | `非开发环境必须配置强随机密钥` |
| `:236` | `用于加密数据库中的 OCR API Key，独立于 SECRET_KEY` |
| `:237` | `逗号分隔的前端 Origin 白名单` |

Also visible labels in same file: `:33` `label="OCR 引擎"` (a), `:199` `label="绿灯自动核验"` (d+a).

---

## Brand strings (`Worklog OCR`)
- `frontend/index.html:6` — `<title>Worklog OCR - 工作量单据识别与核对系统</title>`
- `frontend/src/components/layout/AppShell.tsx:155` — `<span>Worklog OCR</span>`
- `frontend/src/pages/login/LoginPage.tsx:58` — `<h1 ...>Worklog OCR</h1>`
- Non-user-visible: `frontend/package.json:2`, `frontend/package-lock.json:2,8` (`worklog-ocr-frontend`), `frontend/src/api/client.ts:1` (`worklog_ocr_token`).

## Decorative icon index (exact)
- **Sparkles:** only `ImageViewer.tsx:12` (import), `:642` (usage before `重新识别`).
- **ValidationBar:** `:108 Filter`, `:128 CheckCheck`, `:139 AlertCircle`, `:153 AlertTriangle`, `:170 ChevronUp`, `:183 ChevronDown` (after label).
- **SheetHeaderCard:** `:296 <Icon>` (dynamic), `:315 Undo2`, `:320 Check`; h1-less page.
- **RecordTable flag chips:** `:1326 AlertCircle`, `:1342 Info`, `:1362 Check`, `:1364 AlertTriangle`.
- **ReviewTimeline:** `:79/81/83/85` ActionIcon map; `:93 Clock`, `:123 ActionIcon`, `:144 MessageSquare`.
- **AppShell nav:** `:132 Settings` on `系统设置`, `:140 ScrollText` on `操作日志`; other five nav items (`核对工作台` `:91`, `我的提交` `:98`, `审核总览` `:107`, `主数据` `:114`, `账号管理` `:121`) have no icon; rendered at `:170-171`.
- **Other h1/button icons:** `AdminAuditLogsPage.tsx:206 ScrollText`, `AdminSettingsPage.tsx:438 Sliders`, `:507 Zap` (line 507 is copy/button? icon at ~:513; see `:533` label), `AdminSubmissionsPage.tsx:395 BarChart3`, `:410 Activity`, `LoginPage.tsx:55 FileScan`.