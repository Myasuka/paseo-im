import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractTimelineProgress,
  redactProgressText,
  type TimelineEntryLike,
} from "../server/timeline-progress.ts";

test("extractTimelineProgress：忽略 seqEnd <= afterSeq 与 user_message", () => {
  const entries: TimelineEntryLike[] = [
    { seqEnd: 4, item: { type: "tool_call", name: "read_file", status: "completed" } },
    { seqEnd: 5, item: { type: "user_message", text: "你好" } },
    { seqEnd: 6, item: { type: "user_message", text: "新一轮提问" } },
  ];
  const result = extractTimelineProgress(entries, 5);
  assert.deepEqual(result, { steps: [] });
});

test("extractTimelineProgress：连续 reasoning 折叠，中文首行 ≤44 字直接作简述，非末尾为 done", () => {
  const entries: TimelineEntryLike[] = [
    { seqEnd: 10, item: { type: "reasoning", text: "## 先梳理飞书适配器结构\n然后看测试" } },
    { seqEnd: 11, item: { type: "reasoning", text: "**检查卡片更新队列实现**\n更多分析细节" } },
    {
      seqEnd: 12,
      item: {
        type: "tool_call",
        name: "read_file",
        status: "running",
        detail: { type: "read", filePath: "/workspace/repo/server/bridge.ts" },
      },
    },
  ];
  const result = extractTimelineProgress(entries, 9);
  assert.equal(result.steps.length, 2);
  assert.deepEqual(result.steps[0], {
    id: "step-1",
    label: "检查卡片更新队列实现",
    status: "done",
  });
  assert.deepEqual(result.steps[1], {
    id: "step-2",
    label: "读取文件",
    detail: "bridge.ts",
    status: "running",
  });
  assert.equal(result.activeLabel, "读取文件");
});

test("extractTimelineProgress：英文或超长 reasoning 回退默认中文标签且末尾为 running", () => {
  const entries: TimelineEntryLike[] = [
    {
      seqEnd: 2,
      item: {
        type: "reasoning",
        text: "Investigating card update sequence ordering and queue coalescing.",
      },
    },
  ];
  const result = extractTimelineProgress(entries, 0);
  assert.deepEqual(result.steps, [
    { id: "step-1", label: "思考与分析执行方案", status: "running" },
  ]);
  assert.equal(result.activeLabel, "思考与分析执行方案");

  const longChinese =
    "这是一个非常非常长的中文推理第一行内容用来测试超过四十四字符限制时的回退行为表现究竟如何是否会触发默认标签";
  assert.ok(longChinese.length > 44);
  const longResult = extractTimelineProgress(
    [{ seqEnd: 3, item: { type: "reasoning", text: longChinese } }],
    0,
  );
  assert.equal(longResult.steps[0]?.label, "思考与分析执行方案");
});

test("extractTimelineProgress：tool_call 映射中文动词、优先 toolSummary、合并连续同类同态步骤", () => {
  const entries: TimelineEntryLike[] = [
    { seqEnd: 1, item: { type: "tool_call", name: "mcp_tasks_tasks_list", status: "completed" } },
    { seqEnd: 2, item: { type: "tool_call", name: "mcp__tasks__tasks_show", status: "completed" } },
    { seqEnd: 3, item: { type: "tool_call", name: "mcp_tasks_tasks_create", status: "completed" } },
    { seqEnd: 4, item: { type: "tool_call", name: "mcp_tasks_tasks_update", status: "completed" } },
    { seqEnd: 5, item: { type: "tool_call", name: "mcp_tasks_tasks_comment", status: "completed" } },
    { seqEnd: 6, item: { type: "tool_call", name: "mcp_paseo_create_agent", status: "completed" } },
    { seqEnd: 7, item: { type: "tool_call", name: "mcp_paseo_send_agent_prompt", status: "completed" } },
    { seqEnd: 8, item: { type: "tool_call", name: "mcp_paseo_get_agent_status", status: "completed" } },
    { seqEnd: 9, item: { type: "tool_call", name: "mcp_paseo_get_agent_activity", status: "completed" } },
    { seqEnd: 10, item: { type: "tool_call", name: "mcp_paseo_list_agents", status: "completed" } },
    { seqEnd: 11, item: { type: "tool_call", name: "mcp_paseo_list_workspaces", status: "completed" } },
    {
      seqEnd: 12,
      item: {
        type: "tool_call",
        name: "edit_file",
        status: "completed",
        detail: { type: "edit", filePath: "/workspace/repo/server/progress.ts" },
      },
    },
    {
      seqEnd: 13,
      item: {
        type: "tool_call",
        name: "write_file",
        status: "completed",
        detail: { type: "write", filePath: "/workspace/repo/server/new.ts" },
      },
    },
    {
      seqEnd: 14,
      item: {
        type: "tool_call",
        name: "run_command",
        status: "failed",
        detail: {
          type: "shell",
          command: "npm test\necho done",
          input: { toolSummary: "执行单元测试" },
        },
      },
    },
  ];
  const result = extractTimelineProgress(entries, 0);
  // 14 条工具中：get_agent_status+activity 合并 ×2，list_agents+workspaces 合并 ×2，edit+write 合并 ×2
  // 合并后共 11 步，超出 10 步时首条概括前序 2 步 + 最近 9 步
  assert.equal(result.steps.length, 10);
  assert.equal(result.steps[0]?.label, "已完成前序 2 步");
  assert.ok(result.steps.some((step) => step.label === "检查子角色进度 ×2"));
  assert.ok(result.steps.some((step) => step.label === "盘点工作区与活跃会话 ×2"));
  assert.ok(result.steps.some((step) => step.label === "修改文件 ×2" && step.detail === "new.ts"));
  assert.deepEqual(result.steps.at(-1), {
    id: "step-11",
    label: "执行命令",
    detail: "执行单元测试",
    status: "failed",
  });
});

