'use strict'

/** 部署前准备 Hooks Nacos 配置，并确保网关登记 SendMock 回调路由和公开路径。已有配置只补必要字段，不覆盖人工修改。 */

const { randomBytes } = require('node:crypto')

function required(name, environment = process.env) {
    const value = environment[name]
    if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少环境变量：${name}`)
    return value.trim()
}

function scalar(value) {
    return JSON.stringify(value)
}

function getBaseUrl(environment = process.env) {
    const server = required('NACOS_SERVER', environment)
    return (/^https?:\/\//i.test(server) ? server : `http://${server}`).replace(/\/$/, '')
}

async function getNacosAccessToken(environment = process.env) {
    const username = environment.NACOS_USERNAME?.trim()
    const password = environment.NACOS_PASSWORD
    if (!username || password === undefined) return undefined
    const response = await fetch(`${getBaseUrl(environment)}/nacos/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username, password })
    })
    if (!response.ok) throw new Error(`Nacos 鉴权失败：HTTP ${response.status}`)
    const result = await response.json()
    if (typeof result.accessToken !== 'string' || !result.accessToken.trim()) throw new Error('Nacos 鉴权响应缺少 accessToken')
    return result.accessToken
}

async function configUrl(dataId, environment = process.env) {
    const parameters = new URLSearchParams({
        dataId,
        group: environment.NACOS_CONFIG_GROUP?.trim() || 'DEFAULT_GROUP',
        tenant: environment.NACOS_NAMESPACE?.trim() || 'public'
    })
    const accessToken = await getNacosAccessToken(environment)
    if (accessToken) parameters.set('accessToken', accessToken)
    return `${getBaseUrl(environment)}/nacos/v1/cs/configs?${parameters}`
}

async function readConfig(dataId, environment = process.env) {
    const response = await fetch(await configUrl(dataId, environment))
    if (response.status === 404) return undefined
    if (!response.ok) throw new Error(`读取 Nacos 配置失败：${dataId} HTTP ${response.status}`)
    const content = await response.text()
    return content.trim() ? content.replace(/\r\n?/g, '\n') : undefined
}

async function writeConfig(dataId, content, environment = process.env) {
    const response = await fetch(await configUrl(dataId, environment), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ content })
    })
    if (!response.ok) throw new Error(`写入 Nacos 配置失败：${dataId} HTTP ${response.status}`)
}

function topLevelBlock(content, name) {
    const lines = content.replace(/\r\n?/g, '\n').split('\n')
    const start = lines.findIndex(line => line === `${name}:`)
    if (start < 0) return undefined
    let end = lines.findIndex((line, index) => index > start && line.trim() && !line.startsWith(' ') && !line.startsWith('#'))
    if (end < 0) end = lines.length
    return lines.slice(start, end).join('\n').trimEnd()
}

function databaseConfig(environment = process.env) {
    return `database:
  chat-web-srm:
    host: ${scalar(environment.HOOKS_MYSQL_HOST?.trim() || 'mysql')}
    port: ${Number(environment.HOOKS_MYSQL_PORT || 3306)}
    database: "chat-web-srm"
    username: ${scalar(environment.HOOKS_MYSQL_USERNAME?.trim() || 'chat_web_hooks_service')}
    password: ${scalar(required('HOOKS_MYSQL_PASSWORD', environment))}
    charset: "utf8mb4"
    timezone: "+08:00"
`
}

function readSendmockMetadataSecret(content) {
    const sendmock = topLevelBlock(content, 'sendmock')
    const matched = sendmock && /^\s+sms_metadata_secret:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*(?:#.*)?$/m.exec(sendmock)
    return matched ? (matched[1] ?? matched[2] ?? matched[3]) : undefined
}

/** 已有 Nacos 配置缺少 SendMock 验签密钥时生成高熵值写入，已有非空值保持不变。 */
function ensureSendmockMetadataSecret(content, secret = randomBytes(32).toString('base64url')) {
    const currentSecret = readSendmockMetadataSecret(content)
    if (currentSecret && currentSecret.trim()) return content
    const sendmock = topLevelBlock(content, 'sendmock')
    if (sendmock) {
        const updatedBlock = /^\s+sms_metadata_secret:/m.test(sendmock)
            ? sendmock.replace(/^(\s+sms_metadata_secret:).*$/m, `$1 ${JSON.stringify(secret)}`)
            : `${sendmock.trimEnd()}\n  sms_metadata_secret: ${JSON.stringify(secret)}`
        return content.replace(sendmock, updatedBlock)
    }
    return `${content.trimEnd()}\n\n# SendMock 原生短信回调 metadata 的 HMAC-SHA256 验签密钥，发送端使用相同值。\nsendmock:\n  sms_metadata_secret: ${JSON.stringify(secret)}\n`
}

const HOOKS_PREFETCH_MIN = 1
const HOOKS_PREFETCH_MAX = 64
const HOOKS_PREFETCH_DEFAULT = 16

function withDefaultPrefetch(rabbitmq) {
    if (/^\s+prefetch:/m.test(rabbitmq)) return rabbitmq
    return `${rabbitmq.trimEnd()}\n  prefetch: ${HOOKS_PREFETCH_DEFAULT}`
}

function createHooksConfig(source, environment = process.env) {
    const gateway = topLevelBlock(source, 'gateway')
    const rabbitmq = topLevelBlock(source, 'rabbitmq')
    if (!gateway || !rabbitmq) throw new Error('来源 Nacos 配置缺少 gateway 或 rabbitmq，无法生成 Hooks 配置')
    if (!/vhost:\s*"?\/chat-sms"?/.test(rabbitmq)) throw new Error('来源 RabbitMQ 配置 vhost 必须为 /chat-sms')
    return ensureSendmockMetadataSecret(`# 服务监听配置。
server:
  # 容器内 HTTP 监听端口：SendMock 状态回调、健康检查和 Swagger。
  port: 5110

# 服务间调用与网关身份上下文验签配置；从现有服务复制，必须与 Gateway 保持一致。
${gateway}

# Hooks 只读取 prefetch 限制计费发件箱并发发布数，不再消费设备回执队列；从 Dispatch 复制。
${withDefaultPrefetch(rabbitmq)}
${databaseConfig(environment)}
`)
}

function validateHooksConfig(content) {
    if (!/^\s+port:\s*5110\s*$/m.test(content)) throw new Error('Hooks Nacos 配置缺少 server.port: 5110')
    if (!/^rabbitmq:/m.test(content) || !content.includes('/chat-sms')) throw new Error('Hooks Nacos 配置缺少 rabbitmq（vhost /chat-sms）')
    if (!content.includes('chat-web-srm:')) throw new Error('Hooks Nacos 配置缺少 database.chat-web-srm')
    const prefetch = Number(/^\s+prefetch:\s*(\d+)/m.exec(content)?.[1])
    if (!Number.isInteger(prefetch) || prefetch < HOOKS_PREFETCH_MIN || prefetch > HOOKS_PREFETCH_MAX) {
        throw new Error(`Hooks RabbitMQ prefetch 必须为 ${HOOKS_PREFETCH_MIN}-${HOOKS_PREFETCH_MAX} 之间的整数`)
    }
    if (!content.includes('service_token:') || !content.includes('secret:')) throw new Error('Hooks Nacos 配置缺少网关凭据')
    const sendmockMetadataSecret = readSendmockMetadataSecret(content)
    if (!sendmockMetadataSecret || sendmockMetadataSecret.trim().length < 32) {
        throw new Error('Hooks Nacos 配置缺少 sendmock.sms_metadata_secret 或密钥长度不足 32 个字符')
    }
    return content
}

async function ensureHooksConfig(environment = process.env) {
    const dataId = environment.NACOS_CONFIG_DATA_ID?.trim() || 'chat-web-hooks-service.yaml'
    const existing = await readConfig(dataId, environment)
    if (existing) {
        const updated = ensureSendmockMetadataSecret(existing)
        validateHooksConfig(updated)
        if (updated !== existing) await writeConfig(dataId, updated, environment)
        return updated !== existing
    }
    const source = await readConfig('chat-web-dispatch-service.yaml', environment)
    if (!source) throw new Error('未找到 chat-web-dispatch-service.yaml，无法复制网关和 RabbitMQ 配置')
    const created = createHooksConfig(source, environment)
    await writeConfig(dataId, validateHooksConfig(created), environment)
    return true
}

/** 网关路由：/api/hooks 去掉前缀后转发到 Hooks 的 /sendmock/sms/webhook。 */
const HOOKS_ROUTE = {
    id: 'hooks-sendmock-webhook',
    prefix: '/api/hooks',
    serviceName: 'chat-web-hooks-service',
    fallbackUrl: 'http://chat-web-hooks-service:5110'
}
/** SendMock 回调开放接口：网关不校验登录态，Hooks 使用 metadata 中的 HMAC-SHA256 签名验真。 */
const HOOKS_PUBLIC_PATH = '/api/hooks/sendmock/sms/webhook'

function ensureGatewayRoute(content, route = HOOKS_ROUTE) {
    if (content.includes(`prefix: ${route.prefix}`) || content.includes(`prefix: "${route.prefix}"`)) return content
    const block = [
        `    - id: ${route.id}`,
        `      prefix: ${route.prefix}`,
        `      serviceName: ${route.serviceName}`,
        `      fallbackUrl: ${route.fallbackUrl}`,
        '      fallbackEnabled: false',
        '      enabled: true',
        ''
    ].join('\n')
    const marker = '    - id: srm\n'
    if (content.includes(marker)) return content.replace(marker, `${block}${marker}`)
    const routesAt = content.indexOf('  routes:\n')
    if (routesAt < 0) throw new Error(`网关配置缺少 routes，无法追加 ${route.prefix}`)
    const insertAt = routesAt + '  routes:\n'.length
    return `${content.slice(0, insertAt)}${block}${content.slice(insertAt)}`
}

function ensurePublicPath(content, path = HOOKS_PUBLIC_PATH) {
    if (new RegExp(`^\\s+- ${path.replace(/[/.]/g, '\\$&')}\\s*$`, 'm').test(content)) return content
    const header = '    publicPaths:\n'
    const at = content.indexOf(header)
    if (at < 0) throw new Error('网关配置缺少 gateway.auth.publicPaths，无法追加 Hooks 公开路径')
    const insertAt = at + header.length
    return `${content.slice(0, insertAt)}      - ${path}\n${content.slice(insertAt)}`
}

async function ensureGatewayConfig(environment = process.env) {
    for (const dataId of ['chat-web-gateway-service.yaml', 'chat-web-gateway-service-development.yaml']) {
        const existing = await readConfig(dataId, environment)
        if (!existing) continue
        const updated = ensurePublicPath(ensureGatewayRoute(existing))
        if (updated !== existing) await writeConfig(dataId, updated, environment)
    }
}

async function main() {
    const created = await ensureHooksConfig()
    await ensureGatewayConfig()
    process.stdout.write(created ? 'Hooks Nacos 配置已创建，网关路由已检查\n' : 'Hooks Nacos 配置已存在且校验通过，网关路由已检查\n')
}

if (require.main === module) {
    main().catch(error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        process.exitCode = 1
    })
}

module.exports = {
    createHooksConfig,
    validateHooksConfig,
    ensureGatewayRoute,
    ensurePublicPath,
    ensureSendmockMetadataSecret,
    readSendmockMetadataSecret,
    HOOKS_PUBLIC_PATH
}
