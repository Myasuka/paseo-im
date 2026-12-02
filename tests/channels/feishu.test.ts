/** 飞书渠道适配器测试：全部走注入的 fake 传输（LarkClientLike / WS / dispatcher），
 * 不触真实 SDK 与网络，无真实定时等待——重连用注入的 1ms 退避 + 短 sleep。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Readable } from "node:stream";
import type { AdapterContext, ChannelAdapter } from "../../server/channels/types.ts";
import {
  createAdapter,
  definition,
  type FeishuAdapterDeps,
  type FeishuConnection,
  type FeishuEventDispatcherLike,
  type FeishuReceiveEvent,
  type FeishuWSClientLike,
  type LarkClientLike,
  type LarkEnvelope,
  type LarkMessageItem,
  type LarkResourceResult,
  type LarkThreadMessageItem,
  maskFeishuAuditSensitiveText,
} from "../../server/channels/feishu/index.ts";
import { buildAnswerCard, extractCardMarkdown } from "../../server/channels/feishu/card-format.ts";
import { UserFacingError } from "../../shared/errors.ts";
import type { NormalizedMessage } from "../../shared/model.ts";
import type { ImSettings } from "../../shared/settings.ts";

const SETTINGS: ImSettings = {
  imageMaxDownloadMb: 30,
  imageMaxSingleMb: 5,
  imageMaxTotalMb: 20,
  imageMaxCount: 20,
  busyMode: "queue",
  attachmentTtlHours: 168,
  deferTimeoutMinutes: 30,
};

const CONNECTION: FeishuConnection = {
  id: "c1d2e3f4-1111-4222-8333-444455556666",
  name: "飞书测试",
  channel: "feishu",
  enabled: true,
  target: null,
  policy: {
    groupAdmission: "everyone",
    directMessages: "everyone",
    groupUsers: "operators",
    operators: [],
    invocation: "mentions",
  },
  bindings: {},
  revision: 0,
  appId: "cli_a1b2c3d4e5f6a7b8",
  domain: "feishu",
};

const SECRETS = { appSecret: "s3cret-value" };
const BOT_OPEN_ID = "ou_bot111111111111111111111111";

interface CardRecord {
  card_id: string;
  data: Record<string, unknown>;
  sequence: number;
}

/** 读取卡片 JSON 2.0 内所有 markdown 元素内容。 */
function cardContent(card: Record<string, unknown> | undefined): string {
  return extractCardMarkdown(card);
}

class FakeLark implements LarkClientLike {
  readonly creates: { receive_id: string; receive_id_type: string; msg_type: string; content: string }[] = [];
  readonly replies: { message_id: string; msg_type: string; content: string; reply_in_thread?: boolean }[] = [];
  readonly cardCreates: Record<string, unknown>[] = [];
  readonly cardUpdates: CardRecord[] = [];
  readonly reactions: { message_id: string; emoji_type: string }[] = [];
  readonly reactionDeletes: { message_id: string; reaction_id: string }[] = [];
  readonly memberDeletes: { chat_id: string; id_list: string[]; member_id_type: string }[] = [];
  readonly resourceGets: { message_id: string; file_key: string; type: string }[] = [];
  readonly listCalls: {
    container_id_type: string;
    container_id: string;
    sort_type?: string;
    page_size?: number;
    with_sender_name?: boolean;
  }[] = [];
  messageCounter = 0;
  reactionCounter = 0;
  onCardUpdate?: (payload: { card_id: string; sequence: number; data: Record<string, unknown> }) => Promise<void> | void;
  chatInfo: { owner_id?: string; user_manager_id_list?: string[] } = {};
  messageItems: LarkMessageItem[] = [];
  listItemsBySort: { asc?: LarkThreadMessageItem[]; desc?: LarkThreadMessageItem[] } = {};
  listError: Error | null = null;
  botInfo: unknown = { code: 0, bot: { open_id: BOT_OPEN_ID, app_name: "Paseo 机器人" } };
  botInfoError: Error | null = null;
  cardError: Error | null = null;
  cardUpdateError: Error | null = null;
  resources = new Map<string, Buffer | Error>();

  async request(payload: { method: string; url: string }): Promise<unknown> {
    if (payload.url === "/open-apis/bot/v3/info") {
      if (this.botInfoError) throw this.botInfoError;
      return this.botInfo;
    }
    throw new Error(`意外的 REST 调用：${payload.method} ${payload.url}`);
  }

  readonly im: LarkClientLike["im"] = {
    v1: {
      message: {
        create: async (payload) => {
          this.creates.push({
            receive_id: payload.data.receive_id,
            receive_id_type: payload.params.receive_id_type,
            msg_type: payload.data.msg_type,
            content: payload.data.content,
          });
          this.messageCounter += 1;
          return { code: 0, data: { message_id: `om_out_${this.messageCounter}` } };
        },
        reply: async (payload) => {
          this.replies.push({
            message_id: payload.path.message_id,
            msg_type: payload.data.msg_type,
            content: payload.data.content,
            ...(payload.data.reply_in_thread !== undefined
              ? { reply_in_thread: payload.data.reply_in_thread }
              : {}),
          });
          this.messageCounter += 1;
          return { code: 0, data: { message_id: `om_reply_${this.messageCounter}` } };
        },
        get: async () => ({ code: 0, data: { items: this.messageItems } }),
        list: async (payload) => {
          this.listCalls.push(payload.params);
          if (this.listError) throw this.listError;
          const items =
            payload.params.sort_type === "ByCreateTimeAsc"
              ? (this.listItemsBySort.asc ?? [])
              : (this.listItemsBySort.desc ?? []);
          return { code: 0, data: { has_more: false, items } };
        },
      },
      messageResource: {
        get: async (payload) => {
          this.resourceGets.push({
            message_id: payload.path.message_id,
            file_key: payload.path.file_key,
            type: payload.params.type,
          });
          const entry = this.resources.get(payload.path.file_key);
          if (entry instanceof Error) throw entry;
          return resourceResult(entry ?? Buffer.from("raw-bytes"));
        },
      },
      image: {
        create: async () => ({ image_key: "img_key_1" }),
      },
      file: {
        create: async () => ({ file_key: "file_key_1" }),
      },
      messageReaction: {
        create: async (payload) => {
          this.reactionCounter += 1;
          this.reactions.push({
            message_id: payload.path.message_id,
            emoji_type: payload.data.reaction_type.emoji_type,
          });
          return { code: 0, data: { reaction_id: `re_${this.reactionCounter}` } };
        },
        delete: async (payload) => {
          this.reactionDeletes.push({
            message_id: payload.path.message_id,
            reaction_id: payload.path.reaction_id,
          });
          return { code: 0 };
        },
      },
      chat: {
        get: async () => ({ code: 0, data: this.chatInfo }),
      },
      chatMembers: {
        delete: async (payload) => {
          this.memberDeletes.push({
            chat_id: payload.path.chat_id,
            id_list: payload.data?.id_list ?? [],
            member_id_type: payload.params?.member_id_type ?? "open_id",
          });
          return { code: 0, data: { invalid_id_list: [] } };
        },
      },
    },
  };

  readonly cardkit: NonNullable<LarkClientLike["cardkit"]> = {
    v1: {
      card: {
        create: async (payload) => {
          if (this.cardError) throw this.cardError;
          this.cardCreates.push(JSON.parse(payload.data.data) as Record<string, unknown>);
          return { code: 0, data: { card_id: `card_v1_${this.cardCreates.length}` } };
        },
        update: async (payload) => {
          if (this.cardUpdateError) throw this.cardUpdateError;
          const parsed = JSON.parse(payload.data.card.data) as Record<string, unknown>;
          if (this.onCardUpdate) {
            await this.onCardUpdate({
              card_id: payload.path.card_id,
              sequence: payload.data.sequence,
              data: parsed,
            });
          }
          this.cardUpdates.push({
            card_id: payload.path.card_id,
            data: parsed,
            sequence: payload.data.sequence,
          });
          return { code: 0 };
        },
      },
    },
  };
}

function resourceResult(buffer: Buffer): LarkResourceResult {
  return {
    writeFile: async () => {},
    getReadableStream: () => Readable.from([buffer]),
    headers: {},
  };
}

class FakeDispatcher implements FeishuEventDispatcherLike {
  handler: ((data: FeishuReceiveEvent) => unknown) | null = null;

  register(handles: { "im.message.receive_v1"?: (data: FeishuReceiveEvent) => unknown }): unknown {
    this.handler = handles["im.message.receive_v1"] ?? null;
    return this;
  }

  async emit(event: FeishuReceiveEvent): Promise<void> {
    await this.handler?.(event);
  }
}

class FakeWS implements FeishuWSClientLike {
  starts = 0;
  closes = 0;
  startError: Error | null = null;
  #waiters: { at: number; resolve: () => void }[] = [];

