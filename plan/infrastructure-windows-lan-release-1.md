---
goal: Windows LAN Single-Port Packaging, Login Rate Limiting, and GitHub Release Auto-Update Pipeline
version: 1.0
date_created: 2026-12-20
last_updated: 2026-12-20
owner: worklog-ocr
status: 'Completed'
tags: ['infrastructure', 'deployment', 'security', 'windows', 'github-actions']
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

本计划用于在保持现有 macOS 本地开发体验不变的前提下，为 `worklog-ocr` 建立一套面向公司 Windows 电脑的局域网轻量部署与版本更新体系（路线 A：GitHub Release 轻量压缩包，免 Docker、免 Node.js、免 Git）。开发机推送 `v*` Tag 后，GitHub Actions 自动跑测试、编译前端静态资源并发布约 2–3 MB 的 Release 压缩包；公司 Windows 运行机通过 `deploy/manage.py` 与双击 `.bat` 完成一键初始化、8000 端口局域网启停、自动数据库备份、校验更新与健康检查失败自动回滚，并补齐生产环境密钥/初始账号收紧与登录防爆破限流。

## 1. Requirements & Constraints

- **REQ-001**: 单端口一体化托管——FastAPI 必须在生产模式下通过默认 `8000` 端口同时提供 `/api/*` 接口与预编译的前端静态页面（`frontend_dist/` 或 `frontend/dist/`），并支持 React Router `BrowserRouter` 的 SPA 路由兜底（所有非 `/api` 未知 GET 路径返回 `index.html`），使局域网同事访问 `http://<LAN_IP>:8000` 时同源通信，无需额外运行 Vite 或配置跨源 `CORS_ORIGINS`。
- **REQ-002**: 版本标识暴露——`GET /api/health` 响应新增 `version` 字段（读取根目录 `VERSION` 文件内容，开发态缺失时回退为 `"dev"`），供运维脚本与排查时确认当前运行版本。
- **REQ-003**: SQLite 多人局域网并发防锁——在 `backend/app/core/database.py` 的 SQLite 连接事件 `_set_sqlite_pragma` 中保留 `PRAGMA foreign_keys=ON` 和 `PRAGMA journal_mode=WAL`，新增 `PRAGMA busy_timeout=5000`（5 秒锁等待），避免局域网多人同时上传/审核时偶发 `database is locked`。
- **REQ-004**: 生产环境 `.env` 与数据目录外置——运行机采用 `WorklogServer/` 根目录与 `WorklogServer/current/` 版本目录分离架构；`backend/app/core/config.py` 必须支持 `WORKLOG_ENV_FILE` 环境变量优先指定 `.env` 路径（同时保留原有 `ROOT_DIR/.env` 与 `BACKEND_DIR/.env` 回退），且 `manage.py` 启动服务时通过绝对路径注入 `DATABASE_URL`、`UPLOAD_DIR`、`FRONTEND_DIST_DIR`。
- **REQ-005**: GitHub Actions 自动发版——新增 `.github/workflows/release.yml`，在推送 `v*` Tag 或手动 `workflow_dispatch` 时自动执行：① 后端 `ruff check` 与 `pytest`；② 前端 `npm ci && npm run build`；③ 按白名单组装轻量发布包 `worklog-ocr-<tag>.zip`（不含 `node_modules`、`.venv`、`storage`、`.env`、`tests`、`plan`、`docs`）；④ 生成 `worklog-ocr-<tag>.zip.sha256` 并发布到 GitHub Releases。
- **REQ-006**: Windows 跨版本运维工具——提供纯 Python 标准库编写的 `deploy/manage.py`（支持 `init`、`start`、`stop`、`status`、`update`、`rollback`、`backup` 子命令）与 5 个薄层 Windows `.bat` 入口（`初始化安装.bat`、`启动服务.bat`、`关闭服务.bat`、`更新版本.bat`、`回滚版本.bat`）。
- **REQ-007**: 自动备份与失败自动回滚——`manage.py update` 执行顺序必须严格为：查询 GitHub Releases 最新版本（支持私有库 Fine-grained PAT）→ 对比本地 `current/VERSION` → 下载 `.zip` 与 `.sha256` 并校验摘要 → 停止正在运行的 uvicorn 进程 → 使用 `sqlite3.Connection.backup()` 备份 `worklog.db` 至 `storage/backups/worklog-YYYYMMDD-HHMMSS.db` → 原子轮换 `previous/` 与 `current/` → 执行 `uv sync --frozen` 增量同步外层 `.venv` → 启动服务并轮询 `/api/health` → 若健康检查超时或失败则自动回滚至 `previous/` 并重启。
- **REQ-008**: 局域网访问信息展示——`manage.py start` 监听 `0.0.0.0:<PORT>`（默认 `8000`），启动就绪后自动探测本机局域网 IPv4 与计算机名，在控制台清晰打印本机地址与局域网访问地址。
- **SEC-001**: 生产环境密钥启动强校验——当 `APP_ENV != "development"` 时，`Settings.validate_production_security()`（在 `lifespan` 启动阶段调用，取代仅检查 `SECRET_KEY` 的旧逻辑）必须同时校验：① `SECRET_KEY` 不在占位符集合中且长度 ≥ 32；② `APP_CONFIG_ENC_KEY` 非空且为合法的 32 字节 url-safe base64 Fernet 密钥（调用 `Fernet(key)` 验证），校验不通过则立即抛出 `RuntimeError` 阻止启动。
- **SEC-002**: 生产环境禁止弱口令演示账号——`backend/app/core/seed.py` 中的 `seed_default_users` 在 `APP_ENV != "development"` 且 `SEED_DEMO=False` 且库内无用户时：① 严禁创建 `finance1`/`finance2` 演示账号；② 仅创建 `admin` 账号，密码读取 `settings.INIT_ADMIN_PASSWORD`；若 `INIT_ADMIN_PASSWORD` 为空或长度 < 8，则抛出 `RuntimeError` 拒绝使用硬编码 `admin123`。开发态（`APP_ENV == "development"`）或显式 `SEED_DEMO=1` 保持原有行为不变，避免破坏现有测试与本地开发。
- **SEC-003**: 登录接口防爆破限流——对 `POST /api/auth/login` 增加进程内滑动窗口限流器（`backend/app/core/rate_limit.py`），按「客户端 IP」与「IP + 规范化用户名」双维度计数：窗口期 `LOGIN_RATE_LIMIT_WINDOW_SECONDS`（默认 `300` 秒）内连续登录失败达到 `LOGIN_RATE_LIMIT_MAX_ATTEMPTS`（默认 `10` 次）后，锁定 `LOGIN_RATE_LIMIT_LOCKOUT_SECONDS`（默认 `300` 秒），期间直接返回 HTTP `429 Too Many Requests`、响应头 `Retry-After: <剩余秒数>` 以及中文 `detail`（例如 `"登录失败次数过多，请 X 分钟后再试"`）。登录成功后清除该「IP + 用户名」维度的失败计数；仅统计失败尝试，不误伤正常登录。
- **SEC-004**: 限流客户端 IP 防伪造——默认使用 `request.client.host` 获取客户端 IP，不信任客户端任意伪造的 `X-Forwarded-For` 头；仅当显式配置 `TRUST_PROXY_HEADERS=true` 时才读取 `X-Forwarded-For` 首段。
- **SEC-005**: 私有仓库最小权限鉴权——公司运行机 `.env` 中的 `GITHUB_TOKEN` 仅需单仓库 `Contents: Read-only` 权限的 Fine-grained PAT；`manage.py` 严禁在日志或报错中明文打印 `GITHUB_TOKEN`、`SECRET_KEY`、`APP_CONFIG_ENC_KEY` 或 `INIT_ADMIN_PASSWORD`。
- **CON-001**: `uvicorn` 必须固定 `--workers 1`（SQLite 单写锁 + 进程内 `BackgroundTasks` OCR 管道 + 进程内登录限流器依赖单进程状态）。
- **CON-002**: 管理员重置用户密码功能已在 `PATCH /api/admin/users/{user_id}`（`backend/app/api/admin.py:830-899`）与 `frontend/src/pages/admin/AdminUsersPage.tsx` 完整实现并有测试覆盖（`backend/tests/test_auth_hardening.py`），本计划直接复用，不新增重复端点或 UI。
- **CON-003**: 前端 `frontend/src/api/client.ts:121-128` 与 `LoginPage.tsx` 已能直接解析并展示非 401 状态码（含 429）的 FastAPI `detail` 字符串，无需为 429 额外重写前端错误框架。
- **CON-004**: 公司 Windows 电脑运行阶段不依赖 Docker、Node.js 或 Git，仅需安装 `uv`；`deploy/manage.py` 必须仅使用 Python 3.11+ 标准库（`urllib.request`, `zipfile`, `hashlib`, `sqlite3`, `subprocess`, `socket`, `pathlib`, `json`, `shutil`, `secrets`, `base64`, `os`, `sys`, `time`），禁止引入第三方依赖，保证在 `.venv` 创建前即可执行 `init`。
- **GUD-001**: 保持 macOS 开发流（`worklog.sh`、`打开工单核对.command`、`关闭工单核对.command`）与全部既有 20 个后端测试文件零回归。
- **PAT-001**: 所有新增后端测试遵循仓库既有模式——独立 `tmp_path` SQLite 数据库与本地 fixture（无全局 `conftest.py`），测试完毕不污染全局 `settings` 或进程内限流状态。

