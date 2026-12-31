import { useEffect, useLayoutEffect, useRef } from "react";
import { Modal } from "@mantine/core";
import { withMantine } from '@/components/MantineAppProvider';
import "@/app/styles/mantine-modal.css";
import { X } from "lucide-react";
import { t } from '@/locales';
import type { ThemeColors } from "@/hooks/useReaderTheme";
import { getModernReaderSurface, getReaderPanelThemeVars } from "@/lib/reader-ui";

const ModalRoot = withMantine(Modal.Root);

interface ShortcutItem {
  label: string;
  keys: string[];
}

interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
}

function getReaderShortcutGroups(
  isFullscreenSupported: boolean,
  showBookmarksShortcut: boolean,
): ShortcutGroup[] {
  const overlayItems: ShortcutItem[] = [
    { label: t('目录'), keys: ["T"] },
    ...(showBookmarksShortcut
      ? [
          { label: t('书签'), keys: ["B"] },
          { label: t('快速添加书签'), keys: ["M"] },
        ]
      : []),
    { label: t('排版与外观'), keys: ["S"] },
    { label: t('书内搜索'), keys: ["⌘/Ctrl + F"] },
    ...(isFullscreenSupported ? [{ label: t('切换全屏'), keys: ["F"] }] : []),
    { label: t('快捷键帮助'), keys: ["?"] },
    {
      label: isFullscreenSupported
        ? t('退出全屏 / 关闭浮层 / 返回书库')
        : t('关闭浮层 / 返回书库'),
      keys: ["Esc"],
    },
  ];

  return [
    {
      title: t('翻页导航'),
      items: [
        { label: t('上一页'), keys: ["←", "PageUp", "K", "Shift + Space"] },
        { label: t('下一页'), keys: ["→", "PageDown", "J", "Space"] },
      ],
    },
    {
      title: t('视图与浮层'),
      items: overlayItems,
    },
    {
      title: t('外观与调节'),
      items: [
        { label: t('切换纸面主题'), keys: ["P"] },
        { label: t('调节字号'), keys: ["[", "]"] },
        { label: t('切换沉浸模式'), keys: ["H"] },
        { label: t('图片预览缩放'), keys: ["+", "-", "0"] },
      ],
    },
    {
      title: t('朗读视图'),
      items: [
        { label: t('播放 / 暂停'), keys: ["Space"] },
        { label: t('上一句 / 下一句'), keys: ["← / →"] },
        { label: t('上一章 / 下一章'), keys: ["Shift + ← / →"] },
        { label: t('收起回原文（保持朗读）'), keys: ["Esc"] },
      ],
    },
  ];
}

interface ReaderShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  isFullscreenSupported?: boolean;
  showBookmarksShortcut?: boolean;
}

export function ReaderShortcutsDialog({
  open,
  onOpenChange,
  uiScheme,
  overlayContainer,
  isFullscreenSupported = true,
  showBookmarksShortcut = true,
}: ReaderShortcutsDialogProps) {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const surface = getModernReaderSurface(uiScheme);
  const panelThemeVars = getReaderPanelThemeVars(uiScheme);
  const shortcutGroups = getReaderShortcutGroups(
    isFullscreenSupported,
    showBookmarksShortcut,
  );

  useLayoutEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    return () => {
      const previousFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        onOpenChange(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onOpenChange]);

  return (
    <ModalRoot
      opened={open}
      onClose={() => onOpenChange(false)}
      centered
      size="md"
      radius="lg"
      padding={0}
      zIndex={80}
      trapFocus
      returnFocus={false}
      closeOnEscape={false}
      closeOnClickOutside
      portalProps={{ target: overlayContainer ?? undefined }}
      classNames={{
        inner:
          "pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] pt-[max(0.75rem,env(safe-area-inset-top,0px))] pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]",
        content:
          "flex max-h-[min(82svh,36rem)] flex-col overflow-hidden rounded-2xl border p-0",
      }}
      styles={{
        content: {
          ...panelThemeVars,
          background: uiScheme.cardBg,
          borderColor: surface.border,
          color: surface.fg,
          boxShadow: "var(--shadow-3)",
        },
      }}
      data-reader-interactive="true"
    >
      <Modal.Overlay
        role="presentation"
        backgroundOpacity={0.42}
        blur={0}
      />
      <Modal.Content data-reader-interactive="true">
        <div className="reader-panel-header reader-pad-x flex shrink-0 items-center justify-between gap-3 py-3">
          <Modal.Title className="reader-sheet-title min-w-0" style={{ color: surface.fg }}>
            {t('键盘快捷键')}
          </Modal.Title>
          <button
            type="button"
            data-autofocus
            onClick={() => onOpenChange(false)}
            aria-label={t('关闭快捷键帮助')}
            title={t('关闭 (Esc)')}
            className="reader-panel-icon"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="reader-panel-body reader-pad-x custom-scrollbar space-y-4 py-4">
          {shortcutGroups.map((group) => (
            <section key={group.title} aria-label={group.title}>
              <h3
                className="mb-2 text-xs font-medium"
                style={{ color: surface.muted }}
              >
                {group.title}
              </h3>
              <ul className="divide-y border-y" style={{ borderColor: surface.hairline }}>
                {group.items.map((item) => (
                  <li
                    key={item.label}
                    className="flex min-h-9 flex-wrap items-center justify-between gap-2 py-2 text-sm"
                    style={{ borderColor: surface.hairline }}
                  >
                    <span style={{ color: surface.fg }}>{item.label}</span>
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                      {item.keys.map((keyLabel) => (
                        <kbd key={keyLabel} className="reader-kbd">
                          {keyLabel}
                        </kbd>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div
          className="reader-pad-x shrink-0 border-t py-3 text-xs"
          style={{
            borderColor: surface.hairline,
            color: surface.muted,
          }}
        >
          {t('按 Esc 关闭')}
        </div>
      </Modal.Content>
    </ModalRoot>
  );
}
