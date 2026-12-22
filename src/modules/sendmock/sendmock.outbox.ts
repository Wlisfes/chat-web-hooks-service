import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { DataSource, EntityManager, In, InjectDataSource } from '@wlisfes/chat-web-base-schema/database'
import {
    RabbitmqService,
    SMS_BILLING_EXCHANGE,
    SMS_SRM_USER_BILLING_ROUTING_KEY,
    type SrmUserBillingPayload
} from '@wlisfes/chat-web-base-schema/rabbitmq'
import { toOutboxRow } from '@/modules/sendmock/sendmock.billing'
import { resolveSendmockConcurrency, SendmockConcurrencyLimiter } from '@/modules/sendmock/sendmock.concurrency'
import * as SrmSchema from '@wlisfes/chat-web-base-schema/chat-web-srm-mysql'

const FLUSH_INTERVAL_MS = 10_000
const FLUSH_BATCH = 200
const FLUSH_MAX_ROUNDS = 10
const FLUSH_MAX_CONCURRENCY = 16
const ERROR_MAX_LENGTH = 512

/** 计费事件发件箱：和发送状态写在同一事务里，提交后发布。发布失败由定时补发，Finance 按 eventId 幂等。 */
@Injectable()
export class SendmockBillingOutbox implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(SendmockBillingOutbox.name)
    private readonly limiter: SendmockConcurrencyLimiter
    private timer?: NodeJS.Timeout
    private flushing?: Promise<void>
    private drainRequested = false

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly rabbitmqService: RabbitmqService,
        configService: ConfigService
    ) {
        this.limiter = new SendmockConcurrencyLimiter(
            Math.min(FLUSH_MAX_CONCURRENCY, resolveSendmockConcurrency(configService.get('rabbitmq.prefetch')))
        )
    }

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS)
        this.timer.unref()
    }

    public onApplicationShutdown(): void {
        if (this.timer) {
            clearInterval(this.timer)
        }
    }

    public async add(manager: EntityManager, billing: SrmUserBillingPayload | undefined): Promise<void> {
        if (!billing) {
            return
        }
        await manager
            .createQueryBuilder()
            .insert()
            .into(SrmSchema.TbSrmBillingOutbox)
            .values(toOutboxRow(billing))
            .orIgnore()
            .updateEntity(false)
            .execute()
    }

    /** 同一时刻只跑一轮 drain；期间到达的 flush 请求标记续跑，避免新写入的事件等下一个 10 秒。 */
    public async flush(): Promise<void> {
        if (this.flushing) {
            this.drainRequested = true
            return this.flushing
        }
        this.flushing = this.drain().finally(() => (this.flushing = undefined))
        return this.flushing
    }

    private async drain(): Promise<void> {
        for (let round = 0; round < FLUSH_MAX_ROUNDS; round += 1) {
            this.drainRequested = false
            const processed = await this.publishPending()
            if (processed === 0) {
                return
            }
            if (processed < FLUSH_BATCH && !this.drainRequested) {
                return
            }
        }
    }

    /** 返回本轮取到的行数，满批时由 drain 继续下一轮。 */
    private async publishPending(): Promise<number> {
        const repository = this.dataSource.getRepository(SrmSchema.TbSrmBillingOutbox)
        let rows: SrmSchema.TbSrmBillingOutbox[]
        try {
            rows = await repository.find({
                where: { status: SrmSchema.TbSrmBillingOutboxStatus.PENDING },
                order: { keyId: 'ASC' },
                take: FLUSH_BATCH
            })
        } catch (error) {
            this.logger.error(`读取计费事件发件箱失败：${error instanceof Error ? error.message : String(error)}`)
            return 0
        }
        const published: number[] = []
        await Promise.all(
            rows.map(row =>
                this.limiter.run(async () => {
                    try {
                        const billing = JSON.parse(row.payload) as SrmUserBillingPayload
                        await this.rabbitmqService.publish(SMS_BILLING_EXCHANGE, SMS_SRM_USER_BILLING_ROUTING_KEY, billing, {
                            messageId: row.eventId
                        })
                        published.push(row.keyId)
                    } catch (error) {
                        const message = (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX_LENGTH)
                        this.logger.warn(`计费事件发布失败，等待补发：eventId=${row.eventId}，原因=${message}`)
                        await repository
                            .update({ keyId: row.keyId }, { attempts: row.attempts + 1, lastError: message })
                            .catch(() => undefined)
                    }
                })
            )
        )
        if (published.length === 0) {
            return rows.length
        }
        await repository
            .update({ keyId: In(published) }, { status: SrmSchema.TbSrmBillingOutboxStatus.PUBLISHED, publishedTime: new Date() })
            .catch(error => this.logger.error(`标记计费事件已发布失败：${error instanceof Error ? error.message : String(error)}`))
        return rows.length
    }
}
