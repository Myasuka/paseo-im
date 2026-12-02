/** Feishu Card JSON 2.0 layout builders and protocol-safe text cleaners. */
import type { ProgressStep, StreamProgressUpdate } from "../../timeline-progress.ts";

export const CARD_MAX_BYTES = 17_000;

type CardTemplate = "wathet" | "blue" | "orange";
type HeaderTagColor = "blue" | "turquoise" | "orange" | "neutral";

interface CardTag {
  label: string;
  color: HeaderTagColor;
}

interface ParsedSection {
  title: string | null;
  body: string;
}

const CHANNEL_PREFIX_RE = /^(?:\s*(?:飞书|feishu|lark)\s*[·•\-—:|/]\s*)+/i;
const BARE_CHANNEL_RE = /^(?:飞书|feishu|lark)$/i;
const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_TOP_RE = /^ {0,3}(#{1,3})\s+(.+?)\s*#*$/;
const HEADING_SUB_RE = /^ {0,3}#{4,6}\s+(.+?)\s*#*$/;
const TASK_DIRECTIVE_RE = /::task\{([^}\n]*)\}/g;
const TASK_KEY_RE = /key\s*=\s*(?:"([^"\s}]+)"|'([^'\s}]+)'|([^\s}]+))/i;
const INLINE_CODE_SPLIT_RE = /(`[^`\n]+`)/g;
const HTTP_URL_SPLIT_RE = /(https?:\/\/[^\s)>\]"'`]+)/g;
const FILE_LINK_LINE_RE = /\[([^\]]+)\]\(file:\/\/[^\s)]+?#L(\d+)(?:[-–](?:L)?(\d+))?\)/g;
const FILE_LINK_RE = /\[([^\]]+)\]\(file:\/\/[^\s)]+\)/g;
const CONV_LINK_RE = /\[([^\]]+)\]\(conversation:\/\/[^\s)]+\)/g;
const BARE_FILE_RE = /file:\/\/\/([^\s)>\]"'`，。；：、]+?)(?:#L(\d+)(?:[-–](?:L)?(\d+))?)?(?=[\s)>\]"'`，。；：、]|$)/g;
const COMMIT_SHA_RE = /(?<![/:._-])\b([0-9a-f]{40})\b(?![/:._-])/g;
const INDENTED_LIST_LINE_RE = /^( +)((?:[-*+]|\d+\.)\s+.*)$/;
const STANDALONE_HR_RE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;

const MD_HEADING_RE = /^ {0,3}#{1,6}\s+\S/m;
const MD_FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})/m;
const MD_TABLE_RE = /^\|.+\|\s*\n\|[\s:|-]+\|/m;
const MD_BOLD_RE = /\*\*[^*\n]+\*\*/;
const MD_LINK_OR_TASK_RE = /::task\{|\[[^\]]+\]\((?:https?|file|conversation):\/\//;
const MD_MULTILINE_LIST_RE = /(?:^|\n) {0,3}(?:[-*+]|\d+\.)\s+\S[^\n]*\n {0,3}(?:[-*+]|\d+\.)\s+\S/;

/** Detect whether outbound text contains rich Markdown better rendered in Card 2.0. */
export function looksLikeFeishuMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    MD_HEADING_RE.test(trimmed) ||
    MD_FENCE_RE.test(trimmed) ||
    MD_TABLE_RE.test(trimmed) ||
    MD_BOLD_RE.test(trimmed) ||
    MD_LINK_OR_TASK_RE.test(trimmed) ||
    MD_MULTILINE_LIST_RE.test(trimmed)
  );
}

const CARD_STYLE = {
  color: {
    "cus-section-bg": {
      light_mode: "rgba(245, 246, 248, 1)",
      dark_mode: "rgba(255, 255, 255, 0.06)",
    },
    "cus-active-bg": {
      light_mode: "rgba(30, 120, 255, 0.08)",
      dark_mode: "rgba(80, 150, 255, 0.14)",
    },
    "cus-warn-bg": {
      light_mode: "rgba(255, 136, 0, 0.10)",
      dark_mode: "rgba(255, 150, 50, 0.16)",
    },
    "cus-muted": {
      light_mode: "rgba(100, 106, 115, 1)",
      dark_mode: "rgba(160, 166, 175, 1)",
    },
  },
} as const;

function stripOuterBackticks(label: string): string {
  return label.trim().replace(/^`+|`+$/g, "");
}

