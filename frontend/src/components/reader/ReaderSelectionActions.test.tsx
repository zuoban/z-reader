import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@/test/render';
import { ReaderSelectionActions } from '@/components/reader/ReaderSelectionActions';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import { readPassage } from '@/hooks/reader/annotations';
import { parseReaderLocator } from '@/lib/reader-locator';

function pdf() {
  const container = document.createElement('div');
  document.body.append(container);
  container.innerHTML = `<div data-zr-reader="paged" data-zr-pages="3">
    <div class="zr-pdf-scroll">
      <div class="zr-pdf-page" data-page-index="1">
        <div class="zr-pdf-text-layer"><span data-zr-block="9">a选中</span></div>
      </div>
      <div class="zr-pdf-page" data-page-index="2">
        <div class="zr-pdf-reflow-text"><p data-zr-block="-1"><span data-zr-block="0">文字b</span></p></div>
      </div>
    </div>
  </div>`;
  return container;
}

function selectText(container: HTMLElement) {
  const [first, last] = container.querySelectorAll('span');
  const range = document.createRange();
  range.setStart(first.firstChild!, 1);
  range.setEnd(last.firstChild!, 2);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  fireEvent.pointerUp(last);
}

describe('ReaderSelectionActions', () => {
  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    document.querySelectorAll('[data-zr-reader="paged"]').forEach((el) => el.parentElement?.remove());
  });

  it('can annotate a selection made before the editor loaded', async () => {
    const container = pdf();
    selectText(container);
    // Let the browser deliver selectionchange before the panel subscribes.
    await new Promise(requestAnimationFrame);
    const onSave = vi.fn().mockResolvedValue(true);
    render(<ReaderSelectionActions
      containerRef={{ current: container }} bookmarks={[]} chapter="序章" percentage={0}
      uiScheme={PRESET_STYLES.light} paused={false} saving={false} onSave={onSave}
    />);
    fireEvent.click(await screen.findByRole('button', { name: '保存标注' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ quote: '选中文字' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '标注选中文字' })).toBeNull());
  });

  it('saves cross-page PDF offsets, keeps a failed draft, and supports keyboard retry', async () => {
    const container = pdf();
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    render(<ReaderSelectionActions
      containerRef={{ current: container }} bookmarks={[]} chapter="序章" percentage={100}
      uiScheme={PRESET_STYLES.dark} paused={false} saving={false} onSave={onSave}
    />);
    selectText(container);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(screen.getByRole('button', { name: '黄色高亮' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: '下划线' }));
    fireEvent.click(screen.getByRole('button', { name: '写笔记' }));
    const note = screen.getByRole('textbox', { name: '标注笔记' });
    fireEvent.change(note, { target: { value: '  我的想法  ' } });
    document.getSelection()?.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
    fireEvent.click(screen.getByRole('button', { name: '保存标注' }));
    expect(onSave).toHaveBeenCalledWith({
      chapter: '序章', percentage: 50, mark: 'underline', quote: '选中文字',
      cfi: 'zr:v1:page=1&blk=9&off=1&epage=2&eblk=0&eoff=2', note: '我的想法',
    });
    expect(parseReaderLocator(onSave.mock.calls[0][0].cfi)).toMatchObject({
      page: 1, block: 9, offset: 1, endPage: 2, endBlock: 0, endOffset: 2,
    });
    expect(note).toHaveValue('  我的想法  ');
    fireEvent.keyDown(note, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(note).not.toBeInTheDocument());
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('ignores a range crossing reader controls and Escape dismisses without navigating', () => {
    const container = pdf();
    const onSave = vi.fn();
    render(<ReaderSelectionActions
      containerRef={{ current: container }} bookmarks={[]} chapter="序章" percentage={0}
      uiScheme={PRESET_STYLES.light} paused={false} saving={false} onSave={onSave}
    />);
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(readPassage(container.firstElementChild as HTMLElement, range)).toBeNull();
    selectText(container);
    expect(screen.getByRole('button', { name: '写笔记' })).toBeVisible();
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('button', { name: '写笔记' })).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});
