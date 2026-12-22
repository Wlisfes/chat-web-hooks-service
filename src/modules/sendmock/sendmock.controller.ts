import { Body, Query, HttpCode, Post, Logger } from '@nestjs/common'
import { ApiServiceDecorator, ApifoxController } from '@wlisfes/chat-web-base-schema/decorator'
import { Public } from '@wlisfes/chat-web-base-schema/auth'

@ApifoxController('回执接收服务-Sendmock 回执')
export class SendmockController {
    @Public()
    @HttpCode(200)
    @ApiServiceDecorator(Post('sendmock/sms/webhook'), {
        operation: { summary: '接收 Sendmock 短信回执' },
        response: { description: '回执已入队或重复回执' }
    })
    public async httpSendmockSmsWebhook(@Body() body, @Query() query) {}
}
