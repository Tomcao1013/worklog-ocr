# 工单核对使用教程

公司 Windows 电脑首次安装或升级，请直接看[第五节](#五公司-windows-电脑局域网部署与发版指南)。财务同事只需打开管理员提供的网址，按第二节操作。

---

## 一、Mac 本地开发环境准备与配置

### 1. 填写 OCR API Key（根目录 `.env`）

本地开发时，若项目根目录还没有 `.env`，先复制 `.env.example` 为 `.env`。使用 DeepSeek V4.1 Flash 时可参照下方填写。

```dotenv
OCR_PROVIDER=vision_api
OCR_API_BASE_URL=https://api.deepseek.com/v1
OCR_API_KEY=在此填入你的API_Key
OCR_MODEL=deepseek-v4.1-flash
OCR_STRUCTURED_MODE=auto
OCR_IMAGE_MAX_EDGE=2560
OCR_MAX_RETRIES=1
OCR_DEFAULT_UNIT=条
```

本地体验可将 `OCR_PROVIDER` 设为 `mock`，使用内置样张，无需密钥。切换到其他兼容 OpenAI 协议的服务时，修改 `OCR_API_BASE_URL` 和 `OCR_MODEL`。

### 2. 打开和关闭工单核对

在 Mac 的 Finder 中进入项目文件夹，首次使用前请确保已安装 `uv` 和 Node.js（含 npm）。

1. 双击 **打开工单核对.command**。看到「工单核对已就绪」后，浏览器会打开 [http://localhost:5173](http://localhost:5173)。关掉网页后想再进入，双击同一个文件即可。
2. 完成工作后，等正在识别的单据处理完，再双击 **关闭工单核对.command**。只关闭网页不会停止后台服务。

也可以在项目根目录运行 `./worklog.sh` 打开、`./worklog.sh stop` 关闭。遇到问题时用 `./worklog.sh status` 检查状态，`./worklog.sh logs` 查看脚本启动的服务日志。脚本也能识别并关闭按原教程在这个项目中启动的前后端。

开发模式首次启动后端会在 `storage/data/worklog.db` 建库并初始化示例主数据。下表中的演示账号不适用于 Windows 生产部署。

| 角色 | 账号 | 密码 | 说明 |
| --- | --- | --- | --- |
| 管理员 | `admin` | `admin123` | 主数据维护、原图复验、审批、导出工资表、账号管理 |
| 财务人员 | `finance1` | `finance123` | 上传手写单据、核对异常、提交复核 |
| 财务人员 | `finance2` | `finance123` | 财务演示账号 2 |

---

## 二、标准业务使用流程

### 第 1 步　管理员配置识别服务与主数据

使用管理员账号登录，打开「系统设置」中的「识别服务」。输入和输出单价按**元 / 百万 Token** 填写，范围为 0 到 10,000。

| 界面 | 设置项 | 用途 |
|---|---|---|
| 输入单价 | `ocr.price_input_per_mtok` | 按输入 Token 估算费用 |
| 输出单价 | `ocr.price_output_per_mtok` | 按输出 Token 估算费用 |

两项均为 0 时，审核总览显示「未设单价」。只填一项时只计算该项。保存后，所有区间按当前单价重算，缺少用量的调用会单独提示。历史费用仅供估算。测试连接前勾选「清空已存密钥」将使用空密钥。修改设置后请先保存再切换页面。

在「主数据」维护员工花名册、工价库和规格词表。点击表头排序，再次点击反向排序，复制当前网址可保留排序。员工默认按工号从小到大排列。启用或停用须点击行内按钮并确认。三张表均支持 CSV 模板和 CSV、XLSX 批量导入。

### 第 2 步　财务上传与核对

1. 财务登录后可直接改退回单、继续草稿，或查看等待复核的单据及本月统计。点击未导出数量可进入已通过列表，在「导出」下查看最近导出时间。
2. 新建时选择工作日期，点击上传区、拖入图片或按 Ctrl/⌘ + V 粘贴截图。支持多选 JPG、PNG 和 WEBP。
3. 对照左侧原图，点击行首展开完整问题和日明细。先处理错误，再核对其余提醒。跨图定位时左侧原图会切换并短暂显示蓝框。
4. 点击「提交复核」。如有错误，工作台会定位到第一处。否则核对数量、金额和待确认提醒后提交。

在输入框外按 `?` 或点击工作台右上角键盘按钮查看快捷键。

| 操作 | 快捷键 |
|---|---|
| 上一处、下一处问题 | Alt + ↑、Alt + ↓ |
| 同列上移、下移 | ↑、↓，Enter 也可到下一行 |
| 退出编辑并回到当前行 | Esc |
| 切换当前行的「已核对」 | 焦点在行上时按空格 |
| 撤销、重做财务编辑 | Ctrl/⌘ + Z、Ctrl/⌘ + Shift + Z |
| 缩放、旋转、适应窗口、切换图片 | + 或 -、R、0、← 或 → |

例如，用 Alt + ↓ 定位数量错误，输入正确数量，按 Esc 再按空格标记当前行已核对。按 Enter 会先移到下一行，随后按 Esc 和空格操作的是下一行。

### 第 3 步：管理员复验与导出 3-Sheet 工资表

1. 切换 `admin` 登录，进入 **审核总览**，点击「待复核」筛选，打开目标单据。切换「今天」「7 天」「30 天」可查看识别用量、费用、质量与人员处理量。
2. 左侧对照转正原图（支持缩放、拖拽、旋转、下载原始归档图），右侧可通过 **「全部 / 人工修正 / 异常提醒」** 筛选重点核查行，并支持展开 10 日明细抽屉查看原值与修改留痕。
3. 点击 **「复核通过」** 或 **「退回修改」**（填写退回原因后财务可继续编辑重提）。
4. 返回列表会保留原筛选。「本次已处理」保留当前标签页最近 20 单，可查看或填写原因撤销重开。
5. 在复验页或审核总览点击 **「导出 Excel」**（也可按需导出 `.csv`），生成包含 3 个工作表的工资簿：
   - `工资明细`：完整计件明细、工号/姓名/车间、品名/工序、数量、单价、金额与异常修正留痕；
   - `按员工汇总`：按员工聚合单据数、总数量、应发总金额；
   - `按品名与单价汇总`：严格按「品名/工序 + 单价」分组汇总（同品名不同单价绝不合并）。

---

## 三、离线评估真实模型准确率（可选）

正式批量投入使用前，可用真实样张离线测试 L1–L3 识别与对账准确率：

1. 将本地真实手写单据照片放入 `backend/eval/images/`（该目录已在 `.gitignore` 中忽略，不会上传仓库），文件名与 `backend/eval/golden/*.json` 中的 `sheet_no` 对应（如 `0018537.jpg`）。
2. 确保根目录 `.env` 已填好 `OCR_API_KEY`，运行评测脚本：
   ```bash
   # 先用 Mock 回归基准逻辑
   cd backend && uv run python eval/run_eval.py --provider mock

   # 使用真实视觉 API 评测本地样张
   cd backend && uv run python eval/run_eval.py --provider vision_api
   ```
   终端会输出单号准确率、工号精确率/召回率、数量与单价完全一致率以及黄灯旗标命中率。

---

## 四、常见问题

- **修改 `.env` 后不生效？** 双击关闭后再打开。Mac 也可在项目根目录运行 `./worklog.sh restart`。Windows 请确认修改的是外层 `WorklogServer\.env`。
- **单据拍歪或倒置了怎么办？** L1 会先按 EXIF 自动转正；若仍存在 90°/180° 倒置，流水线会自动根据模型返回的朝向信息旋转并最多重试 1 次。
- **姓名列空着会报错吗？** 不会。系统以工号为主键，花名册匹配不到仅标黄 `UNKNOWN_EMP_ID`，允许财务先录入再由管理员补录花名册。

---

## 五、公司 Windows 电脑局域网部署与发版指南

选择一台稳定开机的 Windows 10/11 电脑。服务使用明文 HTTP，只限可信公司内网，避免开放到公共网络或互联网。服务电脑关机或休眠后，同事无法访问。

### 1. 首次准备安装包

1. 在普通 PowerShell 运行 [uv 官方安装程序](https://docs.astral.sh/uv/getting-started/installation/)，然后重新打开 PowerShell，运行 `uv --version` 确认可用。首次初始化需要联网下载 Python 3.12 和后端依赖。

   ```powershell
   powershell -ExecutionPolicy ByPass -c "Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression"
   ```

2. 从项目 GitHub Releases 下载同一版本的 **两个附件**，即 `worklog-ocr-v1.2.3.zip` 和 `worklog-ocr-v1.2.3.zip.sha256`。版本号以实际发布为准。请勿使用 GitHub 自动生成的 Source code 压缩包。
3. 在下载目录打开 PowerShell，替换第一行的文件名，运行以下命令。若校验失败，请停止安装并重新下载两个附件。

   ```powershell
   $zip = ".\worklog-ocr-v1.2.3.zip"
   $expected = ((Get-Content "$zip.sha256" -Raw).Trim() -split '\s+')[0]
   if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw "SHA-256 校验失败" }
   ```

4. 校验通过后，在同一个窗口运行以下首次安装命令。示例将文件放在当前用户目录下的新文件夹 `WorklogServer`。**已有安装请直接看「日常维护、离线更新与回滚」**。

   ```powershell
   $root = Join-Path $HOME "WorklogServer"
   New-Item -ItemType Directory -Path $root -ErrorAction Stop
   Expand-Archive -LiteralPath $zip -DestinationPath "$root\current" -ErrorAction Stop
   Copy-Item "$root\current\deploy\win\*.bat" -Destination $root
   ```

   确认 `WorklogServer\current\VERSION` 存在，5 个中文批处理文件与 `current` 文件夹并列。之后都双击外层文件。

### 2. 初始化与放行端口

双击 **初始化安装.bat**，默认会生成外层 `.env` 并安装依赖。窗口询问仓库名时，只输入类似 `Tomcao1013/worklog-ocr` 的 `owner/repo`。暂时只用本地包更新可直接回车。

- 公开仓库的令牌留空。私有仓库请在 GitHub 创建 Fine-grained PAT，仅选该仓库，仓库权限设为 `Contents: Read-only`。在密码提示处粘贴，输入时不回显。可稍后在外层 `.env` 补填 `GITHUB_REPO` 和 `GITHUB_TOKEN`。
- **记下窗口显示的 admin 初始密码**。重复初始化保留原配置。若首次安装中断，可在外层 `.env` 查看 `INIT_ADMIN_PASSWORD`。该值只用于空库建号，修改它不会重置已有用户密码。保护好 `.env`，切勿发送给同事或上传仓库。
- 保持 `APP_ENV=production`、`SEED_DEMO=0` 和 `TRUST_PROXY_HEADERS=false`。不要用 Mac 开发机的 `.env` 覆盖这里的配置。

确认公司网络属于「专用网络」后，在**管理员 PowerShell** 中运行一次以下命令。若公司统一管理防火墙，请联系 IT。若改过 `WORKLOG_PORT`，请同步修改规则和访问地址中的端口。

```powershell
New-NetFirewallRule -DisplayName "Worklog OCR" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8000 -Profile Private
```

### 3. 开机与首次登录

1. 双击 **启动服务.bat**，看到「服务已就绪」后，在本机打开 [工单核对](http://127.0.0.1:8000)。访问 [健康检查](http://127.0.0.1:8000/api/health) 可核对 `status` 为 `ok`，`version` 对应安装版本。
2. 以 `admin` 和初始密码登录，立即点击右上角「修改密码」。在「账号管理」选择「新建账号」给每位财务分配独立账号。忘记密码时，由管理员在该页点击「重置密码」。同一 IP 默认 5 分钟内失败 10 次会锁定 5 分钟，请按提示等待后再试。
3. 在「系统设置 → 识别服务」配置 OCR 并测试连接，默认 `mock` 只用于体验。发布包不带真实员工花名册，请在「主数据」导入实际花名册、核对工价和规格，检查并处理示例主数据。
4. 从另一台公司电脑打开启动窗口显示的 `http://<局域网IPv4>:8000` 或 `http://<计算机名>:8000`。IP 经常变化时可请 IT 在路由器绑定固定地址。每次重启电脑后需再次双击 **启动服务.bat**。

### 4. 日常维护、离线更新与回滚

关停或升级前先通知同事保存工作，等识别任务处理完。关闭浏览器不会停服。

| 操作 | 方法与结果 |
|---|---|
| 正常停服 | 双击 **关闭服务.bat**。修改外层 `.env` 后，先关停再启动。 |
| 在线升级 | 双击 **更新版本.bat**。先下载并校验最新附件，通过后停服、备份数据库、切换程序、同步依赖并重启。版本相同则跳过。 |
| 自动回滚 | 新版依赖同步失败或健康检查未通过时，脚本尝试恢复并重启旧版。请核对窗口中的版本与健康状态，出错时查看 `storage\run\server.log`。 |
| 手动回滚 | 双击 **回滚版本.bat**。仅当外层有 `previous\` 时可回退一次。**仅切换程序版本，保留现有数据库、原图和配置**。 |

在外层 `WorklogServer` 打开 PowerShell，可分别查看状态或手动备份。

```powershell
.\.venv\Scripts\python.exe .\current\deploy\manage.py status
.\.venv\Scripts\python.exe .\current\deploy\manage.py backup
```

数据库 `storage\data\worklog.db` 的备份位于 `storage\backups\`，保留最近 30 份。备份文件不含 `storage\uploads\` 原图和外层 `.env`，请另行安全备份这两项。保留原 `APP_CONFIG_ENC_KEY` 才能读取数据库中的加密配置。

**GitHub 无法访问时**，用其他电脑下载可信 Release 的 ZIP 和同名 `.zip.sha256`，将两个文件复制到公司机同一目录。无需解压，在 `WorklogServer` 中执行以下命令，路径及版本号按实际替换。离线包省去了访问 GitHub 的步骤，新依赖若不在 uv 缓存中仍需联网获取。

```powershell
.\.venv\Scripts\python.exe .\current\deploy\manage.py update --from-zip "D:\Downloads\worklog-ocr-v1.2.4.zip"
```

### 5. Mac 开发机发布新版本

在准备发布的提交上，将 `vX.Y.Z` 换成新版本号，运行 `git tag vX.Y.Z && git push origin vX.Y.Z`。等待 GitHub Actions 的 **Windows LAN release** 测试、构建和发布完成，确认 Releases 中已出现 ZIP 及 SHA-256 两个附件，再通知公司机更新。
