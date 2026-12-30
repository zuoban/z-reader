import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { Check, Star } from 'lucide-react';
import { READING_STATUSES } from './constants';
import { Menu } from './ShelfMenu';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { t } from '@/locales';
import type { BookSort, ReadingStatus } from '@/lib/api';

const SORT_OPTIONS: ReadonlyArray<{ value: BookSort; label: string }> = [
  { value: 'recent_read', label: t('最近阅读') },
  { value: 'recent_added', label: t('最近添加') },
  { value: 'title', label: t('按书名') },
  { value: 'author', label: t('按作者') },
  { value: 'series', label: t('系列顺序') },
];

export interface ShelfSortMenuProps {
  opened: boolean;
  onOpenedChange: (opened: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  sort: BookSort;
  readingStatus?: ReadingStatus;
  favorite: boolean;
  disabled: boolean;
  activeSortLabel: string;
  sortContent: ReactNode;
  onSortChange: (sort: BookSort) => void;
  onReadingStatusChange: (status: ReadingStatus | null) => void;
  onFavoriteChange: (favorite: boolean) => void;
  onLazyKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

export function ShelfSortMenu({
  opened,
  onOpenedChange,
  triggerRef,
  sort,
  readingStatus,
  favorite,
  disabled,
  activeSortLabel,
  sortContent,
  onSortChange,
  onReadingStatusChange,
  onFavoriteChange,
  onLazyKeyDown,
}: ShelfSortMenuProps) {
  return (
    <Menu
      opened={opened}
      onChange={onOpenedChange}
      width={176}
      position="bottom-end"
      offset={6}
      radius="lg"
      shadow="md"
      zIndex={60}
      withinPortal
      middlewares={{ flip: { fallbackStrategy: 'bestFit', padding: 8 }, size: { padding: 8 } }}
      classNames={{ item: 'shelf-settings-item' }}
    >
      <Menu.Target>
        <Button
          ref={triggerRef}
          size="sm"
          disabled={disabled}
          aria-label={t('书库排序：{0}', activeSortLabel)}
          title={t('书库排序与筛选')}
          aria-description={t('可按阅读状态和收藏筛选')}
          className="shelf-toolbar-btn"
          onKeyDown={(event) => {
            if (!disabled && !opened) onLazyKeyDown(event);
          }}
        >
          {sortContent}
        </Button>
      </Menu.Target>
      <Menu.Dropdown className="paper-menu custom-scrollbar max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-xl p-1.5">
        <Menu.Label>{t('排序')}</Menu.Label>
        {SORT_OPTIONS.map(({ value, label }) => {
          const isSelected = sort === value;
          return (
            <Menu.Item
              key={value}
              aria-current={isSelected ? 'true' : undefined}
              onClick={() => onSortChange(value)}
              rightSection={
                isSelected ? (
                  <Check className="size-3.5 text-primary" strokeWidth={2.2} aria-hidden="true" />
                ) : null
              }
              className={cn(isSelected && 'bg-accent text-accent-foreground')}
            >
              {label}
            </Menu.Item>
          );
        })}
        <Menu.Divider />
        <Menu.Label>{t('阅读状态')}</Menu.Label>
        {[{ value: null, label: t('全部状态') }, ...READING_STATUSES].map(({ value, label }) => {
          const selected = (readingStatus ?? null) === value;
          return (
            <Menu.RadioItem
              key={value ?? 'all'}
              value={value ?? 'all'}
              checked={selected}
              closeMenuOnClick
              onChange={() => onReadingStatusChange(value)}
              checkIcon={<Check strokeWidth={2.2} aria-hidden="true" />}
              className={cn(selected && 'bg-accent text-accent-foreground')}
            >
              {label}
            </Menu.RadioItem>
          );
        })}
        <Menu.Divider />
        <Menu.CheckboxItem
          checked={favorite}
          closeMenuOnClick
          onChange={onFavoriteChange}
          checkIcon={<Check strokeWidth={2.2} aria-hidden="true" />}
          rightSection={<Star fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />}
        >
          {t('只看收藏')}
        </Menu.CheckboxItem>
      </Menu.Dropdown>
    </Menu>
  );
}
