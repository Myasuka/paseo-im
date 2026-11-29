import type { PaseoApi } from "@getpaseo/client";
import type { Connection, Target } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import type { PaseoImTargetEntry } from "./bots-contract.ts";
import { inspectLinkedAgent, refreshLinkedAgent } from "./agents.ts";
import type { StateStore } from "./state-store.ts";

export const CONNECTION_LABEL = "im/connection";
export const CONVERSATION_LABEL = "im/conversation";

export interface PrepareResult {
  agentId: string;
  context: string;
}

/** bots-contract/v1 target 注册表快照（无契约 = 空数组）。 */
export type ContractTargets = readonly PaseoImTargetEntry[];
export type TargetSource = "binding" | "groupTarget" | "default" | "contract";

export function isGroupConversation(conversationKey: string): boolean {
  return conversationKey.startsWith("group:");
}

export function visibilityScopeOf(
  conversationKey: string,
  chatId?: string | null,
): { kind: "dm" | "group"; scope: string } {
  if (isGroupConversation(conversationKey)) {
    if (chatId) return { kind: "group", scope: `group:${chatId}` };
    const rest = conversationKey.slice("group:".length);
    if (rest.startsWith("!") || rest.startsWith("@")) {
      const threadSep = rest.indexOf(":$");
      const base = threadSep >= 0 ? rest.slice(0, threadSep) : rest;
      return { kind: "group", scope: `group:${base}` };
    }
    const colon = rest.indexOf(":");
    const base = colon >= 0 ? rest.slice(0, colon) : rest;
    return { kind: "group", scope: `group:${base}` };
  }
  return { kind: "dm", scope: "dm" };
}

export function resolveTargetWithSource(
  config: Connection,
  conversationKey: string,
  contractTargets?: ContractTargets,
): { target: Target; source: TargetSource } | null {
  const binding = (config.bindings as Record<string, Target | null>)[conversationKey];
  if (binding) return { target: binding, source: "binding" };
  if (isGroupConversation(conversationKey) && config.groupTarget) {
    return { target: config.groupTarget, source: "groupTarget" };
  }
  if (config.target) return { target: config.target, source: "default" };
  const entry = contractTargets?.[0];
  if (!entry) return null;
  return {
    target: { kind: "agent", agentId: entry.agentId, sharedHistory: true },
    source: "contract",
  };
}

/** 统一去向解析：显式会话绑定 > 群聊默认去向 > 连接默认去向 > 契约注册表回退。
 * 契约条目等效 {kind:'agent', agentId} target（不新增 target kind）；sharedHistory
 * 取 true：bots+ 主聊天按约定允许多个 IM 会话汇入同一 agent，不开共享会命中
 * 「已绑定其他 IM 会话」防护。返回 null 表示无任何去向（契约回退也不可用）。 */
export function resolveTarget(
  config: Connection,
  conversationKey: string,
  contractTargets?: ContractTargets,
): Target | null {
  return resolveTargetWithSource(config, conversationKey, contractTargets)?.target ?? null;
}

