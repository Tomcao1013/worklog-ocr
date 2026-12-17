# 更新记录（Changelog）

本项目的所有重要变更均记录于此文件。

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
