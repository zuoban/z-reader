import { defineConfig } from '@playwright/test';

const local = 'http://127.0.0.1:18766/z-reader/';
export default defineConfig({
  testDir: './demo',
  workers: 1,
  timeout: 45000,
  use: { baseURL: process.env.DEMO_URL || local, locale: 'zh-CN' },
  webServer: process.env.DEMO_URL ? undefined : {
    command: 'vite preview --base /z-reader/ --outDir dist-demo --host 127.0.0.1 --port 18766 --strictPort',
    url: local,
  },
});
