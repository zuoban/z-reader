import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { deferred } from '@/test/deferred';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { BookMetadataDialog } from '@/components/BookMetadataDialog';
import { api } from '@/lib/api';

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@/lib/api', () => ({
  api: {
    updateBook: vi.fn(),
    uploadCover: vi.fn(),
    deleteBookCover: vi.fn(),
  },
}));

function stubCoverPreview() {
  const bitmap = { width: 800, height: 1200, close: vi.fn() };
  const decode = vi.fn().mockResolvedValue(bitmap);
  vi.stubGlobal('createImageBitmap', decode);
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    { drawImage } as unknown as CanvasRenderingContext2D,
  );
  return { bitmap, decode, drawImage };
}

describe('BookMetadataDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps app-dialog-shell on the dialog content instead of the outer modal wrapper', () => {
    render(
      <BookMetadataDialog
        bookId="book-1"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        onUpdate={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />
    );

    const dialog = screen.getByRole('dialog', { name: '编辑书籍信息' });
    expect(dialog).toHaveClass('app-dialog-shell');
    expect(dialog.parentElement).not.toHaveClass('app-dialog-shell');
  });

  it('disables save when unchanged and sends only modified fields', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-1"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    const saveButton = screen.getByRole('button', { name: '保存' });
    expect(saveButton).toBeDisabled();

    const titleInput = screen.getByRole('textbox', { name: '书名' });
    fireEvent.change(titleInput, { target: { value: '  石头记  ' } });
    expect(saveButton).toBeEnabled();

    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(api.updateBook).toHaveBeenCalledWith('book-1', { title: '石头记' });
    });
    expect(toast.success).toHaveBeenCalledWith('已更新书籍信息');
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('validates series order and sends unique trimmed tags without marking title or author', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    render(<BookMetadataDialog bookId="a" currentTitle="黑暗森林" currentAuthor="刘慈欣"
      onUpdate={vi.fn()} open onOpenChange={vi.fn()} />);
    const save = screen.getByRole('button', { name: '保存' });
    const index = screen.getByLabelText('系列序号');
    expect(index).toBeDisabled();
    fireEvent.change(screen.getByLabelText('系列'), { target: { value: ' 地球往事 ' } });
    expect(index).toBeEnabled();
    fireEvent.change(index, { target: { value: '2.5' } });
    expect(index).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    fireEvent.change(index, { target: { value: '2' } });
    const tags = screen.getByLabelText('标签');
    fireEvent.change(tags, { target: { value: '科'.repeat(51) } });
    expect(tags).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    fireEvent.change(tags, { target: { value: ' 科幻，获奖作品、科幻, , ' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.updateBook).toHaveBeenCalledWith('a', {
      series: '地球往事', series_index: 2, tags: ['科幻', '获奖作品'],
    }));
  });

  it('does not send stale title or author when parsing finishes during a tag edit', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    const props = { bookId: 'a', onUpdate: vi.fn(), open: true, onOpenChange: vi.fn() };
    const { rerender } = render(<BookMetadataDialog {...props} currentTitle="book.epub" />);
    fireEvent.change(screen.getByLabelText('标签'), { target: { value: '科幻' } });
    rerender(<BookMetadataDialog {...props} currentTitle="黑暗森林" currentAuthor="刘慈欣" />);
    expect(screen.getByLabelText('书名')).toHaveValue('黑暗森林');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.updateBook).toHaveBeenCalledWith('a', { tags: ['科幻'] }));
  });

  it('removes series, order and tags together', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    render(<BookMetadataDialog bookId="a" currentTitle="黑暗森林" currentSeries="地球往事"
      currentSeriesIndex={2} currentTags={['科幻', '获奖作品']}
      onUpdate={vi.fn()} open onOpenChange={vi.fn()} />);
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    expect(screen.getByLabelText('系列序号')).toHaveValue('2');
    fireEvent.change(screen.getByLabelText('系列'), { target: { value: '' } });
    expect(screen.getByLabelText('系列序号')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('标签'), { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.updateBook).toHaveBeenCalledWith('a', {
      series: null, series_index: null, tags: [],
    }));
  });

  it('blocks empty title and allows clearing author to empty string', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-2"
        currentTitle="三体"
        currentAuthor="刘慈欣"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    const titleInput = screen.getByRole('textbox', { name: '书名' });
    const saveButton = screen.getByRole('button', { name: '保存' });

    fireEvent.change(titleInput, { target: { value: '   ' } });
    expect(screen.getByRole('alert')).toHaveTextContent('书名不能为空');
    expect(saveButton).toBeDisabled();

    fireEvent.change(titleInput, { target: { value: '三体' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(saveButton).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '清空作者' }));
    expect(screen.getByRole('textbox', { name: '作者' })).toHaveValue('');
    expect(saveButton).toBeEnabled();

    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(api.updateBook).toHaveBeenCalledWith('book-2', { author: '' });
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps the dialog open and shows an error toast when saving fails', async () => {
    vi.mocked(api.updateBook).mockRejectedValueOnce(new Error('保存失败'));
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-1"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    fireEvent.change(screen.getByRole('textbox', { name: '作者' }), {
      target: { value: '曹雪芹 / 高鹗' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('保存失败');
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('ignores Escape during IME composition and closes on normal Escape', () => {
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-1"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        onUpdate={vi.fn()}
        open
        onOpenChange={onOpenChange}
      />
    );

    const input = screen.getByRole('textbox', { name: '书名' });
    const composingEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEscape, 'isComposing', { value: true });
    fireEvent(input, composingEscape);
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('validates, previews and uploads the original cover after cancellation', async () => {
    vi.mocked(api.uploadCover).mockResolvedValue({} as never);
    const { bitmap, decode, drawImage } = stubCoverPreview();
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <BookMetadataDialog
        bookId="book-cover"
        currentTitle="红楼梦"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    const input = screen.getByLabelText('选择封面图片');
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    const disguised = new File(['<svg/>'], 'notes.png', { type: 'image/svg+xml' });
    fireEvent.change(input, { target: { files: [disguised] } });
    expect(screen.getByRole('alert')).toHaveTextContent('仅支持 JPG、PNG 或 WebP 格式的封面图片');
    const empty = new File([], 'empty.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [empty] } });
    expect(screen.getByRole('alert')).toHaveTextContent('所选封面文件为空');
    expect(decode).not.toHaveBeenCalled();
    expect(save).toBeDisabled();

    const cover = new File(['png'], 'custom.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [cover] } });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('待保存')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '红楼梦 封面预览' })).toBeVisible();
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 224, 336);
    expect(bitmap.close).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '取消更换' }));
    expect(save).toBeDisabled();
    expect(screen.queryByRole('img', { name: '红楼梦 封面预览' })).toBeNull();

    fireEvent.change(input, { target: { files: [cover] } });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.uploadCover).toHaveBeenCalledWith('book-cover', cover, 'custom.png');
    expect(api.updateBook).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('已更新书籍封面');
    expect(onUpdate).toHaveBeenCalledOnce();
  });

  it('discards late decodes and keeps the existing cover if the replacement is corrupt', async () => {
    const { decode, drawImage, bitmap } = stubCoverPreview();
    const first = deferred<typeof bitmap>();
    decode.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('Invalid image'));
    render(
      <BookMetadataDialog
        bookId="book-cover"
        currentTitle="红楼梦"
        currentCoverUrl="blob:existing-cover"
        onUpdate={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />
    );
    const input = screen.getByLabelText('选择封面图片');
    const save = screen.getByRole('button', { name: '保存' });
    const slow = new File(['slow'], 'first.webp', { type: 'image/webp' });
    const bad = new File(['invalid'], 'second.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [slow] } });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { files: [bad] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('无法预览封面');
    await act(async () => { first.resolve(bitmap); });
    expect(drawImage).not.toHaveBeenCalled();
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(screen.getByAltText('红楼梦 封面预览')).toHaveAttribute('src', 'blob:existing-cover');
    expect(save).toBeDisabled();
    expect(api.uploadCover).not.toHaveBeenCalled();
  });

  it('saves metadata and cover together and refreshes shelf when cover upload fails after metadata save', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    vi.mocked(api.uploadCover).mockRejectedValueOnce(new Error('封面格式无效'));
    stubCoverPreview();
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <BookMetadataDialog
        bookId="book-both"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        currentCoverUrl="blob:existing-cover"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    expect(screen.getByRole('button', { name: '更换封面' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: '书名' }), {
      target: { value: '脂砚斋重评石头记' },
    });
    const coverFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'cover.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(screen.getByLabelText('选择封面图片'), { target: { files: [coverFile] } });
    const save = screen.getByRole('button', { name: '保存' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('封面格式无效'));
    expect(api.updateBook).toHaveBeenCalledWith('book-both', { title: '脂砚斋重评石头记' });
    expect(api.uploadCover).toHaveBeenCalledWith('book-both', coverFile, 'cover.jpg');
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();

    vi.mocked(api.uploadCover).mockResolvedValueOnce({} as never);
    fireEvent.click(save);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已更新书籍信息与封面'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('removes an existing cover with undo support and saves via deleteBookCover', async () => {
    vi.mocked(api.deleteBookCover).mockResolvedValueOnce({} as never);
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-remove"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        currentCoverUrl="blob:existing-cover"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    const saveButton = screen.getByRole('button', { name: '保存' });
    expect(saveButton).toBeDisabled();
    expect(screen.getByAltText('红楼梦 封面预览')).toHaveAttribute('src', 'blob:existing-cover');

    // Mark cover for removal
    fireEvent.click(screen.getByRole('button', { name: '移除封面' }));
    expect(screen.queryByAltText('红楼梦 封面预览')).not.toBeInTheDocument();
    expect(screen.getByText('待移除')).toBeInTheDocument();
    expect(saveButton).toBeEnabled();

    // Undo removal restores preview and resets dirty state
    fireEvent.click(screen.getByRole('button', { name: '恢复原封面' }));
    expect(screen.getByAltText('红楼梦 封面预览')).toHaveAttribute('src', 'blob:existing-cover');
    expect(screen.queryByText('待移除')).not.toBeInTheDocument();
    expect(saveButton).toBeDisabled();

    // Mark again and save
    fireEvent.click(screen.getByRole('button', { name: '移除封面' }));
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(api.deleteBookCover).toHaveBeenCalledWith('book-remove');
    });
    expect(api.updateBook).not.toHaveBeenCalled();
    expect(api.uploadCover).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('封面已移除');
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('supports drag-and-drop cover upload with validation on the cover preview area', async () => {
    vi.mocked(api.uploadCover).mockResolvedValueOnce({} as never);
    stubCoverPreview();
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <BookMetadataDialog
        bookId="book-drop"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        currentCoverUrl="blob:existing-cover"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    const dropzone = document.querySelector('[data-cover-dropzone="true"]') as HTMLElement;
    const preview = document.querySelector('[data-cover-preview="true"]') as HTMLElement;
    const saveButton = screen.getByRole('button', { name: '保存' });
    fireEvent.dragOver(preview, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute('data-dragging', 'true');
    fireEvent.dragLeave(dropzone, { relatedTarget: document.body });
    expect(dropzone).not.toHaveAttribute('data-dragging');

    const invalidFile = new File(['bad'], 'readme.txt', { type: 'text/plain' });
    fireEvent.drop(preview, { dataTransfer: { files: [invalidFile] } });
    expect(screen.getByRole('alert')).toHaveTextContent('仅支持 JPG、PNG 或 WebP 格式的封面图片');
    expect(saveButton).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '移除封面' }));
    expect(screen.getByText('待移除')).toBeInTheDocument();
    const validFile = new File(['png'], 'dropped.png', { type: 'image/png' });
    fireEvent.drop(preview, { dataTransfer: { files: [validFile] } });
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('待移除')).not.toBeInTheDocument();
    expect(screen.getByText('待保存')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '红楼梦 封面预览' })).toBeVisible();
    fireEvent.click(saveButton);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(api.uploadCover).toHaveBeenCalledWith('book-drop', validFile, 'dropped.png');
    expect(api.deleteBookCover).not.toHaveBeenCalled();
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('tracks changed fields in the footer and submits on Ctrl/Meta+Enter', async () => {
    vi.mocked(api.updateBook).mockResolvedValue({} as never);
    const onUpdate = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <BookMetadataDialog
        bookId="book-shortcut"
        currentTitle="红楼梦"
        currentAuthor="曹雪芹"
        onUpdate={onUpdate}
        open
        onOpenChange={onOpenChange}
      />
    );

    expect(screen.getByText('未修改内容')).toBeInTheDocument();

    const titleInput = screen.getByRole('textbox', { name: '书名' });
    const authorInput = screen.getByRole('textbox', { name: '作者' });
    fireEvent.change(titleInput, { target: { value: '石头记' } });
    fireEvent.change(authorInput, { target: { value: '曹雪芹 / 高鹗' } });

    expect(screen.getByText('待保存：书名、作者')).toBeInTheDocument();

    fireEvent.keyDown(authorInput, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      expect(api.updateBook).toHaveBeenCalledWith('book-shortcut', {
        title: '石头记',
        author: '曹雪芹 / 高鹗',
      });
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('stages a pasted clipboard image as pending cover while ignoring text-only paste', async () => {
    const { decode } = stubCoverPreview();
    render(
      <BookMetadataDialog
        bookId="book-paste"
        currentTitle="测试书籍"
        currentAuthor="作者"
        onUpdate={vi.fn()}
        open
        onOpenChange={vi.fn()}
      />
    );
    const titleInput = screen.getByRole('textbox', { name: '书名' });
    fireEvent.paste(titleInput, { clipboardData: { items: [], files: [] } });
    expect(screen.queryByText('待保存：封面')).not.toBeInTheDocument();
    const pastedFile = new File(['png-bytes'], 'clipboard-cover.png', { type: 'image/png' });
    fireEvent.paste(titleInput, {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedFile }],
        files: [pastedFile],
      },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
    expect(decode).toHaveBeenCalledWith(pastedFile);
    expect(screen.getByText('待保存：封面')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '测试书籍 封面预览' })).toBeVisible();
  });
});
