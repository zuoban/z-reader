# NAS 目录自动导入

适用于源码构建和 `main` 镜像。v0.9.0 用户需升级到包含此功能的构建。默认关闭。

## 用 Compose 接入只读目录

将 NAS 共享目录挂载到 Docker 主机，例如 `/volume1/books`。确认容器进程有目录遍历和文件读取权限。在仓库根目录创建 `compose.import.yaml`。

```yaml
services:
  z-reader:
    image: z-reader:nas
    volumes:
      - type: bind
        source: /volume1/books
        target: /library-inbox
        read_only: true
        bind:
          create_host_path: false
    environment:
      IMPORT_DIR: /library-inbox
      IMPORT_INTERVAL_SECONDS: "300"
```

```sh
docker compose -f docker-compose.yml -f compose.import.yaml up -d --build
docker compose -f docker-compose.yml -f compose.import.yaml logs -f z-reader
```

原生部署可直接在服务环境中指定 `IMPORT_DIR=/volume1/books`。间隔单位为秒，范围 1 到 86400，默认 300。将源目录与 uploads、数据和备份目录分开。每本书在 uploads 中占用一份独立空间。

## 确认导入结果

1. 放入一本 EPUB，先用临时扩展名复制，完成后再改为正式文件名。支持 EPUB、MOBI、AZW3、PDF、CBZ，包括子目录和大写扩展名。
2. 服务启动时扫描一次，每轮结束后等待指定间隔。同一文件连续两次扫描的大小、修改时间和文件标识一致才会导入。日志中 `Library import scan` 的 `waiting` 表示等待稳定，`added` 表示已入库，刷新书架即可查看。
3. 同一本书换名再放一份，`duplicates` 应增加。判重与网页上传共用内容哈希。未改动的成功项在本次运行中跳过，服务重启后重新检查。若要永久移除一本书，先将其移出监控目录，再从书架删除。
4. `failed` 表示无法读取、超出 `MAX_UPLOAD_BYTES`、格式异常或写入失败等，修复后会自动重试。挂载短时中断会在下一轮重试。程序跳过隐藏项、符号链接和上传目录，日志只记录计数。

导入仅复制文件，源文件由 NAS 管理。移动或删除源文件会保留已导入的副本。修改内容会按新书处理。移除 `IMPORT_DIR` 后重启即可停用。
