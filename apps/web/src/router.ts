import { createRouter, createWebHistory } from "vue-router";

import SectionView from "./SectionView.vue";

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
      component: SectionView,
      props: { title },
    })),
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});
