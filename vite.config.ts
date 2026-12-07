import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["icon.svg", "voice-cues/*.wav", "voice-vad/*"],
      workbox: {
        maximumFileSizeToCacheInBytes: 20 * 1024 * 1024,
        globPatterns: ["**/*.{js,css,html,svg,png,ico,wav,onnx,wasm,mjs,txt}"],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallbackDenylist: [/^\/api\//],
      },
      manifest: {
        name: "语音陪伴助手",
        short_name: "语音助手",
        description: "固定人设、可控记忆的睡前语音陪伴应用",
        theme_color: "#0d1515",
        background_color: "#0d1515",
        display: "standalone",
        start_url: "/",
        lang: "zh-CN",
        icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
      },
    }),
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:8788", ws: true },
    },
  },
  preview: { port: 4173, host: "0.0.0.0" },
});
