import { Body, Query, HttpCode, Post } from '@nestjs/common'
import { ApiServiceDecorator, ApifoxController } from '@wlisfes/chat-web-base-schema/decorator'
import { Public } from '@wlisfes/chat-web-base-schema/auth'

@ApifoxController('回执接收服务-Sendmock 回执')
export class SendmockController {
    @Public()
    @HttpCode(200)
    @ApiServiceDecorator(Post(['sendmock/webhook']), {
        operation: { summary: '接收 Sendmock 设备发送回执' },
        response: { description: '回执已入队或重复回执' }
    })
    public async httpBaseSendmockWebhook(@Body() body, @Query() query) {
        console.log({ query, body })
    }
}
