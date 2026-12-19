# 表单区域与排版定位规则

- **印刷抬头与单号**：记录表格顶部印刷标题至 `form_title`；右上角或边角预印 `No` 单号原样写入 `sheet_no_raw`（如 `"No 0018537"`）。
- **品名与「单价」栏语义**：
  - 印刷「品名」栏可能为空，有字时原样写入 `header.product_name_raw`。
  - **印刷「单价」栏手写的是品名、规格或工艺描述（如 `52克/2码 净毛34克 车3道`），绝不是数值单价**，必须原样写入 `header.price_field_text_raw`。
  - 其他位置补充的规格说明（如 `8-15cm`）写入 `header.extra_spec_annotations`。
- **姓名列**：姓名列常常留空，留空时 `name_raw` 填 `null`，严禁根据工号脑补姓名。
- **动态日期列**：表格最多 10 个「日」列，按左到右编排 `col_index: 1..10`；表头空「日」记 `day_number: null`。表头第二行辅助小字写入 `sub_annotation`，不得当作产量数字。
- **上表分块与底部总计**：上表主加工区如被空行分隔为多个区块，按顺序递增 `block_index`（从 `1` 开始）。上表底部的「总计 / 合计」汇总行写入 `header.upper_grand_total`，**不得当作员工行**输出到 `rows`。
- **底部附加加工行**：主表下方如手写 `工号+车/称/挑`（如 `516车`、`504称`），归入 `rows` 并设置 `section: "bottom_process"`，原文写入 `emp_label_raw`。
