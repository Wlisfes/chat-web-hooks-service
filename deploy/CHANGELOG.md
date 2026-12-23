# Hooks 部署变更记录

## 2026-12-23：限制容器 CPU 与内存

- 影响机器：`chat-home-server`，Compose 项目 `chat-web-service`。
- 关联版本：仅部署配置变更，业务镜像和 `package.json` 版本不变。
- 变更内容：`deploy/compose.yml` 为 `chat-web-hooks-service` 增加 `mem_limit: 512m`、`memswap_limit: 512m`、`cpus: '0.50'`，限制容器 CPU 和内存峰值，并将交换空间上限与物理内存上限设为一致。
- 机器侧操作：已同步 `/opt/chat-web-hooks-service/compose.yml`，并通过 `docker update` 将相同限制即时应用到运行中的容器，无需重启或重建。
- GitHub Actions 同步：更新 `.github/workflows/deployment-files.b64` 中的 `compose.yml` 快照，确保流水线发布同一组资源限制。
- 验证命令：`docker inspect chat-web-hooks-service` 的 `HostConfig.NanoCpus`、`Memory`、`MemorySwap` 与 Compose 一致；容器健康状态为 `healthy`，`/health/live` 返回 200。
- 回滚方法：删除上述三项资源限制并同步部署目录，执行 `docker compose -f /opt/chat-web-hooks-service/compose.yml up -d --no-deps` 重建容器。

## 2026-12-22：区分 SendMock 通用事件与原生状态回调

- 变更内容：同一公开回调入口识别 SendMock 通用事件信封并确认忽略，不再把事件当作字段缺失的状态回执；原生状态回执保留验签、写回与计费逻辑，校验失败合并为一条说明。
- 机器侧操作：删除 SendMock 中向同一入口发送通用事件的旧规则及对应端点，原生每消息状态回调不受影响。
- 验证命令：`yarn format:check`、`yarn test`；分别向入口发送有效原生回执与通用事件信封，确认前者处理、后者返回 `ignored: true` 且不产生字段校验错误。

## 2026-12-22：改为处理 SendMock 原生短信回调

- 变更内容：移除旧设备回执队列、Observe 接收接口和 Skyline 操作日志消费。Hooks 验签 SendMock 回调后直接写回 SRM 发送状态，成功或送达时写计费发件箱，失败不扣费；回调写回与状态迁移使用 `msgId`、`msgKeyId` 和条件更新保证幂等。
- 机器侧操作：镜像升级后检查 Nacos `sendmock.sms_metadata_secret` 已配置；`bootstrap-nacos-config.cjs` 会幂等补充网关 `/api/hooks` 路由和回调公开路径。旧配置节点与队列权限不自动删除，确认没有旧实例使用后可手工清理。
- 验证命令：`yarn format:check`、`yarn test`；部署后检查 `/health`，并用有效签名的 SendMock 短信验证回调尝试、SRM 发送状态及计费发件箱。
- 回滚方法：回退 Hooks 与 Dispatch 镜像，并恢复旧实例依赖的网关路由、RabbitMQ 队列和 Nacos 配置；新版本已写回的发送记录及发件箱保留。

## 2026-11-19：消费操作日志并写入 Skyline 库

- 变更内容：Hooks 订阅 `chat.skyline.logger`，把操作日志写入 `tb_skyline_logger`。Nacos 增加 `database.chat-web-skyline`，从 Skyline 配置复制，Hooks 不建表。
- 机器侧操作：部署脚本发现 Hooks 配置缺少该节点时自动补齐；已有节点不覆盖。
- 回滚方法：回退 Hooks 镜像。日志队列会积压，不回写已有日志。

## 2026-10-28：回执接口改为 /observe/simbank/webhook

- 变更内容：回执模块改名为 simbank，接口路径从 `POST /observe/receipt` 改为 `POST /observe/simbank/webhook`，旧路径移除。
- 机器侧操作：部署 Hooks 前后把 Observe Nacos `hooks.url` 改为 `http://chat-web-hooks-service:5110/observe/simbank/webhook`，修改后立即生效。切换间隙推送失败的回执由 Observe 退避重试，重试用完由 Dispatch 回执超时检查补偿。
- 回滚方法：回退 Hooks 镜像，并把 Nacos `hooks.url` 改回 `/observe/receipt`。

## 2026-10-28：新增回执接收服务

- 影响机器：`chat-home-server`。
- 变更内容：新增 `chat-web-hooks-service` 容器，HTTP `5110`。接收 Observe 发送回执，校验签名、去重后发布到 RabbitMQ `/chat-sms` 的 `chat.sms.simbank.webhook` 队列，由 Dispatch 写回发送记录。
- 机器侧操作：创建 Nacos `chat-web-hooks-service.yaml`（`server.port`、`simbank.secret`、`gateway`、`rabbitmq`）；Observe Nacos 增加 `hooks` 节点。
- 验证命令：`yarn test`；部署后容器 `/health` 返回 200，Observe 发送后日志出现 `回执已转发`。
- 回滚方法：停止 Hooks 容器；Observe 推送失败只记录告警，Dispatch 回执超时检查按短信ID查询补偿。

### 本机部署网络边界

- GitHub 托管任务负责源码检出、验证、镜像构建和部署文件编码，构建状态保留在 GitHub Actions。
- `chat-home-server` 自托管部署任务禁止使用 `actions/checkout`，也不得从 `codeload.github.com` 下载源码或 Action。
- 本机部署任务只接收 GitHub 构建任务输出的镜像引用和部署文件内容，然后从 GHCR 拉取镜像并执行本机 Docker 部署。
- 本机任务权限固定为 `contents: none`、`packages: read`，避免 Actions 为读取仓库隐式准备源码。
