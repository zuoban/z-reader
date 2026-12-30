import { useEffect, useRef, useState } from 'react';
import { BookOpen, Trash2 } from 'lucide-react';
import { toast } from '@/lib/toast';
import { AppModal } from '@/components/AppModal';
import { Button, IconButton } from '@/components/ui';
import { api } from '@/lib/api';
import { ACCESS_GENERATION_KEY, subscribeAccessGeneration } from '@/lib/library-access';
import {
  getOfflineBook, listOfflineBooks, OFFLINE_BOOKS_CHANGED, removeOfflineBook,
} from '@/lib/offline-books';
import { currentManifest, downloadBook } from '@/lib/offline-download';
import { t } from '@/locales';
import type { OfflineBook } from '@/lib/offline-books';
import type { BookManifest } from '@/lib/types';

function formatSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576
    ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

function rangeLabel(book: OfflineBook) {
  const unit = book.paged ? t('页') : t('章');
  return book.last - book.first + 1 === book.count ? t('整本')
    : t('第 {0}{1} {2}', book.first + 1, book.last === book.first ? '' : `–${book.last + 1}`, unit);
}

function failureMessage(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'QuotaExceededError') return t('本机存储空间不足，请移除一些离线副本后重试');
    if (error.name === 'SecurityError') return t('浏览器不允许保存离线内容，请检查存储权限');
    if (error.name === 'TimeoutError') return t('下载超时，请检查网络并刷新页面后重试');
  }
  if (error instanceof TypeError) return t('下载中断，请检查网络和浏览器存储权限后重试');
  return error instanceof Error ? error.message : t('保存失败，请重试');
}

interface DownloadProps {
  bookId: string;
  onClose: () => void;
}

