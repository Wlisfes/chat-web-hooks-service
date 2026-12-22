import { Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { APP_GUARD } from '@nestjs/core'
import { AuthorizationGuard, AuthorizationModule, GatewayPrincipalGuard, GatewayPrincipalModule } from '@wlisfes/chat-web-base-schema/auth'
import { HttpResponseModule } from '@wlisfes/chat-web-base-schema/interceptor'
import { forRootNacosRuntimeOptions, NacosModule } from '@wlisfes/chat-web-base-schema/nacos'
import { RabbitmqModule, setupSrmUserBillingTopology } from '@wlisfes/chat-web-base-schema/rabbitmq'
import type { ConfirmChannel } from 'amqplib'
import { AppController } from '@/app.controller'
import { AppService } from '@/app.service'
import { DatabaseModule } from '@/database/database.module'
import { HealthModule } from '@/health/health.module'
import { SENDMOCK_RABBITMQ_VHOST } from '@/modules/sendmock/sendmock.constants'
import { SendmockModule } from '@/modules/sendmock/sendmock.module'

/** 计费发件箱仍发布到 SMS 计费交换机，只声明该交换机与路由所需拓扑。 */
async function setupHooksTopology(channel: ConfirmChannel): Promise<void> {
    await setupSrmUserBillingTopology(channel)
}

/** SendMock 回调服务：验签后直接写回发送状态，并通过计费发件箱异步发布成功事件。 */
@Module({
    imports: [
        HttpResponseModule,
        ConfigModule.forRoot({ isGlobal: true }),
        NacosModule.forRoot(forRootNacosRuntimeOptions(process.env)),
        RabbitmqModule.forRoot({ vhost: SENDMOCK_RABBITMQ_VHOST, setup: setupHooksTopology }),
        DatabaseModule,
        GatewayPrincipalModule,
        AuthorizationModule,
        HealthModule,
        SendmockModule
    ],
    controllers: [AppController],
    providers: [
        AppService,
        { provide: APP_GUARD, useExisting: GatewayPrincipalGuard },
        { provide: APP_GUARD, useExisting: AuthorizationGuard }
    ]
})
export class AppModule {}
