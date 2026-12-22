import { Module } from '@nestjs/common'
import { SendmockController } from '@/modules/sendmock/sendmock.controller'

@Module({
    controllers: [SendmockController]
})
export class SendmockModule {}
