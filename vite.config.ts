import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createWorkerProxy(ws = false) {
  return {
    target: 'http://127.0.0.1:8787',
    changeOrigin: true,
    ws,
    configure(proxy: {
      on: (
        event: string,
        handler: (
          proxyReq: { setHeader: (name: string, value: string) => void },
          req: { headers: Record<string, string | string[] | undefined> },
        ) => void,
      ) => void;
    }) {
      const syncOrigin = (
        proxyReq: { setHeader: (name: string, value: string) => void },
        req: { headers: Record<string, string | string[] | undefined> },
      ) => {
        const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
        const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
        if (host && origin && (origin === `http://${host}` || origin === `https://${host}`)) {
          proxyReq.setHeader('origin', 'http://127.0.0.1:8787');
        }
      };
      proxy.on('proxyReq', syncOrigin);
      if (ws) proxy.on('proxyReqWs', syncOrigin);
    },
  };
}

export default defineConfig({
  plugins: [react()],
  resolve: process.env.VITEST
    ? {
        alias: {
          'cloudflare:workers': path.resolve(__dirname, 'test/helpers/cloudflare-workers-shim.ts'),
        },
      }
    : undefined,
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'vendor-icons';
          }
          if (id.includes('node_modules/qrcode')) {
            return 'vendor-qr';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': createWorkerProxy(true),
      '/userapi': createWorkerProxy(false),
      '/img': createWorkerProxy(false),
      '/qr.png': createWorkerProxy(false),
      '/openapi.json': createWorkerProxy(false),
      '/mcp': createWorkerProxy(false),
      '/oauth': createWorkerProxy(false),
    },
  },
});
