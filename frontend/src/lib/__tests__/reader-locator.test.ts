import { describe, expect, it } from 'vitest';
import {
  formatPagedLocator,
  formatReflowPoint,
  formatReflowRange,
  formatReflowSection,
  parseLegacyEpubCFI,
  parseReaderLocator,
  sliceReaderLocator,
} from '../reader-locator';
import type { TTSSentence } from '../types';

describe('reader-locator', () => {
  it('formats reflow section, point, range, and paged locators deterministically', () => {
    expect(formatReflowSection(2)).toBe('zr:v1:sec=2');
    expect(formatReflowSection(-3.9, 'ch 1#top')).toBe('zr:v1:sec=0#ch%201%23top');
    expect(formatReflowPoint(1.8, 4.2)).toBe('zr:v1:sec=1&blk=4&off=0');
    expect(formatReflowPoint(1, 4, 12)).toBe('zr:v1:sec=1&blk=4&off=12');
    expect(formatReflowRange(0, 2, 3, 5, 9)).toBe('zr:v1:sec=0&blk=2&off=3&eblk=5&eoff=9');

    expect(formatPagedLocator(3)).toBe('zr:v1:page=3');
    expect(formatPagedLocator(3, 1)).toBe('zr:v1:page=3&blk=1');
    expect(formatPagedLocator(3, 1, 2)).toBe('zr:v1:page=3&blk=1&off=2');
    expect(formatPagedLocator(3, 1, 2, 8)).toBe('zr:v1:page=3&blk=1&off=2&eoff=8');
  });

  it('parses reflow, anchor, paged, legacy epubcfi, and invalid locators', () => {
    expect(parseReaderLocator(null)).toBeNull();
    expect(parseReaderLocator(undefined)).toBeNull();
    expect(parseReaderLocator('   ')).toBeNull();
    expect(parseReaderLocator('unknown:format')).toBeNull();
    expect(parseReaderLocator('zr:v1:sec=abc')).toBeNull();
    expect(parseReaderLocator('zr:v1:page=-1')).toBeNull();

    expect(parseReaderLocator('zr:v1:sec=2&blk=5&off=10&eblk=6&eoff=20')).toEqual({
      kind: 'reflow',
      section: 2,
      block: 5,
      offset: 10,
      endBlock: 6,
      endOffset: 20,
    });

    expect(parseReaderLocator('zr:v1:sec=1#fn%201')).toEqual({
      kind: 'reflow',
      section: 1,
      anchor: 'fn 1',
    });

    // Invalid URI percent sequence falls back to raw anchor
    expect(parseReaderLocator('zr:v1:sec=1#%E0%A4%A')).toEqual({
      kind: 'reflow',
      section: 1,
      anchor: '%E0%A4%A',
    });

    // Empty anchor hash is omitted
    expect(parseReaderLocator('zr:v1:sec=4#')).toEqual({
      kind: 'reflow',
      section: 4,
    });

    expect(parseReaderLocator('zr:v1:page=7&blk=2&off=1&eoff=5')).toEqual({
      kind: 'paged',
      page: 7,
      block: 2,
      offset: 1,
      endOffset: 5,
    });
    expect(parseReaderLocator('zr:v1:page=0')).toEqual({
      kind: 'paged',
      page: 0,
    });

    expect(parseLegacyEpubCFI('epubcfi(/6/2!/4/2/2)')).toEqual({
      kind: 'legacy-cfi',
      section: 0,
    });
    expect(parseLegacyEpubCFI('epubcfi(/6/8!/4/2/1:0)')).toEqual({
      kind: 'legacy-cfi',
      section: 3,
    });
    expect(parseLegacyEpubCFI('epubcfi(/6[spine]/8!/4/2)')).toEqual({
      kind: 'legacy-cfi',
      section: 3,
    });
    expect(parseLegacyEpubCFI('epubcfi(/6/0!/4/2)')).toEqual({
      kind: 'legacy-cfi',
      section: 0,
    });
    expect(parseReaderLocator('EPUBCFI(/6/6!/4/2)')).toEqual({
      kind: 'legacy-cfi',
      section: 2,
    });
  });

  it('slices reflow range locators across materialized sentence textRanges', () => {
    const sentence: TTSSentence = {
      ssml: '<speak>Hello world</speak>',
      text: 'Hello world',
      cfi: 'zr:v1:sec=1&blk=2&off=10&eblk=3&eoff=5',
      sectionIndex: 1,
      words: [],
      textRanges: [
        { start: 0, end: 6, cfi: 'zr:v1:sec=1&blk=2&off=10&eblk=2&eoff=16' },
        { start: 6, end: 11, cfi: 'zr:v1:sec=1&blk=3&off=0&eblk=3&eoff=5' },
      ],
    };

    expect(sliceReaderLocator(sentence, 0, 5)).toBe('zr:v1:sec=1&blk=2&off=10&eblk=2&eoff=15');
    expect(sliceReaderLocator(sentence, 3, 10)).toBe('zr:v1:sec=1&blk=2&off=13&eblk=3&eoff=4');
    expect(sliceReaderLocator(sentence, 6, 11)).toBe('zr:v1:sec=1&blk=3&off=0&eblk=3&eoff=5');

    // Out-of-bounds or missing textRanges falls back to sentence.cfi
    expect(sliceReaderLocator({ ...sentence, textRanges: undefined }, 0, 3)).toBe(sentence.cfi);
    expect(sliceReaderLocator(sentence, 99, 100)).toBe(sentence.cfi);

    // Non-reflow range cfi falls back to sentence.cfi
    const invalidRangeSentence: TTSSentence = {
      ...sentence,
      textRanges: [{ start: 0, end: 11, cfi: 'zr:v1:page=0' }],
    };
    expect(sliceReaderLocator(invalidRangeSentence, 1, 4)).toBe(sentence.cfi);

    // Missing offset defaults to 0
    const noOffsetSentence: TTSSentence = {
      ...sentence,
      textRanges: [{ start: 0, end: 11, cfi: 'zr:v1:sec=1&blk=2' }],
    };
    expect(sliceReaderLocator(noOffsetSentence, 2, 5)).toBe(
      'zr:v1:sec=1&blk=2&off=2&eblk=2&eoff=5',
    );
  });
});
