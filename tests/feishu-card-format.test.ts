import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAbandonCard,
  buildAnswerCard,
  buildProgressCard,
  CARD_MAX_BYTES,
  extractCardMarkdown,
  looksLikeFeishuMarkdown,
  resolveCardTitle,
  sanitizeFeishuPlainText,
} from "../server/channels/feishu/card-format.ts";
import type { ProgressStep } from "../server/timeline-progress.ts";

function collectTags(node: unknown, tags: string[] = []): string[] {
  if (!node || typeof node !== "object") return tags;
  if (Array.isArray(node)) {
    for (const item of node) collectTags(item, tags);
    return tags;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.tag === "string") tags.push(record.tag);
  if (Array.isArray(record.elements)) collectTags(record.elements, tags);
  if (Array.isArray(record.columns)) collectTags(record.columns, tags);
  return tags;
}

test("resolveCardTitle：剥离渠道前缀与表情并兜底", () => {
  assert.equal(resolveCardTitle("飞书 · 研发助手"), "研发助手");
  assert.equal(resolveCardTitle("Feishu - Engineering"), "Engineering");
  assert.equal(resolveCardTitle("飞书"), "进展管家");
  assert.equal(resolveCardTitle(undefined), "进展管家");
});

test("buildProgressCard：符合 Card 2.0 规范（schema/header/style/焦点与步骤状态）", () => {
  const card = buildProgressCard(
    {
      elapsedSeconds: 12,
      activeLabel: "执行命令",
      steps: [
        { id: "s1", label: "读取文件", detail: "bridge.ts", status: "done" },
        { id: "s2", label: "执行命令", detail: "npm test", status: "running" },
        { id: "s3", label: "检查状态", status: "failed" },
      ],
      draftPreview: "::task{key=\"TASK-9\"}\n初步发现已定位。",
    },
    { connectionName: "飞书 · 值班助手" },
  );

  assert.equal(card.schema, "2.0");
  const config = card.config as Record<string, unknown>;
  assert.equal(config.update_multi, true);
  assert.equal(config.width_mode, "fill");
  const style = config.style as { color: Record<string, { light_mode: string; dark_mode: string }> };
  assert.ok(style.color["cus-section-bg"]?.light_mode);
  assert.ok(style.color["cus-active-bg"]?.dark_mode);
  assert.ok(style.color["cus-warn-bg"]?.light_mode);

  const header = card.header as {
    title: { content: string };
    subtitle: { content: string };
    template: string;
    icon: { tag: string; token: string };
    text_tag_list: Array<{ color: string; text: { content: string } }>;
  };
  assert.equal(header.title.content, "值班助手");
  assert.equal(header.template, "wathet");
  assert.deepEqual(header.icon, { tag: "standard_icon", token: "ai-common_colorful" });
  assert.ok(header.text_tag_list.length <= 3);
  assert.ok(header.text_tag_list.every((tag) => ["blue", "turquoise", "orange", "neutral"].includes(tag.color)));

  const body = card.body as { elements: unknown[] };
  assert.ok(body.elements.length <= 5);
  assert.ok(!collectTags(body).includes("interactive_container"));

  const md = extractCardMarkdown(card);
  assert.match(md, /12s · 执行命令/);
  assert.match(md, /<font color='green'>✓<\/font> 读取文件/);
  assert.match(md, /<font color='blue'>●<\/font> 执行命令/);
  assert.match(md, /<font color='red'>✕<\/font> 检查状态/);
  assert.match(md, /初步发现已定位/);
  assert.ok(!md.includes("::task"));
});

