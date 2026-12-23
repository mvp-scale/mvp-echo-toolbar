import { defineConfig, createLogger, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { ortAssetsPlugin, ortAlias } from './vite-ort-assets';
import { ORT_ASSET_DIR } from './app/renderer/app/webgpu/ort-wasm';

// Dev-only plugin: serves model files at /model-files/* from the local sherpa_onnx_models directory
function serveModelFiles(): Plugin {
  const modelDir = path.resolve(__dirname, 'sherpa_onnx_models/sherpa-onnx-nemo-parakeet-ctc-0.6b-en-int8');
  return {
    name: 'serve-model-files',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/model-files/')) {
          const fileName = req.url.replace('/model-files/', '');
          const filePath = path.join(modelDir, fileName);
          if (fs.existsSync(filePath)) {
            const stat = fs.statSync(filePath);
            res.setHeader('Content-Length', stat.size);
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            fs.createReadStream(filePath).pipe(res);
            return;
          }
          res.statusCode = 404;
          res.end('Model file not found');
          return;
        }
        next();
      });
    },
  };
}

// ORT's bundle names its wasm through `new URL(..., import.meta.url)`, which vite
// would emit as a hashed second copy (25 MB). Pin it to the one place the worker's
// wasmPaths points at, so the build holds a single copy. The ORT chunk is built by
// the worker pipeline, so this applies to both it and the main build.
const pinOrtWasm = (asset: { name?: string }) => (asset.name?.endsWith('.wasm')
  ? `${ORT_ASSET_DIR}/[name][extname]`
  : 'assets/[name]-[hash][extname]');

// A relative asset (new URL('./x', import.meta.url), CSS url(), html src) that is missing at build time is only a
// Vite WARNING: the build succeeds and the URL ships unresolved, then fails at runtime (the canary clip once did, for
// every WebGPU model, on a clean checkout). In a build that warning is an error.
const MISSING_ASSET = /doesn't exist at build time/;
function buildLogger(command: 'build' | 'serve') {
  const logger = createLogger();
  if (command !== 'build') return logger;
  // new URL(...) reports through warnOnce, CSS url() and html through warn: guard both.
  for (const level of ['warn', 'warnOnce'] as const) {
    const orig = logger[level].bind(logger);
    logger[level] = (msg, options) => {
      if (MISSING_ASSET.test(msg)) throw new Error(`build refused: ${msg.replace(/\x1b\[[0-9;]*m/g, '').trim()}`);
      orig(msg, options);
    };
  }
  return logger;
}

export default defineConfig(({ command }) => ({
  customLogger: buildLogger(command),
  plugins: [react(), serveModelFiles(), ortAssetsPlugin(__dirname)],
  root: './app/renderer',
  base: './',
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'app/renderer/index.html'),
        popup: path.resolve(__dirname, 'app/renderer/popup.html'),
        welcome: path.resolve(__dirname, 'app/renderer/welcome.html'),
        panel: path.resolve(__dirname, 'app/renderer/panel.html'),
      },
      output: { assetFileNames: pinOrtWasm },
    },
  },
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './app/renderer') },
      // One onnxruntime-web, the copy parakeet.js nests, so the wasm files the
      // build copies (vite-ort-assets.ts) are the same build as the JS.
      ortAlias(__dirname),
    ],
  },
  server: {
    port: 5175,
    strictPort: true,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    hmr: true,
    fs: {
      allow: ['../..'],
    },
  },
  optimizeDeps: {
    exclude: ['electron', 'onnxruntime-web'],
  },
  worker: {
    format: 'es',
    rollupOptions: { output: { assetFileNames: pinOrtWasm } },
  },
}));
