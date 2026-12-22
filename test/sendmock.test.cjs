const test = require('node:test')
const assert = require('node:assert/strict')
require('reflect-metadata')

const { NestFactory } = require('@nestjs/core')
const { Module, ValidationPipe } = require('@nestjs/common')
const { ConfigService } = require('@nestjs/config')
const { signSendmockMetadata, verifySendmockMetadata } = require('@wlisfes/chat-web-base-schema/utils')
const { SendmockController } = require('../dist/modules/sendmock/sendmock.controller')
const { SendmockService } = require('../dist/modules/sendmock/sendmock.service')
const { SendmockStatusService } = require('../dist/modules/sendmock/sendmock.status')
const { SendmockOutcomeDispatcher } = require('../dist/modules/sendmock/sendmock.outcome.dispatcher')

const SECRET = 'sendmock-test-secret'
const OTHER_SECRET = 'another-sendmock-test-secret'
const BUSINESS_METADATA = { msgId: '123456', msgKeyId: 789, channel: 'sandbox' }
// 该向量由 Node.js crypto 独立计算，避免发送和接收共用同一份实现而掩盖算法错误。
const BUSINESS_SIGNATURE = 'v1=XK1y_2d1hd-1JYTRlpE2gSXMhtJxSB5QZb27HswnaFc'
const NESTED_SIGNATURE = 'v1=_R-pmgB7OTazFxjytLh_5hr8QUWr7o7zdFvmgI0JH8Q'

test('发送端按约定格式生成 HMAC-SHA256 签名，且不修改原 metadata', () => {
    const original = { ...BUSINESS_METADATA }
    const signed = signSendmockMetadata(original, SECRET)
    assert.equal(signed.signature, BUSINESS_SIGNATURE)
    assert.deepEqual(original, BUSINESS_METADATA)
    assert.notEqual(signed, original)
    assert.equal(verifySendmockMetadata(signed, SECRET), true)
    assert.equal(verifySendmockMetadata(JSON.parse(JSON.stringify(signed)), SECRET), true)
})

test('签名覆盖嵌套对象和数组，键顺序不影响结果，已有 signature 会被替换', () => {
    const unsigned = {
        msgId: '消息-01',
        nested: { z: true, a: null },
        items: ['b', 'a']
    }
    const reordered = { items: ['b', 'a'], nested: { a: null, z: true }, msgId: '消息-01', signature: '旧签名' }
    const signed = signSendmockMetadata(unsigned, '测试-secret')
    assert.equal(signed.signature, NESTED_SIGNATURE)
    assert.deepEqual(signSendmockMetadata(reordered, '测试-secret'), signed)
    assert.equal(verifySendmockMetadata(signed, '测试-secret'), true)
})

test('验签拒绝字段篡改、错误密钥、畸形签名和非 JSON 元数据', () => {
    const signed = signSendmockMetadata(BUSINESS_METADATA, SECRET)
    for (const changed of [
        { ...signed, msgId: '123457' },
        { ...signed, msgKeyId: '789' },
        { ...signed, channel: undefined },
        { ...signed, extra: true }
    ]) {
        assert.equal(verifySendmockMetadata(changed, SECRET), false)
    }
    assert.equal(verifySendmockMetadata(signed, OTHER_SECRET), false)
    assert.equal(verifySendmockMetadata(signed, ''), false)
    assert.equal(verifySendmockMetadata({ ...BUSINESS_METADATA }, SECRET), false)
    assert.equal(verifySendmockMetadata({ signature: 'v1=invalid' }, SECRET), false)
    assert.equal(verifySendmockMetadata({ signature: signed.signature.replace('v1=', 'V1=') }, SECRET), false)
    assert.equal(verifySendmockMetadata({ ...signed, nested: { invalid: undefined } }, SECRET), false)
    assert.equal(verifySendmockMetadata(null, SECRET), false)
    assert.equal(verifySendmockMetadata([], SECRET), false)
    assert.equal(verifySendmockMetadata('metadata', SECRET), false)
    assert.equal(verifySendmockMetadata({ ...signed, bad: Number.NaN }, SECRET), false)
})

