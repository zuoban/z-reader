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
    ? selectedCount === MAX_BATCH_BOOKS ? '清空选择' : `选满 ${MAX_BATCH_BOOKS} 本`
    : allVisibleSelected ? '取消全选' : hasMoreBooks ? '选择已加载' : '全选';
  return (
    <div className="shelf-batch-dock">
      <div
        role="region"
        aria-label="书籍批量操作"
        className="shelf-batch-bar paper-reveal-soft"
      >
        <div className="flex min-w-0 items-center gap-1">
          <div className="mr-auto flex min-w-0 items-baseline gap-1 whitespace-nowrap pl-1 text-xs tabular-nums">
            <span className="shrink-0 text-muted-foreground">已选中</span>
            <span className="shrink-0 font-semibold text-foreground" aria-live="polite">
              {selectedCount} 本
            </span>
            {typeof totalVisibleCount === 'number' && totalVisibleCount > 0 && (
              <span className="truncate text-muted-foreground">
                {exceedsLimit ? `/ 上限 ${MAX_BATCH_BOOKS} 本` : `/ 共 ${totalVisibleCount} 本`}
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
            label="退出选择"
            title="退出选择（Esc）"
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
            aria-label="批量分类"
            aria-busy={isUpdatingManyCategories || undefined}
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchCategory}
          >
            <BusyIcon busy={isUpdatingManyCategories}>
              <Tag className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span className="hidden md:inline">
              {isUpdatingManyCategories ? '更新中…' : '批量分类'}
            </span>
            <span className="md:hidden">{isUpdatingManyCategories ? '更新中' : '分类'}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            aria-label="重刷元数据"
            aria-busy={isReparsingMany || undefined}
            disabled={selectedCount === 0 || isBatchBusy || isReparsingMany}
            onClick={onBatchReparse}
          >
            <BusyIcon busy={isReparsingMany}>
              <RefreshCw className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span>{isReparsingMany ? '解析中…' : '重刷元数据'}</span>
          </Button>

          <Button
            variant="danger-soft"
            size="sm"
            aria-label="批量删除"
            aria-busy={isDeletingMany || undefined}
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchDelete}
          >
            <BusyIcon busy={isDeletingMany}>
              <Trash2 className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            </BusyIcon>
            <span className="hidden md:inline">{isDeletingMany ? '删除中…' : '批量删除'}</span>
            <span className="md:hidden">{isDeletingMany ? '删除中' : '删除'}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
