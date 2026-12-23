import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copyTextWithFallback,
  detectCodeLanguage,
  enhanceCodeBlocks,
  handleCodeCopyClick,
  tokenizeCode,
} from '../codeBlocks';
import { extractSectionTTSSentences, resolveDomRangeFromLocator } from '../ttsSentences';

describe('codeBlocks', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  describe('detectCodeLanguage', () => {
    it('prefers explicit language-* or lang-* classes on pre or nested code', () => {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.className = 'language-ts';
      code.textContent = 'plain text without hints';
      pre.append(code);

      expect(detectCodeLanguage(pre, code.textContent)).toEqual({ id: 'ts', label: 'TS' });

      const pre2 = document.createElement('pre');
      pre2.className = 'lang-mysql';
      expect(detectCodeLanguage(pre2, 'foo')).toEqual({ id: 'sql', label: 'MYSQL' });
    });

    it('detects common languages and publisher snippets heuristically', () => {
      expect(
        detectCodeLanguage(
          null,
          '# src/datagen -w 10 -d /mnt/data/dbt2-w10\nwarehouses = 10\nOutput directory of data files: /mnt/data/dbt2-w10',
        ),
      ).toEqual({ id: 'shell', label: 'SHELL' });

      expect(
        detectCodeLanguage(null, 'mysql> SELECT id, name FROM users WHERE active = 1;'),
      ).toEqual({ id: 'sql', label: 'MYSQL' });

      expect(
        detectCodeLanguage(null, 'SELECT count(*) FROM orders WHERE status = "paid"'),
      ).toEqual({ id: 'sql', label: 'SQL' });

      expect(
        detectCodeLanguage(
          null,
          'public interface IDriver {\n  // 司机就应该会驾驶汽车\n  public void drive(ICar car);\n}',
        ),
      ).toEqual({ id: 'java', label: 'JAVA' });

      expect(
        detectCodeLanguage(null, 'package main\nfunc main() {\n  defer cleanup()\n}'),
      ).toEqual({ id: 'go', label: 'GO' });

      expect(
        detectCodeLanguage(null, 'def fib(n: int) -> int:\n  return n if n < 2 else fib(n-1)'),
      ).toEqual({ id: 'python', label: 'PYTHON' });

      expect(
        detectCodeLanguage(null, 'export interface User {\n  id: string;\n}'),
      ).toEqual({ id: 'ts', label: 'TS' });

      expect(
        detectCodeLanguage(null, 'const add = (a, b) => {\n  return a + b;\n};'),
      ).toEqual({ id: 'js', label: 'JS' });

      expect(
        detectCodeLanguage(null, '#include <stdio.h>\nint main() { printf("hi"); }'),
      ).toEqual({ id: 'c', label: 'C' });

      expect(detectCodeLanguage(null, '{"host":"127.0.0.1","port":3306}')).toEqual({
        id: 'json',
        label: 'JSON',
      });

      expect(detectCodeLanguage(null, '<configuration><property name="a"/></configuration>')).toEqual({
        id: 'xml',
        label: 'XML',
      });

      expect(
        detectCodeLanguage(null, '[mysqld]\ninnodb_buffer_pool_size = 4G\nmax_connections = 500'),
      ).toEqual({ id: 'config', label: 'CONFIG' });

      expect(
        detectCodeLanguage(
          null,
          'Generating data files for 10 warehouse(s)...\nFinished warehouse table data...',
        ),
      ).toEqual({ id: 'output', label: 'OUTPUT' });

      expect(detectCodeLanguage(null, 'hello world')).toEqual({ id: 'code', label: 'CODE' });
    });
  });

  describe('enhanceCodeBlocks', () => {
    it('wraps pre into a code card, preserves inline markup and UTF-16 locator offsets, and hides header from TTS', () => {
      const root = document.createElement('article');
      root.innerHTML = `
        <p data-zr-block="0">前置说明段落。</p>
        <pre id="8ILEK" data-zr-block="1"><b id="8ILEL"># src/datagen -w 10 -d /mnt/data/dbt2-w10</b>
warehouses = 10
districts = 10</pre>
      `;
      document.body.append(root);

      const originalPre = root.querySelector('pre')!;
      const originalText = originalPre.textContent ?? '';

      enhanceCodeBlocks(root);

      const card = root.querySelector('.zr-code-card') as HTMLElement | null;
      expect(card).not.toBeNull();
      expect(card?.dataset.zrCodeShort).toBe('true');
      expect(card?.dataset.zrCodeLang).toBe('shell');

      const header = card?.querySelector('.zr-code-header') as HTMLElement | null;
      expect(header?.getAttribute('aria-hidden')).toBeNull();
      expect(header?.dataset.zrTtsIgnore).toBe('true');
      expect(header?.dataset.readerInteractive).toBe('true');
      expect(header?.querySelector('.zr-code-lang')?.getAttribute('aria-hidden')).toBe('true');
      expect(header?.querySelector('.zr-code-lang')?.textContent).toBe('SHELL');

      const pre = card?.querySelector('pre') as HTMLElement | null;
      expect(pre).toBe(originalPre);
      // Inline <b> with id is preserved intact and textContent is 100% identical.
      expect(pre?.querySelector('b[id="8ILEL"]')).not.toBeNull();
      expect(pre?.textContent).toBe(originalText);
      // Syntax token spans were applied inside the text nodes.
      expect(pre?.querySelectorAll('span[class^="zr-tok-"]').length).toBeGreaterThan(0);

      // UTF-16 locator resolution inside <pre data-zr-block="1"> matches exact original substring.
      const targetWord = 'warehouses';
      const start = originalText.indexOf(targetWord);
      const range = resolveDomRangeFromLocator(root, {
        kind: 'reflow',
        section: 0,
        block: 1,
        offset: start,
        endBlock: 1,
        endOffset: start + targetWord.length,
      });
      expect(range?.toString()).toBe(targetWord);

      // TTS sentence extraction never reads header labels ("SHELL" / "复制").
      const sentences = extractSectionTTSSentences(0, root);
      const joined = sentences.map((s) => s.text).join(' ');
      expect(joined).toContain('前置说明段落');
      expect(joined).not.toContain('SHELL');
      expect(joined).not.toContain('复制');

      // Idempotent on re-invocation.
      enhanceCodeBlocks(root);
      expect(root.querySelectorAll('.zr-code-card')).toHaveLength(1);
    });

    it('marks code blocks longer than 8 lines as non-short for smart page breaking', () => {
      const root = document.createElement('div');
      const nineLines = Array.from({ length: 9 }, (_, i) => `const v${i} = ${i};`).join('\n');
      root.innerHTML = `<pre data-zr-block="0">${nineLines}</pre>`;

      enhanceCodeBlocks(root);

      const card = root.querySelector('.zr-code-card') as HTMLElement | null;
      expect(card?.dataset.zrCodeShort).toBe('false');
      expect(card?.dataset.zrCodeLang).toBe('js');
    });

    it('skips highlighting oversized code blocks above 32 KiB safely', () => {
      const huge = 'const x = 1;\n'.repeat(3000);
      expect(tokenizeCode(huge, 'js')).toEqual([]);
    });
  });

  describe('copy behavior', () => {
    it('copies via navigator.clipboard when available and resets button state after 1.8s', async () => {
      vi.useFakeTimers();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      const root = document.createElement('div');
      root.innerHTML = `<pre data-zr-block="0">public interface IDriver {\n  void drive();\n}</pre>`;
      document.body.append(root);
      enhanceCodeBlocks(root);

      const copyBtn = root.querySelector('button.zr-code-copy') as HTMLButtonElement;
      const label = copyBtn.querySelector('.zr-code-copy-label') as HTMLElement;

      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: label });
      Object.defineProperty(event, 'composedPath', { value: () => [label, copyBtn, root] });

      expect(handleCodeCopyClick(event)).toBe(true);
      expect(event.defaultPrevented).toBe(true);

      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith('public interface IDriver {\n  void drive();\n}');
        expect(copyBtn.dataset.copied).toBe('true');
        expect(copyBtn.textContent).toContain('已复制');
      });

      vi.advanceTimersByTime(1800);
      expect(copyBtn.dataset.copied).toBeUndefined();
      expect(copyBtn.textContent).toContain('复制');
    });

    it('falls back to document.execCommand("copy") on non-HTTPS origins without navigator.clipboard', async () => {
      Object.defineProperty(navigator, 'clipboard', {
        value: undefined,
        configurable: true,
      });
      const execSpy = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, 'execCommand', {
        value: execSpy,
        configurable: true,
      });

      const ok = await copyTextWithFallback('SELECT 1;');
      expect(ok).toBe(true);
      expect(execSpy).toHaveBeenCalledWith('copy');
      expect(document.querySelector('textarea')).toBeNull();
    });

    it('shows error feedback and restores focus when copy fails', async () => {
      vi.useFakeTimers();
      Object.defineProperty(navigator, 'clipboard', {
        value: undefined,
        configurable: true,
      });
      Object.defineProperty(document, 'execCommand', {
        value: vi.fn().mockReturnValue(false),
        configurable: true,
      });

      const root = document.createElement('div');
      root.innerHTML = `<pre data-zr-block="0">echo hi</pre>`;
      document.body.append(root);
      enhanceCodeBlocks(root);

      const copyBtn = root.querySelector('button.zr-code-copy') as HTMLButtonElement;
      copyBtn.focus();
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: copyBtn });
      Object.defineProperty(event, 'composedPath', { value: () => [copyBtn, root] });

      expect(handleCodeCopyClick(event)).toBe(true);
      await vi.waitFor(() => {
        expect(copyBtn.dataset.copyError).toBe('true');
        expect(copyBtn.getAttribute('aria-label')).toBe('复制失败');
        expect(copyBtn.textContent).toContain('复制失败');
      });
      expect(document.activeElement).toBe(copyBtn);

      vi.advanceTimersByTime(1800);
      expect(copyBtn.dataset.copyError).toBeUndefined();
      expect(copyBtn.getAttribute('aria-label')).toBe('复制代码');
      expect(copyBtn.textContent).toContain('复制');
    });
  });

  describe('br UTF-16 offset alignment', () => {
    it('counts <br> as 1 UTF-16 newline unit so search highlights and TTS stay aligned across line breaks', () => {
      const root = document.createElement('article');
      root.innerHTML = '<p data-zr-block="0">第一行<br />第二行目标词</p>';
      document.body.append(root);

      // Backend extractNodeText produces "第一行\n第二行目标词":
      // "第一行" (0..3), "\n" (3..4), "第二行" (4..7), "目标词" (7..10)
      const range = resolveDomRangeFromLocator(root, {
        kind: 'reflow',
        section: 0,
        block: 0,
        offset: 7,
        endBlock: 0,
        endOffset: 10,
      });
      expect(range?.toString()).toBe('目标词');

      const sentences = extractSectionTTSSentences(0, root);
      const joined = sentences.map((s) => s.text).join('|');
      expect(joined).toContain('第一行');
      expect(joined).toContain('第二行目标词');
      expect(joined).not.toContain('第一行第二行');
    });
  });

  it('returns false when execCommand throws during copy fallback', async () => {
    const execSpy = vi.spyOn(document, 'execCommand').mockImplementation(() => {
      throw new Error('copy denied');
    });
    expect(await copyTextWithFallback('console.log(1)')).toBe(false);
    execSpy.mockRestore();

    // Token spanning across inline element boundary hits partial-span continuation branch.
    const root = document.createElement('div');
    root.innerHTML = '<pre><code>"hello <b>world</b>"</code></pre>';
    enhanceCodeBlocks(root);
    expect(root.querySelector('pre')?.textContent).toBe('"hello world"');
  });
});