## 2. Implementation Steps

### Implementation Phase 1: 后端单端口静态托管、配置与数据库加固

- GOAL-001: 完成 FastAPI 单端口托管 `frontend_dist`、外置 `.env` 支持、生产密钥/初始管理员密码强校验、SQLite `busy_timeout` 及 `/api/health` 版本字段。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | 更新 `backend/app/core/config.py`：1) 支持通过 `os.environ.get("WORKLOG_ENV_FILE")` 指定最高优先级 `.env` 文件；2) 新增配置字段 `FRONTEND_DIST_DIR: str = ""`、`INIT_ADMIN_PASSWORD: str = ""`、`TRUST_PROXY_HEADERS: bool = False`、`LOGIN_RATE_LIMIT_MAX_ATTEMPTS: int = 10`、`LOGIN_RATE_LIMIT_WINDOW_SECONDS: int = 300`、`LOGIN_RATE_LIMIT_LOCKOUT_SECONDS: int = 300`；3) 新增 `resolved_frontend_dist_dir` 属性（优先 `FRONTEND_DIST_DIR`，否则依次检查 `ROOT_DIR / "frontend_dist"` 与 `ROOT_DIR / "frontend" / "dist"`，存在 `index.html` 则返回 `Path`，否则返回 `None`）及 `resolved_app_version` 属性（读取 `ROOT_DIR / "VERSION"`，缺失返回 `"dev"`）；4) 新增 `validate_production_security()`（保留 `validate_secret_key()` 作为兼容调用入口或委托给它）：非 `development` 时校验 `SECRET_KEY` 非占位且 len ≥ 32，校验 `APP_CONFIG_ENC_KEY` 非空且能通过 `cryptography.fernet.Fernet(key.encode())` 构造。 | ✅ | 2026-12-20 |
| TASK-002 | 更新 `backend/app/core/database.py`：在 `_set_sqlite_pragma` 中于 `PRAGMA journal_mode=WAL` 之后添加 `cursor.execute("PRAGMA busy_timeout=5000")`。 | ✅ | 2026-12-20 |
| TASK-003 | 更新 `backend/app/core/seed.py`：修改 `seed_default_users(db)` 逻辑——当库内无用户且 `settings.APP_ENV.strip().lower() != "development"` 且 `not settings.SEED_DEMO` 时，读取 `settings.INIT_ADMIN_PASSWORD.strip()`，若为空或长度 < 8 则抛出 `RuntimeError("INIT_ADMIN_PASSWORD (min 8 chars) must be set to initialize admin user in production")`；否则仅创建 `("admin", init_pwd, "系统管理员", "admin")`，不创建 `finance1`/`finance2`。开发态或 `SEED_DEMO=True` 维持原有逻辑不变。 | ✅ | 2026-12-20 |
| TASK-004 | 更新 `backend/app/main.py`：1) `lifespan` 中将 `settings.validate_secret_key()` 替换为 `settings.validate_production_security()`；2) `GET /api/health` 返回 `{"status": "ok", "ocr_provider": ..., "version": settings.resolved_app_version}`；3) 抽离可测试的静态托管注册函数 `mount_frontend_static(app: FastAPI, dist_dir: Path | None)`：当 `dist_dir` 存在且含 `index.html` 时，挂载 `/assets`（若 `dist_dir / "assets"` 存在）为 `StaticFiles`，并注册位于所有 `/api` 路由之后的 `GET /{full_path:path}` 兜底处理：路径以 `api/` 开头或等于 `api` 时抛出 `404`；目标文件在 `dist_dir` 内且为普通文件时返回 `FileResponse`（防目录穿越 `is_relative_to(dist_dir)`）；其余路径返回 `FileResponse(dist_dir / "index.html")`。 | ✅ | 2026-12-20 |
| TASK-005 | 更新 `.env.example`：补充 `INIT_ADMIN_PASSWORD`、`FRONTEND_DIST_DIR`、`TRUST_PROXY_HEADERS`、`LOGIN_RATE_LIMIT_*` 及 Windows 运维专用配置段（`WORKLOG_PORT=8000`、`GITHUB_REPO=`、`GITHUB_TOKEN=`）注释说明。 | ✅ | 2026-12-20 |