test('发送端拒绝空密钥、空业务字段和不可序列化的值', () => {
    assert.throws(() => signSendmockMetadata(BUSINESS_METADATA, ''), /密钥不能为空/)
    assert.throws(() => signSendmockMetadata({ signature: 'old' }, SECRET), /待签名业务字段/)
    assert.throws(() => signSendmockMetadata({ msgId: '1', invalid: Number.NaN }, SECRET), /有限值/)
    assert.throws(() => signSendmockMetadata({ msgId: '1', invalid: undefined }, SECRET), /只接受 JSON/)
    assert.throws(() => signSendmockMetadata({ msgId: '1', invalid: new Date() }, SECRET), /只接受 JSON/)
    assert.throws(() => signSendmockMetadata([], SECRET), /JSON 对象/)
})

test('回调接口保留完整 metadata，签名有效才受理，配置缺失或签名无效均拒绝', async () => {
    const sendmockConfiguration = { sms_metadata_secret: SECRET }
    const configService = new ConfigService({ sendmock: sendmockConfiguration })
    const applied = []
    const statusService = {
        channel: 'sms',
        apply: async outcome => {
            applied.push(outcome)
            return 'processed'
        }
    }
    const previousEnvironmentSecret = process.env.SENDMOCK_SMS_METADATA_SECRET
    process.env.SENDMOCK_SMS_METADATA_SECRET = OTHER_SECRET
    class TestModule {}
    Module({
        controllers: [SendmockController],
        providers: [
            SendmockService,
            SendmockOutcomeDispatcher,
            {
                provide: ConfigService,
                useValue: configService
            },
            {
                provide: SendmockStatusService,
                useValue: statusService
            }
        ]
    })(TestModule)
    const app = await NestFactory.create(TestModule, { logger: false })
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }))
    await app.listen(0, '127.0.0.1')
    const { port } = app.getHttpServer().address()
    const post = body =>
        fetch(`http://127.0.0.1:${port}/sendmock/sms/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
    const callback = {
        id: 'SM28565DA7',
        status: 'delivered',
        error_code: null,
        error_message: null,
        from: '+15550001111',
        to: '+15550002222',
        metadata: signSendmockMetadata({ ...BUSINESS_METADATA, channel: 'sms', nested: { z: true, a: null }, items: ['b', 'a'] }, SECRET)
    }
    try {
        const accepted = await post(callback)
        assert.equal(accepted.status, 200)
        assert.deepEqual(await accepted.json(), { accepted: true })
        assert.deepEqual(applied, [
            {
                channel: 'sms',
                msgId: '123456',
                msgKeyId: 789,
                status: 'delivered',
                errorCode: null,
                errorMessage: null
            }
        ])

        const eventEnvelope = {
            id: 'evt_01MAF3HPYKTX4PAEKYY9W8HARA',
            type: 'sms.sent',
            created_at: '2026-12-22T14:47:36.146Z',
            data: { id: '01MAF3HPYJNK5SNJPT3NSC04KZ', status: 'queued', api: 'native' }
        }
        const ignoredEvent = await post(eventEnvelope)
        assert.equal(ignoredEvent.status, 200)
        assert.deepEqual(await ignoredEvent.json(), { accepted: true, ignored: true })
        assert.equal(applied.length, 1)
        const malformedNative = await post({ ...callback, status: undefined, from: undefined, to: undefined, metadata: undefined })
        assert.equal(malformedNative.status, 400)
        assert.equal(typeof (await malformedNative.json()).message, 'string')

        const forgedWithWrongSecret = await post({
            ...callback,
            metadata: signSendmockMetadata(BUSINESS_METADATA, OTHER_SECRET)
        })
        assert.equal(forgedWithWrongSecret.status, 401)
        assert.match((await forgedWithWrongSecret.json()).message, /签名无效/)

        const tampered = {
            ...callback,
            metadata: { ...callback.metadata, msgKeyId: 790 }
        }
        assert.equal((await post(tampered)).status, 401)
        const unsigned = { ...callback, metadata: BUSINESS_METADATA }
        assert.equal((await post(unsigned)).status, 401)
        const badScheme = {
            ...callback,
            metadata: { ...signSendmockMetadata(BUSINESS_METADATA, SECRET), signature: 'sha256=abc' }
        }
        assert.equal((await post(badScheme)).status, 401)
        assert.equal((await post({ ...callback, metadata: {} })).status, 401)
        assert.equal((await post({ ...callback, metadata: null })).status, 400)
        assert.equal(applied.length, 1)

        const legacy = await post({
            ...callback,
            metadata: signSendmockMetadata({ msgId: '123456', msgKeyId: 789 }, SECRET)
        })
        assert.equal(legacy.status, 200)
        assert.equal(applied.length, 2)
        assert.equal(applied[1].channel, 'sms')

        for (const invalidChannel of ['', 'SMS', 'sandbox', 7, null]) {
            const invalidChannelResponse = await post({
                ...callback,
                metadata: signSendmockMetadata({ msgId: '123456', msgKeyId: 789, channel: invalidChannel }, SECRET)
            })
            assert.equal(invalidChannelResponse.status, 400)
            assert.match((await invalidChannelResponse.json()).message, /channel 无效/)
        }
        for (const unsupportedChannel of ['email', 'whatsapp']) {
            const unsupportedResponse = await post({
                ...callback,
                metadata: signSendmockMetadata({ msgId: '123456', msgKeyId: 789, channel: unsupportedChannel }, SECRET)
            })
            assert.equal(unsupportedResponse.status, 400)
            assert.match((await unsupportedResponse.json()).message, new RegExp(`暂未接入 ${unsupportedChannel} 通道`))
        }
        assert.equal(applied.length, 2)

        const missingBusinessId = signSendmockMetadata({ nested: { z: true, a: null }, items: ['b', 'a'] }, SECRET)
        const noSignedId = await post({ ...callback, metadata: missingBusinessId })
        assert.equal(noSignedId.status, 400)
        assert.match((await noSignedId.json()).message, /msgId 或 msgKeyId/)
        for (const invalid of [
            { msgId: '', msgKeyId: 789 },
            { msgId: '123456', msgKeyId: 0 },
            { msgId: '123456', msgKeyId: -1 },
            { msgId: '123456', msgKeyId: 1.5 },
            { msgId: '123456', msgKeyId: true },
            { msgId: 'x'.repeat(129), msgKeyId: 789 }
        ]) {
            assert.equal((await post({ ...callback, metadata: signSendmockMetadata(invalid, SECRET) })).status, 400)
        }
        assert.equal(applied.length, 2)

        sendmockConfiguration.sms_metadata_secret = undefined
        const missing = await post(callback)
        assert.equal(missing.status, 503)
        assert.match((await missing.json()).message, /验签配置缺失/)

        for (const invalidConfiguration of ['', '   ']) {
            sendmockConfiguration.sms_metadata_secret = invalidConfiguration
            assert.equal((await post(callback)).status, 503)
        }

        sendmockConfiguration.sms_metadata_secret = SECRET
        assert.equal((await post(callback)).status, 200)
        assert.equal(applied.length, 3)
    } finally {
        await app.close()
        if (previousEnvironmentSecret === undefined) {
            delete process.env.SENDMOCK_SMS_METADATA_SECRET
        } else {
            process.env.SENDMOCK_SMS_METADATA_SECRET = previousEnvironmentSecret
        }
    }
})

test('回调写入器按验签通道分发，邮件与 WhatsApp 不会落入短信写入器', async () => {
    const processed = []
    const dispatcher = new SendmockOutcomeDispatcher({
        channel: 'sms',
        apply: async outcome => {
            processed.push(outcome)
            return 'processed'
        }
    })
    const outcome = { msgId: 'm1', msgKeyId: 99, status: 'delivered', errorCode: null, errorMessage: null }
    assert.equal(await dispatcher.apply({ ...outcome, channel: 'sms' }), 'processed')
    for (const channel of ['email', 'whatsapp']) {
        await assert.rejects(
            dispatcher.apply({ ...outcome, channel }),
            error => error.getStatus() === 400 && error.message.includes(`暂未接入 ${channel} 通道`)
        )
    }
    assert.deepEqual(processed, [{ ...outcome, channel: 'sms' }])
})