test("extractTimelineProgress：status 判定（error 字段 / detail.output 兜底）与兜底工具名格式化", () => {
  const entries: TimelineEntryLike[] = [
    {
      seqEnd: 1,
      item: {
        type: "tool_call",
        name: "mcp_custom_search_index",
        detail: { output: "ok" },
      },
    },
    {
      seqEnd: 2,
      item: {
        type: "tool_call",
        name: "default_api:search_web",
        error: "timeout",
        detail: { input: { toolSummary: "检索公开文档" } },
      },
    },
    {
      seqEnd: 3,
      item: {
        type: "tool_call",
        name: "run_command",
        detail: {
          command: "curl -H 'Authorization: Bearer topsecret123' --token=abc999 https://example.com",
        },
      },
    },
  ];
  const result = extractTimelineProgress(entries, 0);
  assert.equal(result.steps[0]?.label, "search index");
  assert.equal(result.steps[0]?.status, "done");
  assert.equal(result.steps[1]?.label, "检索公开文档");
  assert.equal(result.steps[1]?.status, "failed");
  assert.equal(result.steps[2]?.label, "执行命令");
  assert.equal(result.steps[2]?.status, "running");
  assert.ok(!result.steps[2]!.detail!.includes("topsecret123"));
  assert.ok(!result.steps[2]!.detail!.includes("abc999"));
});

test("extractTimelineProgress：assistant_message 清洗 ::task 标记与截断 draftPreview", () => {
  const longText = `::task{key="TASK-12"}\n\n${"结论要点".repeat(60)}`;
  const entries: TimelineEntryLike[] = [
    { seqEnd: 1, item: { type: "assistant_message", text: longText } },
  ];
  const result = extractTimelineProgress(entries, 0);
  assert.equal(result.steps.length, 1);
  assert.deepEqual(result.steps[0], {
    id: "step-1",
    label: "整理并生成最终回复",
    status: "running",
  });
  assert.ok(result.draftPreview);
  assert.ok(!result.draftPreview.includes("::task"));
  assert.ok(result.draftPreview.length <= 180);
});

test("redactProgressText：掩码 Bearer、密钥参数与敏感路径", () => {
  const sampleHome = ["", "home", "demo_acct", "secrets", "app.key"].join("/");
  const input =
    `Authorization: Bearer my-secret-token password=hunter2 --token secret_val ` +
    `${sampleHome} plugin-data/conn-1/state.json sk-1234567890abcdef`;
  const cleaned = redactProgressText(input);
  assert.ok(!cleaned.includes("my-secret-token"));
  assert.ok(!cleaned.includes("hunter2"));
  assert.ok(!cleaned.includes("secret_val"));
  assert.ok(!cleaned.includes("demo_acct"));
  assert.ok(!cleaned.includes("app.key"));
  assert.ok(!cleaned.includes("state.json"));
  assert.ok(!cleaned.includes("sk-1234567890abcdef"));
  assert.match(cleaned, /Bearer \*\*\*/);
  assert.match(cleaned, /plugin-data\/\*\*\*/);
});
