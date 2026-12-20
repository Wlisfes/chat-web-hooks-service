import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { RabbitmqService, SMS_SIMBANK_WEBHOOK_QUEUE } from '@wlisfes/chat-web-base-schema/rabbitmq'
import { type SimbankWebhookPayload } from '@wlisfes/chat-web-base-schema/observe'
import { ReceiptConcurrencyLimiter, resolveReceiptConcurrency } from '@/modules/simbank/simbank.receipt'
import { SimbankStatusService } from '@/modules/simbank/simbank.status'

/**
 * 回执消费者：HTTP 接口只负责入队，这里并发写回发送状态。
 * 并发度取自 Nacos `rabbitmq.prefetch`（共享包也用它控制未确认消息数），prefetch=1 即回到逐条串行。
 * 同一条短信的 success/delivered 可能并发到达，状态机靠 UPDATE 的条件状态与 MySQL 行锁保证结果一致。
 */
@Injectable()
export class SimbankWebhookConsumer implements OnApplicationBootstrap {
    private readonly logger = new Logger(SimbankWebhookConsumer.name)
    private readonly limiter: ReceiptConcurrencyLimiter

    constructor(
        private readonly rabbitmqService: RabbitmqService,
        private readonly statusService: SimbankStatusService,
        configService: ConfigService
    ) {
        this.limiter = new ReceiptConcurrencyLimiter(resolveReceiptConcurrency(configService.get('rabbitmq.prefetch')))
    }

    public async onApplicationBootstrap(): Promise<void> {
        await this.rabbitmqService.consume<SimbankWebhookPayload>(SMS_SIMBANK_WEBHOOK_QUEUE, async receipt => {
            return this.fetchWebhook(receipt)
        })
        this.logger.log(`已订阅回执队列，并发写回发送状态：${SMS_SIMBANK_WEBHOOK_QUEUE}，并发上限=${this.limiter.limit}`)
    }

    public async fetchWebhook(receipt: SimbankWebhookPayload): Promise<'ack'> {
        return await this.limiter.run(() => this.statusService.apply(receipt))
    }
}
