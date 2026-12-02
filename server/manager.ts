import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { Connection, Target } from "../shared/config.ts";
import { connectionSchema, emptyPolicy } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import type { ConnectionView } from "../shared/contracts.ts";
import { CHANNEL_SPECS, SECRET_KEYS } from "../shared/channels.ts";
import { CHANNEL_IDS, type ChannelId } from "../shared/model.ts";
import { imSettings, type ImSettings } from "../shared/settings.ts";
import { inspectLinkedAgent } from "./agents.ts";
import { Bridge, sanitizeErrorSummary } from "./bridge.ts";
import { BotsContractLoader } from "./bots-contract.ts";
import { connectLocalDaemon, type DaemonConnection } from "./daemon.ts";
import { DeferredRegistry } from "./deferred.ts";
import { readJson, sleep } from "./files.ts";
import { applyOwnerPairing, OwnerPairingBook } from "./owner-pairing.ts";
import type { AdapterContext, ChannelAdapter, ChannelDefinition, PairingSession } from "./channels/types.ts";
import { AgentQueue } from "./queue.ts";
import { Registry } from "./registry.ts";
import { SecretStore } from "./secret-store.ts";
import { isGroupConversation, migrateBindingTargets, resolveTargetWithSource, Router } from "./routing.ts";
import { StateStore } from "./state-store.ts";
import { CHANNEL_DEFINITIONS } from "./channels/registry.ts";
import { mapProviderChoices } from "./choices.ts";
import { dataRoot } from "./paths.ts";
import { alertWebhookConfigPath, alertWebhookConfigSchema, alertWebhookStatePath, AlertWebhookServer } from "./webhook.ts";

export interface ConnectInput {
  channel: ChannelId;
  name: string;
  fields: Record<string, string>;
}

export interface ManagerOptions {
  daemon?: () => Promise<PaseoApi>;
}

interface ActiveConnection {
  adapter: ChannelAdapter;
  bridge: Bridge;
  state: StateStore;
  startTask: Promise<void>;
}

interface PairingAttempt {
  channel: ChannelId;
  connectionId: string;
  session: PairingSession;
  expiresAt: number;
}

const pairingTtlMs = 30 * 60_000;

/** Owns the plugin lifetime: registry, daemon link, per-connection adapters and
 * bridges, pairing attempts, and the RPC surface consumed by the client. */
export class Manager {
  readonly registry: Registry;
  readonly secrets: SecretStore;
  /** owner 配对码账本（进程内存；明文码不落盘）。 */
  readonly pairingBook = new OwnerPairingBook();
  private readonly active = new Map<string, ActiveConnection>();
  private readonly activating = new Map<string, Promise<void>>();
  private readonly attempts = new Map<string, PairingAttempt>();
  private readonly errors = new Map<string, string>();
  private readonly ready = new Set<string>();
  private readonly queue = new AgentQueue();
  private readonly controller = new AbortController();
  private readonly deferred: DeferredRegistry;
  private readonly botsContract: BotsContractLoader;
  private readonly injectedDaemon?: () => Promise<PaseoApi>;
  private alertWebhook: AlertWebhookServer | null = null;
  private daemonConnection: DaemonConnection | null = null;
  private daemonPromise: Promise<PaseoApi> | null = null;
  private readSettings: () => Promise<ImSettings> = async () => imSettings.schema.parse({});

  readonly home: string;
  readonly root: string;

  constructor(home: string = process.env.PASEO_HOME || "", root: string = dataRoot, options?: ManagerOptions) {
    this.home = home;
    this.root = root;
    this.injectedDaemon = options?.daemon;
    this.registry = new Registry(join(root, "connections.json"));
    this.secrets = new SecretStore(join(root, "secrets"));
    this.deferred = new DeferredRegistry({
      sweep: (jobId) => this.sweepDeferred(jobId),
      intervalMs: 60_000,
    });
    this.botsContract = new BotsContractLoader({
      home,
      log: (level, message) => console[level === "info" ? "log" : level](`[paseo-im bots-contract] ${message}`),
    });
  }

  private connectionDir(id: string): string {
    return join(this.root, "connections", id);
  }

  setSettingsReader(read: () => Promise<ImSettings>): void {
    this.readSettings = read;
  }

  private makeLogger(connection: Connection): (level: "info" | "warn" | "error", message: string) => void {
    return (level, message) =>
      console[level === "info" ? "log" : level](`[paseo-im ${connection.channel}/${connection.name}] ${message}`);
  }

