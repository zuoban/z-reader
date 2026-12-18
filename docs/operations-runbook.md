# 部署与运维手册

本手册面向单人或家庭自部署。目标是在不增加值班、审批或额外平台的前提下，让部署、升级、
恢复和排障都有可复现的最小步骤。

## 运行边界

Compose 部署使用以下持久化目录；升级、重建容器和清理镜像时都必须保留它们：

| 路径 | 内容 | 处理原则 |
| --- | --- | --- |
| `./data/` → `/app/data` | 主数据库、会话数据库、自动备份、TTS 缓存（`tts-cache`）与渲染缓存（`render-cache`） | 不要用 `docker compose down -v` 或清理脚本删除 |
| `./uploads/` → `/app/uploads` | 原始图书（EPUB、PDF、MOBI、AZW3）与提取/上传的封面及缩略图 | 与 `data/` 一起备份和恢复 |

先确认 Compose 实际解析出的挂载和环境变量：

```bash
docker compose config
docker compose ps
```

## 首次部署与启动检查

```bash
git clone https://github.com/zuoban/z-reader.git
cd z-reader
cp .env.example .env
docker compose up -d --build

docker compose ps
curl --fail --show-error http://127.0.0.1:8080/healthz
curl --fail --show-error http://127.0.0.1:8080/readyz
```

`/healthz` 仅代表进程存活；`/readyz` 还会检查数据库和上传目录。生产探测应使用
`/readyz`。`/metrics` 只有设置 `METRICS_ENABLED=true` 才存在，且只应由内网采集器
访问；详细配置见[可观测性说明](observability.md)。

## 外部反向代理

容器内的 Go 服务监听 HTTP `8080`，Compose 默认只发布到宿主机 `127.0.0.1:8080`。
`Z_READER_HOST_PORT` 修改宿主机发布端口，`Z_READER_BIND_ADDRESS` 修改宿主机绑定地址。
宿主机上的反向代理使用回环绑定即可；应用和诊断端点共用此端口。

- 代理运行在 Docker 宿主机时，上游用 `http://127.0.0.1:8080`，或使用配置的宿主机端口。
- 代理运行在容器里时，将代理和 Compose 的 `z-reader` 服务加入同一个用户定义的 Docker 网络，
  上游用 `http://z-reader:8080`。跨 Compose 项目时，在各自配置中引用同一个已有的外部网络。
  使用 `docker run` 时用 `--network <网络名> --name z-reader` 加入共享网络，可省略 `-p`。

公网域名的 TLS 证书、HTTP 跳转 HTTPS、压缩和 HSTS 由外部代理负责。浏览器通过 HTTPS 访问，
使 PWA 的 Service Worker 可以运行。代理保留公网 `Host`，并覆盖客户端传入的转发头，例如将
`X-Forwarded-Host` 设为 `reader.example.com`、`X-Forwarded-Proto` 设为 `https`，再按可信代理链设置
`X-Forwarded-For`。`TRUSTED_PROXIES` 只填 Go 实际看到的可信代理对端 IP，或仅包含可信代理的专用
网段。即使代理连接宿主机回环端口，Go 在容器里也可能看到 Docker 网桥的网关地址。

在公网代理的通用转发规则之前，拒绝 `/metrics`、`/debug/pprof` 及 `/debug/pprof/` 下的路径，
例如直接返回 404。采集器从受信任的内网直连 Go，性能排障可从宿主机回环地址采集。

```bash
curl -fsS https://reader.example.com/readyz
curl -sS -o /dev/null -w '%{http_code}\n' https://reader.example.com/metrics
curl -sS -o /dev/null -w '%{http_code}\n' https://reader.example.com/debug/pprof
curl -sS -o /dev/null -w '%{http_code}\n' https://reader.example.com/debug/pprof/
curl -sS -o /dev/null -w '%{http_code}\n' https://reader.example.com/debug/pprof/heap
```

预期就绪探针返回 `{"status":"ready"}`，诊断路径均返回代理设置的拒绝状态。再通过公网域名验证登录和阅读。

## 备份与恢复演练

启动时先核验已有备份。最近的有效副本仍在 `BACKUP_INTERVAL_HOURS`（默认 12）内时，只等待剩余时间；没有有效副本、已到期或时间戳在未来时，立即备份。设为 `0` 禁用自动备份和重试。
Compose 下备份位于 `./data/backups/`，包含数据库、会话、书籍记录引用的原书和封面，以及 SHA-256 清单。

