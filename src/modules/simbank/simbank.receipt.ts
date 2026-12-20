/** 回执写回与计费发布共用的有界并发上限；与 RabbitMQ prefetch 对齐，避免无限堆积。 */
export const RECEIPT_CONCURRENCY_MIN = 1
export const RECEIPT_CONCURRENCY_MAX = 64
export const RECEIPT_DEFAULT_CONCURRENCY = 16

/**
 * 并发度取自 Nacos `rabbitmq.prefetch`：prefetch=1 即回到旧的逐条串行行为，便于一键回退。
 * 共享包 RabbitmqService 用同一个值控制未确认消息数，两者一致才不会让消息在消费者进程内排队。
 */
export function resolveReceiptConcurrency(prefetch: unknown): number {
    const configured = Number(prefetch)
    if (!Number.isFinite(configured)) return RECEIPT_DEFAULT_CONCURRENCY
    return Math.max(RECEIPT_CONCURRENCY_MIN, Math.min(RECEIPT_CONCURRENCY_MAX, Math.floor(configured)))
}

/** 有界并发执行器：超过上限的任务排队等待，单个任务失败不影响其他任务。 */
export class ReceiptConcurrencyLimiter {
    private active = 0
    private readonly waiting: Array<() => void> = []

    constructor(public readonly limit: number) {}

    public get running(): number {
        return this.active
    }

    public get pending(): number {
        return this.waiting.length
    }

    public run<T>(work: () => Promise<T>): Promise<T> {
        if (this.active >= this.limit) {
            return new Promise<T>((resolve, reject) => {
                this.waiting.push(() => {
                    void this.execute(work).then(resolve, reject)
                })
            })
        }
        return this.execute(work)
    }

    private async execute<T>(work: () => Promise<T>): Promise<T> {
        this.active += 1
        try {
            return await work()
        } finally {
            this.active -= 1
            const next = this.waiting.shift()
            if (next) next()
        }
    }
}