### Implementation Phase 2: 登录防爆破限流

- GOAL-002: 实现线程安全的进程内滑动窗口登录限流器并接入 `POST /api/auth/login`，同时提供测试重置接口确保测试隔离。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-006 | 新建 `backend/app/core/rate_limit.py`：实现 `LoginRateLimiter` 类（使用 `threading.Lock` 与 `time.monotonic()`）：1) 维护两个桶——按 `ip` 维度与按 `(ip, username_lower)` 维度的失败时间戳列表及锁定截止时间 `locked_until`；2) 提供 `check(ip: str, username: str) -> int | None`（若任一维度处于锁定期，返回剩余锁定秒数向上取整 ≥ 1，否则返回 `None`）；3) 提供 `record_failure(ip: str, username: str, *, max_attempts: int, window_seconds: int, lockout_seconds: int) -> int | None`（清理窗口外记录，写入本次失败，若任一维度失败次数 ≥ `max_attempts` 则设置 `locked_until` 并返回锁定秒数）；4) 提供 `record_success(ip: str, username: str) -> None`（清除 `(ip, username_lower)` 维度的失败记录与锁定状态）；5) 提供 `reset() -> None`（供测试清理）与 `extract_client_ip(request: Request, trust_proxy_headers: bool) -> str`；6) 导出模块级单例 `login_rate_limiter = LoginRateLimiter()`，并实现惰性淘汰过期 key 防止长期运行内存无限增长。 | ✅ | 2026-12-20 |
| TASK-007 | 更新 `backend/app/api/auth.py` 的 `POST /api/auth/login`：1) 进入校验前提取 `client_ip = extract_client_ip(request, settings.TRUST_PROXY_HEADERS)` 并调用 `login_rate_limiter.check(client_ip, username)`，若被锁定则抛出 `HTTPException(status_code=429, detail=..., headers={"Retry-After": str(retry_after)})`；2) 用户名不存在或密码错误时调用 `login_rate_limiter.record_failure(...)`，若刚好触发锁定则直接返回 `429`（含 `Retry-After`），否则返回原 `401 "账号或密码错误"`；3) 账号停用返回原 `403`；4) 登录成功时调用 `login_rate_limiter.record_success(client_ip, username)`。 | ✅ | 2026-12-20 |

