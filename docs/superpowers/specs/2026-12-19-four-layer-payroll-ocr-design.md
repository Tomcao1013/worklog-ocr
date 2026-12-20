# Worklog OCR — 四层混合手写工资单识别系统全栈设计规格（Spec）

- **日期**: 2026-12-19
- **状态**: 待评审（Draft for User Approval）
- **范围**: 覆盖 **阶段 A（L1+L2+L3 核心识别与校验底座 + Golden Eval）**、**阶段 B（三层数据模型与主数据底座）**、**阶段 C（HITL 复核工作台与财务 Excel 导出）**
- **VLM 接入目标**: `deepseek v4.1 flash`（OpenAI 兼容 Chat Completions 多模态接口，通过 `.env` 配置 `OCR_API_BASE_URL` / `OCR_API_KEY` / `OCR_MODEL`）

---

## 1. 背景与目标

现有 `worklog-ocr` v0.1.0 MVP 采用扁平单日模型（`Submission(work_date) -> WorkRecord(staff_name, staff_code, workload, unit)`），无法适配真实车间手写「车间产量记录」单据：

1. **排版高度不固定**：存在 EXIF 旋转（如 `orientation=6`）、上表分块（空行分隔）、日期列动态（0～10 列且可能有序列误写如 `3日` 实为 `23日`）、表头第二行辅助小字、底部动态附加 `车 / 称 / 挑` 工序行。
2. **语义陷阱多**：印刷「单价」栏实际手写品名/规格/工艺；姓名列常为空（须由工号查花名册带出）；红字既可能是预印 `No` 单号、带单位规格（`8-15cm`），也可能是标题旁/表格格内主单价（如 `2` 带上标 `30`、格内 `2.50`）或大括号跨多行共享的底部工序单价（`0.57`、`0.60`、`0.07`）。
3. **口径与防幻觉要求高**：工资数量权威口径为该行「合计」列（缺失时方用日格求和兜底并标黄）；允许跨工序存在合理小差异（如车毛 `1048` vs 称毛 `1047`），严禁大模型静默平账。

### 关键已确认决策
- **数据库迁移策略**：现有 SQLite 开发库（`storage/data/worklog.db`）直接清空重建为新三层表结构，通过 `seed.py` 初始化默认账号及样张对应的示例花名册、工价库与规格词表。
- **绿灯单据流程（方案 A）**：全绿灯单据在识别入库后自动将本单所有行标记为 `is_verified = true`（免去逐行勾选），财务看一眼即可一键提交；依然保留管理员终审复验与导出闭环。
- **本期不做（留作阶段 D）**：VLM 单元格级精确 bbox 自动裁图高亮、自动模型微调、多级审批流。

---

## 2. 系统总体架构与数据流

```mermaid
flowchart LR
    U["财务上传原图"] --> L1["L1 预处理层\nEXIF转正 / 4:4:4保真缩放 / 质量元信息"]
    L1 -->|"后台异步任务"| L2["L2 视觉提取层\n模块化Skills + 动态词表 + DeepSeek V4.1 Flash"]
    L2 -->|"orientation != 0\n最多重试1次"| L1
    L2 -->|"RawSheetExtraction JSON\n(只转录不纠偏)"| L3["L3 确定性仲裁与校验引擎\n红字仲裁 / 花名册 / 词表 / 工价库 / 三道校验 / 跨单去重"]
    MD[("主数据表\n花名册 / 工价库 / 词表")] --> L2
    MD --> L3
    L3 --> DB[("SQLite 三层表\n单据级 / 行级 / 日级")]
    DB --> L4["L4 HITL 复核工作台\n单据头 + 分组计件表 + 日明细抽屉 + 黄灯确认"]
    L4 -->|"编辑/确认触发 L3 重算"| L3
    L4 -->|"提交复验 -> 管理员通过"| EXP["财务导出\n3页签 .xlsx / .csv"]
```

### 各层单一职责边界
| 层级 | 模块位置 | 职责边界（做什么 / 不做什么） |
| :--- | :--- | :--- |
| **L1 预处理层** | `backend/app/services/ocr/preprocess.py` | 存档原图、EXIF 物理转正、RGB 规范化、长边限幅 + JPEG 4:4:4 护红字压缩、质量元信息、按 L2 反馈执行旋转自愈。**不做**透视裁边、二值化、强去阴影、HSV 抠图。 |
| **L2 视觉提取层** | `backend/app/services/ocr/{skills/,prompt_builder.py,schema.py,vision_api.py,mock.py}` | 组装版本化 Skill 模块 + 动态高频词表，调用 VLM 按三层 Schema **原样转录**文本、数字、涂改、红字候选与大括号行关联。**不做**算术纠偏、合计重算、花名册脑补、金额计算。 |
| **L3 确定性引擎** | `backend/app/services/reconcile/{sheet_parser.py,price_arbiter.py,employee_matcher.py,arithmetic_checks.py,engine.py}` | 100% 纯确定性代码 + 主数据查库：单号提取、日期序列校验、规格归一、红字价格仲裁与工价复核、工号/工序拆解与花名册带出、三道算术校验、Decimal 金额计算、跨单去重、红黄绿分级。 |
| **L4 HITL 与导出** | `frontend/src/components/workbench/`, `frontend/src/pages/admin/`, `backend/app/services/exporter.py` | 左图（转正工作图）右表（单据头 + 工序分组 + 可展开日格）复核、黄灯旗标聚焦与一键确认、主数据管理与批量导入、按财务口径导出多页签 `.xlsx`。前端**不再**维护独立校验规则副本。 |

