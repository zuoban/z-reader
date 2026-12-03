# ADR-0004：Go 提供同源应用，外部代理负责公网入口

- 状态：Accepted
- 取代：[ADR-0002](0002-caddy-as-the-public-gateway.md)

## 背景

Vite 将前端构建为静态资源，Go 可以在同一个 HTTP 监听端口提供前端页面与 API。公网部署可复用宿主机或容器网络中已有的反向代理。

## 决策

生产镜像运行 Go 服务，在 HTTP `8080` 提供静态 SPA、API 和健康探针。Compose 默认发布到宿主机 `127.0.0.1:8080`。开发时由 Vite 将同源 API 请求代理到 Go。

外部反向代理负责公网 HTTPS、HSTS 和压缩，保留公网 `Host` 并设置转发协议和主机头。`TRUSTED_PROXIES` 仅信任 Go 实际看到的代理对端 IP 或只包含可信代理的专用网段。具体配置见[运维手册](../operations-runbook.md#外部反向代理)。

## 后果

- 浏览器继续使用同源页面与 API。公网证书和 HTTP 到 HTTPS 跳转由外部代理管理。
- `/metrics` 和 `/debug/pprof/` 默认关闭，与应用共用 Go 监听端口。启用后通过回环地址或受信任的内网访问，公网代理拦截诊断路径及其子路径。
