# Z Reader

Z Reader 是一个面向个人书架场景的在线电子书阅读器，提供图书管理、阅读进度同步、
分类管理和响应式阅读体验。

项目目前以自部署为主要使用方式，欢迎 issue、讨论和 PR。

- 工程路线图：[ROADMAP.md](ROADMAP.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 适合上手的任务：[good first issue](https://github.com/zuoban/z-reader/labels/good%20first%20issue) · [help wanted](https://github.com/zuoban/z-reader/labels/help%20wanted)
- 安全报告：[SECURITY.md](SECURITY.md)

## 功能概览

- 支持 `EPUB`、`MOBI`、`AZW3`、`PDF`、`CBZ` 文件上传与阅读。可通过 [OPDS](#连接-opds-阅读器) 在其他阅读器浏览和下载原书
- 批量导入显示每个文件的传输进度。触发限流时暂停派发新文件，倒计时结束后自动恢复。临时故障最多自动重试两次，之后可查看失败原因并手动重试
- 自动解析 `EPUB`、`MOBI`、`AZW3`、`PDF` 书名与作者（`EPUB`、`MOBI`、`AZW3` 同时提取内嵌封面），支持单本/批量重新解析元数据
- 重新解析默认仅补全缺失信息，也可更新自动解析的字段或强制覆盖。批量任务在后台运行，可以查看进度、取消和仅重试失败项。批量分类、删除或重新解析每次最多选择 500 本
- 支持自定义封面上传、拖拽与移除，支持收藏、手动标记阅读状态，按分类、阅读状态和收藏筛选书架
- 在「编辑信息」中设置系列、序号和多个标签。可按系列顺序浏览，也可组合筛选系列和标签
- 书架搜索框的「搜全文」可以跨书搜索正文，点击摘录直接跳转。每页最多显示 8 本匹配书籍，每本最多展示 5 处命中
- 在书架右上角菜单打开「阅读统计」。只统计前台阅读，页面失焦或 2 分钟无操作后暂停，按阅读设备的当地日期汇总
- 在正式版通过 HTTPS 或 localhost 打开，点击书籍菜单的「保存到本机」，可选整本、连续章节或 PDF、CBZ 页码。断网后从 `/shelf` 打开已保存的内容，联网后自动同步阅读进度。语音合成、搜索和编辑批注需要联网
- 书架右上角的「离线书库」显示本机占用空间，可检查更新和移除副本。离线书籍保存在当前浏览器，退出登录、登录状态失效或清除站点数据后需要重新保存。请仅在受信任的个人设备上使用
- 支持目录跳转、书内全文搜索（`⌘/Ctrl + F`）、快捷抽屉（`T`/`B`/`S`）和多次返回原位。在「更多阅读操作 → 阅读历史」查看或清空本浏览器中本书最近的 50 个位置
- 选中正文即可划线、高亮或写批注。在书签面板中回到原文，编辑备注、删除记录，或导出和复制 Markdown。扫描版 PDF 需要有可选取的文字
- 自动保存阅读进度，支持多设备续读与断网暂存。遇到进度冲突时，点击「选择阅读位置」决定保留本机位置或使用服务器位置
- 服务端按需解析与渲染（纯 Go 解析 EPUB/MOBI/AZW3，WebAssembly PDFium 按页渲染 PDF），浏览器无需下载整本书即可秒开阅读
- 个人书库，可通过环境变量设置全局访问密码
- 移动端和桌面端都可用的阅读界面
- 朗读面板标明语音服务，书架菜单的「备份与隐私」显示最近校验通过的备份时间、失败原因和语音缓存清理入口

### 朗读与数据处理

默认启用朗读。打开面板时会请求音色和预热连接，点击播放后，服务器将朗读及预读的正文片段、音色和语速等设置发送到语音服务。默认使用微软在线语音服务。只想在本机阅读时，可在启动前设置 `TTS_ENABLED=false`，重启后朗读入口、语音请求和预热都会停用。

- 服务端优先使用 `TTS_CUSTOM_ENDPOINT`，其次是完整配置的 Azure 语音服务。自建服务示例为 `TTS_CUSTOM_ENDPOINT=http://speech:9000/tts`，其中 `speech` 是同一 Docker 网络内的服务名。服务需接受 SSML POST 并按请求格式返回音频。可额外设置 `TTS_CUSTOM_VOICES_ENDPOINT` 提供兼容音色列表。
- 「清理语音缓存」会删除当前浏览器和共享服务器上的缓存音频及时间标记。其他浏览器可分别清理。外部服务的数据处理由对应服务提供方管理。
- 离线书籍由当前浏览器保存，在「离线书库」中管理。开启 `METRICS_ENABLED` 后，客户端还会上报阅读器启动、交互和朗读耗时等指标。诊断端点仅供内网使用。

### 连接 OPDS 阅读器

1. 打开书架右上角菜单，选择「连接 OPDS」，复制书库地址。在其他设备上使用时，请使用该设备能访问的域名。
2. 在支持 OPDS 1.2 的客户端添加此地址（站点根路径下的 `/opds`）。设置了 `ACCESS_PASSWORD` 时，选择 HTTP Basic 认证，用户名填 `reader`，密码填书库访问密码。未设密码时，能访问该地址的人都能下载原书。
3. 按书名或作者搜索，选择书籍下载。客户端得到的是原文件，需支持相应格式。外部阅读进度和批注不会同步回 Z Reader。

公网连接请使用 HTTPS。反向代理需转发 `/opds` 及其子路径，保留 `Authorization` 和 `Host` 并转发原始协议。不要把密码放在地址里。目录支持分页和 OpenSearch，地址为 `/opds/opensearch.xml`。

### 阅读 CBZ 漫画

上传后以第一页为封面。若归档包含 `ComicInfo.xml`，书名和作者分别取自 `Title` 和 `Writer`，缺少书名时使用文件名。

将 JPEG、PNG、GIF 或 WebP 图片打包成未加密的 ZIP，使用 `.cbz` 扩展名上传。阅读器按路径中的数字自然排序，`2.jpg` 在 `10.jpg` 前。可缩放、翻页、连续滚动、添加页书签和离线保存。页面按需加载原图，不提供 OCR、文本重排、正文搜索或朗读。

## 技术栈

| 组件 | 技术 |
| --- | --- |
| 后端 | Go 1.26.12+, Gin, bbolt |
| 前端 | Vite, React 19, Tailwind CSS 4, Mantine |
| 阅读引擎 | 服务端按需渲染（`backend/bookrender` + 前端轻量 Shadow DOM / 分页渲染器） |

## 快速开始

### Docker

```bash
docker run -d \
  --name z-reader \
  -p 127.0.0.1:8080:8080 \
  -v z-reader-data:/app/data \
  -v z-reader-uploads:/app/uploads \
  ghcr.io/zuoban/z-reader:latest
```

启动后在 Docker 宿主机打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)，
或运行 `curl -fsS http://127.0.0.1:8080/readyz`。

容器将数据库、渲染及语音缓存和自动备份保存在 `/app/data`，原书保存在 `/app/uploads`。升级前请停服并复制这两个卷。v0.7.0 可以直接升级到 `ghcr.io/zuoban/z-reader:v0.9.0`。旧版 `.env` 若包含原生运行路径，请按新版 `.env.example` 注释路径变量，确保镜像使用上述目录。稳定版标签 `latest` 随正式版本更新，开发镜像使用 `main`。

默认直接进入书架。需要密码时，复制 `.env.example` 为 `.env` 并设置 `ACCESS_PASSWORD`。Docker 用户在创建容器时加上
`--env-file .env`，Compose 用户重新执行 `docker compose up -d`。更换密码后，已有设备需要重新解锁。
启用密码后，会话 Cookie 始终带有 `Secure` 标志。其他设备（包括局域网设备）请通过 HTTPS 登录，
本机开发可用 `http://localhost:8080`。浏览器若拒绝保存本机 HTTP 的安全 Cookie，请改用 HTTPS。

从多用户版本升级时，后端首次启动会把所有账号的书籍、书签和进度合并到同一个书库。同一本书保留最新的阅读进度。未设置密码时，能连接到服务的人都可以读取和修改书库。

### Docker Compose

```bash
git clone https://github.com/zuoban/z-reader.git
cd z-reader
cp .env.example .env

docker compose up -d
curl -fsS http://127.0.0.1:8080/readyz
```

镜像运行 Go 服务，在容器 `8080` 同源提供页面、静态资源和 `/api/*`。Compose 默认只发布到宿主机
`127.0.0.1:8080`。公网部署使用已有的外部反向代理，负责 HTTPS（PWA 需要安全上下文）、压缩和 HSTS。
宿主机上的代理可直连回环地址，容器化代理通过共享 Docker 网络访问 `http://z-reader:8080`。
公网代理保留 `Host` 并转发原始请求协议，指标与 pprof 仅供内网访问。
详见运维手册的[外部代理配置](docs/operations-runbook.md#外部反向代理)和[升级步骤](docs/operations-runbook.md#升级与回滚)。

### 本地开发

环境要求：

- Go 1.26.12+
- Node.js 22.13+（用于前端开发、构建和测试）
- npm

安装与启动：

```bash
cp .env.example .env
cd frontend && npm install && cd ..

# 同时启动前端和后端
make dev
```

如需分别单独启动，可运行 `make dev-backend` 或 `make dev-frontend`。

前端运行在 [http://localhost:3000](http://localhost:3000)，Vite 将 `/api/*`、`/opds` 及其子路径转发给 Go。
`make dev` 按进程环境、`backend/.env`、根目录 `.env` 的顺序读取 `APP_PORT`，默认使用 `8080`。
如果端口已被占用，启动器会打印并使用另一个可用的 `127.0.0.1` 端口，同时更新 Vite 的代理目标。
如需代理到自行启动的后端，可通过 `DEV_API_URL` 配合 `make dev-frontend`。

本地运行生产构建可用 `make build-production` 和 `make run`，然后访问 `http://localhost:8080`。
Go 直接提供 `frontend/dist` 里的静态文件和 API，启动时只需要二进制和构建产物。
`make build` 单独编译 Go，无需安装前端依赖。

## 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `APP_PORT` | 后端监听端口，Compose 容器内固定为 `8080` | `8080` |
| `Z_READER_HOST_PORT` | Compose 发布到宿主机的端口 | `8080` |
| `Z_READER_BIND_ADDRESS` | Compose 发布端口绑定的宿主机地址 | `127.0.0.1` |
| `UPLOAD_DIR` | 图书存储目录 | `./uploads` |
| `DB_PATH` | 数据库路径 | `./data.db` |
| `RENDER_CACHE_DIR` | 服务端章节/页面渲染磁盘缓存目录 | `<DB_PATH 同目录>/render-cache` |
| `RENDER_CACHE_MAX_BYTES` | 服务端渲染缓存最大字节数（LRU 淘汰） | `536870912` |
| `MAX_UPLOAD_BYTES` | 单个上传文件最大字节数 | `268435456` |
| `MAX_REQUEST_BODY_BYTES` | 非文件请求体最大字节数 | `1048576` |
| `ALLOWED_ORIGINS` | 允许访问后端的前端来源，逗号分隔 | 开发：`localhost`/本机 IP（`:3000`/`APP_PORT`）；`GIN_MODE=release`：`localhost`/`127.0.0.1`/私网 IP（`APP_PORT`） |
| `ACCESS_PASSWORD` | 全局访问密码，留空即可直接访问 | 空 |
| `TRUSTED_PROXIES` | 可信反向代理 IP/CIDR，用于判断转发来源和客户端 IP | `127.0.0.1,::1` |
| `FRONTEND_DIR` | Go 提供的 Vite 构建目录 | 空（仅 API），Docker 为 `/app/frontend` |
| `DEV_API_URL` | Vite 开发代理的 Go 地址 | `http://127.0.0.1:<APP_PORT>` |
| `DEV_ALLOWED_HOSTS` | 额外允许的 Vite 开发主机名，逗号分隔 | 空 |
| `TTS_ENABLED` | 启用语音合成、音色和预热 | `true` |
| `TTS_CACHE_DIR` | TTS 磁盘缓存目录 | `./data/tts-cache` |
| `TTS_CACHE_MAX_BYTES` | TTS 缓存最大字节数 | `67108864` |
| `TTS_CACHE_MAX_ITEMS` | TTS 缓存最大条目数 | `4096`，Compose 和示例配置为 `128` |
| `TTS_CACHE_TTL_SECONDS` | TTS 缓存保留秒数 | `604800`，Compose 和示例配置为 `86400` |
| `TTS_MAX_CONCURRENCY` | TTS 合成请求最大并发数 | `3` |
| `TTS_MAX_QUEUED` | TTS 等待队列最大请求数 | `12` |
| `TTS_QUEUE_WAIT_SECONDS` | TTS 请求最大排队秒数 | `30` |
| `METRICS_ENABLED` | 是否启用 Prometheus 格式的 `/metrics`（仅供内网采集） | `false` |
| `PPROF_ENABLED` | 是否启用 Go pprof 性能诊断端点（仅受信任内网短时启用） | `false` |
| `BACKUP_DIR` | 自动备份目录 | `./backups`，Docker 为 `/app/data/backups` |
| `BACKUP_INTERVAL_HOURS` | 自动备份间隔；设为 `0` 可关闭 | `12` |
| `BACKUP_RETENTION_DAYS` | 备份保留天数；设为 `0` 不自动清理 | `7` |
| `REPAIR_VOLUME_OWNERSHIP` | Docker 启动时是否修复旧数据卷属主 | `false` |
| `AZURE_TTS_KEY` / `AZURE_TTS_REGION` | 可选 Azure 语音服务密钥与区域 | 空 |
| `TTS_CUSTOM_ENDPOINT` / `TTS_CUSTOM_API_KEY` / `TTS_CUSTOM_VOICES_ENDPOINT` | 可选自定义 TTS 合成与声线端点配置 | 空 |

说明：

- `RENDER_CACHE_DIR` 指向可写的独立目录。缓存目录本身若是符号链接，服务会跳过磁盘缓存。
  渲染缓存升级到 v6 后，首次访问会按需重建。旧版可识别的缓存仍计入容量，原书和阅读进度不受影响。
- 启动时若没有周期内的已校验备份，立即备份；否则只等剩余时间。创建或校验失败会在 5 分钟后重试，连续失败逐次加倍，最长等 1 小时。已发布备份不会因清理旧副本失败而重做。
- 备份包含主数据库、会话数据库、上传文件和 SHA-256 清单；请将已校验的备份同步到异地存储。已有部署显式设置的备份间隔不会随升级改变。
- 可用 `z-reader backup-sync` 将最新快照同步到已挂载的独立卷，使用 `z-reader restore-drill` 隔离恢复并检查登录、阅读数据和正文。默认不外发数据，详见[定时任务和演练报告](docs/operations-runbook.md#定时同步与隔离演练)。
- 原生 `restore-backup` 支持 Linux、macOS 和 Windows。Windows 建议使用本地 NTFS 卷，运行账户需要有权创建符号链接。其他平台会在创建恢复目录或文件前拒绝恢复。
  恢复前先停止服务，并把当前 `data.db`、`data.db.sessions` 和 `uploads/` 移至安全位置。
  本地开发可运行 `cd backend && go run ./cmd/restore-backup --dir <备份目录>`；Compose 部署可使用
  `cd backend && go run ./cmd/restore-backup --dir <备份目录> --db ../data/data.db --uploads ../uploads`。
  该命令会先校验备份，首次恢复要求目标均不存在。若恢复进程中断，保持服务停止并用原参数重试，详见[恢复运维手册](docs/operations-runbook.md#恢复进程中断后重试)。恢复后需要重新登录。启动服务后访问 `/readyz`，收到 `{"status":"ready"}` 才算恢复完成。
- `/healthz` 是存活探针，`/readyz` 会检查数据库与上传目录；启用 `METRICS_ENABLED=true` 后可在内网采集 `/metrics`。
- `PPROF_ENABLED=true` 只应在短时性能排障时启用。pprof 端点没有应用认证，公网代理应拒绝
  `/debug/pprof` 及其子路径。采集方法见[性能基线](docs/performance-baseline.md#后端按需-pprof-排障)。
- Prometheus、Grafana dashboard 与告警建议见 [`docs/observability.md`](docs/observability.md)；指标端点默认不对公网暴露。
- 部署、升级、回滚、备份恢复和常见故障的可执行步骤见
  [`docs/operations-runbook.md`](docs/operations-runbook.md)。
- 面向个人/家庭部署的初始恢复目标是：RPO 不超过 24 小时、RTO 不超过 30 分钟。每月用异地备份完成一次上述恢复，并记录耗时和问题；实际部署后可据此调整目标。
- 语音服务凭据仅在服务器配置，提交前请确认环境文件和本机书库数据已被 Git 忽略。

## 第三方声明

- 镜像中的 `/app/licenses/` 包含项目、Go、Go 依赖（含 go-pdfium 与 wazero）和 [PDFium](docker/LICENSE-PDFium.txt) 的许可文本及相关声明。
- 前端构建会在 `dist/third-party-licenses.txt` 中生成打包依赖的许可清单。Crimson Text、Noto Serif SC 和 LXGW WenKai TC 随附 SIL Open Font License 1.1，见 [fonts](frontend/public/fonts/)。

## 常用命令

```bash
# 后端测试
cd backend && go test ./...

# 后端核心模块覆盖率基线（backup / bookrender / config / handlers / internal/* / middleware / services / storage / telemetry）
cd backend && go test ./backup ./bookrender ./config ./handlers ./internal/epubzip ./internal/singleflight ./middleware ./services ./storage ./telemetry -coverprofile=coverage.out
cd backend && go run ./cmd/check-coverage --profile coverage.out --baseline coverage-baseline.json

# 书库性能基准（固定 1,000 / 10,000 本数据集；约 1–2 分钟）
cd backend && go test ./storage -run '^$' -bench '^BenchmarkLibrary' -benchmem -benchtime=100x -count=1

# 容器启动、健康检查与持久化卷替换 smoke test（先构建镜像）
docker build -t z-reader:ci .
bash docker/smoke-test.sh z-reader:ci

# 已运行实例的 HTTP 核心链路压测（参数和完整示例见 docs/performance-baseline.md）
# 结果与运行环境见 docs/performance-baseline.md

# 前端检查
cd frontend && npm run lint
cd frontend && npm run test:coverage:check
cd frontend && npm run build
cd frontend && npm run test:js-budget
# Web Vitals / CLS 回归（Playwright）：cd frontend && npm run test:e2e:perf

# Docker 构建
docker build -t z-reader .
```

覆盖率基线只应在测试范围有意调整、且 PR 说明原因时更新：

```bash
cd backend && go run ./cmd/check-coverage --profile coverage.out --baseline coverage-baseline.json --write
cd frontend && npm run test:coverage:baseline
```

不得通过降低基线来掩盖未覆盖的新增或变更逻辑。

## 项目结构

```text
z-reader/
├── backend/
├── frontend/
├── docker/
├── uploads/
├── Dockerfile
├── docker-compose.yml
└── README.md
```

## CI

- `CI`（`.github/workflows/ci.yml`）
  - `main` 推送（含仅文档改动）运行前后端基础检查和容器冒烟；代码改动同时运行 `reader-smoke`。发布标签运行完整检查。对应检查在同一提交的 CI 运行中全部通过后，才会发布镜像。
  - **Backend**：`go test` / `go vet` / govulncheck，以及覆盖率和备份恢复检查。
  - **Frontend**：lint、build、Vitest unit；发布标签／手动重检运行覆盖率、功能 E2E（含搜索／批量）、生产性能（含 JS 预算）和 Linux 视觉回归。PR 通过 `reader-smoke` 间接执行 JS 预算。
  - **Docker**：验证 Compose 配置，构建并冒烟测试容器。发布时构建 `linux/amd64` 和 `linux/arm64` 镜像并推送到 GHCR，附带 SBOM 和 provenance attestation。
  - PR 按改动路径运行后端、前端及容器检查，无镜像发布权限。容器相关路径包括 Dockerfile、Compose 配置和 CI／发布工作流。
  - 涉及前后端的 PR 还会运行 `cd frontend && npm run test:reader:smoke`，通过真实 Go 后端验证续读、元数据刷新和旧版 EPUB 位置恢复。
  - 手动运行 CI 默认只做检查。要发布，请选择 `main` 或符合 `vMAJOR.MINOR.PATCH` 格式的发布标签并启用 `publish_image`。这会强制运行完整检查，即使关闭了 `run_heavy_checks`。支持预发布后缀，具体边界见[发布检查清单](docs/release-checklist.md)。
  - 视觉基线按平台分目录：`linux/`（CI 门禁）与 `darwin/`（本机 macOS 可选）。更新 Linux 基线可运行 `cd frontend && npm run test:visual:update:linux`（需 Docker）。
- `CodeQL`（`.github/workflows/codeql.yml`）
  - 分析 Go 与 TypeScript/JavaScript 代码；在 PR、主分支变更及每周定时运行
- `Dependabot`（`.github/dependabot.yml`）
  - 每月检查 GitHub Actions、Docker、Go modules 与 npm 依赖更新。

## 参与贡献

开源协作约定见：

- [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [架构说明](docs/architecture.md) 与 [架构决策记录](docs/adr/README.md)
- [支持矩阵](docs/support-matrix.md)
- [发布检查清单](docs/release-checklist.md)

## 许可证

本项目使用 [MIT License](LICENSE)。
