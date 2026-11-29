import { createRouter, createWebHistory } from "vue-router";

import FleetView from "./FleetView.vue";
import GlobalView from "./GlobalView.vue";
import NodeView from "./NodeView.vue";
import SectionView from "./SectionView.vue";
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
    ...views.map(({ path, name, title }) => ({
      path,
      name,
      component:
        name === "nodes"
          ? FleetView
          : name === "topology"
            ? TopologyView
            : name === "global"
              ? GlobalView
              : SectionView,
      props: name === "cases" ? { title } : false,
    })),
    { path: "/nodes/:nodeId", name: "node", component: NodeView, props: true },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
