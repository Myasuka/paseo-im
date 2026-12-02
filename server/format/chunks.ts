/** Fence-aware splitting: never splits inside a code fence unless that single
 * block exceeds the limit, and prefers paragraph, then line, boundaries. */

interface Segment {
  text: string;
  fence: boolean;
}

function segmentByFences(text: string): Segment[] {
  const lines = text.split("\n");
  const segments: Segment[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      current.push(line);
      if (!inFence) {
        inFence = true;
      } else {
        segments.push({ text: current.join("\n"), fence: true });
        current = [];
        inFence = false;
        continue;
      }
      continue;
    }
    current.push(line);
    if (!inFence && line === "" && current.some((entry) => entry !== "")) {
      segments.push({ text: current.join("\n"), fence: false });
      current = [];
    }
  }
  if (current.length) {
    segments.push({ text: current.join("\n"), fence: inFence });
  }
  return segments;
}

function hardSplit(text: string, limit: number): string[] {
  const parts: string[] = [];
  for (let offset = 0; offset < text.length; offset += limit) {
    parts.push(text.slice(offset, offset + limit));
  }
  return parts;
}

const PIPE_ROW_RE = /^\s*\|(.+)\|\s*$/;
const DELIMITER_ROW_RE = /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/;

function countPipeColumns(line: string): number | null {
  const match = PIPE_ROW_RE.exec(line);
  if (!match) return null;

  const trimmedEnd = line.trimEnd();
  let trailingSlashes = 0;
  for (let i = trimmedEnd.length - 2; i >= 0 && trimmedEnd[i] === "\\"; i -= 1) {
    trailingSlashes += 1;
  }
  if (trailingSlashes % 2 === 1) return null;

  const inner = match[1]!;
  let cols = 1;
  let backslashes = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      cols += 1;
    }
    backslashes = 0;
  }
  return cols;
}

function trimEmptyEdgeLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end);
}

function splitByLines(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (line.length > limit) {
      if (current) {
        pieces.push(current);
        current = "";
      }
      pieces.push(...hardSplit(line, limit));
      continue;
    }
    if (!current) {
      current = line;
      continue;
    }
    const candidate = `${current}\n${line}`;
    if (candidate.length > limit) {
      pieces.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function trySplitPipeTable(text: string, limit: number): string[] | null {
  const lines = trimEmptyEdgeLines(text.split("\n"));
  if (lines.length < 3) return null;

  const headerLine = lines[0]!;
  const delimiterLine = lines[1]!;
  const headerCols = countPipeColumns(headerLine);
  if (headerCols === null || headerCols < 2) return null;
  if (!DELIMITER_ROW_RE.test(delimiterLine) || countPipeColumns(delimiterLine) !== headerCols) {
    return null;
  }

  const dataRows = lines.slice(2);
  if (dataRows.some((row) => countPipeColumns(row) === null)) {
    return null;
  }

  const tablePrefix = `${headerLine}\n${delimiterLine}`;
  if (tablePrefix.length >= limit) {
    return splitByLines(lines.join("\n"), limit);
  }

  const pieces: string[] = [];
  let currentChunk = tablePrefix;
  let hasRowsInChunk = false;

  for (const row of dataRows) {
    const candidate = `${currentChunk}\n${row}`;
    if (candidate.length <= limit) {
      currentChunk = candidate;
      hasRowsInChunk = true;
      continue;
    }

    if (hasRowsInChunk) {
      pieces.push(currentChunk);
      currentChunk = tablePrefix;
      hasRowsInChunk = false;
    }

    const freshCandidate = `${tablePrefix}\n${row}`;
    if (freshCandidate.length <= limit) {
      currentChunk = freshCandidate;
      hasRowsInChunk = true;
    } else {
      // Single data row exceeds remaining budget even with only the table header: hard-split to guarantee progress.
      pieces.push(...hardSplit(freshCandidate, limit));
    }
  }

  if (hasRowsInChunk) {
    pieces.push(currentChunk);
  }
  return pieces;
}

function splitOversizedSegment(segment: Segment, limit: number): string[] {
  if (segment.fence) {
    return hardSplit(segment.text, limit);
  }
  const tablePieces = trySplitPipeTable(segment.text, limit);
  if (tablePieces) {
    return tablePieces;
  }
  if (!segment.text.includes("\n")) {
    return hardSplit(segment.text, limit);
  }
  return splitByLines(segment.text, limit);
}

export function splitChunks(text: string, limit: number): string[] {
  if (limit <= 0 || text.length <= limit) return [text];
  const chunks: string[] = [];
  let buffer = "";
  for (const segment of segmentByFences(text)) {
    const candidate = buffer ? `${buffer}\n${segment.text}` : segment.text;
    if (segment.text.length > limit) {
      if (buffer) {
        chunks.push(buffer);
        buffer = "";
      }
      for (const piece of splitOversizedSegment(segment, limit)) chunks.push(piece);
      continue;
    }
    if (candidate.length > limit) {
      chunks.push(buffer);
      buffer = segment.text;
    } else {
      buffer = candidate;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks.filter((chunk) => chunk.length > 0);
}