  async start(): Promise<void> {
    this.starts += 1;
    this.#waiters = this.#waiters.filter((waiter) => {
      if (waiter.at > this.starts) return true;
      waiter.resolve();
      return false;
    });
    if (this.startError) throw this.startError;
  }

  close(): void {
    this.closes += 1;
  }

  /** 等待第 at 次 start 发生（真实完成信号，非猜测时长）。 */
  waitForStart(at: number): Promise<void> {
    if (this.starts >= at) return Promise.resolve();
    // ES2023 lib 无 Promise.withResolvers 类型，需在 executor 外持有 resolve。
    return new Promise<void>((resolve) => {
      this.#waiters.push({ at, resolve });
    });
  }
}

interface HarnessOptions {
  secrets?: Record<string, string>;
  dataDir?: string;
  signal?: AbortSignal;
  reconnectDelaysMs?: number[];
  /** 覆盖默认 deps（如注入 createWSClient 以驱动重连路径）。 */
  depsOverride?: Partial<FeishuAdapterDeps>;
}

interface Harness {
  adapter: ChannelAdapter;
  ctx: AdapterContext<FeishuConnection>;
  lark: FakeLark;
  ws: FakeWS;
  dispatcher: FakeDispatcher;
  dataDir: string;
  received: NormalizedMessage[];
  errors: Error[];
  logs: string[];
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "feishu-test-")));
  const lark = new FakeLark();
  const ws = new FakeWS();
  const dispatcher = new FakeDispatcher();
  const received: NormalizedMessage[] = [];
  const errors: Error[] = [];
  const logs: string[] = [];
  const ctx: AdapterContext<FeishuConnection> = {
    connectionId: CONNECTION.id,
    config: CONNECTION,
    secrets: options.secrets ?? SECRETS,
    dataDir,
    mediaDir: join(dataDir, "media"),
    signal: options.signal ?? new AbortController().signal,
    settings: async () => SETTINGS,
    log: (level, message) => logs.push(`${level}: ${message}`),
    onMessage: (message) => received.push(message),
    onGroups: () => {},
    onError: (error) => errors.push(error),
  };
  const deps: FeishuAdapterDeps = {
    client: lark,
    createClient: () => lark,
    wsClient: ws,
    dispatcher,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [1, 1],
    ...options.depsOverride,
  };
  const adapter = createAdapter(ctx, deps);
  return { adapter, ctx, lark, ws, dispatcher, dataDir, received, errors, logs };
}

function statePath(dataDir: string): string {
  return join(dataDir, "feishu-state.json");
}

function groupEvent(
  messageId: string,
  messageOverrides: Record<string, unknown> = {},
  senderOverrides: Record<string, unknown> = {},
): FeishuReceiveEvent {
  return {
    sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user", ...senderOverrides },
    message: {
      message_id: messageId,
      chat_id: "oc_group1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "大家好" }),
      create_time: "1700000000000",
      ...messageOverrides,
    },
  };
}

function dmEvent(
  messageId: string,
  messageOverrides: Record<string, unknown> = {},
  senderOverrides: Record<string, unknown> = {},
): FeishuReceiveEvent {
  return {
    sender: { sender_id: { open_id: "ou_bob" }, sender_type: "user", ...senderOverrides },
    message: {
      message_id: messageId,
      chat_id: "oc_dm_bob",
      chat_type: "p2p",
      message_type: "text",
      content: JSON.stringify({ text: "帮我查天气" }),
      create_time: "1700000000000",
      ...messageOverrides,
    },
  };
}

test("definition：渠道与能力（卡片流式进度、4 000 字分块）", async () => {
  assert.equal(definition.channel, "feishu");
  const harness = await createHarness();
  const adapter = definition.create(harness.ctx);
  assert.deepEqual(adapter.capabilities, {
    progress: "stream",
    markdown: "native",
    uploadImage: true,
    uploadFile: true,
    reactions: true,
    typing: false,
    maxChunkChars: 4000,
    threads: true,
  });
  assert.equal(adapter.remembersOwnMessages, true);
});

test("configure：必填校验、机密拆分、trim 与 domain 默认/校验", () => {
  const configured = definition.configure({
    appId: " cli_x1 ",
    appSecret: " s3cret ",
    domain: " LARK ",
  });
  assert.deepEqual(configured, {
    config: { appId: "cli_x1", domain: "lark" },
    secrets: { appSecret: "s3cret" },
  });
  const defaulted = definition.configure({ appId: "cli_x1", appSecret: "s3cret", domain: "" });
  assert.deepEqual(defaulted.config, { appId: "cli_x1", domain: "feishu" });
  assert.throws(() => definition.configure({ appSecret: "s3cret" }), UserFacingError);
  assert.throws(() => definition.configure({ appId: "cli_x1", domain: "slack" }), UserFacingError);
});

test("start：缺凭据抛中文可执行错误", async () => {
  const harness = await createHarness({ secrets: {} });
  await assert.rejects(harness.adapter.start(), (error: unknown) => {
    assert.ok(error instanceof UserFacingError);
    assert.match(error.message, /App ID/);
    assert.match(error.message, /App Secret/);
    return true;
  });
});

test("start：凭据无效（bot info 业务码非 0）抛凭据错误", async () => {
  const harness = await createHarness();
  harness.lark.botInfo = { code: 99991663, msg: "app secret invalid" };
  await assert.rejects(harness.adapter.start(), (error: unknown) => {
    assert.ok(error instanceof UserFacingError);
    assert.match(error.message, /99991663/);
    assert.match(error.message, /App ID/);
    return true;
  });
});

test("start：bot info 网络失败抛连接错误", async () => {
  const harness = await createHarness();
  harness.lark.botInfoError = new Error("ECONNREFUSED");
  await assert.rejects(harness.adapter.start(), (error: unknown) => {
    assert.ok(error instanceof UserFacingError);
    assert.match(error.message, /无法连接飞书服务/);
    return true;
  });
});

test("start/stop：注册事件处理器并清理 WS；停止后事件不再投递", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  assert.equal(harness.ws.starts, 1);
  assert.ok(harness.dispatcher.handler);
  await harness.adapter.stop();
  assert.equal(harness.ws.closes, 1);
  await harness.dispatcher.emit(dmEvent("om_after_stop"));
  assert.equal(harness.received.length, 0);
  assert.equal(harness.errors.length, 0);
});

test("normalize：p2p 文本 → dm 消息，chatId 为发送者 open_id", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.dispatcher.emit(dmEvent("om_dm1"));
  assert.equal(harness.received.length, 1);
  const message = harness.received[0]!;
  assert.equal(message.channel, "feishu");
  assert.equal(message.kind, "dm");
  assert.equal(message.chatId, "ou_bob");
  assert.equal(message.senderId, "ou_bob");
  assert.equal(message.text, "帮我查天气");
  assert.equal(message.messageId, "om_dm1");
  assert.equal(message.timestamp, 1700000000000);
  assert.deepEqual(message.trigger, { mention: false, replyToBot: false, command: false });
});

test("normalize：群 @机器人剥离占位、保留其他成员昵称、threadId 透传", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.dispatcher.emit(
    groupEvent("om_g1", {
      thread_id: "ot_topic1",
      content: JSON.stringify({ text: "@_user_1 @_user_2 帮我总结" }),
      mentions: [
        { key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" },
        { key: "@_user_2", id: { open_id: "ou_xiaoming" }, name: "小明" },
      ],
    }),
  );
  assert.equal(harness.received.length, 1);
  const message = harness.received[0]!;
  assert.equal(message.kind, "group");
  assert.equal(message.chatId, "oc_group1");
  assert.equal(message.threadId, "ot_topic1");
  assert.equal(message.text, "@小明 帮我总结");
  assert.deepEqual(message.trigger, { mention: true, replyToBot: false, command: false });
});

test("normalize：回复机器人消息 → replyToBot（own 集与 message.get 兜底）", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  // 路径一：自己发出的消息 id 直接命中。
  harness.adapter.rememberOwnMessage?.("om_own_1");
  await harness.dispatcher.emit(groupEvent("om_g2", { parent_id: "om_own_1" }));
  assert.equal(harness.received[0]?.trigger.replyToBot, true);
  // 路径二：不在 own 集，经 message.get 查得 sender_type=app。
  harness.lark.messageItems = [{ message_id: "om_hist_bot", sender: { id: BOT_OPEN_ID, sender_type: "app" } }];
  await harness.dispatcher.emit(groupEvent("om_g3", { parent_id: "om_hist_bot" }));
  assert.equal(harness.received[1]?.trigger.replyToBot, true);
  assert.deepEqual(harness.received[1]?.replyTo, { id: "om_hist_bot" });
  // 路径三：回复的是普通用户消息。
  harness.lark.messageItems = [{ message_id: "om_hist_user", sender: { id: "ou_alice", sender_type: "user" } }];
  await harness.dispatcher.emit(groupEvent("om_g4", { parent_id: "om_hist_user" }));
  assert.equal(harness.received[2]?.trigger.replyToBot, false);
});

