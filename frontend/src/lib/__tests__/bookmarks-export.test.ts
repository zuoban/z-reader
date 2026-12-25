import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bookmark } from "@/lib/api";
import {
  buildBookmarksMarkdownFilename,
  downloadMarkdownFile,
  formatBookmarksAsMarkdown,
} from "@/lib/bookmarks-export";

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: "bm-1",
    book_id: "book-1",
    user_id: "user-1",
    cfi: "epubcfi(/6/4!/4/2)",
    percentage: 25.5,
    chapter: "第一章 启程",
    note: "这是一段精彩摘录",
    created_at: "2026-05-01T10:30:00.000Z",
    ...overrides,
  };
}

describe("formatBookmarksAsMarkdown", () => {
  it("keeps book metadata and every note line literal", () => {
    const markdown = formatBookmarksAsMarkdown(
      { title: "<i>A & B</i>", author: "[name](url)" },
      [makeBookmark({
        chapter: "`Title`\u202e",
        note: "![image](url)\u2028# title\r1. text\n---\n<img src='remote'>",
      })],
    );
    expect(markdown).toContain("# &lt;i&gt;A &amp; B&lt;/i&gt;");
    expect(markdown).toContain("> 作者：\\[name\\](url)");
    expect(markdown).toContain("## 1. \\`Title\\`");
    expect(markdown).not.toContain("\u202e");
    expect(markdown).toContain("> !\\[image\\](url)\n> \\# title\n> 1\\. text\n> \\---");
    expect(markdown).toContain("> &lt;img src='remote'&gt;");
  });

  it("groups repeated chapters and distinguishes literal selections from notes", () => {
    const md = formatBookmarksAsMarkdown({ title: "book" }, [
      makeBookmark({ note: "旧书签" }),
      makeBookmark({ chapter: "第二章", mark: "blue", quote: "后记", note: "" }),
      makeBookmark({ mark: "underline", quote: "<tag>\n# 新行", note: "[笔记](url)" }),
    ]);
    expect(md.match(/^## .+$/gm)).toEqual(["## 1. 第一章 启程", "## 2. 第二章"]);
    expect(md).toContain("**下划线**\n\n> &lt;tag&gt;\n> \\# 新行\n\n**笔记**\n\n> \\[笔记\\](url)");
    expect(md.indexOf("旧书签")).toBeLessThan(md.indexOf("下划线"));
    expect(md.indexOf("下划线")).toBeLessThan(md.indexOf("第二章"));
    expect(md).toContain("**蓝色高亮**\n\n> 后记");
  });

  it("orders dated entries across invalid dates and keeps ties stable", () => {
    const bookmarks = ["2026-03-01", "bad", "2026-02-01", "2026-02-01", "bad"]
      .map((created_at, index) => makeBookmark({ created_at, chapter: `chapter${index}` }));
    const markdown = formatBookmarksAsMarkdown({ title: "book" }, bookmarks);
    expect(markdown.match(/chapter\d/g)).toEqual([
      "chapter2", "chapter3", "chapter0", "chapter1", "chapter4",
    ]);
    expect(bookmarks[0].chapter).toBe("chapter0");
  });

  it("formats book metadata and bookmarks chronologically with clean markdown", () => {
    const exportedAt = new Date(2026, 4, 20, 9, 5);
    const later = makeBookmark({
      id: "bm-2",
      chapter: "第三章 终局",
      percentage: 88.25,
      note: "第二条笔记\n第二行内容",
      created_at: new Date(2026, 4, 10, 14, 20).toISOString(),
    });
    const earlier = makeBookmark({
      id: "bm-1",
      chapter: "第一章 启程",
      percentage: 12.3,
      note: "第一条摘录",
      created_at: new Date(2026, 4, 8, 8, 4).toISOString(),
    });

    const md = formatBookmarksAsMarkdown(
      { title: "三体", author: "刘慈欣" },
      [later, earlier],
      exportedAt,
    );

    expect(md).toContain("# 三体\n\n> 作者：刘慈欣\n> 导出时间：2026-05-20 09:05 · 共 2 条书签");
    expect(md.indexOf("## 1. 第一章 启程")).toBeGreaterThan(-1);
    expect(md.indexOf("## 2. 第三章 终局")).toBeGreaterThan(
      md.indexOf("## 1. 第一章 启程"),
    );
    expect(md).toContain("- **进度**：12.3% · **时间**：2026-05-08 08:04");
    expect(md).toContain("> 第一条摘录");
    expect(md).toContain("- **进度**：88.3% · **时间**：2026-05-10 14:20");
    expect(md).toContain("> 第二条笔记\n> 第二行内容");
    expect(md.endsWith("\n")).toBe(true);
  });

  it("omits author when absent and handles empty bookmarks", () => {
    const exportedAt = new Date(2026, 0, 2, 3, 4);
    const md = formatBookmarksAsMarkdown(
      { title: "无名书", author: null },
      [],
      exportedAt,
    );

    expect(md).toContain("# 无名书");
    expect(md).not.toContain("作者：");
    expect(md).toContain("> 导出时间：2026-01-02 03:04 · 共 0 条书签");
    expect(md).toContain("暂无书签。");
  });

  it("handles markdown-breaking newlines, missing chapter/note, and invalid dates safely", () => {
    const exportedAt = new Date(2026, 2, 15, 16, 45);
    const md = formatBookmarksAsMarkdown(
      { title: "第一行书名\r\n第二行书名", author: "作者甲\n作者乙" },
      [
        makeBookmark({
          id: "bm-1",
          chapter: "章节\n换行\t标题",
          percentage: 150,
          note: "第一段\r\n\r\n第二段  ",
          created_at: "not-a-date",
        }),
        makeBookmark({
          id: "bm-2",
          chapter: "",
          percentage: -5,
          note: "",
          created_at: "also-invalid",
        }),
      ],
      exportedAt,
    );

    expect(md).toContain("# 第一行书名 第二行书名");
    expect(md).toContain("> 作者：作者甲 作者乙");
    expect(md).toContain("## 1. 章节 换行 标题");
    expect(md).toContain("- **进度**：100.0%\n\n> 第一段\n>\n> 第二段");
    expect(md).toContain("## 2. 未识别章节");
    expect(md).toContain("- **进度**：0.0%");
    expect(md).not.toContain("**时间**");
  });
});

describe("buildBookmarksMarkdownFilename", () => {
  it("avoids direction overrides, split emoji and reserved device names", () => {
    expect(buildBookmarksMarkdownFilename("A\u202eB")).toBe("AB-书签.md");
    const prefix = "A".repeat(79);
    expect(buildBookmarksMarkdownFilename(prefix + "📕B")).toBe(`${prefix}-书签.md`);
    expect(buildBookmarksMarkdownFilename("con.txt")).toBe("_con.txt-书签.md");
    expect(buildBookmarksMarkdownFilename("LPT1")).toBe("LPT1-书签.md");
  });

  it("builds a sanitized filename with -书签.md suffix", () => {
    expect(buildBookmarksMarkdownFilename("红楼梦")).toBe("红楼梦-书签.md");
    expect(buildBookmarksMarkdownFilename('A/B:C*D?"E<F>G|H')).toBe(
      "A-B-C-D-E-F-G-H-书签.md",
    );
    expect(buildBookmarksMarkdownFilename("  书名  \n  副标题  ")).toBe(
      "书名 副标题-书签.md",
    );
  });

  it("falls back to bookmarks.md when title has no usable characters", () => {
    expect(buildBookmarksMarkdownFilename("")).toBe("bookmarks.md");
    expect(buildBookmarksMarkdownFilename("   ")).toBe("bookmarks.md");
    expect(buildBookmarksMarkdownFilename("///:**?...")).toBe("bookmarks.md");
  });

  it("truncates overly long book titles cleanly", () => {
    const longTitle = "书".repeat(120);
    const filename = buildBookmarksMarkdownFilename(longTitle);
    expect(filename.endsWith("-书签.md")).toBe(true);
    expect(filename.length).toBeLessThanOrEqual(80 + "-书签.md".length);
  });
});

describe("downloadMarkdownFile", () => {
  it("releases the URL when the download anchor cannot be attached", () => {
    vi.useFakeTimers();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:failed");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(document.body, "appendChild").mockImplementationOnce(() => {
      throw new Error("blocked");
    });
    expect(() => downloadMarkdownFile("book.md", "notes")).toThrow("blocked");
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:failed");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("creates a markdown blob, clicks a temporary anchor, and defers revoking the object URL", () => {
    vi.useFakeTimers();
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:bookmarks-md");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.download).toBe("三体-书签.md");
        expect(this.href).toBe("blob:bookmarks-md");
        expect(document.body.contains(this)).toBe(true);
      });

    downloadMarkdownFile("三体-书签.md", "# 三体\n");

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blobArg = createObjectURL.mock.calls[0][0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.type).toBe("text/markdown;charset=utf-8");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('a[download="三体-书签.md"]')).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(999);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:bookmarks-md");
  });
});