### Implementation Phase 3: Windows 运维管理脚本与批处理入口

- GOAL-003: 提供仅依赖 Python 标准库的 `deploy/manage.py` 与 5 个 Windows `.bat` 入口，完整覆盖初始化、局域网启停、数据库备份、GitHub Release 校验更新与失败自动回滚。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-008 | 新建 `deploy/manage.py`（纯 Python 3.11+ 标准库）：定义目录约定（`SERVER_ROOT` 为外层运行目录，默认由 `WORKLOG_SERVER_ROOT` 环境变量或自动识别当前脚本是否位于 `current/deploy/manage.py` 推算为 `parents[2]`；兼容源码树内测试调用）。实现以下核心模块与 CLI 子命令：`init`、`start`、`stop`、`status`、`backup`、`update`、`rollback`。 | ✅ | 2026-12-20 |
| TASK-009 | 在 `deploy/manage.py` 实现 `init` 与 `.env` 生成逻辑：1) 检查 `uv` 是否在 PATH 中可用，不可用时打印清晰的 PowerShell 一键安装命令并退出；2) 创建 `storage/data`、`storage/uploads`、`storage/backups`、`storage/run`；3) 若外层 `.env` 不存在，用 `secrets.token_urlsafe(48)` 生成 `SECRET_KEY`、用 `base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()` 生成合法 Fernet `APP_CONFIG_ENC_KEY`、用 `secrets.token_urlsafe(12)` 生成一次性 `INIT_ADMIN_PASSWORD`，写入 `.env`（`APP_ENV=production`、`WORKLOG_PORT=8000`、`DATABASE_URL` 与 `UPLOAD_DIR` 指向外层 `storage/`），并交互式询问可选的 `GITHUB_REPO`（如 `owner/worklog-ocr`）与 `GITHUB_TOKEN`（私有库只读 PAT）；4) 执行 `uv sync --frozen --no-dev` 安装依赖到外层 `SERVER_ROOT/.venv`（通过 `UV_PROJECT_ENVIRONMENT` 环境变量指定外层 `.venv` 路径，使虚拟环境脱离 `current/`）；5) 在控制台打印一次性管理员初始密码（提示首次登录后立即修改）以及 Windows 防火墙放行 8000 端口的 PowerShell/netsh 命令（仅 Private 配置文件）。 | ✅ | 2026-12-20 |
| TASK-010 | 在 `deploy/manage.py` 实现 `start`、`stop`、`status` 与局域网 IP 探测：1) `start` 读取外层 `.env`，检查 `storage/run/server.pid` 对应进程是否存活（防止重复启动）；2) 以 `UV_PROJECT_ENVIRONMENT` 下 `.venv/Scripts/python.exe`（Windows）或 `.venv/bin/python`（POSIX）启动 `-m uvicorn app.main:app --host 0.0.0.0 --port <WORKLOG_PORT> --workers 1`，`cwd=current/backend`，注入 `WORKLOG_ENV_FILE`、`FRONTEND_DIST_DIR`、`DATABASE_URL`、`UPLOAD_DIR`，Windows 下使用 `subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS` 脱离控制台并将 stdout/stderr 追加写入 `storage/run/server.log`；3) 写入 `storage/run/server.pid`，轮询 `http://127.0.0.1:<port>/api/health`（超时 30 秒，间隔 0.5 秒）验证返回 `status == "ok"`；4) 探测本机局域网 IPv4（通过 UDP socket connect `("8.8.8.8", 80)` 取 `getsockname()[0]`，失败回退 `socket.gethostbyname(socket.gethostname())`）并打印本机与同事局域网访问链接及当前 `version`；5) `stop` 读取 PID，Windows 下执行 `taskkill /PID <pid> /T /F`（POSIX 用 `SIGTERM` + 等待 + `SIGKILL`），等待进程退出（≤ 10 秒）后清理 PID 文件；6) `status` 输出运行状态、PID、端口、当前版本与健康检查结果。 | ✅ | 2026-12-20 |
| TASK-011 | 在 `deploy/manage.py` 实现 `backup`、`update`、`rollback`：1) `backup` 使用 `sqlite3.connect` + `src.backup(dst)` 在线安全备份 `storage/data/worklog.db` 到 `storage/backups/worklog-YYYYMMDD-HHMMSS.db`（库文件不存在时跳过并提示），并自动保留最近 30 份备份；2) `update` 调用 GitHub API `GET https://api.github.com/repos/<GITHUB_REPO>/releases/latest`（带 `Accept: application/vnd.github+json`、`User-Agent: worklog-ocr-updater`，若配了 `GITHUB_TOKEN` 则带 `Authorization: Bearer <token>`）；比对 `tag_name` 与 `current/VERSION`（相同则提示已是最新版并退出，支持 `--force`）；查找附件 `worklog-ocr-<tag>.zip` 与 `worklog-ocr-<tag>.zip.sha256`（私有库附件下载需通过 asset API URL 加 `Accept: application/octet-stream`）；校验 SHA-256 一致；3) 依次执行 `stop` → `backup` → 将临时解压目录准备就绪 → 删除旧 `previous/` → 重命名 `current/` 为 `previous/` → 重命名新解压目录为 `current/` → 同步更新外层 `.bat` 入口（若包内有新版） → `uv sync --frozen --no-dev` → `start`（含健康检查）；4) 若 `uv sync` 或 `start` 健康检查失败，立即捕获异常并自动执行 `rollback`（停服 → 移除故障 `current/` → 将 `previous/` 恢复为 `current/` → `uv sync --frozen --no-dev` → `start`）并返回非零退出码。 | ✅ | 2026-12-20 |
| TASK-012 | 新建 5 个 Windows 批处理脚本位于 `deploy/win/`：`初始化安装.bat`、`启动服务.bat`、`关闭服务.bat`、`更新版本.bat`、`回滚版本.bat`。要求：使用 `chcp 65001 >nul` 避免中文乱码；`setlocal` 定位脚本所在目录 `%~dp0` 作为 `WORKLOG_SERVER_ROOT`；优先使用 `%~dp0.venv\Scripts\python.exe`，若不存在（首次 `init`）则调用 `uv run --no-project python` 执行 `%~dp0current\deploy\manage.py <subcommand>`；执行完毕加 `pause` 便于用户查看 IP 地址或错误提示（窗口不闪退）。 | ✅ | 2026-12-20 |