test("normalize：同一 message_id 去重只投递一次；重启后状态文件继续去重", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "feishu-test-"));
  const first = await createHarness({ dataDir });
  await first.adapter.start();
  await first.dispatcher.emit(dmEvent("om_dup1"));
  await first.dispatcher.emit(dmEvent("om_dup1"));
  assert.equal(first.received.length, 1);
  await first.adapter.stop();

  const second = await createHarness({ dataDir });
  await second.adapter.start();
  await second.dispatcher.emit(dmEvent("om_dup1"));
  assert.equal(second.received.length, 0);
  await second.dispatcher.emit(dmEvent("om_dup2"));
  assert.equal(second.received.length, 1);
});

test("normalize：机器人自身消息、群内其他 app 机器人 @ 消息与噪音不投递", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.dispatcher.emit(dmEvent("om_bot1", {}, { sender_type: "app" }));
  await harness.dispatcher.emit(
    groupEvent(
      "om_monitor_bot_at",
      {
        content: JSON.stringify({ text: "@_user_1 告警：CPU > 95%" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" }],
      },
      { sender_type: "app", sender_id: { open_id: "ou_monitor_bot" } },
    ),
  );
  await harness.dispatcher.emit(
    groupEvent(
      "om_self_no_type",
      {
        content: JSON.stringify({ text: "自身回环" }),
      },
      { sender_type: undefined, sender_id: { open_id: BOT_OPEN_ID } },
    ),
  );
  await harness.dispatcher.emit(
    groupEvent("om_share1", { message_type: "share_chat", content: JSON.stringify({ chat_id: "oc_x" }) }),
  );
  await harness.dispatcher.emit(dmEvent("om_bad1", { content: "不是 JSON" }));
  await harness.dispatcher.emit(dmEvent("om_empty1", { content: JSON.stringify({ text: "   " }) }));
  assert.equal(harness.received.length, 0);
});

test("normalize：图片消息下载进 mediaDir 并附媒体信息", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.resources.set("img_key_9", Buffer.from("png-bytes"));
  await harness.dispatcher.emit(
    groupEvent("om_img1", {
      message_type: "image",
      content: JSON.stringify({ image_key: "img_key_9" }),
      mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" }],
      content2: undefined,
    }),
  );
  assert.equal(harness.received.length, 1);
  const media = harness.received[0]!.media ?? [];
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, "image");
  assert.equal(harness.lark.resourceGets[0]?.type, "image");
  const stored = await readFile(media[0]!.path, "utf8");
  assert.equal(stored, "png-bytes");
  assert.ok(media[0]!.path.startsWith(harness.ctx.mediaDir));
  assert.equal(media[0]!.mime, "image/jpeg"); // 兜底命名 image.jpg
});

test("normalize：文件消息按 file 类型下载，保留原始文件名与 mime", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.resources.set("file_key_7", Buffer.from("%PDF-1.4"));
  await harness.dispatcher.emit(
    dmEvent("om_file1", {
      message_type: "file",
      content: JSON.stringify({ file_key: "file_key_7", file_name: "报告.pdf" }),
    }),
  );
  const media = harness.received[0]!.media ?? [];
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, "file");
  assert.equal(media[0]!.name, "报告.pdf");
  assert.equal(media[0]!.mime, "application/pdf");
  assert.equal(harness.lark.resourceGets[0]?.type, "file");
});

test("normalize：富文本 post 提取标题与段落文本，img 元素转媒体", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.resources.set("img_post_1", Buffer.from("post-image"));
  await harness.dispatcher.emit(
    dmEvent("om_post1", {
      message_type: "post",
      content: JSON.stringify({
        title: "周报",
        content: [
          [{ tag: "text", text: "第一段" }, { tag: "a", text: "链接", href: "https://example.com" }],
          [{ tag: "img", image_key: "img_post_1" }],
        ],
      }),
    }),
  );
  const message = harness.received[0]!;
  assert.equal(message.text, "周报\n第一段链接");
  const media = message.media ?? [];
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, "image");
  assert.equal(harness.lark.resourceGets[0]?.file_key, "img_post_1");
});

test("sendText：按 4 000 字分块，p2p 用 open_id、群用 chat_id", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const long = "a".repeat(9000);
  const result = await harness.adapter.sendText({ chatId: "oc_group1", text: long });
  assert.equal(harness.lark.creates.length, 3);
  assert.ok(harness.lark.creates.every((call) => call.receive_id_type === "chat_id"));
  assert.ok(harness.lark.creates.every((call) => call.msg_type === "text"));
  const joined = harness.lark.creates
    .map((call) => JSON.parse(call.content).text as string)
    .join("");
  assert.equal(joined, long);
  assert.ok(harness.lark.creates.every((call) => (JSON.parse(call.content).text as string).length <= 4000));
  assert.match(result.messageId ?? "", /^om_out_/);
  // p2p → open_id
  await harness.adapter.sendText({ chatId: "ou_bob", text: "单聊" });
  assert.equal(harness.lark.creates[3]?.receive_id_type, "open_id");
  assert.equal(harness.lark.creates[3]?.receive_id, "ou_bob");
  // union_id（on_ 前缀）→ union_id；其余（oc_ 等）按 chat_id。
  await harness.adapter.sendText({ chatId: "on_bob_union", text: "union 单聊" });
  assert.equal(harness.lark.creates[4]?.receive_id_type, "union_id");
  assert.equal(harness.lark.creates[4]?.receive_id, "on_bob_union");
});

test("normalize：bot open_id 未知时群 @ 按 mentions.length>0 降级判定", async () => {
  const harness = await createHarness();
  harness.lark.botInfo = { code: 0, bot: { app_name: "Paseo 机器人" } }; // 无 open_id
  await harness.adapter.start();
  assert.ok(harness.logs.some((entry) => entry.includes("open_id")));
  // 有 @ 即算被叫到（无法比对 open_id 时的兜底）。
  await harness.dispatcher.emit(
    groupEvent("om_m1", {
      content: JSON.stringify({ text: "@小明 在吗" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_xiaoming" }, name: "小明" }],
    }),
  );
  assert.equal(harness.received[0]?.trigger.mention, true);
  // 无 @ 不触发。
  await harness.dispatcher.emit(groupEvent("om_m2"));
  assert.equal(harness.received[1]?.trigger.mention, false);
});

test("sendText：带 replyToId 走 reply 接口，thread 消息携带 reply_in_thread", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const result = await harness.adapter.sendText({
    chatId: "oc_group1",
    threadId: "ot_topic1",
    text: "回复内容",
    replyToId: "om_root1",
  });
  assert.equal(harness.lark.creates.length, 0);
  assert.equal(harness.lark.replies.length, 1);
  assert.equal(harness.lark.replies[0]?.message_id, "om_root1");
  assert.equal(harness.lark.replies[0]?.reply_in_thread, true);
  assert.match(result.messageId ?? "", /^om_reply_/);
});

test("sendText：空文本不发送", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const result = await harness.adapter.sendText({ chatId: "oc_group1", text: "   " });
  assert.deepEqual(result, {});
  assert.equal(harness.lark.creates.length, 0);
});

test("sendText：业务码非 0 抛用户可读错误", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.im.v1.message.create = async () => ({
    code: 99991663,
    msg: "permission denied",
  });
  await assert.rejects(
    harness.adapter.sendText({ chatId: "oc_group1", text: "hi" }),
    (error: unknown) => {
      assert.ok(error instanceof UserFacingError);
      assert.match(error.message, /补齐所需权限|开通所需权限/);
      return true;
    },
  );
});

test("流式进度：cardkit 卡片创建 → interactive 消息 → append/finish 更新 Card 2.0", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  assert.equal(harness.lark.cardCreates.length, 1);
  assert.equal(harness.lark.cardCreates[0]?.schema, "2.0");
  assert.match(cardContent(harness.lark.cardCreates[0]), /⏳ 0s · 正在处理…/);
  assert.equal(harness.lark.creates[0]?.msg_type, "interactive");
  assert.deepEqual(JSON.parse(harness.lark.creates[0]?.content ?? "{}"), {
    type: "card",
    data: { card_id: "card_v1_1" },
  });
  await harness.adapter.streamAppend!(streamId, "⏳ 8s · 检索中");
  const result = await harness.adapter.streamFinish!(streamId, "## 答案\n正文");
  assert.equal(harness.lark.cardUpdates.length, 2);
  assert.equal(harness.lark.cardUpdates[0]?.sequence, 1);
  assert.equal(harness.lark.cardUpdates[1]?.sequence, 2);
  assert.equal(harness.lark.cardUpdates[1]?.data.schema, "2.0");
  assert.match(cardContent(harness.lark.cardUpdates[1]?.data), /答案[\s\S]*正文/);
  assert.equal(result.messageId, harness.lark.creates[0] ? "om_out_1" : undefined);
});

