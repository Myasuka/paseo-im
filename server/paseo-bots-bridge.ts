/** Bridge helpers between paseo-im (Feishu) and paseo-bots:
 *  1) Surface pending bot proposals and confirm/dismiss them via RPC right from IM;
 *  2) Poll completed routine runs and deliver results back to bound IM chats;
 *  3) Parse explicit/natural stop commands for fast in-flight interruption. */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { Connection } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { WriteChain } from "./files.ts";
import type { StateStore } from "./state-store.ts";

export type PluginRpcCaller = <T = unknown>(pluginId: string, method: string, input: unknown) => Promise<T>;

export type BotSchedule =
  | { kind: "once"; at: string }
  | { kind: "cron"; expression: string; timeZone?: string }
  | { kind: "every"; interval: number; unit: "minutes" | "hours" | "days"; startAt?: string; anchor?: string };

export interface BotRoutineProposalData {
  name: string;
  prompt: string;
  schedule: BotSchedule;
  resultsChatId?: string | null;
}

export interface BotSkillProposalData {
  name?: string;
  id?: string;
  description?: string;
  source?: string;
}

export interface BotChangeItem {
  type: string;
  [key: string]: unknown;
}

export interface BotChangesProposalData {
  title?: string;
  summary?: string;
  changes?: BotChangeItem[];
}

export interface BotProposal {
  id: string;
  botId: string;
  agentId: string;
  status: "pending" | "accepted" | "dismissed";
  createdAt: string;
  resolvedAt?: string | null;
  kind: "routine" | "skill" | "changes";
  data: BotRoutineProposalData | BotSkillProposalData | BotChangesProposalData;
}

export interface BotRoutineConfig {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  schedule: BotSchedule;
  resultsChatId: string | null;
  createdAt: string;
}

export interface BotConfigRecord {
  id: string;
  name: string;
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  soul?: string;
  skillIds?: string[];
  routines?: BotRoutineConfig[];
  updatedAt?: string;
  [key: string]: unknown;
}

export interface BotSettingsValues {
  bots: BotConfigRecord[];
  library?: {
    skills?: {
      id: string;
      description: string;
      source: string;
      enabled: boolean;
      reviewedSha: string | null;
      createdAt: string;
      updatedAt: string;
    }[];
    mcpServers?: unknown[];
  };
  proposalDecisions?: { id: string; status: "accepted" | "dismissed" }[];
  [key: string]: unknown;
}

interface SettingsBotsReadResult {
  status: "ready" | "missing" | string;
  revision: string;
  values: BotSettingsValues;
}

interface PrepareProposalResult {
  proposal: BotProposal;
  skill?: {
    id: string;
    description?: string;
    source?: string;
    sha: string;
  } | null;
  expiredReceiptIds?: string[];
}

interface SettingsBotsWriteResult {
  status: "saved" | "conflict" | "invalid";
  errors?: unknown;
}

export interface RoutineRunRecord {
  id: string;
  trigger: "schedule" | "manual" | "webhook";
  scheduledFor: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "succeeded" | "failed" | "canceled" | "skipped-busy" | "skipped-missed";
  agentId: string | null;
  output: string | null;
  error: string | null;
}

interface RoutineStatusResult {
  scheduler: boolean;
  timeZone: string;
  error: string | null;
  routines: Record<string, { lastRunAt: string | null; runs: RoutineRunRecord[] }>;
}

export interface BotProposalCommand {
  action: "accept" | "dismiss";
  ids: string[];
  all: boolean;
  bare: boolean;
}

export interface StopCommand {
  kind: "slash" | "natural";
}

interface DeliveredRoutinesState {
  version: 1;
  deliveredIds: string[];
}

interface SharedDirectRoutinesState {
  version: 1;
  deliveredKeys: string[];
}

const DELIVERED_MAX_ENTRIES = 2000;
const CAS_MAX_RETRIES = 3;
const directDeliveryChains = new Map<string, WriteChain>();

function getDirectDeliveryChain(sharedDeliveredPath: string): WriteChain {
  let chain = directDeliveryChains.get(sharedDeliveredPath);
  if (!chain) {
    chain = new WriteChain();
    directDeliveryChains.set(sharedDeliveredPath, chain);
  }
  return chain;
}

