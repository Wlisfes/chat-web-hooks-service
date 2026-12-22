import { ApiProperty } from '@nestjs/swagger'
import { IsNotEmpty, IsObject, IsOptional, IsString, MaxLength } from 'class-validator'

/** SendMock 原生短信回调：metadata 原样回传，业务字段由签名保护。 */
export class SendmockSmsWebhookDto {
    @ApiProperty({ description: 'SendMock 消息 ID', example: 'SM28565DA7' })
    @IsString({ message: '消息 ID 必须是字符串' })
    @IsNotEmpty({ message: '消息 ID 必填' })
    @MaxLength(128, { message: '消息 ID 长度不能超过128位' })
    id: string

    @ApiProperty({ description: '模拟回调状态', example: 'delivered' })
    @IsString({ message: '回调状态必须是字符串' })
    @IsNotEmpty({ message: '回调状态必填' })
    @MaxLength(32, { message: '回调状态长度不能超过32位' })
    status: string

    @ApiProperty({ description: '模拟失败错误码，成功时为空', example: '30003', required: false, nullable: true })
    @IsOptional()
    @IsString({ message: '错误码必须是字符串' })
    error_code?: string | null

    @ApiProperty({ description: '模拟失败说明，成功时为空', example: 'Delivery failed', required: false, nullable: true })
    @IsOptional()
    @IsString({ message: '错误说明必须是字符串' })
    @MaxLength(2048, { message: '错误说明长度不能超过2048位' })
    error_message?: string | null

    @ApiProperty({ description: '发送方号码', example: '+15550001111' })
    @IsString({ message: '发送方号码必须是字符串' })
    @IsNotEmpty({ message: '发送方号码必填' })
    from: string

    @ApiProperty({ description: '接收方号码', example: '+15550002222' })
    @IsString({ message: '接收方号码必须是字符串' })
    @IsNotEmpty({ message: '接收方号码必填' })
    to: string

    @ApiProperty({
        description: '发送时传入的 JSON 元数据，按发送端签名规则附带 signature，接收端验签通过后才受理',
        type: 'object',
        additionalProperties: true,
        example: { msgId: '123456', msgKeyId: 789, signature: 'v1=replace-with-base64url-signature' }
    })
    @IsObject({ message: 'metadata 必须是包含签名的对象' })
    metadata: Record<string, unknown>
}

/** 回调受理结果：只确认签名有效并已收到。 */
export class SendmockWebhookResponseDto {
    @ApiProperty({ description: 'metadata 签名是否有效并已受理', example: true })
    accepted: boolean

    @ApiProperty({ description: '通用 Webhook 事件仅确认送达，不参与短信状态写回', example: true, required: false })
    ignored?: boolean
}

/** SendMock 通用 Webhook 发送的事件信封，与消息级原生状态回调使用不同协议。 */
export interface SendmockEventEnvelope {
    id: string
    type: string
    created_at: string
    data: Record<string, unknown>
}

/** 原生短信状态回执或通用事件信封，仅前者验签并写回业务记录。 */
export type SendmockWebhookPayload = SendmockSmsWebhookDto | SendmockEventEnvelope

/** 只识别结构完整的通用事件信封，避免把普通回调字段误判为可忽略事件。 */
export function isSendmockEventEnvelope(payload: unknown): payload is SendmockEventEnvelope {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return false
    }
    const envelope = payload as Record<string, unknown>
    return (
        typeof envelope.id === 'string' &&
        envelope.id.startsWith('evt_') &&
        typeof envelope.type === 'string' &&
        envelope.type.includes('.') &&
        typeof envelope.created_at === 'string' &&
        typeof envelope.data === 'object' &&
        envelope.data !== null &&
        !Array.isArray(envelope.data)
    )
}