test("流式进度：并发 streamUpdate 串行递增 sequence 并合并中间更新，finish 排在在途更新之后", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const releaseFirst = Promise.withResolvers<void>();
  let updateCallCount = 0;
  harness.lark.onCardUpdate = async () => {
    updateCallCount += 1;
    if (updateCallCount === 1) await releaseFirst.promise;
  };

  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  const p1 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 1,
    activeLabel: "读取文件",
    steps: [{ id: "s1", label: "读取文件", status: "running" }],
  });
  // 等第一个 update 进入在途 await
  await delay(10);
  const p2 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 2,
    activeLabel: "中间被合并步骤",
    steps: [{ id: "s1", label: "中间被合并步骤", status: "running" }],
  });
  const p3 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 3,
    activeLabel: "最终进度步骤",
    steps: [{ id: "s1", label: "最终进度步骤", status: "done" }],
  });
  const pFinish = harness.adapter.streamFinish!(streamId, "## 结论\n完成");

  // 第一条尚未完成，后续不得抢跑
  assert.equal(harness.lark.cardUpdates.length, 0);
  releaseFirst.resolve();
  await Promise.all([p1, p2, p3, pFinish]);

  assert.deepEqual(
    harness.lark.cardUpdates.map((entry) => entry.sequence),
    [1, 2],
    "finish 置 finished 并清空 pendingProgress，仅保留首条在途 + finish 终态卡片",
  );
  assert.match(cardContent(harness.lark.cardUpdates[0]?.data), /读取文件/);
  assert.match(cardContent(harness.lark.cardUpdates[1]?.data), /结论[\s\S]*完成/);
  assert.match(JSON.stringify(harness.lark.cardUpdates[1]?.data), /collapsible_panel/);
});

test("流式进度：并发 streamUpdate 队列合并多条未消费更新后按序递增 sequence，streamAbandon 输出中止卡", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const releaseFirst = Promise.withResolvers<void>();
  let updateCallCount = 0;
  harness.lark.onCardUpdate = async () => {
    updateCallCount += 1;
    if (updateCallCount === 1) await releaseFirst.promise;
  };

  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  const p1 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 1,
    activeLabel: "第一步",
    steps: [{ id: "s1", label: "第一步", status: "running" }],
  });
  await delay(10);
  const p2 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 2,
    activeLabel: "第二步被跳过",
    steps: [{ id: "s2", label: "第二步被跳过", status: "running" }],
  });
  const p3 = harness.adapter.streamUpdate!(streamId, {
    elapsedSeconds: 3,
    activeLabel: "第三步合并胜出",
    steps: [{ id: "s3", label: "第三步合并胜出", status: "done" }],
  });
  releaseFirst.resolve();
  await Promise.all([p1, p2, p3]);
  const abandoned = await harness.adapter.streamAbandon!(streamId, "上游失败");
  assert.equal(abandoned, true);

  assert.deepEqual(
    harness.lark.cardUpdates.map((entry) => entry.sequence),
    [1, 2, 3],
  );
  assert.match(cardContent(harness.lark.cardUpdates[1]?.data), /第三步合并胜出/);
  assert.ok(!cardContent(harness.lark.cardUpdates[1]?.data).includes("第二步被跳过"));
  assert.equal((harness.lark.cardUpdates[2]?.data.header as { template: string }).template, "orange");
  assert.match(cardContent(harness.lark.cardUpdates[2]?.data), /上游失败/);
});

test("流式进度：streamAbandon 返回值语义（成功为 true，重复调用/建卡失败/更新失败为 false）", async () => {
  // 1) 正常建卡与推送中止卡返回 true；重复调用已结束的流返回 false
  const okHarness = await createHarness();
  await okHarness.adapter.start();
  const { streamId: okStreamId } = await okHarness.adapter.streamStart!("oc_group1");
  assert.equal(await okHarness.adapter.streamAbandon!(okStreamId, "任务失败"), true);
  assert.equal(await okHarness.adapter.streamAbandon!(okStreamId, "重复调用"), false);

  // 2) cardkit 建卡失败（broken / cardId 为 null）时 streamAbandon 返回 false
  const brokenCreateHarness = await createHarness();
  await brokenCreateHarness.adapter.start();
  brokenCreateHarness.lark.cardError = new Error("cardkit create failed (40999)");
  const { streamId: brokenStreamId } = await brokenCreateHarness.adapter.streamStart!("oc_group1");
  assert.equal(await brokenCreateHarness.adapter.streamAbandon!(brokenStreamId, "上游超时"), false);
  assert.equal(brokenCreateHarness.lark.cardUpdates.length, 0);

  // 3) cardkit 更新卡片失败时 streamAbandon 返回 false
  const brokenUpdateHarness = await createHarness();
  await brokenUpdateHarness.adapter.start();
  const { streamId: failUpdateStreamId } = await brokenUpdateHarness.adapter.streamStart!("oc_group1");
  brokenUpdateHarness.lark.cardUpdateError = new Error("card update failed (99991663)");
  assert.equal(await brokenUpdateHarness.adapter.streamAbandon!(failUpdateStreamId, "上游超时"), false);
});

test("流式进度：cardkit 无权限 → 警告并回退为直接发送", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.cardError = new Error("permission denied (code 40999)");
  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  assert.match(harness.logs.join("\n"), /进度卡片创建失败/);
  assert.equal(harness.lark.creates.length, 0); // 未发卡片消息
  await harness.adapter.streamAppend!(streamId, "⏳ 1s");
  const result = await harness.adapter.streamFinish!(streamId, "最终答案");
  assert.equal(harness.lark.creates.length, 1);
  assert.equal(harness.lark.creates[0]?.msg_type, "text");
  assert.equal(JSON.parse(harness.lark.creates[0]?.content ?? "{}").text, "最终答案");
  assert.ok(result.messageId);
});

test("流式进度：卡片更新失败 → 置 broken 并在完成时直接发送", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.cardUpdateError = new Error("card update failed (99991663)");
  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  await harness.adapter.streamAppend!(streamId, "⏳ 2s");
  assert.match(harness.logs.join("\n"), /进度卡片更新失败/);
  const result = await harness.adapter.streamFinish!(streamId, "兜底答案");
  const textCreates = harness.lark.creates.filter((call) => call.msg_type === "text");
  assert.equal(textCreates.length, 1);
  assert.equal(JSON.parse(textCreates[0]?.content ?? "{}").text, "兜底答案");
  assert.ok(result.messageId);
});

test("流式进度：超长回复卡片放不下 → 卡片提示 + 分条完整发送", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  const big = "字".repeat(6000); // 18 000 字节 > 卡片安全预算
  const result = await harness.adapter.streamFinish!(streamId, big);
  const lastUpdate = harness.lark.cardUpdates.at(-1);
  assert.match(cardContent(lastUpdate?.data), /分条发送/);
  // 卡片消息 1 条 + 文本分条（6000 字 → 4000 + 2000）。
  const textCreates = harness.lark.creates.filter((call) => call.msg_type === "text");
  assert.equal(textCreates.length, 2);
  const joined = textCreates.map((call) => JSON.parse(call.content).text as string).join("");
  assert.equal(joined, big);
  assert.ok(result.messageId);
});

test("sendMedia：图片上传 → image_key → 图片消息；caption 追加文本", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const imagePath = join(harness.dataDir, "out.png");
  await writeFile(imagePath, Buffer.from("out-png"));
  const result = await harness.adapter.sendMedia!({
    chatId: "oc_group1",
    kind: "image",
    path: imagePath,
    name: "示意图.png",
    caption: "看这张图",
  });
  assert.equal(harness.lark.creates[0]?.msg_type, "image");
  assert.deepEqual(JSON.parse(harness.lark.creates[0]?.content ?? "{}"), { image_key: "img_key_1" });
  assert.equal(harness.lark.creates[1]?.msg_type, "text");
  assert.equal(JSON.parse(harness.lark.creates[1]?.content ?? "{}").text, "看这张图");
  assert.ok(result.messageId);
});

test("sendMedia：文件超 30MB 拒绝发送", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const bigPath = join(harness.dataDir, "big.bin");
  await writeFile(bigPath, Buffer.alloc(30 * 1024 * 1024 + 1));
  await assert.rejects(
    harness.adapter.sendMedia!({ chatId: "oc_group1", kind: "file", path: bigPath }),
    UserFacingError,
  );
  assert.equal(harness.lark.creates.length, 0);
});

test("addReaction & removeReaction：扩展表情映射、PascalCase 透传与撤销清理", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "👍");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "⏳");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "👌");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "👀");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "🤔");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "❌");
  await harness.adapter.addReaction!("om_msg1", "oc_group1", "OneSecond");
  assert.deepEqual(harness.lark.reactions, [
    { message_id: "om_msg1", emoji_type: "THUMBSUP" },
    { message_id: "om_msg1", emoji_type: "Typing" },
    { message_id: "om_msg1", emoji_type: "OK" },
    { message_id: "om_msg1", emoji_type: "OnIt" },
    { message_id: "om_msg1", emoji_type: "THINKING" },
    { message_id: "om_msg1", emoji_type: "CrossMark" },
    { message_id: "om_msg1", emoji_type: "OneSecond" },
  ]);
  await harness.adapter.removeReaction!("om_msg1", "oc_group1", "⏳");
  assert.deepEqual(harness.lark.reactionDeletes, [
    { message_id: "om_msg1", reaction_id: "re_2" },
  ]);
  // 重复移除或未知消息不抛错
  await harness.adapter.removeReaction!("om_msg1", "oc_group1", "⏳");
  await harness.adapter.removeReaction!("om_unknown", "oc_group1", "⏳");
  // delete 接口缺失或抛错时不阻塞主流程
  harness.lark.im.v1.messageReaction.delete = async () => {
    throw new Error("delete unavailable");
  };
  await harness.adapter.removeReaction!("om_msg1", "oc_group1", "👍");
  await assert.rejects(harness.adapter.addReaction!("om_msg1", "oc_group1", "看不懂"), UserFacingError);
});

