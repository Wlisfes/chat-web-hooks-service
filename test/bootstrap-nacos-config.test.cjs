const test = require('node:test')
const assert = require('node:assert/strict')
const {
    createHooksConfig,
    validateHooksConfig,
    ensureGatewayRoute,
    ensurePublicPath,
    ensureSkylineDatabase,
    ensurePrefetch,
    resolveHooksPrefetch
} = require('../deploy/bootstrap-nacos-config.cjs')

const source = `server:
  port: 5080
gateway:
  feign:
    service_token: "token"
    url: http://chat-web-gateway-service:5000
  principal:
    secret: "secret"
rabbitmq:
  host: chat-web-rabbitmq
  username: dispatch
  password: pass
  vhost: /chat-sms
redis:
  host: chat-web-redis
`

test('Hooks Nacos 配置包含 5110 和 /chat-sms RabbitMQ，包含 SRM 库连接和默认 prefetch 16，不包含回执密钥和 Redis', () => {
    const content = createHooksConfig(source, { HOOKS_MYSQL_PASSWORD: 'db-pass' })
    assert.throws(() => validateHooksConfig(content), /chat-web-skyline/)
    assert.match(content, /port: 5110/)
    assert.doesNotMatch(content, /^simbank:/m)
    assert.match(content, /vhost: \/chat-sms/)
    assert.match(content, /prefetch: 16/)
    assert.match(content, /username: "chat_web_hooks_service"/)
    assert.doesNotMatch(content, /redis:/)
    assert.match(content, /database: "chat-web-srm"/)
})

test('已有 Hooks 配置缺少 Skyline 库时补上，已有节点不覆盖', () => {
    const skyline = `database:\n  chat-web-skyline:\n    host: "mysql"\n    database: "chat-web-skyline"\n    username: "skyline"\n    password: "secret"\n`
    const existing = createHooksConfig(source, { HOOKS_MYSQL_PASSWORD: 'db-pass' })
    const updated = ensureSkylineDatabase(existing, skyline)
    validateHooksConfig(updated)
    assert.match(updated, /chat-web-skyline:\n    host: "mysql"/)
    assert.equal(ensureSkylineDatabase(updated, skyline), updated)
})

test('来源缺少 rabbitmq 或配置缺少数据库时失败', () => {
    assert.throws(() => createHooksConfig('gateway:\n  a: 1\n', {}), /rabbitmq/)
    assert.throws(() => validateHooksConfig('server:\n  port: 5110\n'), /rabbitmq/)
})

test('已有配置的 prefetch 1 幂等提升为并发值，且回退到 1 时校验通过', () => {
    assert.equal(resolveHooksPrefetch({}), 16)
    assert.equal(resolveHooksPrefetch({ HOOKS_PREFETCH: '8' }), 8)
    assert.throws(() => resolveHooksPrefetch({ HOOKS_PREFETCH: '0' }), /HOOKS_PREFETCH/)
    assert.throws(() => resolveHooksPrefetch({ HOOKS_PREFETCH: '65' }), /HOOKS_PREFETCH/)

    const skyline = `database:\n  chat-web-skyline:\n    host: "mysql"\n    database: "chat-web-skyline"\n    username: "skyline"\n    password: "secret"\n`
    const legacy = ensureSkylineDatabase(createHooksConfig(source, { HOOKS_MYSQL_PASSWORD: 'db-pass', HOOKS_PREFETCH: '1' }), skyline)
    assert.match(legacy, /prefetch: 1/)
    validateHooksConfig(legacy)
    const upgraded = ensurePrefetch(legacy, 16)
    assert.match(upgraded, /prefetch: 16/)
    assert.doesNotMatch(upgraded, /prefetch: 1\b/)
    validateHooksConfig(upgraded)
    assert.equal(ensurePrefetch(upgraded, 16), upgraded)
})

test('网关追加 /api/observe 路由和回执公开路径，重复执行不改动', () => {
    const gateway = '  auth:\n    enabled: true\n    publicPaths:\n      - /health\n  routes:\n    - id: srm\n      prefix: /api/srm\n'
    const updated = ensurePublicPath(ensureGatewayRoute(gateway))
    assert.match(updated, /- id: observe-webhook\n      prefix: \/api\/observe\n      serviceName: chat-web-hooks-service/)
    assert.match(updated, /publicPaths:\n      - \/api\/observe\/simbank\/webhook\n/)
    assert.equal(ensurePublicPath(ensureGatewayRoute(updated)), updated)
})
