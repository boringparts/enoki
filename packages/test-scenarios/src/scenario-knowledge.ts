import { topologyWithStatusAndProbeLinksSchema } from "@enoki/core";

import type { NetworkScenario } from "./network-scenarios.ts";
import { scenarioRequest, type ScenarioContext } from "./scenario-client.ts";

const knowledge = {
  "hybrid-home": {
    targetProbe: "switch-http",
    name: "家庭交换机",
    pointer: "在家庭局域网访问 http://switch.enoki.test:8080 查看管理页。",
    taboo: "保留交换机的管理地址 192.168.10.2。",
    title: "交换机管理页失联",
    verdict: "先核对 DNS 虚拟地址的归属，再从家庭路由器访问管理页。",
    finding: "家庭路由器记录了解析地址和管理页的 HTTP 状态。",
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
} satisfies Record<NetworkScenario, object>;

/** Seeds one node guardrail plus open and archived cases through the public center API after the scenario baseline is loaded. */
export async function loadScenarioKnowledge(
  { url, adminToken }: Pick<ScenarioContext, "url" | "adminToken">,
  name: NetworkScenario,
) {
  const scenario = knowledge[name];
  const response = await scenarioRequest(
    url,
    "GET",
    "topology?include=status,probeLinks",
    adminToken,
  );
  const topology = topologyWithStatusAndProbeLinksSchema.parse(
    await response.json(),
  );
  const nodeId =
    "targetProbe" in scenario
      ? topology.probeLinks.find(
          (link) => link.probeId === scenario.targetProbe,
        )?.targetId
      : topology.nodes.find((node) => node.title === scenario.node)?.nodeId;
  if (nodeId === undefined)
    throw new Error(`Missing knowledge target in scenario: ${name}`);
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
    ...("name" in scenario ? { name: scenario.name } : {}),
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