test("leaveChat：以 app_id 身份移除机器人", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.adapter.leaveChat!("oc_group1");
  assert.deepEqual(harness.lark.memberDeletes, [
    { chat_id: "oc_group1", id_list: [BOT_OPEN_ID], member_id_type: "app_id" },
  ]);
});

test("testConnection：凭据有效返回 open_id，失败返回中文诊断", async () => {
  const harness = await createHarness();
  const ok = await harness.adapter.testConnection!();
  assert.equal(ok.ok, true);
  assert.match(ok.detail ?? "", /ou_bot111111111111111111111111/);
  harness.lark.botInfo = { code: 99991663, msg: "invalid" };
  const bad = await harness.adapter.testConnection!();
  assert.equal(bad.ok, false);
  assert.match(bad.detail ?? "", /App ID/);
});

test("isAdmin：群主与管理员名单命中", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.chatInfo = { owner_id: "ou_owner", user_manager_id_list: ["ou_admin"] };
  assert.equal(await harness.adapter.isAdmin!("oc_group1", "ou_admin"), true);
  assert.equal(await harness.adapter.isAdmin!("oc_group1", "ou_owner"), true);
  assert.equal(await harness.adapter.isAdmin!("oc_group1", "ou_other"), false);
});

test("重连：WS onError 走退避重启、重建 WSClient 实例并关闭旧实例，onReady 重置退避", async () => {
  const clients: FakeWS[] = [];
  let hooks: { onError?: (error: Error) => void; onReady?: () => void } = {};
  const harness = await createHarness({
    reconnectDelaysMs: [1],
    depsOverride: {
      wsClient: undefined,
      createWSClient: (params) => {
        hooks = params;
        const ws = new FakeWS();
        clients.push(ws);
        return ws;
      },
    },
  });
  await harness.adapter.start();
  assert.equal(clients.length, 1, `clients=${clients.length} logs=${JSON.stringify(harness.logs)}`);
  assert.equal(clients[0]!.starts, 1);
  hooks.onError?.(new Error("连接已断开"));
  const deadline = Date.now() + 1_000;
  while (clients.length < 2) {
    if (Date.now() > deadline) throw new Error("重连未创建新 WSClient 实例");
    await delay(1);
  }
  await clients[1]!.waitForStart(1);
  assert.equal(clients.length, 2, "重连必须重建 WSClient 实例，避免与 SDK 内部重连叠加双路");
  assert.equal(clients[0]!.closes, 1, "旧实例应显式关闭，阻断其内部自动重连");
  assert.equal(clients[1]!.starts, 1);
  assert.match(harness.logs.join("\n"), /重连/);
  assert.equal(harness.errors.some((error) => error.message === "连接已断开"), true);
  hooks.onReady?.();
});

test("abort：信号中止即清理 WS，后续事件不再投递", async () => {
  const controller = new AbortController();
  const harness = await createHarness({ signal: controller.signal });
  await harness.adapter.start();
  controller.abort();
  // abort 监听同步进入 stop()：teardown 先于第一个 await 执行。
  assert.equal(harness.ws.closes, 1);
  await harness.dispatcher.emit(dmEvent("om_after_abort"));
  assert.equal(harness.received.length, 0);
});

test("状态文件：own 消息 id 持久化，供重启后 replyToBot 判定", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  await harness.adapter.sendText({ chatId: "oc_group1", text: "会被记住" });
  const state = JSON.parse(await readFile(statePath(harness.dataDir), "utf8")) as {
    seen: string[];
    own: string[];
  };
  assert.equal(state.own.length, 1);
  assert.match(state.own[0] ?? "", /^om_out_/);
  assert.equal(harness.adapter.isOwnMessage!(state.own[0] ?? ""), true);
});

test("表情持久化：跨重载 addReaction 幂等跳过，removeReaction 优先删缓存、缺失时经 list 兜底清理", async () => {
  const harness1 = await createHarness();
  await harness1.adapter.start();
  await harness1.adapter.addReaction!("om_r1", "oc_group1", "⏳");
  assert.deepEqual(harness1.lark.reactions, [{ message_id: "om_r1", emoji_type: "Typing" }]);
  await harness1.adapter.stop();

  const persisted = JSON.parse(await readFile(statePath(harness1.dataDir), "utf8")) as {
    reactions?: Record<string, string>;
  };
  assert.equal(persisted.reactions?.["om_r1:Typing"], "re_1");

  const harness2 = await createHarness({ dataDir: harness1.dataDir });
  await harness2.adapter.start();
  // 同一条消息同一表情跨重启幂等跳过
  await harness2.adapter.addReaction!("om_r1", "oc_group1", "⏳");
  assert.equal(harness2.lark.reactions.length, 0);

  // removeReaction 使用持久化的 reaction_id 删除并清空落盘
  await harness2.adapter.removeReaction!("om_r1", "oc_group1", "⏳");
  assert.deepEqual(harness2.lark.reactionDeletes, [{ message_id: "om_r1", reaction_id: "re_1" }]);
  const afterDelete = JSON.parse(await readFile(statePath(harness1.dataDir), "utf8")) as {
    reactions?: Record<string, string>;
  };
  assert.equal(afterDelete.reactions?.["om_r1:Typing"], undefined);

  // 本地无缓存时通过 messageReaction.list 仅删除本应用贴上的目标表情
  harness2.lark.im.v1.messageReaction.list = async () => ({
    code: 0,
    data: {
      items: [
        {
          reaction_id: "re_remote_app",
          operator: { operator_id: CONNECTION.appId, operator_type: "app" },
          reaction_type: { emoji_type: "Typing" },
        },
        {
          reaction_id: "re_other_app",
          operator: { operator_id: "cli_other", operator_type: "app" },
          reaction_type: { emoji_type: "Typing" },
        },
        {
          reaction_id: "re_user",
          operator: { operator_id: "ou_bob", operator_type: "user" },
          reaction_type: { emoji_type: "Typing" },
        },
      ],
    },
  });
  await harness2.adapter.removeReaction!("om_r2", "oc_group1", "⏳");
  assert.deepEqual(harness2.lark.reactionDeletes, [
    { message_id: "om_r1", reaction_id: "re_1" },
    { message_id: "om_r2", reaction_id: "re_remote_app" },
  ]);
  await harness2.adapter.stop();
});

test("流式进度：cardkit 创建失败但终稿含 Markdown 时，改走直发 interactive Card 2.0 避免裸文本", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  harness.lark.cardError = new Error("cardkit unavailable");
  const { streamId } = await harness.adapter.streamStart!("oc_group1");
  const mdAnswer = [
    "**可以。** 已完成预检：",
    "",
    "### 1. 结果汇总",
    "- 状态正常（**`version == 8`**）",
    "  - 无异常日志",
  ].join("\n");
  const result = await harness.adapter.streamFinish!(streamId, mdAnswer);
  assert.equal(harness.lark.creates.length, 1);
  assert.equal(harness.lark.creates[0]?.msg_type, "interactive");
  const card = JSON.parse(harness.lark.creates[0]?.content ?? "{}") as Record<string, unknown>;
  assert.equal(card.schema, "2.0");
  const md = cardContent(card);
  assert.match(md, /1\. 结果汇总/);
  assert.match(md, /\*\*version == 8\*\*/);
  assert.ok(result.messageId);
  await harness.adapter.stop();
});

