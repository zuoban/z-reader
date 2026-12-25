# 架构说明

Z Reader 是面向个人和家庭书架的单体、自部署应用。设计重点是让一台主机即可获得可靠的
阅读、同步、备份与恢复能力；它不是多租户 SaaS，也不支持多节点同时写入同一个书库。

## 系统全景

```mermaid
flowchart LR
    browser["浏览器 / PWA"]
    proxy["外部反向代理\n公网 HTTPS、HSTS、压缩"]
    backend["Go + Gin\n静态 SPA、认证、书库、阅读进度、TTS"]
    database["bbolt\ndata.db + data.db.sessions"]
    uploads["持久化文件\n上传图书、封面"]
    cache["本地缓存\ntts-cache + render-cache"]
    backups["已校验备份\n数据库、会话、上传文件"]
    tts["可选外部 TTS 服务"]
    monitoring["内网 Prometheus\n可选 /metrics"]

    browser -->|"页面、静态资源、/api/*"| proxy --> backend
    backend --> database
    backend --> uploads
    backend --> cache
    backend --> backups
    backend --> tts
    monitoring -.->|"/metrics，显式启用"| backend
```

Go 在容器内的 HTTP `8080` 同源提供 Vite 构建的静态 SPA、`/api/*`、`/healthz` 和 `/readyz`。
Compose 默认只发布到宿主机 `127.0.0.1:8080`。公网部署由外部代理终止 TLS，经宿主机回环端口
或共享 Docker 网络请求 Go。转发头与 `TRUSTED_PROXIES` 的设置见[运维手册](operations-runbook.md#外部反向代理)。

## 组件职责与边界

| 组件 | 负责什么 | 不负责什么 |
| --- | --- | --- |
| 浏览器与 PWA | 按需阅读、离线副本和待同步的进度与时长 | 仅显式保存时持久化所选渲染内容，不直接访问数据库或上传目录 |
| Go + Gin | 静态 SPA、OPDS、认证、授权、书籍、服务端渲染与缓存（EPUB/MOBI/AZW3/PDF/CBZ）、书内搜索、进度、书签、上传、备份、健康检查 | TLS 终止、长期对象存储或多节点协调 |
| bbolt 与上传目录 | 书库元数据、会话、进度及原始文件的持久化 | 多主复制或跨节点共享写入 |
| 外部反向代理 | HTTPS、HSTS、压缩、转发公网 Host 与请求协议、拦截诊断路径 | 用户认证或数据存储 |
| Prometheus 等外部采集器 | 内网指标、磁盘和就绪探测 | 改变应用行为或保存用户数据 |

公网流量通过外部代理进入，Go 对数据库和上传目录有写权限。指标和 pprof 默认关闭，启用时只供
内网访问，公网代理应在转发前拦截相应路径。外部 TTS 服务是可选依赖，应用不会在仓库或镜像中包含可用凭据。

## 数据与一致性

- `data.db` 保存个人书库的书籍、书签、阅读进度和索引。`data.db.sessions` 单独保存访问会话。
- `uploads/` 保存电子书与封面；TTS 缓存位于数据卷中。
- bbolt 迁移在服务启动时按版本顺序执行。一个部署只有一个应用写入者；不要把同一数据目录
  挂载到多个运行中的实例。
- 阅读进度保存支持乐观并发控制：客户端可提交上次更新时间，冲突时服务端返回当前进度。
- 自动备份使用在线数据库快照、上传文件副本和 SHA-256 清单；备份发布前校验，恢复只写入
  不存在的目标，防止覆盖仍需排查的数据。
  `backup-sync` 从已发布快照向独立卷复制，`restore-drill` 只在临时目录启动隔离实例。两项任务由外部调度，不阻塞本地备份。
- 书内和跨书搜索共用按内容版本隔离的内存索引，预算为 16 MiB。首次扫描完成后按章节记录字符组合，
  后续搜索跳过确定无命中的章节，候选章节仍逐字匹配。预算外的章节保留原扫描路径。

数据恢复和升级步骤见[部署与运维手册](operations-runbook.md)。

## 请求路径

### 登录与授权

1. 浏览器通过 `GET /api/auth/verify` 检查访问状态。`ACCESS_PASSWORD` 为空时直接进入书库。
2. 设置了密码时，浏览器通过 `POST /api/login` 提交访问密码。验证成功后，Go 创建七天有效的
   会话，并通过带有 `Secure`、`HttpOnly` 和 `SameSite=Lax` 标志的 Cookie 返回会话标识。
   跨设备登录需要 HTTPS，反向代理与 Go 之间可以使用 HTTP。
3. 书库 API 的中间件根据当前访问密码和会话标识查询会话。浏览器自动携带 Cookie，
   API 客户端也可以通过 `Authorization` 请求头携带会话标识。
4. `POST /api/logout` 撤销当前会话。修改访问密码并重启后，原会话失效。
5. `/opds` 目录、OpenSearch、封面和原书下载独立使用 HTTP Basic 认证。设置访问密码时用户名为 `reader`，密码与书库一致，不签发或依赖浏览器会话。OPDS 客户端仅有读取权限。

### 书架、阅读与进度

1. 所有设备访问同一份书架、书签和阅读进度。升级旧数据库时，各账号的数据会合并到这个书库。
2. 上传会校验文件格式和大小，先把原始文件与初始记录持久化，再通过后台队列异步提取
   `EPUB`、`MOBI`、`AZW3`、`PDF` 的书名与作者（以及 `EPUB`、`MOBI`、`AZW3` 的内嵌封面）；
   支持自定义封面上传与移除（`POST`/`DELETE /api/books/:id/cover`）。
   单本重新解析 `POST /api/books/:id/reparse?mode=missing` 和批量任务均支持 `missing`（默认仅补缺）、
   `auto`（更新自动解析字段）和 `force`（强制覆盖）。旧记录中来源不明的已有内容默认保留。
   `POST /api/books/batch/reparse` 接收 `ids`、`mode` 并返回 HTTP 202 和任务信息。
   `GET /api/books/batch/reparse` 查询最近任务，追加 `/:jobID` 可按 ID 查询。
   `POST /api/books/batch/reparse/:jobID/cancel` 取消未完成项。服务重启后继续未完成的任务，
   客户端可把失败项 `failed_ids` 单独重新提交。
3. 书签保存位置、选区、划线样式和批注，支持编辑备注（`PATCH /api/books/:id/bookmarks/:bookmarkID`）与删除，
   并在客户端按需导出或复制为 Markdown。每本书最近的 50 个阅读位置只保存在当前浏览器，退出登录时清除。
4. 书籍解析、章节/PDF 页渲染与书内全文搜索均在 Go 服务端按需执行并写入有界 LRU 磁盘缓存（`RENDER_CACHE_DIR`），浏览器只加载当前阅读所需章节/页面，无需下载整本书。
5. 书架和阅读器恢复联网后按原版本同步离线进度。每个标签页独立维护已确认的进度版本。
   用户可主动保存正文及其图片、字体、PDF 或 CBZ 页面。每次保存使用独立缓存，全部完成后才替换旧副本，
   公共页面缓存不含私有数据。退出登录或认证过期时清理副本。
   若出现版本冲突，阅读器保留当前位置，等待读者选择本机或服务器位置。
   浏览器禁用存储时仍能在线同步，关闭标签页后无法恢复未同步的数据。
6. 进度写入更新进度时间索引和书架排序索引。性能基准和 HTTP 压测命令见
   [性能基线](performance-baseline.md)。

## 运行与可观测性

- `/healthz` 表示 HTTP 进程存活；`/readyz` 额外检查数据库和上传目录，部署探测应使用
  后者。
- 结构化日志带请求 ID，HTTP 指标仅使用方法、路由模板和状态码等低基数标签。
- `METRICS_ENABLED=true` 才会开放 Prometheus 格式的 `/metrics`，并应只通过内网采集。
  备份失败、磁盘余量和外部就绪探测由日志、Node Exporter 与 Blackbox Exporter 等工具负责。
- CI 校验 Compose 配置。容器 smoke test 直接访问 Go，检查 SPA、静态资源、API、探针、诊断开关和容器替换后的卷持久性。镜像健康检查验证就绪端点、登录页及其 Vite 入口脚本。

Prometheus、Grafana 和告警建议见[可观测性说明](observability.md)。

## 扩展边界

当前支持的扩展方式是**纵向扩展**：为单个实例提供更快的 CPU、更多内存和足够的本地磁盘，
并依据性能基线定位问题。bbolt 的单写事务和本地上传目录使主动—主动部署、不共享存储的
多实例部署不在支持范围内。需要高可用、多区域或跨主机存储时，应先设计独立的数据库、
对象存储、会话和备份恢复架构，而不是直接复制当前容器。