### Implementation Phase 4: GitHub Actions 自动打包发版流水线

- GOAL-004: 建立推送 `v*` Tag 自动触发测试、构建、白名单打包、SHA-256 校验与 GitHub Release 上传的 CI/CD 工作流。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-013 | 新建 `.github/workflows/release.yml`：触发条件为 `push.tags: ['v*']` 与 `workflow_dispatch`（可选 `tag` 输入）；设置 `permissions: contents: write`；在 `ubuntu-latest` 上按顺序执行：1) `actions/checkout@v4`；2) `astral-sh/setup-uv@v5` + Python 3.12，在 `backend/` 下运行 `uv sync --frozen`、`uv run ruff check`、`uv run pytest`；3) `actions/setup-node@v4`（Node 22），在 `frontend/` 下运行 `npm ci && npm run build`；4) 组装临时发布目录 `release_stage/`，仅拷入白名单文件：`backend/app/`、`backend/pyproject.toml`、`backend/uv.lock`、`frontend/dist/` → `frontend_dist/`、`deploy/manage.py`、`deploy/win/*.bat`、`.env.example`，并写入 `VERSION`（值为当前 Tag）；5) 打包生成 `worklog-ocr-<tag>.zip` 与 `worklog-ocr-<tag>.zip.sha256`（并断言包内不含 `.env`、`storage`、`node_modules`、`.venv`、`tests`）；6) 使用 `gh release create`（或 `softprops/action-gh-release@v2`）创建 Release 并上传 `.zip` 与 `.sha256`，自动生成 Release Notes。 | ✅ | 2026-12-20 |
| TASK-014 | 更新 `.gitignore`：忽略本地打包测试产物（如 `release_stage/`、`worklog-ocr-*.zip`、`worklog-ocr-*.zip.sha256`、`storage/backups/`），同时确保 `deploy/` 和 `.github/` 正常纳入版本控制。 | ✅ | 2026-12-20 |