test("话题群入站：@ 触发自动拉取前序话题摘录（含 text/post/Card 2.0 卡片），过滤自身与 deleted，list 失败不阻塞", async () => {
  const harness = await createHarness();
  await harness.adapter.start();

  const botCard = buildAnswerCard("### 巡检结论\n**服务状态正常**，延迟 P99=12ms");
  const longText = "超长详情".repeat(150);
  // ByCreateTimeDesc：最新在前，适配器需反转为正序并剔除当前消息与 deleted 条目
  harness.lark.listItemsBySort.desc = [
    {
      message_id: "om_cur_topic",
      thread_id: "omt_topic_1",
      root_id: "om_topic_root",
      msg_type: "text",
      create_time: "1700000004000",
      sender: { id: "ou_alice", sender_type: "user", sender_name: "用户A" },
      body: { content: JSON.stringify({ text: "@_user_1 总结" }) },
    },
    {
      message_id: "om_deleted_item",
      deleted: true,
      msg_type: "text",
      create_time: "1700000003500",
      sender: { id: "ou_bob", sender_type: "user", sender_name: "用户B" },
      body: { content: JSON.stringify({ text: "不应出现的已删除消息" }) },
    },
    {
      message_id: "om_bot_card_prev",
      thread_id: "omt_topic_1",
      root_id: "om_topic_root",
      msg_type: "interactive",
      create_time: "1700000003000",
      sender: { id: "ou_other_bot", sender_type: "app", sender_name: "协作Bot" },
      body: { content: JSON.stringify(botCard) },
    },
    {
      message_id: "om_post_prev",
      thread_id: "omt_topic_1",
      root_id: "om_topic_root",
      msg_type: "post",
      create_time: "1700000002000",
      sender: { id: "ou_carol", sender_type: "user", sender_name: "用户C" },
      body: {
        content: JSON.stringify({
          title: "排查附件",
          content: [[{ tag: "text", text: longText }]],
        }),
      },
    },
    {
      message_id: "om_topic_root",
      thread_id: "omt_topic_1",
      root_id: "om_topic_root",
      msg_type: "text",
      create_time: "1700000001000",
      sender: { id: "ou_alice", sender_type: "user" },
      body: { content: JSON.stringify({ text: "发起话题：线上告警" }) },
    },
  ];

  await harness.dispatcher.emit(
    groupEvent("om_cur_topic", {
      thread_id: "omt_topic_1",
      root_id: "om_topic_root",
      content: JSON.stringify({ text: "@_user_1 总结" }),
      mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" }],
    }),
  );

  assert.equal(harness.lark.listCalls.length, 1);
  assert.deepEqual(harness.lark.listCalls[0], {
    container_id_type: "thread",
    container_id: "omt_topic_1",
    sort_type: "ByCreateTimeDesc",
    page_size: 15,
    with_sender_name: true,
  });

  assert.equal(harness.received.length, 1);
  const msg = harness.received[0]!;
  assert.equal(msg.threadId, "omt_topic_1");
  assert.ok(msg.threadContext, "应自动填充 threadContext");
  const lines = msg.threadContext.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^- ou_alice: 发起话题：线上告警$/);
  assert.match(lines[1]!, /^- 用户C: 排查附件 超长详情/);
  assert.ok(lines[1]!.endsWith("…") && lines[1]!.length <= 420);
  assert.match(lines[2]!, /^- 协作Bot: .*巡检结论.*服务状态正常/);
  assert.ok(!msg.threadContext.includes("不应出现的已删除消息"));
  assert.ok(!msg.threadContext.includes("总结"));

  // 验证总长上限 2800 字与 list 异常容错
  harness.lark.listItemsBySort.desc = Array.from({ length: 14 }, (_, idx) => ({
    message_id: `om_long_${idx}`,
    msg_type: "text",
    create_time: String(1700000000000 + (14 - idx) * 1000),
    sender: { id: `ou_u${idx}`, sender_type: "user", sender_name: `成员${idx}` },
    body: { content: JSON.stringify({ text: `${idx}-` + "字".repeat(380) }) },
  }));
  await harness.dispatcher.emit(
    groupEvent("om_cur_capped", {
      thread_id: "omt_topic_2",
      content: JSON.stringify({ text: "@_user_1 看下上限" }),
      mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" }],
    }),
  );
  const capped = harness.received[1]!.threadContext ?? "";
  assert.ok(capped.length > 0 && capped.length <= 2800, `length=${capped.length}`);

  harness.lark.listError = new Error("network timeout");
  await harness.dispatcher.emit(
    groupEvent("om_cur_err", {
      thread_id: "omt_topic_3",
      content: JSON.stringify({ text: "@_user_1 容错" }),
      mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Paseo" }],
    }),
  );
  assert.equal(harness.received.length, 3);
  assert.equal(harness.received[2]!.threadContext, undefined);
  await harness.adapter.stop();
});

test("话题群流式回复与超长分片：streamStart 传入 replyToId 后全程走 message.reply + reply_in_thread: true", async () => {
  const harness = await createHarness();
  await harness.adapter.start();
  const { streamId } = await harness.adapter.streamStart!("oc_group1", "omt_topic_1", "om_msg_1");
  assert.equal(harness.lark.creates.length, 0);
  assert.equal(harness.lark.replies.length, 1);
  assert.equal(harness.lark.replies[0]?.message_id, "om_msg_1");
  assert.equal(harness.lark.replies[0]?.reply_in_thread, true);
  assert.equal(harness.lark.replies[0]?.msg_type, "interactive");

  const big = "字".repeat(6000);
  const result = await harness.adapter.streamFinish!(streamId, big);
  assert.equal(harness.lark.creates.length, 0);
  assert.equal(harness.lark.replies.length, 3);
  assert.ok(harness.lark.replies.every((r) => r.message_id === "om_msg_1" && r.reply_in_thread === true));
  assert.ok(result.messageId);
  await harness.adapter.stop();
});

test("话题路由回发：仅传 threadId 时走缓存或 message.list 解析首帖跟帖；无 threadId 时走 message.create 新开话题", async () => {
  const harness = await createHarness();
  await harness.adapter.start();

  // 1) 通过入站消息缓存 threadId -> root_id
  await harness.dispatcher.emit(
    groupEvent("om_in_thread", {
      thread_id: "omt_cached",
      root_id: "om_root_cached",
      content: JSON.stringify({ text: "入站" }),
    }),
  );
  await harness.adapter.sendText({
    chatId: "oc_group1",
    threadId: "omt_cached",
    text: "使用缓存首帖跟帖",
  });
  assert.equal(harness.lark.listCalls.length, 0);
  assert.equal(harness.lark.replies.length, 1);
  assert.equal(harness.lark.replies[0]?.message_id, "om_root_cached");
  assert.equal(harness.lark.replies[0]?.reply_in_thread, true);

  // 2) 未缓存的 threadId：经 message.list(ByCreateTimeAsc, page_size: 1) 查询首帖并缓存
  harness.lark.listItemsBySort.asc = [{ message_id: "om_root_from_list" }];
  await harness.adapter.sendText({
    chatId: "oc_group1",
    threadId: "omt_uncached",
    text: "第一次查询首帖",
  });
  await harness.adapter.sendText({
    chatId: "oc_group1",
    threadId: "omt_uncached",
    text: "第二次命中缓存",
  });
  assert.equal(harness.lark.listCalls.length, 1);
  assert.deepEqual(harness.lark.listCalls[0], {
    container_id_type: "thread",
    container_id: "omt_uncached",
    sort_type: "ByCreateTimeAsc",
    page_size: 1,
  });
  assert.equal(harness.lark.replies[1]?.message_id, "om_root_from_list");
  assert.equal(harness.lark.replies[2]?.message_id, "om_root_from_list");
  assert.equal(harness.lark.replies[2]?.reply_in_thread, true);

  // 3) 查无首帖时合理降级为 message.create，不抛错
  harness.lark.listItemsBySort.asc = [];
  await harness.adapter.sendText({
    chatId: "oc_group1",
    threadId: "omt_missing_root",
    text: "查无首帖降级",
  });
  assert.equal(harness.lark.creates.length, 1);
  assert.equal(harness.lark.creates[0]?.receive_id, "oc_group1");

  // 4) 无 threadId 推送至群 chat_id：走 message.create 新开独立话题
  await harness.adapter.sendText({
    chatId: "oc_group1",
    text: "每日群巡检新开话题",
  });
  assert.equal(harness.lark.creates.length, 2);
  assert.equal(harness.lark.creates[1]?.receive_id, "oc_group1");
  assert.equal(harness.lark.creates[1]?.receive_id_type, "chat_id");
  await harness.adapter.stop();
});

test("sendText：Markdown 优先经 cardkit 建卡发送，cardkit 缺失或非 230028 失败时回退直发卡片", async () => {
  // 0) 脱敏助手：仅替换邮箱里的 @，保留 @昵称 / @_user_1 / npm scope / 版本号
  assert.equal(
    maskFeishuAuditSensitiveText(
      "Author 1709104+Myasuka@users.noreply.github.com dev-bot@example.com @昵称 @_user_1 @larksuiteoapi/node-sdk pkg@1.2.3",
    ),
    "Author 1709104+Myasuka[at]users.noreply.github.com dev-bot[at]example.com @昵称 @_user_1 @larksuiteoapi/node-sdk pkg@1.2.3",
  );
  assert.equal(maskFeishuAuditSensitiveText("无艾特文本"), "无艾特文本");

  // 1) 正常 cardkit 可用：sendText Markdown 优先 cardkit.v1.card.create + card_id 发送
  const okHarness = await createHarness();
  await okHarness.adapter.start();
  const mdText = "### 巡检报告\n- 正常：**v1.0**\n- 包：@larksuiteoapi/node-sdk";
  const okResult = await okHarness.adapter.sendText({ chatId: "oc_group1", text: mdText });
  assert.equal(okHarness.lark.cardCreates.length, 1);
  assert.equal(okHarness.lark.cardCreates[0]?.schema, "2.0");
  assert.equal(okHarness.lark.creates.length, 1);
  assert.equal(okHarness.lark.creates[0]?.msg_type, "interactive");
  assert.deepEqual(JSON.parse(okHarness.lark.creates[0]?.content ?? "{}"), {
    type: "card",
    data: { card_id: "card_v1_1" },
  });
  assert.ok(okResult.messageId);
  await okHarness.adapter.stop();

  // 2) 客户端无 cardkit 属性：直接发送 Card 2.0 interactive JSON
  const baseLark = new FakeLark();
  const noCardkitClient: LarkClientLike = {
    im: baseLark.im,
    request: (payload) => baseLark.request(payload),
  };
  const noCardkitHarness = await createHarness({
    depsOverride: { client: noCardkitClient, createClient: () => noCardkitClient },
  });
  await noCardkitHarness.adapter.start();
  await noCardkitHarness.adapter.sendText({ chatId: "oc_group1", text: mdText });
  assert.equal(baseLark.cardCreates.length, 0);
  assert.equal(baseLark.creates.length, 1);
  assert.equal(baseLark.creates[0]?.msg_type, "interactive");
  assert.equal(
    (JSON.parse(baseLark.creates[0]?.content ?? "{}") as Record<string, unknown>).schema,
    "2.0",
  );
  await noCardkitHarness.adapter.stop();

  // 3) cardkit.v1.card.create 非 230028 失败：记录警告并平滑回退直发 Card 2.0 JSON
  const fallbackHarness = await createHarness();
  await fallbackHarness.adapter.start();
  fallbackHarness.lark.cardError = new Error("cardkit service unavailable");
  await fallbackHarness.adapter.sendText({ chatId: "oc_group1", text: mdText });
  assert.match(fallbackHarness.logs.join("\n"), /CardKit 卡片发送失败，回退直发卡片/);
  assert.equal(fallbackHarness.lark.creates.length, 1);
  assert.equal(fallbackHarness.lark.creates[0]?.msg_type, "interactive");
  assert.equal(
    (JSON.parse(fallbackHarness.lark.creates[0]?.content ?? "{}") as Record<string, unknown>).schema,
    "2.0",
  );
  await fallbackHarness.adapter.stop();
});

