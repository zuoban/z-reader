import React from "react";
import { t } from '@/locales';

import { HighlightedText } from "@/components/HighlightedText";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TOCItem } from "@/lib/types";
import { cn } from "@/lib/utils";

interface ReaderTOCNodeProps {
  item: TOCItem;
  onGoTo: (href: string) => void;
  depth?: number;
  currentChapter: string;
  currentChapterHref: string;
  searchQuery?: string;
  uiScheme: ThemeColors;
}

function ReaderTOCNode({
  item,
  onGoTo,
  depth = 0,
  currentChapter,
  currentChapterHref,
  searchQuery,
  uiScheme,
}: ReaderTOCNodeProps) {
  const isCurrentChapter = currentChapterHref
    ? currentChapterHref === item.href
    : currentChapter === item.label;
  const indent = Math.min(depth, 4) * 12;

  return (
    <div className="relative">
      <button
        type="button"
        aria-current={isCurrentChapter ? "page" : undefined}
        data-current-chapter={isCurrentChapter ? "true" : undefined}
        onClick={() => onGoTo(item.href)}
        className={cn(
          "reader-panel-item touch-control w-full items-center px-3 py-2",
          isCurrentChapter && "z-10",
        )}
        style={{
          paddingInlineStart: `${14 + indent}px`,
          color: uiScheme.fg,
        }}
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-6",
            isCurrentChapter && "font-semibold",
          )}
          title={item.label}
        >
          <HighlightedText
            text={item.label}
            query={searchQuery}
            markClassName="reader-search-mark"
          />
        </span>
        {isCurrentChapter && (
          <span
            className="ml-2 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={{
              background: `color-mix(in srgb, ${uiScheme.link} 14%, transparent)`,
              color: uiScheme.link,
            }}
          >
            {t('当前')}
          </span>
        )}
      </button>

      {item.subitems && item.subitems.length > 0 && (
        <div className="relative mt-0.5 space-y-0.5">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1.5 w-px"
            style={{
              insetInlineStart: `${14 + indent}px`,
              background: `color-mix(in srgb, ${uiScheme.fg} 12%, transparent)`,
            }}
          />
          {item.subitems.map((sub, idx) => (
            <MemoizedReaderTOCNode
              key={`${sub.href}-${sub.label}-${idx}`}
              item={sub}
              onGoTo={onGoTo}
              depth={depth + 1}
              currentChapter={currentChapter}
              currentChapterHref={currentChapterHref}
              searchQuery={searchQuery}
              uiScheme={uiScheme}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export const MemoizedReaderTOCNode = React.memo(
  ReaderTOCNode,
  (prevProps, nextProps) => {
    return (
      prevProps.item === nextProps.item &&
      prevProps.depth === nextProps.depth &&
      prevProps.currentChapter === nextProps.currentChapter &&
      prevProps.currentChapterHref === nextProps.currentChapterHref &&
      prevProps.searchQuery === nextProps.searchQuery &&
      prevProps.onGoTo === nextProps.onGoTo &&
      prevProps.uiScheme.fg === nextProps.uiScheme.fg &&
      prevProps.uiScheme.link === nextProps.uiScheme.link
    );
  },
);