test("buildAnswerCard：清洗 ::task、本地链接、SHA、**`xxx`** 且保护 fenced 代码块", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const raw = [
    '::task{key="TASK-101"}',
    '::task{key="TASK-102"}',
    '::task{key="TASK-103"}',
    "",
    "## 结论",
    `详见 [bridge.ts](file:///workspace/repo/server/bridge.ts#L10-L20)、[notes.md](file:///workspace/repo/notes.md)、[会话](conversation://conv-123) 与裸链接 file:///workspace/repo/foo.ts。`,
    `线上链接保留 [文档](https://example.com/commit/${sha})，正文提交 ${sha}，强调 **\`CARD_MAX_BYTES\`**。`,
    "",
    "```ts",
    `// 代码块内保持原样: file:///workspace/repo/raw.ts ${sha} ::task{key="RAW-1"}`,
    "```",
    "",
    "## 分段二",
    "内容二",
    "## 分段三",
    "内容三",
    "## 分段四",
    "内容四",
    "## 分段五",
    "内容五",
  ].join("\n");

  const steps: ProgressStep[] = [
    { id: "1", label: "读取文件", detail: "bridge.ts", status: "done" },
  ];
  const card = buildAnswerCard(raw, {
    connectionName: "飞书 · 交付助手",
    progress: { elapsedSeconds: 9, activeLabel: "整理", steps },
  });

  const header = card.header as {
    template: string;
    text_tag_list: Array<{ color: string; text: { content: string } }>;
  };
  assert.equal(header.template, "blue");
  assert.equal(header.text_tag_list.length, 3);
  assert.deepEqual(
    header.text_tag_list.map((t) => t.text.content),
    ["已完成", "TASK-101", "TASK-102"],
  );

  const body = card.body as { elements: Array<Record<string, unknown>> };
  // 4 个分区 column_set + 1 个 collapsible_panel = 5 个顶层视觉块
  assert.equal(body.elements.length, 5);
  assert.equal(body.elements[4]?.tag, "collapsible_panel");
  assert.equal(body.elements[4]?.expanded, false);
  assert.ok(!collectTags(body).includes("interactive_container"));

  const md = extractCardMarkdown(card);
  assert.ok(!md.includes("::task{key=\"TASK-101\"}"));
  assert.match(md, /<text_tag color='neutral'>TASK-103<\/text_tag>/);
  assert.match(md, /`bridge\.ts`（L10-L20）/);
  assert.match(md, /`notes\.md`/);
  assert.match(md, /`会话`/);
  assert.match(md, /`foo\.ts`/);
  assert.match(md, new RegExp(`https://example\\.com/commit/${sha}`));
  assert.match(md, /正文提交 01234567，/);
  assert.match(md, /\*\*CARD_MAX_BYTES\*\*/);
  assert.match(md, new RegExp(`file:///workspace/repo/raw\\.ts ${sha} ::task\\{key="RAW-1"\\}`));
  assert.match(md, /分段四[\s\S]*分段五/);
});

test("buildAnswerCard：超 CARD_MAX_BYTES 时优先丢弃折叠轨迹面板以保正文", () => {
  const steps: ProgressStep[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `s-${idx}`,
    label: `步骤 ${idx + 1}`,
    detail: "detail-info",
    status: "done" as const,
  }));
  const body = "a".repeat(15_600);
  const card = buildAnswerCard(body, {
    progress: { elapsedSeconds: 5, activeLabel: "done", steps },
    maxBytes: CARD_MAX_BYTES,
  });
  const tags = collectTags(card.body);
  assert.ok(!tags.includes("collapsible_panel"), "接近字节预算时应自动去掉 collapsible_panel");
  assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES);
});

test("buildAbandonCard：使用 orange 模板与 cus-warn-bg 块并可选折叠步骤", () => {
  const card = buildAbandonCard("执行超时", {
    progress: {
      elapsedSeconds: 30,
      activeLabel: "执行命令",
      steps: [{ id: "1", label: "读取文件", status: "done" }],
    },
  });
  const header = card.header as { template: string; text_tag_list: Array<{ color: string }> };
  assert.equal(header.template, "orange");
  assert.equal(header.text_tag_list[0]?.color, "orange");
  const body = card.body as { elements: Array<Record<string, unknown>> };
  const firstCol = (body.elements[0] as { columns: Array<{ background_style: string }> }).columns[0]!;
  assert.equal(firstCol.background_style, "cus-warn-bg");
  assert.equal(body.elements[1]?.tag, "collapsible_panel");
});

test("sanitizeFeishuPlainText：纯文本原样保留，含内部标记或 file:// 时清洗", () => {
  assert.equal(sanitizeFeishuPlainText("普通文本 **加粗** https://example.com"), "普通文本 **加粗** https://example.com");
  const cleaned = sanitizeFeishuPlainText('::task{key="T-1"}\n查看 [a.ts](file:///workspace/a.ts#L3)');
  assert.equal(cleaned, "查看 `a.ts`（L3）");
});

