import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Badge, Button, Card, Chip, Field, IconButton, Input, Segmented, SegmentedItem } from './index';

describe('ui primitives', () => {
  it('Button defaults to type=button and disables while loading', () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>保存</Button>);
    const button = screen.getByRole('button', { name: '保存' });
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveAttribute('data-variant', 'secondary');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<Button loading variant="primary" onClick={onClick}>保存</Button>);
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toHaveAttribute('data-variant', 'primary');
  });

  it('IconButton exposes label as accessible name and tooltip', () => {
    render(<IconButton label="关闭" icon={<span aria-hidden="true">x</span>} />);
    const button = screen.getByRole('button', { name: '关闭' });
    expect(button).toHaveAttribute('title', '关闭');
  });

  it('Field wires label, hint and error to the control', () => {
    render(
      <Field label="分类名称" hint="最多 20 字" error="名称已存在">
        <Input />
      </Field>
    );
    const input = screen.getByLabelText('分类名称');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const described = input.getAttribute('aria-describedby') ?? '';
    expect(described.split(' ')).toHaveLength(2);
    expect(screen.getByRole('alert')).toHaveTextContent('名称已存在');
  });

  it('Chip and SegmentedItem reflect selection through aria-pressed', () => {
    render(
      <>
        <Chip selected>全部</Chip>
        <Segmented>
          <SegmentedItem selected>网格</SegmentedItem>
          <SegmentedItem>列表</SegmentedItem>
        </Segmented>
      </>
    );
    expect(screen.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '列表' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('Card and Badge expose tone data attributes', () => {
    render(
      <>
        <Card tone="subtle" interactive data-testid="card">内容</Card>
        <Badge tone="success">完成</Badge>
      </>
    );
    expect(screen.getByTestId('card')).toHaveAttribute('data-tone', 'subtle');
    expect(screen.getByTestId('card')).toHaveAttribute('data-interactive', 'true');
    expect(screen.getByText('完成')).toHaveAttribute('data-tone', 'success');
  });
});
