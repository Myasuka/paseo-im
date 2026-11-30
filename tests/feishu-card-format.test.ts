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
  assert.equal(config.width_mode, "default");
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