  settings(): Promise<ImSettings> {
    return this.readSettings();
  }

  start(): void {
    void this.run();
  }

  private async run(): Promise<void> {
    await this.botsContract.start();
    await this.registry.load();
    await this.startAlertWebhook().catch((error) => {
      console.error(`[paseo-im alert-webhook] 启动失败：${(error as Error).message}`);
    });
    for (const connection of this.registry.list()) {
      if (connection.enabled) {
        void this.activate(connection).catch((error) => {
          console.error(`[paseo-im ${connection.channel}/${connection.name}] 启动失败：${(error as Error).message}`);
        });
      }
    }
  }

  private async startAlertWebhook(): Promise<void> {
    const config = await readJson(alertWebhookConfigPath(this.root), alertWebhookConfigSchema.parse).catch(() => undefined);
    if (!config?.enabled || !config.token) return;
    const server = new AlertWebhookServer({
      port: config.port,
      token: config.token,
      defaultAgentId: config.defaultAgentId,
      statePath: alertWebhookStatePath(this.root),
      daemon: () => this.daemon(),
      log: (level, message) => console[level === "info" ? "log" : level](message),
    });
    await server.start();
    this.alertWebhook = server;
  }

  async stop(): Promise<void> {
    this.controller.abort();
    this.deferred.stop();
    await Promise.allSettled([...this.activating.values()]);
    await this.alertWebhook?.stop().catch(() => {});
    this.alertWebhook = null;
    await this.botsContract.stop().catch(() => {});
    for (const attempt of this.attempts.values()) await attempt.session.stop().catch(() => {});
    this.attempts.clear();
    this.pairingBook.clear();
    for (const id of [...this.active.keys()]) await this.deactivate(id).catch(() => {});
    await this.daemonConnection?.close().catch(() => {});
    this.daemonConnection = null;
    this.daemonPromise = null;
  }

  /** Bounded retry; RPCs and dispatches await this same promise. */
  daemon(): Promise<PaseoApi> {
    if (this.injectedDaemon) {
      return this.injectedDaemon();
    }
    if (!this.daemonPromise) {
      this.daemonPromise = this.connectDaemon();
    }
    return this.daemonPromise;
  }

  /** Call a sibling plugin RPC via the local Paseo daemon connection. */
  async invokePluginRpc<T = unknown>(pluginId: string, method: string, input: unknown): Promise<T> {
    await this.daemon();
    if (!this.daemonConnection) {
      throw new UserFacingError("本地 Paseo daemon 连接未建立，无法调用插件 RPC。");
    }
    return this.daemonConnection.invokePluginRpc<T>(pluginId, method, input);
  }

  /** Single-shot non-blocking daemon probe used by status views (`list()`). */
  private async tryDaemonApi(): Promise<PaseoApi | null> {
    if (this.injectedDaemon) {
      return this.injectedDaemon().catch(() => null);
    }
    if (this.daemonConnection) return this.daemonConnection.api;
    const home = this.home || process.env.PASEO_HOME || "";
    if (!home) return null;
    try {
      this.daemonConnection = await connectLocalDaemon(home);
      this.daemonPromise = Promise.resolve(this.daemonConnection.api);
      return this.daemonConnection.api;
    } catch {
      return null;
    }
  }

  private async connectDaemon(): Promise<PaseoApi> {
    const home = this.home || process.env.PASEO_HOME || "";
    const deadline = Date.now() + 60_000;
    let lastError: Error | null = null;
    while (!this.controller.signal.aborted && Date.now() < deadline) {
      try {
        this.daemonConnection = await connectLocalDaemon(home);
        return this.daemonConnection.api;
      } catch (error) {
        lastError = error as Error;
        await sleep(5000, this.controller.signal).catch(() => {
          throw new UserFacingError("插件正在停止，无法连接本地 Paseo daemon。");
        });
      }
    }
    this.daemonPromise = null;
    throw new UserFacingError(`无法连接本地 Paseo daemon：${lastError?.message ?? "超时"}`);
  }

  private definition(channel: ChannelId): ChannelDefinition {
    const definition = CHANNEL_DEFINITIONS[channel];
    if (!definition) throw new UserFacingError(`未实现的渠道：${channel}`);
    return definition;
  }

