# chat-web-hooks-service

SendMock 原生短信回调处理服务。`POST /sendmock/sms/webhook` 经网关公开为 `POST /api/hooks/sendmock/sms/webhook`，SendMock 在发送时传入的 `status_callback` 指向该地址。Hooks 校验发送端写入 `metadata.signature` 的 HMAC-SHA256 签名，按回调终态写回 SRM 发送记录，并在同一数据库事务写入计费发件箱；计费事件继续通过 RabbitMQ 发布，由 Finance 按 `eventId` 幂等消费。

## 通道扩展边界

签名 metadata 的 `channel` 决定验签后的写入器，当前只登记 `sms`。缺少该字段的旧短信发送端继续按 `sms` 兼容；非法值返回 `400`。`email` 和 `whatsapp` 是预留通道标识，在对应写入器接入前返回 `400`，不会写入短信表或计费发件箱。新增通道需要实现 `SendmockChannelWriter`、登记到 `SendmockOutcomeDispatcher`，并提供该供应商真实回调格式的解析与验签入口。短信原生回调入口 `/sendmock/sms/webhook` 保持不变。

## 回调处理

发送端把消息业务标识一起签名。实际业务写回只读取签名保护的 `msgId` 和 `msgKeyId`，并要求二者有效。`msgId` 必须是非空字符串且不超过 128 个字符，`msgKeyId` 必须是正整数。

| SendMock 状态        | SRM 发送状态 | 允许的源状态               | 计费                   |
| -------------------- | ------------ | -------------------------- | ---------------------- |
| `queued`、`sent` 等  | 不更新       | 不限                       | 否                     |
| `success`            | `success`    | `submitted`                | 预付、后付均写成功事件 |
| `delivered`          | `delivered`  | `submitted`、`success`     | 预付、后付均写成功事件 |
| `failed`             | `failed`     | `submitted`                | 否                     |
| `undelivered`        | `failed`     | `submitted`                | 否                     |

更新条件同时匹配 `keyId`、`msgId` 与合法源状态，因此重复回调、失败后迟到的成功回调都不会覆盖终态或重复写计费发件箱。`error_code` 缺省时按状态使用 `SUCCESS`、`DELIVERED` 或 `FAILED`，`error_code` 和 `error_message` 分别截断到 32 和 512 个字符。中间状态、重复或乱序回调仍返回 `200 {"accepted": true}`，避免 SendMock 无意义重试。

验签失败返回 `401`，签名有效但缺少业务标识返回 `400`，数据库写入失败返回 `500` 让 SendMock 重试。密钥在 Nacos 的 `sendmock.sms_metadata_secret` 中，发送端与 Hooks 使用同一个值，不从 `.env` 或镜像传入。验签规则由 `@wlisfes/chat-web-base-schema/utils` 的 `signSendmockMetadata`、`verifySendmockMetadata` 提供。

```ts
import { signSendmockMetadata } from '@wlisfes/chat-web-base-schema/utils'

const metadata = signSendmockMetadata({ msgId: '123456', msgKeyId: 789 }, metadataSecret)
// POST /api/v1/sms 的请求体同时包含短信字段、status_callback 和 metadata。
```

## 计费发件箱

只有产生成功或送达状态变更的事务会插入 `tb_srm_billing_outbox`，失败不扣费。发件箱每 10 秒扫描待发布事件，提交后也会立即尝试发布。`rabbitmq.prefetch` 仅用于限制发件箱并发发布数，范围 1 到 64，默认 16。发布失败记录次数和错误，等待下一轮补发。Hooks 不再消费设备回执或操作日志队列，也不再读取 Skyline 数据库。

## 运行配置

| 项目          | 生产（Docker）                | 本地开发                                  |
| ------------- | ----------------------------- | ----------------------------------------- |
| HTTP 端口     | `5110`                        | `5112`                                    |
| Nacos Data ID | `chat-web-hooks-service.yaml` | `chat-web-hooks-service-development.yaml` |
| RabbitMQ      | 虚拟主机 `/chat-sms`          | 同左                                      |

Nacos 必须包含 `gateway`、`rabbitmq`（`/chat-sms` 与整数 `prefetch`）、`database.chat-web-srm` 和至少 32 个字符的 `sendmock.sms_metadata_secret`。部署脚本 `deploy/bootstrap-nacos-config.cjs` 可在已有配置缺少验签密钥时生成并写回，已有值保持不变；它还会在网关登记 `/api/hooks` 路由和 SendMock 回调公开路径。旧的 Observe 路由、Skyline 配置和队列账号权限不再被新代码使用，可在确认没有旧消费者后另行清理。

本地先复制 `.env.example` 为 `.env` 并填写 Nacos 连接参数，再执行 `yarn dev`。部署与排障见 `deploy/RUNBOOK.md`。
