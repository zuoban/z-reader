import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { ReaderSelectionActions } from '@/components/reader/ReaderSelectionActions';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import { toast } from '@/lib/toast';

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

function createPagedReaderContainer() {
  const container = document.createElement('div');
  document.body.append(container);
  container.innerHTML = `<div data-zr-reader="paged" data-zr-pages="3">
    <div class="zr-pdf-scroll">
      <div class="zr-pdf-page" data-page-index="1">
        <div class="zr-pdf-text-layer">
          <span data-zr-block="0">这是一段用于测试选区调整的示例文字</span>
          <span data-zr-block="1">完全独立的另一句段落内容</span>
        </div>
      </div>
    </div>
  </div>`;
  return container;
}

function setSpanRange(span: Element, startOffset: number, endOffset: number) {
  const range = document.createRange();
  range.setStart(span.firstChild!, startOffset);
  range.setEnd(span.firstChild!, endOffset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

describe('ReaderSelectionActions mobile interaction regressions', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
  const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.success).mockReset();
    document.getSelection()?.removeAllRanges();
    document
      .querySelectorAll('[data-zr-reader="paged"]')
      .forEach((el) => el.parentElement?.remove());
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand);
    else Reflect.deleteProperty(document, 'execCommand');
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      Reflect.deleteProperty(window, 'visualViewport');
    }
    if (originalInnerHeight) Object.defineProperty(window, 'innerHeight', originalInnerHeight);
  });

  it('debounces touch selectionchange and preserves editor state when adjusting selection handles', () => {
    vi.useFakeTimers();
    const container = createPagedReaderContainer();
    const host = container.querySelector<HTMLElement>('[data-zr-reader]')!;
    const [firstSpan, secondSpan] = container.querySelectorAll('span');
    const onSave = vi.fn().mockResolvedValue(true);

    render(
      <ReaderSelectionActions
        containerRef={{ current: container }}
        bookmarks={[]}
        chapter="第一章"
        percentage={20}
        uiScheme={PRESET_STYLES.light}
        paused={false}
        saving={false}
        onSave={onSave}
      />,
    );

    // 1. Touch drag suppresses premature selectionchange until pointerup.
    fireEvent.pointerDown(host, { pointerType: 'touch', button: 0 });
    setSpanRange(firstSpan, 0, 2);
    fireEvent(document, new Event('selectionchange'));
    expect(screen.queryByRole('region', { name: '标注选中文字' })).toBeNull();

    setSpanRange(firstSpan, 0, 4);
    fireEvent.pointerUp(firstSpan, { pointerType: 'touch' });
    expect(screen.getByRole('region', { name: '标注选中文字' })).toBeVisible();

    // Pick green mark, then adjust selection handles via OS pointercancel + rapid selectionchange.
    fireEvent.click(screen.getByRole('button', { name: '绿色高亮' }));
    expect(screen.getByRole('button', { name: '绿色高亮' })).toHaveAttribute('aria-pressed', 'true');

    // Advance past panel interaction grace window.
    act(() => {
      vi.advanceTimersByTime(400);
    });

    fireEvent.pointerDown(host, { pointerType: 'touch', button: 0 });
    fireEvent.pointerCancel(document, { pointerType: 'touch' });

    // Rapid handle drags fire selectionchange every 60ms; debounced until drag pauses.
    setSpanRange(firstSpan, 0, 6);
    fireEvent(document, new Event('selectionchange'));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    setSpanRange(firstSpan, 0, 9);
    fireEvent(document, new Event('selectionchange'));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    setSpanRange(firstSpan, 0, 12);
    fireEvent(document, new Event('selectionchange'));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    // Still within the 180ms touch debounce window after the last selectionchange:
    // editor has not flushed the final quote yet and keeps the green mark.
    expect(screen.getByRole('button', { name: '绿色高亮' })).toHaveAttribute('aria-pressed', 'true');

    act(() => {
      vi.advanceTimersByTime(100);
    });

    // Adjusting the same selection keeps the chosen mark (editor was NOT unmounted/reset)
    // and applies the debounced final selection text.
    expect(screen.getByRole('button', { name: '绿色高亮' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '写笔记' }));
    expect(screen.getByText('这是一段用于测试选区调整')).toBeInTheDocument();

    // Type note text; even a selection change must NOT discard editing draft.
    const textarea = screen.getByRole('textbox', { name: '标注笔记' });
    fireEvent.change(textarea, { target: { value: '移动端批注草稿' } });
    textarea.blur();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    setSpanRange(firstSpan, 0, 14);
    fireEvent(document, new Event('selectionchange'));
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(screen.getByRole('textbox', { name: '标注笔记' })).toHaveValue('移动端批注草稿');
    expect(screen.getByRole('button', { name: '绿色高亮' })).toHaveAttribute('aria-pressed', 'true');

    // Close and reopen via a fresh non-editing selection, then jump to a disjoint selection -> resets mark.
    fireEvent.click(screen.getByRole('button', { name: '取消标注' }));
    setSpanRange(firstSpan, 0, 4);
    fireEvent.pointerUp(firstSpan, { pointerType: 'mouse' });
    fireEvent.click(screen.getByRole('button', { name: '粉色高亮' }));
    expect(screen.getByRole('button', { name: '粉色高亮' })).toHaveAttribute('aria-pressed', 'true');
    act(() => {
      vi.advanceTimersByTime(400);
    });

    setSpanRange(secondSpan, 0, 5);
    fireEvent.pointerUp(secondSpan, { pointerType: 'mouse' });
    expect(screen.getByRole('button', { name: '黄色高亮' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('prevents iOS touch pointerdown on panel buttons from dismissing the toolbar when selection collapses', async () => {
    const container = createPagedReaderContainer();
    const [firstSpan] = container.querySelectorAll('span');
    const onSave = vi.fn().mockResolvedValue(true);

    render(
      <ReaderSelectionActions
        containerRef={{ current: container }}
        bookmarks={[]}
        chapter="第一章"
        percentage={20}
        uiScheme={PRESET_STYLES.light}
        paused={false}
        saving={false}
        onSave={onSave}
      />,
    );

    setSpanRange(firstSpan, 0, 6);
    fireEvent.pointerUp(firstSpan, { pointerType: 'touch' });

    const greenBtn = screen.getByRole('button', { name: '绿色高亮' });
    const pointerDownEvent = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(pointerDownEvent, 'pointerType', { value: 'touch' });
    fireEvent(greenBtn, pointerDownEvent);
    expect(pointerDownEvent.defaultPrevented).toBe(true);

    // Simulate iOS Safari collapsing selection before click fires while focus is NOT inside panel.
    document.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));

    expect(screen.getByRole('region', { name: '标注选中文字' })).toBeVisible();

    fireEvent.pointerUp(greenBtn, { pointerType: 'touch' });
    fireEvent.click(greenBtn);
    expect(greenBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          mark: 'green',
          quote: '这是一段用于',
        }),
      );
    });
  });

  it('adapts panel position and maxHeight to window.visualViewport when the soft keyboard opens', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockVV = {
      height: 844,
      offsetTop: 0,
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        listeners.get(type)?.delete(cb);
      }),
      dispatch(type: string) {
        listeners.get(type)?.forEach((cb) => cb(new Event(type)));
      },
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVV });

    const container = createPagedReaderContainer();
    const [firstSpan] = container.querySelectorAll('span');

    render(
      <ReaderSelectionActions
        containerRef={{ current: container }}
        bookmarks={[]}
        chapter="第一章"
        percentage={20}
        uiScheme={PRESET_STYLES.light}
        paused={false}
        saving={false}
        onSave={vi.fn().mockResolvedValue(true)}
      />,
    );

    setSpanRange(firstSpan, 0, 5);
    fireEvent.pointerUp(firstSpan, { pointerType: 'touch' });

    const region = screen.getByRole('region', { name: '标注选中文字' });
    // Bottom-docked initially; simulate soft keyboard shrinking visualViewport to 380px.
    act(() => {
      mockVV.height = 380;
      mockVV.offsetTop = 40;
      mockVV.dispatch('resize');
    });
    // keyboardInset = 844 - (40 + 380) = 424
    expect(region.style.bottom).toBe('calc(424px + 0.75rem)');
    expect(region.style.maxHeight).toBe('285px');

    // Opening the note editor switches to top-anchored inside the visual viewport above keyboard.
    fireEvent.click(screen.getByRole('button', { name: '写笔记' }));
    expect(region.style.top).toContain('40px');
    expect(region.style.top).toContain('0.5rem');
    expect(region.style.maxHeight).toBe('364px');
  });

  it('falls back to execCommand("copy") without navigator.clipboard and shows toast.error when copy fails', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const execCommand = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

    const container = createPagedReaderContainer();
    const [firstSpan] = container.querySelectorAll('span');

    render(
      <ReaderSelectionActions
        containerRef={{ current: container }}
        bookmarks={[]}
        chapter="第一章"
        percentage={20}
        uiScheme={PRESET_STYLES.light}
        paused={false}
        saving={false}
        onSave={vi.fn().mockResolvedValue(true)}
      />,
    );

    setSpanRange(firstSpan, 0, 6);
    fireEvent.pointerUp(firstSpan, { pointerType: 'mouse' });

    // 1. When both navigator.clipboard and execCommand fail, show toast.error and stay uncopied.
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(toast.error).toHaveBeenCalledWith('复制失败，请重试');
    });
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '已复制' })).not.toBeInTheDocument();

    // 2. Missing navigator.clipboard succeeds via execCommand('copy') fallback.
    vi.mocked(toast.error).mockClear();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => {
      expect(execCommand).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument();
    });
    expect(toast.error).not.toHaveBeenCalled();

    // 3. When navigator.clipboard.writeText rejects, fall back to execCommand('copy').
    const writeText = vi.fn().mockRejectedValueOnce(new Error('NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    fireEvent.click(screen.getByRole('button', { name: '已复制' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('这是一段用于');
      expect(execCommand).toHaveBeenCalledTimes(3);
    });
  });
});
