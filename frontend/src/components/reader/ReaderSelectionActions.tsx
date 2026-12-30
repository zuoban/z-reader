import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { Check, Copy, Pencil, X } from 'lucide-react';
import { AnnotationMarkPicker } from '@/components/reader/AnnotationMarkPicker';
import { observeAnnotations, readPassage } from '@/hooks/reader/annotations';
import { t } from '@/locales';
import type { ReaderAnnotation } from '@/hooks/useReaderBookmarks';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import type { Bookmark, BookmarkMark } from '@/lib/api';
import { annotationStyles } from '@/lib/reader-annotations';
import { parseReaderLocator } from '@/lib/reader-locator';
import { getReaderPanelThemeVars } from '@/lib/reader-ui';
import { toast } from '@/lib/toast';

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

interface VisualViewportMetrics {
  height: number;
  offsetTop: number;
  layoutHeight: number;
}

const TOUCH_SELECTION_DEBOUNCE_MS = 180;
const PANEL_INTERACT_GRACE_MS = 350;
const KEYBOARD_HEIGHT_THRESHOLD = 100;

function compareTuples(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function isSelectionAdjustment(prevCfi: string, nextCfi: string): boolean {
  if (prevCfi === nextCfi) return true;
  const prev = parseReaderLocator(prevCfi);
  const next = parseReaderLocator(nextCfi);
  if (!prev || !next || prev.kind !== next.kind || prev.kind === 'legacy-cfi') {
    return false;
  }
  if (prev.kind === 'reflow' && next.kind === 'reflow') {
    if (prev.section !== next.section) return false;
    const prevStart = [prev.block ?? 0, prev.offset ?? 0];
    const prevEnd = [prev.endBlock ?? prev.block ?? 0, prev.endOffset ?? prev.offset ?? 0];
    const nextStart = [next.block ?? 0, next.offset ?? 0];
    const nextEnd = [next.endBlock ?? next.block ?? 0, next.endOffset ?? next.offset ?? 0];
    return compareTuples(prevStart, nextEnd) <= 0 && compareTuples(nextStart, prevEnd) <= 0;
  }
  if (prev.kind === 'paged' && next.kind === 'paged') {
    const prevStart = [prev.page, prev.block ?? 0, prev.offset ?? 0];
    const prevEnd = [
      prev.endPage ?? prev.page,
      prev.endBlock ?? prev.block ?? 0,
      prev.endOffset ?? prev.offset ?? 0,
    ];
    const nextStart = [next.page, next.block ?? 0, next.offset ?? 0];
    const nextEnd = [
      next.endPage ?? next.page,
      next.endBlock ?? next.block ?? 0,
      next.endOffset ?? next.offset ?? 0,
    ];
    return compareTuples(prevStart, nextEnd) <= 0 && compareTuples(nextStart, prevEnd) <= 0;
  }
  return false;
}

function readVisualViewport(): VisualViewportMetrics | null {
  if (typeof window === 'undefined' || !window.visualViewport) return null;
  const vv = window.visualViewport;
  if (!Number.isFinite(vv.height) || vv.height <= 0) return null;
  return {
    height: vv.height,
    offsetTop: Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0,
    layoutHeight: window.innerHeight || vv.height,
  };
}

function useVisualViewport(): VisualViewportMetrics | null {
  const [viewport, setViewport] = useState<VisualViewportMetrics | null>(readVisualViewport);

  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;
    const sync = () => {
      const next = readVisualViewport();
      setViewport((prev) => {
        if (
          prev &&
          next &&
          prev.height === next.height &&
          prev.offsetTop === next.offsetTop &&
          prev.layoutHeight === next.layoutHeight
        ) {
          return prev;
        }
        return next;
      });
    };
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  return viewport;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. HTTP LAN origin or denied permission).
    }
  }

  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const docSelection = document.getSelection();
  const savedRanges: Range[] = [];
  if (docSelection) {
    for (let i = 0; i < docSelection.rangeCount; i += 1) {
      savedRanges.push(docSelection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.append(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (docSelection && savedRanges.length > 0) {
      try {
        docSelection.removeAllRanges();
        for (const range of savedRanges) {
          docSelection.addRange(range);
        }
      } catch {
        // Ignore restoration errors if nodes were detached.
      }
    }
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

export function ReaderSelectionActions({
  containerRef, bookmarks, paused, chapter, percentage, ...editor
}: SelectionActionsProps) {
  const [passage, setPassage] = useState<Passage | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelInteractingRef = useRef(false);
  const panelInteractTimerRef = useRef<number | null>(null);
  const editingRef = useRef(false);
  const metaRef = useRef({ chapter, percentage, saving: editor.saving });
  useEffect(() => {
    metaRef.current = { chapter, percentage, saving: editor.saving };
  }, [chapter, percentage, editor.saving]);

  const clearPanelInteraction = useCallback(() => {
    panelInteractingRef.current = false;
    if (panelInteractTimerRef.current !== null) {
      window.clearTimeout(panelInteractTimerRef.current);
      panelInteractTimerRef.current = null;
    }
  }, []);

  const holdPanelInteraction = useCallback(() => {
    panelInteractingRef.current = true;
    if (panelInteractTimerRef.current !== null) {
      window.clearTimeout(panelInteractTimerRef.current);
      panelInteractTimerRef.current = null;
    }
  }, []);

  const releasePanelInteractionSoon = useCallback(() => {
    if (panelInteractTimerRef.current !== null) {
      window.clearTimeout(panelInteractTimerRef.current);
    }
    panelInteractTimerRef.current = window.setTimeout(() => {
      panelInteractingRef.current = false;
      panelInteractTimerRef.current = null;
    }, PANEL_INTERACT_GRACE_MS);
  }, []);

  const handleEditingChange = useCallback((nextEditing: boolean) => {
    editingRef.current = nextEditing;
  }, []);

  const dismiss = useCallback(() => {
    editingRef.current = false;
    clearPanelInteraction();
    document.getSelection()?.removeAllRanges();
    setPassage(null);
  }, [clearPanelInteraction]);

  useEffect(() => {
    if (paused) {
      editingRef.current = false;
      clearPanelInteraction();
    }
  }, [paused, clearPanelInteraction]);

  useEffect(() => {
    return () => {
      clearPanelInteraction();
    };
  }, [clearPanelInteraction]);

  useEffect(() => {
    const host = containerRef.current?.querySelector<HTMLElement>('[data-zr-reader]');
    if (host) return observeAnnotations(host, bookmarks);
  }, [containerRef, bookmarks]);

  useEffect(() => {
    const host = containerRef.current?.querySelector<HTMLElement>('[data-zr-reader]');
    if (!host || paused) return;
    let dragging = false;
    let lastPointerType: string | null = null;
    let selectionDebounceTimer: number | null = null;

    function clearSelectionDebounce() {
      if (selectionDebounceTimer !== null) {
        window.clearTimeout(selectionDebounceTimer);
        selectionDebounceTimer = null;
      }
    }

    function isTouchInteraction(): boolean {
      if (lastPointerType === 'touch' || lastPointerType === 'pen') return true;
      if (lastPointerType !== null) return false;
      return (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(pointer: coarse)').matches
      );
    }

    function isEventInsidePanel(event: Event): boolean {
      const el = panel.current;
      if (!el) return false;
      if (typeof event.composedPath === 'function' && event.composedPath().includes(el)) {
        return true;
      }
      return event.target instanceof Node && el.contains(event.target);
    }

    function begin(event: PointerEvent) {
      clearPanelInteraction();
      lastPointerType = event.pointerType || 'mouse';
      dragging =
        event.pointerType === 'touch' ||
        event.pointerType === 'pen' ||
        (event.pointerType === 'mouse' && event.button === 0);
      if (dragging) clearSelectionDebounce();
    }

    function handleTouchStart() {
      clearPanelInteraction();
      lastPointerType = 'touch';
      dragging = true;
      clearSelectionDebounce();
    }

    function finish(event: PointerEvent) {
      if (isEventInsidePanel(event)) {
        if (panelInteractingRef.current) releasePanelInteractionSoon();
        return;
      }
      const isTouch = event.pointerType === 'touch' || event.pointerType === 'pen';
      if (event.type === 'pointercancel' && isTouch) {
        // Mobile browsers fire pointercancel when the OS takes over native selection handles.
        dragging = false;
        scheduleSelectionUpdate();
        return;
      }
      if (!dragging && !event.composedPath().includes(host!)) return;
      dragging = false;
      clearSelectionDebounce();
      update();
    }

    function handleTouchEnd(event: TouchEvent) {
      if (isEventInsidePanel(event)) {
        if (panelInteractingRef.current) releasePanelInteractionSoon();
        return;
      }
      if (event.type === 'touchcancel') {
        dragging = false;
        scheduleSelectionUpdate();
        return;
      }
      if (!dragging && !(event.target instanceof Node && host!.contains(event.target))) return;
      dragging = false;
      clearSelectionDebounce();
      update();
    }

    function update() {
      const meta = metaRef.current;
      if (
        dragging ||
        meta.saving ||
        panelInteractingRef.current ||
        editingRef.current ||
        panel.current?.contains(document.activeElement)
      ) {
        return;
      }
      const selection = readPassage(host!);
      if (!selection) {
        setPassage(null);
        return;
      }
      const vv = window.visualViewport;
      const viewportMid = vv ? vv.offsetTop + vv.height / 2 : window.innerHeight / 2;
      setPassage({
        cfi: selection.cfi,
        quote: selection.quote,
        chapter: meta.chapter || (selection.page !== undefined ? t('第 {0} 页', selection.page + 1) : ''),
        percentage: selection.percentage ?? meta.percentage,
        above: (selection.bottom ?? 0) > viewportMid,
      });
    }

    function scheduleSelectionUpdate() {
      if (
        dragging ||
        metaRef.current.saving ||
        panelInteractingRef.current ||
        editingRef.current ||
        panel.current?.contains(document.activeElement)
      ) {
        return;
      }
      if (isTouchInteraction()) {
        clearSelectionDebounce();
        selectionDebounceTimer = window.setTimeout(() => {
          selectionDebounceTimer = null;
          update();
        }, TOUCH_SELECTION_DEBOUNCE_MS);
        return;
      }
      update();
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

    document.addEventListener('selectionchange', scheduleSelectionUpdate);
    document.addEventListener('keydown', keydown, true);
    host.addEventListener('pointerdown', begin);
    host.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
    document.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    // The book can be selected before this lazy panel has loaded.
    const frame = !panel.current && document.getSelection()?.rangeCount
      ? requestAnimationFrame(update) : null;
    return () => {
      clearSelectionDebounce();
      if (frame !== null) cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', scheduleSelectionUpdate);
      document.removeEventListener('keydown', keydown, true);
      host.removeEventListener('pointerdown', begin);
      host.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      document.removeEventListener('touchend', handleTouchEnd);
      document.removeEventListener('touchcancel', handleTouchEnd);
    };
  }, [containerRef, paused, dismiss, clearPanelInteraction, releasePanelInteractionSoon]);

  if (paused && passage) setPassage(null);
  if (!passage || paused) return null;
  return (
    <div ref={panel}>
      <SelectionEditor
        passage={passage}
        dismiss={dismiss}
        onPanelInteractStart={holdPanelInteraction}
        onPanelInteractEnd={releasePanelInteractionSoon}
        onEditingChange={handleEditingChange}
        {...editor}
      />
    </div>
  );
}

function SelectionEditor({
  passage,
  uiScheme,
  saving,
  onSave,
  dismiss,
  onPanelInteractStart,
  onPanelInteractEnd,
  onEditingChange,
}: {
  passage: Passage;
  dismiss: () => void;
  onPanelInteractStart: () => void;
  onPanelInteractEnd: () => void;
  onEditingChange: (editing: boolean) => void;
} & Pick<SelectionActionsProps, 'uiScheme' | 'saving' | 'onSave'>) {
  const [mark, setMark] = useState<BookmarkMark>('yellow');
  const [note, setNote] = useState('');
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [prevCfi, setPrevCfi] = useState(passage.cfi);
  const copyTimerRef = useRef<number | null>(null);
  const viewport = useVisualViewport();

  if (passage.cfi !== prevCfi) {
    setPrevCfi(passage.cfi);
    if (!editing && !isSelectionAdjustment(prevCfi, passage.cfi)) {
      setMark('yellow');
      setNote('');
      setCopied(false);
    }
  }

  useEffect(() => {
    onEditingChange(editing);
  }, [editing, onEditingChange]);

  useEffect(() => {
    return () => {
      onEditingChange(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [onEditingChange]);

  const { above, ...selection } = passage;
  const tooLong = selection.quote.length > 32768 && Array.from(selection.quote).length > 32768;

  async function copyQuote() {
    onPanelInteractStart();
    try {
      const ok = await copyTextWithFallback(selection.quote);
      if (!ok) {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
        setCopied(false);
        toast.error(t('复制失败，请重试'));
        return;
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1200);
    } finally {
      onPanelInteractEnd();
    }
  }

  async function save() {
    if (saving || tooLong) return;
    if (await onSave({ ...selection, mark, note: note.trim() })) dismiss();
  }

  const positionStyle: CSSProperties = (() => {
    if (!viewport) {
      return above || editing
        ? { top: 'calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.5rem)' }
        : { bottom: 'calc(var(--reader-frame-bottom-space, var(--status-bar-reserved)) + 0.75rem)' };
    }
    const topOffset = Math.max(0, Math.round(viewport.offsetTop));
    const vvHeight = Math.max(120, Math.round(viewport.height));
    const keyboardInset = Math.max(
      0,
      Math.round(viewport.layoutHeight - (viewport.offsetTop + viewport.height)),
    );
    const keyboardOpen = viewport.layoutHeight - viewport.height > KEYBOARD_HEIGHT_THRESHOLD;

    if (above || editing) {
      if (keyboardOpen) {
        return {
          top: `calc(${topOffset}px + env(safe-area-inset-top, 0px) + 0.5rem)`,
          maxHeight: `${Math.max(120, vvHeight - 16)}px`,
        };
      }
      return {
        top:
          topOffset > 0
            ? `calc(${topOffset}px + env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.5rem)`
            : 'calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.5rem)',
        maxHeight: `${Math.max(160, Math.floor(vvHeight * 0.75))}px`,
      };
    }

    return {
      bottom:
        keyboardInset > 0
          ? `calc(${keyboardInset}px + 0.75rem)`
          : 'calc(var(--reader-frame-bottom-space, var(--status-bar-reserved)) + 0.75rem)',
      maxHeight: `${Math.max(120, Math.floor(vvHeight * 0.75))}px`,
    };
  })();

  function handlePanelPointerDown(event: ReactPointerEvent<HTMLElement>) {
    onPanelInteractStart();
    if ((event.target as Element).closest('button')) {
      event.preventDefault();
    }
  }

  function handlePanelMouseDown(event: ReactMouseEvent<HTMLElement>) {
    onPanelInteractStart();
    // Preserve the native selection while choosing a style, including on Safari.
    if ((event.target as Element).closest('button')) {
      event.preventDefault();
    }
  }

  return (
    <section
      aria-label={t('标注选中文字')}
      data-reader-interactive="true"
      className="reader-state-card fixed inset-x-3 z-50 mx-auto max-h-[75dvh] w-fit max-w-[calc(100%-1.5rem)] overflow-auto rounded-[var(--radius-card)] p-2 text-sm shadow-[var(--shadow-2)]"
      style={{
        ...getReaderPanelThemeVars(uiScheme),
        ...positionStyle,
      }}
      onPointerDown={handlePanelPointerDown}
      onPointerUp={onPanelInteractEnd}
      onPointerCancel={onPanelInteractEnd}
      onMouseDown={handlePanelMouseDown}
      onMouseUp={onPanelInteractEnd}
      onClick={onPanelInteractEnd}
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
