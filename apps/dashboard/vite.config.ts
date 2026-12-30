import tailwind from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
const api = process.env.API_URL ?? 'http://127.0.0.1:4000';
export default defineConfig({
  plugins: [vue(), tailwind()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@deployos/contracts': fileURLToPath(new URL('../../packages/contracts/src/index.ts', import.meta.url)),
    },
  },
  server: { port: 5173, proxy: { '/api': { target: api, ws: true } } },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          charts: ['echarts/core', 'vue-echarts'],
          vue: ['vue', 'vue-router', 'pinia', '@tanstack/vue-query'],
        },
      },
    },
  },
});
