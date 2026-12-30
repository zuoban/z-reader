import { t } from '@/locales';
export type CodeLang =
  | 'sql'
  | 'shell'
  | 'java'
  | 'go'
  | 'python'
  | 'js'
  | 'ts'
  | 'c'
  | 'json'
  | 'xml'
  | 'config'
  | 'output'
  | 'code';

export type TokenClass = 'kw' | 'str' | 'cmt' | 'num' | 'fn' | 'type' | 'prop' | 'meta';

export interface TokenSpan {
  start: number;
  end: number;
  cls: TokenClass;
}

export interface DetectedCodeLanguage {
  id: CodeLang;
  label: string;
}

const SHORT_CODE_MAX_LINES = 8;
const MAX_HIGHLIGHT_CHARS = 32_768;

const EXPLICIT_LANG_ALIASES: Record<string, DetectedCodeLanguage> = {
  sql: { id: 'sql', label: 'SQL' },
  mysql: { id: 'sql', label: 'MYSQL' },
  pgsql: { id: 'sql', label: 'SQL' },
  postgres: { id: 'sql', label: 'SQL' },
  postgresql: { id: 'sql', label: 'SQL' },
  sqlite: { id: 'sql', label: 'SQL' },
  sh: { id: 'shell', label: 'SHELL' },
  bash: { id: 'shell', label: 'BASH' },
  zsh: { id: 'shell', label: 'SHELL' },
  shell: { id: 'shell', label: 'SHELL' },
  console: { id: 'shell', label: 'CONSOLE' },
  terminal: { id: 'shell', label: 'SHELL' },
  java: { id: 'java', label: 'JAVA' },
  kotlin: { id: 'java', label: 'KOTLIN' },
  kt: { id: 'java', label: 'KOTLIN' },
  csharp: { id: 'java', label: 'C#' },
  cs: { id: 'java', label: 'C#' },
  go: { id: 'go', label: 'GO' },
  golang: { id: 'go', label: 'GO' },
  py: { id: 'python', label: 'PYTHON' },
  python: { id: 'python', label: 'PYTHON' },
  js: { id: 'js', label: 'JS' },
  jsx: { id: 'js', label: 'JSX' },
  javascript: { id: 'js', label: 'JS' },
  ts: { id: 'ts', label: 'TS' },
  tsx: { id: 'ts', label: 'TSX' },
  typescript: { id: 'ts', label: 'TS' },
  c: { id: 'c', label: 'C' },
  cpp: { id: 'c', label: 'C++' },
  'c++': { id: 'c', label: 'C++' },
  cxx: { id: 'c', label: 'C++' },
  rust: { id: 'c', label: 'RUST' },
  rs: { id: 'c', label: 'RUST' },
  json: { id: 'json', label: 'JSON' },
  xml: { id: 'xml', label: 'XML' },
  html: { id: 'xml', label: 'HTML' },
  xhtml: { id: 'xml', label: 'HTML' },
  svg: { id: 'xml', label: 'SVG' },
  ini: { id: 'config', label: 'INI' },
  toml: { id: 'config', label: 'TOML' },
  yaml: { id: 'config', label: 'YAML' },
  yml: { id: 'config', label: 'YAML' },
  conf: { id: 'config', label: 'CONFIG' },
  cnf: { id: 'config', label: 'CONFIG' },
  properties: { id: 'config', label: 'CONFIG' },
  text: { id: 'output', label: 'TEXT' },
  plain: { id: 'output', label: 'TEXT' },
  output: { id: 'output', label: 'OUTPUT' },
};