---

## 3. L1 预处理层详细设计

模块：`backend/app/services/ocr/preprocess.py`（新增依赖：`Pillow>=11.0.0`）

1. **双文件留存**：
   - 上传文件原样落盘为 `sub_{submission_id}_{uuid}_orig{ext}`（永不修改）。
   - 预处理产出工作图 `sub_{submission_id}_{uuid}_proc.jpg`。
2. **确定性处理管线**（`preprocess_image(orig_path, proc_path, max_edge=2560, extra_rotate_cw=0) -> PreprocessResult`）：
   - 读取原始 EXIF `Orientation` 值；调用 `ImageOps.exif_transpose(img)` 执行像素级物理转正并移除 EXIF 方向标签。
   - 若传入 `extra_rotate_cw`（`90 | 180 | 270`，用于 L2 方向自愈），执行顺时针旋转 `img.rotate(-extra_rotate_cw, expand=True)`。
   - 统一转换为 `RGB`（透明背景铺白底）。
   - 若 `max(width, height) > max_edge`（默认 `2560`，通过 `OCR_IMAGE_MAX_EDGE` 配置），使用 `Image.Resampling.LANCZOS` 等比缩放；不放大低分辨率图。
   - 以 `format="JPEG", quality=92, subsampling=0, optimize=True` 保存为工作图（`subsampling=0` 即 4:4:4 色度保真，防止细红笔数字边缘发虚）。
3. **质量元信息 (`preprocess_meta_json`)**：
   - 记录：`orig_width`、`orig_height`、`proc_width`、`proc_height`、`exif_orientation`、`applied_extra_rotate_cw`、`low_resolution`（`min(proc_width, proc_height) < 800`）。
4. **无 EXIF 倒置图自愈**：
   - 当第一次 VLM 返回 `image_orientation_deg in {90, 180, 270}` 时，后台管线调用 `preprocess_image(..., extra_rotate_cw=deg)` 覆盖工作图，并以更新后的工作图重新执行一次 L2 提取（每图最多自愈 1 次，避免死循环）。

---

## 4. L2 视觉提取层详细设计

### 4.1 模块化 Skill 与 Prompt 组装

目录：`backend/app/services/ocr/skills/`

| 文件 | 职责 |
| :--- | :--- |
| `01_transcribe_rules.md` | 总原则：只转录不计算；禁止抹平合计差异；涂改必须输出 `raw_text`（如 `"84->94"`）、最终可见值 `value` 与 `is_altered: true`；字迹模糊降低 `confidence` 并填 `uncertainty_note`；判断 `image_orientation_deg`。 |
| `02_layout_zones.md` | 区域定位：印刷抬头锚点；`No` 单号位置；印刷「品名」栏可空；**印刷「单价」栏手写的是规格/工艺描述，绝不当数值单价**；姓名列常空不脑补；10 个「日」列动态识别（空「日」记 null），表头第二行小字写入 `sub_annotation` 不当产量；上表空行记录 `block_index`；底部总计写入 `upper_grand_total` 不当员工行；底部 `工号+车/称/挑` 归入 `bottom_process`。 |
| `03_red_ink_rules.md` | 红字专项：所有红字统一收集进 `red_ink_candidates`；区分 `header_or_title`（标题旁红小数，注意 `2` 带上标 `30` 还原为 `2.30`）、`in_grid`（表格格内红小数如图 3 的 `2.50`，对应日格标记 `is_red_ink: true`）、`bottom_process`（底部工序红单价，**如带红大括号必须填写 `has_brace: true` 与覆盖的 `linked_row_refs` 如 `["516车","526车","506车"]`**）、`spec_or_other`（如 `8-15cm`、`No 0018537`）。 |
| `04_output_contract.md` | JSON 输出约定：空白或「—」日格不输出（仅输出有字迹的非空日格，减少宽表串列与输出 Token）；「合计」列全空时 `row_total.value` 必须为 `null`，严禁自行求和补填。 |

**运行时组装器（`prompt_builder.py`）**：
- `build_extraction_prompt(vocab_terms: list[str], include_schema_hint: bool) -> BuiltPrompt(system_prompt, user_prompt, prompt_version)`
- 动态从 `spec_vocabularies` 表读取启用的 `vocab_type == "hint_term"` 词条（按分类拼成紧凑提示块：品名/工艺/单位/工序后缀），**不注入员工花名册**。
- `prompt_version` 由静态 Skill 内容与词表摘要的 SHA-256 前 8 位构成（如 `skills-v1-a3f91c2b`），随每次识别落库。

### 4.2 严格三层提取 Schema（`backend/app/services/ocr/schema.py`）

Pydantic v2 模型 `RawSheetExtraction`（核心结构）：

