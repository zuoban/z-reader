import { lazyComponent } from '@/lib/lazy-component';
import { t } from '@/locales';

const CategoryPickerModal = lazyComponent(
  () => import('@/components/CategoryPickerModal').then((module) => module.CategoryPickerModal),
);
const CategoryManagerSheet = lazyComponent(
  () => import('@/components/CategoryManagerSheet').then((module) => module.CategoryManagerSheet),
);
const ConfirmDialog = lazyComponent(
  () => import('@/components/ConfirmDialog').then((module) => module.ConfirmDialog),
);

export interface ShelfDialogsProps {
  selectedCount: number;
  categories: string[];
  bookCounts: Record<string, number>;
  batchDeleteOpen: boolean;
  onBatchDeleteOpenChange: (open: boolean) => void;
  isDeletingMany: boolean;
  onConfirmBatchDelete: () => Promise<void>;
  batchCategoryOpen: boolean;
  onBatchCategoryOpenChange: (open: boolean) => void;
  isUpdatingManyCategories: boolean;
  onSaveBatchCategory: (category: string | null) => Promise<void>;
  categoryManagerOpen: boolean;
  onCategoryManagerOpenChange: (open: boolean) => void;
  onRenameCategory: (
    category: string,
    nextCategory: string | null,
  ) => Promise<{ successCount: number; failedCount: number }>;
}

export function ShelfDialogs({
  selectedCount,
  categories,
  bookCounts,
  batchDeleteOpen,
  onBatchDeleteOpenChange,
  isDeletingMany,
  onConfirmBatchDelete,
  batchCategoryOpen,
  onBatchCategoryOpenChange,
  isUpdatingManyCategories,
  onSaveBatchCategory,
  categoryManagerOpen,
  onCategoryManagerOpenChange,
  onRenameCategory,
}: ShelfDialogsProps) {
  return (
    <>
      {batchDeleteOpen && (
        <ConfirmDialog
          open
          onOpenChange={onBatchDeleteOpenChange}
          title={t('删除所选图书')}
          description={t('确定删除选中的 {0} 本图书吗？删除后将无法恢复。', selectedCount)}
          confirmLabel={isDeletingMany ? t('删除中…') : t('确认删除')}
          confirmDisabled={selectedCount === 0 || isDeletingMany}
          loading={isDeletingMany}
          onConfirm={onConfirmBatchDelete}
        />
      )}
      {batchCategoryOpen && (
        <CategoryPickerModal
          open
          onOpenChange={onBatchCategoryOpenChange}
          title={t('批量设置分类')}
          subtitle={t('将对已选择的 {0} 本图书生效', selectedCount)}
          categories={categories}
          bookCounts={bookCounts}
          listVariant="chips"
          loading={isUpdatingManyCategories}
          zIndex={90}
          returnFocus={false}
          showClearButton
          clearLabel={t('清空分类')}
          clearingLabel={t('清空中…')}
          isSaveDisabled={(selectedCategory) => !selectedCategory}
          onSave={onSaveBatchCategory}
        />
      )}
      {categoryManagerOpen && (
        <CategoryManagerSheet
          open
          onOpenChange={onCategoryManagerOpenChange}
          categories={categories}
          bookCounts={bookCounts}
          loading={isUpdatingManyCategories}
          onRenameCategory={onRenameCategory}
        />
      )}
    </>
  );
}