### Implementation Phase 5: 自动化测试、验证与文档更新

- GOAL-005: 为所有新增后端与运维逻辑补齐自动化测试，执行全量静态与单元测试验证，并补充 Windows 局域网部署与发版操作手册。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-015 | 新建 `backend/tests/test_production_packaging.py`：覆盖：1) `validate_production_security` 在非 dev 环境下拒绝默认/短 `SECRET_KEY`、拒绝缺失或非法 `APP_CONFIG_ENC_KEY`，合法配置通过；2) `seed_default_users` 在 `APP_ENV=production` 空库下缺少 `INIT_ADMIN_PASSWORD` 或短密码抛 `RuntimeError`，提供合法密码时仅创建 `admin` 且不创建 `finance1`/`finance2`；3) `mount_frontend_static` 挂载临时 `dist_dir` 后，`/`、`/admin/users`、`/finance/workbench/123` 返回 `index.html`，`/assets/app.js` 返回静态文件，`/api/nonexistent` 返回 `404` 而非 `index.html`，目录穿越 `/../../etc/passwd` 不泄露文件；4) `GET /api/health` 返回 `version` 字段；5) SQLite 连接确认 `PRAGMA busy_timeout` 为 `5000`、`journal_mode` 为 `wal`。 | ✅ | 2026-12-20 |
| TASK-016 | 新建 `backend/tests/test_login_rate_limit.py`：覆盖：1) 同一 IP + 用户名连续失败达到阈值后返回 `429` 且携带 `Retry-After` 头与中文提示；2) 锁定期间即使输入正确密码仍返回 `429`；3) 不同 IP 不互相锁定；4) 达到阈值前成功登录会清空该 `(ip, username)` 的失败计数；5) 默认不信任伪造的 `X-Forwarded-For` 头（改 XFF 无法绕过同 IP 限流），开启 `TRUST_PROXY_HEADERS=True` 后按 XFF 区分 IP。 | ✅ | 2026-12-20 |
| TASK-017 | 新建 `backend/tests/test_deploy_manage.py`：在 `tmp_path` 模拟 `WorklogServer/` 目录测试 `deploy/manage.py` 核心函数（不依赖真实网络与真实 Windows 进程）：1) `init` 自动生成 `.env` 且 `SECRET_KEY` 长度 ≥ 32、`APP_CONFIG_ENC_KEY` 可被 `Fernet` 解析、`INIT_ADMIN_PASSWORD` 长度 ≥ 8；2) `backup` 对真实 SQLite 文件产出完整可读备份；3) `update` 的 SHA-256 校验（正确通过、篡改拒绝）、`current/` → `previous/` 轮换，以及当健康检查回调失败时自动触发 `rollback` 恢复原 `VERSION`；4) `rollback` 手动切回 `previous/`。 | ✅ | 2026-12-20 |
| TASK-018 | 更新 `README.md` 与 `USAGE.md`：新增「公司 Windows 电脑局域网部署与发版指南」章节，包含：首次安装 `uv`、解压首个 Release 并双击 `初始化安装.bat`、Windows 防火墙 8000 端口放行、私有仓库 Fine-grained PAT 配置、Mac 开发机 `git tag vX.Y.Z && git push origin vX.Y.Z` 发版流程、公司机双击 `更新版本.bat` / `回滚版本.bat` 日常运维。 | ✅ | 2026-12-20 |
| TASK-019 | 执行最终全量验证：1) `cd backend && uv run ruff check`；2) `cd backend && uv run pytest`；3) `cd frontend && npm run build`；4) 确认所有新增与既有测试 100% 通过。 | ✅ | 2026-12-20 |

