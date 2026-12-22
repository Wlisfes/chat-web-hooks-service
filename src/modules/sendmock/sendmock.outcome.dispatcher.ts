import { BadRequestException, Injectable } from '@nestjs/common'
import { type SendmockChannel, type SendmockChannelOutcome, type SendmockChannelWriter } from '@/modules/sendmock/sendmock.channel'
import { SendmockStatusService } from '@/modules/sendmock/sendmock.status'

/**
 * 验签后的通道分发器。当前仅注册短信写入器，邮件和 WhatsApp 后续各自实现写入器并在此登记，
 * 不支持的通道明确拒绝且不写短信表。
 */
@Injectable()
export class SendmockOutcomeDispatcher {
    private readonly writers: ReadonlyMap<SendmockChannel, SendmockChannelWriter>

    constructor(smsStatusService: SendmockStatusService) {
        this.writers = new Map<SendmockChannel, SendmockChannelWriter>([[smsStatusService.channel, smsStatusService]])
    }

    public async apply(outcome: SendmockChannelOutcome): Promise<'processed' | 'ignored'> {
        const writer = this.writers.get(outcome.channel)
        if (!writer) {
            throw new BadRequestException(`SendMock 暂未接入 ${outcome.channel} 通道的回调写回，当前仅支持短信`)
        }
        return await writer.apply(outcome)
    }
}