export function SaveOfflineDialog({ bookId, onClose }: DownloadProps) {
  const [book] = useState(() => getOfflineBook(bookId));
  const [manifest, setManifest] = useState<BookManifest>();
  const [issue, setIssue] = useState('');
  const [partial, setPartial] = useState(false);
  const [start, setStart] = useState(1);
  const [end, setEnd] = useState(1);
  const [ahead, setAhead] = useState(true);
  const [progress, setProgress] = useState<{ done: number; bytes: number }>();
  const download = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void currentManifest(bookId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.sections.length) throw new Error(t('暂时没有可保存的正文'));
      setManifest(result);
      if (book && book.count === result.sections.length && book.hash === result.content_hash) {
        setPartial(book.last - book.first + 1 < book.count);
        setStart(book.first + 1);
        setEnd(book.last + 1);
        setAhead(false);
      }
    }).catch(error => {
      if (!controller.signal.aborted) setIssue(failureMessage(error));
    });
    return () => {
      controller.abort();
      download.current?.abort();
    };
  }, [book, bookId]);
  useEffect(() => subscribeAccessGeneration(onClose), [onClose]);

  const total = manifest?.sections.length ?? 0;
  const paged = manifest?.mode === 'paged';
  const unit = paged ? t('页') : t('章');
  const first = partial ? start - 1 : 0;
  const last = partial ? Math.min(total, end + (ahead ? 2 : 0)) - 1 : total - 1;
  const count = last - first + 1;
  const valid = !partial || (Number.isInteger(start) && Number.isInteger(end)
    && start >= 1 && end <= total && start <= end);
  const changed = book && manifest && (book.hash !== manifest.content_hash || book.count !== total);

  function close() {
    download.current?.abort();
    onClose();
  }

  async function save() {
    if (!manifest || !valid || download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setProgress({ done: 0, bytes: 0 });
    setIssue('');
    try {
      await downloadBook({
        manifest, first, last, signal: controller.signal,
        onProgress: (done, bytes) => setProgress({ done, bytes }),
      });
      toast.success(t('《{0}》已保存至离线书库', manifest.title));
      onClose();
    } catch (error) {
      if (!controller.signal.aborted) {
        setIssue(failureMessage(error));
        setProgress(undefined);
      }
    } finally {
      download.current = null;
    }
  }

  const boundary = (label: string, value: number, set: (value: number) => void) => (
    <label className="grid min-w-0 flex-1 gap-1 text-xs text-muted-foreground">
      {label}
      <input type="number" min={1} max={total} step={1} inputMode="numeric" value={value || ''}
        onChange={event => set(Number(event.target.value))}
        className="min-h-11 w-full rounded-[var(--radius-control)] border border-input bg-card px-3 text-base tabular-nums text-foreground focus-visible:outline-ring" />
      {!paged && manifest?.sections[value - 1]?.label && (
        <span className="line-clamp-2 wrap-anywhere">{manifest.sections[value - 1].label}</span>
      )}
    </label>
  );
  return (
    <AppModal open onClose={close} title={t('保存到本机')} subtitle={manifest?.title}>
      <div className="ui-dialog-inset custom-scrollbar min-h-0 overflow-y-auto pb-2 text-sm">
        {!manifest && !issue && <p role="status">{t('正在获取目录…')}</p>}
        {book && <p className="mb-2 text-muted-foreground">
          {changed ? t('原书已更新') : t('已保存{0} · {1}', rangeLabel(book), formatSize(book.bytes))}{t('，保存成功后会替换旧副本。')}
        </p>}
        {manifest && !progress && (
          <fieldset>
            <legend className="sr-only">{t('保存范围')}</legend>
            {[false, true].map(range => (
              <label key={String(range)} className="flex min-h-11 cursor-pointer items-center gap-3">
                <input type="radio" name="scope" checked={partial === range}
                  className="size-4 accent-primary" onChange={() => setPartial(range)} />
                {range ? (paged ? t('指定页码') : t('指定章节')) : t('整本 · 共 {0} {1}', total, unit)}
              </label>
            ))}
            {partial && (
              <div className="ml-7">
                <div className="flex items-start gap-3">
                  {boundary(paged ? t('起始页') : t('起始章'), start, setStart)}
                  {boundary(paged ? t('结束页') : t('结束章'), end, setEnd)}
                </div>
                {!valid && <p role="alert" className="mt-2 text-destructive">{t('请输入 1 至 {0} 之间的连续范围', total)}</p>}
                {end < total && <label className="flex min-h-11 cursor-pointer items-center gap-2">
                  <input type="checkbox" checked={ahead} className="size-4 accent-primary"
                    onChange={event => setAhead(event.target.checked)} />
                  {t('同时缓存后 {0} {1}', Math.min(total - end, 2), unit)}
                </label>}
              </div>
            )}
          </fieldset>
        )}
        {progress && <div role="status" className="space-y-2 py-3 tabular-nums">
          <p>{t('已保存')} {progress.done} / {count} {unit} · {formatSize(progress.bytes)}</p>
          <progress aria-label={t('离线下载进度')} value={progress.done} max={count} className="w-full accent-primary" />
        </div>}
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          {t('仅保存在此浏览器，离线时也能打开。退出登录或会话失效后会清除副本。请在个人设备上使用。')}
        </p>
        {issue && <p role="alert" className="mt-2 text-destructive">{issue}</p>}
      </div>
      <div className="ui-dialog-footer"><div className="ui-dialog-footer-actions">
        <Button onClick={close}>{progress ? t('取消下载') : t('取消')}</Button>
        <Button variant="primary" disabled={!manifest || !valid} loading={Boolean(progress)} onClick={save}>
          {progress ? t('正在保存') : partial && valid ? t('保存 {0} {1}', count, unit) : t('保存整本')}
        </Button>
      </div></div>
    </AppModal>
  );
}

interface LibraryProps {
  onRead: (id: string) => void;
  onUpdate?: (id: string) => void;
  onClose?: () => void;
  onRetry?: () => void;
  retrying?: boolean;
}

