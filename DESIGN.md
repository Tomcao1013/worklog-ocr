# Worklog OCR — MVP 设计文档

## 1. 产品目标与范围

在尚无最终纸质/电子单据样本的 MVP 阶段，先打通**「图片上传 → 可插拔 OCR 识别 → 基础校验与人工核对 → 提交入库 → 管理员对照原图复验 → 通过导出 / 退回修改」**的完整业务闭环。待真实单据格式确定后，只需替换/微调 OCR 适配器与字段校验规则，无需重构整体框架。

- **用户版（财务人员）**：上传 1～多张工作量单据原图，对照原图核对并修正识别结果，确认无误后提交；支持草稿暂存与被退回后重新修改提交。
- **管理员版（审核复验）**：查看所有财务人员的提交清单与基础信息（上传人、提交时间、工作日期、状态、人工修正数），对照原始图片逐条复验，执行「复核通过 / 退回修改」并导出 CSV（Excel 直接打开）。
- **MVP 暂不做**：薪资/绩效汇总公式计算、复杂多级审批流、第三方单点登录。

---

## 2. 角色与权限

| 角色 | 标识 | 核心权限 |
| :--- | :--- | :--- |
| 财务人员 | `finance` | 上传图片、触发 OCR、编辑/核对/暂存/提交自己的单据、查看与修改自己被退回的单据 |
| 管理员 | `admin` | 查看全量提交与原图、按条件筛选搜索、复核通过/退回（附原因）、导出 CSV、管理财务账号（新建/重置密码/启停） |

- 认证方式：轻量账号密码登录（JWT Token），密码使用安全哈希存储。
- 开发演示便利性：初始化自动创建默认测试账号（`admin`、`finance1`、`finance2`），登录页在开发模式提供快捷填入入口。

---

## 3. 数据库设计（SQLite / SQLAlchemy）

### 3.1 `users`（用户表）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | INTEGER PK | 主键 |
| `username` | VARCHAR(64) UNIQUE | 登录账号 |
| `display_name` | VARCHAR(64) | 显示姓名（如“张敏-财务”） |
| `password_hash` | VARCHAR(255) | 密码哈希 |
| `role` | VARCHAR(16) | `finance` \| `admin` |
| `is_active` | BOOLEAN | 是否启用 |
| `created_at` | DATETIME | 创建时间 |

### 3.2 `submissions`（提交批次表）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | INTEGER PK | 主键 |
| `submission_no` | VARCHAR(32) UNIQUE | 可读单号，如 `SUB-20261217-001` |
| `uploader_id` | INTEGER FK -> `users.id` | 上传财务人员 |
| `work_date` | DATE | 对应的工作日期 |
| `remark` | TEXT | 财务整体说明/备注（选填） |
| `status` | VARCHAR(24) | `draft` \| `pending_review` \| `approved` \| `rejected` |
| `reviewer_id` | INTEGER FK -> `users.id` NULL | 复验管理员 |
| `review_comment` | TEXT NULL | 审核意见 / 退回原因 |
| `submitted_at` | DATETIME NULL | 正式提交时间 |
| `reviewed_at` | DATETIME NULL | 审核完成时间 |
| `created_at` | DATETIME | 创建时间 |
| `updated_at` | DATETIME | 更新时间 |

### 3.3 `submission_images`（提交原图表）

一次提交支持 1～多张原图，每条识别记录反向关联到来源原图。

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | INTEGER PK | 主键 |
| `submission_id` | INTEGER FK -> `submissions.id` | 所属提交 |
| `file_path` | VARCHAR(255) | 相对 `storage/uploads/` 的存储路径 |
| `original_filename` | VARCHAR(255) | 原始文件名 |
| `sort_order` | INTEGER | 图片顺序（0, 1, 2...） |
| `ocr_provider` | VARCHAR(32) | 本图使用的 OCR 引擎标识（如 `mock` / `vision_api`） |
| `ocr_status` | VARCHAR(24) | `pending` \| `completed` \| `failed` |
| `ocr_raw_json` | TEXT NULL | OCR 原始返回 JSON（留底便于后续调优） |
| `created_at` | DATETIME | 上传时间 |

### 3.4 `work_records`（工作量明细表）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | INTEGER PK | 主键 |
| `submission_id` | INTEGER FK -> `submissions.id` | 所属提交 |
| `image_id` | INTEGER FK -> `submission_images.id` NULL | 来源原图（财务手动新增行时可指向当前查看图） |
| `row_index` | INTEGER | 排序序号 |
| `staff_name` | VARCHAR(64) | 工作人员姓名 |
| `staff_code` | VARCHAR(64) | 工作人员编号 |
| `workload` | FLOAT | 当天完成工作量 |
| `unit` | VARCHAR(32) NULL | 工作量单位（预留可选，MVP 默认空或简单文本） |
| `note` | TEXT NULL | 单行备注 |
| `confidence` | FLOAT NULL | OCR 置信度（0~1，手工新增为 `null`） |
| `is_verified` | BOOLEAN | 财务人工「已核对」标记 |
| `is_manually_edited` | BOOLEAN | 相对 OCR 初始结果是否被人工修改 |
| `ocr_snapshot_json` | TEXT NULL | OCR 原始识别值快照（用于展示修改痕迹） |
| `created_at` | DATETIME | 创建时间 |
| `updated_at` | DATETIME | 更新时间 |

---

## 4. 校验与人工核对规则（平衡模式）

### 4.1 后端 + 前端双端基础校验

