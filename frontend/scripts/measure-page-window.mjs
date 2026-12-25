// From frontend: node scripts/measure-page-window.mjs
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const server = await createServer({
  server: { host: '127.0.0.1', port: 34180, strictPort: true, open: false },
  plugins: [{
    name: 'synthetic-page-window',
    configureServer(vite) {
      vite.middlewares.use('/measure.html', async (_, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(await vite.transformIndexHtml('/measure.html',
          '<!doctype html><html><head></head><body><main style="height:100vh"></main></body></html>'));
      });
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
    args: ['--enable-precise-memory-info'],
  });
  for (const format of ['pdf', 'cbz']) {
    for (const count of [500, 1000, 3000]) {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5,
      });
      await page.goto('http://127.0.0.1:34180/measure.html');
      const metrics = await page.evaluate(async ({ count, format }) => {
        await import('/src/app/globals.css');
        await import('/src/app/styles/reader.css');
        const { PagedPDFStage } = await import('/src/hooks/reader/pagedStage.ts');
        const { DEFAULT_READER_THEME } = await import('/src/hooks/useReaderTheme.ts');
        const sections = Array.from({ length: count }, (_, index) => ({
          index, width: format === 'pdf' ? 612 : 1200,
          height: (format === 'pdf' ? 612 : 1200) * (1.2 + index % 3 / 10),
        }));
        // Pre-encode six rasters. Individual object URLs keep image requests distinct.
        const images = new Map();
        for (const width of [1200, 2000]) {
          for (let i = 0; i < 3; i++) {
            const canvas = new OffscreenCanvas(width, Math.round(width * (1.2 + i / 10)));
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, width, canvas.height);
            ctx.fillStyle = '#333';
            for (let line = 60; line < canvas.height; line += 45) {
              ctx.fillRect(45, line, width - 90, 8);
            }
            images.set(`${width}-${i}`, await canvas.convertToBlob());
          }
        }
        const urls = new Map();
        const main = document.querySelector('main');
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        let peakSlots = 0, peakHeap = 0, peakRGBA = 0, samples = 0;
        const sample = () => {
          samples++;
          peakHeap = Math.max(peakHeap, performance.memory.usedJSHeapSize);
          peakSlots = Math.max(peakSlots, main.querySelectorAll('.zr-pdf-page').length);
          let bytes = 0;
          for (const image of main.querySelectorAll('img')) {
            bytes += image.naturalWidth * image.naturalHeight * 4;
          }
          peakRGBA = Math.max(peakRGBA, bytes);
        };
        const waitForPage = async (index) => {
          for (let i = 0; i < 120; i++) {
            await frame();
            sample();
            if (main.querySelector(`[data-page-index="${index}"] img[data-loaded]`)) return;
          }
          throw new Error(`Missing page ${index}`);
        };
        await frame();
        const start = performance.now();
        const stage = new PagedPDFStage(main, {
          bookId: 'synthetic', manifest: { format, sections },
          theme: { ...DEFAULT_READER_THEME, flow: 'scrolled' },
          bindReaderDocument() {}, onRelocate() {},
          fetchPageText: async page => ({ page, spans: [{
            text: `Page ${page}`, index: 0, left: 0, top: 0, width: 1, height: 0.1,
          }] }),
          pageImageUrl(index, width) {
            const size = format === 'cbz' ? 1200 : width;
            const key = `${size}-${index}`;
            if (!urls.has(key)) {
              urls.set(key, URL.createObjectURL(images.get(`${size}-${index % 3}`)));
            }
            return urls.get(key);
          },
        });
        await Promise.all([
          stage.goToReadyPage(0, null, new AbortController().signal),
          waitForPage(0),
        ]);
        const opened = performance.now();
        main.querySelector('[aria-label="放大页面"]').click();
        await waitForPage(0);
        const zoomed = performance.now();
        const scroll = main.querySelector('.zr-pdf-scroll');
        const distance = scroll.scrollHeight - scroll.clientHeight;
        for (let i = 1; i <= 24; i++) {
          scroll.scrollTop = distance * i / 24;
          await frame();
          sample();
        }
        await waitForPage(count - 1);
        const elapsed = performance.now() - zoomed;
        const finalIndex = stage.pageIndex;
        stage.destroy();
        for (const url of urls.values()) URL.revokeObjectURL(url);
        return {
          format, count, openMs: Math.round(opened - start), zoomMs: Math.round(zoomed - opened),
          scrollMs: Math.round(elapsed), finalIndex, peakSlots, samples,
          peakJSHeapMiB: +(peakHeap / 1048576).toFixed(2),
          peakMountedRGBAMiB: +(peakRGBA / 1048576).toFixed(2),
        };
      }, { count, format });
      process.stdout.write(`${JSON.stringify(metrics)}\n`);
      assert.equal(metrics.finalIndex, count - 1);
      assert.ok(metrics.peakSlots <= 4);
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