test("buildAnswerCard：加粗内嵌反引号不断裂、清除分区边缘 ---、2 空格嵌套列表转 4 空格", () => {
  const raw = [
    "前言说明。",
    "",
    "---",
    "",
    "### 1. **五步灰度期（`v4 → v8`）**",
    "- 第一级项目：",
    "  - 第二级配置（**`23:55` 窗口前预检**）",
    "    - 第三级细节",
    "",
    "---",
    "",
    "### 2. 收尾",
    "---",
    "一切就绪。",
    "---",
  ].join("\n");

  const card = buildAnswerCard(raw, { connectionName: "飞书 · 老板需求" });
  const md = extractCardMarkdown(card);
  assert.match(md, /\*\*23:55 窗口前预检\*\*/);
  assert.ok(!md.includes("**`"));
  assert.match(md, /\n {4}- 第二级配置/);
  assert.match(md, /\n {8}- 第三级细节/);
  const body = card.body as { elements: Array<{ columns: Array<{ elements: Array<{ content: string }> }> }> };
  for (const col of body.elements) {
    for (const el of col.columns[0]!.elements) {
      assert.ok(!/^\s*---\s*$/m.test(el.content), `不应残留孤立分隔线：${el.content}`);
    }
  }
  assert.ok(!md.includes("五步灰度期（`v4"), `标题内反引号也应清理：${md}`);
});

test("looksLikeFeishuMarkdown：准确区分 Markdown 与普通纯文本长串", () => {
  assert.equal(looksLikeFeishuMarkdown("### 标题\n正文"), true);
  assert.equal(looksLikeFeishuMarkdown("**加粗** 正文"), true);
  assert.equal(looksLikeFeishuMarkdown("- 项一\n- 项二"), true);
  assert.equal(looksLikeFeishuMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |"), true);
  assert.equal(looksLikeFeishuMarkdown("```ts\nconst a = 1;\n```"), true);
  assert.equal(looksLikeFeishuMarkdown("[文档](https://example.com)"), true);

  assert.equal(looksLikeFeishuMarkdown("最终答案"), false);
  assert.equal(looksLikeFeishuMarkdown("a".repeat(9000)), false);
  assert.equal(looksLikeFeishuMarkdown("字".repeat(6000)), false);
});

test("Card 2.0 column 节点不包含 im/v1/messages 拒绝的 corner_radius 属性", () => {
  const hasColumnCornerRadius = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(hasColumnCornerRadius);
    const rec = node as Record<string, unknown>;
    if (rec.tag === "column" && "corner_radius" in rec) return true;
    return Object.values(rec).some(hasColumnCornerRadius);
  };

  assert.equal(hasColumnCornerRadius(buildAnswerCard("## 分区\n内容", { connectionName: "飞书 · 测试" })), false);
  assert.equal(
    hasColumnCornerRadius(
      buildProgressCard({ elapsedSeconds: 3, activeLabel: "执行中", steps: [{ id: "1", label: "读取", status: "done" }] }),
    ),
    false,
  );
  assert.equal(hasColumnCornerRadius(buildAbandonCard("中止")), false);
});