- **红灯硬校验（阻断正式提交，允许暂存草稿）**：
  1. 提交批次至少包含 1 张原图和 1 条工作记录。
  2. `staff_name`（工作人员姓名）非空。
  3. `staff_code`（对应编号）非空。
  4. `workload`（当天工作量）为合法非负数字（`>= 0`）。
- **黄灯软提醒（高亮提示财务关注，不阻断提交）**：
  1. 同一次提交中出现重复的 `staff_code`（疑似录重或同一人跨页出现）。
  2. `confidence < 0.85`（OCR 低置信度行高亮提醒优先对照原图）。
  3. `workload == 0` 或明显偏大的数值提醒（阈值可配置）。

### 4.2 人工核对渠道

- **左图右表对照**：左侧原图支持滚轮/按钮缩放、拖拽平移、90° 旋转与复位；多图时顶部显示缩略图切换条。
- **直接编辑与增删**：右侧明细表可直接改写任意单元格，支持「新增一行 / 删除一行」。
- **核对进度与留痕**：每行提供轻量「已核对 ✓」开关，并支持「一键全标已核对」；凡被财务改动过的行自动记录 `is_manually_edited = true`，供管理员复验时快速聚焦。

---

## 5. 可插拔 OCR 抽象层设计

目录：`backend/app/services/ocr/`

```python
class OCRRecord(BaseModel):
    staff_name: str
    staff_code: str
    workload: float
    unit: str | None = None
    confidence: float | None = None
    note: str | None = None

class OCRProvider(ABC):
    name: str
    async def extract(self, image_path: Path) -> tuple[list[OCRRecord], dict]: ...
```

1. **`MockOCRProvider`（MVP 默认）**：
   - 上传任意图片后模拟短暂识别延迟，返回 5～8 条结构化测试数据。
   - 刻意混入 1 条低置信度（如 `0.72`）与 1 组疑似重复编号，便于直接验证完整校验、人工修正和管理员复验体验。
2. **`VisionAPIOCRProvider`（预留真接适配器）**：
   - 使用标准 OpenAI Chat Completions Vision 协议（通过 `httpx` 调用，兼容 Qwen-VL / Gemini / GPT-4o / 各类中转接口）。
   - 通过 `.env` 中 `OCR_PROVIDER=vision_api`、`OCR_API_BASE_URL`、`OCR_API_KEY`、`OCR_MODEL` 一键切换。
   - 后续拿到真实样张后，只需调整 `VISION_PROMPT` 即可快速适配表头、单位或手写体规则。

---

## 6. REST API 规划

### 认证 (`/api/auth`)
- `POST /api/auth/login` — 账号密码登录，返回 Token 与用户信息
- `GET /api/auth/me` — 获取当前登录用户信息

### 财务端 (`/api/finance`)
- `GET /api/finance/submissions` — 获取我的提交列表（支持按状态筛选）
- `POST /api/finance/submissions` — 创建新提交草稿
- `POST /api/finance/submissions/{id}/images` — 上传 1～多张原图并触发 OCR，返回图片与识别出的初始明细
- `DELETE /api/finance/submissions/{id}/images/{image_id}` — 删除草稿/退回单中的某张原图及其关联记录
- `GET /api/finance/submissions/{id}` — 获取单次提交详情（含原图列表、明细记录、实时校验摘要）
- `PUT /api/finance/submissions/{id}` — 保存基础信息与明细修改（草稿暂存）
- `POST /api/finance/submissions/{id}/submit` — 执行硬校验并正式提交给管理员复验

### 管理员端 (`/api/admin`)
- `GET /api/admin/stats` — 顶部轻量概览统计（待复核 / 今日提交 / 已通过 / 已退回）
- `GET /api/admin/submissions` — 全量提交列表（按状态、上传人、日期范围、关键词筛选分页）
- `GET /api/admin/submissions/{id}` — 获取提交完整复验详情（含上传人基础信息、原图、明细、人工修正标记）
- `POST /api/admin/submissions/{id}/review` — 提交复验结论（`approve` 或 `reject` + `review_comment`）
- `GET /api/admin/submissions/{id}/export` — 导出单次提交为 CSV（UTF-8 BOM）
- `GET /api/admin/export` — 按当前筛选条件批量导出明细 CSV
- `GET /api/admin/users` / `POST /api/admin/users` / `PATCH /api/admin/users/{id}` — 财务账号管理

### 原图文件 (`/api/files`)
- `GET /api/files/images/{image_id}` — 鉴权后返回原始上传图片（财务仅可访问自己上传的，管理员可访问全部）

---

## 7. 页面与视觉规范（清晰简洁工作风）

- **色彩基调**：Slate 浅灰工作底（`#F8FAFC`）、纯白卡片（`#FFFFFF`）、细边框（`#E2E8F0`）、深蓝主交互色（`#2563EB`）。
- **语义状态色**：
  - 绿色（Emerald）：已核对 / 复核通过
  - 琥珀黄（Amber）：待复核 / OCR 低置信度 / 软提醒 / 人工已修正
  - 红色（Rose）：校验错误 / 退回修改
- **关键页面清单**：
  1. `/login` — 登录页（清晰表单 + 开发期快捷角色填入提示）
  2. `/finance/workbench` & `/finance/workbench/:id` — 上传与左图右表核对工作台
  3. `/finance/submissions` — 我的提交记录（含退回原因展示与一键重改入口）
  4. `/admin/submissions` — 管理员审核总览与筛选导出列表
  5. `/admin/submissions/:id` — 管理员原图对照复验详情页（支持“仅看人工修正 / 仅看低置信度”过滤）
  6. `/admin/users` — 财务账号管理页