const KEYWORDS_BY_LANG: Partial<Record<CodeLang, Set<string>>> = {
  sql: new Set([
    'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete',
    'create', 'alter', 'drop', 'table', 'index', 'database', 'view', 'trigger', 'procedure',
    'join', 'inner', 'left', 'right', 'outer', 'cross', 'on', 'using', 'as', 'and', 'or',
    'not', 'in', 'is', 'null', 'like', 'between', 'exists', 'distinct', 'order', 'group',
    'by', 'having', 'limit', 'offset', 'union', 'all', 'case', 'when', 'then', 'else', 'end',
    'primary', 'key', 'foreign', 'references', 'unique', 'default', 'auto_increment', 'engine',
    'charset', 'explain', 'show', 'describe', 'desc', 'asc', 'begin', 'commit', 'rollback',
    'transaction', 'lock', 'tables', 'grant', 'revoke', 'true', 'false',
  ]),
  java: new Set([
    'public', 'private', 'protected', 'class', 'interface', 'enum', 'abstract', 'static',
    'final', 'void', 'extends', 'implements', 'new', 'return', 'if', 'else', 'for', 'while',
    'do', 'switch', 'case', 'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw',
    'throws', 'import', 'package', 'this', 'super', 'true', 'false', 'null', 'boolean', 'int',
    'long', 'double', 'float', 'char', 'byte', 'short', 'synchronized', 'volatile', 'override',
    'virtual', 'async', 'await', 'using', 'namespace', 'var', 'val', 'fun',
  ]),
  go: new Set([
    'package', 'import', 'func', 'return', 'type', 'struct', 'interface', 'map', 'chan', 'go',
    'defer', 'select', 'case', 'default', 'switch', 'if', 'else', 'for', 'range', 'break',
    'continue', 'const', 'var', 'true', 'false', 'nil', 'iota', 'fallthrough', 'goto',
  ]),
  python: new Set([
    'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and', 'or',
    'is', 'import', 'from', 'as', 'try', 'except', 'finally', 'raise', 'with', 'yield',
    'lambda', 'pass', 'break', 'continue', 'global', 'nonlocal', 'assert', 'del', 'async',
    'await', 'True', 'False', 'None', 'self',
  ]),
  js: new Set([
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
    'case', 'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class',
    'extends', 'super', 'this', 'import', 'export', 'from', 'async', 'await', 'typeof',
    'instanceof', 'in', 'of', 'true', 'false', 'null', 'undefined', 'void', 'yield',
  ]),
  ts: new Set([
    'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
    'case', 'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class',
    'extends', 'implements', 'interface', 'type', 'enum', 'readonly', 'private', 'public',
    'protected', 'super', 'this', 'import', 'export', 'from', 'async', 'await', 'typeof',
    'keyof', 'as', 'in', 'of', 'true', 'false', 'null', 'undefined', 'void', 'unknown', 'never',
  ]),
  c: new Set([
    'int', 'long', 'short', 'char', 'float', 'double', 'void', 'unsigned', 'signed', 'const',
    'static', 'extern', 'struct', 'union', 'enum', 'typedef', 'sizeof', 'return', 'if', 'else',
    'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'goto', 'class',
    'public', 'private', 'protected', 'virtual', 'template', 'typename', 'namespace', 'using',
    'new', 'delete', 'nullptr', 'true', 'false', 'auto', 'fn', 'let', 'mut', 'pub', 'impl',
    'match', 'trait', 'mod', 'use', 'where', 'NULL',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'export', 'local', 'return', 'exit', 'echo', 'cd', 'sudo', 'grep', 'awk',
    'sed', 'cat', 'chmod', 'chown', 'mkdir', 'rm', 'cp', 'mv', 'ls', 'find', 'xargs', 'curl',
    'wget', 'docker', 'git', 'npm', 'mysql', 'mysqld', 'mysqldump', 'service', 'systemctl',
  ]),
};

const BUILTIN_TYPES = new Set([
  'String', 'Integer', 'Long', 'Boolean', 'Double', 'Object', 'List', 'Map', 'Set',
  'Array', 'Promise', 'Record', 'Error', 'Date', 'Buffer', 'Stream',
  'VARCHAR', 'INT', 'BIGINT', 'TINYINT', 'SMALLINT', 'DECIMAL', 'DATETIME', 'TIMESTAMP',
  'TEXT', 'BLOB', 'CHAR', 'ENUM', 'JSON', 'InnoDB', 'MyISAM',
  'string', 'number', 'boolean', 'int64', 'uint64', 'float64', 'byte', 'rune', 'error', 'any',
]);