function formatLineRange(start?: string, end?: string): string {
  if (!start) return "";
  return end ? `（L${start}-L${end}）` : `（L${start}）`;
}

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || rawPath;
}

function splitFencedBlocks(input: string): Array<{ kind: "prose" | "code"; text: string }> {
  const lines = input.split("\n");
  const segments: Array<{ kind: "prose" | "code"; text: string }> = [];
  let buffer: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;

  const flush = (kind: "prose" | "code") => {
    if (buffer.length > 0) {
      segments.push({ kind, text: buffer.join("\n") });
      buffer = [];
    }
  };

  for (const line of lines) {
    const match = FENCE_RE.exec(line);
    if (!fence) {
      if (match) {
        flush("prose");
        const marker = match[1]!;
        fence = { char: marker[0] as "`" | "~", len: marker.length };
        buffer.push(line);
      } else {
        buffer.push(line);
      }
      continue;
    }

    buffer.push(line);
    const trimmed = line.trim();
    if (
      trimmed.length >= fence.len &&
      trimmed[0] === fence.char &&
      new RegExp(`^${fence.char}{${fence.len},}\\s*$`).test(trimmed)
    ) {
      flush("code");
      fence = null;
    }
  }

  flush(fence ? "code" : "prose");
  return segments;
}

function rewriteNonCodeText(text: string, shortenSha: boolean): string {
  const rewriteLinks = (part: string): string => {
    let out = part
      .replace(FILE_LINK_LINE_RE, (_, label: string, start: string, end?: string) => {
        const cleanLabel = stripOuterBackticks(label);
        return `\`${cleanLabel}\`${formatLineRange(start, end)}`;
      })
      .replace(FILE_LINK_RE, (_, label: string) => `\`${stripOuterBackticks(label)}\``)
      .replace(CONV_LINK_RE, (_, label: string) => `\`${stripOuterBackticks(label)}\``)
      .replace(BARE_FILE_RE, (_, pathPart: string, start?: string, end?: string) => {
        const name = basenameOf(pathPart);
        return `\`${name}\`${formatLineRange(start, end)}`;
      });

    if (shortenSha) {
      out = out.replace(COMMIT_SHA_RE, (_, sha: string) => sha.slice(0, 8));
    }
    return out;
  };

  // Skip http(s):// URLs while shortening 40-char commit SHAs.
  return text
    .split(HTTP_URL_SPLIT_RE)
    .map((part, idx) => (idx % 2 === 1 ? part : rewriteLinks(part)))
    .join("");
}

function normalizeNestedListIndent(segment: string): string {
  const lines = segment.split("\n");
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    const match = INDENTED_LIST_LINE_RE.exec(line);
    if (!match) continue;
    const indentLen = match[1]!.length;
    if (indentLen > 0 && indentLen < minIndent) {
      minIndent = indentLen;
    }
  }
  if (minIndent !== 2) return segment;
  return lines
    .map((line) => {
      const match = INDENTED_LIST_LINE_RE.exec(line);
      if (!match) return line;
      const spaces = match[1]!.length;
      return spaces % 2 === 0 ? `${" ".repeat(spaces * 2)}${match[2]}` : line;
    })
    .join("\n");
}

