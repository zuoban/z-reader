import { describe, expect, it } from 'vitest';

import { buildAzureSSML } from '@/lib/tts';
import { buildPlainAzureSSML } from '@/lib/tts/ssml';
import { estimateSpokenSeconds as estimate } from '@/lib/tts-text';

function speakMarkup(markup: string) {
  return speak(new DOMParser().parseFromString(markup, 'application/xml').documentElement);
}

function speak(text: string | Element) {
  return new DOMParser().parseFromString(buildAzureSSML(text, {
    voiceName: 'zh-CN-XiaoyiNeural', rate: 0, highlightMode: 'word',
  }), 'application/xml');
}

describe('TTS SSML text normalization without punctuation break injection', () => {
  it.each([
    'Version 1.2.3 costs 3.14 dollars',
    'Dr. Smith met Mr. Jones at 9:30',
    'For example, e.g. the U.S. team',
    'Visit https://example.com/docs?v=1.2 or reader.example.org',
    'There are 1,234 items',
  ])('keeps lexical punctuation intact without injecting breaks in %s', (text) => {
    const doc = speak(text);
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelector('prosody')?.textContent).toBe(text);
    expect(doc.querySelectorAll('break')).toHaveLength(0);
  });

  it('does not inject synthetic breaks for ellipsis, mixed punctuation, or inline markup', () => {
    const doc = speak('等等……真的？！好吧...继续。');
    expect(doc.querySelector('prosody')?.textContent).toBe('等等……真的？！好吧...继续。');
    expect(doc.querySelectorAll('break')).toHaveLength(0);

    const inline = speakMarkup('<speak xmlns="http://www.w3.org/2001/10/synthesis">' +
      '真的吗？<emphasis>！</emphasis>继续。</speak>');
    expect(inline.querySelectorAll('break')).toHaveLength(0);
    expect(inline.querySelector('prosody')?.textContent).toBe('真的吗？！继续。');
  });

  it('retains explicit breaks while normalizing prose text nodes', () => {
    const doc = speakMarkup('<speak xmlns="http://www.w3.org/2001/10/synthesis">' +
      '<s>第一句。\u00a0  继续</s><s>第二句！<break time="500ms"/>继续。</s></speak>');
    expect(doc.querySelectorAll('break')).toHaveLength(1);
    expect(doc.querySelector('break')?.getAttribute('time')).toBe('500ms');
    expect(doc.querySelector('prosody')?.textContent).toBe('第一句。 继续第二句！继续。');
  });

  it('normalizes whitespace and escapes XML in buildPlainAzureSSML while keeping sentence breaks', () => {
    const ssml = buildPlainAzureSSML([
      { text: '第一句，A & B\u00a0  继续。', addBreakAfter: true },
      { text: '第二句：hello <world>!', addBreakAfter: false },
    ], {
      voiceName: 'zh-CN-XiaoyiNeural', rate: 0, highlightMode: 'word',
    });
    const doc = new DOMParser().parseFromString(ssml, 'application/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    const breaks = [...doc.querySelectorAll('break')];
    expect(breaks).toHaveLength(1);
    expect(breaks[0].getAttribute('time')).toBe('240ms');
    expect(doc.querySelector('prosody')?.textContent).toBe('第一句，A & B 继续。第二句：hello <world>!');
  });

  it.each([
    'hello,\nworld',
    'hello,<emphasis>\nworld</emphasis>',
    'hello,<emphasis>\n</emphasis>world',
  ])('normalizes newlines without injecting breaks in %s', (markup) => {
    const doc = speakMarkup('<speak xmlns="http://www.w3.org/2001/10/synthesis">' +
      markup + '</speak>');
    expect(doc.querySelector('prosody')?.textContent).toBe('hello,\nworld');
    expect(doc.querySelectorAll('break')).toHaveLength(0);
  });

  it('preserves pronunciation controls, emphasis and text across markup boundaries', () => {
    const doc = speakMarkup('<speak xmlns="http://www.w3.org/2001/10/synthesis">' +
      '你好，<emphasis level="moderate">世界</emphasis>。' +
      '<say-as interpret-as="characters">A.B</say-as>' +
      '<phoneme alphabet="ipa" ph="test">a.b</phoneme>' +
      '<sub alias="a dot b">a.b</sub><bookmark mark="spot"/></speak>');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelector('prosody')?.textContent).toBe('你好，世界。A.Ba.ba.b');
    expect(doc.querySelector('say-as')?.textContent).toBe('A.B');
    expect(doc.querySelector('phoneme')?.getAttribute('ph')).toBe('test');
    expect(doc.querySelector('sub')?.getAttribute('alias')).toBe('a dot b');
    expect(doc.querySelector('bookmark')?.getAttribute('mark')).toBe('spot');
    expect(doc.querySelector('emphasis')?.textContent).toBe('世界');
    expect(doc.querySelector('say-as break, phoneme break, sub break')).toBeNull();
  });
});

describe('spoken duration estimates', () => {
  it('estimates a short token below one second without losing numeric speech', () => {
    expect(estimate).toBeTypeOf('function');
    expect(estimate('你')).toBeGreaterThan(0);
    expect(estimate('你')).toBeLessThan(1);
    expect(estimate('2026')).toBeGreaterThan(0);
    expect(estimate('')).toBe(0);
    expect(estimate('...')).toBe(0);
  });

  it('counts semantic punctuation once and protects decimal and domain tokens', () => {
    expect(estimate('你好，世界。')).toBeGreaterThan(estimate('你好世界'));
    expect(estimate('你好？！世界')).toBeCloseTo(estimate('你好！世界'));
    expect(estimate('你好……世界')).toBeCloseTo(estimate('你好…世界'));
    expect(estimate('3.14')).toBeLessThan(estimate('3。14'));
    expect(estimate('reader.example.com')).toBeLessThan(estimate('reader. example. com'));
  });

  it('scales speech and pauses with the requested percentage rate', () => {
    expect(estimate('你好，world!', 100)).toBeCloseTo(estimate('你好，world!') / 2);
    expect(estimate('你好，world!', -50)).toBeCloseTo(estimate('你好，world!') * 2);
    expect(Number.isFinite(estimate('你好', -100))).toBe(true);
  });

  it('gives longer spoken Latin tokens more time than a short article', () => {
    expect(estimate('extraordinary')).toBeGreaterThan(estimate('a') * 2);
    expect(estimate('strengths')).toBeGreaterThan(estimate('a'));
    expect(estimate('extraordinary', 100)).toBeCloseTo(estimate('extraordinary') / 2);
  });

  it('keeps silent endings short while allowing pronounced syllabic endings', () => {
    expect(estimate('hope')).toBeCloseTo(estimate('hop'));
    expect(estimate('table')).toBeGreaterThan(estimate('tall'));
    expect(estimate('one two three four five')).toBeCloseTo(2);
    expect(estimate('你好世界')).toBe(1);
  });
});