```python
class TextValueField(BaseModel):
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    confidence: float | None = None
    parse_error: bool = False  # 容错解析无法转数值时置 True

class ExtraSpecAnnotation(BaseModel):
    text_raw: str
    is_red_ink: bool = False
    location_hint: str | None = None

class DateColumnHeader(BaseModel):
    col_index: int  # 1..10
    raw_text: str | None = None
    day_number: int | None = None
    sub_annotation: str | None = None

class RedInkCandidate(BaseModel):
    text_raw: str
    numeric_value: float | None = None
    zone: Literal["header_or_title", "in_grid", "bottom_process", "spec_or_other"]
    has_brace: bool = False
    linked_row_refs: list[str] = Field(default_factory=list)
    location_hint: str | None = None
    confidence: float | None = None

class DailyCellExtraction(BaseModel):
    col_index: int  # 1..10
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None
    parse_error: bool = False

class RowExtraction(BaseModel):
    row_seq: int
    section: Literal["upper_main", "bottom_process"]
    block_index: int = 1
    emp_label_raw: str
    name_raw: str | None = None
    daily_cells: list[DailyCellExtraction] = Field(default_factory=list)
    row_total: TextValueField | None = None
    row_note: str | None = None

class SheetHeaderExtraction(BaseModel):
    product_name_raw: str | None = None
    price_field_text_raw: str | None = None
    extra_spec_annotations: list[ExtraSpecAnnotation] = Field(default_factory=list)
    date_columns: list[DateColumnHeader] = Field(default_factory=list)
    upper_grand_total: TextValueField | None = None

class RawSheetExtraction(BaseModel):
    image_orientation_deg: Literal[0, 90, 180, 270] = 0
    form_title: str | None = None
    sheet_no_raw: str | None = None
    document_confidence: float | None = None
    header: SheetHeaderExtraction = Field(default_factory=SheetHeaderExtraction)
    red_ink_candidates: list[RedInkCandidate] = Field(default_factory=list)
    rows: list[RowExtraction] = Field(default_factory=list)
```

### 4.3 DeepSeek V4.1 Flash 调用与容错策略（`vision_api.py`）

- **协议**：OpenAI 兼容 `POST {OCR_API_BASE_URL}/chat/completions`，`messages` 使用 `image_url`（`data:image/jpeg;base64,...`），`temperature: 0`。
- **Structured Outputs 自动降级**：配置 `OCR_STRUCTURED_MODE=auto | json_schema | json_object`（默认 `auto`）：
  1. `auto` 优先发送 `response_format: {"type": "json_schema", "json_schema": {"name": "raw_sheet_extraction", "strict": True, "schema": ...}}`。
  2. 若网关返回 HTTP 400/422 且错误信息涉及 `response_format` / `json_schema`，自动降级为 `response_format: {"type": "json_object"}` 并在 Prompt 尾部附带压缩版 JSON Schema 模板，同时缓存本次进程内的降级结果，避免后续每张图多打一次失败请求。
- **字段级温和容错**：反序列化前通过自定义预处理校验器对所有数值字段做安全转换（支持全角数字、去除空格）；单字段转换失败不抛异常，而是保留 `raw_text`、置 `value = None`、`parse_error = True`，确保整张单据照常进入工作台并标黄。
- **JSON 语法自愈重试**：若返回内容无法 `json.loads`，最多重试 `OCR_MAX_RETRIES` 次（默认 `1`）。
- **异步任务与单图重跑**：图片上传接口在完成 L1 预处理后立即返回 `ocr_status="pending"`，由 FastAPI `BackgroundTasks` 异步执行 L2+L3（创建独立 DB Session 更新状态 `processing -> completed | failed`）；前端每 1.5s 轮询直至所有图片脱离 `pending/processing`。同步提供 `POST /api/finance/submissions/{id}/images/{image_id}/reprocess` 单图重跑接口。
- **MockOCRProvider 升级**：内置 3 套直接对应样张 `0018537`（分块 + 车毛大括号 + 称毛日格不一致 + 末列 `3日`）、`0018730`（涂改 `84->94` + 跨工序 `1048 vs 1047`）、`0017305`（格内红价 `2.50` + 全空合计 + 未知工号）的 `RawSheetExtraction` 模拟数据，离线即可完整端到端联调与自动化测试。

---

## 5. L3 确定性仲裁与校验引擎详细设计

目录：`backend/app/services/reconcile/`

L3 接收「单据头 + 行列表 + 日格列表 + 主数据快照 + 跨单查询上下文」，既用于 **OCR 刚完成时的初次仲裁入库**，也用于 **财务人工修改单据头/行/日格后的实时重算校验**（单一真相源）。

### 5.1 核心规则模块