function assertVisibilityIsolation(
  config: Connection,
  state: StateStore,
  conversationKey: string,
  target: Extract<Target, { kind: "agent" }>,
  source: TargetSource,
  chatId?: string,
): void {
  const currentScope = visibilityScopeOf(conversationKey, chatId);
  if (currentScope.kind === "group" && (source === "default" || source === "contract")) {
    throw new UserFacingError(
      "出于可见性隔离，群聊不会自动接入默认已有 Paseo 聊天（避免泄露私聊或已有会话历史）。请在 Paseo → IM 路由设置中为「群聊默认去向」或该群配置独立工作区或专用聊天。",
    );
  }
  if (currentScope.kind === "group" && config.target?.kind === "agent" && config.target.agentId === target.agentId) {
    throw new UserFacingError(
      "出于可见性隔离，群聊不能绑定到与默认私聊相同的 Paseo 聊天（避免泄露私聊历史）。请为群聊配置独立工作区或专用聊天。",
    );
  }
  if (currentScope.kind === "dm" && config.groupTarget?.kind === "agent" && config.groupTarget.agentId === target.agentId) {
    throw new UserFacingError(
      "出于可见性隔离，私聊不能绑定到与群聊默认去向相同的 Paseo 聊天。请分别指定独立聊天或工作区。",
    );
  }

  const jobs = state.get().jobs;
  const chatIdForKey = (key: string): string | undefined => {
    for (const job of Object.values(jobs)) {
      if (job.conversationKey === key) return job.chatId;
    }
    return undefined;
  };

  for (const [otherKey, entry] of Object.entries(state.get().conversations)) {
    if (otherKey === conversationKey || entry.agentId !== target.agentId) continue;
    const otherScope = visibilityScopeOf(otherKey, chatIdForKey(otherKey));
    if (otherScope.kind !== currentScope.kind) {
      throw new UserFacingError(
        "出于可见性隔离，私聊与群聊不能共享同一个 Paseo 聊天（防止泄露私聊上下文）。请在路由设置中为群聊配置独立聊天或工作区。",
      );
    }
    if (currentScope.kind === "group" && otherScope.scope !== currentScope.scope) {
      throw new UserFacingError(
        "出于可见性隔离，不同群聊不能共享同一个 Paseo 聊天（防止跨群串话）。请为各群配置独立工作区或分别绑定专用聊天。",
      );
    }
    if (!target.sharedHistory) {
      throw new UserFacingError(
        "该 Paseo 聊天已绑定其他 IM 会话。如需共享历史请在路由设置中显式开启，或另选聊天。",
      );
    }
  }

  for (const [otherKey, binding] of Object.entries(config.bindings)) {
    if (otherKey === conversationKey || binding?.kind !== "agent" || binding.agentId !== target.agentId) continue;
    const otherScope = visibilityScopeOf(otherKey, chatIdForKey(otherKey));
    if (currentScope.kind === "group" && otherScope.kind === "dm") {
      throw new UserFacingError(
        "出于可见性隔离，私聊与群聊的显式绑定不能指向同一个 Paseo 聊天。请为群聊另选聊天或工作区。",
      );
    }
  }
}

/** Resolve the message destination and make sure a live agent exists for it. */
export class Router {
  private readonly daemon: () => Promise<PaseoApi>;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;
  private readonly contractTargets?: () => ContractTargets;

  constructor(
    daemon: () => Promise<PaseoApi>,
    log?: (level: "info" | "warn" | "error", message: string) => void,
    contractTargets?: () => ContractTargets,
  ) {
    this.daemon = daemon;
    this.log = log ?? (() => {});
    this.contractTargets = contractTargets;
  }

  private api(): Promise<PaseoApi> {
    return this.daemon();
  }

  targetFor(config: Connection, conversationKey: string): Target | null {
    return this.targetEntryFor(config, conversationKey)?.target ?? null;
  }

  private targetEntryFor(config: Connection, conversationKey: string): { target: Target; source: TargetSource } | null {
    const targets = this.contractTargets?.() ?? [];
    const resolved = resolveTargetWithSource(config, conversationKey, targets);
    if (resolved && resolved.source === "contract") {
      this.log(
        "info",
        `[bots-contract] 会话 ${conversationKey} 无显式去向，按契约路由到 agent ${resolved.target.kind === "agent" ? resolved.target.agentId : "未知"}。`,
      );
    }
    return resolved;
  }

