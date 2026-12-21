import { Loader2, RefreshCw, Tag, Trash2, X } from 'lucide-react';
import { MAX_BATCH_BOOKS } from './constants';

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
    <div className="pointer-events-none fixed left-[max(1rem,env(safe-area-inset-left,0px))] right-[max(1rem,env(safe-area-inset-right,0px))] bottom-[calc(env(safe-area-inset-bottom,0px)+1rem)] z-50 mx-auto max-w-[46rem]">
      <div
        role="region"
        aria-label="书籍批量操作"
        className="shelf-batch-bar paper-reveal-soft pointer-events-auto flex flex-col gap-2 rounded-xl p-2 sm:flex-row sm:items-center sm:gap-3 sm:px-3"
      >
        <div className="flex min-w-0 items-center gap-1">
          <div className="mr-auto flex min-w-0 items-baseline gap-1 whitespace-nowrap pl-1 text-xs tabular-nums">
            <span className="shrink-0 text-muted-foreground">已选中</span>
            <span className="shrink-0 font-medium text-foreground" aria-live="polite">
              {selectedCount} 本
            </span>
            {typeof totalVisibleCount === 'number' && totalVisibleCount > 0 && (
              <span className="truncate text-muted-foreground">
                {exceedsLimit ? `/ 上限 ${MAX_BATCH_BOOKS} 本` : `/ 共 ${totalVisibleCount} 本`}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={isBatchBusy}
            className="inline-flex min-h-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
            onClick={onToggleVisibleSelection}
          >
            {selectionAction}
          </button>
          <button
            type="button"
            disabled={isBatchBusy}
            className="inline-flex size-11 min-h-0 min-w-0 shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 sm:size-9"
            onClick={onToggleSelectionMode}
            aria-label="退出选择"
            title="退出选择（Esc）"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid min-w-0 grid-cols-[1fr_auto_1fr] gap-2 sm:flex sm:shrink-0 sm:items-center sm:border-l sm:border-border sm:pl-3">
          <button
            type="button"
            aria-label="批量分类"
            aria-busy={isUpdatingManyCategories || undefined}
            className="inline-flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-primary/25 bg-primary/8 px-2 text-xs font-medium text-primary transition-[background-color,border-color,color,transform] duration-150 hover:bg-primary/14 focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:active:scale-100 sm:min-h-9 sm:px-3 sm:text-[13px]"
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchCategory}
          >
            {isUpdatingManyCategories ? (
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            ) : (
              <Tag className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            )}
            <span className="hidden md:inline">
              {isUpdatingManyCategories ? '更新中…' : '批量分类'}
            </span>
            <span className="md:hidden">{isUpdatingManyCategories ? '更新中' : '分类'}</span>
          </button>

          <button
            type="button"
            aria-label="重刷元数据"
            aria-busy={isReparsingMany || undefined}
            className="inline-flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-2 text-xs font-medium text-foreground transition-[background-color,border-color,color,transform] duration-150 hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:active:scale-100 sm:min-h-9 sm:px-3 sm:text-[13px]"
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onBatchReparse}
          >
            {isReparsingMany ? (
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            )}
            <span>{isReparsingMany ? '解析中…' : '重刷元数据'}</span>
          </button>

          <button
            type="button"
            aria-label="批量删除"
            aria-busy={isDeletingMany || undefined}
            className="inline-flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-2 text-xs font-medium text-destructive transition-[background-color,border-color,color,transform] duration-150 hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:active:scale-100 sm:min-h-9 sm:px-3 sm:text-[13px]"
            disabled={selectedCount === 0 || isBatchBusy}
            onClick={onOpenBatchDelete}
          >
            {isDeletingMany ? (
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            ) : (
              <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            )}
            <span className="hidden md:inline">{isDeletingMany ? '删除中…' : '批量删除'}</span>
            <span className="md:hidden">{isDeletingMany ? '删除中' : '删除'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