function cleanProseSegment(
  segment: string,
  taskKeys: string[],
  options: { normalizeBoldCode: boolean; shortenSha: boolean },
): string {
  let text = segment.replace(TASK_DIRECTIVE_RE, (_, attrs: string) => {
    const match = TASK_KEY_RE.exec(attrs);
    const key = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
    if (key && !taskKeys.includes(key)) taskKeys.push(key);
    return "";
  });

  if (options.normalizeBoldCode) {
    text = text.replace(/\*\*([^*\n]+?)\*\*/g, (full, inner: string) =>
      inner.includes("`") ? `**${inner.replace(/`([^`\n]+)`/g, "$1")}**` : full,
    );
    text = normalizeNestedListIndent(text);
  }

  text = text
    .split(INLINE_CODE_SPLIT_RE)
    .map((part, idx) => (idx % 2 === 1 ? part : rewriteNonCodeText(part, options.shortenSha)))
    .join("");

  return text
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n");
}

function cleanMarkdownWithKeys(raw: string): { markdown: string; taskKeys: string[] } {
  const taskKeys: string[] = [];
  const segments = splitFencedBlocks(raw);
  const rebuilt = segments
    .map((segment) =>
      segment.kind === "code"
        ? segment.text
        : cleanProseSegment(segment.text, taskKeys, { normalizeBoldCode: true, shortenSha: true }),
    )
    .join("\n")
    .trim();
  return { markdown: rebuilt, taskKeys };
}

/** Clean internal directives and unsupported file:// / conversation:// links
 * before falling back to plain-text Feishu messages. Pure text is untouched. */
export function sanitizeFeishuPlainText(text: string): string {
  if (!/::task\{|file:\/\/|conversation:\/\//.test(text)) return text;
  const taskKeys: string[] = [];
  return splitFencedBlocks(text)
    .map((segment) =>
      segment.kind === "code"
        ? segment.text
        : cleanProseSegment(segment.text, taskKeys, { normalizeBoldCode: false, shortenSha: false }),
    )
    .join("\n")
    .trim();
}

const EMAIL_AUDIT_RE = /([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;

/** Replace `@` in email-like patterns with `[at]` so Feishu content audit (230028) passes on retry. */
export function maskFeishuAuditSensitiveText(text: string): string {
  if (!text || !text.includes("@")) return text;
  return text.replace(EMAIL_AUDIT_RE, "$1[at]$2");
}

/** Derive a clean Card 2.0 header title from connection name. */
export function resolveCardTitle(connectionName?: string): string {
  const stripped = (connectionName ?? "")
    .replace(EMOJI_RE, "")
    .replace(CHANNEL_PREFIX_RE, "")
    .trim();
  if (!stripped || BARE_CHANNEL_RE.test(stripped)) return "进展管家";
  return stripped.slice(0, 32);
}

function buildHeader(params: {
  title: string;
  subtitle: string;
  template: CardTemplate;
  tags: CardTag[];
}): Record<string, unknown> {
  return {
    title: { tag: "plain_text", content: params.title },
    subtitle: { tag: "plain_text", content: params.subtitle },
    template: params.template,
    icon: { tag: "standard_icon", token: "ai-common_colorful" },
    text_tag_list: params.tags.slice(0, 3).map((tag) => ({
      tag: "text_tag",
      text: { tag: "plain_text", content: tag.label },
      color: tag.color,
    })),
  };
}

function buildCardShell(params: {
  title: string;
  subtitle: string;
  summary: string;
  template: CardTemplate;
  tags: CardTag[];
  elements: Record<string, unknown>[];
}): Record<string, unknown> {
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      summary: { content: params.summary },
      style: CARD_STYLE,
    },
    header: buildHeader(params),
    body: {
      direction: "vertical",
      padding: "12px 12px 16px 12px",
      vertical_spacing: "8px",
      elements: params.elements,
    },
  };
}

function sectionColumnSet(
  title: string | null,
  body: string,
  backgroundStyle: "cus-section-bg" | "cus-active-bg" | "cus-warn-bg" = "cus-section-bg",
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  if (title) {
    elements.push({
      tag: "markdown",
      content: `**<font color='blue'>${title}</font>**`,
    });
  }
  if (body.trim()) {
    elements.push({
      tag: "markdown",
      content: body.trim(),
    });
  }
  if (elements.length === 0) {
    elements.push({ tag: "markdown", content: "（无内容）" });
  }
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        background_style: backgroundStyle,
        padding: "10px 12px 10px 12px",
        vertical_spacing: "4px",
        elements,
      },
    ],
  };
}

function cleanHeadingTitle(raw: string): string {
  return raw
    .replace(/^\*\*|\*\*$/g, "")
    .replace(/^`+|`+$/g, "")
    .trim();
}

function trimSectionEdges(body: string): string {
  const lines = body.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && (!lines[start]!.trim() || STANDALONE_HR_RE.test(lines[start]!))) {
    start += 1;
  }
  while (end > start && (!lines[end - 1]!.trim() || STANDALONE_HR_RE.test(lines[end - 1]!))) {
    end -= 1;
  }
  return lines.slice(start, end).join("\n").trim();
}

function splitMarkdownSections(markdown: string): ParsedSection[] {
  const lines = markdown.split("\n");
  const sections: ParsedSection[] = [];
  let currentTitle: string | null = null;
  let currentBody: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;

  const pushCurrent = () => {
    const body = trimSectionEdges(currentBody.join("\n"));
    if (currentTitle !== null || body) {
      sections.push({ title: currentTitle, body });
    }
    currentBody = [];
  };

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (!fence && fenceMatch) {
      const marker = fenceMatch[1]!;
      fence = { char: marker[0] as "`" | "~", len: marker.length };
      currentBody.push(line);
      continue;
    }
    if (fence) {
      currentBody.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fence.len &&
        trimmed[0] === fence.char &&
        new RegExp(`^${fence.char}{${fence.len},}\\s*$`).test(trimmed)
      ) {
        fence = null;
      }
      continue;
    }

    const topMatch = HEADING_TOP_RE.exec(line);
    if (topMatch) {
      pushCurrent();
      currentTitle = cleanHeadingTitle(topMatch[2]!);
      continue;
    }

    const subMatch = HEADING_SUB_RE.exec(line);
    if (subMatch) {
      currentBody.push(`**${cleanHeadingTitle(subMatch[1]!)}**`);
      continue;
    }

    currentBody.push(line);
  }
  pushCurrent();

  if (sections.length === 0) {
    const body = trimSectionEdges(markdown);
    return [{ title: null, body: body || markdown.trim() }];
  }

  if (sections.length <= 4) return sections;

  const head = sections.slice(0, 3);
  const tail = sections.slice(3);
  const mergedBodyParts: string[] = [];
  const fourth = tail[0]!;
  if (fourth.body) mergedBodyParts.push(fourth.body);
  for (const extra of tail.slice(1)) {
    const part = extra.title
      ? `**<font color='blue'>${extra.title}</font>**\n${extra.body}`.trim()
      : extra.body;
    if (part) mergedBodyParts.push(part);
  }
  return [
    ...head,
    {
      title: fourth.title,
      body: mergedBodyParts.join("\n\n"),
    },
  ];
}

