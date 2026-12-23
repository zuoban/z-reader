import { useCallback, useEffect, useRef, useState } from 'react';
import { TextInput } from '@mantine/core';
import { Button } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import '@mantine/core/styles/Input.layer.css';
import { Check, Loader2, Pencil, Search, Trash2, X } from 'lucide-react';
import { AppModal } from '@/components/AppModal';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { cn } from '@/lib/utils';

export interface CategoryMutationResult {
  successCount: number;
  failedCount: number;
}

interface CategoryManagerSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categories: string[];
  bookCounts: Record<string, number>;
  loading?: boolean;
  onRenameCategory: (
    category: string,
    nextCategory: string | null,
  ) => void | CategoryMutationResult | Promise<void | CategoryMutationResult>;
}

export function CategoryManagerSheet({
  open,
  onOpenChange,
  categories,
  bookCounts,
  loading = false,
  onRenameCategory,
}: CategoryManagerSheetProps) {
  const [editingCategory, setEditingCategory] = useState('');
  const [editValue, setEditValue] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const [deleteConfirmCategory, setDeleteConfirmCategory] = useState('');
  const [pendingAction, setPendingAction] = useState<'rename' | 'delete' | null>(null);
  const renameButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const restoreFocusFrameRef = useRef<number | null>(null);
  const isBusy = loading || pendingAction !== null;
  const normalizedCategories = categories.map((category) => category.trim()).filter(Boolean);
  const showFilter = normalizedCategories.length >= 6;
  const trimmedFilter = showFilter ? filterQuery.trim().toLowerCase() : '';
  const visibleCategories = trimmedFilter
    ? normalizedCategories.filter(
        (category) =>
          category.toLowerCase().includes(trimmedFilter) || category === editingCategory
      )
    : normalizedCategories;
  const totalCategorizedBooks = normalizedCategories.reduce(
    (sum, category) => sum + (bookCounts[category] || 0),
    0
  );
  const trimmedEditValue = editValue.trim();

  const focusRenameButton = useCallback((category: string) => {
    if (typeof window === 'undefined') return;
    if (restoreFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(restoreFocusFrameRef.current);
    }
    restoreFocusFrameRef.current = window.requestAnimationFrame(() => {
      restoreFocusFrameRef.current = null;
      renameButtonRefs.current.get(category)?.focus();
    });
  }, []);

  useEffect(() => {
    return () => {
      if (restoreFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(restoreFocusFrameRef.current);
      }
    };
  }, []);

  function reset() {
    setEditingCategory('');
    setEditValue('');
    setFilterQuery('');
    setDeleteConfirmCategory('');
  }

  useEffect(() => {
    if (open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setEditingCategory('');
      setEditValue('');
      setFilterQuery('');
      setDeleteConfirmCategory('');
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (
      !open ||
      (!editingCategory && !(showFilter && filterQuery)) ||
      deleteConfirmCategory ||
      isBusy
    ) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (editingCategory) {
        const targetCategory = editingCategory;
        setEditingCategory('');
        setEditValue('');
        focusRenameButton(targetCategory);
        return;
      }
      setFilterQuery('');
    }

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [
    deleteConfirmCategory,
    editingCategory,
    filterQuery,
    focusRenameButton,
    isBusy,
    open,
    showFilter,
  ]);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && isBusy) return;
    if (!nextOpen) reset();
    onOpenChange(nextOpen);
  }

  function startEdit(category: string) {
    if (isBusy) return;
    setEditingCategory(category);
    setEditValue(category);
  }

  function cancelEdit() {
    if (isBusy) return;
    const targetCategory = editingCategory;
    setEditingCategory('');
    setEditValue('');
    if (targetCategory) {
      focusRenameButton(targetCategory);
    }
  }

  async function saveRename() {
    if (
      isBusy ||
      !trimmedEditValue ||
      trimmedEditValue === editingCategory ||
      trimmedEditValue.length > 50
    ) {
      return;
    }
    const currentCategory = editingCategory;
    const nextCategory = trimmedEditValue;
    setPendingAction('rename');
    try {
      const result = await onRenameCategory(currentCategory, nextCategory);
      if (result && (result.failedCount > 0 || result.successCount === 0)) {
        return;
      }
      setEditingCategory('');
      setEditValue('');
      focusRenameButton(nextCategory);
    } finally {
      setPendingAction(null);
    }
  }

  async function clearCategory(category: string) {
    if (isBusy) return;
    setPendingAction('delete');
    try {
      const result = await onRenameCategory(category, null);
      if (result && (result.failedCount > 0 || result.successCount === 0)) {
        return;
      }
      setDeleteConfirmCategory('');
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <>
      <AppModal
        open={open}
        onClose={() => handleOpenChange(false)}
        title="管理分类"
        subtitle={
          normalizedCategories.length > 0
            ? trimmedFilter
              ? `匹配 ${visibleCategories.length} / ${normalizedCategories.length} 个分类`
              : `共 ${normalizedCategories.length} 个分类 · ${totalCategorizedBooks} 本已归类`
            : '重命名或移除已有图书分类'
        }
        subtitleClassName="tabular-nums"
        returnFocus={false}
        closeDisabled={isBusy}
        closeOnEscape={!isBusy && !editingCategory && !deleteConfirmCategory && !(showFilter && filterQuery)}
      >
        <div className="ui-dialog-inset custom-scrollbar min-h-0 flex-1 overflow-y-auto py-4">
            {normalizedCategories.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border px-4 py-8 text-center">
                <p className="text-sm font-medium text-foreground">暂无图书分类</p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  在图书菜单或批量操作中设置分类后，将在这里显示
                </p>
              </div>
            ) : (
              <>
                {showFilter && (
                  <TextInput
                    value={filterQuery}
                    onChange={(e) => setFilterQuery(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && filterQuery && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.stopPropagation();
                        setFilterQuery('');
                      }
                    }}
                    disabled={isBusy}
                    placeholder="筛选分类…"
                    aria-label="筛选分类"
                    leftSection={
                      <Search className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    }
                    rightSection={
                      filterQuery ? (
                        <IconButton label="清空分类筛选" onClick={() => setFilterQuery('')} disabled={isBusy} title="清空筛选" icon={<X className="h-3.5 w-3.5" aria-hidden="true" />} />
                      ) : undefined
                    }
                    className="mb-3"
                    classNames={{
                      input: 'ui-input',
                    }}
                  />
                )}
                {visibleCategories.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-secondary/25 px-5 py-7 text-center">
                    <p className="text-xs text-muted-foreground">
                      未找到匹配「{filterQuery.trim()}」的分类
                    </p>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setFilterQuery('')}>
                      清空筛选
                    </Button>
                  </div>
                ) : (
                  <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-surface-subtle/55">
                    {visibleCategories.map((category) => {
                  const count = bookCounts[category] || 0;
                  const isEditing = editingCategory === category;
                  const isRenaming = pendingAction === 'rename' && isEditing;
                  const willMerge =
                    isEditing &&
                    Boolean(trimmedEditValue) &&
                    trimmedEditValue !== category &&
                    normalizedCategories.includes(trimmedEditValue);

                  return (
                    <li
                      key={category}
                      className={cn(
                        'px-3 transition-colors',
                        isEditing ? 'bg-card py-3' : 'py-1 hover:bg-secondary/60'
                      )}
                    >
                      {isEditing ? (
                        <div className="space-y-2">
                          <div className="flex items-center gap-1.5">
                            <TextInput
                              value={editValue}
                              onChange={(e) => setEditValue(e.currentTarget.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  void saveRename();
                                }
                                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  cancelEdit();
                                }
                              }}
                              disabled={isBusy}
                              maxLength={50}
                              autoFocus
                              placeholder="输入新分类名称"
                              aria-label="新分类名称"
                              className="min-w-0 flex-1"
                              classNames={{
                                input:
                                  'ui-input',
                              }}
                            />
                            <IconButton label="保存" variant="primary" onClick={() => void saveRename()} disabled={
                                isBusy ||
                                !trimmedEditValue ||
                                trimmedEditValue === category ||
                                trimmedEditValue.length > 50
                              } aria-busy={isRenaming || undefined} title="保存 (Enter)" icon={isRenaming ? (
                                <Loader2
                                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                                  strokeWidth={1.8}
                                  aria-hidden="true"
                                />
                              ) : (
                                <Check className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
                              )} />
                            <IconButton label="取消" onClick={cancelEdit} disabled={isBusy} title="取消 (Esc)" icon={<X className="h-4 w-4" aria-hidden="true" />} />
                          </div>
                          <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground">
                            <span
                              role="status"
                              aria-live="polite"
                              className={cn('min-w-0 break-words', willMerge && 'font-medium text-primary')}
                            >
                              {isRenaming
                                ? '正在保存…'
                                : willMerge
                                  ? `保存后将与已有分类「${trimmedEditValue}」合并`
                                  : `正在重命名「${category}」· Enter 保存`}
                            </span>
                            <span
                              className={cn(
                                'shrink-0 font-mono tabular-nums transition-colors',
                                editValue.length >= 45
                                  ? 'font-medium text-primary'
                                  : 'text-muted-foreground'
                              )}
                            >
                              {editValue.length}/50
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-3">
                          <span className="min-w-0 flex-1 truncate text-sm text-foreground" title={category}>
                            {category}
                          </span>
                          <span className="shrink-0 whitespace-nowrap text-right font-mono text-xs tabular-nums text-muted-foreground">
                            {count} 本
                          </span>

                          <div className="flex shrink-0 items-center gap-0.5">
                            <IconButton label={`重命名 ${category}`} ref={(node) => {
                                if (node) {
                                  renameButtonRefs.current.set(category, node);
                                } else {
                                  renameButtonRefs.current.delete(category);
                                }
                              }} onClick={() => startEdit(category)} disabled={isBusy} title={`重命名 ${category}`} icon={<Pencil className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />} />
                            <IconButton label={`删除 ${category}`} variant="danger" onClick={() => setDeleteConfirmCategory(category)} disabled={isBusy} title={`删除 ${category}`} icon={<Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />} />
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
                  </ul>
                )}
              </>
            )}
          </div>

          {normalizedCategories.length > 0 && (
            <div className="ui-dialog-footer">
              <p className="text-xs leading-5 text-muted-foreground">
                删除分类不会删除图书
              </p>
              <Button variant="secondary" size="sm" type="button" disabled={isBusy} onClick={() => handleOpenChange(false)}>
                完成
              </Button>
            </div>
          )}
      </AppModal>

      <ConfirmDialog
        open={!!deleteConfirmCategory}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !isBusy) {
            setDeleteConfirmCategory('');
          }
        }}
        title="删除分类"
        description={`移除「${deleteConfirmCategory}」后，${bookCounts[deleteConfirmCategory] || 0} 本图书将变为未分类。图书会保留。`}
        confirmLabel={pendingAction === 'delete' || loading ? '删除中…' : '确认删除'}
        confirmDisabled={isBusy}
        loading={isBusy}
        onConfirm={() => clearCategory(deleteConfirmCategory)}
      />
    </>
  );
}
