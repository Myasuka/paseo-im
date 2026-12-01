import dns from "node:dns";
import net from "node:net";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { imSettings } from "./shared/settings.ts";
import {
  choicesRpc,
  connectRpc,
  disconnectRpc,
  listRpc,
  pairingPollRpc,
  pairingStartRpc,
  reviewRpc,
  revokeRpc,
  saveRpc,
  testRpc,
} from "./shared/contracts.ts";
import { Manager } from "./server/manager.ts";
import { dataRoot, paseoHome } from "./server/paths.ts";

// 双栈域名在部分环境存在 IPv6 黑洞（如 WSL2 下仅 IPv4 可达），而带不可达 A 记录的多地址
// 代理池需要 Node Happy Eyeballs（autoSelectFamily）自动故障转移到可用地址。因此默认保留
// Node 原生双栈竞速回退，仅在显式设置 PASEO_IM_IPV4_FIRST=1 时切换为 ipv4first。
if (process.env.PASEO_IM_IPV4_FIRST === "1") {
  dns.setDefaultResultOrder("ipv4first");
  net.setDefaultAutoSelectFamily(false);
}

export default function contribute(server: PluginServerContext) {
  const manager = new Manager(paseoHome, dataRoot);
  const settings = server.registerSettings(imSettings);
  manager.setSettingsReader(async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : imSettings.schema.parse({});
  });

  server.handle(listRpc, () => manager.list());
  server.handle(choicesRpc, () => manager.choices());
  server.handle(connectRpc, (input) => manager.connect(input));
  server.handle(saveRpc, (input) => manager.save(input));
  server.handle(disconnectRpc, ({ id }) => manager.disconnect(id));
  server.handle(revokeRpc, ({ id, chatId }) => manager.revoke(id, chatId));
  server.handle(reviewRpc, ({ id, chatId, approve }) => manager.review(id, chatId, approve));
  server.handle(pairingStartRpc, ({ channel, connectionId, mode }) => manager.pairingStart(channel, connectionId, mode));
  server.handle(pairingPollRpc, ({ attemptId }) => manager.pairingPoll(attemptId));
  server.handle(testRpc, ({ id }) => manager.test(id));
  const removePermissionHook = server.addHook("agent.permission.after", async ({ agent, requestId }) => {
    await manager.onPermissionResolved(agent.id, requestId).catch(() => {});
  });
  const removeTurnAfterHook = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
    await manager.onAgentTurnAfter(agent.id, turnId, outcome).catch(() => {});
  });

  manager.start();
  return () => {
    removePermissionHook();
    removeTurnAfterHook();
    void manager.stop();
  };
}
