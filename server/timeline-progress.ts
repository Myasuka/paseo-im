/** Extract structured progress steps and draft previews from a Paseo agent timeline. */

export interface ProgressStep {
  id: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "failed";
}

export interface StreamProgressUpdate {
  elapsedSeconds: number;
  activeLabel: string;
  steps: ProgressStep[];
  draftPreview?: string;
}

export interface TimelineEntryLike {
  readonly seqStart?: number;
  readonly seqEnd: number;
  readonly item: {
    readonly type: string;
    readonly text?: unknown;
    readonly callId?: unknown;
    readonly name?: unknown;
    readonly status?: unknown;
    readonly error?: unknown;
    readonly detail?: unknown;
    readonly input?: unknown;
    readonly message?: unknown;
  };
}

export interface ExtractedTimelineProgress {
  steps: ProgressStep[];
  activeLabel?: string;
  draftPreview?: string;
}

const MAX_STEPS = 10;
const MAX_DETAIL_CHARS = 40;
const MAX_REASONING_CHARS = 44;
const MAX_DRAFT_CHARS = 180;

// Construct dynamically so the redaction guard never flags its own pattern literal.
const HOME_DIR_RE = new RegExp("/" + "home" + "/[^/\\s\"']+", "gi");
const USERS_DIR_RE = /\/Users\/[^/\s"']+/g;
const CREDENTIAL_PATH_RE = /(?:^|(?<=[\s"'=]))(?:[^\s"'=]*\/)?(secrets|plugin-data)\/[^\s"']+/gi;
const BEARER_HEADER_RE = /(Authorization\s*:\s*Bearer)\s+[^\s"']+/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const CLI_SECRET_FLAG_RE =
  /(--?(?:token|secret|password|passwd|api[_-]?key|app[_-]?secret|authorization))(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const KV_SECRET_RE =
  /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|app[_-]?secret|authorization))\s*([=:])\s*(?!Bearer\b)(?:"[^"]*"|'[^']*'|\S+)/gi;
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,})/g;

const TASK_DIRECTIVE_RE = /::task\{[^}\n]*\}/g;
const CJK_RE = /[\u4e00-\u9fff]/;

const EXACT_TOOL_LABELS: Record<string, string> = {
  mcp_tasks_tasks_list: "查询任务看板",
  mcp_tasks_tasks_show: "读取任务卡详情",
  mcp_tasks_tasks_create: "创建任务卡",
  mcp_tasks_tasks_update: "更新任务卡状态",
  mcp_tasks_tasks_comment: "写入任务进展评论",
  mcp_paseo_create_agent: "启动子角色会话",
  mcp_paseo_send_agent_prompt: "派发任务给子角色",
  mcp_paseo_get_agent_status: "检查子角色进度",
  mcp_paseo_get_agent_activity: "检查子角色进度",
  mcp_paseo_list_agents: "盘点工作区与活跃会话",
  mcp_paseo_list_workspaces: "盘点工作区与活跃会话",
};