1. **单号、日期序列与规格归一（`sheet_parser.py`）**
   - **单号**：按正则 `No\s*(\d{6,8})` 提取纯数字单号（先看 `sheet_no_raw`，为空再扫描 `red_ink_candidates`）；缺失触发红灯 `MISSING_SHEET_NO`。
   - **日期列序列校验**：检查非空 `day_number` 列表是否满足 `1..31` 且单调递增。若出现单点跳变（如图 1 末列 `22` 后接 `3`，且 `3 + 20 == 23` 符合连续步进），不改原值，仅在 `date_columns` 上标注 `suggested_day: 23` 与信息提示 `DATE_SEQ_ANOMALY`。
   - **规格联合提取与归一**：合并 `product_name_raw` + `price_field_text_raw` + 非单价 `extra_spec_annotations`（如 `8-15cm`）形成 `spec_combined_raw`。按 `spec_vocabularies` 中启用的 `alias_rule`（按 `priority` 降序匹配子串或规范化正则）映射到 `normalized_product`。未命中任何规则或命中多个冲突规则 → 黄灯 `SPEC_UNRESOLVED`。

2. **红字价格仲裁（`price_arbiter.py`）**
   - 过滤候选：
     - 匹配 `No\s*\d{6,8}` → 排除（单号）；
     - 含单位或汉字（`cm|mm|克|支|条|码|股|米|[\u4e00-\u9fff]`）→ 排除（归规格备注）；
     - `numeric_value is None` 或 `<= 0` 或 `> 500` → 排除并记 `SUSPICIOUS_PRICE`（黄灯）。
   - 主加工单价：从 `zone in ("header_or_title", "in_grid")` 中取唯一有效候选。多于 1 个不同值 → 黄灯 `MULTIPLE_MAIN_PRICES`（取置信度最高者为初值）；0 个 → 尝试用 `(normalized_product, "main")` 查工价库给参考价并打红/黄灯（无参考价且人工未填时红灯 `MISSING_UNIT_PRICE`）。
   - 底部工序单价：从 `zone == "bottom_process"` 候选分配：
     - 优先按 `linked_row_refs`（标准化去空格后匹配 `emp_label_raw`）精准分配给被大括号覆盖的行；
     - 未被 `linked_row_refs` 命中的底部行，若存在唯一同工序候选价格则兜底绑定并打黄灯 `PRICE_INFERRED_BY_PROCESS`。
   - 工价库复核：以 `(normalized_product, process_type)` 查 `piece_rates`（支持按 `workshop` 优先、通用兜底）：
     - 查到标准价且 `abs(unit_price - standard_price) > Decimal("0.0001")` → `PRICE_CONFLICT`（`info`，附 `suggested_value = standard_price`），行内显示灰色「与工价库不同」标签，不触发黄灯；
     - 查不到 → `RATE_NOT_IN_MASTER`（`info`），在复核区顶部汇总提示，不触发黄灯。

3. **工号后缀拆解与花名册匹配（`employee_matcher.py`）**
   - 对 `emp_label_raw` 去空格后匹配 `^(\d{2,4})([车称挑])?$`：
     - 后缀 `车` → `process_type = "chemao"`，默认品名/工序显示 `车毛`；
     - 后缀 `称` 或 `挑` → `process_type = "chengmao"`，默认品名/工序显示 `称毛`；
     - 无后缀且在 `upper_main` → `process_type = "main"`，品名/工序取 `normalized_product` 或原文规格；
     - 不匹配正则 → 红灯 `INVALID_EMP_LABEL`。
   - 用纯数字 `staff_code` 只读查 `employees` 表：
     - 命中（`is_active == True`）→ 自动填充 `staff_name`、`workshop`；
     - 未命中 → 置 `staff_name = ""`、`workshop = ""`，打黄灯 `UNKNOWN_EMP_ID`（**绝不阻断录入**，允许财务后续补花名册或手动填名）。

4. **三道算术校验、权威数量与跨单去重（`arithmetic_checks.py` & `engine.py`）**
   - **日格清洗**：所有 `is_red_ink == True` 的日格从产量求和剔除（图 3 的 `2.50` 不会进入产量）；空白/`—` 记为 0。
   - **权威数量**：
     - 有 `row_total.value` → `quantity = row_total.value`，`quantity_source = "row_total"`；
     - 无 `row_total.value` 但有效日格求和 `> 0` → `quantity = sum(valid_daily)`，`quantity_source = "daily_sum_fallback"`；有效日格 ≥ 2 时打黄灯 `MISSING_ROW_TOTAL`，仅 1 个有效日格（单日）时日格即合计，不打旗标；
     - 两者均缺 → 红灯 `MISSING_QUANTITY`。
   - **金额计算**：严格使用 Python `Decimal` 计算 `amount = (Decimal(str(quantity)) * Decimal(str(unit_price))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)`（任一缺失则 `amount = None`）。
   - **三道算术交叉校验**：
     1. **行内校验**：同时存在 `row_total` 与非空有效日格且 `abs(sum(valid_daily) - quantity) > 1e-6` → 行级黄灯 `ROW_SUM_MISMATCH`（详情附日格和与差值）。
     2. **表内校验**：存在 `upper_grand_total` 时，对比 `sum(upper_main.quantity)` 与 `upper_grand_total`；不等 → 单据级黄灯 `GRAND_TOTAL_MISMATCH`。若 `upper_grand_total` 缺失 → 信息提示 `GRAND_TOTAL_MISSING`（不标红）。
     3. **跨工序校验**：分别计算 `main_sum`、`chemao_sum`（有车毛行时）、`chengmao_sum`（有称毛行时）；任意两项存在且不等 → 单据级黄灯 `CROSS_PROCESS_DIFF`（详情带三项合计对比）。
   - **跨库去重**：
     - 在当前批次内其他单据，或全库其他处于 `draft / pending_review / approved` 状态的提交批次中存在相同 `sheet_no` → 单据级黄灯 `DUPLICATE_SHEET_NO`（附已有提交单号）；
     - 在同单据内或跨批次已存在相同 `(sheet_no, staff_code, process_type, unit_price)` → 行级黄灯 `DUPLICATE_ENTRY`。

