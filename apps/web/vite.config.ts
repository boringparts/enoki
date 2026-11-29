import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiBaseUrl =
    process.env.VITE_API_BASE_URL ??
    env.VITE_API_BASE_URL ??
    "http://127.0.0.1:3000";
  return {
    plugins: [vue(), tailwindcss()],
    server: {
      host: true,
      proxy: {
        "/api": apiBaseUrl,
      },
    },
    preview: {
      proxy: {
        "/api": apiBaseUrl,
      },
    },
  };
});
