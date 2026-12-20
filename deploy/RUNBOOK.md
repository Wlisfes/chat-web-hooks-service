# Hooks 服务运行手册

## 运行基线

| 项目                   | 基线                                                     |
| ---------------------- | -------------------------------------------------------- |
| 容器                   | `chat-web-hooks-service`                                 |
| HTTP 端口              | `5110`（主机只绑定 `127.0.0.1`；Observe 经 Docker 网络访问） |
| Nacos Data ID / 服务名 | `chat-web-hooks-service.yaml` / `chat-web-hooks-service` |
| RabbitMQ               | 虚拟主机 `/chat-sms`，发布到 `chat.sms.simbank.webhook.exchange`   |
| 数据库                 | `chat-web-srm` 写回执；`chat-web-skyline` 写操作日志，不建表 |
| 部署目录               | `/opt/chat-web-hooks-service`                            |

## 职责

Observe 发送完成后推送回执，Hooks 不校验签名，按 `msgId:sendStatus` 去重后发布到 `chat.sms.simbank.webhook` 队列，再由本服务按 `rabbitmq.prefetch` 有界并发写回 `chat-web-srm` 的发送记录与计费发件箱。发布失败返回 503，Observe 按退避间隔重试。

## 首次部署前准备

1. 在 GitHub 创建仓库 `Wlisfes/chat-web-hooks-service`，注册带 `chat-home-server` 标签的自托管 Runner，创建 `production-home` 环境。
2. 部署主机已存在外部网络 `chat-web-infrastructure`，以及 Finance 或 Gateway 的 `.env` 可供继承 Nacos 连接参数。
3. 首次部署前在 Nacos 手工创建 `chat-web-hooks-service.yaml`，或由 `bootstrap-nacos-config.cjs` 从 `chat-web-dispatch-service.yaml` 复制 `gateway`、`rabbitmq` 自动生成（`simbank.secret` 取环境变量 `HOOKS_SIMBANK_SECRET`，未提供时随机生成）。
4. Observe Nacos 增加 `hooks.url: http://chat-web-hooks-service:5110/observe/simbank/webhook`、`hooks.secret`（与 Hooks `simbank.secret` 相同）。

## 验证

```sh
docker exec chat-web-hooks-service node -e "require('http').get('http://127.0.0.1:5110/health', r => process.exit(r.statusCode === 200 ? 0 : 1))"
docker logs --tail 100 chat-web-hooks-service | grep '已订阅回执队列'
```

## 回执并发与压测

`rabbitmq.prefetch` 同时是共享包未确认消息上限与本服务写回并发上限（`ReceiptConcurrencyLimiter`，1–64，默认 16），计费发件箱按同值并发发布并连续 drain 到无待发事件。`bootstrap-nacos-config.cjs` 会幂等把已有配置的 prefetch 提升到 `HOOKS_PREFETCH`（默认 16），**改回 1 并重启 Hooks 即恢复逐条串行**，无需重新构建镜像。启动日志会打印 `RabbitMQ连接配置已解析 ... prefetch=N` 与 `已订阅回执队列 ... 并发上限=N`。

批量压测（200 条模拟短信，约 400 次回执）发现回执链路真正的瓶颈不在 Hooks 写库，而在 Observe 经网关推送时网关每次查 Nacos 实例列表导致 3 秒超时。把 Observe 的 `gateway.hooks.simbank` 改为直连 `http://chat-web-hooks-service:5110/simbank/webhook` 后，推送失败从 423 次降到 29 次，Hooks 入队失败 0，队列无积压；200 并发直压 Hooks 接口 p95 约 310ms。详见 Observe 服务 README「回执提交地址」。

排查顺序：先看 `docker logs chat-web-hooks-service` 有没有 `入队失败`，再看 RabbitMQ `chat.sms.simbank.webhook` 队列积压，最后看 Observe 的 `发送结果提交失败 / 送达回执推送失败` 是否超时。
