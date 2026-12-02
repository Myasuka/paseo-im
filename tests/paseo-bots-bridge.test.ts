import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, type BridgeDeps } from "../server/bridge.ts";
import {
  applyBotProposalDecisionViaRpc,
  parseBotProposalCommand,
  parseStopCommand,
  pollCompletedBotRoutines,
  resolveConversationChatTarget,
  resolveThreadReplyToId,
  type BotProposal,
  type BotSettingsValues,
  type PluginRpcCaller,
} from "../server/paseo-bots-bridge.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import { connectionSchema, emptyPolicy, type Connection, type Target } from "../shared/config.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";

const CONNECTION_ID = "00000000-0000-4000-8000-000000000099";

function makeConnection(bindings: Record<string, Target> = {}, target: Target | null = null): Connection {
  return connectionSchema.parse({
    id: CONNECTION_ID,
    channel: "feishu",
    name: "测试机器人",
    appId: "app-test-1",
    enabled: true,
    target,
    groupTarget: null,
    policy: {
      ...emptyPolicy(),
      groupAdmission: "everyone",
      groupUsers: "everyone",
      directMessages: "everyone",
    },
    bindings,
    revision: 0,
  }) as Connection;
}

function makeMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    channel: "feishu",
    connectionId: CONNECTION_ID,
    kind: "group",
    chatId: "chat-group-1",
    senderId: "sender-1",
    messageId: `msg-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    text: "你好",
    trigger: { mention: true, replyToBot: false, command: false },
    ...overrides,
  };
}

function makeAdapter(sent: OutboundText[]): ChannelAdapter {
  return {
    channel: "feishu",
    capabilities: {
      progress: "none",
      markdown: "custom",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: true,
    },
    async sendText(outbound: OutboundText): Promise<SendResult> {
      sent.push(outbound);
      return { messageId: `out-${sent.length}` };
    },
    async start() {},
    async stop() {},
  };
}

test("parseBotProposalCommand 与 parseStopCommand 精准识别控制指令", () => {
  assert.deepEqual(parseBotProposalCommand("确认"), { action: "accept", ids: [], all: false, bare: true });
  assert.deepEqual(parseBotProposalCommand("确认 p-5d403fd20c"), {
    action: "accept",
    ids: ["p-5d403fd20c"],
    all: false,
    bare: false,
  });
  assert.deepEqual(parseBotProposalCommand("拒绝 p-5d403fd20c, p-cc36a69d3f"), {
    action: "dismiss",
    ids: ["p-5d403fd20c", "p-cc36a69d3f"],
    all: false,
    bare: false,
  });
  assert.deepEqual(parseBotProposalCommand("全部确认"), { action: "accept", ids: [], all: true, bare: false });
  assert.equal(parseBotProposalCommand("请帮我确认一下原因"), null);

  assert.deepEqual(parseStopCommand("/stop"), { kind: "slash" });
  assert.deepEqual(parseStopCommand("/cancel"), { kind: "slash" });
  assert.deepEqual(parseStopCommand("撤销刚才的工作，推送错误了"), { kind: "natural" });
  assert.deepEqual(parseStopCommand("停止当前任务"), { kind: "natural" });
  assert.equal(parseStopCommand("请停止容器并返回状态"), null);
});

test("Bridge 在飞书回复确认提案并追加待确认提示，空提案时不误拦普通消息", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-bots-bridge-"));
  const dataDir = join(home, "conn-data");
  await mkdir(join(home, "plugin-data", "paseo-bots"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const agentId = "agent-bot-group-1";
  const proposals: Record<string, BotProposal> = {
    "p-demo01": {
      id: "p-demo01",
      botId: "bot-demo",
      agentId,
      status: "pending",
      createdAt: "2026-11-30T12:00:00.000Z",
      resolvedAt: null,
      kind: "routine",
      data: {
        name: "过渡段巡检",
        prompt: "run check",
        schedule: { kind: "once", at: "2026-11-30T16:48:00.000Z" },
        resultsChatId: agentId,
      },
    },
  };
  const writeProposalsFile = async () => {
    await writeFile(
      join(home, "plugin-data", "paseo-bots", "proposals.json"),
      JSON.stringify({ proposals: Object.values(proposals) }),
      "utf8",
    );
  };
  await writeProposalsFile();

  let botsValues: BotSettingsValues = {
    bots: [{ id: "bot-demo", name: "测试Bot", routines: [], updatedAt: "2026-11-30T11:00:00.000Z" }],
    proposalDecisions: [],
  };
  let revision = "rev-1";
  let conflictOnce = true;
  const rpcCalls: string[] = [];

  const pluginRpc = (async (pluginId: string, method: string, input: unknown) => {
    assert.equal(pluginId, "paseo-bots");
    rpcCalls.push(method);
    if (method === "settings.bots.read") {
      return { status: "ready", revision, values: botsValues };
    }
    if (method === "bots.proposals.prepare") {
      const { id } = input as { id: string };
      return { proposal: proposals[id], skill: null, expiredReceiptIds: [] };
    }
    if (method === "settings.bots.write") {
      if (conflictOnce) {
        conflictOnce = false;
        return { status: "conflict" };
      }
      const { values } = input as { revision: string; values: BotSettingsValues };
      botsValues = values;
      revision = "rev-2";
      return { status: "saved" };
    }
    if (method === "bots.proposals.accept") {
      const { id } = input as { id: string };
      proposals[id] = { ...proposals[id]!, status: "accepted", resolvedAt: "2026-11-30T12:05:00.000Z" };
      await writeProposalsFile();
      return { proposal: proposals[id] };
    }
    if (method === "bots.routines.status") {
      return { scheduler: true, timeZone: "UTC", error: null, routines: {} };
    }
    throw new Error(`unexpected rpc ${method}`);
  }) as PluginRpcCaller;

  const sent: OutboundText[] = [];
  const sendsToAgent: string[] = [];
  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  const queue = new AgentQueue();
  const config = makeConnection({ "group:chat-group-1": { kind: "agent", agentId, sharedHistory: true } });

  const api = {
    agents: {
      ref: () => ({
        async refresh() {
          return {
            agent: {
              id: agentId,
              status: "idle",
              archivedAt: null,
              workspaceId: "wks-1",
              cwd: "/tmp",
              labels: { "paseo-bots.bot": "bot-demo" },
              pendingPermissions: [],
            },
          };
        },
        async send(text: string) {
          sendsToAgent.push(text);
        },
        waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: "已生成定时巡检提案。" }),
        timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
      }),
    },
  } as unknown as PaseoApi;

  const bridge = new Bridge(
    {
      connectionId: CONNECTION_ID,
      config: () => config,
      adapter: () => makeAdapter(sent),
      state,
      queue,
      daemon: async () => api,
      settings: async () => imSettings.schema.parse({}),
      deferred: { track() {}, resolve() {} },
      signal: new AbortController().signal,
      log() {},
      home,
      dataDir,
      pluginRpc,
    },
    new Router(async () => api),
  );

  // 1) 普通对话回答时应自动在末尾附带待确认提案摘要与确认提示
  await bridge.handle(makeMessage({ messageId: "m-ask", text: "安排今晚巡检" }));
  await queue.idle();
  assert.equal(sendsToAgent.length, 1);
  assert.match(sent.at(-1)!.text, /p-demo01/);
  assert.match(sent.at(-1)!.text, /在群里直接回复 \*\*确认\*\*/);

  // 2) 直接回复「确认」应通过 CAS RPC 写入并激活 routine（包含一次冲突重试）
  await bridge.handle(makeMessage({ messageId: "m-confirm", text: "确认" }));
  await queue.idle();
  assert.equal(sendsToAgent.length, 1);
  assert.equal(proposals["p-demo01"]!.status, "accepted");
  assert.equal(botsValues.bots[0]!.routines!.length, 1);
  assert.equal(botsValues.bots[0]!.routines![0]!.resultsChatId, agentId);
  assert.match(sent.at(-1)!.text, /已为 \*\*测试Bot\*\* 启用定时任务/);
  assert.ok(rpcCalls.filter((m) => m === "settings.bots.write").length === 2);

  // 3) 提案已全部处理后，再发「确认」不拦截，正常透传给 Agent
  await bridge.handle(makeMessage({ messageId: "m-normal", text: "确认" }));
  await queue.idle();
  assert.equal(sendsToAgent.length, 2);

  await state.drain();
  await rm(home, { recursive: true, force: true });
});

test("多提案时裸回复确认会提示明确 ID，支持全部确认与拒绝", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-bots-multi-"));
  const dataDir = join(home, "conn-data");
  await mkdir(join(home, "plugin-data", "paseo-bots"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const agentId = "agent-bot-multi";
  const proposals: Record<string, BotProposal> = {
    "p-aa01": {
      id: "p-aa01",
      botId: "bot-demo",
      agentId,
      status: "pending",
      createdAt: "2026-11-30T12:00:00.000Z",
      resolvedAt: null,
      kind: "routine",
      data: { name: "任务A", prompt: "a", schedule: { kind: "once", at: "2026-11-30T16:48:00.000Z" } },
    },
    "p-bb02": {
      id: "p-bb02",
      botId: "bot-demo",
      agentId,
      status: "pending",
      createdAt: "2026-11-30T12:01:00.000Z",
      resolvedAt: null,
      kind: "routine",
      data: { name: "任务B", prompt: "b", schedule: { kind: "once", at: "2026-11-30T17:00:00.000Z" } },
    },
  };
  await writeFile(
    join(home, "plugin-data", "paseo-bots", "proposals.json"),
    JSON.stringify({ proposals: Object.values(proposals) }),
    "utf8",
  );

  let botsValues: BotSettingsValues = { bots: [{ id: "bot-demo", name: "测试Bot", routines: [] }], proposalDecisions: [] };
  const pluginRpc = (async (_pluginId: string, method: string, input: unknown) => {
    if (method === "settings.bots.read") return { status: "ready", revision: "r1", values: botsValues };
    if (method === "bots.proposals.prepare") {
      return { proposal: proposals[(input as { id: string }).id], skill: null, expiredReceiptIds: [] };
    }
    if (method === "settings.bots.write") {
      botsValues = (input as { values: BotSettingsValues }).values;
      return { status: "saved" };
    }
    if (method === "bots.proposals.accept" || method === "bots.proposals.dismiss") {
      const id = (input as { id: string }).id;
      proposals[id] = { ...proposals[id]!, status: method.endsWith("accept") ? "accepted" : "dismissed" };
      await writeFile(
    join(home, "plugin-data", "paseo-bots", "proposals.json"),
    JSON.stringify({ proposals: Object.values(proposals) }),
    "utf8",
  );
      return { proposal: proposals[id] };
    }
    return {};
  }) as PluginRpcCaller;

  const sent: OutboundText[] = [];
  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  const config = makeConnection({ "group:chat-multi": { kind: "agent", agentId, sharedHistory: true } });
  const api = {
    agents: {
      ref: () => ({
        async refresh() {
          return { agent: { id: agentId, status: "idle", archivedAt: null, labels: { "paseo-bots.bot": "bot-demo" } } };
        },
      }),
    },
  } as unknown as PaseoApi;

  const bridge = new Bridge(
    {
      connectionId: CONNECTION_ID,
      config: () => config,
      adapter: () => makeAdapter(sent),
      state,
      queue: new AgentQueue(),
      daemon: async () => api,
      settings: async () => imSettings.schema.parse({}),
      deferred: { track() {}, resolve() {} },
      signal: new AbortController().signal,
      log() {},
      home,
      dataDir,
      pluginRpc,
    },
    new Router(async () => api),
  );

  await bridge.handle(makeMessage({ chatId: "chat-multi", messageId: "m1", text: "确认" }));
  assert.match(sent.at(-1)!.text, /当前有 2 个待确认提案/);
  assert.equal(proposals["p-aa01"]!.status, "pending");

  const dismissRes = await applyBotProposalDecisionViaRpc({ pluginRpc, proposalId: "p-bb02", action: "dismiss" });
  assert.equal(dismissRes.status, "dismissed");
  assert.equal(proposals["p-bb02"]!.status, "dismissed");

  await bridge.handle(makeMessage({ chatId: "chat-multi", messageId: "m2", text: "全部确认" }));
  assert.equal(proposals["p-aa01"]!.status, "accepted");
  assert.equal(botsValues.bots[0]!.routines!.length, 1);

  await state.drain();
  await rm(home, { recursive: true, force: true });
});

test("pollCompletedBotRoutines 首次建立基线不补发历史，后续完成仅投递绑定群聊一次", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-bots-routines-"));
  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  const targetAgentId = "agent-boss-group";
  await state.mutate((draft) => {
    draft.conversations["group:oc_demo_group"] = {
      title: null,
      agentId: targetAgentId,
      workspaceId: "wks-1",
      updatedAt: Date.now(),
    };
  });

  const routinesStatus: Record<string, { lastRunAt: string | null; runs: unknown[] }> = {
    "r-1": {
      lastRunAt: "2026-11-30T12:00:00.000Z",
      runs: [
        {
          id: "run-old",
          trigger: "schedule",
          scheduledFor: "2026-11-30T11:50:00.000Z",
          startedAt: "2026-11-30T11:50:00.000Z",
          endedAt: "2026-11-30T11:51:00.000Z",
          status: "succeeded",
          agentId: "run-chat-old",
          output: "old summary",
          error: null,
        },
      ],
    },
  };

  const pluginRpc = (async (_plugin: string, method: string) => {
    if (method === "settings.bots.read") {
      return {
        status: "ready",
        revision: "rev-1",
        values: {
          bots: [
            {
              id: "bot-boss",
              name: "老板需求",
              routines: [
                {
                  id: "r-1",
                  name: "夜间巡检",
                  prompt: "check",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-11-30T16:48:00.000Z" },
                  resultsChatId: targetAgentId,
                  createdAt: "2026-11-30T11:00:00.000Z",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "bots.routines.status") {
      return { scheduler: true, timeZone: "UTC", error: null, routines: routinesStatus };
    }
    return {};
  }) as PluginRpcCaller;

  const api = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            epoch: "e1",
            entries: [{ item: { type: "assistant_message", text: "🟢 全 7 分片稳态正常（完整输出）" } }],
          }),
        },
      }),
    },
  } as unknown as PaseoApi;

  const delivered: { chatId: string; text: string }[] = [];
  const config = makeConnection({ "group:oc_demo_group": { kind: "agent", agentId: targetAgentId, sharedHistory: true } });

  // First run seeds baseline without spamming historical runs.
  const firstCount = await pollCompletedBotRoutines({
    config,
    state,
    dataDir,
    pluginRpc,
    daemon: async () => api,
    deliverText: async (t) => {
      delivered.push({ chatId: t.chatId, text: t.text });
    },
    log() {},
  });
  assert.equal(firstCount, 0);
  assert.equal(delivered.length, 0);

  // Add a newly completed run -> should deliver once using full timeline text.
  routinesStatus["r-1"]!.runs.push({
    id: "run-new-1",
    trigger: "schedule",
    scheduledFor: "2026-11-30T16:48:00.000Z",
    startedAt: "2026-11-30T16:48:01.000Z",
    endedAt: "2026-11-30T16:48:35.000Z",
    status: "succeeded",
    agentId: "run-chat-1",
    output: "truncated",
    error: null,
  });

  const secondCount = await pollCompletedBotRoutines({
    config,
    state,
    dataDir,
    pluginRpc,
    daemon: async () => api,
    deliverText: async (t) => {
      delivered.push({ chatId: t.chatId, text: t.text });
    },
    log() {},
  });
  assert.equal(secondCount, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.chatId, "oc_demo_group");
  assert.match(delivered[0]!.text, /全 7 分片稳态正常（完整输出）/);

  // Re-poll should deduplicate.
  const thirdCount = await pollCompletedBotRoutines({
    config,
    state,
    dataDir,
    pluginRpc,
    daemon: async () => api,
    deliverText: async (t) => {
      delivered.push({ chatId: t.chatId, text: t.text });
    },
    log() {},
  });
  assert.equal(thirdCount, 0);
  assert.equal(delivered.length, 1);

  await state.drain();
  await rm(dataDir, { recursive: true, force: true });
});

test("在途打断指令绕过排队直接 reload Agent，空闲时自然语言不误拦", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-bots-stop-"));
  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  const sent: OutboundText[] = [];
  const sendsToAgent: string[] = [];
  let reloaded = 0;
  let agentStatus = "idle";
  let releaseWait: (() => void) | null = null;

  const api = {
    agents: {
      ref: () => ({
        async refresh() {
          return {
            agent: {
              id: "agent-stop",
              status: agentStatus,
              archivedAt: null,
              workspaceId: "wks-1",
              cwd: "/tmp",
              pendingPermissions: [],
            },
          };
        },
        async reload() {
          reloaded += 1;
          agentStatus = "idle";
          releaseWait?.();
        },
        async send(text: string) {
          sendsToAgent.push(text);
          agentStatus = "running";
        },
        waitForFinish: () =>
          new Promise((resolve) => {
            releaseWait = () => resolve({ status: "canceled", final: null, error: null, lastMessage: null });
          }),
        timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
      }),
    },
  } as unknown as PaseoApi;

  const queue = new AgentQueue();
  const bridge = new Bridge(
    {
      connectionId: CONNECTION_ID,
      config: () => makeConnection({ "group:chat-stop": { kind: "agent", agentId: "agent-stop", sharedHistory: true } }),
      adapter: () => makeAdapter(sent),
      state,
      queue,
      daemon: async () => api,
      settings: async () => imSettings.schema.parse({}),
      deferred: { track() {}, resolve() {} },
      signal: new AbortController().signal,
      log() {},
    },
    new Router(async () => api),
  );

  // Idle: /stop responds directly; natural language passes through to agent.
  await bridge.handle(makeMessage({ chatId: "chat-stop", messageId: "m-slash-idle", text: "/stop" }));
  assert.match(sent.at(-1)!.text, /当前没有正在进行的任务/);
  assert.equal(reloaded, 0);

  // Start a long-running turn (waitForFinish stays pending until reload()).
  await bridge.handle(makeMessage({ chatId: "chat-stop", messageId: "m-long", text: "运行长任务" }));
  for (let i = 0; i < 30 && agentStatus !== "running"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(agentStatus, "running");

  // Natural cancel while active interrupts immediately instead of queuing.
  await bridge.handle(makeMessage({ chatId: "chat-stop", messageId: "m-cancel", text: "撤销刚才的工作，推送错误了" }));
  await queue.idle();

  assert.equal(reloaded, 1);
  assert.equal(sendsToAgent.length, 1);
  assert.ok(sent.some((m) => m.text.includes("已中断当前正在执行的任务")));
  assert.ok(!sent.some((m) => m.text.includes("任务未能完成")));

  await state.drain();
  await rm(dataDir, { recursive: true, force: true });
});

test("resolveConversationChatTarget 与 pollCompletedBotRoutines 支持飞书话题群与直接会话投递", async () => {
  assert.deepEqual(resolveConversationChatTarget("group:oc_chat1:omt_thread1"), {
    chatId: "oc_chat1",
    threadId: "omt_thread1",
  });
  assert.deepEqual(resolveConversationChatTarget("group:oc_chat1"), {
    chatId: "oc_chat1",
  });
  assert.deepEqual(resolveConversationChatTarget("group:!room:host:$thread"), {
    chatId: "!room:host",
    threadId: "$thread",
  });
  assert.deepEqual(resolveConversationChatTarget("group:!room:host"), {
    chatId: "!room:host",
  });
  assert.deepEqual(resolveConversationChatTarget("group:@alias:host"), {
    chatId: "@alias:host",
  });
  assert.deepEqual(resolveConversationChatTarget("dm:ou_user1"), {
    chatId: "ou_user1",
  });
  assert.deepEqual(resolveConversationChatTarget("dm:@alice:host"), {
    chatId: "@alice:host",
  });
  assert.equal(resolveConversationChatTarget("unknown:foo"), null);

  const sharedRoot = await mkdtemp(join(tmpdir(), "paseo-bots-topic-routines-"));
  const dataDir = join(sharedRoot, "connections", CONNECTION_ID);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "delivered-routines.json"), JSON.stringify({ version: 1, deliveredIds: [] }), "utf8");

  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  await state.mutate((draft) => {
    draft.conversations["group:oc_chat2:omt_thread2"] = {
      title: null,
      agentId: "agent-topic-bound",
      workspaceId: "wks-1",
      updatedAt: Date.now(),
    };
  });

  const pluginRpc = (async (_plugin: string, method: string) => {
    if (method === "settings.bots.read") {
      return {
        status: "ready",
        revision: "rev-1",
        values: {
          bots: [
            {
              id: "bot-topic",
              name: "巡检Bot",
              routines: [
                {
                  id: "r-group-new",
                  name: "群每日简报",
                  prompt: "daily",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-11-30T10:00:00.000Z" },
                  resultsChatId: "group:oc_chat1",
                  createdAt: "2026-11-30T09:00:00.000Z",
                },
                {
                  id: "r-group-thread",
                  name: "话题跟帖巡检",
                  prompt: "thread",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-11-30T10:05:00.000Z" },
                  resultsChatId: "group:oc_chat1:omt_thread1",
                  createdAt: "2026-11-30T09:05:00.000Z",
                },
                {
                  id: "r-agent-topic",
                  name: "绑定话题回传",
                  prompt: "bound",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-11-30T10:10:00.000Z" },
                  resultsChatId: "agent-topic-bound",
                  createdAt: "2026-11-30T09:10:00.000Z",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "bots.routines.status") {
      return {
        scheduler: true,
        timeZone: "UTC",
        error: null,
        routines: {
          "r-group-new": {
            lastRunAt: "2026-11-30T10:01:00.000Z",
            runs: [
              {
                id: "run-g-new",
                trigger: "schedule",
                scheduledFor: "2026-11-30T10:00:00.000Z",
                startedAt: "2026-11-30T10:00:01.000Z",
                endedAt: "2026-11-30T10:00:30.000Z",
                status: "succeeded",
                agentId: null,
                output: "新开群话题结果",
                error: null,
              },
            ],
          },
          "r-group-thread": {
            lastRunAt: "2026-11-30T10:06:00.000Z",
            runs: [
              {
                id: "run-g-thread",
                trigger: "schedule",
                scheduledFor: "2026-11-30T10:05:00.000Z",
                startedAt: "2026-11-30T10:05:01.000Z",
                endedAt: "2026-11-30T10:05:30.000Z",
                status: "succeeded",
                agentId: null,
                output: "话题楼内结果",
                error: null,
              },
            ],
          },
          "r-agent-topic": {
            lastRunAt: "2026-11-30T10:11:00.000Z",
            runs: [
              {
                id: "run-a-topic",
                trigger: "schedule",
                scheduledFor: "2026-11-30T10:10:00.000Z",
                startedAt: "2026-11-30T10:10:01.000Z",
                endedAt: "2026-11-30T10:10:30.000Z",
                status: "succeeded",
                agentId: null,
                output: "绑定话题回传结果",
                error: null,
              },
            ],
          },
        },
      };
    }
    return {};
  }) as PluginRpcCaller;

  const delivered: { chatId: string; threadId?: string; text: string }[] = [];
  const count = await pollCompletedBotRoutines({
    config: { ...makeConnection(), name: "飞书 · 巡检Bot" },
    state,
    dataDir,
    pluginRpc,
    deliverText: async (target) => {
      delivered.push(target);
    },
    log() {},
  });

  assert.equal(count, 3);
  assert.deepEqual(
    delivered.map((d) => ({ chatId: d.chatId, threadId: d.threadId })),
    [
      { chatId: "oc_chat1", threadId: undefined },
      { chatId: "oc_chat1", threadId: "omt_thread1" },
      { chatId: "oc_chat2", threadId: "omt_thread2" },
    ],
  );
  assert.match(delivered[0]!.text, /新开群话题结果/);
  assert.match(delivered[1]!.text, /话题楼内结果/);
  assert.match(delivered[2]!.text, /绑定话题回传结果/);

  await state.drain();
  await rm(sharedRoot, { recursive: true, force: true });
});

test("pollCompletedBotRoutines 直接会话目标按 Bot 归属与共享账本原子去重：并发仅投递一次，异构标签优先阻断", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "paseo-bots-ownership-"));
  const dirA = join(baseDir, "connections", "conn-a");
  const dirB = join(baseDir, "connections", "conn-b");
  const dirC = join(baseDir, "connections", "conn-c");
  const dirD = join(baseDir, "connections", "conn-d");
  await Promise.all([dirA, dirB, dirC, dirD].map((dir) => mkdir(dir, { recursive: true })));
  await Promise.all(
    [dirA, dirB, dirC, dirD].map((dir) =>
      writeFile(join(dir, "delivered-routines.json"), JSON.stringify({ version: 1, deliveredIds: [] }), "utf8"),
    ),
  );

  const pluginRpc = (async (_plugin: string, method: string) => {
    if (method === "settings.bots.read") {
      return {
        status: "ready",
        revision: "rev-1",
        values: {
          bots: [
            {
              id: "bot-a",
              name: "工作助手",
              routines: [
                {
                  id: "r-direct-a",
                  name: "共享群日报",
                  prompt: "daily",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-11-30T10:00:00.000Z" },
                  resultsChatId: "group:oc_shared_1",
                  createdAt: "2026-11-30T09:00:00.000Z",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "bots.routines.status") {
      return {
        scheduler: true,
        timeZone: "UTC",
        error: null,
        routines: {
          "r-direct-a": {
            lastRunAt: "2026-11-30T10:01:00.000Z",
            runs: [
              {
                id: "run-shared-1",
                trigger: "schedule",
                scheduledFor: "2026-11-30T10:00:00.000Z",
                startedAt: "2026-11-30T10:00:01.000Z",
                endedAt: "2026-11-30T10:00:30.000Z",
                status: "succeeded",
                agentId: null,
                output: "归属投递正文",
                error: null,
              },
            ],
          },
        },
      };
    }
    return {};
  }) as PluginRpcCaller;

  const agentLabels: Record<string, string> = {
    "agent-a": "bot-a",
    "agent-b": "bot-b",
    "agent-c": "bot-other",
  };
  const refreshCalls: string[] = [];
  const api = {
    agents: {
      ref: (id: string) => ({
        async refresh() {
          refreshCalls.push(id);
          const label = agentLabels[id];
          return {
            agent: {
              id,
              status: "idle",
              archivedAt: null,
              labels: label ? { "paseo-bots.bot": label } : {},
            },
          };
        },
      }),
    },
  } as unknown as PaseoApi;

  const [stateA, stateB, stateC, stateD] = await Promise.all([
    (async () => {
      const s = new StateStore(CONNECTION_ID, dirA);
      await s.load();
      return s;
    })(),
    (async () => {
      const s = new StateStore(CONNECTION_ID, dirB);
      await s.load();
      return s;
    })(),
    (async () => {
      const s = new StateStore(CONNECTION_ID, dirC);
      await s.load();
      return s;
    })(),
    (async () => {
      const s = new StateStore(CONNECTION_ID, dirD);
      await s.load();
      return s;
    })(),
  ]);

  const delivered: { conn: string; chatId: string; threadId?: string }[] = [];

  // 并发执行 4 个连接轮询：
  // - 连接 A（标签匹配 bot-a）与连接 D（无绑定但名称兜底匹配）共享同一 WriteChain，总计严格只投递 1 次；
  // - 连接 B（标签 bot-b）与连接 C（名称凑巧匹配但标签为 bot-other）均被阻断。
  const [countA, countB, countC, countD] = await Promise.all([
    pollCompletedBotRoutines({
      config: {
        ...makeConnection({ "group:oc_shared_1": { kind: "agent", agentId: "agent-a", sharedHistory: true } }),
        name: "连接A",
      },
      state: stateA,
      dataDir: dirA,
      sharedDataDir: baseDir,
      pluginRpc,
      daemon: async () => api,
      deliverText: async (t) => {
        delivered.push({ conn: "A", chatId: t.chatId, threadId: t.threadId });
      },
      log() {},
    }),
    pollCompletedBotRoutines({
      config: {
        ...makeConnection({ "group:oc_shared_1": { kind: "agent", agentId: "agent-b", sharedHistory: true } }),
        name: "连接B",
      },
      state: stateB,
      dataDir: dirB,
      sharedDataDir: baseDir,
      pluginRpc,
      daemon: async () => api,
      deliverText: async (t) => {
        delivered.push({ conn: "B", chatId: t.chatId, threadId: t.threadId });
      },
      log() {},
    }),
    pollCompletedBotRoutines({
      config: {
        ...makeConnection({ "group:oc_other": { kind: "agent", agentId: "agent-c", sharedHistory: true } }),
        name: "飞书 · 工作助手",
      },
      state: stateC,
      dataDir: dirC,
      sharedDataDir: baseDir,
      pluginRpc,
      daemon: async () => api,
      deliverText: async (t) => {
        delivered.push({ conn: "C", chatId: t.chatId, threadId: t.threadId });
      },
      log() {},
    }),
    pollCompletedBotRoutines({
      config: { ...makeConnection(), name: "飞书/工作助手" },
      state: stateD,
      dataDir: dirD,
      sharedDataDir: baseDir,
      pluginRpc,
      deliverText: async (t) => {
        delivered.push({ conn: "D", chatId: t.chatId, threadId: t.threadId });
      },
      log() {},
    }),
  ]);

  assert.equal(countB, 0);
  assert.equal(countC, 0);
  assert.equal(countA + countD, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.chatId, "oc_shared_1");
  assert.ok(delivered[0]!.conn === "A" || delivered[0]!.conn === "D");
  assert.ok(refreshCalls.length >= 3);

  // 后续顺次复轮询：已通过共享账本同步去重，双方均不再补发
  const reA = await pollCompletedBotRoutines({
    config: {
      ...makeConnection({ "group:oc_shared_1": { kind: "agent", agentId: "agent-a", sharedHistory: true } }),
      name: "连接A",
    },
    state: stateA,
    dataDir: dirA,
    sharedDataDir: baseDir,
    pluginRpc,
    daemon: async () => api,
    deliverText: async (t) => {
      delivered.push({ conn: "A-re", chatId: t.chatId, threadId: t.threadId });
    },
    log() {},
  });
  const reD = await pollCompletedBotRoutines({
    config: { ...makeConnection(), name: "飞书/工作助手" },
    state: stateD,
    dataDir: dirD,
    sharedDataDir: baseDir,
    pluginRpc,
    deliverText: async (t) => {
      delivered.push({ conn: "D-re", chatId: t.chatId, threadId: t.threadId });
    },
    log() {},
  });
  assert.equal(reA, 0);
  assert.equal(reD, 0);
  assert.equal(delivered.length, 1);

  // 独立共享目录下仅存在无标签连接 D（且首轮投递失败时不记入共享账本，允许下次重试成功）
  const soloShared = join(baseDir, "solo");
  const soloDir = join(soloShared, "connections", "conn-solo");
  await mkdir(soloDir, { recursive: true });
  await writeFile(join(soloDir, "delivered-routines.json"), JSON.stringify({ version: 1, deliveredIds: [] }), "utf8");
  const soloState = new StateStore(CONNECTION_ID, soloDir);
  await soloState.load();

  let shouldFailOnce = true;
  const soloDelivered: string[] = [];
  const soloFailCount = await pollCompletedBotRoutines({
    config: { ...makeConnection(), name: "飞书/工作助手" },
    state: soloState,
    dataDir: soloDir,
    pluginRpc,
    deliverText: async (t) => {
      if (shouldFailOnce) {
        shouldFailOnce = false;
        throw new Error("transient send error");
      }
      soloDelivered.push(t.chatId);
    },
    log() {},
  });
  assert.equal(soloFailCount, 0);
  assert.equal(soloDelivered.length, 0);

  const soloRetryCount = await pollCompletedBotRoutines({
    config: { ...makeConnection(), name: "飞书/工作助手" },
    state: soloState,
    dataDir: soloDir,
    pluginRpc,
    deliverText: async (t) => {
      soloDelivered.push(t.chatId);
    },
    log() {},
  });
  assert.equal(soloRetryCount, 1);
  assert.deepEqual(soloDelivered, ["oc_shared_1"]);

  await Promise.all([stateA.drain(), stateB.drain(), stateC.drain(), stateD.drain(), soloState.drain()]);
  await rm(baseDir, { recursive: true, force: true });
});

test("resolveThreadReplyToId：按最早 createdAt 返回同话题已知 messageId，无线程或无记录返回 undefined", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-bots-reply-anchor-"));
  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();

  await state.mutate((draft) => {
    const base = {
      threadContext: null,
      senderId: "ou_alice",
      text: "消息",
      routeKey: null,
      agentId: "agent-1",
      dispatch: "sent" as const,
      after: null,
      answer: "done",
      delivery: "done" as const,
      progressMessageId: null,
      question: null,
      questionReply: null,
      failure: null,
      deadlineAt: null,
    };
    // 故意先插入较晚消息，再插入较早消息，确保按 createdAt 升序而非插入序选取
    draft.jobs.om_later = {
      ...base,
      messageId: "om_later",
      conversationKey: "group:oc_chat1:omt_thread1",
      chatId: "oc_chat1",
      threadId: "omt_thread1",
      createdAt: 2_000,
      updatedAt: 2_000,
    };
    draft.jobs.om_earliest = {
      ...base,
      messageId: " om_earliest ",
      conversationKey: "group:oc_chat1:omt_thread1",
      chatId: "oc_chat1",
      threadId: "omt_thread1",
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    draft.jobs.om_other_conv = {
      ...base,
      messageId: "om_other_conv",
      conversationKey: "group:oc_chat2:omt_thread2",
      chatId: "oc_chat2",
      threadId: "omt_thread2",
      createdAt: 500,
      updatedAt: 500,
    };
  });

  assert.equal(
    resolveThreadReplyToId(state, {
      chatId: "oc_chat1",
      threadId: "omt_thread1",
      conversationKey: "group:oc_chat1:omt_thread1",
    }),
    "om_earliest",
  );
  assert.equal(
    resolveThreadReplyToId(state, {
      chatId: "oc_chat2",
      threadId: "omt_thread2",
    }),
    "om_other_conv",
  );
  assert.equal(resolveThreadReplyToId(state, { chatId: "oc_chat1" }), undefined);
  assert.equal(resolveThreadReplyToId(state, { chatId: "oc_chat1", threadId: "   " }), undefined);
  assert.equal(
    resolveThreadReplyToId(state, {
      chatId: "oc_chat1",
      threadId: "omt_unknown",
      conversationKey: "group:oc_chat1:omt_unknown",
    }),
    undefined,
  );

  await state.drain();
  await rm(dataDir, { recursive: true, force: true });
});

test("pollCompletedBotRoutines：存在话题 job 时自动注入最早 replyToId，无匹配 job 时省略该属性", async () => {
  const sharedRoot = await mkdtemp(join(tmpdir(), "paseo-bots-routine-anchors-"));
  const dataDir = join(sharedRoot, "connections", CONNECTION_ID);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "delivered-routines.json"), JSON.stringify({ version: 1, deliveredIds: [] }), "utf8");

  const state = new StateStore(CONNECTION_ID, dataDir);
  await state.load();
  await state.mutate((draft) => {
    draft.conversations["group:oc_bound:omt_bound"] = {
      title: null,
      agentId: "agent-bound-topic",
      workspaceId: "wks-1",
      updatedAt: 5_000,
    };
    const jobBase = {
      threadContext: null,
      senderId: "ou_alice",
      text: "消息",
      routeKey: null,
      agentId: "agent-bound-topic",
      dispatch: "sent" as const,
      after: null,
      answer: "ok",
      delivery: "done" as const,
      progressMessageId: null,
      question: null,
      questionReply: null,
      failure: null,
      deadlineAt: null,
    };
    draft.jobs.om_bound_2 = {
      ...jobBase,
      messageId: "om_bound_2",
      conversationKey: "group:oc_bound:omt_bound",
      chatId: "oc_bound",
      threadId: "omt_bound",
      createdAt: 2_000,
      updatedAt: 2_000,
    };
    draft.jobs.om_bound_1 = {
      ...jobBase,
      messageId: "om_bound_1",
      conversationKey: "group:oc_bound:omt_bound",
      chatId: "oc_bound",
      threadId: "omt_bound",
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    draft.jobs.om_direct_1 = {
      ...jobBase,
      agentId: null,
      messageId: "om_direct_1",
      conversationKey: "group:oc_direct:omt_direct_hit",
      chatId: "oc_direct",
      threadId: "omt_direct_hit",
      createdAt: 1_500,
      updatedAt: 1_500,
    };
  });

  const pluginRpc = (async (_plugin: string, method: string) => {
    if (method === "settings.bots.read") {
      return {
        status: "ready",
        revision: "rev-1",
        values: {
          bots: [
            {
              id: "bot-anchor",
              name: "锚点Bot",
              routines: [
                {
                  id: "r-bound",
                  name: "绑定话题",
                  prompt: "p1",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-12-02T10:00:00.000Z" },
                  resultsChatId: "agent-bound-topic",
                  createdAt: "2026-12-02T09:00:00.000Z",
                },
                {
                  id: "r-direct-hit",
                  name: "直连有锚点",
                  prompt: "p2",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-12-02T10:05:00.000Z" },
                  resultsChatId: "group:oc_direct:omt_direct_hit",
                  createdAt: "2026-12-02T09:05:00.000Z",
                },
                {
                  id: "r-direct-miss",
                  name: "直连无锚点",
                  prompt: "p3",
                  enabled: true,
                  schedule: { kind: "once", at: "2026-12-02T10:10:00.000Z" },
                  resultsChatId: "group:oc_direct:omt_direct_miss",
                  createdAt: "2026-12-02T09:10:00.000Z",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "bots.routines.status") {
      const mkRun = (id: string, output: string) => ({
        id,
        trigger: "schedule",
        scheduledFor: "2026-12-02T10:00:00.000Z",
        startedAt: "2026-12-02T10:00:01.000Z",
        endedAt: "2026-12-02T10:00:10.000Z",
        status: "succeeded",
        agentId: null,
        output,
        error: null,
      });
      return {
        scheduler: true,
        timeZone: "UTC",
        error: null,
        routines: {
          "r-bound": { lastRunAt: "2026-12-02T10:00:10.000Z", runs: [mkRun("run-bound", "绑定输出")] },
          "r-direct-hit": { lastRunAt: "2026-12-02T10:05:10.000Z", runs: [mkRun("run-hit", "命中直连输出")] },
          "r-direct-miss": { lastRunAt: "2026-12-02T10:10:10.000Z", runs: [mkRun("run-miss", "未命中直连输出")] },
        },
      };
    }
    return {};
  }) as PluginRpcCaller;

  const delivered: { chatId: string; threadId?: string; replyToId?: string; text: string }[] = [];
  const count = await pollCompletedBotRoutines({
    config: { ...makeConnection(), name: "飞书 · 锚点Bot" },
    state,
    dataDir,
    pluginRpc,
    deliverText: async (target) => {
      delivered.push(target);
    },
    log() {},
  });

  assert.equal(count, 3);
  assert.equal(delivered[0]!.chatId, "oc_bound");
  assert.equal(delivered[0]!.threadId, "omt_bound");
  assert.equal(delivered[0]!.replyToId, "om_bound_1");

  assert.equal(delivered[1]!.chatId, "oc_direct");
  assert.equal(delivered[1]!.threadId, "omt_direct_hit");
  assert.equal(delivered[1]!.replyToId, "om_direct_1");

  assert.equal(delivered[2]!.chatId, "oc_direct");
  assert.equal(delivered[2]!.threadId, "omt_direct_miss");
  assert.equal(Object.hasOwn(delivered[2]!, "replyToId"), false);

  await state.drain();
  await rm(sharedRoot, { recursive: true, force: true });
});