function formatStepLines(steps: ReadonlyArray<ProgressStep>): string {
  return steps
    .map((step) => {
      const marker =
        step.status === "done"
          ? "<font color='green'>✓</font>"
          : step.status === "failed"
            ? "<font color='red'>✕</font>"
            : "<font color='blue'>●</font>";
      const detail = step.detail ? ` <font color='grey'>· ${step.detail}</font>` : "";
      return `${marker} ${step.label}${detail}`;
    })
    .join("\n");
}

function buildTracePanel(steps: ReadonlyArray<ProgressStep>, elapsedSeconds: number): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    expanded: false,
    header: {
      title: {
        tag: "plain_text",
        content: `执行轨迹（共 ${steps.length} 步 · ${Math.max(0, elapsedSeconds)}s）`,
      },
    },
    border: { color: "grey-200", corner_radius: "8px" },
    padding: "8px 12px 8px 12px",
    elements: [
      {
        tag: "markdown",
        content: formatStepLines(steps),
      },
    ],
  };
}

/** Build the live in-progress Card 2.0 payload. */
export function buildProgressCard(
  update: StreamProgressUpdate,
  options: { connectionName?: string } = {},
): Record<string, unknown> {
  const elapsed = Math.max(0, Math.round(update.elapsedSeconds));
  const activeLabel = update.activeLabel.trim() || "正在处理…";
  const title = resolveCardTitle(options.connectionName);
  const tags: CardTag[] = [{ label: "进行中", color: "blue" }];
  if (update.steps.length > 0) {
    tags.push({ label: `${update.steps.length} 步`, color: "neutral" });
  }

  const elements: Record<string, unknown>[] = [
    sectionColumnSet(
      null,
      `**<font color='blue'>⏳ ${elapsed}s · ${activeLabel}</font>**`,
      "cus-active-bg",
    ),
  ];

  if (update.steps.length > 0) {
    elements.push(sectionColumnSet("实时步骤", formatStepLines(update.steps), "cus-section-bg"));
  }

  if (update.draftPreview?.trim()) {
    const cleanedDraft = cleanMarkdownWithKeys(update.draftPreview).markdown;
    if (cleanedDraft) {
      elements.push(sectionColumnSet("生成预览", cleanedDraft, "cus-section-bg"));
    }
  }

  return buildCardShell({
    title,
    subtitle: `已耗时 ${elapsed}s · ${activeLabel}`,
    summary: `⏳ ${elapsed}s · ${activeLabel}`,
    template: "wathet",
    tags,
    elements,
  });
}

/** Build the completed answer Card 2.0 payload, dropping the collapsible trace
 * panel if needed to fit within `maxBytes`. */
