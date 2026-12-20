# 更新记录（Changelog）

本项目的所有重要变更均记录于此文件。

## [Unreleased]

### 改进与修复
- 工价库未收录的品名/工序不再逐行标记、不再计入待确认，改为在复核区顶部汇总提示。
- 只有一天产量的行不再提示「合计缺失」，单日照片也不再提示「无底部总计」。
- 单价与工价库不一致改为灰色「与工价库不同」标签，不再标黄、不计入待确认，可一键改用工价库单价。

---

## [0.3.0] - 2026-12-20

### 新增
- 财务首页展示退回原因、草稿、等待复核和本月工资汇总，列表显示最近导出时间。
- 审核总览展示识别用量、按当前单价估算的费用、失败原因、耗时、质量和人员处理量。支持查看今天、近 7 天和近 30 天。
- 复核返回后保留筛选，可在「本次已处理」查看最近 20 单或填写原因撤销重开。
- 核对工作台支持键盘逐行编辑、跨图定位问题和切换核对标记。选中明细时原图跟随切换。

### 改进与修复
- 产品名称统一为「工单核对」。金额、单价、数量、日期和编号统一显示，行内优先展示最需处理的问题。
- 员工、工价、词表和账号可按表头排序。修正删除后的空页和快速切换筛选时的旧结果覆盖问题。
- 启停主数据和授予管理员权限需确认。设置页在放弃、重载或关闭网页前提醒未保存的修改，连接测试正确处理清空密钥和长超时设置。
- 审计日志按本地日期查询。识别用量纳入方向重试和失败响应中已返回的 Token。

---

## [0.2.0] - 2026-12-19

完成 **四层混合手写计件工资 OCR 系统（Stage A + B + C）** 升级，覆盖 L1 无损感预处理、L2 模块化 Skills 与 DeepSeek V4.1 Flash 结构化抽取、L3 确定性主数据仲裁与三方算术对账引擎、L4 HITL 对账工作台、主数据管理与 3-Sheet Excel 导出，以及离线 Golden Set 评测体系。

### 新增 — Stage A：L1 预处理、L2 模块化 Skills 与视觉抽取升级
- **L1 图像预处理（`backend/app/services/ocr/preprocess.py`）**：新增 Pillow EXIF 方向矫正（`exif_transpose`）、长边上限缩放（`OCR_IMAGE_MAX_EDGE=2560`）与 `4:4:4`（`subsampling=0`）高质量 JPEG 编码，保护手写数字与细笔画。
- **L2 模块化 Prompt Skills（`backend/app/services/ocr/skills/`）**：拆分计件单据抽取规则、主数据词汇提示注入与结构化 Schema 定义，支持按场景组合复用。
- **DeepSeek V4.1 Flash 兼容抽取（`backend/app/services/ocr/vision_api.py`）**：新增 `OCR_STRUCTURED_MODE`（`auto | json_schema | json_object` 自动降级）、`OCR_MAX_RETRIES` 重试与 `OCR_DEFAULT_UNIT` 兜底单位配置，支持表头、明细行与表尾合计全量结构化输出。
- **Mock 与测试升级**：扩展 `MockOCRProvider` 输出完整的表头/明细/表尾对账测试样例。

### 新增 — Stage B：L3 确定性仲裁、三方算术对账引擎与主数据
- **主数据模型与默认种子（`backend/app/models/`、`backend/app/core/seed.py`）**：新增员工花名册、工价库、规格词表与别名表，并在启动时幂等初始化默认主数据种子。
- **L3 确定性仲裁与三方对账（`backend/app/services/reconcile.py`）**：实现别名归一化、工号/工价匹配以及「表头主单价 × 明细数量 ↔ 行小计 ↔ 表尾合计」三方算术对账，自动推断缺失数值并生成单据级与行级红/黄灯告警。
- **主数据管理 API（`/api/admin/master-data`）**：支持员工花名册、工价库、规格词表与别名的增删改查以及 `.csv` / `.xlsx` 批量导入。
- **3-Sheet `.xlsx` 导出（`backend/app/services/export_xlsx.py`）**：新增 `openpyxl` 工资工作簿导出，自动生成 `工资明细`、`按员工汇总`、`按品名与单价汇总` 三个工作表。

### 新增 — Stage C：L4 HITL 对账工作台与离线 Golden Set 评测
- **前端工作台与管理后台升级**：
  - 财务核对工作台与管理员复验详情页支持展示单据表头/表尾三方对账状态、规格/工序/单价/金额字段编辑与告警定位。
  - 新增管理员主数据管理页面（`/admin/master-data`），支持三类主数据维护与 `.csv`/`.xlsx` 批量导入。
  - 管理员端新增 3-Sheet `.xlsx` 工资表导出入口。
- **离线 Golden Set 评测（`backend/eval/`）**：新增 `run_eval.py` 评测脚本与黄金标注样例，支持 `--provider mock` 离线回归与 `--provider vision_api`（配合本地 `backend/eval/images/`）真实模型准确率评估。

---

## [0.1.0] - 2026-12-17

完成 **Worklog OCR MVP** 前后端全栈实现，打通「图片上传 → OCR 识别 → 基础校验与人工核对 → 提交入库 → 管理员对照原图复验 → 通过导出 / 退回修改」完整闭环。

