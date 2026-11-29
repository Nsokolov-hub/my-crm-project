import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { versionedAsset } from './src/pwa/workerPolicy';

export default defineConfig(({ command }) => {
  const productionBuild = command === 'build';
  const buildId = productionBuild ? process.env.CRM_BUILD_ID || randomUUID() : 'development';
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(buildId)) {
    throw new Error('CRM_BUILD_ID must contain 1–100 letters, digits, dots, dashes or underscores');
  }
  const disableWorker = process.env.CRM_DISABLE_SERVICE_WORKER === '1';
  let outputDirectory: string;

  return {
    define: {
      __CRM_BUILD_ID__: JSON.stringify(buildId),
      __CRM_SERVICE_WORKER_ENABLED__: JSON.stringify(productionBuild && !disableWorker),
    },
    plugins: [
      react(),
      {
        name: 'crm-release-metadata',
        apply: 'build',
        configResolved(config) {
          outputDirectory = resolve(config.root, config.build.outDir);
        },
        generateBundle() {
          this.emitFile({
            type: 'asset',
            fileName: 'release.json',
            source: `${JSON.stringify({ build_id: buildId })}\n`,
          });
        },
      },
      VitePWA({
        strategies: 'injectManifest',
        srcDir: disableWorker ? 'src/pwa/disable' : 'src',
        filename: 'sw.ts',
        scope: '/',
        injectRegister: false,
        registerType: 'prompt',
        // The manifest is a public file served with revalidation and is outside precache.
        manifest: false,
        injectManifest: {
          injectionPoint: disableWorker ? undefined : 'self.__WB_MANIFEST',
          dontCacheBustURLsMatching: versionedAsset,
          globPatterns: [
            'index.html',
            'assets/**/*.{js,css,woff2,woff,ttf,eot,svg,png,jpg,jpeg,gif,webp,avif}',
            'icons/{icon-192,icon-512,icon-maskable-512,apple-touch-icon}.png',
          ],
          manifestTransforms: [
            async (manifest) => ({
              // A partial rollout or a misrouted HTML response must fail installation.
              manifest: await Promise.all(
                manifest.map(async (entry) => {
                  const bytes = await readFile(resolve(outputDirectory, entry.url));
                  const integrity = `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
                  return { ...entry, integrity };
                }),
              ),
            }),
          ],
        },
      }),
    ],
    server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8000' } },
    test: {
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
      restoreMocks: true,
      exclude: [...configDefaults.exclude, 'e2e/**'],
    },
    build: { sourcemap: false },
  };
});