  /** 同渠道同名多实例会竞速同一渠道会话（如双 Telegram long-poll 触发 409、
   * 双写同一凭据目录）。注册与启动时显式报错，不静默放行。 */
  private assertNoDuplicateChannelInstance(channel: ChannelId, name: string, selfId: string | null): void {
    const clash = this.registry
      .list()
      .find((entry) => entry.enabled && entry.id !== selfId && entry.channel === channel && entry.name === name);
    if (clash) {
      throw new UserFacingError(
        `已存在同渠道同名的启用连接「${clash.name}」（${clash.id.slice(0, 8)}）；同渠道同名多实例会竞速同一渠道会话，请先改名或停用原连接。`,
      );
    }
  }

  async connect(input: ConnectInput): Promise<{ id: string; detail: string | null }> {
    const definition = this.definition(input.channel);
    definition.checkPlatform?.();
    this.assertNoDuplicateChannelInstance(input.channel, input.name, null);
    const configured = definition.configure(input.fields);
    const candidate = {
      id: randomUUID(),
      channel: input.channel,
      name: input.name,
      enabled: true,
      target: null,
      policy: emptyPolicy(),
      bindings: {},
      revision: 0,
      ...configured.config,
    };
    const connection = connectionSchema.parse(candidate) as Connection;
    await this.registry.add(connection);
    await this.secrets.write(connection.id, configured.secrets);
    if (connection.enabled) {
      void this.activate(connection).catch(() => {});
    }
    return { id: connection.id, detail: null };
  }

  async save(input: {
    id: string;
    revision: number;
    name?: string;
    enabled?: boolean;
    target?: Connection["target"];
    groupTarget?: Connection["groupTarget"];
    bindings?: Record<string, Target>;
    policy?: Connection["policy"];
    secrets?: Record<string, string>;
  }): Promise<{ connection: Connection }> {
    const current = this.registry.get(input.id);
    if (!current) throw new UserFacingError("连接不存在。");
    const next = connectionSchema.parse({
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.groupTarget !== undefined ? { groupTarget: input.groupTarget } : {}),
      ...(input.bindings !== undefined ? { bindings: input.bindings } : {}),
      ...(input.policy !== undefined ? { policy: input.policy } : {}),
      revision: input.revision,
    }) as Connection;
    // 显式保存去向时，把会话级绑定整体对齐 routing 期望值（bindings[key] ?? groupTarget ?? target）：
    // 1) 跟随旧 agent 的绑定随 target 迁移/解除；2) 历史漂移绑定（改 target 前遗留）
    // 一次性矫正。否则 conversations[key].agentId 只要旧 agent 活着就永远压过新
    // target，出现「改了新对话去向、消息仍进旧 agent」。
    const previousAgent = current.target?.kind === "agent" ? current.target.agentId : null;
    const nextAgent = next.target?.kind === "agent" ? next.target.agentId : null;
    const previousGroupAgent = current.groupTarget?.kind === "agent" ? current.groupTarget.agentId : null;
    const nextGroupAgent = next.groupTarget?.kind === "agent" ? next.groupTarget.agentId : null;
    if (input.target !== undefined && previousAgent && previousAgent !== nextAgent) {
      next.bindings = migrateBindingTargets(next.bindings, previousAgent, next.target);
    }
    if (input.groupTarget !== undefined && previousGroupAgent && previousGroupAgent !== nextGroupAgent) {
      next.bindings = migrateBindingTargets(next.bindings, previousGroupAgent, next.groupTarget ?? null);
    }
    const saved = await this.registry.replace(next);

    let secretsUpdated = false;
    if (input.secrets) {
      const allowed = SECRET_KEYS[saved.channel];
      const patch: Record<string, string> = {};
      for (const key of allowed) {
        const value = input.secrets[key]?.trim();
        if (value) patch[key] = value;
      }
      if (Object.keys(patch).length > 0) {
        await this.secrets.merge(saved.id, patch);
        secretsUpdated = true;
      }
    }

