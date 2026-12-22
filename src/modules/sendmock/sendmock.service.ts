import { BadRequestException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { verifySendmockMetadata } from '@wlisfes/chat-web-base-schema/utils'
import { isSendmockChannel, SendmockChannel, type SendmockChannelOutcome } from '@/modules/sendmock/sendmock.channel'
import { SendmockOutcomeDispatcher } from '@/modules/sendmock/sendmock.outcome.dispatcher'
import * as SendmockDto from '@/modules/sendmock/sendmock.dto'

/** Hooks 在 Nacos 中读取的 SendMock 回调验签密钥路径。 */
const SENDMOCK_METADATA_SECRET_CONFIG_KEY = 'sendmock.sms_metadata_secret'

/**
 * SendMock 回调入口。发送端把业务字段、通道和 signature 一起放入 metadata，
 * SendMock 原样回传，本服务验签后按通道交给对应写入器，不把其他通道写进短信表。
 */
@Injectable()
export class SendmockService {
    constructor(
        private readonly configService: ConfigService,
        private readonly outcomeDispatcher: SendmockOutcomeDispatcher
    ) {}

    private readonly logger = new Logger(SendmockService.name)

    /** 校验回调 metadata 签名，配置缺失时闭拒绝，签名不符时拒绝。 */
    public async httpSendmockSmsWebhook(body: SendmockDto.SendmockWebhookPayload): Promise<SendmockDto.SendmockWebhookResponseDto> {
        if (SendmockDto.isSendmockEventEnvelope(body)) {
            this.logger.log(`SendMock 通用事件已确认送达，不写回业务记录：id=${this.toLogText(body.id)}，type=${this.toLogText(body.type)}`)
            return { accepted: true, ignored: true }
        }
        const secret = this.configService.get<string>(SENDMOCK_METADATA_SECRET_CONFIG_KEY)
        if (typeof secret !== 'string' || secret.trim().length === 0) {
            this.logger.error(`SendMock 短信回调验签配置缺失：Nacos ${SENDMOCK_METADATA_SECRET_CONFIG_KEY}`)
            throw new ServiceUnavailableException('短信回调验签配置缺失')
        }
        if (!verifySendmockMetadata(body?.metadata, secret)) {
            this.logger.warn(`SendMock 短信回调验签失败：id=${this.toLogText(body?.id)}，status=${this.toLogText(body?.status)}`)
            throw new UnauthorizedException('短信回调签名无效')
        }
        const channel = this.signedChannel(body.metadata)
        if (!channel) {
            this.logger.warn(`SendMock 回调 metadata 的 channel 无效：id=${this.toLogText(body.id)}，status=${this.toLogText(body.status)}`)
            throw new BadRequestException('回调 metadata 的 channel 无效')
        }
        const outcome = this.signedOutcome(body, channel)
        const result = await this.outcomeDispatcher.apply(outcome)
        this.logger.log(`SendMock 短信回调验签通过：id=${this.toLogText(body.id)}，status=${this.toLogText(body.status)}，result=${result}`)
        return { accepted: true }
    }

    /** 只取签名保护的标识字段，避免信任未签名或类型不符的上下文字段。 */
    private signedOutcome(body: SendmockDto.SendmockSmsWebhookDto, channel: SendmockChannel): SendmockChannelOutcome {
        const metadata = body.metadata
        const rawMsgId = metadata.msgId
        const rawMsgKeyId = metadata.msgKeyId
        const msgKeyId =
            typeof rawMsgKeyId === 'number'
                ? rawMsgKeyId
                : typeof rawMsgKeyId === 'string' && /^\d+$/.test(rawMsgKeyId)
                  ? Number(rawMsgKeyId)
                  : Number.NaN
        const msgId = typeof rawMsgId === 'string' ? rawMsgId.trim() : ''
        if (msgId.length === 0 || msgId.length > 128 || !Number.isSafeInteger(msgKeyId) || msgKeyId <= 0 || msgKeyId > 2_147_483_647) {
            this.logger.warn(`SendMock 短信回调缺少有效业务标识：id=${this.toLogText(body.id)}，status=${this.toLogText(body.status)}`)
            throw new BadRequestException('回调 metadata 缺少有效的 msgId 或 msgKeyId')
        }
        return {
            channel,
            msgId,
            msgKeyId,
            status: body.status,
            errorCode: body.error_code,
            errorMessage: body.error_message
        }
    }

    /** 滚动升级期间旧发送端不带 channel，仅在该原生短信入口按短信处理；其他取值必须显式有效。 */
    private signedChannel(metadata: Record<string, unknown>): SendmockChannel | undefined {
        if (metadata.channel === undefined) {
            return SendmockChannel.Sms
        }
        return isSendmockChannel(metadata.channel) ? metadata.channel : undefined
    }

    /** 外部回调字段仅作日志标识，替换换行并限制长度，避免伪造日志行。 */
    private toLogText(value: unknown): string {
        return String(value ?? '')
            .replace(/[\r\n]/g, ' ')
            .slice(0, 128)
    }
}
