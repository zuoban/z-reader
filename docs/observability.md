# 可观测性与告警

Z Reader 内置低基数、Prometheus 兼容的指标，不需要引入额外 SDK。默认不公开指标；仅在
受信任的内网监控网络中启用。

## 启用指标

在 Compose 部署的 `.env` 中设置：

```dotenv
METRICS_ENABLED=true
```

运行 `docker compose up -d` 应用配置。指标、pprof 和应用共用 Go 的 `8080` 监听端口。
Compose 默认只发布到宿主机 `127.0.0.1:8080`。内网采集器可以直接访问
`http://z-reader:8080/metrics`，宿主机上的采集器可以访问 `http://127.0.0.1:8080/metrics`。
公网代理应拦截 `/metrics`、`/debug/pprof` 及其子路径。配置与验证步骤见[运维手册](operations-runbook.md#外部反向代理)。

## Prometheus 与 Grafana

仓库提供了以下可直接复用的资产：

- [`observability/prometheus.yml`](../observability/prometheus.yml)：15 秒抓取配置。
- [`observability/alerts.yml`](../observability/alerts.yml) 包含服务可用性、延迟、阅读失败、
  进度冲突、缓存淘汰、任务积压、TTS 和备份告警。
- [`observability/grafana-dashboard.json`](../observability/grafana-dashboard.json)：可在 Grafana
  的 **Dashboards → New → Import** 导入的总览 dashboard。

Prometheus 必须加入与 `z-reader` 相同的 Docker 网络，或将 `z-reader:8080` 替换为你的内部
服务地址。配置中的 `rule_files` 假定 `alerts.yml` 与 `prometheus.yml` 被挂载到同一目录。
导入 dashboard 时选择你的 Prometheus 数据源即可。
总览按实例展示章节渲染、PDFium 等待、TTS 首次播放的 P50、P95、P99，以及正文搜索、
缓存命中与淘汰、进度冲突、未完成任务和阅读器打开失败率。更新后可在配置目录运行
`promtool check rules alerts.yml` 和 `promtool check config prometheus.yml` 检查配置。

## 指标范围

HTTP 指标以请求方法、路由模板和状态码聚合，不包含用户、书名、查询词、文件名或书籍 ID。
操作直方图目前覆盖：

- `book_search`
- `book_preview`
- `book_reparse`
- `book_upload_write`
- `cover_thumbnail`
- `progress_save`
- `chapter_render` 记录单章渲染引擎调用，包含磁盘缓存命中和渲染失败。参数校验、
  HTTP 304 与网络响应传输不计入。
- `pdfium_wait` 记录获取 PDFium 实例的时间，包括取消和超时，不包含初始化池、
  搜索并发限制和打开文档的时间。
- `book_content_search` 从单书查询参数通过校验到请求结束，包含排队、流式写出和取消。
  `library_content_search` 单独统计通过并发限制后的书库正文搜索批次。
- `tts_first_audio` 记录下文所述的浏览器首次播放耗时。
- `reader_ready`、`reader_interaction`、`reader_long_task` 分别记录阅读器就绪耗时、
  交互事件延迟和长任务时长。Grafana 按实例展示最近 30 分钟的 P50、P95、P99。
  这些客户端数据不参与服务端慢操作告警。

`z_reader_operation_duration_seconds` 用秒计时，输出 `_bucket`、`_sum` 和 `_count`。
有限桶从 1 毫秒到 180 秒。分位数由桶估算，流量少时请同时看样本数。没有读写或打开
样本时，相关比例面板无数据。

### 阅读、缓存与任务指标

- `z_reader_render_cache_requests_total` 按磁盘缓存查询计数，含批量搜索读取。`result` 为 `hit` 或 `miss`。
  无法读取或校验失败计为未命中，禁用缓存时不计数。一次请求可能多次查缓存。
  `z_reader_render_cache_evictions_total` 仅计容量超限时成功移除的文件，手动清理和删书不计入。
- `z_reader_progress_writes_total` 的 `result` 只有 `success`、`conflict`。冲突率为版本冲突数
  除以成功与冲突之和，含仅创建时发生的冲突，排除无效请求、书籍不存在和存储错误。
- `z_reader_task_backlog` 以书为单位，含正在执行的工作。`queue` 为 `preview` 或 `reparse`。
  `preview` 覆盖已入队的预览任务及溢出队列，重启恢复扫描尚未入队的书不计入。
  `reparse` 在抓取时读取当前批量更新任务中未提交结果的数量，取消或结束后归零。
  若任务记录读取失败，该次抓取省略 `reparse` 样本。

### 浏览器上报

仅 `METRICS_ENABLED=true` 时，登录和访问验证成功响应带 `X-Reader-Metrics: 1`，
并注册受书库访问控制保护的 `POST /api/client-metrics`。代理应保留此响应头。
接口按客户端 IP 每分钟限 60 次，接受不超过 128 字节的 `application/json`，
每次提交以下对象之一，成功返回 204。耗时均为 0 到 180000 的整数毫秒，服务端换算为秒。

- `{"reader_open":true}` 或 `{"reader_open":false}` 计入 `z_reader_reader_opens_total`，
  `result` 为 `success` 或 `failure`。初始页面或章节就绪算成功，初始化显示错误算失败，
  离开页面导致的中止不计入，手动重试另计一次。失败率为失败次数除以两种结果的总数。
- `{"reader_ready_ms":628}` 从阅读路由提交到首次初始化成功，包含路由提交后等待的模块加载时间，
  不含应用启动到路由提交之前的耗时。首次失败后的重试只统计打开结果。
- `{"reader_interaction_ms":64}` 取浏览器 Event Timing 中有交互 ID 的事件从发生到下次绘制的
  时长，观察阈值为 16 毫秒。该分布只代表采样事件，不能当作页面级 INP。
- `{"reader_long_task_ms":83}` 取浏览器 Long Tasks API 报告的主线程长任务时长（至少 50 毫秒）。
  交互和长任务只在支持对应 API 的阅读页面采集，页面隐藏时跳过，每类每 30 秒至多上报首个
  符合条件的样本，样本数不能直接用于推算事件总量。
- `{"tts_first_audio_ms":350}` 记录首次播放耗时。
  从启动朗读会话（提取正文之前）到当前音源首次触发非静音、音量非零的 `playing` 事件，
  每次会话最多一条。该事件无法确认扬声器实际发声。未播放、超出范围的样本不计入。

浏览器不附带来源页面、书籍标识、文本、语音设置或错误详情。离线时跳过，发送失败不重试。
旧客户端、未加载阅读器的页面和网络故障可能造成缺样。客户端上报只用于趋势分析。

### 服务端 TTS、备份与限流

当 TTS 首次被实际使用后，还会输出以下指标；单独访问 `/metrics` 不会初始化 TTS，
也不会创建音频缓存目录：

- `z_reader_tts_active_syntheses`：正在合成的请求数。
- `z_reader_tts_queue_depth`：等待合成槽位的请求数（不含正在合成的请求）。
- `z_reader_tts_concurrency_limit` 与 `z_reader_tts_queue_capacity`：当前配置的并发与排队上限。
- `z_reader_tts_cache_requests_total{layer,result}`：缓存查询次数。`layer` 固定为 `memory`、
  `disk`，`result` 固定为 `hit`、`miss`。内存命中时不查询磁盘；并发合并的调用各自记录缓存查询。
- `z_reader_tts_requests_total{result}`：已完成的调用次数，包括缓存命中和等待共享合成的调用。
  `result` 固定为 `success`、`failure`、`cancelled`、`busy`；超时、上游限流与服务错误计入
  `failure`，本地队列拒绝计入 `busy`，调用方取消计入 `cancelled`。
- `z_reader_tts_queue_wait_seconds`：每份实际合成任务等待槽位的耗时直方图，包括队列拒绝、
  排队超时与取消；缓存命中和加入已有任务的调用不产生新的样本。
- `z_reader_tts_synthesis_duration_seconds`：获取槽位后到合成结束的耗时直方图，包含凭证端点
  获取、刷新和上游响应，排除排队与缓存读写。共享合成只记录一个样本，成功与失败均记录。

两个 TTS 直方图均输出 `_bucket`、`_sum` 和 `_count`，秒数桶上界固定为
`0.01, 0.05, 0.1, 0.5, 1, 2.5, 5, 10, 30, 55, +Inf`。所有计数和直方图更新均同步保护。
标签不包含文本、SSML、缓存键、声音名称、输出格式、用户、凭证或上游响应正文。


`/metrics` 始终输出以下 backup 指标（未启用自动备份时 `z_reader_backup_enabled` 为 `0`）；它们只记录聚合状态，不包含备份路径或错误详情：

- `z_reader_backup_enabled`、`z_reader_backup_interval_seconds`：是否启用及其配置间隔。
- `z_reader_backup_attempts_total`、`z_reader_backup_failures_total`：已完成尝试与失败次数（停机取消中的备份不计入失败）。
- `z_reader_backup_last_success_timestamp_seconds`、`z_reader_backup_last_duration_seconds`：最近一次
  已校验备份的开始时间与耗时；重试失败不刷新时间戳。启动时从磁盘上已校验副本的创建时间初始化，忽略未来时间戳。

限流拒绝会输出 `z_reader_rate_limit_rejections_total`，其中 `scope` 为 `client_ip`。
它不包含真实 IP 或用户标识；如需定位具体接口，请结合 HTTP 指标中的 429 路由聚合。

以下 PromQL 可直接用于排障：

```promql
# 某个操作的五分钟 p95
histogram_quantile(
  0.95,
  sum by (operation, le) (
    rate(z_reader_operation_duration_seconds_bucket[5m])
  )
)

# 五分钟服务端错误比例，分子与分母均排除健康检查、就绪探测和采集请求
(sum(rate(z_reader_http_requests_total{status=~"5..",path!~"/metrics|/healthz|/readyz"}[5m])) or vector(0))
/
clamp_min(sum(rate(z_reader_http_requests_total{path!~"/metrics|/healthz|/readyz"}[5m])), 0.001)
```

```promql
# 最近一次已校验备份所覆盖的数据距今多少秒
time() - z_reader_backup_last_success_timestamp_seconds
```

```promql
# 五分钟内按限流策略分组的拒绝速率
sum by (scope) (rate(z_reader_rate_limit_rejections_total[5m]))
```


## TTS 时限与错误契约

每份共享合成任务从进入队列前开始使用同一个 **55 秒**工作时限，覆盖排队、凭证端点等待与
刷新、认证重试以及上游音频读取。默认排队时限为 30 秒，凭证端点每次刷新最多 10 秒，两者均
受剩余工作时限约束。前端单次请求使用 **65 秒**时限，为后端返回明确错误留出余量。
缓存命中直接返回；缓存写入不属于上游合成耗时统计。

相同 SSML 与输出格式共享一次合成。一个调用取消仅退出自身等待；最后一个调用取消时立即
取消上游工作并移除合并记录，使立即重试能够启动新任务。凭证刷新同样共享，但每个等待者
独立响应自己的取消信号，首个调用的取消不会影响其他调用。

`/api/tts` 与 `/api/ssml` 保持音频成功响应及 JSON 的 `error` 字段，合成错误还返回有限的
`code` 字段：

| HTTP 状态 | `code` | 含义与处理 |
| --- | --- | --- |
| 400 / 422 | `invalid_ssml` | 上游拒绝语音内容格式，可尝试一次纯文本回退；不刷新凭证。 |
| 429 | `rate_limited` / `busy` | 上游限流或本地队列繁忙，按 `Retry-After` 延迟重试。 |
| 503 | `authentication` | 上游 401/403 在一次凭证刷新后仍失败，稍后重试；不代表用户登录失效。 |
| 502 / 503 / 504 | `unavailable` | 上游、凭证端点或网络暂时不可用，使用退避重试。 |
| 504 | `deadline` | 工作时限或网络超时，使用退避重试。 |

调用方已断开时不会尝试写回错误。服务内部取消错误使用 `cancelled`（503）。参数缺失、
请求体过大等输入校验保留原有 400/413 响应，不附 `invalid_ssml`，也不应触发纯文本回退。
上游凭证端点自身的 400/422 映射为 502，避免把服务端错误误认为用户 SSML 错误。

`Retry-After` 仅接受有效的非负秒数或 HTTP 日期，统一输出秒数并限制为最多 300 秒；上游
429 缺失或返回无效值时使用 30 秒，本地繁忙同样使用 30 秒。不会将任意上游头、响应正文、
令牌或 URL 透传给调用方。日志仅记录合成内容的散列键、字节数、格式和安全错误分类；内存
及私有目录中的磁盘缓存包含音频本身，应按书籍内容的隐私要求保护和清理。监控指标均为进程
生命周期内的聚合值，进程重启后重置。

## 运行告警与外部采集器

备份与 TTS 使用应用指标；就绪状态和磁盘空间则应由相应基础设施采集器负责：

| 风险 | 推荐信号 | 建议阈值 |
| --- | --- | --- |
| 就绪失败 | Blackbox exporter 采集 `/readyz` 的 `probe_success` | 连续 5 分钟失败，紧急 |
| 备份失败 | `increase(z_reader_backup_failures_total[1h])` | 任意一次失败，紧急 |
| 备份超期 | 已校验备份的年龄超过「配置间隔加 1 小时」与「24 小时 RPO」中的较小值 | 持续 15 分钟，警告；禁用自动备份时不触发 |
| 数据盘空间不足 | Node exporter 的 `node_filesystem_avail_bytes / node_filesystem_size_bytes` | 少于 10%，警告；少于 5%，紧急 |
| TTS 过载 | `z_reader_tts_queue_depth / z_reader_tts_queue_capacity` | 超过 80% 持续 5 分钟，警告 |
| 章节渲染、PDFium 等常规操作慢 | 5 分钟至少 10 次 | P95 超过 1 秒持续 10 分钟 |
| 单书正文搜索慢 | 15 分钟至少 5 次 | P95 超过 10 秒持续 5 分钟 |
| TTS 首次播放慢 | 30 分钟至少 10 次 | P95 超过 5 秒持续 5 分钟 |
| 阅读器打开失败 | 30 分钟至少 10 次打开 | 失败率超过 10% 持续 5 分钟 |
| 进度冲突 | 15 分钟至少 20 次写入 | 冲突率超过 10% 持续 5 分钟 |
| 后台任务积压 | 每个队列的未完成书籍数 | 超过 32 本持续 15 分钟 |
| 渲染缓存频繁淘汰 | 15 分钟至少淘汰 100 个文件 | 未命中率超过 80% 持续 15 分钟 |

备份超期规则只检查本机副本，不代表异地复制已经完成。若有意采用超过 24 小时的备份间隔和恢复目标，请同步调整告警规则与 Grafana 阈值。

告警应发送到你能实际响应的渠道。个人部署通常只需一个即时通知渠道；不要为单人项目配置
无人值守的多级值班流程。处理告警时记录时间、影响、根因和修复，作为每月可靠性复盘的输入。
