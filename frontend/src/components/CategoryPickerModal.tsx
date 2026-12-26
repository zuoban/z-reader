import { t } from '@/locales';
import type { FormEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { TextInput } from '@mantine/core';
import { Button } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import '@mantine/core/styles/Input.layer.css';
import { Check, Loader2, Plus, Trash2, X } from 'lucide-react';
import { AppModal } from '@/components/AppModal';
import { HighlightedText } from '@/components/HighlightedText';
import { cn } from '@/lib/utils';

export interface CategoryPickerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle: string;
  initialCategory?: string | null;
  categories: string[];
  bookCounts: Record<string, number>;
  listVariant: 'chips' | 'list';
  loading?: boolean;
  zIndex?: number;
  returnFocus?: boolean;
  showClearButton: boolean;
  clearLabel: string;
  clearingLabel: string;
  willClearMessage?: (trimmedCategoryName: string, selectedCategory: string | null) => string | null;
  isSaveDisabled: (selectedCategory: string | null) => boolean;
  onSave: (category: string | null) => Promise<boolean | void> | boolean | void;
}

export function CategoryPickerModal({
  open,
  onOpenChange,
  title,
  subtitle,
  initialCategory = null,
  categories,
  bookCounts,
  listVariant,
  loading = false,
  zIndex,
  returnFocus,
  showClearButton,
  clearLabel,
  clearingLabel,
  willClearMessage,
  isSaveDisabled,
  onSave,
}: CategoryPickerModalProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [categoryName, setCategoryName] = useState(initialCategory ?? '');
  const [pendingAction, setPendingAction] = useState<'save' | 'clear' | null>(null);
  const isBusy = loading || pendingAction !== null;
  const trimmedCategoryName = categoryName.trim();
  const selectedCategory = trimmedCategoryName || null;
  const normalizedCategories = Array.from(
    new Set(categories.map((category) => category.trim()).filter(Boolean))
  );
  const normalizedQuery = trimmedCategoryName.toLowerCase();
  const isExactCategoryMatch = Boolean(
    trimmedCategoryName && normalizedCategories.includes(trimmedCategoryName)
  );
  const isFilteringExisting = Boolean(trimmedCategoryName) && !isExactCategoryMatch;
  const displayedCategories = isFilteringExisting
    ? normalizedCategories.filter((cat) => cat.toLowerCase().includes(normalizedQuery))
    : normalizedCategories;
  const isNewCategory = Boolean(
    trimmedCategoryName && !normalizedCategories.includes(trimmedCategoryName)
  );
  const clearBanner = willClearMessage?.(trimmedCategoryName, selectedCategory) ?? null;
  const isSaving = (loading && pendingAction !== 'clear') || pendingAction === 'save';
  const isClearing = pendingAction === 'clear';

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setCategoryName(initialCategory ?? '');
      setPendingAction(null);
    });
    return () => {
      cancelled = true;
    };
  }, [initialCategory, open]);

  async function runSave(nextCategory: string | null, action: 'save' | 'clear') {
    if (isBusy) return;
    setPendingAction(action);
    try {
      await onSave(nextCategory);
    } finally {
      setPendingAction(null);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || isSaveDisabled(selectedCategory)) return;
    void runSave(selectedCategory, 'save');
  }

  function handleClose() {
    if (isBusy) return;
    if (initialCategory === null) {
      setCategoryName('');
    }
    onOpenChange(false);
  }

  return (
    <AppModal
      open={open}
      onClose={handleClose}
      title={title}
      subtitle={subtitle}
      subtitleClassName={listVariant === 'chips' ? 'tabular-nums' : undefined}
      zIndex={zIndex}
      returnFocus={returnFocus}
      closeDisabled={isBusy}
    >
      <form className="flex min-h-0 flex-1 flex-col overflow-hidden" onSubmit={handleSubmit}>
        <div className="ui-dialog-inset custom-scrollbar min-h-0 flex-1 overflow-y-auto py-4">
          <div className="ui-dialog-panel p-4">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground">{t('分类名称')}</p>
              <span
                className={cn(
                  'font-mono text-xs tabular-nums transition-colors',
                  categoryName.length >= 45
                    ? 'font-medium text-primary'
                    : 'text-muted-foreground'
                )}
              >
                {categoryName.length}/50
              </span>
            </div>
            <TextInput
              ref={inputRef}
              value={categoryName}
              onChange={(event) => setCategoryName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing && event.key === 'Enter') {
                  event.preventDefault();
                }
              }}
              maxLength={50}
              placeholder={t('输入或新建分类名称')}
              aria-label={t('分类名称')}
              disabled={isBusy}
              rightSection={
                categoryName ? (
                  <IconButton label={t('清空输入')} disabled={isBusy} onClick={() => {
                      setCategoryName('');
                      inputRef.current?.focus();
                    }} title={t('清空输入')} icon={<X className="h-3.5 w-3.5" aria-hidden="true" />} />
                ) : null
              }
              rightSectionWidth={40}
              classNames={{
                input: 'ui-input',
              }}
            />
            {isNewCategory && (
              <div className="mt-2.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-primary/20 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{t('将新建分类「')}{trimmedCategoryName}」</span>
              </div>
            )}
            {clearBanner && (
              <div className="mt-2.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-destructive/20 bg-destructive/8 px-2.5 py-1 text-xs font-medium text-destructive">
                <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{clearBanner}</span>
              </div>
            )}
          </div>

          {normalizedCategories.length > 0 && (
            <div className="mt-4">
              <div className="mb-2.5 flex items-center justify-between px-0.5">
                <p className="text-xs font-medium text-muted-foreground">{t('已有分类')}</p>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  {isFilteringExisting
                    ? t('匹配 {0} / {1} 个', displayedCategories.length, normalizedCategories.length)
                    : t('{0} 个', normalizedCategories.length)}
                </span>
              </div>
              {displayedCategories.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border bg-secondary/25 px-4 py-4 text-center text-xs text-muted-foreground">
                  {t('无匹配已有分类，按回车或点击保存即可新建')}
                </p>
              ) : listVariant === 'chips' ? (
                <div className="flex flex-wrap gap-2">
                  {displayedCategories.map((cat) => {
                    const isSelected = selectedCategory === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setCategoryName(isSelected ? '' : cat)}
                        disabled={isBusy}
                        aria-pressed={isSelected}
                        data-active={isSelected}
                        className={cn(
                          'category-chip-pill',
                          isSelected && 'category-chip-pill-active'
                        )}
                        title={cat}
                      >
                        {isSelected && <Check className="size-4 shrink-0" aria-hidden="true" />}
                        <span className="truncate">
                          <HighlightedText
                            text={cat}
                            query={isFilteringExisting ? trimmedCategoryName : ''}
                            markClassName="rounded-[4px] bg-primary/14 px-0.5 text-inherit"
                          />
                        </span>
                        <span className="shrink-0 font-mono text-xs tabular-nums">
                          {bookCounts[cat] || 0}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-surface-subtle/55">
                  {displayedCategories.map((cat) => {
                    const isSelected = selectedCategory === cat;
                    return (
                      <li key={cat}>
                        <button
                          type="button"
                          onClick={() => setCategoryName(isSelected ? '' : cat)}
                          disabled={isBusy}
                          aria-pressed={isSelected}
                          title={cat}
                          className={cn(
                            'flex min-h-11 w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
                            isSelected ? 'bg-primary/[0.08] text-foreground' : 'hover:bg-secondary/65'
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'flex size-4 shrink-0 items-center justify-center rounded border transition-colors',
                              isSelected
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-border bg-card'
                            )}
                          >
                            {isSelected && <Check className="h-3 w-3" strokeWidth={2.2} />}
                          </span>
                          <span
                            className={cn(
                              'min-w-0 flex-1 truncate text-sm font-medium',
                              isSelected ? 'text-primary' : 'text-foreground'
                            )}
                          >
                            <HighlightedText
                              text={cat}
                              query={isFilteringExisting ? trimmedCategoryName : ''}
                              markClassName="rounded-[4px] bg-primary/14 px-0.5 text-inherit"
                            />
                          </span>
                          <span className="shrink-0 font-mono text-xs leading-4 tabular-nums text-muted-foreground">
                            {bookCounts[cat] || 0} {t('本')}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="ui-dialog-footer">
          <div>
            {showClearButton && (
              <Button variant="danger-soft" size="sm" type="button" onClick={() => void runSave(null, 'clear')} disabled={isBusy} aria-busy={isClearing || undefined} icon={
                  isClearing ? (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
                  )
                }>
                {isClearing ? clearingLabel : clearLabel}
              </Button>
            )}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="ghost" type="button" disabled={isBusy} onClick={handleClose}>
              {t('取消')}
            </Button>
            <Button variant="primary" type="submit" disabled={isBusy || isSaveDisabled(selectedCategory)} aria-busy={isSaving || undefined} icon={
                isSaving ? (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                ) : undefined
              }>
              {isSaving ? t('保存中…') : t('保存')}
            </Button>
          </div>
        </div>
      </form>
    </AppModal>
  );
}