function extractExplicitLanguage(pre: Element): DetectedCodeLanguage | null {
  const candidates = [
    pre.getAttribute('class') ?? '',
    pre.querySelector('code')?.getAttribute('class') ?? '',
  ];
  for (const raw of candidates) {
    const match = raw.match(
      /(?:^|\s)(?:language-|lang-|highlight-source-|brush:\s*)([a-z0-9+#-]+)/i,
    );
    if (match) {
      const normalized = match[1].toLowerCase();
      if (EXPLICIT_LANG_ALIASES[normalized]) {
        return EXPLICIT_LANG_ALIASES[normalized];
      }
      return { id: 'code', label: normalized.toUpperCase() };
    }
  }
  return null;
}

export function detectCodeLanguage(pre: Element | null, text: string): DetectedCodeLanguage {
  if (pre) {
    const explicit = extractExplicitLanguage(pre);
    if (explicit) return explicit;
  }

  const trimmed = text.trim();
  if (!trimmed) return { id: 'code', label: 'CODE' };

  // JSON
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null) {
        return { id: 'json', label: 'JSON' };
      }
    } catch {
      // Not valid JSON; keep checking other languages.
    }
  }

  // XML / HTML
  if (/^<(?:!DOCTYPE|\?xml|[a-zA-Z][\w:-]*(?:\s[^>]*)?\/?>)/.test(trimmed)) {
    const isHtml = /<!DOCTYPE\s+html|<html\b|<div\b|<script\b|<body\b/i.test(trimmed);
    return { id: 'xml', label: isHtml ? 'HTML' : 'XML' };
  }

  // SQL / MySQL
  if (
    /(?:^|\n)\s*mysql>\s/i.test(trimmed) ||
    /\b(?:SELECT\s+[^;]{1,400}?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|DATABASE|VIEW)|ALTER\s+TABLE|EXPLAIN\s+(?:SELECT|EXTENDED)|SHOW\s+(?:STATUS|VARIABLES|TABLES|ENGINE|PROCESSLIST|CREATE))\b/i.test(
      trimmed,
    )
  ) {
    return {
      id: 'sql',
      label: /(?:^|\n)\s*mysql>\s/i.test(trimmed) ? 'MYSQL' : 'SQL',
    };
  }

  // Shell / Console commands (e.g. `# src/datagen -w 10`, `$ curl ...`, `#!/bin/bash`)
  if (
    /^#!\/(?:usr\/bin\/env\s+|bin\/)(?:ba|z|da)?sh\b/.test(trimmed) ||
    /(?:^|\n)\s*(?:[$#]\s+(?:[\w./~-]+\/[\w./~-]+|(?:sudo|mysql|mysqld|mysqldump|git|docker|npm|curl|wget|cd|ls|cat|grep|awk|sed|chmod|chown|service|systemctl|apt-get|yum|brew|python3?|go|java|javac)\b)|(?:root|mysql|ubuntu)@[\w.-]+[:#$\s])/.test(
      trimmed,
    )
  ) {
    return { id: 'shell', label: 'SHELL' };
  }

  // Java / C# / Kotlin
  if (
    /\b(?:public|private|protected)\s+(?:class|interface|enum|abstract|static|final|void)\b/.test(
      trimmed,
    ) ||
    /\b(?:implements|extends)\s+[A-Z]\w*/.test(trimmed) ||
    /\bSystem\.out\.|@Override\b/.test(trimmed)
  ) {
    return { id: 'java', label: 'JAVA' };
  }

  // Go
  if (
    /\bpackage\s+[a-z]\w*\b/.test(trimmed) ||
    /\bfunc\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\(/.test(trimmed) ||
    /\b(?:defer|go)\s+[A-Za-z_]\w*\(/.test(trimmed)
  ) {
    return { id: 'go', label: 'GO' };
  }

  // Python
  if (
    /\bdef\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?\s*:/.test(trimmed) ||
    /\bfrom\s+[\w.]+\s+import\s+/.test(trimmed) ||
    /\belif\s+.+:/.test(trimmed)
  ) {
    return { id: 'python', label: 'PYTHON' };
  }

  // TypeScript / JavaScript
  if (
    /\b(?:export\s+(?:default\s+)?(?:interface|type)\s+\w+|:\s*(?:string|number|boolean|unknown)\b)/.test(
      trimmed,
    )
  ) {
    return { id: 'ts', label: 'TS' };
  }
  if (
    /\b(?:const|let)\s+\w+\s*=|\basync\s+function\b|\bconsole\.log\s*\(|=>\s*\{/.test(trimmed)
  ) {
    return { id: 'js', label: 'JS' };
  }

  // C / C++
  if (/#include\s*[<"]|\bint\s+main\s*\(|\bstd::|\bprintf\s*\(/.test(trimmed)) {
    return { id: 'c', label: /\bstd::|\bclass\s+\w+/.test(trimmed) ? 'C++' : 'C' };
  }

  // INI / Config (e.g. my.cnf `[mysqld]`)
  const lines = trimmed.split('\n');
  const kvLines = lines.filter((line) => /^\s*[A-Za-z_][\w.-]*\s*=\s*\S+/.test(line)).length;
  if (
    /^\s*\[[A-Za-z0-9_.-]+\]\s*$/m.test(trimmed) ||
    (kvLines >= 2 && kvLines >= Math.ceil(lines.filter((l) => l.trim()).length * 0.4) && !/[;{}]/.test(trimmed))
  ) {
    return { id: 'config', label: 'CONFIG' };
  }

  // Program / CLI output heuristic
  if (
    lines.length >= 2 &&
    !trimmed.includes('{') &&
    !trimmed.includes(';') &&
    /(?:\.\.\.|^\s*\d+\s+rows?\s+in\s+set|Finished\s|Generating\s|Output\s|Error:|WARNING:)/im.test(
      trimmed,
    )
  ) {
    return { id: 'output', label: 'OUTPUT' };
  }

  return { id: 'code', label: 'CODE' };
}

function addToken(spans: TokenSpan[], start: number, end: number, cls: TokenClass): void {
  if (end <= start) return;
  spans.push({ start, end, cls });
}

function tokenizeXML(text: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const re =
    /<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|\/>|>|([A-Za-z_:][\w:.-]*)(?=\s*=)|"[^"]*"|'[^']*'/g;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const raw = m[0];
    const end = start + raw.length;
    if (raw.startsWith('<!--')) {
      addToken(spans, start, end, 'cmt');
    } else if (raw.startsWith('<') || raw === '>' || raw === '/>') {
      addToken(spans, start, end, 'kw');
    } else if (raw.startsWith('"') || raw.startsWith("'")) {
      addToken(spans, start, end, 'str');
    } else {
      addToken(spans, start, end, 'prop');
    }
  }
  return spans;
}

function tokenizeJSON(text: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const raw = m[0];
    if (m[1]) {
      const strEnd = start + m[1].length;
      addToken(spans, start, strEnd, m[2] ? 'prop' : 'str');
    } else if (/^(?:true|false|null)$/.test(raw)) {
      addToken(spans, start, start + raw.length, 'kw');
    } else {
      addToken(spans, start, start + raw.length, 'num');
    }
  }
  return spans;
}

function tokenizeShellOrOutput(text: string, isShell: boolean): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const isShebangScript = /^#!/.test(text.trimStart());
  let lineStart = 0;

  while (lineStart <= text.length) {
    const nlIdx = text.indexOf('\n', lineStart);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const line = text.slice(lineStart, lineEnd);

    if (isShebangScript && lineStart === 0) {
      addToken(spans, lineStart, lineEnd, 'meta');
    } else if (isShebangScript && /^\s*#/.test(line)) {
      addToken(spans, lineStart, lineEnd, 'cmt');
    } else {
      const re =
        /(?:^(\s*(?:[$#]|mysql>|>>>)\s+))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:^|\s)(--?[A-Za-z0-9][\w-]*)|(\/[A-Za-z0-9._~/-]+)|(\b[A-Za-z_][\w.-]*)(?=\s*=)|\b\d+(?:\.\d+)?(?:[KMGTP]i?B?|%|ms|s)?\b|(\b[A-Za-z_]\w*\b)/g;
      let cursor = 0;
      for (const m of line.matchAll(re)) {
        const idx = m.index ?? 0;
        const raw = m[0];
        if (idx < cursor) continue;
        if (m[1]) {
          const prompt = m[1].trimEnd();
          const leading = m[1].length - m[1].trimStart().length;
          addToken(spans, lineStart + idx + leading, lineStart + idx + prompt.length, 'meta');
          cursor = idx + m[1].length;
        } else if (raw.startsWith('"') || raw.startsWith("'")) {
          addToken(spans, lineStart + idx, lineStart + idx + raw.length, 'str');
          cursor = idx + raw.length;
        } else if (m[2]) {
          const flagOffset = raw.indexOf(m[2]);
          addToken(
            spans,
            lineStart + idx + flagOffset,
            lineStart + idx + flagOffset + m[2].length,
            'prop',
          );
          cursor = idx + raw.length;
        } else if (m[3]) {
          addToken(spans, lineStart + idx, lineStart + idx + raw.length, 'str');
          cursor = idx + raw.length;
        } else if (m[4]) {
          addToken(spans, lineStart + idx, lineStart + idx + m[4].length, 'prop');
          cursor = idx + m[4].length;
        } else if (/^\d/.test(raw)) {
          addToken(spans, lineStart + idx, lineStart + idx + raw.length, 'num');
          cursor = idx + raw.length;
        } else if (m[5] && isShell && KEYWORDS_BY_LANG.shell?.has(m[5])) {
          addToken(spans, lineStart + idx, lineStart + idx + m[5].length, 'kw');
          cursor = idx + m[5].length;
        }
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return spans;
}

function tokenizeConfig(text: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const re =
    /#[^\n]*|;[^\n]*|^\s*\[[^\]]+\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|^\s*[A-Za-z_][\w.-]*(?=\s*=)|\b(?:true|false|on|off|yes|no)\b|\b\d+(?:\.\d+)?[KMGTP%]?\b/gim;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const raw = m[0];
    const end = start + raw.length;
    const trimmed = raw.trimStart();
    const offset = raw.length - trimmed.length;
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) {
      addToken(spans, start + offset, end, 'cmt');
    } else if (trimmed.startsWith('[')) {
      addToken(spans, start + offset, end, 'meta');
    } else if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
      addToken(spans, start + offset, end, 'str');
    } else if (/^(?:true|false|on|off|yes|no)$/i.test(trimmed)) {
      addToken(spans, start + offset, end, 'kw');
    } else if (/^\d/.test(trimmed)) {
      addToken(spans, start + offset, end, 'num');
    } else {
      addToken(spans, start + offset, end, 'prop');
    }
  }
  return spans;
}

const SQL_TOKEN_RE = buildTokenRegex(true, false);
const PYTHON_TOKEN_RE = buildTokenRegex(false, true);
const DEFAULT_TOKEN_RE = buildTokenRegex(false, false);
const PASCAL_CASE_RE = /^[A-Z][A-Za-z0-9_]*$/;
const HAS_LOWER_RE = /[a-z]/;
const CALL_PAREN_RE = /^\s*\(/;

function buildTokenRegex(isSQL: boolean, isPython: boolean): RegExp {
  const commentPattern = isSQL
    ? `--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/|#[^\\n]*`
    : isPython
      ? `#[^\\n]*`
      : `\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/`;
  return new RegExp(
    `(${commentPattern})` +
      `|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)` +
      `|(@[A-Za-z_]\\w*|#include\\b|mysql>)` +
      `|(\\b0x[0-9a-fA-F]+\\b|\\b\\d+(?:\\.\\d+)?\\b)` +
      `|(\\b[A-Za-z_]\\w*\\b)`,
    'g',
  );
}

export function tokenizeCode(text: string, lang: CodeLang): TokenSpan[] {
  if (!text || text.length > MAX_HIGHLIGHT_CHARS) return [];
  if (lang === 'xml') return tokenizeXML(text);
  if (lang === 'json') return tokenizeJSON(text);
  if (lang === 'shell' || lang === 'output') return tokenizeShellOrOutput(text, lang === 'shell');
  if (lang === 'config') return tokenizeConfig(text);

  const keywords = KEYWORDS_BY_LANG[lang] ?? KEYWORDS_BY_LANG.java!;
  const isSQL = lang === 'sql';
  const isPython = lang === 'python';

  const re = isSQL ? SQL_TOKEN_RE : isPython ? PYTHON_TOKEN_RE : DEFAULT_TOKEN_RE;
  re.lastIndex = 0;

  const spans: TokenSpan[] = [];
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    const raw = m[0];
    const end = start + raw.length;

    if (m[1]) {
      addToken(spans, start, end, 'cmt');
    } else if (m[2]) {
      addToken(spans, start, end, 'str');
    } else if (m[3]) {
      addToken(spans, start, end, 'meta');
    } else if (m[4]) {
      addToken(spans, start, end, 'num');
    } else if (m[5]) {
      const lookup = isSQL ? raw.toLowerCase() : raw;
      if (keywords.has(lookup)) {
        addToken(spans, start, end, 'kw');
      } else if (BUILTIN_TYPES.has(raw) || (!isSQL && PASCAL_CASE_RE.test(raw) && HAS_LOWER_RE.test(raw))) {
        addToken(spans, start, end, 'type');
      } else if (CALL_PAREN_RE.test(text.slice(end, end + 8))) {
        addToken(spans, start, end, 'fn');
      }
    }
  }
  return spans;
}

interface PreTextRun {
  node: Text;
  start: number;
  end: number;
}

function collectPreTextRuns(pre: Element): { runs: PreTextRun[]; fullText: string } {
  const ownerDoc = pre.ownerDocument ?? document;
  const walker = ownerDoc.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  const runs: PreTextRun[] = [];
  const parts: string[] = [];
  let offset = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    const val = textNode.nodeValue ?? '';
    if (!val) continue;
    runs.push({ node: textNode, start: offset, end: offset + val.length });
    parts.push(val);
    offset += val.length;
  }
  return { runs, fullText: parts.join('') };
}

/**
 * Wraps detected syntax tokens inside existing leaf Text nodes without removing
 * or modifying inline elements (such as <b>, <em>, <a id=...>) or altering UTF-16 text offsets.
 */
export function applyTokenSpansToPre(
  pre: Element,
  spans: TokenSpan[],
  precomputedRuns?: PreTextRun[],
): void {
  if (spans.length === 0) return;
  const ownerDoc = pre.ownerDocument ?? document;
  const runs = precomputedRuns ?? collectPreTextRuns(pre).runs;
  if (runs.length === 0) return;

  let spanCursor = 0;
  for (const run of runs) {
    while (spanCursor < spans.length && spans[spanCursor].end <= run.start) {
      spanCursor += 1;
    }
    if (spanCursor >= spans.length || spans[spanCursor].start >= run.end) {
      continue;
    }

    const parent = run.node.parentNode;
    if (!parent) continue;

    const val = run.node.nodeValue ?? '';
    const frag = ownerDoc.createDocumentFragment();
    let localPos = 0;
    let idx = spanCursor;

    while (idx < spans.length && spans[idx].start < run.end) {
      const tok = spans[idx];
      const segStart = Math.max(tok.start, run.start) - run.start;
      const segEnd = Math.min(tok.end, run.end) - run.start;

      if (segStart > localPos) {
        frag.append(ownerDoc.createTextNode(val.slice(localPos, segStart)));
      }
      if (segEnd > segStart) {
        const spanEl = ownerDoc.createElement('span');
        spanEl.className = `zr-tok-${tok.cls}`;
        spanEl.textContent = val.slice(segStart, segEnd);
        frag.append(spanEl);
        localPos = segEnd;
      }

      if (tok.end <= run.end) {
        idx += 1;
      } else {
        break;
      }
    }

    if (localPos < val.length) {
      frag.append(ownerDoc.createTextNode(val.slice(localPos)));
    }
    parent.replaceChild(frag, run.node);
  }
}

const COPY_ICON_SVG =
  '<svg class="zr-code-copy-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON_SVG =
  '<svg class="zr-code-copy-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

/**
 * Enhances all <pre> blocks within a mounted chapter root into GitHub / VitePress style
 * code cards with a non-TTS header bar (detected language badge + copy button),
 * smart pagination short-block marker (<= 8 lines), and lossless syntax highlighting.
 */
export function enhanceCodeBlocks(root: ParentNode): void {
  const preList = Array.from(root.querySelectorAll<HTMLElement>('pre'));
  if (preList.length === 0) return;

  const ownerDoc =
    root instanceof Document ? root : (root as Node).ownerDocument ?? document;

  const copyBtnTemplate = ownerDoc.createElement('button');
  copyBtnTemplate.type = 'button';
  copyBtnTemplate.className = 'zr-code-copy';
  copyBtnTemplate.dataset.readerInteractive = 'true';
  copyBtnTemplate.setAttribute('aria-label', t('复制代码'));
  copyBtnTemplate.setAttribute('title', t('复制代码'));
  copyBtnTemplate.innerHTML = `${COPY_ICON_SVG}<span class="zr-code-copy-label">${t('复制')}</span>`;

  for (const pre of preList) {
    if (pre.dataset.zrCodeEnhanced === 'true') continue;
    const parent = pre.parentNode;
    if (!parent) continue;

    const { runs, fullText } = collectPreTextRuns(pre);
    if (!fullText.trim()) continue;

    pre.dataset.zrCodeEnhanced = 'true';

    const detectSample =
      fullText.length > MAX_HIGHLIGHT_CHARS ? fullText.slice(0, MAX_HIGHLIGHT_CHARS) : fullText;
    const detected = detectCodeLanguage(pre, detectSample);
    const spans = tokenizeCode(fullText, detected.id);
    applyTokenSpansToPre(pre, spans, runs);

    const lineCount = fullText.split('\n').length;

    const card = ownerDoc.createElement('div');
    card.className = 'zr-code-card';
    card.dataset.zrCodeShort =
      lineCount <= SHORT_CODE_MAX_LINES && fullText.length <= 640 ? 'true' : 'false';
    card.dataset.zrCodeLang = detected.id;

    const header = ownerDoc.createElement('div');
    header.className = 'zr-code-header';
    header.dataset.zrTtsIgnore = 'true';
    header.dataset.readerInteractive = 'true';

    const langBadge = ownerDoc.createElement('span');
    langBadge.className = 'zr-code-lang';
    langBadge.setAttribute('aria-hidden', 'true');
    langBadge.textContent = detected.label;

    const copyBtn = copyBtnTemplate.cloneNode(true) as HTMLButtonElement;

    header.append(langBadge, copyBtn);

    parent.insertBefore(card, pre);
    card.append(header, pre);
  }
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. HTTP LAN origin or denied permission).
    }
  }

  if (typeof document === 'undefined') return false;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.append(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

const copyResetTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

export function handleCodeCopyClick(event: MouseEvent): boolean {
  const rawTarget =
    (typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target) ??
    event.target;
  if (!(rawTarget instanceof Element)) return false;
  const copyBtn = rawTarget.closest<HTMLButtonElement>('button.zr-code-copy');
  if (!copyBtn) return false;

  event.preventDefault();
  event.stopPropagation();

  const card = copyBtn.closest('.zr-code-card');
  const pre = card?.querySelector('pre');
  const text = pre?.textContent ?? '';
  if (!text) return true;

  void copyTextWithFallback(text).then((ok) => {
    const prevTimer = copyResetTimers.get(copyBtn);
    if (prevTimer) clearTimeout(prevTimer);

    if (!ok) {
      copyBtn.dataset.copyError = 'true';
      copyBtn.setAttribute('aria-label', t('复制失败'));
      copyBtn.innerHTML = `<span class="zr-code-copy-label">${t('复制失败')}</span>`;
      const timer = setTimeout(() => {
        delete copyBtn.dataset.copyError;
        copyBtn.setAttribute('aria-label', t('复制代码'));
        copyBtn.innerHTML = `${COPY_ICON_SVG}<span class="zr-code-copy-label">${t('复制')}</span>`;
        copyResetTimers.delete(copyBtn);
      }, 1800);
      copyResetTimers.set(copyBtn, timer);
      return;
    }

    delete copyBtn.dataset.copyError;
    copyBtn.dataset.copied = 'true';
    copyBtn.setAttribute('aria-label', t('已复制代码'));
    copyBtn.innerHTML = `${CHECK_ICON_SVG}<span class="zr-code-copy-label">${t('已复制')}</span>`;

    const timer = setTimeout(() => {
      delete copyBtn.dataset.copied;
      copyBtn.setAttribute('aria-label', t('复制代码'));
      copyBtn.innerHTML = `${COPY_ICON_SVG}<span class="zr-code-copy-label">${t('复制')}</span>`;
      copyResetTimers.delete(copyBtn);
    }, 1800);
    copyResetTimers.set(copyBtn, timer);
  });

  return true;
}
