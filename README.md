# worklog-ocr

面向内部财务与管理团队的手写计件工资单据四层混合 AI OCR 识别、三方对账与人工复验系统。

财务人员上传手写工作量单据图片，经由 **L1 图像预处理 → L2 模块化 Skills + DeepSeek V4.1 Flash 结构化抽取 → L3 确定性主数据仲裁与三方算术对账 → L4 HITL 对照复核工作台** 四层流水线完成结构化解析与自动对账；管理员可在后台结合原图复验、管理主数据（员工花名册、工价库、规格词表与别名），并一键导出 3-Sheet 工资表 `.xlsx`。

## 四层混合计件 OCR 架构

| 层级 | 模块 | 核心能力 |
| :--- | :--- | :--- |
| **L1 图像预处理** | `app/services/ocr/preprocess.py` | 基于 Pillow 的 EXIF 方向矫正（`exif_transpose`）、长边等比缩放（`OCR_IMAGE_MAX_EDGE=2560`）与 `4:4:4` 无色度下采样 JPEG 编码，保留手写细笔画且不覆盖原图 |
| **L2 多模态结构化抽取** | `app/services/ocr/skills/` + `vision_api.py` | 模块化 Prompt Skills（通用计件规则、主数据词汇提示、表头/明细/汇总抽取），对接 OpenAI 兼容多模态接口（推荐 DeepSeek V4.1 Flash），支持 `auto \| json_schema \| json_object` 结构化输出自动降级与重试 |
| **L3 确定性仲裁与三方对账** | `app/services/reconcile.py` | 结合主数据（员工花名册、工价库、规格别名）进行确定性归一化与「表头主单价 × 明细数量 ↔ 行小计 ↔ 表尾合计」三方算术对账，自动推断缺失字段并输出红/黄灯告警 |
| **L4 HITL 复核与财务导出** | 前端工作台 + `app/services/export_xlsx.py` | 左图右表分屏对照、对账状态横幅、行内 Diff 留痕、主数据维护与 3-Sheet Excel 工资簿导出 |

## 核心工作流

1. **上传与识别（财务端）**：支持单次上传 1～多张单据图片，自动执行 L1 预处理、L2 视觉结构化抽取与 L3 三方算术对账（默认内置 `MockOCRProvider` 开箱即测）。
2. **对照原图核对（财务端）**：左图右表分屏（原图支持缩放/旋转），展示单据级对账状态、红灯硬校验与黄灯软提醒，支持逐行编辑/增删、人工「已核对」标记及修改留痕，确认无误后提交。
3. **原图复验、主数据管理与导出（管理员端）**：对照原图复验并执行「复核通过 / 退回修改（附原因）」；在 `/admin/master-data` 维护员工花名册、工价库与规格词表；支持导出 CSV 及 3-Sheet `.xlsx` 工资工作簿。

## 技术栈

| 层级 | 选型 | 说明 |
| :--- | :--- | :--- |
| 前端 | React + TypeScript + Vite + Tailwind CSS | 清晰简洁工作风，左图右表对照交互 |
| 后端 | Python + FastAPI + SQLAlchemy + Pillow + openpyxl | 轻量全栈 API，内置图像预处理、三方对账引擎与 `.xlsx` 导出 |
| 存储 | SQLite + 本地原图目录 (`storage/`) | 零外部依赖一键启动，后期可平滑迁移至云数据库与对象存储 |
| OCR | 可插拔 `OCRProvider` + 模块化 Skills | 默认 `MockOCRProvider` 开箱即测；内置 DeepSeek V4.1 Flash 等 OpenAI 兼容视觉 API 适配器 |

## 目录结构

```text
worklog-ocr/
├── README.md              # 项目总览与配置说明
├── DESIGN.md              # MVP 基础设计文档
├── UI_UX_DESIGN.md        # Web UI/UX 设计规范与交互细节
├── CHANGELOG.md           # 版本更新记录
├── .env.example           # 环境变量配置模板
├── backend/               # FastAPI 后端
│   ├── pyproject.toml     # Python 依赖（uv 管理）
│   ├── eval/              # 离线 Golden Set 评测脚本与基线样例
│   │   ├── run_eval.py    # 评测入口（支持 mock / vision_api）
│   │   ├── golden/        # 黄金标注 JSON
│   │   └── images/        # 本地真实样例图片目录（Git 忽略）
│   └── app/
│       ├── core/          # 配置、鉴权、数据库、默认主数据种子
│       ├── models/        # ORM 数据表模型（含主数据与单据对账字段）
│       ├── schemas/       # Pydantic 请求/响应模型
│       ├── api/           # REST API 路由（auth / finance / admin / master_data / files）
│       └── services/
│           ├── ocr/       # L1 预处理、L2 Skills 与可插拔 OCR 引擎
│           ├── reconcile.py    # L3 确定性仲裁与三方算术对账引擎
│           └── export_xlsx.py  # L4 3-Sheet Excel 工资表导出
├── frontend/              # React 前端
│   ├── package.json       # 前端依赖与脚本
│   └── src/
│       ├── api/           # 接口封装与类型
│       ├── components/    # 原图查看器、可编辑明细表、对账与校验栏等
│       ├── pages/         # 登录页、财务端、管理员端（含主数据管理页）
│       └── stores/        # 登录态与全局状态
└── storage/               # 运行时持久化目录（Git 忽略内容）
    ├── uploads/           # 原始上传图片
    └── data/              # SQLite 数据库文件
```

