import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Manifest, type Plugin } from 'vite';

function offlineShell(): Plugin {
  return {
    name: 'z-reader-offline-shell',
    apply: 'build',
    async writeBundle({ dir }) {
      const output = resolve(dir ?? 'dist');
      const manifest: Manifest = JSON.parse(await readFile(resolve(output, '.vite/manifest.json'), 'utf8'));
      const assets = new Set<string>();
      const visited = new Set<string>();

      function collect(key: string) {
        if (visited.has(key)) return;
        visited.add(key);
        const chunk = manifest[key];
        if (!chunk) throw new Error(`Missing offline shell bundle: ${key}`);
        assets.add('/' + chunk.file);
        for (const css of chunk.css ?? []) assets.add('/' + css);
        for (const dependency of chunk.imports ?? []) collect(dependency);
      }

      for (const entry of ['index.html', 'src/app/page.tsx', 'src/app/login/route.tsx']) collect(entry);
      const workerPath = resolve(output, 'sw.js');
      const source = await readFile(workerPath, 'utf8');
      const precache = JSON.stringify([...assets].sort());
      const html = await readFile(resolve(output, 'index.html'));
      const version = createHash('sha256').update(source).update(html).update(precache)
        .digest('hex').slice(0, 16);
      await writeFile(workerPath, source
        .replace('z-reader-spa-dev', `z-reader-spa-${version}`)
        .replace('/* build:precache */ []', precache));
    },
  };
}

export default defineConfig(({ mode }) => {
  const root = import.meta.dirname;
  const devPrefixes = ['APP_PORT', 'DEV_API_URL', 'DEV_ALLOWED_HOSTS'];
  const env = {
    ...loadEnv(mode, resolve(root, '..'), devPrefixes),
    ...loadEnv(mode, root, devPrefixes),
  };
  return {
    plugins: [react(), offlineShell()],
    resolve: { alias: { '@': resolve(root, 'src') } },
    server: {
      host: '0.0.0.0',
      port: 3000,
      strictPort: true,
      allowedHosts: (env.DEV_ALLOWED_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean),
      proxy: {
        '^/api(?:/|$)': {
          target: env.DEV_API_URL || `http://127.0.0.1:${env.APP_PORT || '8080'}`,
          proxyTimeout: 120_000,
        },
      },
    },
    build: { manifest: true, assetsInlineLimit: 0 },
  };
});
