import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, Copy, Pencil, X } from 'lucide-react';
import { AnnotationMarkPicker } from '@/components/reader/AnnotationMarkPicker';
import { observeAnnotations, readPassage } from '@/hooks/reader/annotations';
import { t } from '@/locales';
import type { ReaderAnnotation } from '@/hooks/useReaderBookmarks';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import type { Bookmark, BookmarkMark } from '@/lib/api';
import { annotationStyles } from '@/lib/reader-annotations';
import { getReaderPanelThemeVars } from '@/lib/reader-ui';

interface SelectionActionsProps {
  containerRef: RefObject<HTMLDivElement | null>;
  bookmarks: Bookmark[];
  chapter: string;
  percentage: number;
  uiScheme: ThemeColors;
  paused: boolean;
  saving: boolean;
  onSave: (annotation: ReaderAnnotation) => Promise<boolean>;
}

type Passage = Omit<ReaderAnnotation, 'mark' | 'note'> & { above: boolean };

export function ReaderSelectionActions({
  containerRef, bookmarks, paused, chapter, percentage, ...editor
}: SelectionActionsProps) {
  const [passage, setPassage] = useState<Passage | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const metaRef = useRef({ chapter, percentage, saving: editor.saving });
  useEffect(() => {
    metaRef.current = { chapter, percentage, saving: editor.saving };
  }, [chapter, percentage, editor.saving]);

  function dismiss() {
    document.getSelection()?.removeAllRanges();
    setPassage(null);
  }

  useEffect(() => {
    const host = containerRef.current?.querySelector<HTMLElement>('[data-zr-reader]');
    if (host) return observeAnnotations(host, bookmarks);
  }, [containerRef, bookmarks]);

  useEffect(() => {
    const host = containerRef.current?.querySelector<HTMLElement>('[data-zr-reader]');
    if (!host || paused) return;
    let dragging = false;
    function begin(event: PointerEvent) {
      dragging = event.pointerType === 'mouse' && event.button === 0;
    }
    function finish(event: PointerEvent) {
      if (!dragging && !event.composedPath().includes(host!)) return;
      dragging = false;
      update();
    }
    function update() {
      const meta = metaRef.current;
      if (dragging || meta.saving || panel.current?.contains(document.activeElement)) return;
      const selection = readPassage(host!);
      if (!selection) {
        setPassage(null);
        return;
      }
      setPassage({
        cfi: selection.cfi,
        quote: selection.quote,
        chapter: meta.chapter || (selection.page !== undefined ? t('第 {0} 页', selection.page + 1) : ''),
        percentage: selection.percentage ?? meta.percentage,
        above: (selection.bottom ?? 0) > window.innerHeight / 2,
      });
    }
    function keydown(event: KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented) return;
      const inPanel = panel.current?.contains(document.activeElement);
      if (event.shiftKey && event.key.startsWith('Arrow') && event.composedPath().includes(host!)) {
        // Leave Shift+Arrow to the browser's caret selection instead of turning a page.
        event.stopPropagation();
      }
      if (!panel.current) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!metaRef.current.saving) dismiss();
      } else if (event.key === 'Tab' && !inPanel && !event.shiftKey &&
        (event.target === document || event.target === document.body || event.composedPath().includes(host!))) {
        event.preventDefault();
        panel.current.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
      }
    }
    document.addEventListener('selectionchange', update);
    document.addEventListener('keydown', keydown, true);
    host.addEventListener('pointerdown', begin);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    // The book can be selected before this lazy panel has loaded.
    const frame = !panel.current && document.getSelection()?.rangeCount
      ? requestAnimationFrame(update) : null;
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', update);
      document.removeEventListener('keydown', keydown, true);
      host.removeEventListener('pointerdown', begin);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
    };
  }, [containerRef, paused]);

  if (paused && passage) setPassage(null);
  if (!passage || paused) return null;
  return (
    <div ref={panel}>
      <SelectionEditor key={passage.cfi} passage={passage} dismiss={dismiss} {...editor} />
    </div>
  );
}

function SelectionEditor({ passage, uiScheme, saving, onSave, dismiss }: {
  passage: Passage;
  dismiss: () => void;
} & Pick<SelectionActionsProps, 'uiScheme' | 'saving' | 'onSave'>) {
  const [mark, setMark] = useState<BookmarkMark>('yellow');
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const { above, ...selection } = passage;
  const tooLong = selection.quote.length > 32768 && Array.from(selection.quote).length > 32768;

  async function copyQuote() {
    try {
      await navigator.clipboard?.writeText(selection.quote);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  }

  async function save() {
    if (saving || tooLong) return;
    if (await onSave({ ...selection, mark, note: note.trim() })) dismiss();
  }

  return (
    <section
      aria-label={t('标注选中文字')}
      data-reader-interactive="true"
      className="reader-state-card fixed inset-x-3 z-50 mx-auto max-h-[75dvh] w-fit max-w-[calc(100%-1.5rem)] overflow-auto rounded-[var(--radius-card)] p-2 text-sm shadow-[var(--shadow-2)]"
      style={{
        ...getReaderPanelThemeVars(uiScheme),
        ...(above || editing
          ? { top: 'calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.5rem)' }
          : { bottom: 'calc(var(--status-bar-reserved) + 0.75rem)' }),
      }}
      onMouseDown={(event) => {
        // Preserve the native selection while choosing a style, including on Safari.
        if ((event.target as Element).closest('button')) event.preventDefault();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void save();
        }
      }}
    >
      <div className="flex items-center justify-between gap-1">
        <AnnotationMarkPicker value={mark} onChange={setMark} disabled={saving} />
        <button type="button" className="reader-panel-icon" aria-label={t('取消标注')} title={t('取消标注')}
          onClick={dismiss} disabled={saving}>
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      {editing && (
        <>
          <blockquote className="mx-2 my-1 line-clamp-2 w-60 max-w-full wrap-anywhere text-[var(--reader-panel-muted)]">
            {selection.quote}
          </blockquote>
          <textarea
            autoFocus
            aria-label={t('标注笔记')}
            className="reader-bookmark-editor my-2"
            rows={3}
            value={note}
            maxLength={10240}
            readOnly={saving}
            placeholder={t('写下想法…')}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </>
      )}
      {tooLong && <p role="alert" className="px-2 py-1">{t('选中文字过长，请缩短选区。')}</p>}
      <div className="flex items-center justify-between gap-2">
        <span aria-live="polite" className="pl-2 text-xs text-[var(--reader-panel-muted)]">
          {annotationStyles[mark].label}
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            className="reader-panel-secondary"
            onClick={() => void copyQuote()}
            disabled={saving}
            aria-label={copied ? t('已复制') : t('复制')}
          >
            {copied
              ? <Check aria-hidden="true" className="size-3.5" />
              : <Copy aria-hidden="true" className="size-3.5" />}
            {copied ? t('已复制') : t('复制')}
          </button>
          {!editing && (
            <button type="button" className="reader-panel-secondary" onClick={() => setEditing(true)} disabled={saving}>
              <Pencil aria-hidden="true" className="size-3.5" />{t('写笔记')}
            </button>
          )}
          <button type="button" className="reader-panel-action" onClick={() => void save()}
            aria-busy={saving} disabled={saving || tooLong} aria-keyshortcuts="Control+Enter Meta+Enter">
            {saving ? t('保存中…') : t('保存标注')}
          </button>
        </div>
      </div>
    </section>
  );
}