test("buildAnswerCard：全宽卡片与 Tier A 原生自适应 table 渲染（含 <br>、转义竖线与列宽占比）", () => {
  const longDesc =
    "该项用于验证长描述列在宽卡片中的自适应列宽分配能力，包含多阶段状态核对、超时保护参数确认、边界用例回放以及输出格式一致性检验，确保宽字段不会挤压为极窄竖条导致阅读困难。";
  const raw = [
    '::task{key="TASK-201"}',
    '::task{key="TASK-202"}',
    '::task{key="TASK-203"}',
    "",
    "## 明细对比",
    "以下为本轮巡检汇总：",
    "",
    "| 序号 | **状态 \\| 备注**<br>`说明` | 详细说明 | 耗时 (ms) |",
    "| :--- | :---: | :--- | ---: |",
    `| 1 | 正常 \\| 已确认 | ${longDesc}<br>补充：参见 [文档](https://example.com/guide) | 12 |`,
    "| 2 | 待复核 | 第一行说明<br/>第二行说明 | 8 |",
    "",
    "表后补充结论。",
    "",
    "## 纯表分区",
    "| 编号 | 指标 |",
    "| --- | ---: |",
    "| A | 99 |",
  ].join("\n");

  const card = buildAnswerCard(raw, { connectionName: "飞书 · 巡检助手" });
  const config = card.config as Record<string, unknown>;
  assert.equal(config.width_mode, "fill");

  const body = card.body as { elements: Array<Record<string, unknown>> };
  // 验证没有任何 column_set 内部嵌套 table
  for (const el of body.elements) {
    if (el.tag === "column_set") {
      assert.ok(!collectTags(el).includes("table"), "table 不得嵌套在 column_set 内");
    }
  }

  const rootTables = body.elements.filter((el) => el.tag === "table");
  assert.equal(rootTables.length, 2);

  // 第一张表：导语 column_set 在前（含 extraKeys），table 在中，表后总结 column_set 在后
  assert.equal(body.elements[0]?.tag, "column_set");
  assert.equal(body.elements[1]?.tag, "table");
  assert.equal(body.elements[2]?.tag, "column_set");
  assert.equal(body.elements[3]?.tag, "column_set");
  assert.equal(body.elements[4]?.tag, "table");

  const firstIntroMd = extractCardMarkdown({ body: { elements: [body.elements[0]] } });
  assert.match(firstIntroMd, /^<text_tag color='neutral'>TASK-203<\/text_tag>/m);
  assert.match(firstIntroMd, /以下为本轮巡检汇总/);

  // 只有标题无表前正文的分区：只渲染标题，不产生“（无内容）”
  const headingOnlyMd = extractCardMarkdown({ body: { elements: [body.elements[3]] } });
  assert.match(headingOnlyMd, /纯表分区/);
  assert.ok(!headingOnlyMd.includes("（无内容）"));

  const table1 = rootTables[0] as {
    tag: string;
    page_size: number;
    row_height: string;
    row_max_height: string;
    freeze_first_column: boolean;
    header_style: Record<string, unknown>;
    columns: Array<{
      name: string;
      display_name: string;
      data_type: string;
      width: string;
      horizontal_align: string;
      vertical_align: string;
    }>;
    rows: Array<Record<string, string>>;
  };

  assert.equal(table1.page_size, 2);
  assert.equal(table1.row_height, "auto");
  assert.equal(table1.row_max_height, "999px");
  assert.equal(table1.freeze_first_column, false);
  assert.deepEqual(table1.header_style, {
    text_align: "left",
    text_size: "normal",
    background_style: "grey",
    bold: true,
    lines: 2,
  });

  assert.equal(table1.columns.length, 4);
  assert.equal(table1.columns[0]?.display_name, "序号");
  assert.equal(table1.columns[1]?.display_name, "状态 | 备注 说明");
  assert.equal(table1.columns[1]?.horizontal_align, "center");
  assert.equal(table1.columns[3]?.horizontal_align, "right");
  assert.ok(table1.columns.every((c) => c.data_type === "markdown" && c.vertical_align === "top"));

  const widths = table1.columns.map((c) => Number.parseInt(c.width, 10));
  assert.ok(table1.columns.every((c) => /^\d+%$/.test(c.width)));
  assert.equal(widths.reduce((sum, w) => sum + w, 0), 100);
  assert.ok(widths.every((w) => w >= 12));
  assert.ok(widths[2]! >= widths[0]! * 2, `长描述列宽(${widths[2]}%)应显著大于窄数字列(${widths[0]}%)`);

  assert.equal(table1.rows[0]?.col_1, "正常 | 已确认");
  assert.equal(table1.rows[0]?.col_2, `${longDesc}\n补充：参见 [文档](https://example.com/guide)`);
  assert.equal(table1.rows[1]?.col_2, "第一行说明\n第二行说明");

  const fullMd = extractCardMarkdown(card);
  assert.match(fullMd, /状态 \| 备注 说明/);
  assert.match(fullMd, /第一行说明\n第二行说明/);
  assert.match(fullMd, /表后补充结论/);
});

test("buildAnswerCard：代码块中的 Markdown 管道表格保持原样不转换", () => {
  const raw = [
    "## 示例",
    "```md",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| 值一 | 值二 |",
    "```",
  ].join("\n");

  const card = buildAnswerCard(raw, { connectionName: "飞书 · 示例" });
  const tags = collectTags(card.body);
  assert.ok(!tags.includes("table"), "fenced code block 内的表格不应转为原生 table");
  const md = extractCardMarkdown(card);
  assert.match(md, /```md[\s\S]*\| 列一 \| 列二 \|[\s\S]*```/);
});