## 快速启动

在公司 Windows 电脑部署，请直接看 [局域网部署与发版指南](#公司-windows-电脑局域网部署与发版指南)。

在 Mac 上，双击项目根目录的 **`打开工单核对.command`**，网站就绪后会打开 [工单核对](http://localhost:5173)。重复打开会复用现有服务。用完双击 **`关闭工单核对.command`**。只关闭浏览器不会停止服务。

两个快捷入口都调用根目录的 `worklog.sh`。首次运行需要 `uv` 和 Node.js（含 npm），脚本会在缺少运行环境时安装项目依赖。以下命令可直接在项目根目录执行。

```bash
./worklog.sh          # 启动并打开网站
./worklog.sh stop     # 关闭前后端
./worklog.sh restart  # 重启并打开，修改 .env 或后端代码后使用
./worklog.sh status   # 查看运行状态
./worklog.sh logs     # 查看脚本最近一次启动的服务日志
```

### 手动开发模式（后端自动重载）

```bash
# 终端 1，从项目根目录启动后端（默认 http://127.0.0.1:8000）
cd backend
uv sync
uv run uvicorn app.main:app --reload

# 终端 2，从项目根目录启动前端（默认 http://localhost:5173）
cd frontend
npm install
npm run dev
```

本地开发环境（`APP_ENV=development`）首次启动会在 `storage/data/worklog.db` 建库并初始化示例主数据。下列账号仅用于开发或显式开启的演示环境。

- 管理员：`admin` / `admin123`
- 财务人员：`finance1` / `finance123`、`finance2` / `finance123`

## 公司 Windows 电脑局域网部署与发版指南

公司机只需安装 [uv](https://docs.astral.sh/uv/getting-started/installation/)。FastAPI 用同一个 `8000` 端口提供网页、静态资源和 `/api`，无需额外运行 Vite、配置跨域或安装 Docker、Node.js、Git。**只在可信公司内网使用**，HTTP 会明文传输密码和登录令牌。不要将该端口映射到公网。

### Mac 开发机发版

确保目标提交包含工作流和部署脚本，仓库已启用 GitHub Actions 并允许工作流写入 Releases。在待发布提交上执行以下命令，将 `vX.Y.Z` 换成未使用的实际版本号。

```bash
git tag vX.Y.Z && git push origin vX.Y.Z
```

[Windows LAN release](.github/workflows/release.yml) 使用 Python 3.12 检查后端并运行测试，再用 Node.js 22 执行 `npm ci` 和 `npm run build`。通过检查后，GitHub Release 会附带 `worklog-ocr-<tag>.zip` 和同名 `.zip.sha256`。

本地跑全量测试时，既有集成测试依赖 `backend/app/data/employee-db.xls`，也可通过 `EMPLOYEE_DB_PATH` 指向符合测试样例的 XLS。CI 用隔离的 `xlwt` 临时合成该测试表。Windows 发布包不含测试表、本机员工花名册、密钥或业务数据。

也可在 Actions 中手动运行并填写版本号。留空时使用所选标签，选分支时自动生成 `v0.0.0-manual.<run_id>`。手动运行同样会发布 Release，公司机下次更新会查询最新发布。

### 公司机首次安装与维护

1. 安装 uv，按 [Windows 操作清单](USAGE.md#五公司-windows-电脑局域网部署与发版指南) 校验首个 Release 的 SHA-256。将 ZIP 内容解压到 `WorklogServer\current\`，复制 `current\deploy\win\` 下 5 个 `.bat` 到外层 `WorklogServer\`。
2. 双击外层 **初始化安装.bat**。按提示输入 `owner/repo`，私有库配置只授权该仓库、`Contents: Read-only` 的 Fine-grained PAT。记下首次显示的管理员密码。
3. 在管理员 PowerShell 执行安装窗口给出的防火墙命令，仅向专用网络（`Private`）开放 TCP 8000。双击 **启动服务.bat**，用 `admin` 登录本机并立即修改密码，创建财务账号、配置 OCR、核对主数据，再将窗口显示的局域网地址交给同事。
4. 双击 **关闭服务.bat** 停服。**更新版本.bat** 会校验发布包、停服备份、替换版本并重启。依赖同步或健康检查失败会尝试自动回滚。也可用 **回滚版本.bat** 恢复上个程序版本，数据库和原图保留当前内容。GitHub 不可达时可用 `update --from-zip`，完整命令见操作清单。

### 运行配置与登录保护

- 运维脚本通过 `WORKLOG_ENV_FILE` 优先加载外层 `.env`，注入数据库、上传目录及前端目录的绝对路径。程序在 `current\`，外层 `.venv\` 与 `storage\` 跨版本复用。`GET /api/health` 的 `version` 取自 `VERSION`，开发态缺失时返回 `dev`。
- 保持 `APP_ENV=production` 和 `SEED_DEMO=0`。启动要求非占位的 `SECRET_KEY`（至少 32 字符）和有效 Fernet 密钥 `APP_CONFIG_ENC_KEY`。空库以至少 8 字符的 `INIT_ADMIN_PASSWORD` 仅创建 `admin`。开启 `SEED_DEMO=1` 会跳过生产校验并补齐演示账号，严禁在公司机开启。
- 固定 `--workers 1`，SQLite 使用 WAL 和 5 秒锁等待。默认按 IP 和“IP + 规范化用户名”分别统计失败。300 秒内第 10 次失败即锁定 300 秒，返回 HTTP 429、`Retry-After` 剩余秒数和中文提示。成功登录清除该账号在该 IP 下的失败记录，IP 总计保留。参数见 [配置模板](.env.example) 的 `LOGIN_RATE_LIMIT_*`。
- `TRUST_PROXY_HEADERS=false` 时使用直连 IP。只有可信代理覆盖 `X-Forwarded-For` 且客户端无法绕过代理时，才可设为 `true` 读取首个地址。管理员重置密码沿用「账号管理」和 `PATCH /api/admin/users/{user_id}`。

## 配置 DeepSeek V4.1 Flash（真实视觉 OCR）

复制 `.env.example` 为 `.env`（位于项目根目录或 `backend/.env`），按需配置以下环境变量：

```dotenv
OCR_PROVIDER=vision_api
OCR_API_BASE_URL=https://api.deepseek.com/v1
OCR_API_KEY=your_deepseek_api_key
OCR_MODEL=deepseek-v4.1-flash
OCR_STRUCTURED_MODE=auto
OCR_IMAGE_MAX_EDGE=2560
OCR_MAX_RETRIES=1
OCR_DEFAULT_UNIT=条
```

- `OCR_STRUCTURED_MODE`：支持 `auto`、`json_schema`、`json_object`。默认 `auto` 会优先尝试严格 `json_schema`，若上游接口不支持则自动降级为 `json_object`。
- `OCR_IMAGE_MAX_EDGE`：L1 预处理长边上限（像素），默认 `2560`，在保留手写细节与控制请求体积之间取得平衡。
- `OCR_MAX_RETRIES`：结构化解析失败或瞬态网络错误时的自动重试次数（默认 `1`）。
- `OCR_DEFAULT_UNIT`：单据未标注计量单位时的默认兜底单位（默认 `条`）。

## 主数据管理与 3-Sheet Excel 导出

- **主数据管理（`/admin/master-data`）**：管理员登录后台后可进入主数据管理页，统一维护三类核心主数据，均支持界面增删改查以及 `.csv` / `.xlsx` 批量导入：
  1. **员工花名册**：工号、姓名、车间与在职状态，用于 L3 员工归属校验。
  2. **工价库**：品名/规格、工序、标准单价与车间，用于 L3 单价仲裁与异常检测。
  3. **规格词表与别名**：向 L2 注入领域词汇提示（`hint_term`），并在 L3 执行手写俗称/错别字到标准规格的别名归一化（`alias_rule`）。
- **3-Sheet `.xlsx` 工资表导出**：管理员在审核列表或复验详情页支持一键导出结构化 `.xlsx` 工作簿，包含 3 个工作表：
  1. `工资明细`：逐行计件明细、工号姓名、规格工序、数量、单价、金额与对账状态。
  2. `按员工汇总`：按员工聚合的总数量与应发工资金额汇总。
  3. `按品名与单价汇总`：按品名/规格与单价维度聚合的产量与金额统计。

## 离线 Golden Set 评测

项目在 `backend/eval/` 内置了离线黄金测试集与自动化评测脚本，用于回归验证 L1–L3 识别与三方对账准确率：

```bash
# 1. 使用内置 Mock 数据与 Golden Set 跑离线回归
cd backend && uv run python eval/run_eval.py --provider mock

# 2. 使用真实视觉模型（如 DeepSeek V4.1 Flash）评测
# 将本地真实单据样例图片放入 backend/eval/images/（该目录已加入 .gitignore）
cd backend && uv run python eval/run_eval.py --provider vision_api
```

## 文档与进度

- 四层混合计件 OCR 架构设计见 [docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md](./docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md)。
- 基础数据库与 MVP 设计见 [DESIGN.md](./DESIGN.md)，页面交互规范见 [UI_UX_DESIGN.md](./UI_UX_DESIGN.md)。
- 版本变更与更新记录见 [CHANGELOG.md](./CHANGELOG.md)。
- **当前状态**：已完成 **v0.2.0** 四层混合计件 OCR（Stage A + B + C）全栈实现与评测闭环，详细变更见 [CHANGELOG.md](./CHANGELOG.md)。