创建或校验失败后，从本次尝试结束算起，依次等 5、10、20、40、60 分钟重试；持续失败时保持每小时一次。查看失败日志的 `retry_in`，并检查磁盘空间和目录权限，不必重启服务。
只要已校验副本发布成功，退避就重置，以该次开始时间为起点恢复正常周期；即使清理旧副本失败也不重新备份。任务串行，耗时超过周期时跳过错过的时点，不追赶补跑。
每次升级前和每月至少一次，都应校验最近备份。校验会核对文件摘要，并确认数据库快照里的文件引用都有对应副本。
正常停机（`SIGINT`/`SIGTERM`）时，后端会在 10 秒超时内优雅结束在途 HTTP 请求，排空图书后台处理与 TTS 磁盘缓存写入后再关闭数据库；若此时有备份正在进行，会主动取消并记录 `Backup canceled during shutdown`（不计为备份失败）。

```bash
backup_dir="$(find data/backups -mindepth 1 -maxdepth 1 -type d -name 'backup-*' | sort | tail -n 1)"
test -n "$backup_dir"
(cd backend && go run ./cmd/verify-backup --dir "../$backup_dir")
```

将**已验证**的备份同步到异地存储，并保留至少一份不受本机磁盘故障影响的副本。同步失败、
校验失败或没有新备份时，先暂停升级和清理操作，保留现场并检查日志：

```bash
docker compose logs --tail=200 z-reader
```

每月在隔离主机或独立目录完成一次恢复演练：恢复到全新的、空的路径，启动一个隔离的
Z Reader 实例，访问 `/readyz`，重新登录后打开至少一本书。恢复会撤销备份中的旧会话。记录开始/结束时间、
备份时间、问题和处理结果；以 RPO 不超过 24 小时、RTO 不超过 30 分钟为初始目标。

### 恢复进程中断后重试

保持服务停止，用同一个备份目录和同一组 `--db`、`--uploads` 路径重跑原命令。重试会重新校验备份，
识别本次事务已发布的目标，并继续发布或完成清理。从首次运行到重试结束，保留备份、已生成的目标和
`.zreader-restore-*` 事务条目，避免其他程序移动或修改这些路径。三个目标逐个发布，首次恢复要求它们
均不存在。若恢复已完成并清理事务条目，
再次运行会报目标已存在，即使上次进程在输出成功提示前终止。

原生 `restore-backup` 支持 Linux、macOS 和 Windows。其他平台缺少本命令所需的独占发布实现，
会在创建恢复目录或文件前返回错误。目标卷需要支持符号链接、硬链接、独占重命名，以及数据库父目录的锁定。
数据库和上传目录可以位于不同挂载卷，暂存数据分别写在各自目标的父目录。`--uploads` 应指向挂载卷内
尚未创建的目录，已有的挂载点目录会受到目标冲突保护。

Windows 建议使用本地 NTFS 卷。恢复进程需要能够创建符号链接，可通过开发人员模式或给运行账户授予
创建符号链接的权限。数据库父目录中的 `.zreader-restore-lock` 是长期保留的文件。进程关闭句柄或退出时，
系统会释放锁。保留该文件，使后续恢复进程继续使用同一个锁。

该流程覆盖进程被杀或退出后，文件系统仍保留已完成操作的情形。宿主机掉电、内核崩溃及卷故障可能造成
缓存写入丢失或元数据回退，超出自动重试保障范围。遇到这类故障时，先校验备份，再使用新的空目标执行恢复。

### 每月演练清单

在**非生产**空目录或隔离主机上按顺序执行；不要覆盖正在使用的 `data/` / `uploads/`。

1. **取异地副本**：从本机磁盘以外的位置（另一台机器、对象存储、外置盘）复制最近一份
   `backup-*` 目录。若只有本机副本，先 `cp -R` 到隔离路径以模拟“脱离原卷”。
2. **校验**：
   ```bash
   (cd backend && go run ./cmd/verify-backup --dir "<offsite-or-isolated-backup-dir>")
   ```
3. **恢复到空目标**（示例路径可改）：
   ```bash
   mkdir -p /tmp/z-reader-drill/restored
   (cd backend && go run ./cmd/restore-backup \
     --dir "<offsite-or-isolated-backup-dir>" \
     --db /tmp/z-reader-drill/restored/data.db \
     --uploads /tmp/z-reader-drill/restored/uploads)
   ```
4. **启动隔离实例并探活**（Compose 示例：把挂载指到演练目录，或临时改端口）：
   ```bash
   curl --fail --show-error http://127.0.0.1:<drill-port>/readyz
   ```
5. **业务抽查**：登录后从书架打开至少一本已恢复图书，确认正文能加载并翻页。
6. **记录**下方表格：开始/结束、备份 `created_at`、RTO、问题与跟进。
7. **清理**：确认生产未被动后，删除演练目录与临时容器。

初始目标：

| 指标 | 目标 |
| --- | --- |
| RPO | ≤ 24 小时（最近已校验备份的年龄） |
| RTO | ≤ 30 分钟（从开始取副本到 `/readyz` 成功） |

