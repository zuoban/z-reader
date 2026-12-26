import { t } from '@/locales';
import type { Bookmark } from "@/lib/api";
import { annotationStyles } from "@/lib/reader-annotations";

const MAX_FILENAME_BASE_LENGTH = 80;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDateTime(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatPercentage(value: number): string {
  if (!Number.isFinite(value)) return "0.0%";
  return `${Math.max(0, Math.min(value, 100)).toFixed(1)}%`;
}

function escapeMarkdown(value: string): string {
  return value
    .replace(/[\p{Bidi_Control}\p{Cc}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]~|#]/g, "\\$&")
    .replace(/^(\s*)([-+=])/, "$1\\$2")
    .replace(/^(\s*\d{1,9})([.)])(?=\s|$)/, "$1\\$2");
}

function singleLine(value?: string | null): string {
  return escapeMarkdown((value ?? "").replace(/\s+/g, " ")).trim();
}

function formatBlockquote(text: string): string {
  const normalized = text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").trim();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => {
      const trimmedEnd = escapeMarkdown(line).trimEnd();
      return trimmedEnd ? `> ${trimmedEnd}` : ">";
    })
    .join("\n");
}

function sortBookmarksChronologically(bookmarks: Bookmark[]) {
  return bookmarks
    .map((bookmark) => {
      const date = new Date(bookmark.created_at);
      return { bookmark, date: Number.isNaN(date.getTime()) ? null : date };
    })
    .sort((left, right) => {
      if (!left.date) return right.date ? 1 : 0;
      return right.date ? left.date.getTime() - right.date.getTime() : -1;
    });
}

export function formatBookmarksAsMarkdown(
  book: { title: string; author?: string | null },
  bookmarks: Bookmark[],
  exportedAt: Date = new Date(),
): string {
  const title = singleLine(book.title) || t('未命名书籍');
  const author = singleLine(book.author);
  const safeExportDate = Number.isNaN(exportedAt.getTime())
    ? new Date()
    : exportedAt;

  const metaLines: string[] = [];
  if (author) {
    metaLines.push(t('> 作者：{0}', author));
  }
  metaLines.push(
    t('> 导出时间：{0} · 共 {1} 条书签', formatDateTime(safeExportDate), bookmarks.length),
  );

  const sections = [`# ${title}`, metaLines.join("\n")];

  if (bookmarks.length === 0) {
    sections.push(t('暂无书签。'));
    return `${sections.join("\n\n")}\n`;
  }

  const chapters = new Map<string, string[]>();
  for (const { bookmark, date } of sortBookmarksChronologically(bookmarks)) {
    const chapter = singleLine(bookmark.chapter) || t('未识别章节');
    const createdPart = date ? t(' · **时间**：{0}', formatDateTime(date)) : "";
    const style = bookmark.mark && annotationStyles[bookmark.mark];
    const entry = [t('- **进度**：{0}{1}', formatPercentage(bookmark.percentage), createdPart)];
    if (bookmark.quote) {
      entry.push(`**${style?.label ?? t('摘录')}**`, formatBlockquote(bookmark.quote));
    }
    const note = bookmark.note && formatBlockquote(bookmark.note);
    if (note) {
      if (bookmark.quote) entry.push(t('**笔记**'));
      entry.push(note);
    }
    const group = chapters.get(chapter) ?? [`## ${chapters.size + 1}. ${chapter}`];
    group.push(entry.join("\n\n"));
    chapters.set(chapter, group);
  }
  for (const group of chapters.values()) sections.push(group.join("\n\n"));

  return `${sections.join("\n\n")}\n`;
}

export function buildBookmarksMarkdownFilename(title: string): string {
  const cleaned = title
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[\s.-]+/, "")
    .slice(0, MAX_FILENAME_BASE_LENGTH)
    .replace(/\p{Cs}/gu, "")
    .replace(/[\s.-]+$/g, "");

  if (!cleaned) {
    return "bookmarks.md";
  }

  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(cleaned);
  return t('{0}{1}-书签.md', reserved ? "_" : "", cleaned);
}

export function downloadMarkdownFile(filename: string, content: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;

  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const anchor = document.createElement("a");
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";

  const url = URL.createObjectURL(blob);
  try {
    anchor.href = url;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }
}
