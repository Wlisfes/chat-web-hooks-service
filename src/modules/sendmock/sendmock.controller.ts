import { Body, HttpCode, Post } from '@nestjs/common'
import { ApiBody } from '@nestjs/swagger'
import { Public } from '@wlisfes/chat-web-base-schema/auth'
import { ApiServiceDecorator, ApifoxController } from '@wlisfes/chat-web-base-schema/decorator'
import { SendmockService } from '@/modules/sendmock/sendmock.service'
import { SendmockWebhookPipe } from '@/modules/sendmock/sendmock.webhook.pipe'
import * as SendmockDto from '@/modules/sendmock/sendmock.dto'

@ApifoxController('回执接收服务-Sendmock回执')
export class SendmockController {
    constructor(private readonly sendmockService: SendmockService) {}

    @Public()
    @HttpCode(200)
    @ApiBody({
        type: SendmockDto.SendmockSmsWebhookDto,
        description: '原生短信状态回执执行验签与写回；SendMock 通用事件信封仅确认送达，不更新业务记录'
    })
    @ApiServiceDecorator(Post('sendmock/sms/webhook'), {
        operation: { summary: '接收 Sendmock 短信回执' },
        response: { type: SendmockDto.SendmockWebhookResponseDto, description: 'metadata 签名有效，回执已受理' }
    })
    public async httpSendmockSmsWebhook(
        @Body(new SendmockWebhookPipe()) body: SendmockDto.SendmockWebhookPayload
    ): Promise<SendmockDto.SendmockWebhookResponseDto> {
        return this.sendmockService.httpSendmockSmsWebhook(body)
    }
}