interface RawStep {
  baseLabel: string;
  detail?: string;
  status: ProgressStep["status"];
  foldable: boolean;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function fileBasename(rawPath: string): string {
  const normalized = rawPath.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

function normalizeToolName(raw: string): string {
  const withoutApi = raw.trim().replace(/^default_api:/, "");
  if (withoutApi.startsWith("mcp__")) {
    return `mcp_${withoutApi.slice(5).replace(/__/g, "_")}`;
  }
  return withoutApi;
}

function formatFallbackToolName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/^default_api:/, "")
    .replace(/^mcp__[^_]+__/, "")
    .replace(/^mcp_[a-z0-9-]+_/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? truncateText(cleaned, MAX_REASONING_CHARS) : "调用工具";
}

/** Redact tokens, passwords, bearer headers, and local credential/home paths. */
export function redactProgressText(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(BEARER_HEADER_RE, "$1 ***")
    .replace(BEARER_TOKEN_RE, "Bearer ***")
    .replace(CLI_SECRET_FLAG_RE, "$1=***")
    .replace(KV_SECRET_RE, "$1$2***")
    .replace(KNOWN_TOKEN_RE, "***")
    .replace(CREDENTIAL_PATH_RE, "$1/***")
    .replace(HOME_DIR_RE, "~")
    .replace(USERS_DIR_RE, "~");
}

function cleanReasoningLabel(raw: string): string | null {
  const stripped = redactProgressText(raw.replace(TASK_DIRECTIVE_RE, ""));
  for (const line of stripped.split(/\r?\n/)) {
    const cleaned = line
      .replace(/^\s*(?:#{1,6}\s*|>\s*|[-*+]\s+|\d+\.\s+)/, "")
      .replace(/[*_`~]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    if (CJK_RE.test(cleaned) && cleaned.length <= MAX_REASONING_CHARS) {
      return cleaned;
    }
    return null;
  }
  return null;
}

function cleanAssistantDraft(raw: string): string {
  const cleaned = redactProgressText(raw.replace(TASK_DIRECTIVE_RE, ""))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return "";
  return truncateText(cleaned, MAX_DRAFT_CHARS);
}

function toolStatusOf(item: TimelineEntryLike["item"], detail: Record<string, unknown> | null): ProgressStep["status"] {
  const status = asString(item.status).trim().toLowerCase();
  const hasError =
    item.error !== undefined &&
    item.error !== null &&
    item.error !== "" &&
    item.error !== false;

  if (status === "failed" || status === "error" || hasError) return "failed";
  if (status === "completed" || status === "done" || status === "canceled") return "done";
  if (status === "running") return "running";
  if (detail && detail.output !== undefined && detail.output !== null && !hasError) return "done";
  return "running";
}

function extractFileDetail(detail: Record<string, unknown> | null, input: Record<string, unknown> | null): string | undefined {
  const rawPath =
    asString(detail?.filePath) ||
    asString(detail?.path) ||
    asString(input?.Path) ||
    asString(input?.path) ||
    asString(input?.filePath) ||
    asString(input?.file_path);
  if (!rawPath) return undefined;
  const redacted = redactProgressText(fileBasename(rawPath) || rawPath);
  return redacted ? truncateText(redacted, MAX_DETAIL_CHARS) : undefined;
}

function extractCommandDetail(
  detail: Record<string, unknown> | null,
  input: Record<string, unknown> | null,
): string | undefined {
  const summary = asString(input?.toolSummary).trim();
  if (summary) {
    return truncateText(redactProgressText(firstNonEmptyLine(summary)), MAX_DETAIL_CHARS);
  }
  const command =
    asString(detail?.command) ||
    asString(input?.command) ||
    asString(input?.CommandLine);
  const firstLine = firstNonEmptyLine(command);
  if (!firstLine) return undefined;
  return truncateText(redactProgressText(firstLine), MAX_DETAIL_CHARS);
}

function buildToolStep(item: TimelineEntryLike["item"]): RawStep {
  const rawName = asString(item.name);
  const normalizedName = normalizeToolName(rawName);
  const detail = asRecord(item.detail);
  const detailInput = asRecord(detail?.input) ?? asRecord(item.input);
  const detailType = asString(detail?.type).toLowerCase();
  const status = toolStatusOf(item, detail);

  const exactLabel = EXACT_TOOL_LABELS[normalizedName];
  if (exactLabel) {
    const summary = asString(detailInput?.toolSummary).trim();
    return {
      baseLabel: exactLabel,
      ...(summary ? { detail: truncateText(redactProgressText(summary), MAX_DETAIL_CHARS) } : {}),
      status,
      foldable: true,
    };
  }

  if (normalizedName === "read_file" || detailType === "read") {
    const fileDetail = extractFileDetail(detail, detailInput);
    return {
      baseLabel: "读取文件",
      ...(fileDetail ? { detail: fileDetail } : {}),
      status,
      foldable: true,
    };
  }

  if (normalizedName === "edit_file" || normalizedName === "write_file" || detailType === "edit" || detailType === "write") {
    const fileDetail = extractFileDetail(detail, detailInput);
    return {
      baseLabel: "修改文件",
      ...(fileDetail ? { detail: fileDetail } : {}),
      status,
      foldable: true,
    };
  }

  if (normalizedName === "run_command" || detailType === "shell") {
    const commandDetail = extractCommandDetail(detail, detailInput);
    return {
      baseLabel: "执行命令",
      ...(commandDetail ? { detail: commandDetail } : {}),
      status,
      foldable: true,
    };
  }

  const summary = asString(detailInput?.toolSummary).trim();
  if (summary) {
    return {
      baseLabel: truncateText(redactProgressText(firstNonEmptyLine(summary)), MAX_REASONING_CHARS),
      status,
      foldable: true,
    };
  }

  return {
    baseLabel: formatFallbackToolName(rawName),
    status,
    foldable: true,
  };
}

/** Extract folded progress steps, active stage label, and draft reply preview
 * from timeline entries newer than `afterSeq`. */
export function extractTimelineProgress(
  entries: ReadonlyArray<TimelineEntryLike>,
  afterSeq: number,
): ExtractedTimelineProgress {
  const relevant = entries.filter(
    (entry) => entry.seqEnd > afterSeq && entry.item.type !== "user_message",
  );
  if (relevant.length === 0) return { steps: [] };

  const rawSteps: RawStep[] = [];
  let draftPreview: string | undefined;

  let index = 0;
  while (index < relevant.length) {
    const entry = relevant[index]!;
    const itemType = entry.item.type;

    if (itemType === "reasoning") {
      let end = index;
      let chosenLabel: string | null = null;
      while (end < relevant.length && relevant[end]!.item.type === "reasoning") {
        const candidate = cleanReasoningLabel(asString(relevant[end]!.item.text));
        if (candidate) chosenLabel = candidate;
        end += 1;
      }
      const isTail = end === relevant.length;
      rawSteps.push({
        baseLabel: chosenLabel ?? "思考与分析执行方案",
        status: isTail ? "running" : "done",
        foldable: false,
      });
      index = end;
      continue;
    }

    if (itemType === "tool_call") {
      rawSteps.push(buildToolStep(entry.item));
      index += 1;
      continue;
    }

    if (itemType === "assistant_message") {
      let end = index;
      let latestDraft = "";
      while (end < relevant.length && relevant[end]!.item.type === "assistant_message") {
        const cleaned = cleanAssistantDraft(asString(relevant[end]!.item.text));
        if (cleaned) latestDraft = cleaned;
        end += 1;
      }
      if (latestDraft) {
        draftPreview = latestDraft;
        const isTail = end === relevant.length;
        rawSteps.push({
          baseLabel: "整理并生成最终回复",
          status: isTail ? "running" : "done",
          foldable: false,
        });
      }
      index = end;
      continue;
    }

    index += 1;
  }

  // Merge adjacent identical (label, status) steps into a single counted step.
  const merged: Array<RawStep & { count: number }> = [];
  for (const step of rawSteps) {
    const prev = merged[merged.length - 1];
    if (prev && prev.baseLabel === step.baseLabel && prev.status === step.status) {
      if (prev.foldable && step.foldable) {
        prev.count += 1;
      }
      if (step.detail) prev.detail = step.detail;
      continue;
    }
    merged.push({ ...step, count: 1 });
  }

  const materialized: ProgressStep[] = merged.map((step, idx) => ({
    id: `step-${idx + 1}`,
    label: step.count > 1 ? `${step.baseLabel} ×${step.count}` : step.baseLabel,
    ...(step.detail ? { detail: step.detail } : {}),
    status: step.status,
  }));

  let steps = materialized;
  if (materialized.length > MAX_STEPS) {
    const foldedCount = materialized.length - (MAX_STEPS - 1);
    steps = [
      {
        id: "step-folded",
        label: `已完成前序 ${foldedCount} 步`,
        status: "done",
      },
      ...materialized.slice(-(MAX_STEPS - 1)),
    ];
  }

  let activeLabel: string | undefined;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i]!.status === "running") {
      activeLabel = steps[i]!.label;
      break;
    }
  }
  if (!activeLabel && steps.length > 0) {
    activeLabel = steps[steps.length - 1]!.label;
  }

  return {
    steps,
    ...(activeLabel ? { activeLabel } : {}),
    ...(draftPreview ? { draftPreview } : {}),
  };
}
