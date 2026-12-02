import { expect, type Page } from '@playwright/test';

import { test, uploadBook } from './library';

const pageCount = 320;
const missingQuery = 'z-reader benchmark phrase absent from all pages';

function longPdf(variant: string): Buffer {
  const catalog = 1;
  const pageTree = 2;
  const font = 3;
  const firstPage = 4;
  const pageReferences = Array.from({ length: pageCount }, (_, index) =>
    `${firstPage + index * 2} 0 R`,
  );
  const objects = [
    `<< /Type /Catalog /Pages ${pageTree} 0 R >>`,
    `<< /Type /Pages /Kids [${pageReferences.join(' ')}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  for (let index = 0; index < pageCount; index += 1) {
    const streamID = firstPage + index * 2 + 1;
    const lines = Array.from({ length: 20 }, (_, line) =>
      `(Page ${index + 1}, line ${line + 1}: first edition reference text.) Tj T*`,
    );
    const content = `BT\n/F1 12 Tf\n22 TL\n72 720 Td\n${lines.join('\n')}\nET\n`;
    objects.push(
      `<< /Type /Page /Parent ${pageTree} 0 R /MediaBox [0 0 612 792] ` +
        `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${streamID} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    );
  }

  const parts = [`%PDF-1.7\n% Benchmark ${variant}\n`];
  const offsets = ['0000000000 65535 f \n'];
  let position = parts[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(position).padStart(10, '0')} 00000 n \n`);
    const entry = `${index + 1} 0 obj\n${object}\nendobj\n`;
    parts.push(entry);
    position += entry.length;
  }
  parts.push(
    `xref\n0 ${offsets.length}\n${offsets.join('')}` +
      `trailer\n<< /Size ${offsets.length} /Root ${catalog} 0 R >>\nstartxref\n${position}\n%%EOF\n`,
  );
  return Buffer.from(parts.join(''), 'ascii');
}

async function observeNextPage(page: Page) {
  await page.evaluate(() => {
    const reader = document.querySelector('#main-content');
    if (!reader) throw new Error('Reader viewport missing');
    const recordStart = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.key !== 'ArrowRight') return;
      performance.mark('pdf-turn-start');
      reader.removeEventListener('keydown', recordStart, true);
    };
    reader.addEventListener('keydown', recordStart, true);
    const observer = new MutationObserver(() => {
      const loaded = reader.querySelector<HTMLImageElement>(
        '[data-page-index="1"] img[data-loaded="true"]',
      );
      if (!loaded?.naturalWidth || !performance.getEntriesByName('pdf-turn-start').length) return;
      performance.mark('pdf-turn-end');
      observer.disconnect();
    });
    observer.observe(reader, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-loaded'] });
  });
}

async function startContentSearch(page: Page, bookID: string) {
  const status = await page.evaluate(async ({ bookID, query }) => {
    const params = new URLSearchParams({ q: query });
    const response = await fetch(`/api/books/${bookID}/content-search?${params}`);
    if (response.ok) {
      performance.mark('pdf-search-start');
      void response.text().then(text => {
        const lastLine = text.trimEnd().split('\n').pop() ?? '';
        const event = JSON.parse(lastLine);
        if (event.type !== 'done' || event.total !== 0 || event.skipped_sections) {
          throw new Error('Full PDF search did not complete successfully');
        }
        performance.mark('pdf-search-end');
      }).catch(() => {
        performance.mark('pdf-search-failed');
      });
    }
    return response.status;
  }, { bookID, query: missingQuery });
  expect(status).toBe(200);
}

test('measures first PDF page and next-page latency during full-book search', async ({
  page, context,
}, testInfo) => {
  const measurements = [];
  for (const scenario of ['idle', 'search']) {
    const pdf = longPdf(scenario);
    const bookID = await uploadBook(context.request, `benchmark-${scenario}.pdf`,
      'application/pdf', pdf);
    const started = performance.now();
    await page.goto(`/read/${bookID}`, { waitUntil: 'commit' });
    await expect(page.locator('[data-page-index="0"] img[data-loaded="true"]')).toBeVisible();
    const coldOpenMs = Math.round(performance.now() - started);
    await page.locator('#main-content').focus();
    await observeNextPage(page);
    if (scenario === 'search') await startContentSearch(page, bookID);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => performance.getEntriesByName('pdf-turn-end').length > 0);
    if (scenario === 'search') {
      await page.waitForFunction(() => performance.getEntriesByType('mark')
        .some(entry => entry.name === 'pdf-search-end' || entry.name === 'pdf-search-failed'));
    }
    const timings = await page.evaluate(() => {
      const mark = (name: string) => performance.getEntriesByName(name, 'mark')[0]?.startTime;
      const start = mark('pdf-turn-start');
      const end = mark('pdf-turn-end');
      const searchStart = mark('pdf-search-start');
      const searchEnd = mark('pdf-search-end');
      return {
        turnMs: Math.round(end - start),
        searchMs: searchEnd === undefined ? undefined : Math.round(searchEnd - searchStart),
        overlapped: searchEnd !== undefined && searchStart <= start && start < searchEnd,
        pageLoadedBeforeSearchFinished: searchEnd === undefined ? undefined : end < searchEnd,
      };
    });
    const measurement = { scenario, pages: pageCount, bytes: pdf.length, coldOpenMs, ...timings };
    console.log('[PDF search contention]', measurement);
    measurements.push(measurement);
    if (scenario === 'search') {
      expect(timings.searchMs, 'full text search must complete').toBeGreaterThan(0);
      expect(timings.overlapped, 'page turn must begin while search is in flight').toBeTruthy();
    }
  }
  await testInfo.attach('pdf-search-contention', {
    body: JSON.stringify(measurements),
    contentType: 'application/json',
  });
});