test("sendText & streamFinish：230028 内容审计拦截自动脱敏邮箱并重试，非邮箱 230028 不死循环", async () => {
  const auditMsg = "The messages do NOT pass the audit, ext=contain sensitive data: EMAIL_ADDRESS";

  // 1) sendText Markdown（CardKit 路径）返回 { code: 230028, msg } -> 脱敏邮箱后重试成功
  const mdHarness = await createHarness();
  await mdHarness.adapter.start();
  let mdCreateCalls = 0;
  mdHarness.lark.cardkit.v1.card.create = async (payload) => {
    mdCreateCalls += 1;
    if (payload.data.data.includes("@users.noreply.github.com")) {
      return { code: 230028, msg: auditMsg };
    }
    const parsed = JSON.parse(payload.data.data) as Record<string, unknown>;
    mdHarness.lark.cardCreates.push(parsed);
    return { code: 0, data: { card_id: `card_v1_${mdHarness.lark.cardCreates.length}` } };
  };
  const mdPayload = [
    "### 提交检查",
    "- 作者：1709104+Myasuka@users.noreply.github.com",
    "- 保留：@昵称 @_user_1 @larksuiteoapi/node-sdk pkg@1.2.3",
  ].join("\n");
  const mdRes = await mdHarness.adapter.sendText({ chatId: "oc_group1", text: mdPayload });
  assert.equal(mdCreateCalls, 2);
  assert.equal(mdHarness.lark.creates.length, 1);
  assert.deepEqual(JSON.parse(mdHarness.lark.creates[0]?.content ?? "{}"), {
    type: "card",
    data: { card_id: "card_v1_1" },
  });
  const retriedCardMd = cardContent(mdHarness.lark.cardCreates[0]);
  assert.match(retriedCardMd, /1709104\+Myasuka\[at\]users\.noreply\.github\.com/);
  assert.match(retriedCardMd, /@昵称 @_user_1 @larksuiteoapi\/node-sdk pkg@1\.2\.3/);
  assert.ok(mdHarness.logs.some((line) => line.startsWith("warn:") && line.includes("230028")));
  assert.ok(mdRes.messageId);
  await mdHarness.adapter.stop();

  // 2) streamFinish 兜底 Markdown（直发 cardJson 路径）HTTP 400 response.data 携带 230028 -> 脱敏重试仍发卡片
  const streamLark = new FakeLark();
  const streamNoCardkit: LarkClientLike = {
    im: streamLark.im,
    request: (payload) => streamLark.request(payload),
  };
  let streamCreateCalls = 0;
  const origStreamCreate = streamLark.im.v1.message.create;
  streamLark.im.v1.message.create = async (payload) => {
    streamCreateCalls += 1;
    if (payload.data.content.includes("@users.noreply.github.com")) {
      const httpErr = Object.assign(new Error("Request failed with status code 400"), {
        response: { status: 400, data: { code: 230028, msg: auditMsg } },
      });
      throw httpErr;
    }
    return origStreamCreate(payload);
  };
  const streamHarness = await createHarness({
    depsOverride: { client: streamNoCardkit, createClient: () => streamNoCardkit },
  });
  await streamHarness.adapter.start();
  const { streamId } = await streamHarness.adapter.streamStart!("oc_group1");
  const finishRes = await streamHarness.adapter.streamFinish!(
    streamId,
    "### 巡检详情\n负责人：1709104+Myasuka@users.noreply.github.com",
  );
  assert.equal(streamCreateCalls, 2);
  assert.equal(streamLark.creates.length, 1);
  assert.equal(streamLark.creates[0]?.msg_type, "interactive");
  const finishedCard = JSON.parse(streamLark.creates[0]?.content ?? "{}") as Record<string, unknown>;
  assert.equal(finishedCard.schema, "2.0");
  assert.match(cardContent(finishedCard), /1709104\+Myasuka\[at\]users\.noreply\.github\.com/);
  assert.ok(streamHarness.logs.some((line) => line.startsWith("warn:") && line.includes("230028")));
  assert.ok(finishRes.messageId);
  await streamHarness.adapter.stop();

  // 3) 纯文本短消息（HTTP 400 response.data 与 { code: 230028, msg } 返回值）-> 脱敏邮箱后重试成功
  const plainHarness = await createHarness();
  await plainHarness.adapter.start();
  let plainCreateCalls = 0;
  const origPlainCreate = plainHarness.lark.im.v1.message.create;
  plainHarness.lark.im.v1.message.create = async (payload) => {
    plainCreateCalls += 1;
    if (payload.data.content.includes("dev-bot@example.com")) {
      throw Object.assign(new Error("Request failed with status code 400"), {
        response: { status: 400, data: { code: 230028, msg: auditMsg } },
      });
    }
    return origPlainCreate(payload);
  };
  const plainRes = await plainHarness.adapter.sendText({
    chatId: "oc_group1",
    text: "请联系 dev-bot@example.com 处理告警",
  });
  assert.equal(plainCreateCalls, 2);
  assert.equal(plainHarness.lark.creates.length, 1);
  assert.equal(plainHarness.lark.creates[0]?.msg_type, "text");
  assert.equal(
    JSON.parse(plainHarness.lark.creates[0]?.content ?? "{}").text,
    "请联系 dev-bot[at]example.com 处理告警",
  );
  assert.ok(plainHarness.logs.some((line) => line.startsWith("warn:") && line.includes("230028")));
  assert.ok(plainRes.messageId);

  let replyCalls = 0;
  const origReply = plainHarness.lark.im.v1.message.reply;
  plainHarness.lark.im.v1.message.reply = async (payload) => {
    replyCalls += 1;
    if (payload.data.content.includes("dev-bot@example.com")) {
      return { code: 230028, msg: auditMsg };
    }
    return origReply(payload);
  };
  await plainHarness.adapter.sendText({
    chatId: "oc_group1",
    replyToId: "om_parent_1",
    text: "回复请抄送 dev-bot@example.com",
  });
  assert.equal(replyCalls, 2);
  assert.equal(plainHarness.lark.replies.length, 1);
  assert.equal(
    JSON.parse(plainHarness.lark.replies[0]?.content ?? "{}").text,
    "回复请抄送 dev-bot[at]example.com",
  );

  // 4) 非邮箱 230028（脱敏后文本无变化）-> 直接抛出含 230028 的 UserFacingError，不重试循环
  let nonEmailPlainCalls = 0;
  plainHarness.lark.im.v1.message.create = async () => {
    nonEmailPlainCalls += 1;
    return { code: 230028, msg: "The messages do NOT pass the audit" };
  };
  await assert.rejects(
    plainHarness.adapter.sendText({ chatId: "oc_group1", text: "普通纯文本不含邮箱" }),
    (error: unknown) => {
      assert.ok(error instanceof UserFacingError);
      assert.match(error.message, /230028/);
      assert.match(error.message, /未通过内容审计/);
      assert.match(error.message, /do NOT pass the audit/);
      assert.ok(!error.message.includes("[object Object]"));
      return true;
    },
  );
  assert.equal(nonEmailPlainCalls, 1);

  let nonEmailMdCalls = 0;
  plainHarness.lark.cardkit.v1.card.create = async () => {
    nonEmailMdCalls += 1;
    throw Object.assign(new Error("Request failed with status code 400"), {
      response: { status: 400, data: { code: 230028, msg: "The messages do NOT pass the audit" } },
    });
  };
  await assert.rejects(
    plainHarness.adapter.sendText({
      chatId: "oc_group1",
      text: "### 状态\n依赖 @larksuiteoapi/node-sdk 与 pkg@1.2.3",
    }),
    (error: unknown) => {
      assert.ok(error instanceof UserFacingError);
      assert.match(error.message, /230028/);
      assert.match(error.message, /未通过内容审计/);
      assert.match(error.message, /do NOT pass the audit/);
      return true;
    },
  );
  assert.equal(nonEmailMdCalls, 1);
  await plainHarness.adapter.stop();
});