### 5.2 完整异常旗标与红绿灯分流规范

| 严重级别 | 作用范围 | Flag Code | 触发条件 | 人工解决方式 |
| :--- | :--- | :--- | :--- | :--- |
| 🔴 `error` | batch | `NO_IMAGES` / `NO_RECORDS` / `OCR_IN_PROGRESS` | 无原图 / 无记录 / 仍有图片识别中 | 上传或等待完成 |
| 🔴 `error` | sheet | `OCR_FAILED` | VLM 识别彻底失败 | 点击「重新识别」或手工补录 |
| 🔴 `error` | sheet | `MISSING_SHEET_NO` | 未提取到合法 6–8 位单号 | 在单据头手填单号 |
| 🔴 `error` | record | `INVALID_EMP_LABEL` | 工号为空或格式非法 | 修正工号 |
| 🔴 `error` | record | `MISSING_QUANTITY` / `INVALID_QUANTITY` | 数量缺失或 `< 0` | 填入合法非负数量 |
| 🔴 `error` | record | `MISSING_UNIT_PRICE` / `INVALID_UNIT_PRICE` | 单价缺失或 `<= 0` | 填入合法单价 |
| 🟡 `warning` | sheet | `SPEC_UNRESOLVED` | 规格无法归一或有冲突 | 选择/填写规范品名或确认原样 |
| 🟡 `warning` | sheet | `MULTIPLE_MAIN_PRICES` / `SUSPICIOUS_PRICE` | 提取到多个不同主单价，或红字价格超出合理区间 (`<=0` 或 `>500`) | 核对原图并确认正确单价 |
| 🟡 `warning` | sheet | `GRAND_TOTAL_MISMATCH` | 上表逐行合计之和 ≠ 底部总计 | 核对改数或点击「确认差异」 |
| 🟡 `warning` | sheet | `CROSS_PROCESS_DIFF` | 主加工 / 车毛 / 称毛合计不等 | 核对改数或点击「确认差异属实」 |
| 🟡 `warning` | sheet | `DUPLICATE_SHEET_NO` | 单号已存在于其他提交批次 | 核实删重或确认补录 |
| 🟡 `warning` | sheet | `LOW_RESOLUTION` | 图片短边 `< 800px` | 肉眼确认清晰或重拍 |
| 🟡 `warning` | record | `ALTERED_HANDWRITING` | 行合计或日格存在涂改 (`is_altered`) | 对照原图改数或点击「确认」 |
| 🟡 `warning` | record | `LOW_CONFIDENCE` | 置信度 `< OCR_LOW_CONFIDENCE_THRESHOLD (0.85)` | 对照原图确认 |
| 🟡 `warning` | record | `PARSE_ERROR` | 字段文本无法自动转数值 | 手工修正数值 |
| 🟡 `warning` | record | `UNKNOWN_EMP_ID` | 工号不在花名册中 | 填姓名/补花名册或确认暂录 |
| 🟡 `warning` | record | `PRICE_INFERRED_BY_PROCESS` | 底部单价为推断匹配 | 核对红字单价并确认 |
| 🟡 `warning` | record | `MISSING_ROW_TOTAL` | 多日行合计列缺失，已用日格求和兜底（单日行不提示） | 核对日格并确认数量 |
| 🟡 `warning` | record | `ROW_SUM_MISMATCH` | 行内日格求和 ≠ 行合计 | 展开日格核对，改数或确认以合计为准 |
| 🟡 `warning` | record | `DUPLICATE_ENTRY` | 同单号+工号+工序+单价重复 | 删除重复行或确认 |
| ℹ️ `info` | sheet | `DATE_SEQ_ANOMALY` / `GRAND_TOTAL_MISSING` | 日期序列跳变（附建议值）/ 无底部总计（单日照片不提示） | 仅展示参考，不触发黄灯 |
| ℹ️ `info` | record | `PRICE_CONFLICT` | 单价与工价库不同（附 `suggested_value`） | 行内灰色标签，可一键改用工价库单价 |
| ℹ️ `info` | record | `RATE_NOT_IN_MASTER` | 工价库未收录该品名/工序 | 在复核区顶部汇总提示，不计入待确认 |

**单据红绿灯判定 (`triage_status`)**：
- `red`：存在任意 `error` 级旗标（阻断提交）。
- `yellow`：无 `error`，但存在任意未解决的 `warning` 级旗标（高亮进入人工复核）。
- `green`：无 `error` 且无未解决的 `warning`（识别初次完成即全绿时，自动置该单下所有记录 `is_verified = True`，财务可一键提交）。
- **提交门禁**：存在任意 `error` 时硬阻断（返回 HTTP 400 + `validation`）；仅剩未点击确认的 `warning` 时不硬阻断，在提交确认弹窗中醒目汇总数量并要求财务二次确认。

