/** 与发送端签名字段一致的小写通道标识。 */
export enum SendmockChannel {
    Sms = 'sms',
    Email = 'email',
    WhatsApp = 'whatsapp'
}

export const SENDMOCK_CHANNELS: readonly SendmockChannel[] = Object.values(SendmockChannel)

export function isSendmockChannel(value: unknown): value is SendmockChannel {
    return typeof value === 'string' && SENDMOCK_CHANNELS.includes(value as SendmockChannel)
}

/** 通道写入器共享的回调结果；各通道只消费自己需要的业务字段。 */
export interface SendmockChannelOutcome {
    channel: SendmockChannel
    msgId: string
    msgKeyId: number
    status: string
    errorCode?: string | null
    errorMessage?: string | null
}

/** 不同通道独立写回自己的业务记录，通道之间不会串写。 */
export interface SendmockChannelWriter {
    readonly channel: SendmockChannel
    apply(outcome: SendmockChannelOutcome): Promise<'processed' | 'ignored'>
}
