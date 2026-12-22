import { fireEvent, render, screen } from '@/test/render';
import { describe, expect, it, vi } from 'vitest';
import { FileUploadAction } from '@/components/FileUploadAction';

describe('FileUploadAction', () => {
  it('opens the file picker with support for multiple books', () => {
    const onChange = vi.fn();
    const { container } = render(
      <FileUploadAction
        accept=".epub,.pdf"
        label="上传书籍"
        density="compact"
        emphasis="secondary"
        multiple
        onChange={onChange}
      />
    );

    const button = screen.getByRole('button', { name: '上传书籍' });
    expect(button).toHaveAttribute('aria-busy', 'false');

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', '.epub,.pdf');
    expect(input.multiple).toBe(true);

    const clickSpy = vi.spyOn(input, 'click');
    fireEvent.click(button);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('switches to busy status label while uploading', () => {
    render(
      <FileUploadAction
        accept=".epub"
        label="添加第一本书"
        statusLabel="上传 1/3"
        disabled
        onChange={vi.fn()}
      />
    );

    const button = screen.getByRole('button', { name: '添加第一本书' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('上传 1/3');
    expect(screen.getByRole('status')).toHaveTextContent('上传 1/3');
  });

  it('keeps the long accessible name while showing a short visible label', () => {
    render(
      <FileUploadAction
        accept=".epub"
        label="上传书籍"
        text="上传"
        collapseOnMobile
        onChange={vi.fn()}
      />
    );

    const button = screen.getByRole('button', { name: '上传书籍' });
    expect(button).toHaveTextContent('上传');
    expect(button).toHaveAttribute('data-collapse', 'true');
  });
});
