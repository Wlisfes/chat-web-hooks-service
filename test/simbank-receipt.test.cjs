const test = require('node:test')
const assert = require('node:assert/strict')
require('reflect-metadata')

const { ReceiptConcurrencyLimiter, resolveReceiptConcurrency } = require('../dist/modules/simbank/simbank.receipt')
const { SimbankBillingOutbox } = require('../dist/modules/simbank/simbank.outbox')

const row = index => ({ keyId: index, eventId: `e${index}`, payload: JSON.stringify({ eventId: `e${index}` }), attempts: 0 })

function createOutbox(prefetch, rowsByRound, publishImpl) {
    let round = 0
    let active = 0
    let peak = 0
    const published = []
    const updates = []
    const repository = {
        find: async () => rowsByRound[round++] ?? [],
        update: async (where, values) => updates.push({ where, values })
    }
    const rabbitmqService = {
        publish: async (_exchange, _key, billing) => {
            active += 1
            peak = Math.max(peak, active)
            try {
                await new Promise(resolve => setTimeout(resolve, 5))
                if (publishImpl) await publishImpl(billing)
                published.push(billing.eventId)
            } finally {
                active -= 1
            }
        }
    }
    const outbox = new SimbankBillingOutbox({ getRepository: () => repository }, rabbitmqService, { get: () => prefetch })
    return { outbox, published, updates, peak: () => peak, rounds: () => round }
}

test('并发度取自 prefetch，非法值回退或钳制到 1-64', () => {
    assert.equal(resolveReceiptConcurrency(undefined), 16)
    assert.equal(resolveReceiptConcurrency('8'), 8)
    assert.equal(resolveReceiptConcurrency('1'), 1)
    assert.equal(resolveReceiptConcurrency(0), 1)
    assert.equal(resolveReceiptConcurrency(1000), 64)
    assert.equal(resolveReceiptConcurrency('abc'), 16)
})

test('限流器有界并发，单个任务失败不影响排队任务', async () => {
    const limiter = new ReceiptConcurrencyLimiter(2)
    let active = 0
    let peak = 0
    const work = async value => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, 10))
        active -= 1
        if (value === 2) throw new Error('failed')
        return value
    }
    const tasks = [1, 2, 3, 4, 5].map(value => limiter.run(() => work(value)).catch(error => error.message))
    assert.deepEqual(await Promise.all(tasks), [1, 'failed', 3, 4, 5])
    assert.equal(peak, 2)
    assert.equal(limiter.running, 0)
    assert.equal(limiter.pending, 0)
})

test('计费发件箱按 prefetch 并发发布，完成后批量标记已发布', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index + 1))
    const ctx = createOutbox(4, [rows])
    await ctx.outbox.flush()
    assert.equal(ctx.published.length, 10)
    assert.ok(ctx.peak() > 1 && ctx.peak() <= 4, `并发峰值应在 2-4，实际 ${ctx.peak()}`)
    assert.equal(ctx.rounds(), 1)
    const marked = ctx.updates.find(item => item.values.status === 'published')
    const ids = marked.where.keyId.value ?? marked.where.keyId
    assert.equal(ids.length, 10)
})

test('满批时连续 drain 直到没有待发事件', async () => {
    const full = Array.from({ length: 200 }, (_, index) => row(index + 1))
    const ctx = createOutbox(8, [full])
    await ctx.outbox.flush()
    assert.equal(ctx.rounds(), 2, '满批后应再取一轮直到空')
    assert.equal(ctx.published.length, 200)
})

test('发布失败的行累加 attempts，不影响其他行标记已发布', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => row(index + 1))
    const ctx = createOutbox(2, [rows], async billing => {
        if (billing.eventId === 'e3') throw new Error('broker down')
    })
    await ctx.outbox.flush()
    assert.deepEqual(ctx.published.sort(), ['e1', 'e2', 'e4', 'e5'])
    const failed = ctx.updates.find(item => item.where.keyId === 3)
    assert.equal(failed.values.attempts, 1)
    assert.match(failed.values.lastError, /broker down/)
    const marked = ctx.updates.find(item => item.values.status === 'published')
    const ids = marked.where.keyId.value ?? marked.where.keyId
    assert.deepEqual([...ids].sort(), [1, 2, 4, 5])
})