async function readSharedDeliveredKeys(filePath: string): Promise<Set<string>> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SharedDirectRoutinesState> | null;
    const keys = Array.isArray(parsed?.deliveredKeys)
      ? parsed.deliveredKeys.filter((entry): entry is string => typeof entry === "string")
      : [];
    return new Set(keys);
  } catch {
    return new Set();
  }
}

function newRoutineId(): string {
  return `r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function formatBjtTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${formatted.replace(/\//g, "-")} BJT`;
}

export function describeScheduleZh(schedule: BotSchedule): string {
  if (schedule.kind === "once") {
    return `一次性 · ${formatBjtTime(schedule.at)}`;
  }
  if (schedule.kind === "cron") {
    return `定时 cron \`${schedule.expression}\`${schedule.timeZone ? ` (${schedule.timeZone})` : ""}`;
  }
  const unitLabel = schedule.unit === "minutes" ? "分钟" : schedule.unit === "hours" ? "小时" : "天";
  return `每 ${schedule.interval} ${unitLabel}`;
}

export async function readProposalsMap(home: string): Promise<Record<string, BotProposal>> {
  const filePath = join(home, "plugin-data", "paseo-bots", "proposals.json");
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    if (!Array.isArray(parsed) && Array.isArray((parsed as { proposals?: unknown }).proposals)) {
      const map: Record<string, BotProposal> = {};
      for (const item of (parsed as { proposals: unknown[] }).proposals) {
        if (item && typeof item === "object" && "id" in item && typeof (item as { id: unknown }).id === "string") {
          map[(item as BotProposal).id] = item as BotProposal;
        }
      }
      return map;
    }
    if (Array.isArray(parsed)) return {};
    const map: Record<string, BotProposal> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === "object" && "status" in value) {
        map[key] = value as BotProposal;
      }
    }
    return map;
  } catch {
    return {};
  }
}

