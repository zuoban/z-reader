import { t } from '@/locales';
import type { ReactNode } from 'react';
import { Loader2, RefreshCw, Tag, Trash2, X } from 'lucide-react';
import { MAX_BATCH_BOOKS } from './constants';
import { Button, IconButton } from '@/components/ui';

export interface ShelfBatchBarProps {
  selectedCount: number;
  totalVisibleCount?: number;
  allVisibleSelected: boolean;
  hasMoreBooks: boolean;
  isBatchBusy: boolean;
  isDeletingMany: boolean;
  isUpdatingManyCategories: boolean;
  isReparsingMany: boolean;
  onToggleSelectionMode: () => void;
  onToggleVisibleSelection: () => void;
  onOpenBatchCategory: () => void;
  onBatchReparse: () => void;
  onOpenBatchDelete: () => void;
}

function BusyIcon({ busy, children }: { busy: boolean; children: ReactNode }) {
  return busy ? (
    <Loader2
      className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
      strokeWidth={1.75}
      aria-hidden="true"
    />
  ) : (
    children
  );
}

/** Floating bottom action bar shown while selecting books. */
export function ShelfBatchBar({
  selectedCount,
  totalVisibleCount,
  allVisibleSelected,
  hasMoreBooks,
  isBatchBusy,
  isDeletingMany,
  isUpdatingManyCategories,
  isReparsingMany,
  onToggleSelectionMode,
  onToggleVisibleSelection,
  onOpenBatchCategory,
  onBatchReparse,
  onOpenBatchDelete,
}: ShelfBatchBarProps) {
  const exceedsLimit = (totalVisibleCount ?? 0) > MAX_BATCH_BOOKS;
  const selectionAction = exceedsLimit
    ? selectedCount === MAX_BATCH_BOOKS ? t('清空选择') : t('选满 {0} 本', MAX_BATCH_BOOKS)
    : allVisibleSelected ? t('取消全选') : hasMoreBooks ? t('选择已加载') : t('全选');
  return (
    <div className="shelf-batch-dock">
      <div
        role="region"
        aria-label={t('书籍批量操作')}
        className="shelf-batch-bar paper-reveal-soft"
      >
        <div className="flex min-w-0 items-center gap-1">
          <div className="mr-auto flex min-w-0 items-baseline gap-1 whitespace-nowrap pl-1 text-xs tabular-nums">
            <span className="shrink-0 text-muted-foreground">{t('已选中')}</span>
            <span className="shrink-0 font-semibold text-foreground" aria-live="polite">
              {selectedCount} {t('本')}
            </span>
            {typeof totalVisibleCount === 'number' && totalVisibleCount > 0 && (
              <span className="truncate text-muted-foreground">
                {exceedsLimit ? t('/ 上限 {0} 本', MAX_BATCH_BOOKS) : t('/ 共 {0} 本', totalVisibleCount)}
              </span>
            )}
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={isBatchBusy}
            className="shrink-0"
            onClick={onToggleVisibleSelection}
          >
            {selectionAction}
          </Button>
          <IconButton
            label={t('退出选择')}
            title={t('退出选择（Esc）')}
            size="sm"
            disabled={isBatchBusy}
            icon={<X className="size-4" strokeWidth={1.75} aria-hidden="true" />}
            onClick={onToggleSelectionMode}
          />
        </div>

        <div className="shelf-batch-actions">
          <Button
            variant="soft"
            size="sm"
            aria-label={t('批量分类')}
            aria-busy={isUpdatingManyCategories || undefined}
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchCategory}
          >
            <BusyIcon busy={isUpdatingManyCategories}>
              <Tag className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span className="hidden md:inline">
              {isUpdatingManyCategories ? t('更新中…') : t('批量分类')}
            </span>
            <span className="md:hidden">{isUpdatingManyCategories ? t('更新中') : t('分类')}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            aria-label={t('重刷元数据')}
            aria-busy={isReparsingMany || undefined}
            disabled={selectedCount === 0 || isBatchBusy || isReparsingMany}
            onClick={onBatchReparse}
          >
            <BusyIcon busy={isReparsingMany}>
              <RefreshCw className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span>{isReparsingMany ? t('解析中…') : t('重刷元数据')}</span>
          </Button>

          <Button
            variant="danger-soft"
            size="sm"
            aria-label={t('批量删除')}
            aria-busy={isDeletingMany || undefined}
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchDelete}
          >
            <BusyIcon busy={isDeletingMany}>
              <Trash2 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span className="hidden md:inline">{isDeletingMany ? t('删除中…') : t('批量删除')}</span>
            <span className="md:hidden">{isDeletingMany ? t('删除中') : t('删除')}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