### 恢复演练记录

新完成的演练追加一行；不要改写历史行。`范围` 写清是否包含完整 `/readyz` 与登录抽查。

| 日期 (UTC) | 操作者 | 备份 `created_at` | 异地/隔离来源 | 开始 | 结束 | RTO | 范围 | 结果 | 问题与跟进 |
| --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| 2026-07-27 | maintainer | 2026-07-26T21:04:26.135553Z | 本机 backup 复制到 `/tmp` 隔离目录 | 13:22:49Z | 13:22:50Z | 1s | CLI：`verify-backup` + `restore-backup`；14 个上传文件落盘 | 通过 | 未拉起 Compose `/readyz`；下次月度演练补完整探活与登录抽查 |

## 从备份恢复

恢复会拒绝覆盖已有数据库和上传目录。这是防止误覆盖的保护，不能绕过。以下示例适用于
Compose 部署，且必须在服务停止后执行：

```bash
docker compose down

timestamp="$(date +%Y%m%d-%H%M%S)"
mv data "data.before-restore-$timestamp"
mv uploads "uploads.before-restore-$timestamp"

backup_dir="data.before-restore-$timestamp/backups/<backup-name>"
(cd backend && go run ./cmd/restore-backup \
  --dir "../$backup_dir" \
  --db ../data/data.db \
  --uploads ../uploads)

docker compose up -d --build
curl --fail --show-error http://127.0.0.1:8080/readyz
```

只有最后一条命令成功，恢复才算完成。确认书库和登录正常前，不要删除
`data.before-restore-*` 与 `uploads.before-restore-*`；它们是最直接的回退点。

## 升级与回滚

每次升级前，先确认工作区没有意外修改、当前实例健康，并校验一份最新备份。探测当前实例时，
使用当前版本的入口地址。

```bash
git status --short
curl --fail --show-error http://127.0.0.1:8080/readyz
# 按“备份与恢复演练”校验最近的备份。
git rev-parse --short HEAD
```

从内置 Caddy 的旧镜像升级时，保留挂到 `/app/data` 和 `/app/uploads` 的现有目录或卷，
沿用原公网域名并把外部代理上游改为 Go 的 `8080`。旧 `CADDY_*` 变量可从 `.env` 移除。
新版不挂载旧证书和代理配置卷，原卷留在原处供旧版回滚。

记录当前提交或发布标签后，使用快进更新和 Compose 重建。不要在生产环境使用
`git reset --hard` 或强推来“修复”升级：

```bash
git pull --ff-only origin main
docker compose up -d --build --remove-orphans
docker compose ps
curl --fail --show-error http://127.0.0.1:8080/healthz
curl --fail --show-error http://127.0.0.1:8080/readyz
```

升级失败且尚未写入不兼容的数据时，可切回刚才记录的提交或正式版本标签，再重建容器。
同时恢复该版本对应的代理上游和环境变量。

```bash
docker compose down
git checkout <known-good-commit-or-tag>
docker compose up -d --build --remove-orphans
# 经恢复后的入口访问 /readyz。
```

如果数据库或上传内容已损坏，或者不确定版本兼容性，不要只回滚镜像；按“从备份恢复”恢复到
新的空目录，并保留故障目录供排查。

## 常见故障

| 现象 | 先做什么 | 后续处理 |
| --- | --- | --- |
| 容器不是 `healthy` | `docker compose logs --tail=200 z-reader` | 确认 `data/`、`uploads/` 可读写，修复配置后重启 |
| `/healthz` 成功但 `/readyz` 失败 | 查看同一段日志 | 检查数据库与上传目录；必要时从已验证备份恢复 |
| 没有新备份或备份校验失败 | 停止升级与清理 | 保留最近可用备份，检查磁盘和 `Failed to create verified backup` 日志 |
| 磁盘空间不足 | `df -h`，检查数据和 Docker 占用 | 确认异地备份可恢复后，再清理过期备份或无用镜像 |
| 响应慢或 5xx 增加 | 查看日志与[可观测性说明](observability.md) | 检查 `/readyz`、磁盘空间、TTS 限流和外部依赖 |
| HTTPS 证书异常 | 检查域名解析和外部代理的 HTTPS 监听 | 查看外部代理的证书续期和请求日志 |
| 公网登录失败，回环访问正常 | 检查 `Host`、`X-Forwarded-Host` 和 `X-Forwarded-Proto` | 核对 `TRUSTED_PROXIES` 是否匹配 Go 看到的对端地址 |

完成任何恢复、升级或故障处理后，记录影响范围、时间线、根因和下一步改进。这份简短记录会让
下次操作更快，也能作为每月可靠性复盘的输入。
