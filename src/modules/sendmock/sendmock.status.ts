import { Injectable, Logger } from '@nestjs/common'
import { DataSource, InjectDataSource } from '@wlisfes/chat-web-base-schema/database'
import { createSrmUserBilling } from '@/modules/sendmock/sendmock.billing'
import { SendmockChannel, type SendmockChannelOutcome, type SendmockChannelWriter } from '@/modules/sendmock/sendmock.channel'
import { SendmockBillingOutbox } from '@/modules/sendmock/sendmock.outbox'
import * as SrmSchema from '@wlisfes/chat-web-base-schema/chat-web-srm-mysql'

const STATUS_MESSAGE_MAX_LENGTH = 512
const BILLING_SELECT = {
    keyId: true,
    msgId: true,
    userKeyId: true,
    simbankKeyId: true,
    portKeyId: true,
    payMode: true,
    segments: true,
    cost: true
} as const

const CALLBACK_SEND_STATUS = {
    success: SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS,
    failed: SrmSchema.TbSrmSimbankMessageSendStatus.FAILED,
    undelivered: SrmSchema.TbSrmSimbankMessageSendStatus.FAILED,
    delivered: SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED
} as const

type CallbackSendStatus = keyof typeof CALLBACK_SEND_STATUS

/**
 * 按 SendMock 原生状态回调写回发送记录。
 * queued、sent 等中间态只确认不更新；delivered 可由 submitted 或 success 推进，失败为终态不可被送达覆盖。
 * success、delivered 在同一事务写计费发件箱，失败不扣费；msgId 与 keyId 同时匹配保证不会误写其他短信。
 */
@Injectable()
export class SendmockStatusService implements SendmockChannelWriter {
    public readonly channel = SendmockChannel.Sms
    private readonly logger = new Logger(SendmockStatusService.name)

    constructor(
        @InjectDataSource() private readonly dataSource: DataSource,
        private readonly billingOutbox: SendmockBillingOutbox
    ) {}

    public async apply(outcome: SendmockChannelOutcome): Promise<'processed' | 'ignored'> {
        const status = outcome.status.trim().toLowerCase()
        if (!this.isCallbackStatus(status)) {
            this.logger.log(`SendMock 短信中间状态仅确认不写回：msgId=${outcome.msgId}，msgKeyId=${outcome.msgKeyId}，status=${status}`)
            return 'ignored'
        }
        const sendStatus = CALLBACK_SEND_STATUS[status]
        const isFailure = sendStatus === SrmSchema.TbSrmSimbankMessageSendStatus.FAILED
        const errorCode = outcome.errorCode?.trim()
        const statusCode = errorCode || this.defaultStatusCode(status)
        const statusMessage = outcome.errorMessage?.trim() || `SendMock 回调状态：${status}`
        const saved = await this.complete(outcome.msgKeyId, outcome.msgId, {
            sendStatus,
            statusCode,
            statusMessage,
            sendTime: new Date()
        })
        const summary = `msgId=${outcome.msgId}，msgKeyId=${outcome.msgKeyId}，sendStatus=${sendStatus}，statusCode=${statusCode}`
        if (!saved) {
            this.logger.log(`SendMock 短信回调未更新记录，已处理过或状态不可回退：${summary}`)
        } else if (isFailure) {
            this.logger.warn(`SendMock 短信发送失败：${summary}，原因=${statusMessage}`)
        } else if (sendStatus === SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED) {
            this.logger.log(`SendMock 短信已送达：${summary}`)
        } else {
            this.logger.log(`SendMock 短信发送成功：${summary}`)
        }
        return saved ? 'processed' : 'ignored'
    }

    private isCallbackStatus(value: string): value is CallbackSendStatus {
        return value === 'success' || value === 'failed' || value === 'undelivered' || value === 'delivered'
    }

    private defaultStatusCode(status: CallbackSendStatus): string {
        return status === 'delivered' ? 'DELIVERED' : status === 'success' ? 'SUCCESS' : 'FAILED'
    }

    private async complete(
        keyId: number,
        msgId: string,
        outcome: { sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus; statusCode: string; statusMessage: string; sendTime: Date }
    ): Promise<boolean> {
        const fromStatuses =
            outcome.sendStatus === SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED
                ? [SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED, SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS]
                : [SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED]
        const saved = await this.dataSource.transaction(async manager => {
            const result = await manager
                .createQueryBuilder()
                .update(SrmSchema.TbSrmSimbankMessage)
                .set({
                    sendStatus: outcome.sendStatus,
                    statusCode: outcome.statusCode.slice(0, 32),
                    statusMessage: outcome.statusMessage.slice(0, STATUS_MESSAGE_MAX_LENGTH),
                    sendTime: outcome.sendTime
                })
                .where('keyId = :keyId AND msgId = :msgId AND sendStatus IN (:...fromStatuses)', { keyId, msgId, fromStatuses })
                .updateEntity(false)
                .execute()
            if (!result.affected) {
                return false
            }
            if (
                outcome.sendStatus !== SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS &&
                outcome.sendStatus !== SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED
            ) {
                return true
            }
            const snapshot = await manager
                .getRepository(SrmSchema.TbSrmSimbankMessage)
                .findOne({ where: { keyId }, select: BILLING_SELECT })
            if (!snapshot) {
                return true
            }
            await this.billingOutbox.add(manager, createSrmUserBilling(snapshot, outcome.sendStatus, outcome.sendTime))
            return true
        })
        if (
            saved &&
            (outcome.sendStatus === SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS ||
                outcome.sendStatus === SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED)
        ) {
            void this.billingOutbox.flush()
        }
        return saved
    }
}
