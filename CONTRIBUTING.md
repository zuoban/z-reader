# Contributing

感谢你愿意为 Z Reader 做贡献。

## 开始之前

- 先阅读根目录的 [README.md](README.md) 与工程路线图 [ROADMAP.md](ROADMAP.md)
- 讨论较大的功能改动时，建议先开 issue 说明背景和方案
- 提交前请确保没有把本地密钥、数据库、上传文件或构建产物带进仓库

## 找任务

适合第一次贡献的入口：

| 入口 | 说明 |
| --- | --- |
| [good first issue](https://github.com/zuoban/z-reader/labels/good%20first%20issue) | 范围小、路径清楚，适合新人 |
| [help wanted](https://github.com/zuoban/z-reader/labels/help%20wanted) | 欢迎外部协助，可能需要更多上下文 |
| [security](https://github.com/zuoban/z-reader/labels/security) | 非敏感的加固或公开跟进；**漏洞请走** [SECURITY.md](SECURITY.md) |

认领前请在 issue 下留言，避免重复劳动。安全漏洞不要开公开 issue。

## 本地开发

安装 Go（版本见 [go.mod](backend/go.mod)）和 Node.js 22.13+，在仓库根目录执行以下命令。

```sh
make doctor
make setup
make dev
```

在浏览器打开 http://localhost:3000 。开发服务器需要 3000 端口，后端默认用 8080，冲突时自动选择空闲端口。按需参考 [.env.example](.env.example) 配置。Docker 用于容器验证。

## 日常检查

| 改动 | 命令 |
| --- | --- |
| 后端 | `make check-backend` |
| 前端 | `make check-frontend` |
| 跨模块 | `make check` |
| 浏览器交互 | 首次运行 `cd frontend && npx playwright install chromium`，然后在根目录运行 `make test-e2e`，可用 `PLAYWRIGHT_PORT=3187` 选择独立端口 |
| 容器构建与持久化 | `make docker-smoke` 使用独立临时卷 |

发布维护者运行 `make check-release`。生产性能、Linux 视觉基线和发布流程见[发布清单](docs/release-checklist.md)与[详细命令](docs/guide.md#常用命令)。

## 社区

在 [Discussions](https://github.com/zuoban/z-reader/discussions) 的 Ideas 提议功能，Q&A 讨论部署与格式兼容性，Show and tell 展示书库，General 讨论开发，Announcements 查看公告。可复现缺陷请附版本、浏览器、文件格式和脱敏步骤。

## Pull Request 建议

- PR 标题尽量直接描述改动目的
- 在描述里写清楚背景、改动点和验证方式
- 如果改动影响 UI，附上截图或录屏会很有帮助
- 避免把不相关的重构、格式化和功能修改混在同一个 PR

## 代码风格

- Go 代码请保持错误处理明确、导入分组清晰
- 前端以 TypeScript 严格模式和函数组件为主
- 优先写小而清晰的改动，必要时补充简短注释

## 行为准则

参与本项目即视为同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 界面翻译

中文是默认语言。在首页或登录页点击 EN，也可在书架外观菜单选择 English。
在组件和模块中使用 `t('当前章节')` 一类的中文源文案，在
[英文资源](frontend/src/locales/en.json) 中添加对应翻译。用 `{0}`、`{1}` 保留插值，
将书名、作者和用户内容作为参数传入。翻译时保留必要的空格，优先使用完整句子。
语言包由 [locales/index.ts](frontend/src/locales/index.ts) 按需加载。
在 frontend 中运行 `npm run build:demo` 和 `npm run test:demo` 验证切换和原文显示。
