# worklog-ocr

面向内部财务与管理团队的工作量单据 AI OCR 识别与人工复验系统（MVP）。

财务人员上传工作量单据图片，经由可插拔 OCR 引擎提取「工作人员、对应编号、当天工作量」，对照原图完成基础校验与人工核对后提交；管理员可在后台结合原始单据图片逐条复验、审批或退回，并导出结构化表格。

## 核心工作流

1. **上传与识别（财务端）**：支持单次上传 1～多张单据图片，触发 OCR 自动抽取结构化明细（MVP 默认内置模拟识别，预留多模态视觉模型 API 适配器）。
2. **对照原图核对（财务端）**：左图右表分屏（原图支持缩放/旋转），提供红灯硬校验、黄灯软提醒（重复编号、低置信度等）、逐行编辑/增删、人工「已核对」标记及修改留痕，确认无误后提交。
3. **原图复验与导出（管理员端）**：查看上传人、时间、工作日期等基础信息及对应原图，支持快速筛选人工修正项、执行「复核通过 / 退回修改（附原因）」、导出 CSV（Excel 直接打开）以及管理财务账号。

## 技术栈

| 层级 | 选型 | 说明 |
| :--- | :--- | :--- |
| 前端 | React + TypeScript + Vite + Tailwind CSS | 清晰简洁工作风，左图右表对照交互 |
| 后端 | Python + FastAPI + SQLAlchemy | 轻量全栈 API，后续便于扩展 Python 图像处理与财务分析 |
| 存储 | SQLite + 本地原图目录 (`storage/`) | 零外部依赖一键启动，后期可平滑迁移至云数据库与对象存储 |
| OCR | 可插拔 `OCRProvider` 抽象层 | 默认 `MockOCRProvider` 开箱即测；内置 OpenAI 兼容视觉 API 适配器骨架 |

## 目录结构

```text
worklog-ocr/
├── README.md              # 项目总览
├── DESIGN.md              # MVP 完整设计文档（数据表、校验规则、API、OCR 抽象层）
├── UI_UX_DESIGN.md        # Web UI/UX 设计规范与交互细节
├── CHANGELOG.md           # 版本更新记录
├── .env.example           # 环境变量配置模板
├── backend/               # FastAPI 后端
│   ├── pyproject.toml     # Python 依赖（uv 管理）
│   └── app/
│       ├── core/          # 配置、鉴权、数据库
│       ├── models/        # ORM 数据表模型
│       ├── schemas/       # Pydantic 请求/响应模型
│       ├── api/           # REST API 路由（auth / finance / admin / files）
│       └── services/ocr/  # 可插拔 OCR 引擎（base / mock / vision_api）
├── frontend/              # React 前端
│   ├── package.json       # 前端依赖与脚本
│   └── src/
│       ├── api/           # 接口封装与类型
│       ├── components/    # 原图查看器、可编辑明细表、校验栏等
│       ├── pages/         # 登录页、财务端、管理员端页面
│       └── stores/        # 登录态与全局状态
└── storage/               # 运行时持久化目录（Git 忽略内容）
    ├── uploads/           # 原始上传图片
    └── data/              # SQLite 数据库文件
```

## 快速启动

```bash
# 1. 启动后端（默认 http://127.0.0.1:8000）
cd backend
uv sync
uv run uvicorn app.main:app --reload

# 2. 新开终端启动前端（默认 http://localhost:5173）
cd frontend
npm install
npm run dev
```

首次启动后端会自动创建 SQLite 数据库（`storage/data/worklog.db`）并初始化默认演示账号：
- 管理员：`admin` / `admin123`
- 财务人员：`finance1` / `finance123`、`finance2` / `finance123`

如需切换真实多模态视觉 OCR，请复制 `.env.example` 为 `.env`，设置 `OCR_PROVIDER=vision_api` 并填入 `OCR_API_BASE_URL`、`OCR_API_KEY` 与 `OCR_MODEL`。

## 文档与进度

- 详细架构、数据库表结构与接口定义见 [DESIGN.md](./DESIGN.md)。
- 页面布局、交互细节与视觉规范见 [UI_UX_DESIGN.md](./UI_UX_DESIGN.md)。
- 版本变更与更新记录见 [CHANGELOG.md](./CHANGELOG.md)。
- **当前状态**：已完成 MVP v0.1.0 全栈实现与核心链路验证，详细变更见 [CHANGELOG.md](./CHANGELOG.md)。
