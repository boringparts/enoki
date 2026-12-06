import { createRouter, createWebHistory } from "vue-router";

import CaseView from "./views/CaseView.vue";
import GlobalView from "./views/GlobalView.vue";
import NodeDirectoryView from "./views/NodeDirectoryView.vue";
import NodeView from "./views/NodeView.vue";
import TopologyView from "./views/TopologyView.vue";

export const views = [
  { path: "/", name: "global", title: "主页" },
  { path: "/topology", name: "topology", title: "拓扑" },
  { path: "/nodes", name: "nodes", title: "节点目录" },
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
          ? NodeDirectoryView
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
