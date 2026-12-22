import { Module } from '@nestjs/common'
import { SendmockController } from '@/modules/sendmock/sendmock.controller'
import { SendmockBillingOutbox } from '@/modules/sendmock/sendmock.outbox'
import { SendmockOutcomeDispatcher } from '@/modules/sendmock/sendmock.outcome.dispatcher'
import { SendmockService } from '@/modules/sendmock/sendmock.service'
import { SendmockStatusService } from '@/modules/sendmock/sendmock.status'

@Module({
    controllers: [SendmockController],
    providers: [SendmockService, SendmockStatusService, SendmockOutcomeDispatcher, SendmockBillingOutbox]
})
export class SendmockModule {}
