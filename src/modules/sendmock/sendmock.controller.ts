import { Body, HttpCode, Post } from '@nestjs/common'
import { ApiServiceDecorator, ApifoxController } from '@wlisfes/chat-web-base-schema/decorator'
import { Public } from '@wlisfes/chat-web-base-schema/auth'
import { SendmockService } from '@/modules/sendmock/sendmock.service'
import * as SendmockDto from '@/modules/sendmock/sendmock.dto'

@ApifoxController('回执接收服务-Sendmock回执')
export class SendmockController {
    constructor(private readonly sendmockService: SendmockService) {}

    @Public()
    @HttpCode(200)
    @ApiServiceDecorator(Post('sendmock/sms/webhook'), {
        operation: { summary: '接收 Sendmock 短信回执' },
        response: { type: SendmockDto.SendmockWebhookResponseDto, description: 'metadata 签名有效，回执已受理' }
    })
    public async httpSendmockSmsWebhook(@Body() body: SendmockDto.SendmockSmsWebhookDto): Promise<SendmockDto.SendmockWebhookResponseDto> {
        return this.sendmockService.httpSendmockSmsWebhook(body)
    }
}
