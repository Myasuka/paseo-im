import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, type BridgeDeps } from "../server/bridge.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import { Manager } from "../server/manager.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import type { ChannelAdapter } from "../server/channels/types.ts";
import { connectionSchema, emptyPolicy, type Connection, type Target } from "../shared/config.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";
import type { PaseoImTargetEntry } from "../server/bots-contract.ts";

const CONNECTION_ID = "00000000-0000-4000-8000-000000000011";
const ORCH_ID = "agent-orch-visible";
const BOTS_BG_ID = "agent-bots-background";
const WKS_ID = "wks-team-sandbox";

interface FakeAgentRecord {
  id: string;
  workspaceId: string | null;
  status: string;
  archivedAt: string | null;
  throwMissing?: boolean;
  sent: { text: string; options?: unknown }[];
}

function makeFakeApi(
  agents: Map<string, FakeAgentRecord>,
  workspaceAgentsCreated: string[],
): PaseoApi {
  let seq = 0;
  const makeHandle = (agentId: string) => ({
    id: agentId,
    async refresh() {
      const rec = agents.get(agentId);
      if (!rec) return null;
      if (rec.throwMissing) throw new Error(`Agent not found: ${agentId}`);
      return {
        agent: {
          id: rec.id,
          title: rec.id,
          status: rec.status,
          archivedAt: rec.archivedAt,
          activeTurn: false,
          workspaceId: rec.workspaceId,
          cwd: "/tmp",
          pendingPermissions: null,
        },
      };
    },
    async send(text: string, options?: unknown) {
      const rec = agents.get(agentId);
      if (!rec) throw new Error(`Agent not found: ${agentId}`);
      rec.sent.push({ text, options });
    },
    waitForFinish: async () => ({
      status: "idle",
      final: null,
      error: null,
      lastMessage: `reply-from:${agentId}`,
    }),
    async respondToPermission() {},
    timeline: {
      refetch: async () => ({ epoch: "e1", entries: [], error: null }),
    },
  });

  return {
    agents: {
      ref: (id: string) => makeHandle(id),
      list: async () => ({
        entries: [...agents.values()].map((rec) => ({
          agent: { id: rec.id, title: rec.id, archivedAt: rec.archivedAt },
        })),
      }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        id: workspaceId,
        async refresh() {
          return { id: workspaceId, name: "team-sandbox", archivingAt: null };
        },
        agents: {
          create: async (payload: { idempotencyKey?: string }) => {
            seq += 1;
            const createdId = `agent-group-isolated-${seq}`;
            workspaceAgentsCreated.push(`${payload.idempotencyKey ?? ""}=>${createdId}`);
            agents.set(createdId, {
              id: createdId,
              workspaceId,
              status: "idle",
              archivedAt: null,
              sent: [],
            });
            return makeHandle(createdId);
          },
        },
      }),
      list: async () => ({ entries: [{ id: WKS_ID, name: "team-sandbox" }] }),
    },
    providers: {
      snapshot: async () => ({ entries: [] }),
    },
  } as unknown as PaseoApi;
}

function makeFeishuConfig(overrides: {
  target?: Target | null;
  groupTarget?: Target | null;
  bindings?: Record<string, Target>;
} = {}): Connection {
  return connectionSchema.parse({
    id: CONNECTION_ID,
    channel: "feishu",
    name: "飞书调度连接",
    enabled: true,
    target: overrides.target === undefined ? { kind: "agent", agentId: ORCH_ID, sharedHistory: false } : overrides.target,
    ...(overrides.groupTarget !== undefined ? { groupTarget: overrides.groupTarget } : {}),
    policy: {
      ...emptyPolicy(),
      directMessages: "everyone",
      groupUsers: "everyone",
      groupAdmission: "everyone",
      invocation: "mentions",
    },
    bindings: overrides.bindings ?? {},
    revision: 0,
    appId: "cli_test_app",
    domain: "feishu",
  });
}

