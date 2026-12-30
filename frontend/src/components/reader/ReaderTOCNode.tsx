import React from "react";
import { t } from '@/locales';

import { HighlightedText } from "@/components/HighlightedText";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TOCItem } from "@/lib/types";
import { cn } from "@/lib/utils";

const GUIDE_LEVELS = [[], [0], [0, 1], [0, 1, 2], [0, 1, 2, 3]] as const;

export interface ReaderTOCNodeProps {
  item: TOCItem;
  onGoTo: (href: string) => void;
  depth?: number;
  isCurrent: boolean;
  searchQuery?: string;
  uiScheme: ThemeColors;
  index?: number;
  style?: React.CSSProperties;
}

export function ReaderTOCNode({
  item,
  onGoTo,
  depth = 0,
  isCurrent,
  searchQuery,
  uiScheme,
  index,
  style,
}: ReaderTOCNodeProps) {
  const clampedDepth = Math.min(Math.max(depth, 0), 4);
  const indent = clampedDepth * 12;
  const guides = GUIDE_LEVELS[clampedDepth];

  return (
    <div className="relative" style={style}>
      {guides.map((level) => (
        <span
          key={level}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 w-px"
          style={{
            insetInlineStart: `${14 + level * 12}px`,
            background: `color-mix(in srgb, ${uiScheme.fg} 12%, transparent)`,
          }}
        />
      ))}
      <button
        type="button"
        aria-current={isCurrent ? "page" : undefined}
        data-current-chapter={isCurrent ? "true" : undefined}
        data-toc-index={index}
        onClick={() => onGoTo(item.href)}
        className={cn(
          "reader-panel-item touch-control w-full items-center px-3 py-2",
          isCurrent && "z-10",
        )}
        style={{
          paddingInlineStart: `${14 + indent}px`,
          color: uiScheme.fg,
        }}
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm leading-6",
            isCurrent && "font-semibold",
          )}
          title={item.label}
        >
          <HighlightedText
            text={item.label}
            query={searchQuery}
            markClassName="reader-search-mark"
          />
        </span>
        {isCurrent && (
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
    </div>
  );
}

export const MemoizedReaderTOCNode = React.memo(
  ReaderTOCNode,
  (prevProps, nextProps) => {
    return (
      prevProps.item === nextProps.item &&
      prevProps.depth === nextProps.depth &&
      prevProps.isCurrent === nextProps.isCurrent &&
      prevProps.searchQuery === nextProps.searchQuery &&
      prevProps.onGoTo === nextProps.onGoTo &&
      prevProps.index === nextProps.index &&
      prevProps.uiScheme.fg === nextProps.uiScheme.fg &&
      prevProps.uiScheme.link === nextProps.uiScheme.link &&
      prevProps.style?.position === nextProps.style?.position &&
      prevProps.style?.top === nextProps.style?.top &&
      prevProps.style?.height === nextProps.style?.height &&
      prevProps.style?.transform === nextProps.style?.transform
    );
  },
);
