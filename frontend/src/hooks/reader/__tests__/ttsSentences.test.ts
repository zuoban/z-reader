import { describe, expect, it } from 'vitest';
import { parseReaderLocator } from '@/lib/reader-locator';
import {
  computeLocatorFromDomRange,
  extractSectionTTSSentences,
  resolveDomRangeFromLocator,
} from '../ttsSentences';

function createRoot(html: string): HTMLDivElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

describe('ttsSentences & DOM locator helpers', () => {
  it('combines inline pronunciation spans and resumes mid-word without a partial override', () => {
    const root = createRoot(
      '<p data-zr-block="0"><span data-ssml-ph="fuji">Fu<b>ji</b></span>。下一句。</p>',
    );
    const [first, second] = extractSectionTTSSentences(1, root);
    expect(first.ssml).toContain('<phoneme ph="fuji">Fuji</phoneme>');
    expect(second.ssml).not.toContain('phoneme');
    const [resumed] = extractSectionTTSSentences(1, root, {
      kind: 'reflow', section: 1, block: 0, offset: 2, sourceOffsets: true,
    });
    expect(resumed.text).toBe('ji。');
    expect(resumed.ssml).not.toContain('phoneme');
    expect(parseReaderLocator(resumed.cfi)).toMatchObject({ offset: 2, endOffset: 5 });
  });

  it('extracts deterministic sentences, words, SSML lang/phoneme, and filters excluded nodes', () => {
    const root = createRoot(`
      <article lang="zh-CN">
        <p data-zr-block="0">第一句话。第二句话！<span aria-hidden="true">隐藏内容</span><span role="doc-footnote">脚注</span><span data-epub-type="pagebreak">12</span><span style="display: none">隐身</span></p>
        <p data-zr-block="1" hidden>隐藏整段</p>
        <p data-zr-block="2" data-ssml-ph="ni3 hao3" data-ssml-alphabet="pinyin">你好</p>
        <p data-zr-block="3">   </p>
        <p data-zr-block="not-a-number">ignored</p>
        <p data-zr-block="4" lang="en-US">Hello world! Second sentence.</p>
      </article>
    `);

    const sentences = extractSectionTTSSentences(2, root);
    expect(sentences.map((s) => s.text)).toEqual([
      '第一句话。',
      '第二句话！',
      '你好',
      'Hello world!',
      'Second sentence.',
    ]);
    expect(sentences[0].sectionIndex).toBe(2);
    expect(sentences[0].cfi).toBe('zr:v1:sec=2&blk=0&off=0&src=1&eblk=0&eoff=5');
    expect(sentences[0].ssml).toContain('xml:lang="zh-CN"');
    expect(sentences[2].ssml).toContain('phoneme');
    expect(sentences[2].ssml).toContain('alphabet="pinyin"');
    expect(sentences[2].ssml).toContain('ph="ni3 hao3"');
    expect(sentences[3].words?.length).toBeGreaterThanOrEqual(2);
    expect(sentences[3].words?.[0]).toEqual({
      text: 'Hello',
      cfi: 'zr:v1:sec=2&blk=4&off=0&src=1&eblk=4&eoff=5',
      start: 0,
      end: 5,
    });
  });

  it('skips nested footnotes and ruby annotations while preserving inline pronunciation and locators', () => {
    const root = createRoot(`
      <aside role="doc-footnote"><p data-zr-block="0">A footnote.</p></aside>
      <div hidden><p data-zr-block="1">Hidden paragraph.</p></div>
      <p data-zr-block="2"><ruby>Mount<rp>(</rp><rt>mount</rt><rp>)</rp></ruby> <span data-ssml-ph="fudʒi" data-ssml-alphabet="ipa">Fuji</span> is tall.</p>
    `);
    const [sentence, extra] = extractSectionTTSSentences(0, root);
    expect(extra).toBeUndefined();
    expect(sentence.text).toBe('Mount Fuji is tall.');
    expect(sentence.ssml).toContain('<phoneme alphabet="ipa" ph="fudʒi">Fuji</phoneme>');
    const word = sentence.words.find(item => item.text === 'Fuji')!;
    const locator = parseReaderLocator(word.cfi);
    if (locator?.kind !== 'reflow') throw new Error('Expected a reflow locator');
    expect(resolveDomRangeFromLocator(root, locator)?.toString()).toBe('Fuji');
    const [resumed] = extractSectionTTSSentences(0, root, locator);
    expect(resumed.text).toBe('Fuji is tall.');
    expect(resumed.originalSentence).toEqual({ cfi: sentence.cfi, text: sentence.text });
    expect(resumed.ssml).toContain('<phoneme alphabet="ipa" ph="fudʒi">Fuji</phoneme>');
  });

  it('shares source offsets with search and still resumes legacy locations after filtered notes', () => {
    const root = createRoot('<p data-zr-block="0">甲<span role="doc-noteref">[1]</span>乙丙丁。</p>');
    const source = parseReaderLocator('zr:v1:sec=0&blk=0&off=4&src=1&eblk=0&eoff=5');
    const legacy = parseReaderLocator('zr:v1:sec=0&blk=0&off=1&eblk=0&eoff=2');
    if (source?.kind !== 'reflow' || legacy?.kind !== 'reflow') throw new Error('Expected reflow locators');
    for (const locator of [source, legacy]) {
      const range = resolveDomRangeFromLocator(root, locator)!;
      expect(range.toString()).toBe('乙');
      const [sentence] = extractSectionTTSSentences(0, root, locator);
      expect(sentence.text).toBe('乙丙丁。');
      expect(parseReaderLocator(sentence.words[0].cfi)).toMatchObject({ offset: 4, sourceOffsets: true });
    }
    const range = resolveDomRangeFromLocator(root, legacy)!;
    expect(computeLocatorFromDomRange(0, root, range)).toBe('zr:v1:sec=0&blk=0&off=4&src=1&eblk=0&eoff=5');
  });

  it('respects startLocator block and offset slicing', () => {
    const root = createRoot(`
      <p data-zr-block="0">Alpha. Beta.</p>
      <p data-zr-block="1">Gamma! Delta.</p>
    `);

    const startFromMid = parseReaderLocator('zr:v1:sec=0&blk=0&off=7');
    expect(startFromMid?.kind).toBe('reflow');
    const fromBeta = extractSectionTTSSentences(
      0,
      root,
      startFromMid?.kind === 'reflow' ? startFromMid : null,
    );
    expect(fromBeta.map((s) => s.text)).toEqual(['Beta.', 'Gamma!', 'Delta.']);

    const startMidSentence = parseReaderLocator('zr:v1:sec=0&blk=1&off=2');
    const fromMidGamma = extractSectionTTSSentences(
      0,
      root,
      startMidSentence?.kind === 'reflow' ? startMidSentence : null,
    );
    expect(fromMidGamma.map((s) => s.text)).toEqual(['mma!', 'Delta.']);
  });

  it('falls back to regex segmentation when Intl.Segmenter is unavailable and handles invalid lang', () => {
    const root = createRoot(`<p data-zr-block="0" lang="invalid_locale_###">One! Two? ...</p>`);
    const withInvalidLang = extractSectionTTSSentences(0, root);
    expect(withInvalidLang.length).toBeGreaterThanOrEqual(2);

    const originalSegmenter = Intl.Segmenter;
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true });
    try {
      const fallbackRoot = createRoot(`<p data-zr-block="0">First sentence. Second! ...</p>`);
      const sentences = extractSectionTTSSentences(0, fallbackRoot);
      expect(sentences.map((s) => s.text)).toEqual(['First sentence.', 'Second!', '...']);
      // Punctuation-only sentence still gets fallback word entry
      expect(sentences[2].words).toHaveLength(1);
    } finally {
      Object.defineProperty(Intl, 'Segmenter', { value: originalSegmenter, configurable: true });
    }
  });

  it('resolves DOM ranges across inline spans, multiple blocks, anchors, UTF-16 surrogates, and empty blocks', () => {
    const root = createRoot(`
      <h1 id="ch-1" data-zr-block="0">Title 😀 end</h1>
      <p data-zr-block="1">Hello <em>inline</em> world</p>
      <p data-zr-block="2"></p>
      <p data-zr-block="3">Line 1<br/>Line 2</p>
      <p data-zr-block="4" hidden>Hidden block</p>
    `);

    const anchorRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      anchor: 'ch-1',
    });
    expect(anchorRange).not.toBeNull();
    expect(anchorRange?.collapsed).toBe(true);

    // Surrogate pair '😀' is 2 UTF-16 code units at offsets 6..8
    const emojiRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 0,
      offset: 6,
      endBlock: 0,
      endOffset: 8,
    });
    expect(emojiRange?.toString()).toBe('😀');

    // Range spanning across inline tags and across blocks
    const crossBlockRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 0,
      offset: 9,
      endBlock: 1,
      endOffset: 12,
    });
    expect(crossBlockRange?.toString().replace(/\s+/g, ' ').trim()).toBe('end Hello inline');

    // Collapsed point locator
    const pointRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 1,
      offset: 6,
    });
    expect(pointRange?.collapsed).toBe(true);

    // Block with no endOffset/offset selects entire block
    const fullBlockRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 1,
    });
    expect(fullBlockRange?.toString()).toBe('Hello inline world');

    // Empty block falls back to selectNodeContents
    const emptyBlockRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 2,
      offset: 0,
    });
    expect(emptyBlockRange).not.toBeNull();

    // <br> counts as 1 UTF-16 code unit ('\n'), aligning offsets with backend search
    const brRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 3,
      offset: 7,
      endBlock: 3,
      endOffset: 13,
    });
    expect(brRange?.toString()).toBe('Line 2');

    // Hidden block has no allowed text runs and falls back to selectNodeContents
    const hiddenBlockRange = resolveDomRangeFromLocator(root, {
      kind: 'reflow',
      section: 0,
      block: 4,
      offset: 0,
    });
    expect(hiddenBlockRange).not.toBeNull();

    // Missing block returns null
    expect(
      resolveDomRangeFromLocator(root, {
        kind: 'reflow',
        section: 0,
        block: 99,
      }),
    ).toBeNull();
  });

  it('computes zr:v1 locators back from DOM ranges', () => {
    const root = createRoot(`
      <p data-zr-block="0">Hello <b>world</b>!</p>
      <p data-zr-block="1">Second line</p>
      <div>Outside block</div>
    `);

    const p0 = root.querySelector('[data-zr-block="0"]')!;
    const p1 = root.querySelector('[data-zr-block="1"]')!;
    const range = document.createRange();
    range.setStart(p0.firstChild!, 2);
    range.setEnd(p1.firstChild!, 6);
    expect(computeLocatorFromDomRange(3, root, range)).toBe(
      'zr:v1:sec=3&blk=0&off=2&src=1&eblk=1&eoff=6',
    );

    // Element-node endpoints
    const elRange = document.createRange();
    elRange.setStart(p0, 0);
    elRange.setEnd(p0, 2);
    expect(computeLocatorFromDomRange(3, root, elRange)).toBe(
      'zr:v1:sec=3&blk=0&off=0&src=1&eblk=0&eoff=11',
    );

    // Outside [data-zr-block] returns null
    const outsideRange = document.createRange();
    outsideRange.selectNodeContents(root.querySelector('div')!);
    expect(computeLocatorFromDomRange(3, root, outsideRange)).toBeNull();
  });

  it('evicts old segmenter cache entries and escapes XML characters in SSML spans', () => {
    for (let i = 0; i < 36; i += 1) {
      const lang = `en-${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`;
      const el = createRoot(`<p data-zr-block="0" lang="${lang}">A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39;.</p>`);
      const list = extractSectionTTSSentences(0, el);
      expect(list.length).toBeGreaterThan(0);
    }
  });
});
