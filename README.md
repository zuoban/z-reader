<p align="center"><img src="frontend/public/icons/icon.svg" width="72" alt=""></p>

# Z Reader

[![Release](https://img.shields.io/github/v/release/zuoban/z-reader)](https://github.com/zuoban/z-reader/releases/latest)
[![CI](https://github.com/zuoban/z-reader/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zuoban/z-reader/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/ghcr.io-v0.12.0-2468aa?logo=docker)](https://github.com/zuoban/z-reader/pkgs/container/z-reader)
[![MIT](https://img.shields.io/github/license/zuoban/z-reader)](LICENSE)

**轻量、私有、跨设备的自托管电子书阅读器**

把书放在自己的服务器上。在电脑上读到一半，拿起手机就能从同一段继续。

简体中文 · [English](README.en.md) · [在线体验](https://zuoban.github.io/z-reader/) · [快速部署](#30-秒部署) · [社区讨论](https://github.com/zuoban/z-reader/discussions)

![桌面书架，按分类浏览藏书并继续上次阅读](docs/screenshots/shelf.jpg)

## 用自己的方式阅读

- **整理藏书**　批量上传，自动解析书名、作者和封面。按分类、系列、标签或阅读状态筛选，也可以跨书搜索原文。
- **跨设备续读**　自动保存进度。通过 HTTPS 或 localhost 把书保存到本机，离线阅读后联网同步。
- **记下想法**　选中文字即可高亮、划线或写批注，书签和笔记可以导出为 Markdown。
- **听书和统计**　调整音色与语速，设置睡眠定时。查看近七天趋势和每本书的阅读时长。
- **自主管理**　一个容器内运行 Go、静态前端和嵌入式数据库。支持自动校验备份和 OPDS 目录。

## 在线体验

[打开演示书库](https://zuoban.github.io/z-reader/) 试读六本[原创样书](frontend/demo/samples)。在《潮汐来信》中搜索“旧照片”，跳到对应段落，选中文字并写一条笔记。

演示站使用只读书库和示例统计，上传、删除书籍和外部朗读均已关闭。进度和批注保存在当前标签页，关闭会话或跨过 UTC 零点后下次访问时重置。

## 30 秒部署

```sh
docker run -d --name z-reader \
  -p 127.0.0.1:8080:8080 \
  -v z-reader-data:/app/data \
  -v z-reader-uploads:/app/uploads \
  ghcr.io/zuoban/z-reader:v0.12.0
```

打开 [本机书架](http://127.0.0.1:8080) 上传第一本书。此命令仅监听本机。家庭成员从其他设备访问时，先设置 `ACCESS_PASSWORD`，再通过 HTTPS 反向代理访问。所有人共用一个书库。升级前请备份两个数据卷。

**v0.12.0** 新增独立全屏朗读视图（支持章节同步文稿、播完本章定时与封面锁屏控制）、离线下载断点续传，并全面优化书架、阅读渲染与语音流式播放性能。从 v0.11.0 可直接升级，详见[升级与回滚](docs/operations-runbook.md#升级与回滚)。若已有 NAS 书库，可以[只读挂载目录并开启自动导入](docs/nas.md)。

[Compose 与环境变量](docs/guide.md#docker-compose) · [代理、备份与恢复](docs/operations-runbook.md) · [连接 OPDS](docs/guide.md#连接-opds-阅读器)

## 阅读界面

| 桌面阅读与目录 | 深色阅读 |
| --- | --- |
| ![阅读器目录与进度条](docs/screenshots/reader.jpg) | ![深色模式](docs/screenshots/dark.jpg) |
| **批注与高亮** | **朗读控制** |
| ![划线与阅读笔记](docs/screenshots/notes.jpg) | ![音色、语速和定时](docs/screenshots/speech.jpg) |
| **阅读统计** | **CBZ 漫画** |
| ![阅读时长](docs/screenshots/stats.jpg) | ![漫画翻页和缩放](docs/screenshots/comic.jpg) |

<details><summary>手机阅读器</summary>
<img src="docs/screenshots/mobile.jpg" width="290" alt="手机端正文与阅读进度">
</details>

## 支持的格式

| 格式 | 阅读体验 |
| --- | --- |
| EPUB、MOBI、AZW3 | 按章节打开，调整字号、行距、字体和纸面，支持翻页与滚动 |
| PDF | 按页渲染、缩放，有文本层时支持重排、搜索与标注 |
| CBZ | 按文件名自然排序，原图缩放、连续滚动、页书签和离线保存 |

[格式与设备支持矩阵](docs/support-matrix.md) · [完整功能和操作指南](docs/guide.md)

## 隐私

默认启用在线朗读。打开朗读面板会加载音色并预热连接，播放时会将正文和预读片段发送至配置的语音服务，默认为微软在线语音。可设置 `TTS_ENABLED=false` 后重建容器关闭朗读，或配置自己的语音服务。[朗读与数据处理](docs/guide.md#朗读与数据处理)

## 开发与贡献

安装 Go 1.26.12+ 和 Node.js 22.13+，依次运行 `make doctor`、`make setup`、`make dev`。提交前运行 `make check`。

[贡献指南](CONTRIBUTING.md) · [新人任务](https://github.com/zuoban/z-reader/labels/good%20first%20issue) · [路线图](ROADMAP.md) · [架构](docs/architecture.md) · [安全报告](SECURITY.md) · [更新记录](CHANGELOG.md)

## 许可

[MIT](LICENSE) · [第三方声明](docs/guide.md#第三方声明)