async function makeBridgeHarness(options: {
  config?: Connection;
  agents?: Map<string, FakeAgentRecord>;
  contractTargets?: PaseoImTargetEntry[];
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-iso-"));
  const agents =
    options.agents ??
    new Map<string, FakeAgentRecord>([
      [ORCH_ID, { id: ORCH_ID, workspaceId: WKS_ID, status: "idle", archivedAt: null, sent: [] }],
      [BOTS_BG_ID, { id: BOTS_BG_ID, workspaceId: null, status: "idle", archivedAt: null, sent: [] }],
    ]);
  const workspaceAgentsCreated: string[] = [];
  const api = makeFakeApi(agents, workspaceAgentsCreated);
  const sent: (OutboundText & { messageId?: string })[] = [];
  const state = new StateStore(CONNECTION_ID, root);
  await state.load();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => false, intervalMs: 60_000 });
  const config = options.config ?? makeFeishuConfig();

  const adapter: ChannelAdapter = {
    channel: "feishu",
    capabilities: {
      progress: "none",
      markdown: "native",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 4000,
      threads: false,
    },
    async sendText(outbound: OutboundText): Promise<SendResult> {
      const messageId = `om_out_${sent.length + 1}`;
      sent.push({ ...outbound, messageId });
      return { messageId };
    },
    async start() {},
    async stop() {},
  };

  const contractTargets = options.contractTargets ?? [
    { id: "bots-plus:bg", agentId: BOTS_BG_ID, sensitiveCheck: false, patterns: [] },
  ];
  const deps: BridgeDeps = {
    connectionId: CONNECTION_ID,
    config: () => config,
    adapter: () => adapter,
    state,
    queue,
    daemon: () => Promise.resolve(api),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.track(id), resolve: (id) => deferred.resolve(id) },
    signal: new AbortController().signal,
    log: () => {},
    contractTargets: () => contractTargets,
  };
  const bridge = new Bridge(deps, new Router(deps.daemon, undefined, () => contractTargets));

  return {
    bridge,
    queue,
    state,
    deferred,
    agents,
    sent,
    workspaceAgentsCreated,
    cleanup: async () => {
      deferred.stop();
      await state.drain().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

function feishuDm(messageId: string, text: string, openId = "ou_owner"): NormalizedMessage {
  return {
    channel: "feishu",
    connectionId: CONNECTION_ID,
    kind: "dm",
    chatId: openId,
    senderId: openId,
    messageId,
    timestamp: Date.now(),
    text,
    trigger: { mention: false, replyToBot: false, command: false },
  };
}

function feishuGroup(messageId: string, chatId: string, text: string, senderId = "ou_member1"): NormalizedMessage {
  return {
    channel: "feishu",
    connectionId: CONNECTION_ID,
    kind: "group",
    chatId,
    senderId,
    messageId,
    timestamp: Date.now(),
    text,
    trigger: { mention: true, replyToBot: false, command: false },
  };
}

test("绑定可见 Orchestrator：连续两条飞书私信稳定路由到同一 agentId 且忽略 bots-contract", async () => {
  const h = await makeBridgeHarness();
  try {
    await h.bridge.handle(feishuDm("om_dm_1", "现在手上有哪些事"));
    await h.bridge.handle(feishuDm("om_dm_2", "继续跟进上一个任务"));
    await h.queue.idle();

    const orch = h.agents.get(ORCH_ID)!;
    const botsBg = h.agents.get(BOTS_BG_ID)!;
    assert.equal(orch.sent.length, 2);
    assert.equal(botsBg.sent.length, 0);
    assert.equal(h.state.job("om_dm_1")?.agentId, ORCH_ID);
    assert.equal(h.state.job("om_dm_2")?.agentId, ORCH_ID);
    assert.equal(h.sent.filter((m) => m.text === `reply-from:${ORCH_ID}`).length, 2);
  } finally {
    await h.cleanup();
  }
});

test("可见性隔离：绑定 Orchestrator 时群聊 @ 不会落入私聊会话（即便开启 sharedHistory）", async () => {
  const h = await makeBridgeHarness({
    config: makeFeishuConfig({
      target: { kind: "agent", agentId: ORCH_ID, sharedHistory: true },
    }),
  });
  try {
    await h.bridge.handle(feishuDm("om_dm_priv", "私密汇报"));
    await h.bridge.handle(feishuGroup("om_grp_a", "oc_proj_a", "群里进展如何"));
    await h.queue.idle();

    const orch = h.agents.get(ORCH_ID)!;
    assert.equal(orch.sent.length, 1, "群聊消息不得送入私聊 Orchestrator");
    assert.ok(orch.sent[0]!.text.includes("私密汇报"));
    assert.ok(
      h.sent.some((out) => out.chatId === "oc_proj_a" && out.text.includes("可见性隔离")),
      `应向群内提示隔离拒绝，实际出站：${JSON.stringify(h.sent)}`,
    );
    assert.equal(h.state.get().conversations["group:oc_proj_a"], undefined);
  } finally {
    await h.cleanup();
  }
});

test("可见性隔离：显式 bindings 把 DM 与群（或两个不同群）指向同一 agentId 时强制阻断", async () => {
  const h = await makeBridgeHarness({
    config: makeFeishuConfig({
      target: null,
      bindings: {
        "dm:ou_owner": { kind: "agent", agentId: ORCH_ID, sharedHistory: true },
        "group:oc_proj_a": { kind: "agent", agentId: ORCH_ID, sharedHistory: true },
      },
    }),
  });
  try {
    await h.bridge.handle(feishuDm("om_dm_1", "私聊"));
    await h.bridge.handle(feishuGroup("om_grp_1", "oc_proj_a", "群聊"));
    await h.queue.idle();

    assert.equal(h.agents.get(ORCH_ID)!.sent.length, 1);
    assert.ok(h.sent.some((out) => out.chatId === "oc_proj_a" && out.text.includes("可见性隔离")));
  } finally {
    await h.cleanup();
  }

  // 两个不同项目群也禁止共享同一个 agentId
  const groupAgent = "agent-group-dedicated";
  const agents = new Map<string, FakeAgentRecord>([
    [groupAgent, { id: groupAgent, workspaceId: WKS_ID, status: "idle", archivedAt: null, sent: [] }],
  ]);
  const h2 = await makeBridgeHarness({
    agents,
    config: makeFeishuConfig({
      target: null,
      bindings: {
        "group:oc_proj_a": { kind: "agent", agentId: groupAgent, sharedHistory: true },
        "group:oc_proj_b": { kind: "agent", agentId: groupAgent, sharedHistory: true },
      },
    }),
  });
  try {
    await h2.bridge.handle(feishuGroup("om_ga", "oc_proj_a", "A 群"));
    await h2.bridge.handle(feishuGroup("om_gb", "oc_proj_b", "B 群"));
    await h2.queue.idle();

    assert.equal(agents.get(groupAgent)!.sent.length, 1);
    assert.ok(h2.sent.some((out) => out.chatId === "oc_proj_b" && out.text.includes("不同群聊不能共享")));
  } finally {
    await h2.cleanup();
  }
});

test("可见性隔离：配置 groupTarget=workspace 时，DM 进 Orchestrator、群 A/群 B 各建独立隔离会话", async () => {
  const h = await makeBridgeHarness({
    config: makeFeishuConfig({
      target: { kind: "agent", agentId: ORCH_ID, sharedHistory: false },
      groupTarget: {
        kind: "workspace",
        workspaceId: WKS_ID,
        profile: { provider: "antigravity-acp/gemini-pro-orchestrator", systemPrompt: "" },
      },
    }),
  });
  try {
    await h.bridge.handle(feishuDm("om_dm_1", "私聊任务"));
    await h.bridge.handle(feishuGroup("om_ga_1", "oc_proj_a", "项目 A 问题"));
    await h.bridge.handle(feishuGroup("om_gb_1", "oc_proj_b", "项目 B 问题"));
    await h.queue.idle();

    const dmConv = h.state.get().conversations["dm:ou_owner"];
    const grpAConv = h.state.get().conversations["group:oc_proj_a"];
    const grpBConv = h.state.get().conversations["group:oc_proj_b"];

    assert.equal(dmConv?.agentId, ORCH_ID);
    assert.ok(grpAConv?.agentId && grpAConv.agentId !== ORCH_ID);
    assert.ok(grpBConv?.agentId && grpBConv.agentId !== ORCH_ID && grpBConv.agentId !== grpAConv.agentId);
    assert.equal(h.agents.get(ORCH_ID)!.sent.length, 1);
    assert.equal(h.agents.get(grpAConv.agentId!)!.sent.length, 1);
    assert.equal(h.agents.get(grpBConv.agentId!)!.sent.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("失效/归档 agentId：入站明确报错且绝不静默丢弃或回退到 bots-contract", async () => {
  const agents = new Map<string, FakeAgentRecord>([
    [ORCH_ID, { id: ORCH_ID, workspaceId: WKS_ID, status: "idle", archivedAt: "2026-11-29T00:00:00Z", sent: [] }],
    [BOTS_BG_ID, { id: BOTS_BG_ID, workspaceId: null, status: "idle", archivedAt: null, sent: [] }],
  ]);
  const hArchived = await makeBridgeHarness({ agents });
  try {
    await hArchived.bridge.handle(feishuDm("om_arch_1", "在吗"));
    await hArchived.queue.idle();
    assert.equal(hArchived.agents.get(BOTS_BG_ID)!.sent.length, 0, "不得回退到 bots-contract");
    assert.ok(hArchived.sent.some((out) => out.text.includes("已归档") && out.text.includes("重新绑定")));
    assert.ok(hArchived.state.job("om_arch_1")?.failure);
  } finally {
    await hArchived.cleanup();
  }

  // 删除/缺失（daemon fetchAgent 抛 Agent not found）
  const agentsMissing = new Map<string, FakeAgentRecord>([
    [ORCH_ID, { id: ORCH_ID, workspaceId: WKS_ID, status: "idle", archivedAt: null, throwMissing: true, sent: [] }],
    [BOTS_BG_ID, { id: BOTS_BG_ID, workspaceId: null, status: "idle", archivedAt: null, sent: [] }],
  ]);
  const hMissing = await makeBridgeHarness({ agents: agentsMissing });
  try {
    await hMissing.bridge.handle(feishuDm("om_miss_1", "在吗"));
    await hMissing.queue.idle();
    assert.equal(hMissing.agents.get(BOTS_BG_ID)!.sent.length, 0, "不得回退到 bots-contract");
    assert.ok(
      hMissing.sent.some((out) => out.text.includes("不存在") && out.text.includes("重新绑定")),
      `实际出站：${JSON.stringify(hMissing.sent)}`,
    );
  } finally {
    await hMissing.cleanup();
  }
});

test("Manager 状态检测与干净换绑：list 暴露失效 Orchestrator，save 换绑后立即恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-mgr-"));
  const home = await mkdtemp(join(tmpdir(), "paseo-im-home-"));
  const NEW_ORCH_ID = "agent-orch-rebuilt";
  const agents = new Map<string, FakeAgentRecord>([
    [ORCH_ID, { id: ORCH_ID, workspaceId: WKS_ID, status: "idle", archivedAt: "2026-11-29T00:00:00Z", sent: [] }],
    [NEW_ORCH_ID, { id: NEW_ORCH_ID, workspaceId: WKS_ID, status: "idle", archivedAt: null, sent: [] }],
  ]);
  const api = makeFakeApi(agents, []);
  const manager = new Manager(home, root, { daemon: () => Promise.resolve(api) });
  try {
    await manager.registry.load();
    const conn = makeFeishuConfig({ target: { kind: "agent", agentId: ORCH_ID, sharedHistory: false } });
    conn.enabled = false;
    await manager.registry.add(conn);
    const state = new StateStore(conn.id, join(root, "connections", conn.id));
    await state.load();
    await state.mutate((draft) => {
      draft.conversations["dm:ou_owner"] = {
        title: "Owner DM",
        agentId: ORCH_ID,
        workspaceId: WKS_ID,
        updatedAt: Date.now(),
      };
    });

    const firstList = await manager.list();
    const view1 = firstList.channels.find((c) => c.channel === "feishu")!.connections[0]!;
    assert.match(view1.lastError ?? "", /已归档/);
    assert.equal(view1.conversations[0]?.active, false);

    // 换绑到重建后的新 Orchestrator
    await manager.save({
      id: conn.id,
      revision: conn.revision,
      target: { kind: "agent", agentId: NEW_ORCH_ID, sharedHistory: false },
    });

    const secondList = await manager.list();
    const view2 = secondList.channels.find((c) => c.channel === "feishu")!.connections[0]!;
    assert.equal(view2.lastError, null);
    assert.equal(view2.config.target?.kind === "agent" ? view2.config.target.agentId : null, NEW_ORCH_ID);
    assert.equal(view2.conversations[0]?.agentId, NEW_ORCH_ID);
  } finally {
    await manager.stop();
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