test("话题首帖持久化：跨重启后遇 230027 无权限仍经 message.reply + reply_in_thread: true 投递", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "feishu-test-thread-persist-"));
  try {
    const first = await createHarness({ dataDir });
    await first.adapter.start();

    // 1) 普通入站话题消息（显式 root_id）
    await first.dispatcher.emit(
      groupEvent("om_in_user_1", {
        thread_id: "omt_persist_user",
        root_id: "om_root_user",
        content: JSON.stringify({ text: "话题首轮提问" }),
      }),
    );

    // 2) 同群其他应用消息（sender_type === "app"），应记录 thread_id -> root_id 并立即落盘
    await first.dispatcher.emit(
      groupEvent(
        "om_in_app_1",
        {
          thread_id: "omt_persist_app",
          root_id: "om_root_app",
          content: JSON.stringify({ text: "监控告警" }),
        },
        { sender_type: "app", sender_id: { open_id: "ou_other_app" } },
      ),
    );
    assert.equal(first.received.length, 1);

    // 3) 先以临时 message_id 记入无 root_id 话题，随后同 message_id 携带显式 root_id 重放时应升级并落盘
    await first.dispatcher.emit(
      groupEvent("om_upgrade_dup", {
        thread_id: "omt_persist_upgrade",
        content: JSON.stringify({ text: "无 root_id 首次事件" }),
      }),
    );
    await first.dispatcher.emit(
      groupEvent("om_upgrade_dup", {
        thread_id: "omt_persist_upgrade",
        root_id: "om_root_upgraded",
        content: JSON.stringify({ text: "无 root_id 首次事件" }),
      }),
    );

    await first.adapter.stop();

    const persisted = JSON.parse(await readFile(statePath(dataDir), "utf8")) as {
      version: number;
      threadRoots?: Record<string, string>;
    };
    assert.equal(persisted.version, 1);
    assert.deepEqual(persisted.threadRoots, {
      omt_persist_user: "om_root_user",
      omt_persist_app: "om_root_app",
      omt_persist_upgrade: "om_root_upgraded",
    });

    // 重建适配器实例模拟进程重启 / 插件热重载，且 im.v1.message.list 返回飞书 230027 无权限错
    const second = await createHarness({ dataDir });
    second.lark.listError = Object.assign(
      new Error("Request failed with status code 400: Lack of necessary permissions, ext=need scope: im:message.group_msg"),
      {
        response: {
          status: 400,
          data: {
            code: 230027,
            msg: "Lack of necessary permissions, ext=need scope: im:message.group_msg",
          },
        },
      },
    );
    await second.adapter.start();

    await second.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_persist_user",
      text: "重启后异步回调结果",
    });
    await second.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_persist_app",
      text: "跟帖其他应用话题",
    });
    const { streamId } = await second.adapter.streamStart!("oc_group1", "omt_persist_upgrade");
    await second.adapter.streamFinish!(streamId, "重启后流式卡片");

    assert.equal(second.lark.creates.length, 0);
    assert.equal(second.lark.listCalls.length, 0);
    assert.equal(second.lark.replies.length, 3);
    assert.deepEqual(
      second.lark.replies.map((r) => ({ message_id: r.message_id, reply_in_thread: r.reply_in_thread })),
      [
        { message_id: "om_root_user", reply_in_thread: true },
        { message_id: "om_root_app", reply_in_thread: true },
        { message_id: "om_root_upgraded", reply_in_thread: true },
      ],
    );

    // 未知话题且 message.list 报 230027 时记录警告并降级走 message.create，不抛错
    await second.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_never_seen",
      text: "未知话题降级发送",
    });
    assert.equal(second.lark.listCalls.length, 1);
    assert.equal(second.lark.creates.length, 1);
    assert.ok(second.logs.some((line) => line.includes("230027") || line.includes("查询飞书话题首帖失败")));

    await second.adapter.stop();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("话题首帖持久化：兼容缺省 threadRoots 的旧版状态文件、出站 replyToId 回填落盘与 500 上限", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "feishu-test-thread-legacy-"));
  try {
    // 1) 写入不含 threadRoots 字段的旧版 feishu-state.json
    await writeFile(
      statePath(dataDir),
      JSON.stringify({
        version: 1,
        seen: ["om_legacy_seen"],
        own: ["om_legacy_own"],
        reactions: { "om_r_old:Typing": "re_old" },
      }),
      "utf8",
    );

    const first = await createHarness({ dataDir });
    await first.adapter.start();
    assert.equal(first.adapter.isOwnMessage!("om_legacy_own"), true);
    await first.dispatcher.emit(dmEvent("om_legacy_seen"));
    assert.equal(first.received.length, 0);

    // 2) sendText / streamStart / sendMedia（无 caption）携带 threadId + replyToId 均自动回填并落盘
    await first.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_out_text",
      replyToId: "om_anchor_text",
      text: "文本回填首帖",
    });
    // 同一话题传入后续不同 replyToId（非显式 root）不得覆盖原有锚点
    await first.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_out_text",
      replyToId: "om_later_followup",
      text: "不应覆盖原锚点",
    });

    const { streamId } = await first.adapter.streamStart!("oc_group1", "omt_out_stream", "om_anchor_stream");
    const afterStreamStart = JSON.parse(await readFile(statePath(dataDir), "utf8")) as {
      own: string[];
      threadRoots?: Record<string, string>;
    };
    assert.equal(afterStreamStart.threadRoots?.omt_out_stream, "om_anchor_stream");
    assert.ok(afterStreamStart.own.includes("om_reply_3"));
    await first.adapter.streamFinish!(streamId, "流式卡片结束");

    const imgPath = join(dataDir, "chart.png");
    await writeFile(imgPath, Buffer.from("png-bytes"));
    await first.adapter.sendMedia!({
      chatId: "oc_group1",
      threadId: "omt_out_media",
      replyToId: "om_anchor_media",
      kind: "image",
      path: imgPath,
    });
    const afterMedia = JSON.parse(await readFile(statePath(dataDir), "utf8")) as {
      own: string[];
      threadRoots?: Record<string, string>;
    };
    assert.deepEqual(afterMedia.threadRoots, {
      omt_out_text: "om_anchor_text",
      omt_out_stream: "om_anchor_stream",
      omt_out_media: "om_anchor_media",
    });
    assert.ok(afterMedia.own.includes("om_reply_4"));
    await first.adapter.stop();

    // 3) 重启后 message.list 报 230027，仅传 { chatId, threadId } 也能命中回填后的锚点
    const second = await createHarness({ dataDir });
    second.lark.listError = new Error("Lack of necessary permissions (230027)");
    await second.adapter.start();
    await second.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_out_text",
      text: "重启后命中回填锚点",
    });
    await second.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_out_media",
      text: "重启后命中媒体回填锚点",
    });
    assert.equal(second.lark.creates.length, 0);
    assert.deepEqual(
      second.lark.replies.map((r) => ({ message_id: r.message_id, reply_in_thread: r.reply_in_thread })),
      [
        { message_id: "om_anchor_text", reply_in_thread: true },
        { message_id: "om_anchor_media", reply_in_thread: true },
      ],
    );
    await second.adapter.stop();

    // 4) 验证 THREAD_ROOTS_CAP = 500 上限裁剪
    const oversizedRoots: Record<string, string> = {};
    for (let i = 0; i < 505; i += 1) {
      oversizedRoots[`omt_cap_${i}`] = `om_cap_root_${i}`;
    }
    await writeFile(
      statePath(dataDir),
      JSON.stringify({ version: 1, seen: [], own: [], reactions: {}, threadRoots: oversizedRoots }),
      "utf8",
    );
    const capped = await createHarness({ dataDir });
    await capped.adapter.start();
    await capped.adapter.sendText({
      chatId: "oc_group1",
      threadId: "omt_cap_505",
      replyToId: "om_cap_root_505",
      text: "触发上限淘汰",
    });
    const afterCap = JSON.parse(await readFile(statePath(dataDir), "utf8")) as {
      threadRoots: Record<string, string>;
    };
    const keys = Object.keys(afterCap.threadRoots);
    assert.equal(keys.length, 500);
    assert.equal(afterCap.threadRoots.omt_cap_0, undefined);
    assert.equal(afterCap.threadRoots.omt_cap_5, undefined);
    assert.equal(afterCap.threadRoots.omt_cap_6, "om_cap_root_6");
    assert.equal(afterCap.threadRoots.omt_cap_505, "om_cap_root_505");
    await capped.adapter.stop();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
