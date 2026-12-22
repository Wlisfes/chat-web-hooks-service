import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common'
import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import * as SendmockDto from '@/modules/sendmock/sendmock.dto'

/**
 * 通用事件信封不进入原生状态回执的字段校验；
 * 原生回执仍执行完整 DTO 校验，并把错误合并为一条可读说明。
 */
@Injectable()
export class SendmockWebhookPipe implements PipeTransform<unknown, Promise<SendmockDto.SendmockWebhookPayload>> {
    public async transform(value: unknown): Promise<SendmockDto.SendmockWebhookPayload> {
        if (SendmockDto.isSendmockEventEnvelope(value)) {
            return value
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw new BadRequestException('回调请求体必须是 JSON 对象')
        }
        const callback = plainToInstance(SendmockDto.SendmockSmsWebhookDto, value)
        const errors = await validate(callback, { whitelist: true })
        if (errors.length > 0) {
            const details = errors.flatMap(error => Object.values(error.constraints ?? {}))
            throw new BadRequestException(`短信回调格式校验未通过：${details.join('；')}`)
        }
        return callback
    }
}
