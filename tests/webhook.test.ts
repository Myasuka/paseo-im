import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { AlertWebhookServer } from "../server/webhook.ts";

function fakeDaemon(
  agents: Map<string, { archivedAt: string | null; status: string; sent: { text: string; options?: unknown }[] }>,
): PaseoApi {
  return {
    agents: {
      ref: (id: string) => ({
        id,
        async refresh() {
          const rec = agents.get(id);
          if (!rec) throw new Error(`Agent not found: ${id}`);
          return {
            agent: {
              id,
              status: rec.status,
              archivedAt: rec.archivedAt,
              workspaceId: "wks-1",
              cwd: "/tmp",
              activeTurn: false,
              pendingPermissions: null,
            },
          };
        },
        async send(text: string, options?: unknown) {
          const rec = agents.get(id);
          if (!rec) throw new Error(`Agent not found: ${id}`);
          rec.sent.push({ text, options });
        },
        timeline: { refetch: async () => ({ epoch: "e1", entries: [], error: null }) },
      }),
    },
  } as unknown as PaseoApi;
}

test("AlertWebhookServer：127.0.0.1 Bearer 鉴权 + eventId 幂等去重 + 持久化", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-im-webhook-"));
  const statePath = join(dir, "alert-webhook-state.json");
  const token = "test-webhook-secret-token-123456";
  const agents = new Map([
    ["agent-orch", { archivedAt: null, status: "idle", sent: [] as { text: string; options?: unknown }[] }],
    ["agent-archived", { archivedAt: "2026-11-29T00:00:00Z", status: "idle", sent: [] }],
  ]);

  const server1 = new AlertWebhookServer({
    port: 0,
    token,
    defaultAgentId: "agent-orch",
    statePath,
    daemon: () => Promise.resolve(fakeDaemon(agents)),
  });
  try {
    const addr = await server1.start();
    assert.equal(addr.host, "127.0.0.1");
    const url = `http://${addr.host}:${addr.port}/alerts`;

    // 1. 无 token / 错误 token -> 401
    const unauth = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: "evt-0", source: "prom", title: "x", body: "y" }),
    });
    assert.equal(unauth.status, 401);

    // 2. 非法 payload -> 400
    const bad = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ eventId: "" }),
    });
    assert.equal(bad.status, 400);

    // 3. 首次告警投递 -> 200 deduplicated=false
    const ok1 = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-100",
        source: "alertmanager",
        severity: "critical",
        title: "Pod OOMKilled",
        body: "worker-3 exceeded 8Gi",
      }),
    });
    assert.equal(ok1.status, 200);
    assert.deepEqual(await ok1.json(), {
      ok: true,
      deduplicated: false,
      eventId: "evt-100",
      agentId: "agent-orch",
    });
    assert.equal(agents.get("agent-orch")!.sent.length, 1);

    // 4. 重复 eventId -> 200 deduplicated=true，不重复派发
    const dup = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-100",
        source: "alertmanager",
        severity: "critical",
        title: "Pod OOMKilled",
        body: "worker-3 exceeded 8Gi",
      }),
    });
    assert.equal(dup.status, 200);
    assert.deepEqual(await dup.json(), { ok: true, deduplicated: true, eventId: "evt-100" });
    assert.equal(agents.get("agent-orch")!.sent.length, 1);

    // 5. 已归档目标 agent -> 422
    const stale = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-200",
        source: "alertmanager",
        title: "Disk Full",
        body: "95%",
        agentId: "agent-archived",
      }),
    });
    assert.equal(stale.status, 422);
    await server1.stop();

    // 6. 重启后持久化去重仍然生效
    const server2 = new AlertWebhookServer({
      port: 0,
      token,
      defaultAgentId: "agent-orch",
      statePath,
      daemon: () => Promise.resolve(fakeDaemon(agents)),
    });
    try {
      const addr2 = await server2.start();
      const dupAfterRestart = await fetch(`http://${addr2.host}:${addr2.port}/alerts`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          eventId: "evt-100",
          source: "alertmanager",
          title: "Pod OOMKilled",
          body: "worker-3 exceeded 8Gi",
        }),
      });
      assert.equal(dupAfterRestart.status, 200);
      assert.deepEqual(await dupAfterRestart.json(), { ok: true, deduplicated: true, eventId: "evt-100" });
      assert.equal(agents.get("agent-orch")!.sent.length, 1);
    } finally {
      await server2.stop();
    }
  } finally {
    await server1.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
