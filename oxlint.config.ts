import lintConfiguration from "@enoki/tooling-config/oxlint";
import { defineConfig } from "oxlint";

const restrictedEchartsPaths = [
  {
    name: "echarts",
    message:
      "Import Apache ECharts only through apps/web/src/charts/ adapter modules.",
  },
];

const restrictedEchartsPatterns = [
  {
    group: ["echarts/*", "echarts/**"],
    message: "Import Apache ECharts subpaths only inside apps/web/src/charts/.",
  },
];

const toastImportNames = [
  "ToastAction",
  "ToastArrow",
  "ToastClose",
  "ToastDescription",
  "ToastPortal",
  "ToastPositioner",
  "ToastProvider",
  "ToastRoot",
  "ToastTitle",
  "ToastViewport",
  "createToastManager",
  "injectToastProviderContext",
  "useToastManager",
];

const restrictedRekaToastMessage =
  "Use apps/web/src/ui/toast.ts and ToastHost.vue instead of importing reka-ui Toast primitives directly.";

const restrictedRekaToastPaths = [
  {
    name: "reka-ui",
    importNames: toastImportNames,
    message: restrictedRekaToastMessage,
  },
  {
    name: "reka-ui/vapor",
    importNames: toastImportNames,
    message: restrictedRekaToastMessage,
  },
  {
    name: "reka-ui/namespaced",
    importNames: ["Toast"],
    message: restrictedRekaToastMessage,
  },
];

const restrictedRekaToastPatterns = [
  {
    group: ["reka-ui/dist/Toast/*"],
    message:
      "Use apps/web/src/ui/toast.ts and ToastHost.vue instead of importing reka-ui Toast internals.",
  },
];

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      files: ["apps/web/**/*.{ts,mts,tsx,vue}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [...restrictedEchartsPaths, ...restrictedRekaToastPaths],
            patterns: [
              ...restrictedEchartsPatterns,
              ...restrictedRekaToastPatterns,
            ],
          },
        ],
      },
    },
    {
      files: ["apps/web/src/charts/**/*.{ts,vue}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: restrictedRekaToastPaths,
            patterns: restrictedRekaToastPatterns,
          },
        ],
      },
    },
    {
      files: ["apps/web/src/ui/toast.ts", "apps/web/src/ui/ToastHost.vue"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: restrictedEchartsPaths,
            patterns: restrictedEchartsPatterns,
          },
        ],
      },
    },
  ],
});
