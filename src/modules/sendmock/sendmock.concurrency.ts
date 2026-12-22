const DEFAULT_MAX_CONCURRENCY = 16

/** 回调由 SendMock 直接推送，计费发件箱发布使用有限并发，避免一次性占满连接。 */
export class SendmockConcurrencyLimiter {
    private activeCount = 0
    private readonly waiters: Array<() => void> = []

    constructor(private readonly maxConcurrent: number) {}

    public async run<T>(task: () => Promise<T>): Promise<T> {
        if (this.activeCount < this.maxConcurrent) {
            this.activeCount += 1
        } else {
            await new Promise<void>(resolve => this.waiters.push(resolve))
        }
        try {
            return await task()
        } finally {
            const next = this.waiters.shift()
            if (next) {
                next()
            } else {
                this.activeCount -= 1
            }
        }
    }
}

/** rabbitmq.prefetch 沿用现有配置，只用于限制计费发件箱的并发发布数。 */
export function resolveSendmockConcurrency(value: unknown): number {
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return DEFAULT_MAX_CONCURRENCY
    }
    return Math.max(1, Math.min(64, parsed))
}