---

## 6. 数据库模型设计（SQLite / SQLAlchemy）

### 6.1 业务三层表（升级 `backend/app/models/models.py`）

1. **`users`**：保持不变（`finance` / `admin`）。
2. **`submissions`**（批次表）：保持原有审批状态机（`draft` → `pending_review` → `approved` / `rejected`），`work_date` 语义调整为「批次/记账日期」（默认当天）。
3. **`submission_images`**（第一层：单据级）：
   - 文件与预处理：`orig_file_path`、`proc_file_path`、`original_filename`、`sort_order`、`preprocess_meta_json`
   - OCR 追踪：`ocr_provider`、`prompt_version`、`ocr_status` (`pending | processing | completed | failed`)、`ocr_raw_json`
   - 单据头数据：`sheet_no` (INDEX)、`form_title`、`product_name_raw`、`price_field_text_raw`、`extra_spec_json`、`normalized_product`、`main_unit_price` (`Numeric(10, 4)` nullable)、`date_columns_json`、`upper_grand_total_raw`、`upper_grand_total` (`Float` nullable)
   - 分流与校验：`triage_status` (`green | yellow | red`, default `yellow`)、`sheet_flags_json`、`resolved_sheet_flags_json`
4. **`work_records`**（第二层：计件结算行级）：
   - 归属：`submission_id` (FK CASCADE)、`image_id` (FK CASCADE nullable)、`row_index`、`section` (`upper_main | bottom_process`)、`block_index`
   - 员工：`emp_label_raw`、`staff_code` (INDEX)、`staff_name`、`workshop`
   - 计件与金额：`process_type` (`main | chemao | chengmao`)、`product_spec`、`quantity` (`Float` nullable)、`quantity_source` (`row_total | daily_sum_fallback | manual`)、`unit` (default `"条"`)、`unit_price` (`Numeric(10, 4)` nullable)、`amount` (`Numeric(12, 2)` nullable)
   - 复核与留痕：`confidence`、`is_altered`、`flags_json`、`resolved_flags_json`、`is_verified`、`is_manually_edited`、`ocr_snapshot_json`、`note`
5. **`work_record_daily_cells`**（第三层：日明细格级）：
   - `id`、`record_id` (FK `work_records.id` CASCADE, INDEX)、`col_index` (1..10)、`day_number` (nullable)、`date_header_raw`、`raw_text`、`value` (`Float` nullable)、`is_altered`、`is_red_ink`、`confidence`

### 6.2 主数据表（新增 3 张表）

1. **`employees`**（员工花名册）：
   - `id`、`emp_code` (`VARCHAR(32)` UNIQUE INDEX)、`name` (`VARCHAR(64)`)、`workshop` (`VARCHAR(64)`)、`is_active` (`BOOLEAN`)、`created_at`、`updated_at`
2. **`piece_rates`**（工价库）：
   - `id`、`product_key` (`VARCHAR(128)` INDEX)、`process_type` (`VARCHAR(24)`: `main | chemao | chengmao`)、`unit_price` (`Numeric(10, 4)`)、`workshop` (`VARCHAR(64)` NOT NULL default `""`，空串代表通用不限车间)、`is_active` (`BOOLEAN`)、`remark`、`created_at`、`updated_at`
   - 数据库级唯一约束：`UNIQUE(product_key, process_type, workshop)`
3. **`spec_vocabularies`**（规格词表与别名映射）：
   - `id`、`vocab_type` (`hint_term | alias_rule`)、`category` (`product | craft | unit | process`)、`raw_pattern` (`VARCHAR(128)`)、`canonical_value` (`VARCHAR(128)` nullable — `alias_rule` 必填)、`priority` (`INTEGER` default `100`)、`is_active` (`BOOLEAN`)、`created_at`、`updated_at`

### 6.3 初始 Seed 数据（`backend/app/core/seed.py`）
除现有默认账号（`admin` / `finance1` / `finance2`）外，幂等初始化一批来自样张的示例主数据：
- 示例花名册：覆盖图 1/图 2 的 3 位工号（`400, 401, 503, 504, 505, 506, 514, 516, 524, 526, 542, 545`，车间 `毛条车间`，刻意**不包含**图 3 的 `71..155` 以验证 `UNKNOWN_EMP_ID` 标黄行为）；
- 示例工价库：`撕片`（主加工 `2.30` / 车毛 `0.57` / 称毛 `0.07`）、`半绒18克加车好1条鸵鸟毛`（主加工 `2.12` / 车毛 `0.60` / 称毛 `0.07`）、`55-60支 8-15cm 鸵鸟毛贴边胶带`（主加工 `2.50`）；
- 示例规格词表：高频 `hint_term`（`全绒`、`半绒`、`平板`、`撕片`、`加车好N条鸵鸟毛`、`加贴好N条鸵鸟毛`、`加一层鸵鸟毛`、`加葱`、`针脚加密`、`撕头尾毛`、`净毛`、`车3道`）及示例 `alias_rule`（如将 `52克/2码 净毛34克 车3道` 映射到 `撕片`）。

