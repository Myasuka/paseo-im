import assert from "node:assert/strict";
import { test } from "node:test";
import { splitChunks } from "../server/format/chunks.ts";

test("短文本不分块", () => {
  assert.deepEqual(splitChunks("hello", 100), ["hello"]);
});

test("limit<=0 不分块", () => {
  const text = "a".repeat(500);
  assert.deepEqual(splitChunks(text, 0), [text]);
});

test("段落边界优先", () => {
  const text = `${"a".repeat(60)}\n\n${"b".repeat(60)}`;
  const chunks = splitChunks(text, 100);
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0]!.startsWith("a"));
  assert.ok(chunks[1]!.startsWith("b"));
});

test("代码围栏整体不被切断", () => {
  const text = `${"a".repeat(30)}\n\`\`\`\ncode\n\`\`\`\n${"b".repeat(30)}`;
  const chunks = splitChunks(text, 50);
  assert.ok(chunks.length >= 2);
  const fence = chunks.find((chunk) => chunk.includes("```"));
  assert.ok(fence?.includes("code"));
});

test("单个超长围栏块硬切分", () => {
  const text = `\`\`\`\n${"x".repeat(250)}\n\`\`\``;
  const chunks = splitChunks(text, 100);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 100 + 8));
});

test("无空行超长文本按字符硬切", () => {
  const text = "x".repeat(250);
  const chunks = splitChunks(text, 100);
  assert.deepEqual(chunks, ["x".repeat(100), "x".repeat(100), "x".repeat(50)]);
});

test("空串返回单空块", () => {
  assert.deepEqual(splitChunks("", 100), [""]);
});

test("超长 Markdown 表格按行边界切分并在第 2+ 分片自动补齐表头与分隔行", () => {
  const header = "| 编号 | 名称 | 说明 |";
  const delimiter = "| --- | --- | --- |";
  const rows = Array.from(
    { length: 10 },
    (_, i) => `| R${String(i + 1).padStart(2, "0")} | item_${i + 1} | description_value_${i + 1} |`,
  );
  const table = [header, delimiter, ...rows].join("\n");
  const limit = 140;

  const chunks = splitChunks(table, limit);
  assert.ok(chunks.length >= 3, `expected >=3 chunks, got ${chunks.length}`);

  const prefix = `${header}\n${delimiter}\n`;
  const collectedRows: string[] = [];
  for (const chunk of chunks) {
    assert.ok(chunk.length <= limit, `chunk exceeded limit ${limit}: ${chunk.length}`);
    assert.ok(chunk.startsWith(prefix), `each table chunk must start with header+delimiter:\n${chunk}`);
    const bodyLines = chunk.slice(prefix.length).split("\n");
    assert.ok(bodyLines.length >= 1);
    for (const line of bodyLines) {
      assert.match(line, /^\|\s*R\d{2}\s*\|/);
      collectedRows.push(line);
    }
  }
  assert.deepEqual(collectedRows, rows);
});

test("超长表格含超长单行时回退硬切防死循环", () => {
  const header = "| 列A | 列B |";
  const delimiter = "| --- | --- |";
  const row1 = "| 1 | normal_row |";
  const monsterRow = `| 2 | ${"m".repeat(160)} |`;
  const row3 = "| 3 | trailing_row |";
  const table = [header, delimiter, row1, monsterRow, row3].join("\n");
  const limit = 80;

  const chunks = splitChunks(table, limit);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((chunk) => chunk.length <= limit));
  assert.equal(chunks[0], `${header}\n${delimiter}\n${row1}`);
  assert.equal(chunks[chunks.length - 1], `${header}\n${delimiter}\n${row3}`);
  assert.ok(chunks.join("").includes("m".repeat(160)));
});

test("非表格多行超长文本优先按行边界切分", () => {
  const lines = Array.from({ length: 6 }, (_, i) => `line-${i + 1}-${"a".repeat(20)}`);
  const text = lines.join("\n");
  const chunks = splitChunks(text, 60);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks, [
    `${lines[0]}\n${lines[1]}`,
    `${lines[2]}\n${lines[3]}`,
    `${lines[4]}\n${lines[5]}`,
  ]);
});