export async function readPendingProposalsForAgent(home: string, agentId: string): Promise<BotProposal[]> {
  if (!home || !agentId) return [];
  const all = await readProposalsMap(home);
  return Object.values(all)
    .filter((proposal) => proposal && proposal.status === "pending" && proposal.agentId === agentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function describeProposalLine(proposal: BotProposal): string {
  if (proposal.kind === "routine") {
    const data = proposal.data as BotRoutineProposalData;
    return `- \`${proposal.id}\`（定时任务）：**${data.name || "未命名定时任务"}** — ${describeScheduleZh(data.schedule)}`;
  }
  if (proposal.kind === "skill") {
    const data = proposal.data as BotSkillProposalData;
    return `- \`${proposal.id}\`（技能）：**${data.name || data.id || "新技能"}**${data.description ? ` — ${data.description}` : ""}`;
  }
  const data = proposal.data as BotChangesProposalData;
  return `- \`${proposal.id}\`（配置变更）：**${data.title || "Bot 变更"}**${data.summary ? ` — ${data.summary}` : ""}`;
}

export function formatPendingProposalsSection(proposals: readonly BotProposal[]): string {
  if (!proposals.length) return "";
  const lines = proposals.map(describeProposalLine);
  const hint =
    proposals.length === 1
      ? `> 在群里直接回复 **确认**（或 **确认 \`${proposals[0]!.id}\`**）即可生效；回复 **拒绝 \`${proposals[0]!.id}\`** 取消（无需前往 Paseo 点击）。`
      : `> 在群里直接回复 **确认 \`<提案ID>\`**（或 **全部确认**）即可生效；回复 **拒绝 \`<提案ID>\`** / **全部拒绝** 取消（无需前往 Paseo 点击）。`;
  return `---\n**待确认提案（支持直接在飞书回复确认）**\n${lines.join("\n")}\n\n${hint}`;
}

export function parseBotProposalCommand(text: string): BotProposalCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const explicitAccept = /^(?:确认|同意|批准|通过|accept|approve|confirm)(?:\s+|[：:]\s*)((?:p-[a-z0-9]+)(?:[\s,，、]+p-[a-z0-9]+)*)[。！!.]?$/i.exec(
    trimmed,
  );
  if (explicitAccept) {
    const ids = explicitAccept[1]!
      .split(/[\s,，、]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { action: "accept", ids: [...new Set(ids)], all: false, bare: false };
  }

  const explicitDismiss = /^(?:拒绝|取消|驳回|dismiss|reject)(?:\s+|[：:]\s*)((?:p-[a-z0-9]+)(?:[\s,，、]+p-[a-z0-9]+)*)[。！!.]?$/i.exec(
    trimmed,
  );
  if (explicitDismiss) {
    const ids = explicitDismiss[1]!
      .split(/[\s,，、]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { action: "dismiss", ids: [...new Set(ids)], all: false, bare: false };
  }

  if (/^(?:全部确认|确认全部|全部同意|全部批准|accept\s+all|confirm\s+all|approve\s+all)[。！!.]?$/i.test(trimmed)) {
    return { action: "accept", ids: [], all: true, bare: false };
  }
  if (/^(?:全部拒绝|拒绝全部|全部取消|全部驳回|dismiss\s+all|reject\s+all)[。！!.]?$/i.test(trimmed)) {
    return { action: "dismiss", ids: [], all: true, bare: false };
  }

  if (/^(?:确认|确认提案|同意提案|批准提案|确认生效|confirm|approve)[。！!.]?$/i.test(trimmed)) {
    return { action: "accept", ids: [], all: false, bare: true };
  }
  if (/^(?:拒绝|拒绝提案|取消提案|驳回提案|dismiss|reject)[。！!.]?$/i.test(trimmed)) {
    return { action: "dismiss", ids: [], all: false, bare: true };
  }
  return null;
}

export function parseStopCommand(text: string): StopCommand | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/^\/(?:stop|cancel|abort)(?:[\s。！!.]+)?$/i.test(trimmed)) {
    return { kind: "slash" };
  }
  if (
    /^(?:(?:停止|取消|中止|打断|停下|停下来|别做了|stop|cancel|abort)(?:当前|刚才的?)?(?:任务|工作|运行|生成|操作)?|撤销刚才的?(?:工作|任务|操作)(?:[，,、].*)?)[。！!.]?$/i.test(
      trimmed,
    )
  ) {
    return { kind: "natural" };
  }
  return null;
}

function applyAcceptedChange(values: BotSettingsValues, change: BotChangeItem, now: string): void {
  const type = change.type;
  if (type === "add_routine") {
    const bot = values.bots.find((entry) => entry.id === change.bot || entry.name === change.bot);
    if (!bot) throw new UserFacingError(`未找到目标 Bot：${String(change.bot ?? "")}`);
    const routine: BotRoutineConfig = {
      id: newRoutineId(),
      name: String(change.name ?? "").trim(),
      prompt: String(change.instructions ?? "").trim(),
      enabled: true,
      schedule: change.schedule as BotSchedule,
      resultsChatId: null,
      createdAt: now,
    };
    bot.routines = [...(bot.routines ?? []), routine];
    bot.updatedAt = now;
    return;
  }
  if (type === "update_routine") {
    const bot = values.bots.find((entry) => entry.id === change.bot || entry.name === change.bot);
    if (!bot) throw new UserFacingError(`未找到目标 Bot：${String(change.bot ?? "")}`);
    const targetRef = String(change.routine ?? "");
    const routine = (bot.routines ?? []).find((entry) => entry.id === targetRef || entry.name === targetRef);
    if (!routine) throw new UserFacingError(`未找到定时任务：${targetRef}`);
    if (typeof change.name === "string") routine.name = change.name.trim();
    if (typeof change.instructions === "string") routine.prompt = change.instructions.trim();
    if (change.schedule) routine.schedule = change.schedule as BotSchedule;
    if (typeof change.enabled === "boolean") routine.enabled = change.enabled;
    bot.updatedAt = now;
    return;
  }
  if (type === "delete_routine") {
    const bot = values.bots.find((entry) => entry.id === change.bot || entry.name === change.bot);
    if (!bot) throw new UserFacingError(`未找到目标 Bot：${String(change.bot ?? "")}`);
    const targetRef = String(change.routine ?? "");
    bot.routines = (bot.routines ?? []).filter((entry) => entry.id !== targetRef && entry.name !== targetRef);
    bot.updatedAt = now;
    return;
  }
  if (type === "update_bot") {
    const bot = values.bots.find((entry) => entry.id === change.bot || entry.name === change.bot);
    if (!bot) throw new UserFacingError(`未找到目标 Bot：${String(change.bot ?? "")}`);
    if (typeof change.instructions === "string") bot.soul = change.instructions.trim();
    if (typeof change.mode === "string") bot.modeId = change.mode;
    if (typeof change.provider === "string") bot.provider = change.provider;
    if (typeof change.model === "string" || change.model === null) bot.model = change.model as string | null;
    bot.updatedAt = now;
    return;
  }
  if (type === "set_skill") {
    const skillId = String(change.skill ?? "");
    const skill = values.library?.skills?.find((entry) => entry.id === skillId);
    if (!skill) throw new UserFacingError(`未找到技能：${skillId}`);
    if (change.enabled && skill.reviewedSha === null) {
      throw new UserFacingError(`技能 ${skill.id} 尚未经过审核，请在 Paseo Skills & Tools 中完成审核。`);
    }
    skill.enabled = Boolean(change.enabled);
    skill.updatedAt = now;
    return;
  }
  throw new UserFacingError(`暂不支持在飞书直接应用该变更类型（${type}），请在 Paseo 中确认。`);
}

function applyAcceptedProposalToValues(
  values: BotSettingsValues,
  proposal: BotProposal,
  skill: PrepareProposalResult["skill"],
  now: string,
): { detail: string } {
  const bot = values.bots.find((entry) => entry.id === proposal.botId);
  if (!bot) {
    throw new UserFacingError(`提案所属的 Bot（${proposal.botId}）不存在。`);
  }

  if (proposal.kind === "routine") {
    const data = proposal.data as BotRoutineProposalData;
    const routine: BotRoutineConfig = {
      id: newRoutineId(),
      name: data.name.trim(),
      prompt: data.prompt.trim(),
      enabled: true,
      schedule: data.schedule,
      resultsChatId: data.resultsChatId ?? null,
      createdAt: now,
    };
    bot.routines = [...(bot.routines ?? []), routine];
    bot.updatedAt = now;
    return {
      detail: `已为 **${bot.name}** 启用定时任务 **${routine.name}**（\`${routine.id}\`，${describeScheduleZh(routine.schedule)}）。`,
    };
  }

  if (proposal.kind === "skill") {
    if (!skill) {
      throw new UserFacingError(`提案 \`${proposal.id}\` 缺少技能内容快照，无法应用。`);
    }
    values.library ??= {};
    values.library.skills ??= [];
    const idx = values.library.skills.findIndex((entry) => entry.id === skill.id);
    if (idx === -1) {
      values.library.skills.push({
        id: skill.id,
        description: skill.description ?? "",
        source: skill.source ?? "",
        enabled: true,
        reviewedSha: skill.sha,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      values.library.skills[idx] = {
        ...values.library.skills[idx]!,
        description: skill.description ?? values.library.skills[idx]!.description,
        source: skill.source || values.library.skills[idx]!.source,
        enabled: true,
        reviewedSha: skill.sha,
        updatedAt: now,
      };
    }
    const existingSkillIds = bot.skillIds ?? [];
    if (!existingSkillIds.includes(skill.id)) {
      bot.skillIds = [...existingSkillIds, skill.id];
    }
    bot.updatedAt = now;
    return { detail: `已为 **${bot.name}** 安装并启用技能 **${skill.id}**。` };
  }

  const data = proposal.data as BotChangesProposalData;
  const changes = Array.isArray(data.changes) ? data.changes : [];
  if (!changes.length) {
    throw new UserFacingError(`提案 \`${proposal.id}\` 不包含可应用的变更项。`);
  }
  for (const change of changes) {
    applyAcceptedChange(values, change, now);
  }
  return { detail: `已应用配置变更：**${data.title || proposal.id}**（${changes.length} 项）。` };
}

export interface AppliedProposalResult {
  status: "accepted" | "dismissed" | "already-resolved";
  proposal: BotProposal;
  message: string;
}

export async function applyBotProposalDecisionViaRpc(opts: {
  pluginRpc: PluginRpcCaller;
  proposalId: string;
  action: "accept" | "dismiss";
  now?: () => string;
}): Promise<AppliedProposalResult> {
  const { pluginRpc, proposalId, action } = opts;
  const now = opts.now ?? (() => new Date().toISOString());

  let prepared: PrepareProposalResult | null = null;
  let detailMessage = "";

  for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
    const readRes = await pluginRpc<SettingsBotsReadResult>("paseo-bots", "settings.bots.read", {});
    if (readRes.status !== "ready" || !readRes.values || !readRes.revision) {
      throw new UserFacingError("paseo-bots 设置尚未就绪，请稍后重试。");
    }

    const receiptIds = (readRes.values.proposalDecisions ?? []).map((entry) => entry.id);
    const prep = await pluginRpc<PrepareProposalResult>("paseo-bots", "bots.proposals.prepare", {
      id: proposalId,
      receiptIds,
    });
    prepared = prep;

    if (prep.proposal.status !== "pending") {
      return {
        status: "already-resolved",
        proposal: prep.proposal,
        message: `提案 \`${proposalId}\` 当前状态为 **${prep.proposal.status}**，无需重复操作。`,
      };
    }

    const nextValues = structuredClone(readRes.values);
    const timestamp = now();
    if (action === "accept") {
      const applied = applyAcceptedProposalToValues(nextValues, prep.proposal, prep.skill, timestamp);
      detailMessage = applied.detail;
    } else {
      detailMessage = `已拒绝提案 \`${proposalId}\`。`;
    }

    const expired = new Set(prep.expiredReceiptIds ?? []);
    const retained = (nextValues.proposalDecisions ?? []).filter(
      (entry) => !expired.has(entry.id) && entry.id !== proposalId,
    );
    nextValues.proposalDecisions = [
      ...retained,
      { id: proposalId, status: action === "accept" ? "accepted" : "dismissed" },
    ];

    const writeRes = await pluginRpc<SettingsBotsWriteResult>("paseo-bots", "settings.bots.write", {
      revision: readRes.revision,
      values: nextValues,
    });

    if (writeRes.status === "saved") {
      const finalRes = await pluginRpc<{ proposal?: BotProposal }>(
        "paseo-bots",
        action === "accept" ? "bots.proposals.accept" : "bots.proposals.dismiss",
        { id: proposalId },
      );
      return {
        status: action === "accept" ? "accepted" : "dismissed",
        proposal: finalRes?.proposal ?? prep.proposal,
        message: detailMessage,
      };
    }
    if (writeRes.status === "invalid") {
      throw new UserFacingError(`保存提案配置校验失败：${JSON.stringify(writeRes.errors ?? "unknown")}`);
    }
  }

  throw new UserFacingError(`并发修改冲突（${prepared?.proposal.id ?? proposalId}），请稍后重试。`);
}

export function resolveConversationChatTarget(
  conversationKey: string,
): { chatId: string; threadId?: string } | null {
  if (conversationKey.startsWith("group:")) {
    const rest = conversationKey.slice("group:".length);
    if (!rest) return null;
    if (rest.startsWith("!") || rest.startsWith("@")) {
      const threadIdx = rest.indexOf(":$");
      if (threadIdx >= 0) {
        const chatId = rest.slice(0, threadIdx);
        const threadId = rest.slice(threadIdx + 1);
        return chatId ? { chatId, threadId: threadId || undefined } : null;
      }
      return { chatId: rest };
    }
    const colonIdx = rest.indexOf(":");
    if (colonIdx >= 0) {
      const chatId = rest.slice(0, colonIdx);
      const threadId = rest.slice(colonIdx + 1);
      return chatId ? { chatId, threadId: threadId || undefined } : null;
    }
    return { chatId: rest };
  }
  if (conversationKey.startsWith("dm:")) {
    const chatId = conversationKey.slice("dm:".length);
    return chatId ? { chatId } : null;
  }
  return null;
}

export function resolveThreadReplyToId(
  state: StateStore,
  target: { chatId: string; threadId?: string; conversationKey?: string },
): string | undefined {
  const threadId = target.threadId?.trim();
  if (!threadId) return undefined;
  const matches = Object.values(state.get().jobs).filter(
    (job) =>
      Boolean(job.messageId?.trim()) &&
      ((Boolean(target.conversationKey) && job.conversationKey === target.conversationKey) ||
        (job.chatId === target.chatId && job.threadId === threadId)),
  );
  if (!matches.length) return undefined;
  matches.sort((a, b) => a.createdAt - b.createdAt);
  return matches[0]!.messageId.trim();
}

function mapAgentTargetsToChats(
  config: Connection,
  state: StateStore,
): Map<string, { chatId: string; threadId?: string; conversationKey: string }[]> {
  const map = new Map<string, { chatId: string; threadId?: string; conversationKey: string }[]>();
  const seen = new Set<string>();
  const add = (agentId: string | null | undefined, conversationKey: string) => {
    if (!agentId) return;
    const target = resolveConversationChatTarget(conversationKey);
    if (!target) return;
    const dedupeKey = `${agentId}::${target.chatId}::${target.threadId ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    const list = map.get(agentId) ?? [];
    list.push({ ...target, conversationKey });
    map.set(agentId, list);
  };

  for (const [key, conv] of Object.entries(state.get().conversations)) {
    add(conv.agentId, key);
  }
  for (const [key, binding] of Object.entries(config.bindings)) {
    if (binding?.kind === "agent") {
      add(binding.agentId, key);
    }
  }
  return map;
}

async function fetchFullRunOutput(
  api: PaseoApi | null,
  run: RoutineRunRecord,
): Promise<string> {
  if (api && run.agentId) {
    try {
      const timeline = await api.agents.ref(run.agentId).timeline.refetch({ direction: "tail", limit: 15 });
      for (let i = timeline.entries.length - 1; i >= 0; i--) {
        const item = timeline.entries[i]?.item;
        if (item?.type === "assistant_message" && "text" in item && typeof item.text === "string" && item.text.trim()) {
          return item.text.trim();
        }
      }
    } catch {
      // Fallback to stored summary output when timeline fetch fails or run chat was removed.
    }
  }
  return run.output?.trim() || "";
}

function formatRoutineResultMessage(botName: string, routine: BotRoutineConfig, run: RoutineRunRecord, body: string): string {
  const statusIcon =
    run.status === "succeeded" ? "🟢" : run.status === "failed" ? "🔴" : "🟡";
  const statusText =
    run.status === "succeeded" ? "定时巡检已完成" : run.status === "failed" ? "定时巡检失败" : "定时巡检已取消";
  const meta = [
    `**定时巡检结果** · ${statusIcon} ${statusText}`,
    `- Bot：**${botName}** | 任务：**${routine.name}**`,
    `- 触发时间：${formatBjtTime(run.startedAt)}${run.endedAt ? ` → 完成：${formatBjtTime(run.endedAt)}` : ""}`,
  ];
  const content = body || (run.error ? `错误：${run.error}` : "（无正文输出）");
  return `${meta.join("\n")}\n\n---\n\n${content}`;
}

export async function pollCompletedBotRoutines(opts: {
  config: Connection;
  state: StateStore;
  dataDir: string;
  sharedDataDir?: string;
  pluginRpc: PluginRpcCaller;
  daemon?: () => Promise<PaseoApi>;
  deliverText: (target: { chatId: string; threadId?: string; replyToId?: string; text: string }) => Promise<void>;
  log: (level: "info" | "warn" | "error", message: string) => void;
}): Promise<number> {
  const { config, state, dataDir, pluginRpc, daemon, deliverText, log } = opts;
  const sharedRoot =
    opts.sharedDataDir ??
    (basename(dirname(dataDir)) === "connections" ? dirname(dirname(dataDir)) : dirname(dataDir));
  const sharedDeliveredPath = join(sharedRoot, "delivered-direct-routines.json");

  let settingsRes: SettingsBotsReadResult;
  let statusRes: RoutineStatusResult;
  try {
    [settingsRes, statusRes] = await Promise.all([
      pluginRpc<SettingsBotsReadResult>("paseo-bots", "settings.bots.read", {}),
      pluginRpc<RoutineStatusResult>("paseo-bots", "bots.routines.status", {}),
    ]);
  } catch {
    // Silently ignore when paseo-bots is absent, stopped, or daemon isn't connected yet.
    return 0;
  }

  if (settingsRes.status !== "ready" || !settingsRes.values?.bots?.length) {
    return 0;
  }

  const deliveredPath = join(dataDir, "delivered-routines.json");
  let existingState: DeliveredRoutinesState | null = null;
  let isFirstRun = false;
  try {
    const raw = await readFile(deliveredPath, "utf8");
    existingState = JSON.parse(raw) as DeliveredRoutinesState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      isFirstRun = true;
    } else {
      log("warn", `[paseo-bots] 读取 delivered-routines.json 失败，将重建基线：${(error as Error).message}`);
      isFirstRun = true;
    }
  }

  const deliveredSet = new Set<string>(existingState?.deliveredIds ?? []);

  // Seed baseline on first startup so existing historical runs never replay as spam.
  if (isFirstRun) {
    for (const record of Object.values(statusRes.routines ?? {})) {
      for (const run of record?.runs ?? []) {
        if (run.status !== "running" && run.endedAt) {
          deliveredSet.add(run.id);
        }
      }
    }
    const seededIds = [...deliveredSet].slice(-DELIVERED_MAX_ENTRIES);
    await writeJsonAtomic(deliveredPath, { version: 1, deliveredIds: seededIds } satisfies DeliveredRoutinesState);
    return 0;
  }

  const agentChats = mapAgentTargetsToChats(config, state);
  const knownAgentIds = new Set<string>();
  if (config.target?.kind === "agent" && config.target.agentId) {
    knownAgentIds.add(config.target.agentId);
  }
  if (config.groupTarget?.kind === "agent" && config.groupTarget.agentId) {
    knownAgentIds.add(config.groupTarget.agentId);
  }
  for (const binding of Object.values(config.bindings)) {
    if (binding?.kind === "agent" && binding.agentId) {
      knownAgentIds.add(binding.agentId);
    }
  }
  for (const conv of Object.values(state.get().conversations)) {
    if (conv.agentId) {
      knownAgentIds.add(conv.agentId);
    }
  }

  let api: PaseoApi | null | undefined;
  const getApi = async (): Promise<PaseoApi | null> => {
    if (api !== undefined) return api;
    if (!daemon) {
      api = null;
      return null;
    }
    api = await daemon().catch(() => null);
    return api;
  };

  const agentLabelCache = new Map<string, string | null>();
  let knownBotLabelsPromise: Promise<Set<string>> | null = null;
  const getKnownBotLabels = (): Promise<Set<string>> => {
    if (!knownBotLabelsPromise) {
      knownBotLabelsPromise = (async () => {
        const labels = new Set<string>();
        const resolvedApi = await getApi();
        if (!resolvedApi || knownAgentIds.size === 0) return labels;
        for (const aid of knownAgentIds) {
          if (!agentLabelCache.has(aid)) {
            const snap = await resolvedApi.agents.ref(aid).refresh().catch(() => null);
            const rawLabel = snap?.agent?.labels?.["paseo-bots.bot"];
            agentLabelCache.set(aid, typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : null);
          }
          const label = agentLabelCache.get(aid);
          if (label) labels.add(label);
        }
        return labels;
      })();
    }
    return knownBotLabelsPromise;
  };

  const doesConnectionOwnBot = async (bot: BotConfigRecord): Promise<boolean> => {
    const botId = bot.id.trim();
    const botName = bot.name.trim();
    const knownLabels = await getKnownBotLabels();
    if (botId && knownLabels.has(botId)) return true;
    // 当前连接绑定过的 Agent 若已显式标注其他不同的 paseo-bots.bot，则不凭名字兜底越权投递
    if (knownLabels.size > 0) return false;
    const normalizedConnName = config.name.trim();
    if (!normalizedConnName) return false;
    if (
      botName &&
      (normalizedConnName === botName ||
        normalizedConnName.endsWith(`· ${botName}`) ||
        normalizedConnName.endsWith(`/${botName}`))
    ) {
      return true;
    }
    if (
      botId &&
      (normalizedConnName === botId ||
        normalizedConnName.endsWith(`· ${botId}`) ||
        normalizedConnName.endsWith(`/${botId}`))
    ) {
      return true;
    }
    return false;
  };

  const deliverRunToTargets = async (
    bot: BotConfigRecord,
    routine: BotRoutineConfig,
    run: RoutineRunRecord,
    targets: { chatId: string; threadId?: string; conversationKey: string }[],
  ): Promise<boolean> => {
    const resolvedApi = await getApi();
    const fullOutput = await fetchFullRunOutput(resolvedApi, run);
    const text = formatRoutineResultMessage(bot.name, routine, run, fullOutput);

    let allSucceeded = true;
    for (const target of targets) {
      try {
        const replyToId = target.threadId ? resolveThreadReplyToId(state, target) : undefined;
        await deliverText({
          chatId: target.chatId,
          threadId: target.threadId,
          ...(replyToId ? { replyToId } : {}),
          text,
        });
      } catch (error) {
        allSucceeded = false;
        log(
          "warn",
          `[paseo-bots] 投递定时任务结果失败（${routine.id}/${run.id} -> ${target.chatId}）：${(error as Error).message}`,
        );
      }
    }
    return allSucceeded;
  };

  let sentCount = 0;
  let dirty = false;

  for (const bot of settingsRes.values.bots) {
    for (const routine of bot.routines ?? []) {
      const rawTarget = routine.resultsChatId?.trim();
      if (!rawTarget) continue;
      const isDirectTarget = rawTarget.startsWith("group:") || rawTarget.startsWith("dm:");
      let targets: { chatId: string; threadId?: string; conversationKey: string }[] | undefined;
      if (isDirectTarget) {
        if (!(await doesConnectionOwnBot(bot))) continue;
        const direct = resolveConversationChatTarget(rawTarget);
        targets = direct ? [{ ...direct, conversationKey: rawTarget }] : undefined;
      } else {
        targets = agentChats.get(rawTarget);
      }
      if (!targets?.length) continue;

      const record = statusRes.routines?.[routine.id];
      if (!record?.runs?.length) continue;

      for (const run of record.runs) {
        if (run.status === "running" || !run.endedAt) continue;
        if (deliveredSet.has(run.id)) continue;

        if (run.status === "skipped-busy" || run.status === "skipped-missed") {
          deliveredSet.add(run.id);
          dirty = true;
          continue;
        }

        if (isDirectTarget) {
          const claimKey = `${bot.id}:${routine.id}:${run.id}:${rawTarget}`;
          const chain = getDirectDeliveryChain(sharedDeliveredPath);
          await chain.run(async () => {
            const sharedSet = await readSharedDeliveredKeys(sharedDeliveredPath);
            if (sharedSet.has(claimKey)) {
              deliveredSet.add(run.id);
              dirty = true;
              return;
            }
            const allSucceeded = await deliverRunToTargets(bot, routine, run, targets);
            if (allSucceeded) {
              sharedSet.add(claimKey);
              await writeJsonAtomic(sharedDeliveredPath, {
                version: 1,
                deliveredKeys: [...sharedSet].slice(-DELIVERED_MAX_ENTRIES),
              } satisfies SharedDirectRoutinesState);
              deliveredSet.add(run.id);
              dirty = true;
              sentCount++;
            }
          });
          continue;
        }

        const allSucceeded = await deliverRunToTargets(bot, routine, run, targets);
        if (allSucceeded) {
          deliveredSet.add(run.id);
          dirty = true;
          sentCount++;
        }
      }
    }
  }

  if (dirty) {
    const nextIds = [...deliveredSet].slice(-DELIVERED_MAX_ENTRIES);
    await writeJsonAtomic(deliveredPath, { version: 1, deliveredIds: nextIds } satisfies DeliveredRoutinesState);
  }

  return sentCount;
}
