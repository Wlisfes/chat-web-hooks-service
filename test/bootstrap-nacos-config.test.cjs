const test = require('node:test')
const assert = require('node:assert/strict')
const {
    createHooksConfig,
    validateHooksConfig,
    ensureGatewayRoute,
    ensurePublicPath,
    ensureSendmockMetadataSecret,
    readSendmockMetadataSecret,
    HOOKS_PUBLIC_PATH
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
  prefetch: 16
redis:
  host: chat-web-redis
`

function validConfig() {
    return createHooksConfig(source, { HOOKS_MYSQL_PASSWORD: 'db-pass' })
}

test('Hooks Nacos 配置只保留 SendMock 回调所需网关、RabbitMQ 和 SRM 数据库', () => {
    const content = validConfig()
    assert.equal(validateHooksConfig(content), content)
    assert.match(content, /port: 5110/)
    assert.doesNotMatch(content, /^simbank:/m)
    assert.doesNotMatch(content, /chat-web-skyline|skyline:/)
    assert.match(content, /vhost: \/chat-sms/)
    assert.match(content, /prefetch: 16/)
    assert.match(content, /username: "chat_web_hooks_service"/)
    assert.doesNotMatch(content, /redis:/)
    assert.match(content, /database: "chat-web-srm"/)
    assert.match(content, /^sendmock:\n  sms_metadata_secret: "[A-Za-z0-9_-]{43}"$/m)
})

test('来源缺少 RabbitMQ 或 vhost 不符时失败，已有合法配置不依赖 Skyline', () => {
    assert.throws(() => createHooksConfig('gateway:\n  feign:\n    service_token: token\n', {}), /rabbitmq/)
    assert.throws(
        () => createHooksConfig(source.replace('/chat-sms', '/other'), { HOOKS_MYSQL_PASSWORD: 'db-pass' }),
        /vhost 必须为 \/chat-sms/
    )
    assert.throws(() => validateHooksConfig('server:\n  port: 5110\n'), /rabbitmq/)
    assert.throws(() => validateHooksConfig(validConfig().replace('prefetch: 16', 'prefetch: 0')), /prefetch 必须为 1-64/)
    assert.throws(() => validateHooksConfig(validConfig().replace('chat-web-srm:', 'chat-web-other:')), /chat-web-srm/)
})

test('已有 Nacos 配置缺少 SendMock 验签密钥时补上，已有密钥不被轮换', () => {
    const base = `server:
  port: 5110
gateway:
  feign:
    service_token: token
  principal:
    secret: "secret"
rabbitmq:
  vhost: /chat-sms
  prefetch: 16
database:
  chat-web-srm:
    host: mysql
`
    const legacy = `${base}sendmock:\n  another_setting: 1\n`
    assert.equal(readSendmockMetadataSecret(legacy), undefined)
    assert.throws(() => validateHooksConfig(legacy), /sendmock\.sms_metadata_secret/)
    const generated = ensureSendmockMetadataSecret(legacy)
    const secret = readSendmockMetadataSecret(generated)
    assert.equal(secret, readSendmockMetadataSecret(ensureSendmockMetadataSecret(generated)))
    assert.equal(secret?.length, 43)
    assert.match(generated, /^sendmock:\n  another_setting: 1\n  sms_metadata_secret: "[A-Za-z0-9_-]{43}"$/m)
    validateHooksConfig(generated)
    assert.equal(ensureSendmockMetadataSecret(generated, 'replacement-secret-with-at-least-32-chars'), generated)
    const generatedWithoutSection = ensureSendmockMetadataSecret(base)
    assert.equal(
        readSendmockMetadataSecret(generatedWithoutSection),
        readSendmockMetadataSecret(ensureSendmockMetadataSecret(generatedWithoutSection))
    )
})

test('SendMock 验签密钥为空或过短时校验失败', () => {
    const base = validConfig().slice(0, validConfig().indexOf('\n# SendMock 原生短信回调'))
    assert.throws(() => validateHooksConfig(`${base}\nsendmock:\n  sms_metadata_secret: ""\n`), /sendmock\.sms_metadata_secret/)
    assert.throws(() => validateHooksConfig(`${base}\nsendmock:\n  sms_metadata_secret: "too-short"\n`), /sendmock\.sms_metadata_secret/)
    const minimum = `${base}\nsendmock:\n  sms_metadata_secret: "${'a'.repeat(32)}"\n`
    assert.equal(validateHooksConfig(minimum), minimum)
})

test('网关登记 SendMock 回调路由和公开路径，重复执行不改动', () => {
    const gateway = '  auth:\n    enabled: true\n    publicPaths:\n      - /health\n  routes:\n    - id: srm\n      prefix: /api/srm\n'
    const updated = ensurePublicPath(ensureGatewayRoute(gateway))
    assert.match(updated, /- id: hooks-sendmock-webhook\n      prefix: \/api\/hooks\n      serviceName: chat-web-hooks-service/)
    assert.ok(updated.includes(`      - ${HOOKS_PUBLIC_PATH}\n`))
    assert.equal(HOOKS_PUBLIC_PATH, '/api/hooks/sendmock/sms/webhook')
    assert.equal(ensurePublicPath(ensureGatewayRoute(updated)), updated)
    assert.doesNotMatch(updated, /api\/observe|simbank/)
})