    if (input.target !== undefined || input.groupTarget !== undefined || input.bindings !== undefined) {
      // 必须优先改写运行中 bridge 持有的同一个 StateStore 实例：独立实例只写盘，
      // 会被内存态的下一次 mutate 覆盖回去（绑定回滚复发）。
      const live = this.active.get(saved.id);
      let state = live?.state;
      if (!state) {
        state = new StateStore(saved.id, this.connectionDir(saved.id));
        await state.load();
      }
      await state.mutate((draft) => {
        for (const [key, conversation] of Object.entries(draft.conversations)) {
          const resolved = resolveTargetWithSource(saved, key);
          if (resolved?.target.kind === "agent") {
            conversation.agentId =
              isGroupConversation(key) && resolved.source === "default" ? null : resolved.target.agentId;
          } else if (resolved?.target.kind === "workspace") {
            if (
              conversation.agentId === previousAgent ||
              conversation.agentId === previousGroupAgent ||
              (conversation.workspaceId && conversation.workspaceId !== resolved.target.workspaceId)
            ) {
              conversation.agentId = null;
            }
          } else {
            conversation.agentId = null;
          }
        }
      });
    }
    const entry = this.active.get(saved.id);
    if (saved.enabled && (!entry || secretsUpdated)) {
      void this.activate(saved).catch(() => {});
    } else if (!saved.enabled && entry) {
      await this.deactivate(saved.id);
    }
    return { connection: saved };
  }

  async disconnect(id: string): Promise<{ removed: boolean }> {
    await this.deactivate(id).catch(() => {});
    const removed = await this.registry.remove(id);
    await this.secrets.remove(id);
    if (removed) {
      await rm(this.connectionDir(id), { recursive: true, force: true }).catch(() => {});
      this.errors.delete(id);
      this.ready.delete(id);
    }
    return { removed };
  }

  async revoke(id: string, chatId: string): Promise<{ revoked: boolean }> {
    const state = this.active.get(id)?.state;
    if (!state) return { revoked: false };
    await state.mutate((draft) => {
      delete draft.groups[chatId];
    });
    await this.registry.mutate(id, (entry) => ({
      ...entry,
      bindings: Object.fromEntries(
        Object.entries(entry.bindings).filter(([key]) => key !== chatId && !key.includes(`:${chatId}`)),
      ),
    }) as Connection);
    await this.active.get(id)?.adapter.leaveChat?.(chatId).catch(() => {});
    return { revoked: true };
  }

  async review(id: string, chatId: string, approve: boolean): Promise<{ approved: boolean }> {
    const state = this.active.get(id)?.state;
    if (!state) throw new UserFacingError("连接未运行，无法审批。");
    const pending = state.get().pendingGroups[chatId];
    if (!pending) return { approved: false };
    await state.mutate((draft) => {
      delete draft.pendingGroups[chatId];
      if (approve) draft.groups[chatId] = pending;
    });
    if (!approve) {
      await this.active.get(id)?.adapter.leaveChat?.(chatId).catch(() => {});
    }
    return { approved: approve };
  }

  async pairingStart(channel: ChannelId, connectionId?: string, mode?: "qr" | "owner"): Promise<{ attemptId: string; code?: string }> {
    const definition = this.definition(channel);
    // owner 配对：无扫码会话的渠道（或显式 mode="owner"）走配对码路径——连接必须
    // 已启用运行（配对回执要经本连接的渠道发回），绑定经 bridge 拦截写入 state。
    if (mode !== "qr" && (mode === "owner" || !definition.pairing)) {
      return this.ownerPairingStart(channel, connectionId);
    }
    let connection: Connection;
    if (connectionId) {
      const existing = this.registry.get(connectionId);
      if (!existing || existing.channel !== channel) throw new UserFacingError("连接不存在或渠道不匹配。");
      connection = existing;
      // 配对会话与运行中的适配器会为同一连接各起一条 socket，竞写同一 auth
      // 目录（WhatsApp 凭据文件会被双写损坏）。重新配对已启用的连接前先停用；
      // 配对成功后 pairingPoll 会 activate 重新拉起。
      if (existing.enabled && this.active.has(existing.id)) {
        await this.deactivate(existing.id);
      }
    } else {
      // 重复点击「扫码配对」会反复自动建连接：复用最近一条仅由配对自动创建的孤儿
      // 连接（未启用、无去向、无凭据），避免渠道列表堆积「XX 配对」僵尸行。
      const orphan = [...this.registry.list()]
        .reverse()
        .find((entry) => entry.channel === channel && !entry.enabled && entry.target === null);
      if (orphan && !(await this.secrets.read(orphan.id))) {
        connection = orphan;
      } else {
        const created = connectionSchema.parse({
          id: randomUUID(),
          channel,
          name: `${CHANNEL_SPECS[channel].title} 配对`,
          enabled: false,
          target: null,
          policy: emptyPolicy(),
          bindings: {},
          revision: 0,
        }) as Connection;
        await this.registry.add(created);
        connection = created;
      }
    }
    definition.checkPlatform?.();
    const attemptId = randomUUID().replace(/-/g, "").slice(0, 24);
    const session = definition.pairing?.(connection.id, this.connectionDir(connection.id));
    if (!session) throw new UserFacingError("该渠道无需扫码配对，请直接填写凭据。");
    await session.start();
    this.attempts.set(attemptId, {
      channel,
      connectionId: connection.id,
      session,
      expiresAt: Date.now() + pairingTtlMs,
    });
    return { attemptId };
  }

  /** owner 配对发码：目标连接必须已启用运行（无运行中的 bridge 就收不到「配对 <code>」）。
   *  不带 connectionId 时要求该渠道恰有一条启用连接，多连接须显式指定。 */
  private async ownerPairingStart(channel: ChannelId, connectionId?: string): Promise<{ attemptId: string; code: string }> {
    let target: Connection;
    if (connectionId) {
      const existing = this.registry.get(connectionId);
      if (!existing || existing.channel !== channel) throw new UserFacingError("连接不存在或渠道不匹配。");
      target = existing;
    } else {
      const enabled = this.registry.list().filter((entry) => entry.channel === channel && entry.enabled);
      if (enabled.length === 0) throw new UserFacingError("该渠道暂无已启用的连接，请先填写凭据连接。");
      if (enabled.length > 1) throw new UserFacingError("该渠道有多个连接，请指定 connectionId 后再配对。");
      target = enabled[0]!;
    }
    if (!this.active.has(target.id)) throw new UserFacingError("连接未在运行，请先启用连接再配对。");
    return this.pairingBook.start(target.id);
  }

  async pairingPoll(attemptId: string): Promise<{
    status: "pending" | "scanned" | "ok" | "expired" | "failed" | "none";
    qrDataUrl?: string;
    detail?: string | null;
    connectionId?: string;
    ownerId?: string;
  }> {
    // owner 配对确认：绑定落盘（hash=发码时的 nonce）即 ok；不进扫码 configure/activate 路径。
    const ownerAttempt = this.pairingBook.attempt(attemptId);
    if (ownerAttempt) {
      const pairing = this.active.get(ownerAttempt.connectionId)?.state.get().ownerPairing ?? null;
      const outcome = this.pairingBook.poll(attemptId, pairing);
      if (outcome.status === "ok") {
        return { status: "ok", ownerId: outcome.ownerId, connectionId: ownerAttempt.connectionId };
      }
      return outcome;
    }
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return { status: "expired", detail: "配对会话不存在或已失效，请重新发起。" };
    if (Date.now() > attempt.expiresAt) {
      await attempt.session.stop().catch(() => {});
      this.attempts.delete(attemptId);
      return { status: "expired" };
    }
    const status = await attempt.session.poll();
    if (status.status === "ok") {
      const definition = this.definition(attempt.channel);
      const configured = definition.configure(status.fields);
      const current = this.registry.get(attempt.connectionId);
      if (current) {
        const next = connectionSchema.parse({ ...current, ...configured.config, enabled: true }) as Connection;
        await this.registry.replace({ ...next, revision: next.revision }).catch(async () => {
          await this.registry.mutate(current.id, (entry) => ({ ...entry, ...configured.config } as Connection));
        });
        await this.secrets.merge(current.id, configured.secrets);
        await this.activate(next).catch(() => {});
      }
      this.attempts.delete(attemptId);
      return { status: "ok", connectionId: attempt.connectionId, detail: status.detail ?? null };
    }
    if (status.status === "failed") {
      this.attempts.delete(attemptId);
      return { status: "failed", detail: status.detail };
    }
    if (status.status === "expired") return { status: "expired" };
    if (status.status === "scanned") return { status: "scanned" };
    return { status: "pending", qrDataUrl: status.qrDataUrl, detail: status.detail ?? null };
  }

  async test(id: string): Promise<{ ok: boolean; detail: string | null }> {
    const connection = this.registry.get(id);
    if (!connection) throw new UserFacingError("连接不存在。");
    let entry = this.active.get(id);
    if (!entry) {
      if (!connection.enabled) throw new UserFacingError("连接已停用，请先启用后再测试。");
      await this.activate(connection);
      entry = this.active.get(id);
      if (!entry) throw new UserFacingError("连接启动失败，请查看错误信息。");
      await entry.startTask.catch(() => {});
    }
    const adapterResult = !entry.adapter.testConnection
      ? { ok: this.ready.has(id), detail: this.errors.get(id) ?? null }
      : await entry.adapter.testConnection();
    const api = await this.tryDaemonApi();
    const targetIssues = api ? await this.inspectConnectionTargets(connection, api) : null;
    if (targetIssues?.notice) {
      return {
        ok: false,
        detail: adapterResult.detail ? `${adapterResult.detail}；${targetIssues.notice}` : targetIssues.notice,
      };
    }
    return { ok: adapterResult.ok, detail: adapterResult.detail ?? null };
  }

  private activate(connection: Connection): Promise<void> {
    const task = this.activateOnce(connection).finally(() => {
      if (this.activating.get(connection.id) === task) {
        this.activating.delete(connection.id);
      }
    });
    this.activating.set(connection.id, task);
    return task;
  }

  private async activateOnce(connection: Connection): Promise<void> {
    if (this.controller.signal.aborted) return;
    await this.deactivate(connection.id).catch(() => {});
    if (this.controller.signal.aborted) return;
    this.assertNoDuplicateChannelInstance(connection.channel, connection.name, connection.id);
    const definition = this.definition(connection.channel);
    definition.checkPlatform?.();
    const connDir = this.connectionDir(connection.id);
    const state = new StateStore(connection.id, connDir);
    await state.load();
    const secrets = (await this.secrets.read(connection.id)) ?? {};
    if (this.controller.signal.aborted) return;
    let adapter: ChannelAdapter | null = null;
    const bridge = new Bridge(
      {
        connectionId: connection.id,
        config: () => this.registry.get(connection.id) ?? connection,
        adapter: () => {
          if (!adapter) throw new UserFacingError("适配器尚未就绪。");
          return adapter;
        },
        state,
        queue: this.queue,
        daemon: () => this.daemon(),
        settings: () => this.settings(),
        deferred: { track: (id) => this.deferred.track(id), resolve: (id) => this.deferred.resolve(id) },
        signal: this.controller.signal,
        log: (level, message) =>
          console[level === "info" ? "log" : level](`[paseo-im ${connection.channel}/${connection.name}] ${message}`),
        contractTargets: () => this.botsContract.all,
        home: this.home || process.env.PASEO_HOME || undefined,
        dataDir: connDir,
        sharedDataDir: this.root,
        pluginRpc: (pluginId, method, input) => this.invokePluginRpc(pluginId, method, input),
        tryOwnerPairing: (senderId, chatId, code) =>
          applyOwnerPairing({ book: this.pairingBook, state, connectionId: connection.id, senderId, chatId, code }),
      },
      new Router(() => this.daemon(), this.makeLogger(connection), () => this.botsContract.all),
    );
    // outbox 轮询与 paseo-bots 定时巡检结果投递（15s；signal 随连接中止清理）。
    bridge.startOutboxPolling(15_000);
    const context: AdapterContext = {
      connectionId: connection.id,
      config: connection,
      secrets,
      dataDir: connDir,
      mediaDir: join(connDir, "media"),
      signal: this.controller.signal,
      settings: () => this.settings(),
      log: (level, message) =>
        console[level === "info" ? "log" : level](`[paseo-im ${connection.channel}/${connection.name}] ${message}`),
      onMessage: (message) => {
        void bridge.handle(message).catch((error) => {
          console.error(`[paseo-im ${connection.channel}] 处理消息失败：${(error as Error).message}`);
        });
      },
      onGroups: (events) => void this.onGroupEvents(connection.id, events),
      onError: (error) => {
        this.errors.set(connection.id, error.message);
        this.ready.delete(connection.id);
        console.error(`[paseo-im ${connection.channel}/${connection.name}] ${error.message}`);
      },
      updateConfig: async (fields) => {
        await this.registry.mutate(connection.id, (entry) => ({ ...entry, ...fields }) as Connection);
      },
    };
    adapter = definition.create(context);
    const entry: ActiveConnection = { adapter, bridge, state, startTask: Promise.resolve() };
    this.active.set(connection.id, entry);
    const readyGate = Promise.withResolvers<void>();
    readyGate.promise.catch(() => {});
    this.resumeOrphanJobs(connection, entry, readyGate.promise);
    entry.startTask = adapter
      .start()
      .then(() => {
        this.ready.add(connection.id);
        this.errors.delete(connection.id);
        readyGate.resolve();
      })
      .catch((error) => {
        readyGate.reject(error);
        this.errors.set(connection.id, (error as Error).message);
        this.ready.delete(connection.id);
        console.error(`[paseo-im ${connection.channel}/${connection.name}] 启动失败：${(error as Error).message}`);
      });
  }

  /** A plugin reload kills in-flight reply waiters AND queued pipeline steps
   * (deliver's catch skips failure-marking on abort), freezing jobs at
   * delivery=null with dispatch null/sending/sent. Enqueued before
   * adapter.start so recovered jobs hold the head of the conversation queue,
   * while awaiting waitUntilReady inside deliver ensures the adapter client is
   * initialized before adding reactions or starting progress streams. */
  private resumeOrphanJobs(
    connection: Connection,
    entry: ActiveConnection,
    waitUntilReady: Promise<void>,
  ): void {
    const orphans = entry.state.resumableJobs();
    if (!orphans.length) return;
    console.log(`[paseo-im ${connection.channel}/${connection.name}] 恢复 ${orphans.length} 条中断的在途回复。`);
    for (const job of orphans) {
      if (job.deadlineAt !== null && job.dispatch === "sent") {
        this.deferred.track(job.messageId);
        continue;
      }
      void entry.bridge.rerunQueued(job.messageId, waitUntilReady).catch((error) => {
        console.error(`[paseo-im ${connection.channel}/${connection.name}] 恢复失败（${job.messageId}）：${(error as Error).message}`);
      });
    }
  }

  private async deactivate(id: string): Promise<void> {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    this.ready.delete(id);
    await entry.adapter.stop().catch(() => {});
    // adapter 停止后再排空写链：调用方（manager.stop/重载/测试清理）随后才可
    // 安全删除数据目录，同时避免重载截断最后一次 updateJob 持久化。
    await entry.state.drain().catch(() => {});
    await entry.startTask.catch(() => {});
  }

  private async onGroupEvents(connectionId: string, events: { chatId: string; title?: string; added: boolean }[]): Promise<void> {
    const connection = this.registry.get(connectionId);
    const state = this.active.get(connectionId)?.state;
    if (!connection || !state) return;
    const admission = connection.policy.groupAdmission;
    await state.mutate((draft) => {
      for (const event of events) {
        if (!event.added) {
          delete draft.groups[event.chatId];
          delete draft.pendingGroups[event.chatId];
          continue;
        }
        if (admission === "everyone") {
          draft.groups[event.chatId] = { title: event.title ?? null };
        } else if (!draft.groups[event.chatId]) {
          draft.pendingGroups[event.chatId] = { title: event.title ?? null };
        }
      }
    });
  }

  private async sweepDeferred(jobId: string): Promise<boolean> {
    for (const [id, entry] of this.active.entries()) {
      const job = entry.state.job(jobId);
      if (!job) continue;
      if (job.delivery === "done") return true;
      if (!this.ready.has(id)) return false;
      if (job.deadlineAt && Date.now() < job.deadlineAt) return false;
      return entry.bridge.resumeDeferred(jobId);
    }
    return true;
  }

  async onPermissionResolved(agentId: string, requestId: string): Promise<void> {
    for (const entry of this.active.values()) {
      await entry.bridge.onPermissionResolved(agentId, requestId).catch(() => {});
    }
  }

  async onAgentTurnAfter(agentId: string, turnId: string | null, outcome: { kind: string }): Promise<void> {
    if (!turnId || outcome.kind !== "completed") return;
    for (const [id, entry] of this.active.entries()) {
      if (!this.ready.has(id)) continue;
      await entry.bridge.onAutonomousTurnCompleted(agentId, turnId).catch((error: unknown) => {
        const conn = this.registry.get(id);
        const scope = conn ? `${conn.channel}/${conn.name}` : id;
        const sanitized = sanitizeErrorSummary(error, "未知异常");
        console.warn(`[paseo-im ${scope}] 自发回合完成回调处理异常（agentId=${agentId}, turnId=${turnId}）：${sanitized}`);
      });
    }
  }

  private async inspectConnectionTargets(
    connection: Connection,
    api: PaseoApi,
    cache: Map<string, string | null> = new Map(),
  ): Promise<{ invalidAgents: Set<string>; notice: string | null }> {
    const refs: { scope: string; agentId: string }[] = [];
    if (connection.target?.kind === "agent") {
      refs.push({ scope: "默认去向", agentId: connection.target.agentId });
    }
    if (connection.groupTarget?.kind === "agent") {
      refs.push({ scope: "群聊默认去向", agentId: connection.groupTarget.agentId });
    }
    for (const [key, binding] of Object.entries(connection.bindings)) {
      if (binding?.kind === "agent") {
        refs.push({ scope: key, agentId: binding.agentId });
      }
    }
    const invalidAgents = new Set<string>();
    const notices: string[] = [];
    const seenIds = new Set(refs.map((ref) => ref.agentId));
    await Promise.all(
      [...seenIds].map(async (agentId) => {
        if (cache.has(agentId)) return;
        try {
          const check = await inspectLinkedAgent(api.agents.ref(agentId), agentId);
          cache.set(agentId, check.ok ? null : check.message);
        } catch {
          // Daemon connection hiccup should not falsely mark a live agent invalid.
          cache.set(agentId, null);
        }
      }),
    );
    for (const ref of refs) {
      const issue = cache.get(ref.agentId);
      if (issue) {
        invalidAgents.add(ref.agentId);
        notices.push(`${ref.scope}：${issue}`);
      }
    }
    return { invalidAgents, notice: notices.length ? notices.join("；") : null };
  }

  async list(): Promise<{ channels: { channel: ChannelId; connections: ConnectionView[] }[] }> {
    const views: Partial<Record<ChannelId, ConnectionView[]>> = {};
    const connections = this.registry.list();
    const needsAgentCheck = connections.some(
      (conn) =>
        conn.target?.kind === "agent" ||
        conn.groupTarget?.kind === "agent" ||
        Object.values(conn.bindings).some((binding) => binding?.kind === "agent"),
    );
    const api = needsAgentCheck ? await this.tryDaemonApi() : null;
    const agentCheckCache = new Map<string, string | null>();
    for (const connection of connections) {
      const entry = this.active.get(connection.id);
      let state = entry?.state ?? null;
      if (!state) {
        const diskState = new StateStore(connection.id, this.connectionDir(connection.id));
        await diskState.load().catch(() => {});
        if (Object.keys(diskState.get().conversations).length > 0) {
          state = diskState;
        }
      }
      const targetHealth = api ? await this.inspectConnectionTargets(connection, api, agentCheckCache) : null;
      const jobs = state?.get().jobs ?? {};
      const conversations = Object.entries(state?.get().conversations ?? {})
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, 50)
        .map(([key, value]) => ({
          key,
          title: value.title,
          agentId: value.agentId,
          workspaceId: value.workspaceId,
          current: false,
          active: Boolean(entry && value.agentId && !targetHealth?.invalidAgents.has(value.agentId)),
        }));
      const groups = Object.entries(state?.get().groups ?? {}).map(([id, value]) => ({ id, title: value.title }));
      const pendingGroups = Object.entries(state?.get().pendingGroups ?? {}).map(([id, value]) => ({
        id,
        title: value.title,
      }));
      const combinedError = [this.errors.get(connection.id), targetHealth?.notice].filter(Boolean).join("；") || null;
      const view: ConnectionView = {
        config: connection,
        running: Boolean(entry) && this.ready.has(connection.id),
        lastError: combinedError,
        ready: this.ready.has(connection.id),
        queued: Object.values(jobs).filter((job) => !job.delivery && !job.failure).length,
        ownerPaired: true,
        conversations,
        groups,
        pendingGroups,
      };
      (views[connection.channel] ??= []).push(view);
    }
    return {
      channels: CHANNEL_IDS.map((channel) => ({
        channel,
        connections: views[channel] ?? [],
      })),
    };
  }

  async choices(): Promise<{
    agents: { id: string; title: string }[];
    workspaces: { id: string; name: string }[];
    providers: {
      id: string;
      label: string;
      models: { id: string; label: string; modes: { id: string; label: string }[]; thinking: { id: string; label: string }[] }[];
    }[];
  }> {
    const api = await this.daemon();
    const [agentList, workspaceList, providerSnapshot] = await Promise.all([
      api.agents.list().catch(() => null),
      api.workspaces.list().catch(() => null),
      api.providers.snapshot().catch(() => null),
    ]);
    const agentEntries = agentList?.entries ?? [];
    const workspaceEntries = workspaceList?.entries ?? [];
    const providerEntries = (providerSnapshot as { entries?: unknown[] } | null)?.entries ?? [];
    const mappedProviders = mapProviderChoices(providerEntries);
    return {
      agents: agentEntries.flatMap((entry) => {
        const agent = (entry as {
          agent: { id: string; title?: string | null; archivedAt?: string | null; background?: boolean };
        }).agent;
        if (agent.archivedAt || agent.background) return [];
        return [{ id: agent.id, title: agent.title ?? agent.id }];
      }),
      workspaces: workspaceEntries.map((entry) => {
        const workspace = entry as { id: string; name?: string | null };
        return { id: workspace.id, name: workspace.name ?? workspace.id };
      }),
      providers: mappedProviders,
    };
  }
}