### 新增 — 后端（FastAPI + SQLAlchemy 2.0 + SQLite）
- **核心与鉴权**：
  - 实现 `scrypt` 加盐密码哈希与 `PyJWT`（HS256）登录鉴权，支持 `finance` / `admin` 角色隔离与停用账号即时拦截。
  - 统一锚定 `.env` 与 `storage/` 相对路径至 `backend/` 目录；SQLite 自动启用 `PRAGMA foreign_keys=ON` 与 `WAL` 模式。
  - 启动时幂等初始化默认演示账号（`admin`、`finance1`、`finance2`）。
- **数据模型与序列化**：
  - 完成 `users`、`submissions`、`submission_images`、`work_records` 四张核心表（含级联删除；草稿阶段允许 `workload` 为空以支持顺畅自动暂存）。
  - 提供统一详情序列化与解析后的 `ocr_snapshot` 快照输出。
- **可插拔 OCR 与校验层**：
  - 定义 `OCRProvider` / `OCRRecord` 抽象接口与工厂切换（通过 `OCR_PROVIDER` 环境变量控制）。
  - 内置 `MockOCRProvider`（默认，基于图片哈希返回 3 套中文测试数据，覆盖低置信度、同页/跨页重复编号、零值与超高值）与 `VisionAPIOCRProvider`（OpenAI Chat Completions Vision 协议适配器）。
  - 实现红灯硬校验（无图、无记录、姓名/编号为空、工作量非法或为负）与黄灯软提醒（跨页重复编号、低置信度、零值、超高值）；服务端基于 `ocr_snapshot_json` 确定性重算 `is_manually_edited`，防止快照被篡改。
- **REST API 与文件服务**：
  - `/api/auth`：登录与当前用户信息查询。
  - `/api/finance`：我的提交列表（含 `status_counts`）、建草稿、多图上传并触发 OCR（单图失败不阻断批次）、删图及关联明细、草稿暂存、正式提交校验。
  - `/api/admin`：KPI 统计、多条件筛选/关键词搜索（支持单号/上传人/备注/员工姓名与编号）、复验通过/退回（退回原因必填）、单笔与批量 UTF-8 BOM CSV 导出（含 Excel 公式注入转义）、财务账号增改/重置密码/启停（禁止停用当前自身账号）。
  - `/api/files/images/{image_id}`：鉴权原图访问（财务仅限本人、管理员全量，带路径穿越校验）。
- **测试与代码质量**：
  - 新增 `backend/tests/test_api.py` 集成测试，覆盖鉴权与跨用户隔离、多图 OCR 与跨页重复校验、编辑与快照保留、退回重提与通过、CSV 导出及账号管理；配置 `pytest` 与 `ruff` 检查。

### 新增 — 前端（React 19 + TypeScript + Vite + Tailwind CSS v4）
- 基于 [UI_UX_DESIGN.md](./UI_UX_DESIGN.md) 完成全部 6 个页面与轻量自建组件（零重型 UI 库依赖）：
  - **登录页（`/login`）**：极简居中卡片、密码显隐切换、`DEV` 模式快捷填入（不自动提交）。
  - **财务核对工作台（`/finance/workbench` & `:id`）**：
    - 空态居中拖拽/多选/`Ctrl/Cmd + V` 粘贴上传区，放图即静默建草稿并切入分屏；存在退回单时顶部提示。
    - 可拖拽左右分屏（默认 `45% / 55%`，范围 `30%–65%`，双击复位），`< 1024px` 窄屏保护提示。
    - 原图查看器支持鉴权 `Blob URL` 加载、缩略图状态角标、删图二次确认、滚轮缩放、拖拽平移、90° 旋转、适应与 `1:1`。
    - 可编辑明细表支持 `当前图 / 全部（按图分组）` 切换与双向联动、直接单元格编辑、`Tab/Enter` 导航、OCR 原值查看与一键还原、`1.5s` 防抖自动暂存、`beforeunload` 离开拦截、红灯点击定位与提交确认汇总弹窗。
    - 待复核与已通过单据自动切换为只读查看态。
  - **我的提交（`/finance/submissions`）**：状态 Tab 筛选（含退回红点计数）、列表、分页与退回原因优先展示。
  - **管理员审核总览（`/admin/submissions`）**：4 张可点击 KPI 卡片（默认选中待复核）、多条件筛选条与批量导出 CSV。
  - **管理员复验详情（`/admin/submissions/:id`）**：复用分屏骨架、快捷过滤胶囊（人工修正 / 低置信度 / 其他提醒）、改动单元格行内双行 Diff（`原: xxx`）、退回原因快捷短语弹窗与通过确认弹窗。
  - **财务账号管理（`/admin/users`）**：新建财务账号、重置密码、启用/停用二次确认弹窗。

### 修复
- 修复 SQLAlchemy `expire_on_commit=False` 导致上传图片或提交审核后同会话重载提交单返回缓存旧关联集合的问题（通过 `populate_existing=True` 确保刷新）。

---

## [0.0.1] - 2026-12-17（初始提交 `15ba6af`）
- 新增 MVP 设计文档 [DESIGN.md](./DESIGN.md) 与 Web UI/UX 设计规范 [UI_UX_DESIGN.md](./UI_UX_DESIGN.md)。
- 初始化前后端目录骨架、`.env.example`、`.gitignore` 与依赖声明文件。
