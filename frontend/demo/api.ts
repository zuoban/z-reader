import type { Bookmark, Progress } from '@/lib/api';
import type { BookManifest, RenderedPDFPageText, RenderedSection } from '@/lib/types';
import catalog from './samples/catalog.json';

const root = import.meta.env.BASE_URL + 'samples/';
const key = 'z-reader:demo:v1';
type Sample = typeof catalog[number];
interface Session {
  day: string;
  progress: Record<string, Progress>;
  bookmarks: Record<string, Bookmark[]>;
}

function session(): Session {
  const day = new Date().toISOString().slice(0, 10);
  const stored = sessionStorage.getItem(key);
  if (stored) {
    const saved: Session = JSON.parse(stored);
    if (saved.day === day) return saved;
    sessionStorage.removeItem(key);
  }
  return { day, progress: {}, bookmarks: {} };
}

function save(state: Session, value: unknown) {
  sessionStorage.setItem(key, JSON.stringify(state));
  return Response.json(value);
}

function listBooks(state: Session, params: URLSearchParams) {
  const query = params.get('q')?.toLowerCase() || '';
  const category = params.get('category');
  const status = params.get('reading_status');
  const books = catalog.map(book => {
    const point = state.progress[book.id];
    const reading = !point ? 'unread' : point.percentage >= 100 ? 'finished' : 'reading';
    return { ...book, reading_status: reading, last_read_at: point?.updated_at };
  }).filter(book =>
    (!category || book.category === category) && (!status || book.reading_status === status)
    && !params.has('uncategorized') && !params.has('favorite')
    && [book.title, book.author].some(text => text.toLowerCase().includes(query)));
  const sort = params.get('sort');
  if (sort === 'title' || sort === 'author') {
    books.sort((a, b) => a[sort].localeCompare(b[sort]));
  } else if (sort === 'recent_added') {
    books.sort((a, b) => b.created_at.localeCompare(a.created_at));
  } else {
    books.sort((a, b) => (b.last_read_at || '').localeCompare(a.last_read_at || ''));
  }
  return Response.json({ books });
}

function summary(state: Session) {
  const categories: Record<string, number> = {};
  for (const book of catalog) categories[book.category] = (categories[book.category] || 0) + 1;
  const recent = Object.values(state.progress).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
  const book = catalog.find(item => item.id === recent?.book_id);
  return Response.json({
    total: catalog.length, categories, uncategorized: 0,
    resume_book: book && { ...book, percentage: recent.percentage },
  });
}

function sampleStats() {
  const days: Record<string, number> = {};
  const minutes = [18, 30, 12, 39, 20, 42, 25];
  minutes.forEach((value, index) => {
    const date = new Date();
    date.setDate(date.getDate() - index);
    days[date.toLocaleDateString('sv-SE')] = value * 60000;
  });
  const books = catalog.map(({ id, title }, i) => ({
    book_id: id, title, duration_ms: [64, 42, 35, 18, 15, 12][i] * 60000,
  }));
  return Response.json({ days, books, total_ms: books.reduce((n, b) => n + b.duration_ms, 0) });
}

async function matches(book: Sample, query: string, signal?: AbortSignal | null) {
  if (book.format === 'cbz' || !query) return [];
  const base = root + book.id + '/';
  const manifest: BookManifest = await (await fetch(base + 'manifest.json', { signal })).json();
  const results = [];
  for (const { index, label, start_frac } of manifest.sections) {
    const content = await (await fetch(base + index + '.json', { signal })).json();
    const paged = book.format === 'pdf';
    const blocks = paged ? (content as RenderedPDFPageText).spans :
      Array.from(new DOMParser().parseFromString((content as RenderedSection).html, 'text/html')
        .querySelectorAll('[data-zr-block]'), element => ({
          index: Number(element.getAttribute('data-zr-block')), text: element.textContent || '',
        }));
    const items = [];
    for (const { index: block, text } of blocks) {
      const lower = text.toLowerCase();
      for (let pos = lower.indexOf(query); pos >= 0; pos = lower.indexOf(query, pos + query.length)) {
        const end = pos + query.length;
        const loc = paged ? 'page=' + index : 'sec=' + index;
        const range = paged ? '' : '&src=1&eblk=' + block;
        items.push({
          cfi: `zr:v1:${loc}&blk=${block}&off=${pos}${range}&eoff=${end}`,
          section_label: label || String(index + 1), progress: start_frac * 100,
          excerpt: { pre: text.slice(Math.max(0, pos - 32), pos), match: text.slice(pos, end),
            post: text.slice(end, end + 32) },
        });
      }
    }
    if (items.length) results.push({ type: 'results', section: index, section_label: label, items });
  }
  return results;
}

