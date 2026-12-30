import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Manifest, type Plugin } from 'vite';

function stripFontsourceWoff(): Plugin {
  const fontsourceCss = /[\\/]node_modules[\\/]@fontsource[\\/].+\.css$/;
  const woffSrc = /,\s*url\([^)]+\.woff\)\s*format\(['"]woff['"]\)/g;
  return {
    name: 'z-reader-strip-fontsource-woff',
    enforce: 'pre',
    apply: 'build',
    transform(code, id) {
      const filePath = id.split('?')[0];
      if (!fontsourceCss.test(filePath)) return null;
      const next = code.replace(woffSrc, '');
      return next === code ? null : { code: next, map: null };
    },
  };
}

export const OFFLINE_SHELL_ENTRIES = [
  'index.html',
  'src/app/page.tsx',
  'src/app/login/route.tsx',
  'src/app/shelf/route.tsx',
  'src/components/AppToaster.tsx',
] as const;

export async function injectOfflineShell(outputDir: string) {
  const output = resolve(outputDir);
  const manifest: Manifest = JSON.parse(await readFile(resolve(output, '.vite/manifest.json'), 'utf8'));
  const assets = new Set<string>();
  const visited = new Set<string>();

  function addBundle(file: string) {
    if (!/^assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/.test(file)) {
      throw new Error(`Invalid offline bundle: ${file}`);
    }
    assets.add('/' + file);
  }

  function collect(key: string) {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    if (!chunk) throw new Error(`Missing offline shell bundle: ${key}`);
    addBundle(chunk.file);
    for (const css of chunk.css ?? []) addBundle(css);
    for (const dependency of chunk.imports ?? []) collect(dependency);
  }

  for (const entry of OFFLINE_SHELL_ENTRIES) collect(entry);
  const workerPath = resolve(output, 'sw.js');
  const source = await readFile(workerPath, 'utf8');
  const marker = 'const BUILD_ASSETS = [];';
  const readerMarker = 'const READER_ASSETS = [];';
  if (!source.includes(marker) || !source.includes(readerMarker) || !source.includes('z-reader-spa-dev')) {
    throw new Error('Missing service worker build markers');
  }
  const html = await readFile(resolve(output, 'index.html'));
  const themeInit = await readFile(resolve(output, 'theme-init.js'));
  const webManifest = await readFile(resolve(output, 'manifest.json'), 'utf8');
  const hash = createHash('sha256').update(source).update(html).update(themeInit).update(webManifest);
  for (const { src } of JSON.parse(webManifest).icons) {
    if (!/^\/icons\/[\w-]+\.(?:png|svg)$/.test(src)) {
      throw new Error(`Invalid offline icon: ${src}`);
    }
    if (assets.has(src)) continue;
    assets.add(src);
    hash.update(await readFile(resolve(output, src.slice(1))));
  }
  const precache = JSON.stringify([...assets].sort());
  // A downloaded book must also reopen on a cold start, including lazy sheets and stages.
  // Exclude online-only shelf dialogs, TTS runtime, and font packs never loaded offline.
  const OFFLINE_EXCLUDED_RE = /(?:^|\/)(?:@fontsource\/|reader-fonts-(?:editorial|classic)|ReadingStatsDialog|LibrarySearchDialog|ReparseDialog|CategoryManagerSheet|BookMetadataDialog|ReaderTTSRuntime|ReaderBookmarksSheet|ReaderSelectionActions|PrivacyDialog|OpdsDialog|UploadDialog|ShelfUploadFeedback|book-mutations-api|book-upload)/;
  const shell = new Set(assets);
  for (const [key, chunk] of Object.entries(manifest)) {
    if (OFFLINE_EXCLUDED_RE.test(key)) continue;
    if (/\.(js|css)$/.test(chunk.file)) collect(key);
  }
  const reader = JSON.stringify([...assets].filter(path => !shell.has(path)).sort());
  const version = hash.update(precache).update(reader).digest('hex').slice(0, 16);
  await writeFile(workerPath, source
    .replace('z-reader-spa-dev', `z-reader-spa-${version}`)
    .replace(readerMarker, `const READER_ASSETS = ${reader};`)
    .replace(marker, `const BUILD_ASSETS = ${precache};`));
}

function offlineShell(): Plugin {
  return {
    name: 'z-reader-offline-shell',
    apply: 'build',
    async writeBundle({ dir }) {
      await injectOfflineShell(dir ?? 'dist');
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
    plugins: [stripFontsourceWoff(), react(), mode === 'demo' ? {
      name: 'static-demo',
      async generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'social-preview.jpg',
          source: await readFile(resolve(root, '../docs/social-preview.jpg')),
        });
      },
      transformIndexHtml(html) {
        const image = 'https://zuoban.github.io/z-reader/social-preview.jpg';
        return html.replace(/<link rel="(?:manifest|related)"[^>]*>/g, '')
          .replace('<head>', '<head><meta name="robots" content="noindex">')
          .replace('<meta name="twitter:card" content="summary" />', `<meta name="twitter:card" content="summary_large_image" />
    <meta property="og:image" content="${image}" />
    <meta name="twitter:image" content="${image}" />`);
      },
    } : offlineShell()],
    resolve: { alias: { '@': resolve(root, 'src') } },
    server: {
      host: '0.0.0.0',
      port: 3000,
      strictPort: true,
      allowedHosts: (env.DEV_ALLOWED_HOSTS ?? '').split(',').map(host => host.trim()).filter(Boolean),
      proxy: {
        '^/(?:api|opds)(?:/|[?]|$)': {
          target: env.DEV_API_URL || `http://127.0.0.1:${env.APP_PORT || '8080'}`,
          proxyTimeout: 120_000,
        },
      },
    },
    build: {
      manifest: true,
      assetsInlineLimit: 0,
      license: { fileName: 'third-party-licenses.txt' },
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler|react-router)[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor-icons',
                test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
                minShareCount: 2,
                priority: 20,
              },
              {
                name: 'app-core',
                test: /(?:[\\/]node_modules[\\/]clsx[\\/]|[\\/]src[\\/](?:components[\\/](?:ui[\\/]|AppShell\.tsx|ThemeProvider\.tsx)|hooks[\\/](?:useAuth\.ts|useAppearance\.ts)|lib[\\/](?:utils|toast|navigation|lazy-module|lazy-component|library-access|auth-api|offline-books-index|theme-settings|reader-theme-presets|client-metrics|config)\.ts|locales[\\/]index\.ts|app[\\/]route-loaders\.ts))/,
                priority: 15,
              },
              {
                name: 'library-api',
                test: /[\\/]src[\\/]lib[\\/](?:api|reader-locator|reading-stats)\.ts/,
                priority: 14,
              },
              {
                name: 'shelf-core',
                test: /[\\/]src[\\/](?:components[\\/]shelf[\\/]constants\.ts|lib[\\/]shelf-grid\.ts)/,
                priority: 12,
              },
              {
                name: 'reader-core',
                test: /[\\/]src[\\/](?:components[\\/]reader[\\/]ReaderTTSControlTrigger\.tsx|hooks[\\/](?:useReaderChrome|useReaderThemeState|useServerReader)\.ts|hooks[\\/]reader[\\/](?:domLocator|scrollPaging)\.ts|lib[\\/](?:reader-annotations|reader-page|reader-ui)\.ts|lib[\\/]tts[\\/](?:audio-cache|reader-audio)\.ts)/,
                priority: 12,
              },
            ],
          },
        },
      },
    },
  };
});