  async prepare(
    config: Connection,
    state: StateStore,
    conversationKey: string,
    title: string,
    chatId?: string,
  ): Promise<PrepareResult> {
    const api = await this.api();
    const resolved = this.targetEntryFor(config, conversationKey);
    if (!resolved) {
      throw new UserFacingError("尚未配置消息去向：请在 Paseo → IM 中为该会话选择聊天或工作区。");
    }
    const { target, source } = resolved;

    if (target.kind === "agent") {
      assertVisibilityIsolation(config, state, conversationKey, target, source, chatId);
      const knownEntry = state.get().conversations[conversationKey];
      if (knownEntry?.agentId && knownEntry.agentId !== target.agentId) {
        await state.mutate((draft) => {
          delete draft.conversations[conversationKey];
        });
      }
      const check = await inspectLinkedAgent(api.agents.ref(target.agentId), target.agentId);
      if (!check.ok) {
        await state.mutate((draft) => {
          delete draft.conversations[conversationKey];
        });
        throw new UserFacingError(check.message);
      }
      await state.mutate((draft) => {
        draft.conversations[conversationKey] = {
          title: title || null,
          agentId: target.agentId,
          workspaceId: check.snapshot.agent.workspaceId ?? null,
          updatedAt: Date.now(),
        };
      });
      return { agentId: target.agentId, context: "" };
    }

    const knownEntry = state.get().conversations[conversationKey];
    const known = knownEntry?.agentId ?? null;
    let recreateSuffix = "";
    if (known && (!knownEntry?.workspaceId || knownEntry.workspaceId === target.workspaceId)) {
      const snapshot = await refreshLinkedAgent((await this.api()).agents.ref(known));
      if (snapshot && snapshot.agent?.id && !snapshot.agent.archivedAt && snapshot.agent.status !== "closed") {
        return { agentId: known, context: "" };
      }
      // 已归档/关闭：按归档时间轮换幂等键，否则幂等创建会退回同一个死 agent
      const archivedAt = snapshot?.agent?.archivedAt;
      recreateSuffix = archivedAt ? `-r${new Date(archivedAt).getTime()}` : "-r1";
      await state.mutate((draft) => {
        delete draft.conversations[conversationKey];
      });
    } else if (known) {
      await state.mutate((draft) => {
        delete draft.conversations[conversationKey];
      });
    }

    const workspace = api.workspaces.ref(target.workspaceId);
    const sourceWorkspace = await workspace.refresh();
    if (!sourceWorkspace || sourceWorkspace.archivingAt) {
      throw new UserFacingError("所选工作区不可用（可能已归档）。");
    }
    const profile = target.profile;
    const buildPayload = (idempotencyKey: string) => ({
      idempotencyKey,
      config: {
        provider: profile.provider,
        ...(profile.modeId ? { modeId: profile.modeId } : {}),
        ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
        systemPrompt: profile.systemPrompt,
      },
      labels: { [CONNECTION_LABEL]: config.id, [CONVERSATION_LABEL]: conversationKey },
      title: `${config.name} · ${title || conversationKey}`,
    });

    const isAlive = (
      snap: { agent?: { id?: string; archivedAt?: string | null; status?: string | null } } | null | undefined,
    ) => Boolean(snap?.agent?.id && !snap.agent.archivedAt && snap.agent.status !== "closed");

    // 首选幂等键创建；若 daemon 幂等返回了已归档/关闭实例，换随机键重建一次
    let agent = await workspace.agents.create(buildPayload(`im-agent-${config.id}-${conversationKey}${recreateSuffix}`));
    let created = await agent.refresh().catch(() => null);
    if (!isAlive(created)) {
      this.log("warn", `幂等创建返回了不可用实例（${agent.id.slice(0, 8)}，status=${created?.agent?.status ?? "null"}），换随机键重建`);
      const retry = await workspace.agents.create(buildPayload(`im-agent-${config.id}-${conversationKey}-g${Date.now().toString(36)}`));
      created = await retry.refresh().catch(() => null);
      if (!isAlive(created)) {
        throw new UserFacingError("无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。");
      }
      agent = retry;
    }
    const aliveId = agent.id;
    this.log("info", `会话 agent 就绪：${aliveId.slice(0, 8)} (conv=${conversationKey.slice(0, 40)})`);
    await state.mutate((draft) => {
      draft.conversations[conversationKey] = {
        title: title || null,
        agentId: aliveId,
        workspaceId: created?.agent.workspaceId ?? null,
        updatedAt: Date.now(),
      };
    });
    return { agentId: aliveId, context: "" };
  }
}

/** 改连接去向时迁移「跟随旧 agent」的会话绑定：agent→agent 整体改绑新 agent，
 * agent→workspace 解除绑定（会话回归默认去向重新派发）。不迁移手动绑到其他
 * agent 的会话——那些是用户显式的细粒度路由。 */
export function migrateConversationTargets(
  conversations: Record<string, { agentId: string | null }>,
  fromAgentId: string,
  next: Target | null,
): void {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  for (const conversation of Object.values(conversations)) {
    if (conversation.agentId !== fromAgentId) continue;
    conversation.agentId = nextAgentId;
  }
}

export function migrateBindingTargets(
  bindings: Record<string, Target>,
  fromAgentId: string,
  next: Target | null,
): Record<string, Target> {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  const migrated: Record<string, Target> = {};
  for (const [key, binding] of Object.entries(bindings)) {
    if (binding?.kind === "agent" && binding.agentId === fromAgentId) {
      // 改到 workspace 时解除旧 agent 绑定，让该会话回归默认去向。
      if (nextAgentId === null) continue;
      migrated[key] = { ...binding, agentId: nextAgentId };
      continue;
    }
    migrated[key] = binding;
  }
  return migrated;
}