async function search(book: Sample | undefined, query: string, signal?: AbortSignal | null) {
  if (book) {
    const results = await matches(book, query, signal);
    const total = results.reduce((sum, group) => sum + group.items.length, 0);
    return new Response([...results, { type: 'done', total }].map(row => JSON.stringify(row)).join('\n'));
  }
  const books = [];
  for (const sample of catalog) {
    const hits = (await matches(sample, query, signal)).flatMap(group => group.items);
    if (hits.length) books.push({ book_id: sample.id, title: sample.title,
      items: hits.slice(0, 5), truncated: hits.length > 5 });
  }
  return Response.json({ books, scanned: catalog.length, failed: 0, timed_out: 0,
    no_text: 1, skipped_sections: 0 });
}

// Only the demo build imports this adapter. Requests can read packaged files
// and change per-tab reading state. No request is forwarded to a live API.
export async function demoRequest(path: string, options: RequestInit): Promise<Response> {
  const { pathname, searchParams } = new URL(path, location.origin);
  const method = options.method || 'GET';
  const { signal } = options;
  signal?.throwIfAborted();
  const state = session();
  const denied = () => Response.json({ message: 'Read-only demo' }, { status: 403 });
  if (method === 'GET') {
    switch (pathname) {
      case '/api/auth/verify':
        return Response.json({ valid: true, password_required: false, tts_provider: 'disabled' });
      case '/api/books/batch/reparse': return Response.json(null);
      case '/api/books/summary': return summary(state);
      case '/api/books/search':
      case '/api/books/status':
      case '/api/books': return listBooks(state, searchParams);
      case '/api/progress': return Response.json(Object.values(state.progress));
      case '/api/reading-stats': return sampleStats();
    }
  }
  if (pathname === '/api/reading-stats' && method === 'POST') return Response.json({});
  const [, , domain, id, action, part] = pathname.split('/');
  const query = searchParams.get('q')?.trim().toLowerCase() || '';
  if (method === 'GET' && pathname === '/api/books/content-search') {
    return search(undefined, query, signal);
  }
  const book = catalog.find(item => item.id === id);
  if (!book) return denied();
  const input = () => JSON.parse(String(options.body));
  if (domain === 'progress') {
    if (method === 'GET') return Response.json(state.progress[id] || {
      user_id: 'personal', book_id: id, cfi: '', percentage: 0, updated_at: '',
    });
    if (method !== 'POST') return denied();
    state.progress[id] = { ...input(), book_id: id, user_id: 'personal', updated_at: new Date().toISOString() };
    return save(state, state.progress[id]);
  }
  if (domain !== 'books') return denied();
  if (action === 'bookmarks') {
    const list = state.bookmarks[id] ??= [];
    if (method === 'GET') return Response.json(list);
    if (method === 'POST') {
      const item = { ...input(), id: crypto.randomUUID(), user_id: 'personal',
        book_id: id, created_at: new Date().toISOString() };
      list.push(item);
      return save(state, item);
    }
    const item = list.find(entry => entry.id === part);
    if (!item) return denied();
    if (method === 'PATCH') {
      Object.assign(item, input());
      return save(state, item);
    }
    if (method === 'DELETE') {
      state.bookmarks[id] = list.filter(entry => entry !== item);
      return save(state, {});
    }
    return denied();
  }
  if (method !== 'GET') return denied();
  const base = root + id + '/';
  switch (action) {
    case undefined: return Response.json(book);
    case 'cover': return fetch(base + 'cover.jpg', { signal });
    case 'manifest': return fetch(base + 'manifest.json', { signal });
    case 'content-search': return search(book, query, signal);
    case 'sections':
    case 'pages':
      if (/^\d+$/.test(part)) return fetch(base + part + '.json', { signal });
  }
  return denied();
}
