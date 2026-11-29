import { createRouter, createWebHistory } from "vue-router";

import CaseView from "./CaseView.vue";
import FleetView from "./FleetView.vue";
import GlobalView from "./GlobalView.vue";
import NodeView from "./NodeView.vue";
import TopologyView from "./TopologyView.vue";

export const views = [
  { path: "/", name: "global", title: "全局" },
  { path: "/topology", name: "topology", title: "拓扑" },
  { path: "/nodes", name: "nodes", title: "节点" },
  { path: "/cases", name: "cases", title: "案卷" },
] as const;

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    ...views.map(({ path, name }) => ({
      path,
      name,
      component:
        name === "nodes"
          ? FleetView
          : name === "topology"
            ? TopologyView
            : name === "global"
              ? GlobalView
              : CaseView,
    })),
    { path: "/nodes/:nodeId", name: "node", component: NodeView, props: true },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