---

## 7. REST API 契约升级

保持 `/api/auth`、`/api/finance`、`/api/admin`、`/api/files` 路由结构不变，增量扩展如下：

### 7.1 文件接口 (`/api/files`)
- `GET /api/files/images/{image_id}?variant=proc|orig`：默认返回转正后的 `proc` 工作图；传入 `variant=orig` 返回原始归档图（鉴权与路径安全校验同现有实现）。

### 7.2 财务端接口 (`/api/finance`)
- `POST /api/finance/submissions/{id}/images`：保存原图 + 同步执行 L1 预处理 → 创建 `ocr_status="pending"` 记录 → 注册后台任务异步执行 L2+L3 → 立即返回 `SubmissionDetail`。
- `POST /api/finance/submissions/{id}/images/{image_id}/reprocess`：仅允许 `draft` / `rejected` 状态；重置该图 `ocr_status="pending"` 并后台重跑 L2+L3（使用最新词表与主数据）。
- `PUT /api/finance/submissions/{id}`：请求体包含 `work_date`、`remark`、`images: list[SubmissionImageUpdate]`（保存每张图的 `sheet_no`、`normalized_product`、`main_unit_price`、`resolved_sheet_flags`）以及 `records: list[WorkRecordUpsert]`（保存 `staff_code`、`staff_name`、`process_type`、`product_spec`、`quantity`、`unit`、`unit_price`、`note`、`is_verified`、`resolved_flags`、`daily_cells`）。后端保存后自动执行 L3 确定性校验（含花名册带出、Decimal 金额重算、编辑留痕 `is_manually_edited` 更新）并返回最新 `SubmissionDetail`。
- `POST /api/finance/submissions/{id}/submit`：运行 L3 校验，存在 `error` 则返回 400 + `{detail, validation}`；否则转入 `pending_review`。

### 7.3 管理员端接口 (`/api/admin`)
- 复验与账号接口保持不变（`GET /stats`、`GET /submissions`、`GET /submissions/{id}`、`POST /submissions/{id}/review`、`/users`）。
- **导出升级**：
  - `GET /api/admin/submissions/{id}/export?format=xlsx|csv`（默认 `xlsx`）
  - `GET /api/admin/export?format=xlsx|csv`（按当前筛选条件批量导出，默认 `xlsx`）
  - `.xlsx`（由 `openpyxl` 生成，防公式注入转义）包含 **3 个工作表**：
    1. `工资明细`：`提交单号 | 单号 | 工号 | 姓名 | 车间 | 品名/工序 | 规格 | 数量 | 单位 | 单价 | 金额 | 备注 | 异常与修正留痕 | 上传人 | 审核人`
    2. `按员工汇总`：`工号 | 姓名 | 车间 | 单据数 | 总数量 | 总金额`
    3. `按品名与单价汇总`：`品名/工序 | 单价 | 总数量 | 总金额`（严格按 `品名/工序 + 单价` 分组，不同单价绝不合并）
- **主数据管理（`/api/admin/master-data`）**：
  - 员工花名册：`GET / POST / PATCH /{id} / DELETE /{id}` + `POST /employees/import`（支持 `.csv` / `.xlsx` 按 `emp_code` 幂等 upsert）
  - 工价库：`GET / POST / PATCH /{id} / DELETE /{id}` + `POST /piece-rates/import`
  - 规格词表：`GET / POST / PATCH /{id} / DELETE /{id}` + `POST /vocabularies/import`

---

## 8. L4 前端 HITL 复核工作台与管理界面设计

沿用现有 Tailwind v4 视觉规范与 `SplitPane` 左右布局，关键改造：

1. **移除前端独立校验副本**：`frontend/src/api/validation.ts` 不再手写业务规则，仅保留轻量 UI 辅助（如实时预览 `quantity × unit_price`、`ocr_snapshot` 字段对比高亮）；所有红/黄/绿灯与旗标列表完全消费后端 `SubmissionDetail.validation` 与单据/行级 `flags`。
2. **左侧原图与缩略图条（`ImageViewer.tsx`）**：
   - 加载 `/api/files/images/{id}?variant=proc` 转正图；保留缩放、拖拽、旋转、Fit/1:1；
   - 缩略图展示 `sheet_no`（未识别时显示文件名）+ 红/黄/绿灯状态圆点（识别中显示加载动画）；
   - 工具栏增加「重新识别」按钮与「下载原图」链接。
3. **右侧单据头卡片（新增 `SheetHeaderCard.tsx`）**：
   - 紧凑表单展示当前图：`单号`、`规格原文`（只读小字）→ `规范品名/规格`、`主单价`（改动主单价提供「同步应用到本单所有主加工行」快捷按钮）；
   - **三道汇总对比条**：直观展示 `上表之和 vs 底部总计`、`主加工合计 vs 车毛合计 vs 称毛合计`，有差异时琥珀黄高亮并附「确认差异属实」按钮；
   - 展示单据级旗标（如 `DUPLICATE_SHEET_NO`、`SPEC_UNRESOLVED`）并提供一键解决/确认操作。
