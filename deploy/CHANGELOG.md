# Hooks 部署变更记录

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
