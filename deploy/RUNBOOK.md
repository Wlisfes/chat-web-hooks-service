# Hooks 服务运行手册

## 运行基线

| 项目                   | 基线                                                               |
| ---------------------- | ------------------------------------------------------------------ |
| 容器                   | `chat-web-hooks-service`                                           |
| HTTP 端口              | `5110`（主机绑定 `127.0.0.1`，网关经 Docker 网络转发回调）        |
| Nacos Data ID / 服务名 | `chat-web-hooks-service.yaml` / `chat-web-hooks-service`           |
| RabbitMQ               | 虚拟主机 `/chat-sms`，仅发布成功计费事件                           |
| 数据库                 | `chat-web-srm`，读写发送记录和计费发件箱，不建表                   |
| 部署目录               | `/opt/chat-web-hooks-service`                                      |

## 职责与入口

SendMock 发送短信时通过 `status_callback` 指向 `POST /api/hooks/sendmock/sms/webhook`。网关去掉 `/api/hooks` 前缀后转发到 Hooks 的 `POST /sendmock/sms/webhook`；该路径不要求用户登录态，Hooks 对 `metadata.signature` 做 HMAC-SHA256 验签。Hooks 按原生回调状态直接写回发送记录，成功或送达时在同一事务写入计费发件箱，提交后发布到 RabbitMQ。失败不扣费，中间态只确认。SendMock 通用事件信封也会发送到这里时，只确认送达并返回 `ignored: true`，不验签、不写回；通用事件规则应停用，原生状态回执是唯一写回来源。Hooks 不再消费设备回执队列或操作日志队列，不再连接 Skyline 数据库。

## 配置与部署

1. Nacos 的 Hooks 配置需要 `server.port: 5110`、`gateway`、`rabbitmq`（vhost `/chat-sms`、整数 `prefetch`）、`database.chat-web-srm` 和 `sendmock.sms_metadata_secret`。
2. 已有配置缺少验签密钥时，`node deploy/bootstrap-nacos-config.cjs` 会生成 32 字节随机值并写回，已有非空值保持不变。发送端使用同一个密钥给 `metadata` 签名。
3. 同一脚本检查网关 `chat-web-gateway-service.yaml` 与开发配置，幂等登记 `/api/hooks` 到 `chat-web-hooks-service:5110`，并把 `/api/hooks/sendmock/sms/webhook` 加入公开路径。已有 `/api/hooks` 路由不覆盖。
4. 旧 Observe、回执队列和 Skyline 日志配置不再由新代码读取。脚本不删除已有 Nacos 节点、交换机或账号权限；确认旧服务下线后再单独清理，避免影响仍运行的旧实例。
5. 计费发件箱仍需 RabbitMQ，`/health` 只有数据库与 RabbitMQ 都就绪才返回 `UP`。`rabbitmq.prefetch` 只限制发件箱并发发布数，范围 1 到 64。

## 验证

```sh
docker exec chat-web-hooks-service node -e "require('http').get('http://127.0.0.1:5110/health', r => process.exit(r.statusCode === 200 ? 0 : 1))"
docker logs --tail 100 chat-web-hooks-service
```

发送一条带有效 `status_callback` 和签名 `metadata` 的 SendMock 短信后，可依次检查日志中的 `验签通过`、`短信已送达` 或 `短信发送失败`，再核对 SRM 发送记录与计费发件箱。排查顺序如下：

1. SendMock 消息详情的回调尝试：确认目标 URL、HTTP 状态码和响应正文。`401` 查双方密钥及签名元数据，`400` 查签名内的业务标识，`503` 查 Hooks 验签配置，`500` 查 Hooks 数据库日志。
2. Hooks 日志：签名通过但记录未更新时，核对 `msgId`、`msgKeyId` 与 SRM 原始记录，并确认当前状态是否允许迁移；失败回调重复到达不会覆盖终态。
3. 计费：成功或送达后查 `tb_srm_billing_outbox` 的 `status`、`attempts`、`last_error`。记录仍为待发布时查 Hooks 的 RabbitMQ 连接与日志；已发布而下游未处理时按 `eventId` 到 Finance 侧核对幂等消费。