## 3. Alternatives

- **ALT-001**: **Docker + Docker Compose / GHCR 镜像分发**——未选择，因为目标运行机是公司日常办公 Windows 电脑，安装 Docker Desktop 常受权限限制且常驻占用 2–4 GB 内存；轻量 Release zip 包（~2–3 MB）+ `uv` 零虚拟化开销、免管理员权限即可安装。
- **ALT-002**: **PyInstaller 单文件打包**——未选择，因为需要 Windows runner 交叉/原生打包、体积大、易触发公司杀毒软件误报，且排查问题和增量更新依赖困难。
- **ALT-003**: **在公司电脑直接 `git pull` + 本地编译前端**——未选择，因为要求公司电脑维护 Git、Node.js、npm 依赖与网络代理，升级耗时长且易因环境差异失败。
- **ALT-004**: **使用 Redis / SlowAPI 做分布式登录限流**——未选择，因为本项目固定 `--workers 1` 单进程运行，纯标准库内存滑动窗口限流零外部依赖、逻辑透明且易于单元测试。

## 4. Dependencies

- **DEP-001**: 公司 Windows 运行机需预先安装 `uv`（Astral 官方单文件工具，支持自动下载独立版 Python 3.12 并管理 `.venv`，无需预装 Python / Node.js / Git）。
- **DEP-002**: GitHub 仓库启用 GitHub Actions 与 Releases（私有仓库免费额度完全覆盖每月数十次小包构建）；若为私有仓库，需生成一个仅授权单仓库 `Contents: Read-only` 的 Fine-grained Personal Access Token。
- **DEP-003**: 后端既有依赖 `cryptography`（`Fernet` 密钥校验）与 `fastapi` / `starlette.staticfiles`（`StaticFiles`、`FileResponse`），均已在 `backend/pyproject.toml` 中存在，无需新增任何第三方 Python 或 npm 包。

## 5. Files

- **FILE-001**: `backend/app/core/config.py` — 新增 `WORKLOG_ENV_FILE` 支持、静态目录/版本/限流/代理头/初始密码配置项及 `validate_production_security()`。
- **FILE-002**: `backend/app/core/database.py` — 为 SQLite 连接事件补充 `PRAGMA busy_timeout=5000`。
- **FILE-003**: `backend/app/core/seed.py` — 生产模式空库禁止创建 `finance1`/`finance2` 弱口令账号，强制使用 `INIT_ADMIN_PASSWORD`。
- **FILE-004**: `backend/app/core/rate_limit.py` — 新增进程内线程安全滑动窗口登录限流器与客户端 IP 提取函数。
- **FILE-005**: `backend/app/api/auth.py` — 在 `POST /api/auth/login` 接入 `login_rate_limiter` 并返回 429 + `Retry-After`。
- **FILE-006**: `backend/app/main.py` — 调用 `validate_production_security()`、`/api/health` 返回 `version`、挂载 `frontend_dist` 静态文件与 SPA 路由兜底。
- **FILE-007**: `.env.example` — 补充生产安全、限流与 Windows 运维配置模板项。
- **FILE-008**: `deploy/manage.py` — 新增纯标准库运维脚本（`init`/`start`/`stop`/`status`/`backup`/`update`/`rollback`）。
- **FILE-009**: `deploy/win/初始化安装.bat`、`启动服务.bat`、`关闭服务.bat`、`更新版本.bat`、`回滚版本.bat` — Windows 双击薄层批处理入口。
- **FILE-010**: `.github/workflows/release.yml` — 新增 Tag 触发的测试、前端构建、白名单压缩、SHA-256 生成与 GitHub Release 发布工作流。
- **FILE-011**: `.gitignore` — 忽略本地打包测试临时目录与备份目录。
- **FILE-012**: `backend/tests/test_production_packaging.py`、`backend/tests/test_login_rate_limit.py`、`backend/tests/test_deploy_manage.py` — 新增三组自动化测试。
- **FILE-013**: `README.md`、`USAGE.md` — 补充 Windows 局域网部署与 GitHub 发版运维文档。