export function buildAnswerCard(
  rawMarkdown: string,
  options: {
    connectionName?: string;
    progress?: StreamProgressUpdate | null;
    maxBytes?: number;
  } = {},
): Record<string, unknown> {
  const maxBytes = options.maxBytes ?? CARD_MAX_BYTES;
  const title = resolveCardTitle(options.connectionName);
  const { markdown, taskKeys } = cleanMarkdownWithKeys(rawMarkdown);
  const sections = splitMarkdownSections(markdown || "已完成。");
  const elapsed = Math.max(0, Math.round(options.progress?.elapsedSeconds ?? 0));
  const steps = options.progress?.steps ?? [];

  const headerTags: CardTag[] = [{ label: "已完成", color: "turquoise" }];
  for (const key of taskKeys.slice(0, 2)) {
    headerTags.push({ label: key, color: "blue" });
  }

  const extraKeys = taskKeys.slice(2);
  if (extraKeys.length > 0 && sections.length > 0) {
    const badgeLine = extraKeys.map((key) => `<text_tag color='neutral'>${key}</text_tag>`).join(" ");
    sections[0] = {
      ...sections[0]!,
      body: `${badgeLine}\n\n${sections[0]!.body}`.trim(),
    };
  }

  const sectionElements = sections.map((section) =>
    sectionColumnSet(section.title, section.body, "cus-section-bg"),
  );

  const subtitle =
    steps.length > 0
      ? `耗时 ${elapsed}s · 共 ${steps.length} 步`
      : elapsed > 0
        ? `耗时 ${elapsed}s`
        : "处理完成";
  const summarySource = sections[0]?.title || markdown.split("\n")[0] || "处理完成";
  const summary = summarySource.slice(0, 60);

  const build = (includeTrace: boolean) =>
    buildCardShell({
      title,
      subtitle,
      summary,
      template: "blue",
      tags: headerTags,
      elements:
        includeTrace && steps.length > 0
          ? [...sectionElements, buildTracePanel(steps, elapsed)]
          : sectionElements,
    });

  const withTrace = build(steps.length > 0);
  if (steps.length > 0 && Buffer.byteLength(JSON.stringify(withTrace), "utf8") > maxBytes) {
    return build(false);
  }
  return withTrace;
}

/** Build the abandoned / failed Card 2.0 payload. */
export function buildAbandonCard(
  reason?: string,
  options: {
    connectionName?: string;
    progress?: StreamProgressUpdate | null;
    maxBytes?: number;
  } = {},
): Record<string, unknown> {
  const maxBytes = options.maxBytes ?? CARD_MAX_BYTES;
  const title = resolveCardTitle(options.connectionName);
  const steps = options.progress?.steps ?? [];
  const elapsed = Math.max(0, Math.round(options.progress?.elapsedSeconds ?? 0));
  const cleanReason =
    cleanMarkdownWithKeys(reason?.trim() || "任务未完成，请在 Paseo 中查看详情。").markdown ||
    "任务未完成，请在 Paseo 中查看详情。";

  const mainSection = sectionColumnSet("状态说明", cleanReason, "cus-warn-bg");
  const subtitle = elapsed > 0 ? `已耗时 ${elapsed}s · 已中止` : "处理未完成";

  const build = (includeTrace: boolean) =>
    buildCardShell({
      title,
      subtitle,
      summary: cleanReason.slice(0, 60),
      template: "orange",
      tags: [{ label: "已中止", color: "orange" }],
      elements:
        includeTrace && steps.length > 0
          ? [mainSection, buildTracePanel(steps, elapsed)]
          : [mainSection],
    });

  const withTrace = build(steps.length > 0);
  if (steps.length > 0 && Buffer.byteLength(JSON.stringify(withTrace), "utf8") > maxBytes) {
    return build(false);
  }
  return withTrace;
}

function collectMarkdownText(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectMarkdownText(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.tag === "markdown" && typeof record.content === "string") {
    out.push(record.content);
  }
  if (Array.isArray(record.elements)) collectMarkdownText(record.elements, out);
  if (Array.isArray(record.columns)) collectMarkdownText(record.columns, out);
}

/** Extract concatenated markdown content from a Card 2.0 JSON payload for testing. */
export function extractCardMarkdown(card: Record<string, unknown> | undefined): string {
  const body = card?.body as { elements?: unknown } | undefined;
  if (!body?.elements) return "";
  const out: string[] = [];
  collectMarkdownText(body.elements, out);
  return out.join("\n");
}
