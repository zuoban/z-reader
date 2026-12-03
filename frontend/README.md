# Frontend

这是 Z Reader 的 Vite + React 前端工程。

常用命令：

```bash
npm install
npm run dev
npm run lint
npm run build
```

默认开发地址为 [http://localhost:3000](http://localhost:3000)。开发服务器将同源 `/api/*`
代理给 Go，默认目标是 `http://127.0.0.1:<APP_PORT>`。可用 `DEV_API_URL` 覆盖。

构建产物位于 `dist/`，生产环境由 Go 提供。仓库根目录的 `make build-production` 与
`make run` 可以在本地运行生产构建。

## Pretext 阅读排版

- EPUB、MOBI、AZW3 的滚动模式会为长章节中的纯文本和简单行内格式段落预估离屏高度。合格段落至少有 32 个且占正文块至少四分之一时启用。
- 翻页模式会为可按段落分栏的章节计算页界。复杂图文、放不下一页的段落、页数校验失败等情况使用浏览器分页。
- PDF 工具栏的「文本重排」可按当前字号和阅读宽度显示提取的文本。没有可提取文本的页面会显示原页。

浏览器负责正文渲染和文字选择，阅读器沿用原有章节、段落及 PDF 页码定位。滚动模式下，样式兼容的大表格会保留浏览器测得的占位高度，把离屏布局推迟到接近视口时。阅读页可加 `?layout=native` 关闭 Pretext 计算和滚动模式的大表格优化，便于对照性能。

更多项目背景、环境变量和贡献方式请回到仓库根目录查看：

- [README.md](../README.md)
- [CONTRIBUTING.md](../CONTRIBUTING.md)
