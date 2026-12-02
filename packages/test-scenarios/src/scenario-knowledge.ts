import { fleetSurfaceSchema } from "@enoki/core";

import type { NetworkScenario } from "./network-scenarios.ts";
import { scenarioRequest, type ScenarioContext } from "./scenario-client.ts";

const knowledge = {
  "standard-home": {
    node: "Home router",
    pointer: "从家庭局域网用 ops 账号连接，查看 /etc/config/network。",
    taboo: "保留现有防火墙规则。",
    title: "无线漫游后偶发断网",
    verdict: "先对照路由器租约和终端切换接入点的时间。",
    finding: "有线设备同期仍可解析域名。",
  },
  "bypass-gateway": {
    node: "Bypass router",
    pointer: "从主路由连接，查看 /etc/config/dhcp。",
    taboo: "切换旁路角色前确认地址租约。",
    title: "旁路切换时网关冲突",
    verdict: "两台设备曾同时声明虚拟网关地址。",
    finding: "直连主路由可以绕过受影响的路径。",
  },
  "all-in-one": {
    node: "Virtualization host",
    pointer: "通过管理网连接，查看 /etc/network/interfaces。",
    taboo: "勿在来宾运行时重建共享网桥。",
    title: "宿主升级后存储来宾失联",
    verdict: "正在核对宿主网桥和来宾接口的映射。",
    finding: "管理网可达，存储来宾仍在运行。",
  },
  "vps-fleet": {
    node: "VPS 1",
    pointer: "从维护跳板用 ops 账号连接，查看 /etc/systemd/network/。",
    taboo: "保留公网管理入口所在的接口。",
    title: "云主机间歇性断联",
    verdict: "暂时集中排查共享网关与组网路径。",
    finding: "三个站点的断联时刻并不一致。",
  },
} satisfies Record<NetworkScenario, object>;

/** Seeds one node guardrail plus open and archived cases through the public center API after the scenario baseline is loaded. */
export async function loadScenarioKnowledge(
  { url, adminToken }: Pick<ScenarioContext, "url" | "adminToken">,
  name: NetworkScenario,
) {
  const scenario = knowledge[name];
  const response = await scenarioRequest(url, "GET", "nodes", adminToken);
  const fleet = fleetSurfaceSchema.parse(await response.json());
  const node = fleet.nodes.find(({ title }) => title === scenario.node);
  if (node === undefined)
    throw new Error(`Scenario node is missing: ${scenario.node}`);
  const { nodeId } = node;
  const openCaseId = `${name}-investigation`;
  const archivedCaseId = `${name}-migration`;
  async function write(
    method: string,
    path: string,
    payload: object,
  ): Promise<void> {
    const reply = await scenarioRequest(url, method, path, adminToken, payload);
    await reply.body?.cancel();
  }
  await write("PUT", `nodes/${encodeURIComponent(nodeId)}/guardrail`, {
    pointer: [scenario.pointer],
    taboo: [scenario.taboo],
  });
  await write("POST", "cases", {
    caseId: openCaseId,
    title: scenario.title,
    verdict: scenario.verdict,
    nodeIds: [nodeId],
  });
  await write("POST", `cases/${openCaseId}/entries`, {
    kind: "finding",
    text: scenario.finding,
  });
  await write("POST", "cases", {
    caseId: archivedCaseId,
    title: "管理地址迁移",
    verdict: "确认维护入口能否继续使用。",
    nodeIds: [nodeId],
  });
  await write("POST", `cases/${archivedCaseId}/archive`, {
    verdict: "配置已迁移，新旧地址的接续已验证。",
    exemption: "一次性地址迁移，旧入口已关闭。",
  });
  return { nodeId, openCaseId, archivedCaseId };
}