## 6. Testing

- **TEST-001**: 后端单测 `cd backend && uv run pytest tests/test_production_packaging.py` — 验证生产密钥校验、生产种子账号隔离、单端口静态资源/SPA 兜底/防路径穿越、`/api/health` 版本字段、SQLite `busy_timeout`。
- **TEST-002**: 后端单测 `cd backend && uv run pytest tests/test_login_rate_limit.py` — 验证同 IP/同账号失败触发 429 + `Retry-After`、成功登录后重置计数、跨 IP 隔离、默认防 `X-Forwarded-For` 伪造。
- **TEST-003**: 运维脚本单测 `cd backend && uv run pytest tests/test_deploy_manage.py` — 验证 `init` 密钥生成合法性、SQLite 在线备份、SHA-256 校验、版本目录原子轮换与健康检查失败自动回滚。
- **TEST-004**: 回归与静态门禁 — `cd backend && uv run ruff check`、`cd backend && uv run pytest`（全量 23 个测试模块全绿）、`cd frontend && npm run build`（TypeScript 与 Vite 构建零错误）。

## 7. Risks & Assumptions

- **RISK-001**: **Windows 文件锁导致目录重命名失败**——若除 `server.pid` 外的其他进程占用 `current/` 内文件，或 `taskkill` 后句柄释放延迟，重命名 `current/` 为 `previous/` 可能报 `PermissionError`。缓解：`manage.py` 在 `stop` 后轮询等待进程彻底退出，重命名目录时做最多 5 次短间隔重试，失败则中止更新并保持旧版本可启动。
- **RISK-002**: **公司内网访问 GitHub Releases 速度慢或被代理拦截**——缓解：`manage.py` 使用 `urllib.request` 自动尊重系统/环境变量 `HTTPS_PROXY`/`HTTP_PROXY`，并设置合理超时与清晰的网络错误提示；极端情况下支持 `manage.py update --from-zip <本地zip路径>` 离线包手动升级兜底。
- **RISK-003**: **局域网 HTTP 明文传输**——同 WiFi 内网走 HTTP `8000` 端口时 JWT 与密码在局域网内明文传输。缓解：明确约定仅限公司可信内网使用，Windows 防火墙规则限定仅对「专用网络（Private）」开放 8000 端口；若未来暴露公网必须前置 Caddy/Cloudflare Tunnel 启用 HTTPS。
- **RISK-004**: **动态内网 IP 变更导致同事书签失效**——缓解：文档中明确建议在公司路由器绑定静态 IP，或在局域网使用 Windows 主机名 `http://<计算机名>:8000`。
- **ASSUMPTION-001**: 公司 Windows 电脑为 Windows 10/11 64 位系统，允许普通用户运行 PowerShell 安装 `uv` 并在专用网络放行 TCP 8000 入站端口。
- **ASSUMPTION-002**: 局域网并发用户规模为中小团队（≤ 20 人），单 worker FastAPI + SQLite WAL (`busy_timeout=5000`) 足以支撑日常工单上传与审核。

## 8. Related Specifications / Further Reading

- [backend/app/main.py](../backend/app/main.py)
- [backend/app/core/config.py](../backend/app/core/config.py)
- [backend/app/core/seed.py](../backend/app/core/seed.py)
- [backend/app/api/auth.py](../backend/app/api/auth.py)
- [backend/tests/test_auth_hardening.py](../backend/tests/test_auth_hardening.py)
- [worklog.sh](../worklog.sh)
