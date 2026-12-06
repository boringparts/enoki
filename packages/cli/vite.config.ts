import { defineConfig } from "vite";

/**
 * Bundles the CLI and inlines the private core workspace so the published package
 * installs with only public npm dependencies.
 *
 * Public runtime dependencies stay external so npm resolves a single copy of each.
 */
export default defineConfig({
  build: {
    target: "node24",
    lib: {
      entry: "src/cli.ts",
      formats: ["es"],
      fileName: () => "cli.js",
    },
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      external: [
        /^node:/u,
        "@boringparts/cli-contract",
        "@boringparts/cli-contract/node",
        "fast-string-width",
        "zod",
      ],
      output: {
        codeSplitting: false,
      },
    },
  },
});