4. **右侧计件明细表（升级 `RecordTable.tsx` 与 `ValidationBar.tsx`）**：
   - 按工序区块分组渲染：**主加工（上表）**、**车毛（底部）**、**称毛（底部）**，每组带小计行；
   - 列设计：`展开日格 ▸`、`#`、`工号`、`姓名/车间`、`品名/工序`、`数量`、`单价`、`金额`、`异常/操作`、`✓`；
   - **黄灯最小化复核体验**：
     - 顶部工具栏提供 **「仅看异常 (N)」** 开关 + **「上一处 / 下一处异常」** 跳转按钮（自动跨图切换并聚焦单元格）；
     - 每个黄灯行展开简洁 Action Chip：如价格冲突展示 `工价库 2.25 [改用 2.25] [保留图面]`；涂改/未知工号/日格差异展示原因和 `[确认无误]` 一键消黄按钮；
     - 点击行首 `▸` 展开 **日明细抽屉**，横向展示该行 10 个日期列（含日期表头、修正建议如 `3日→23日`、涂改标黄、红字格灰显并标注「红字单价，不计产量」、日格求和 vs 行合计对比）；
   - 管理员复验页（`AdminReviewPage.tsx`）复用只读版 `SheetHeaderCard` + 分组 `RecordTable`，保留 `人工修正 / 异常提醒 / 全部` 过滤与通过/退回/导出 `.xlsx`。
5. **管理员主数据页（新增 `AdminMasterDataPage.tsx`，路由 `/admin/master-data`）**：
   - 顶部导航为管理员新增「主数据」入口，页内 3 个 Tab：**员工花名册**、**工价库**、**规格词表与别名**；
   - 每个 Tab 支持搜索、新增/编辑/启停、以及 `.csv` / `.xlsx` 模板下载与批量导入。

---

## 9. 离线 Golden Set 评测闭环（`backend/eval/`）

为保证后续迭代 `skills/*.md` Prompt 或切换模型版本时不发生回归，同步落地轻量离线评测脚本：
- `backend/eval/golden/`：存放与 3 张真实样张（`0018537` / `0018730` / `0017305`）对应的标准标注 JSON（仅存标注 JSON 与评测脚本，真实含隐私单据图片放本地 `backend/eval/images/` 并加入 `.gitignore`）。
- `backend/eval/run_eval.py`：支持 `--provider mock|vision_api`，对本地样张执行完整 `L1 → L2 → L3`，自动统计并输出：
  - 单号提取准确率
  - 主加工 & 底部工序行工号召回率 / 精确率
  - 权威数量完全一致率、单价完全一致率
  - 预期黄灯旗标命中率（如 `ALTERED_HANDWRITING`、`CROSS_PROCESS_DIFF`、`MISSING_ROW_TOTAL`、`UNKNOWN_EMP_ID`）

---

## 10. 依赖、配置与测试验证策略

### 新增依赖与环境变量
- `backend/pyproject.toml` 新增：`pillow>=11.0.0`、`openpyxl>=3.1.5`。
- `.env.example` & `backend/app/core/config.py` 新增：
  - `OCR_IMAGE_MAX_EDGE=2560`
  - `OCR_STRUCTURED_MODE=auto`（`auto | json_schema | json_object`）
  - `OCR_MAX_RETRIES=1`
  - `OCR_DEFAULT_UNIT=条`

### 测试矩阵
1. **L1 单测**：EXIF 旋转图转正、超大图缩放、4:4:4 `subsampling=0` 校验、低分辨率告警、二次顺时针旋转自愈。
2. **L2 单测（Mock HTTP）**：模块化 Skill 拼装与 `prompt_version` 生成、动态词表注入、`json_schema` 400 自动降级 `json_object`、字段数值解析失败温和标黄不崩整图、方向非 0 触发重试。
3. **L3 单测（纯函数，覆盖 3 张样张全场景）**：
   - 场景 1（`0018537`）：上表分块、`2^30 -> 2.30`、红括号 `0.57` 跨三行、`0.07` 称毛、504 称行日格与合计不等标黄、末列 `3日` 序列提示 `23日`；
   - 场景 2（`0018730`）：涂改 `84->94` 标黄、车毛 `1048` vs 称毛 `1047` 触发 `CROSS_PROCESS_DIFF`；
   - 场景 3（`0017305`）：格内红字 `2.50` 从日产量剔除并仲裁为主单价、合计全空自动日格求和 `667`（单日行不打 `MISSING_ROW_TOTAL`）、未知工号 `71..155` 触发 `UNKNOWN_EMP_ID` 但允许录入、`8-15cm` 归入规格不当单价；
   - 通用场景：跨批次 `DUPLICATE_SHEET_NO` / `DUPLICATE_ENTRY`、价格冲突 `PRICE_CONFLICT`、全绿灯自动置 `is_verified=True`、Decimal 金额精度。
4. **导出与 API 集成测试**：上传 → 后台 OCR → 重跑 → 编辑与消黄 → 提交通道门禁 → 管理员复验 → 3 页签 `.xlsx` 内容与汇总公式数值校验 → 主数据 CRUD 与 CSV/XLSX 导入。
5. **前端验证**：`npm run build`（含 TypeScript 严格类型检查）+ 关键工作台流程端到端冒烟验证。
