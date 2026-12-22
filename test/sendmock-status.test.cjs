const test = require('node:test')
const assert = require('node:assert/strict')
require('reflect-metadata')

const { Logger } = require('@nestjs/common')
const SrmSchema = require('@wlisfes/chat-web-base-schema/chat-web-srm-mysql')
const { billingTriggerOf, createSrmUserBilling } = require('../dist/modules/sendmock/sendmock.billing')
const { SendmockStatusService } = require('../dist/modules/sendmock/sendmock.status')

Logger.overrideLogger(false)

const SNAPSHOT = {
    keyId: 99,
    msgId: 'm-99',
    userKeyId: 11,
    simbankKeyId: 22,
    portKeyId: 33,
    payMode: SrmSchema.TbSrmUserPayMode.POSTPAID,
    segments: 2,
    cost: '12.50'
}

function outcome(overrides = {}) {
    return {
        channel: 'sms',
        msgId: 'm-99',
        msgKeyId: 99,
        status: 'delivered',
        errorCode: null,
        errorMessage: null,
        ...overrides
    }
}

function setupStatus(affected = 1, snapshot = SNAPSHOT) {
    const calls = { transactions: 0, added: [], flushed: 0 }
    const manager = {}
    const dataSource = {
        transaction: async work => {
            calls.transactions += 1
            return work(manager)
        }
    }
    const outbox = {
        add: async (...args) => calls.added.push(args),
        flush: async () => {
            calls.flushed += 1
        }
    }
    return { service: new SendmockStatusService(dataSource, outbox), calls, manager, snapshot, affected }
}

function attachUpdate(caseState) {
    caseState.manager.createQueryBuilder = () => {
        const builder = {
            update: entity => ((caseState.calls.entity = entity), builder),
            set: values => ((caseState.calls.set = values), builder),
            where: (sql, params) => ((caseState.calls.where = { sql, params }), builder),
            updateEntity: () => builder,
            execute: async () => ({ affected: caseState.affected })
        }
        return builder
    }
    caseState.manager.getRepository = () => ({
        findOne: async options => {
            caseState.calls.findOne = options
            return caseState.snapshot
        }
    })
}

test('queued、sent 等中间状态只确认，不更新数据库也不触发计费', async () => {
    for (const status of ['queued', 'sent', 'accepted', '']) {
        const state = setupStatus()
        const service = new SendmockStatusService(
            { transaction: async () => assert.fail('中间状态不应开启事务') },
            state.service.billingOutbox
        )
        assert.equal(await service.apply(outcome({ status })), 'ignored')
    }
})

test('delivered 只从 submitted 或 success 推进，跳过失败记录并写成功计费事件', async () => {
    const state = setupStatus()
    attachUpdate(state)
    const result = await state.service.apply(outcome({ status: 'DELIVERED' }))
    assert.equal(result, 'processed')
    const { calls } = state
    assert.equal(calls.transactions, 1)
    assert.equal(calls.entity, SrmSchema.TbSrmSimbankMessage)
    assert.equal(calls.set.sendStatus, SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED)
    assert.equal(calls.set.statusCode, 'DELIVERED')
    assert.equal(calls.set.statusMessage, 'SendMock 回调状态：delivered')
    assert.ok(calls.set.sendTime instanceof Date)
    assert.match(calls.where.sql, /keyId = :keyId AND msgId = :msgId AND sendStatus IN/)
    assert.deepEqual(calls.where.params, {
        keyId: 99,
        msgId: 'm-99',
        fromStatuses: [SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED, SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS]
    })
    assert.equal(calls.added.length, 1)
    assert.equal(calls.added[0][0], state.manager)
    assert.equal(calls.added[0][1].eventId, 'm-99')
    assert.equal(calls.added[0][1].trigger, SrmSchema.TbSrmBillingOutboxTrigger.SUCCESS)
    assert.equal(calls.added[0][1].occurredTime, calls.set.sendTime.toISOString())
    assert.equal(calls.flushed, 1)
})

test('success 仅更新 submitted，并以 msgId 生成一次计费载荷', async () => {
    const state = setupStatus()
    attachUpdate(state)
    assert.equal(await state.service.apply(outcome({ status: 'success', errorCode: null })), 'processed')
    assert.equal(state.calls.set.sendStatus, SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS)
    assert.equal(state.calls.set.statusCode, 'SUCCESS')
    assert.deepEqual(state.calls.where.params.fromStatuses, [SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED])
    assert.equal(state.calls.added[0][1].eventId, 'm-99')
    assert.equal(state.calls.flushed, 1)
})

test('failed 和 undelivered 写入失败原因，失败终态不扣费且不会覆盖其他终态', async () => {
    for (const status of ['failed', 'undelivered']) {
        const state = setupStatus()
        attachUpdate(state)
        const errorCode = `E${'1'.repeat(40)}`
        const errorMessage = `运营商返回：${'详情'.repeat(300)}`
        assert.equal(await state.service.apply(outcome({ status, errorCode, errorMessage })), 'processed')
        assert.equal(state.calls.set.sendStatus, SrmSchema.TbSrmSimbankMessageSendStatus.FAILED)
        assert.equal(state.calls.set.statusCode.length, 32)
        assert.equal(state.calls.set.statusCode, errorCode.slice(0, 32))
        assert.equal(state.calls.set.statusMessage.length, 512)
        assert.ok(state.calls.set.statusMessage.startsWith('运营商返回：'))
        assert.deepEqual(state.calls.where.params.fromStatuses, [SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED])
        assert.equal(state.calls.added.length, 0)
        assert.equal(state.calls.flushed, 0)
        assert.equal(state.calls.findOne, undefined)
    }
})

test('重复回调或乱序失败不能更新任何记录，也不再写计费发件箱', async () => {
    const state = setupStatus(0)
    attachUpdate(state)
    assert.equal(await state.service.apply(outcome()), 'ignored')
    assert.equal(state.calls.transactions, 1)
    assert.equal(state.calls.added.length, 0)
    assert.equal(state.calls.flushed, 0)
})

test('计费只覆盖有付款模式的发送成功和已送达状态', () => {
    const Status = SrmSchema.TbSrmSimbankMessageSendStatus
    const Billing = SrmSchema.TbSrmBillingOutboxTrigger
    assert.equal(billingTriggerOf(SrmSchema.TbSrmUserPayMode.PREPAID, Status.SUCCESS), Billing.SUCCESS)
    assert.equal(billingTriggerOf(SrmSchema.TbSrmUserPayMode.POSTPAID, Status.DELIVERED), Billing.SUCCESS)
    assert.equal(billingTriggerOf(SrmSchema.TbSrmUserPayMode.POSTPAID, Status.FAILED), undefined)
    assert.equal(billingTriggerOf(SrmSchema.TbSrmUserPayMode.POSTPAID, Status.SUBMITTED), undefined)
    assert.equal(billingTriggerOf(null, Status.SUCCESS), undefined)
    const now = new Date('2026-12-22T00:00:00.000Z')
    assert.equal(createSrmUserBilling({ ...SNAPSHOT, payMode: SrmSchema.TbSrmUserPayMode.POSTPAID }, Status.SUCCESS, now).costUsd, 12.5)
    assert.equal(createSrmUserBilling(SNAPSHOT, Status.FAILED, now), undefined)
})
