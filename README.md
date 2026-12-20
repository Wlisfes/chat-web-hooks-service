# chat-web-hooks-service

回执接收服务。接收 SIMBANK 设备和 Observe 的发送回执，去重后写入 RabbitMQ，再由本服务按 `rabbitmq.prefetch` 有界并发写回 SRM 发送状态，并带上供应商计费事件。对外接口是 `POST /simbank/webhook` 和 `POST /observe/simbank/webhook`，经网关前缀 `/api/observe` 访问。Hooks 连接 `chat-web-srm`，读写发送记录和计费发件箱，不建表。

操作日志也由本服务消费。各服务入口把日志发到 `/chat-sms` 的 `chat.skyline.logger` 队列，Hooks 解析菜单后写入 Skyline 库的 `tb_skyline_logger`。Nacos 需要额外配置 `database.chat-web-skyline`，Hooks 不建这张表。入库失败的消息进入 `chat.skyline.logger.dead`。

| 项目          | 生产（Docker）                | 本地开发                                  |
| ------------- | ----------------------------- | ----------------------------------------- |
| HTTP 端口     | `5110`                        | `5112`                                    |
| Nacos Data ID | `chat-web-hooks-service.yaml` | `chat-web-hooks-service-development.yaml` |
| RabbitMQ      | 虚拟主机 `/chat-sms`          | 同左                                      |

Nacos 配置：

```yaml
server:
  port: 5110
simbank:
  secret: "与 Observe hooks.secret 相同"
gateway: ... # 从现有服务复制
rabbitmq: ... # 从 Dispatch 复制，vhost 为 /chat-sms
```

## 回执写回并发

`rabbitmq.prefetch` 同时是共享包 `RabbitmqService` 的未确认消息上限和本服务写回并发度（`simbank.receipt.ts` 的 `ReceiptConcurrencyLimiter`，上限 64，默认 16）。计费事件发件箱也按同一值并发发布，满批时连续 drain 到无待发事件。部署脚本 `deploy/bootstrap-nacos-config.cjs` 会幂等把已有配置的 prefetch 提升到 `HOOKS_PREFETCH`（默认 16，范围 1–64）；**把它改回 1 即可恢复逐条串行写回**，无需重新构建镜像。

同一条短信的 `success`/`delivered` 可能并发到达，`SimbankStatusService` 仍靠 UPDATE 的条件状态与 MySQL 行锁保证状态机一致；计费事件 `eventId` 用 msgId，Charge 按短信只扣一次。

回执签名和回执结构定义在 `@wlisfes/chat-web-base-schema/observe`，回执队列拓扑定义在 `@wlisfes/chat-web-base-schema/rabbitmq`，Observe、Hooks、Dispatch 共用。

本地启动前复制 `.env.example` 为 `.env` 并填写 Nacos 连接信息，然后执行 `yarn dev`。生产部署详见 `deploy/RUNBOOK.md`。