test("buildAnswerCard：Tier B 降级（>=7 列超宽、单元格视觉宽 >1200、第 6+ 张表）", () => {
  // 1) >= 7 列降级
  const wideHeaders = "| C1 | C2 | C3 | C4 | C5 | C6 | C7 |";
  const wideDelim = "| --- | --- | --- | --- | --- | --- | --- |";
  const wideRow = "| 项目甲 | v1 | v2 | v3 | v4 | v5 | v6 |";
  const wideCard = buildAnswerCard(`## 宽表\n${wideHeaders}\n${wideDelim}\n${wideRow}`);
  assert.ok(!collectTags(wideCard.body).includes("table"));
  const wideMd = extractCardMarkdown(wideCard);
  assert.match(wideMd, /\*\*项目甲\*\*/);
  assert.match(wideMd, /- \*\*C7\*\*：v6/);

  // 2) 单单元格视觉宽度 > 1200 降级；而剥离长 URL 后 <= 1200 保持 Tier A
  const longText = "说明".repeat(310); // 620 CJK chars -> visual width 1240 > 1200
  const longCellCard = buildAnswerCard(
    `## 超长单元格\n| 名称 | 详情 |\n| --- | --- |\n| 条目1 | ${longText} |`,
  );
  assert.ok(!collectTags(longCellCard.body).includes("table"));
  const longCellMd = extractCardMarkdown(longCellCard);
  assert.match(longCellMd, /\*\*条目1\*\*/);
  assert.match(longCellMd, new RegExp(`- \\*\\*详情\\*\\*：${longText.slice(0, 20)}`));

  const longLinkCard = buildAnswerCard(
    `## 长链接标签\n| 名称 | 链接 |\n| --- | --- |\n| 条目1 | [查看](https://example.com/${"a".repeat(1300)}) |`,
  );
  assert.ok(collectTags(longLinkCard.body).includes("table"), "去除 Markdown 链接 URL 后视觉宽度应 <= 1200");

  // 3) 单卡第 6 张表降级
  const sixTables = Array.from({ length: 6 }, (_, idx) =>
    [
      `表格 ${idx + 1}：`,
      "| 名称 | 数值 |",
      "| --- | ---: |",
      `| 行${idx + 1} | ${idx + 10} |`,
    ].join("\n"),
  ).join("\n\n");
  const multiTableCard = buildAnswerCard(sixTables);
  const body = multiTableCard.body as { elements: Array<Record<string, unknown>> };
  const nativeTables = body.elements.filter((el) => el.tag === "table");
  assert.equal(nativeTables.length, 5);
  const multiMd = extractCardMarkdown(multiTableCard);
  assert.match(multiMd, /\*\*行6\*\*[\s\S]*- \*\*数值\*\*：15/);
});

test("buildAnswerCard：maxBytes 三级降级兜底（含轨迹→仅原生表→纯 column_set）", () => {
  const rows = Array.from({ length: 18 }, (_, i) => `| item_${i + 1} | ${"描述文本".repeat(6)} | ${i + 1} |`).join("\n");
  const raw = [
    "## 结果",
    "| 名称 | 说明 | 编号 |",
    "| --- | --- | ---: |",
    rows,
  ].join("\n");
  const steps: ProgressStep[] = Array.from({ length: 6 }, (_, idx) => ({
    id: `step-${idx}`,
    label: `执行步骤 ${idx + 1}`,
    detail: "detail-item",
    status: "done" as const,
  }));

  const cardFull = buildAnswerCard(raw, {
    progress: { elapsedSeconds: 8, activeLabel: "完成", steps },
    maxBytes: 100_000,
  });
  assert.ok(collectTags(cardFull.body).includes("table"));
  assert.ok(collectTags(cardFull.body).includes("collapsible_panel"));

  const cardNativeOnlyRef = buildAnswerCard(raw, {
    progress: null,
    maxBytes: 100_000,
  });
  const nativeOnlyBytes = Buffer.byteLength(JSON.stringify(cardNativeOnlyRef), "utf8");
  const fullBytes = Buffer.byteLength(JSON.stringify(cardFull), "utf8");
  assert.ok(nativeOnlyBytes < fullBytes);

  // 档位 ②：超过 fullBytes 但能容纳仅原生表格
  const cardLevel2 = buildAnswerCard(raw, {
    progress: { elapsedSeconds: 8, activeLabel: "完成", steps },
    maxBytes: nativeOnlyBytes + 100,
  });
  const level2Tags = collectTags(cardLevel2.body);
  assert.ok(level2Tags.includes("table"), "档位 ② 应保留原生 table");
  assert.ok(!level2Tags.includes("collapsible_panel"), "档位 ② 应丢弃 collapsible_panel");

  // 档位 ③：连仅原生表格也超限，退回纯 sectionColumnSet
  const cardLevel3 = buildAnswerCard(raw, {
    progress: { elapsedSeconds: 8, activeLabel: "完成", steps },
    maxBytes: nativeOnlyBytes - 50,
  });
  const level3Tags = collectTags(cardLevel3.body);
  assert.ok(!level3Tags.includes("table"), "档位 ③ 应退回纯 column_set");
  assert.ok(!level3Tags.includes("collapsible_panel"));
  const level3Md = extractCardMarkdown(cardLevel3);
  assert.match(level3Md, /\| 名称 \| 说明 \| 编号 \|/);
  assert.match(level3Md, /\| item_18 \|/);
});