export function OfflineLibrary({ onRead, onUpdate, onClose, onRetry, retrying }: LibraryProps) {
  const [books, setBooks] = useState(listOfflineBooks);
  const [removing, setRemoving] = useState<string>();
  const [updates, setUpdates] = useState<Map<string, string>>();
  const [checkFailed, setCheckFailed] = useState(false);
  useEffect(() => {
    const update = () => setBooks(listOfflineBooks());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.includes('z-reader-offline-book:') ||
          event.key === ACCESS_GENERATION_KEY) {
        update();
      }
    };
    const unsubscribe = subscribeAccessGeneration(update);
    window.addEventListener(OFFLINE_BOOKS_CHANGED, update);
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener(OFFLINE_BOOKS_CHANGED, update);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const online = Boolean(onUpdate);
  useEffect(() => {
    if (!online || !books.length) return;
    const controller = new AbortController();
    void api.getBooksStatus(books.map(b => b.id), controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const server = new Map(items.map(b => [b.id, b]));
      const changes = new Map<string, string>();
      for (const book of books) {
        const source = server.get(book.id);
        if (!source) changes.set(book.id, t('原书已移除'));
        else if (book.hash !== source.content_hash || source.title !== book.title
          || source.author !== book.author) changes.set(book.id, t('有更新'));
      }
      setUpdates(changes);
      setCheckFailed(false);
    }).catch(() => {
      if (!controller.signal.aborted) setCheckFailed(true);
    });
    return () => controller.abort();
  }, [books, online]);

  const summary = t('{0} 本 · 已用 {1}', books.length, formatSize(books.reduce((sum, b) => sum + b.bytes, 0)));
  const list = <>
    {checkFailed && <p className="text-sm text-muted-foreground" role="status">{t('暂时无法检查原书更新')}</p>}
    {!books.length && <p className="py-4 text-sm leading-6 text-muted-foreground">
      {t('还没有离线副本。联网后打开书籍的更多操作，选择“保存到本机”。')}
    </p>}
    <ul className="divide-y divide-border">
      {books.map(book => (
        <li key={book.id} className="py-3">
          <div className="flex items-center gap-2">
            <button type="button" className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-sm text-left hover:text-primary focus-visible:outline-ring"
              onClick={() => onRead(book.id)}>
              <BookOpen className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0">
                <span className="line-clamp-2 text-sm font-medium wrap-anywhere">{book.title}</span>
                <span className="block text-xs leading-5 text-muted-foreground">
                  {book.format.toUpperCase()} · {rangeLabel(book)} · {formatSize(book.bytes)}
                </span>
                {updates?.get(book.id) && <span className="text-xs text-primary">{updates.get(book.id)}</span>}
              </span>
            </button>
            {onUpdate && updates?.get(book.id) !== t('原书已移除') && (
              <Button variant="ghost" onClick={() => onUpdate(book.id)}>{t('更新')}</Button>
            )}
            <IconButton label={t('移除《{0}》的离线副本', book.title)} icon={<Trash2 className="size-4" />}
              onClick={() => setRemoving(book.id)} />
          </div>
          {removing === book.id && <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-xs text-muted-foreground">{t('仅移除本机副本，保留原书。')}</span>
            <Button variant="ghost" onClick={() => setRemoving(undefined)}>{t('取消')}</Button>
            <Button variant="danger-soft" onClick={async () => {
              await removeOfflineBook(book.id);
              if (getOfflineBook(book.id)) toast.error(t('本机存储不可用，无法移除'));
              setRemoving(undefined);
            }}>{t('确认移除')}</Button>
          </div>}
        </li>
      ))}
    </ul>
  </>;

  if (!onClose) return (
    <section aria-label={t('离线书库')} className="mx-auto w-full max-w-2xl pb-8">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div><h2 className="font-medium">{t('离线书库')}</h2><p className="text-sm text-muted-foreground">{summary}</p></div>
        <Button loading={retrying} onClick={onRetry}>{retrying ? t('连接中…') : t('重试连接')}</Button>
      </div>
      {list}
    </section>
  );
  return (
    <AppModal open onClose={onClose} title={t('离线书库')} subtitle={summary} size={520}>
      <div className="ui-dialog-inset custom-scrollbar min-h-0 overflow-y-auto pb-4">{list}</div>
    </AppModal>
  );
}
