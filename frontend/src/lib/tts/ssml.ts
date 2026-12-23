import { escapeXmlText, normalizeSpeechTextNodes, normalizeTTSText } from '@/lib/tts-text';
import { voiceLocale } from './settings';
import { MAX_BACKEND_SSML_BYTES, type TTSSettings } from './types';

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function getUTF8ByteLength(value: string): number {
  if (utf8Encoder) {
    return utf8Encoder.encode(value).length;
  }
  return value.length;
}

export function isSSMLTooLarge(ssml: string): boolean {
  return getUTF8ByteLength(ssml) > MAX_BACKEND_SSML_BYTES;
}

let domParser: DOMParser | null = null;
let xmlSerializer: XMLSerializer | null = null;

export function getTextFromSSML(ssml: string): string {
  const source = ssml.trim();
  if (!source.startsWith('<')) return source;
  if (typeof DOMParser === 'undefined' || source.includes('<!DOCTYPE')) return '';

  const parser = (domParser ??= new DOMParser());
  const doc = parser.parseFromString(source, 'application/xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'speak') return '';
  for (const pause of Array.from(doc.getElementsByTagNameNS('*', 'break'))) {
    pause.replaceWith(' ');
  }
  return doc.documentElement.textContent?.trim() ?? '';
}

const LINE_SPLIT_RE = /\r?\n/;
const PIPE_RE = /\|/g;
const TAB_RE = /\t/g;
const MULTI_SPACE_COLUMNS_RE = /\S\s{2,}\S/g;
const CODE_SYMBOL_RE = /[{}[\]();=<>/&|:]/g;
const CODE_LINE_PATTERNS = [
  /^\s*(import|export|const|let|var|function|class|interface|type|return)\b/,
  /^\s*(if|else|for|while|switch|case|try|catch|finally)\b/,
  /^\s*(public|private|protected|static|async|await)\b/,
  /^\s*[{}[\]();,]+$/,
  /=>|===|!==|&&|\|\||<\/?[a-z][\w:-]*[^>]*>/i,
  /^\s*["']?[\w-]+["']?\s*:\s*["'{[\d]/,
] as const;
const NORMALIZE_WS_RE = /\s+/g;
const INVISIBLE_CHARS_RE = /[\u00a0\u200b-\u200d\ufeff]/g;
const DECORATIVE_PUNCT_RE = /^[·•*_\-.。．…]+$/;
const SYMBOL_ONLY_RE = /^[\p{P}\p{S}]+$/u;
const ELLIPSIS_ONLY_RE = /^(?:\.{3,}|…+)$/;

function getSignificantLines(text: string): string[] {
  return text
    .split(LINE_SPLIT_RE)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isTableLikeLines(lines: string[]): boolean {
  const tableLines = lines.filter((line) => {
    const pipeCount = (line.match(PIPE_RE) ?? []).length;
    const tabCount = (line.match(TAB_RE) ?? []).length;
    const multiSpaceColumns = (line.match(MULTI_SPACE_COLUMNS_RE) ?? []).length;
    return pipeCount >= 2 || tabCount >= 2 || multiSpaceColumns >= 2;
  });

  return tableLines.length >= 2 && tableLines.length / lines.length >= 0.5;
}

function isCodeLikeLines(lines: string[]): boolean {
  const codeLines = lines.filter((line) => {
    const symbolCount = (line.match(CODE_SYMBOL_RE) ?? []).length;
    const symbolRatio = symbolCount / Math.max(line.length, 1);
    return CODE_LINE_PATTERNS.some((pattern) => pattern.test(line)) || symbolRatio > 0.24;
  });

  return codeLines.length >= 2 && codeLines.length / lines.length >= 0.5;
}

export function isSkippableTTSText(text: string): boolean {
  const normalized = text
    .replace(NORMALIZE_WS_RE, ' ')
    .replace(INVISIBLE_CHARS_RE, '')
    .trim();

  if (!normalized) return true;

  const compact = normalized.replace(NORMALIZE_WS_RE, '');
  if (DECORATIVE_PUNCT_RE.test(compact)) return true;
  if (compact.length <= 8 && SYMBOL_ONLY_RE.test(compact)) return true;
  if (ELLIPSIS_ONLY_RE.test(compact)) return true;
  if (text.indexOf('\n') === -1) return false;
  const lines = getSignificantLines(text);
  if (lines.length < 2) return false;
  return isTableLikeLines(lines) || isCodeLikeLines(lines);
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Zero-DOM SSML serializer for chunks composed solely of plain text sentences.
 * Produces the same structure and namespaces as buildAzureSSML(speak, settings).
 */
export function buildPlainAzureSSML(
  segments: readonly { text: string; addBreakAfter: boolean }[],
  settings: TTSSettings,
  langOverride?: string,
): string {
  const rateStr = settings.rate >= 0 ? `+${settings.rate}%` : `${settings.rate}%`;
  const lang = langOverride || voiceLocale(settings.voiceName) || 'zh-CN';
  const styleOpen = settings.style
    ? `<mstts:express-as style="${escapeXmlAttr(settings.style)}" styledegree="1.0">`
    : '';
  const styleClose = settings.style ? '</mstts:express-as>' : '';
  let body = '';
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const normalized = normalizeTTSText(seg.text);
    if (normalized) body += escapeXmlText(normalized);
    if (seg.addBreakAfter) body += '<break time="240ms"/>';
  }
  return (
    `<speak xmlns="http://www.w3.org/2001/10/synthesis" version="1.0" ` +
    `xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="${escapeXmlAttr(lang)}">` +
    `<voice name="${escapeXmlAttr(settings.voiceName)}">${styleOpen}` +
    `<prosody rate="${escapeXmlAttr(rateStr)}">${body}</prosody>` +
    `${styleClose}</voice></speak>`
  );
}

// Only the speech buffer supplies structured XML. Decoded book text stays literal on retries.
export function buildAzureSSML(content: string | Element, settings: TTSSettings): string {
  const rateStr = settings.rate >= 0 ? `+${settings.rate}%` : `${settings.rate}%`;
  const originalRoot = typeof content === 'string' ? null : content;
  const lang =
    originalRoot?.getAttribute('xml:lang') ||
    originalRoot?.getAttributeNS('http://www.w3.org/XML/1998/namespace', 'lang') ||
    originalRoot?.getAttribute('lang') ||
    voiceLocale(settings.voiceName) || 'zh-CN';

  const doc = document.implementation.createDocument(
    'http://www.w3.org/2001/10/synthesis',
    'speak',
  );
  const speak = doc.documentElement;
  speak.setAttribute('version', '1.0');
  speak.setAttributeNS(
    'http://www.w3.org/2000/xmlns/',
    'xmlns',
    'http://www.w3.org/2001/10/synthesis',
  );
  speak.setAttributeNS(
    'http://www.w3.org/2000/xmlns/',
    'xmlns:mstts',
    'http://www.w3.org/2001/mstts',
  );
  speak.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:lang', lang);

  const voice = doc.createElementNS('http://www.w3.org/2001/10/synthesis', 'voice');
  voice.setAttribute('name', settings.voiceName);
  speak.appendChild(voice);

  const speechContainer = settings.style
    ? doc.createElementNS('http://www.w3.org/2001/mstts', 'mstts:express-as')
    : voice;

  if (settings.style && speechContainer instanceof Element) {
    speechContainer.setAttribute('style', settings.style);
    speechContainer.setAttribute('styledegree', '1.0');
    voice.appendChild(speechContainer);
  }

  const prosody = doc.createElementNS('http://www.w3.org/2001/10/synthesis', 'prosody');
  prosody.setAttribute('rate', rateStr);
  speechContainer.appendChild(prosody);

  if (typeof content === 'string') {
    prosody.textContent = content;
  } else {
    content.childNodes.forEach((node) => {
      prosody.appendChild(doc.importNode(node, true));
    });
    Array.from(prosody.getElementsByTagNameNS('*', 'mark')).forEach((mark) => {
      const name = mark.getAttribute('name');
      if (!name) return;

      const bookmark = doc.createElementNS(
        'http://www.w3.org/2001/10/synthesis',
        'bookmark',
      );
      bookmark.setAttribute('mark', name);
      mark.replaceWith(bookmark);
    });
  }

  // Monolingual voices reject lang elements. Multilingual voices can detect
  // language from the text, so keep the contents without a language override.
  Array.from(prosody.getElementsByTagNameNS('*', 'lang')).forEach((language) => {
    language.replaceWith(...Array.from(language.childNodes));
  });

  normalizeSpeechTextNodes(prosody);

  return (xmlSerializer ??= new XMLSerializer()).serializeToString(doc);
}
