const SSML_NAMESPACE = 'http://www.w3.org/2001/10/synthesis';
const PRONUNCIATION_ELEMENTS = new Set(['break', 'bookmark', 'mark', 'phoneme', 'say-as', 'sub']);
const SENTENCE_ELEMENTS = new Set(['s', 'p']);
const NORMALIZE_INVISIBLE_RE = /[\u00a0\u200b-\u200d\ufeff]/g;
const NORMALIZE_SPACE_RE = /[ \t]+/g;
const NORMALIZE_NEWLINE_RE = /\s*\r?\n\s*/g;
const NORMALIZE_MULTI_NEWLINE_RE = /\n{3,}/g;
const PROTECTED_PUNCTUATION_PATTERNS = [
  /(?:https?:\/\/|www\.)[^\s<>]+/giu,
  /\b[\p{L}\d_-]+(?:\.[\p{L}\d_-]+)*\.[\p{L}]{2,}(?:\/[^\s<>]*)?/giu,
  /\b(?:v?\d+)(?:[.,:]\d+)+\b/giu,
  /(?<![\p{L}\p{N}])\.\d+(?:[.,:]\d+)*\b/giu,
  /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|no|fig|inc|ltd)\./giu,
  /\b(?:[a-z]\.){2,}/giu,
] as const;
const URL_TRAILING_PUNCT_RE = /[，。；：！？,;!?]+$|(?<!\.)\.$/gu;
const PAUSE_TOKEN_RE = /[，,、；;：:]|[。.!！？?…]+|\n+/gu;
const PAUSE_COMMA_RE = /^[，,、]$/u;
const PAUSE_SEMI_RE = /^[；;]$/u;
const PAUSE_COLON_RE = /^[：:]$/u;
const PAUSE_ELLIPSIS_RE = /^[.…]{2,}$/u;
const LEADING_PAUSE_RE = /^[\s”’"'）)\]}»]*[，,、；;：:。.!！？?…\n]/u;
const SPEECH_CHAR_RE = /[\p{L}\p{N}]/u;
const COMBINING_MARKS_RE = /\p{M}/gu;
const NON_LETTER_RE = /[^\p{L}]/gu;
const VOWEL_GROUP_RE = /[aeiouy]+/g;
const CONSONANT_LE_RE = /[bcdfghjklmnpqrstvwxz]le$/;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD_TOKEN_RE = /[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*/gu;
const DIGIT_RE = /\p{N}/gu;

interface Pause {
  end: number;
  seconds: number;
}

function normalizeText(text: string): string {
  return text
    .replace(NORMALIZE_INVISIBLE_RE, ' ')
    .replace(NORMALIZE_SPACE_RE, ' ')
    .replace(NORMALIZE_NEWLINE_RE, '\n')
    .replace(NORMALIZE_MULTI_NEWLINE_RE, '\n\n');
}

/** Periods and separators inside these tokens carry meaning rather than a pause. */
function protectedPunctuation(text: string): Set<number> | null {
  if (text.indexOf('.') === -1 && text.indexOf(':') === -1 && text.indexOf(',') === -1) {
    return null;
  }
  let protectedIndices: Set<number> | null = null;
  for (let i = 0; i < PROTECTED_PUNCTUATION_PATTERNS.length; i += 1) {
    const pattern = PROTECTED_PUNCTUATION_PATTERNS[i];
    const trimUrlPunct = i === 0 || i === 1;
    for (const match of text.matchAll(pattern)) {
      const length = trimUrlPunct
        ? match[0].replace(URL_TRAILING_PUNCT_RE, '').length
        : match[0].length;
      if (!protectedIndices) protectedIndices = new Set<number>();
      for (let index = match.index; index < match.index + length; index += 1) {
        protectedIndices.add(index);
      }
    }
  }
  return protectedIndices;
}

function pausesInText(text: string): Pause[] {
  const pauses: Pause[] = [];
  let protectedIndices: Set<number> | null | undefined;
  for (const match of text.matchAll(PAUSE_TOKEN_RE)) {
    if (protectedIndices === undefined) {
      protectedIndices = protectedPunctuation(text);
    }
    if (protectedIndices?.has(match.index)) continue;
    const token = match[0];
    const seconds = PAUSE_COMMA_RE.test(token) ? 0.12
      : PAUSE_SEMI_RE.test(token) ? 0.22
        : PAUSE_COLON_RE.test(token) ? 0.18
          : token.includes('\n') ? 0.36
            : PAUSE_ELLIPSIS_RE.test(token) || token.includes('…') ? 0.26 : 0.32;
    pauses.push({ end: match.index + token.length, seconds });
  }
  return pauses;
}

function followingSignal(node: Node): 'speech' | 'pause' | null {
  if (node.nodeType === 3) {
    const text = node.textContent || '';
    if (LEADING_PAUSE_RE.test(text)) return 'pause';
    return SPEECH_CHAR_RE.test(text) ? 'speech' : null;
  }
  if (node.nodeType !== 1) return null;
  const name = (node as Element).localName.toLowerCase();
  if (name === 'break' || SENTENCE_ELEMENTS.has(name)) return 'pause';
  for (const child of node.childNodes) {
    const signal = followingSignal(child);
    if (signal) return signal;
  }
  return null;
}

/** Find following speech without crossing an explicit SSML sentence or pause boundary. */
function hasFollowingSpeech(node: Node, root: Element): boolean {
  let current: Node | null = node;
  while (current && current !== root) {
    for (let next = current.nextSibling; next; next = next.nextSibling) {
      const signal = followingSignal(next);
      if (signal) return signal === 'speech';
    }
    current = current.parentNode;
    if (current?.nodeType === 1 && SENTENCE_ELEMENTS.has((current as Element).localName)) {
      return false;
    }
  }
  return false;
}

interface SpeechText {
  node: Text;
  text: string;
  start: number;
  pauses: Pause[];
}

interface SpeechContext {
  text: string;
  entries: SpeechText[];
}

/** Inline formatting and bookmarks may divide one lexical token into several nodes. */
function collectSpeechContexts(root: Element): SpeechContext[] {
  const contexts: SpeechContext[] = [];
  let current: SpeechContext = { text: '', entries: [] };
  const flush = () => {
    if (current.entries.length) contexts.push(current);
    current = { text: '', entries: [] };
  };
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = normalizeText((node as Text).data);
      if (!text) return;
      current.entries.push({ node: node as Text, text, start: current.text.length, pauses: [] });
      current.text += text;
      return;
    }
    if (node.nodeType !== 1) return;
    const name = (node as Element).localName.toLowerCase();
    if (PRONUNCIATION_ELEMENTS.has(name)) {
      if (!['bookmark', 'mark'].includes(name)) flush();
      return;
    }
    const boundary = SENTENCE_ELEMENTS.has(name);
    if (boundary) flush();
    for (const child of node.childNodes) visit(child);
    if (boundary) flush();
  };
  visit(root);
  flush();
  return contexts;
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Pure-string equivalent of enhanceProsodyBreaks for plain text segments without
 * nested SSML markup. Mirrors pause suppression before punctuation or breaks.
 */
export function enhancePlainProsodyText(rawText: string): string {
  const text = normalizeText(rawText);
  if (!text) return '';
  const pauses = pausesInText(text);
  if (!pauses.length) return escapeXmlText(text);
  let out = '';
  let start = 0;
  for (const pause of pauses) {
    const following = text.slice(pause.end);
    const speechAfter = SPEECH_CHAR_RE.test(following);
    const startsWithPause = LEADING_PAUSE_RE.test(following);
    if (startsWithPause || !speechAfter) continue;
    if (!text.slice(start, pause.end).trim() && !SPEECH_CHAR_RE.test(text.slice(0, pause.end))) {
      continue;
    }
    out += `${escapeXmlText(text.slice(start, pause.end))}<break time="${Math.round(pause.seconds * 1000)}ms"/>`;
    start = pause.end;
  }
  return out + escapeXmlText(text.slice(start));
}

/** Add contextual pauses while retaining pronunciation controls and all readable text. */
export function enhanceProsodyBreaks(doc: XMLDocument, root: Element): void {
  for (const context of collectSpeechContexts(root)) {
    let entryIndex = 0;
    for (const pause of pausesInText(context.text)) {
      while (entryIndex < context.entries.length - 1 &&
          pause.end > context.entries[entryIndex].start + context.entries[entryIndex].text.length) {
        entryIndex += 1;
      }
      const entry = context.entries[entryIndex];
      const following = context.text.slice(pause.end);
      // A nearby pause or the end of a sentence already provides this boundary.
      const speechAfter = SPEECH_CHAR_RE.test(following);
      const startsWithPause = LEADING_PAUSE_RE.test(following);
      if (startsWithPause || (!speechAfter && !hasFollowingSpeech(entry.node, root))) continue;
      if (!entry.text.trim() && !SPEECH_CHAR_RE.test(context.text.slice(0, pause.end))) continue;
      entry.pauses.push({ ...pause, end: pause.end - entry.start });
    }
    for (const entry of context.entries) {
      if (!entry.node.data.trim() && !entry.pauses.length) continue;
      const fragment = doc.createDocumentFragment();
      let start = 0;
      for (const pause of entry.pauses) {
        fragment.appendChild(doc.createTextNode(entry.text.slice(start, pause.end)));
        const element = doc.createElementNS(SSML_NAMESPACE, 'break');
        element.setAttribute('time', `${Math.round(pause.seconds * 1000)}ms`);
        fragment.appendChild(element);
        start = pause.end;
      }
      fragment.appendChild(doc.createTextNode(entry.text.slice(start)));
      entry.node.replaceWith(fragment);
    }
  }
}

/**
 * Vowel groups approximate Latin syllables; a final silent e contributes no group,
 * except in consonant + le endings. A length floor also accounts for dense consonant
 * clusters. The 240ms word onset plus 160ms per unit keeps short words near 2.5/s.
 * This is a timing heuristic, not a pronunciation dictionary or alignment model.
 */
function estimateWordSeconds(word: string): number {
  const letters = word.normalize('NFD').replace(COMBINING_MARKS_RE, '')
    .toLowerCase().replace(NON_LETTER_RE, '');
  let syllables = letters.match(VOWEL_GROUP_RE)?.length || 1;
  if (syllables > 1 && letters.endsWith('e') && !CONSONANT_LE_RE.test(letters)) {
    syllables -= 1;
  }
  return 0.24 + 0.16 * Math.max(1, syllables, letters.length / 6);
}

export function speechSpeed(rate: number): number {
  return Math.max(0.25, 1 + (Number.isFinite(rate) ? rate : 0) / 100);
}

/** Approximate speech time for either a whole sentence or a single highlight token. */
export function estimateSpokenSeconds(text: string, rate = 0): number {
  const normalized = normalizeText(text);
  const cjk = normalized.match(CJK_SCRIPT_RE)?.length || 0;
  const remaining = normalized.replace(CJK_SCRIPT_RE, ' ');
  const words = remaining.match(WORD_TOKEN_RE) || [];
  const digits = remaining.match(DIGIT_RE)?.length || 0;
  if (cjk + words.length + digits === 0) return 0;

  const wordSeconds = words.reduce((seconds, word) => seconds + estimateWordSeconds(word), 0);
  const pauses = pausesInText(normalized).reduce((seconds, pause) => seconds + pause.seconds, 0);
  return (cjk / 4 + wordSeconds + digits / 5 + pauses) / speechSpeed(rate);
}
