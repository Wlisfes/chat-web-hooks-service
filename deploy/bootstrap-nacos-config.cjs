'use strict'

/** 部署前准备 Hooks Nacos 配置，并给网关追加 /api/hooks 路由和回执公开路径。已有配置只校验，不覆盖人工修改。 */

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

/** 从 Skyline 配置取出数据库连接，供 Hooks 写操作日志。不输出密码。 */
function skylineDatabaseBlock(source) {
    const database = topLevelBlock(source, 'database')
    if (!database) throw new Error('Skyline Nacos 配置缺少 database.chat-web-skyline')
    const lines = database.split('\n')
    const start = lines.findIndex(line => line.trim() === 'chat-web-skyline:')
    if (start < 0) throw new Error('Skyline Nacos 配置缺少 database.chat-web-skyline')
    const block = [`  chat-web-skyline:`]
    for (const line of lines.slice(start + 1)) {
        if (line.trim() && !line.startsWith('    ')) break
        block.push(line)
    }
    const content = block.join('\n').trimEnd()
    if (!/host:/.test(content) || !/username:/.test(content) || !/password:/.test(content)) {
        throw new Error('Skyline Nacos 配置 database.chat-web-skyline 缺少连接字段')
    }
    return content
}

/** 已有 Hooks 配置缺少 Skyline 库时补上，已有节点不覆盖。 */
function ensureSkylineDatabase(content, skylineConfig) {
    if (content.includes('chat-web-skyline:')) return content
    const block = skylineDatabaseBlock(skylineConfig)
    if (/^database:/m.test(content)) return content.replace(/^database:\n/m, `database:\n${block}\n`)
    return `${content.trimEnd()}\ndatabase:\n${block}\n`
}

const HOOKS_PREFETCH_MIN = 1
const HOOKS_PREFETCH_MAX = 64
const HOOKS_PREFETCH_DEFAULT = 16

/** 回执写回并发度 = RabbitMQ prefetch；设为 1 可回到逐条串行。 */
function resolveHooksPrefetch(environment = process.env) {
    const raw = environment.HOOKS_PREFETCH?.trim()
    if (!raw) return HOOKS_PREFETCH_DEFAULT
    const value = Number(raw)
    if (!Number.isInteger(value) || value < HOOKS_PREFETCH_MIN || value > HOOKS_PREFETCH_MAX)
        throw new Error(`HOOKS_PREFETCH 必须是 ${HOOKS_PREFETCH_MIN}-${HOOKS_PREFETCH_MAX} 之间的整数`)
    return value
}

function withPrefetch(rabbitmq, prefetch) {
    if (/^\s+prefetch:/m.test(rabbitmq)) return rabbitmq.replace(/prefetch:\s*\d+/, `prefetch: ${prefetch}`)
    return `${rabbitmq.trimEnd()}\n  prefetch: ${prefetch}`
}

/** 幂等把已有 Hooks 配置的 prefetch 提升到当前目标值。 */
function ensurePrefetch(content, prefetch) {
    const rabbitmq = topLevelBlock(content, 'rabbitmq')
    if (!rabbitmq) return content
    return content.replace(rabbitmq, withPrefetch(rabbitmq, prefetch))
}

function createHooksConfig(source, environment = process.env) {
    const gateway = topLevelBlock(source, 'gateway')
    const rabbitmq = topLevelBlock(source, 'rabbitmq')
    if (!gateway || !rabbitmq) throw new Error('来源 Nacos 配置缺少 gateway 或 rabbitmq，无法生成 Hooks 配置')
    if (!/vhost:\s*"?\/chat-sms"?/.test(rabbitmq)) throw new Error('来源 RabbitMQ 配置 vhost 必须为 /chat-sms')
    return `# 服务监听配置。
server:
  # 容器内 HTTP 监听端口：设备回执、健康检查和 Swagger。
  port: 5110

# 服务间调用与网关身份上下文验签配置；从现有服务复制，必须与 Gateway 保持一致。
${gateway}

# 回执转发到 /chat-sms 虚拟主机的回执队列，由 Hooks 并发写回；从 Dispatch 复制。
# prefetch 同时决定未确认消息数与写回并发度，设为 1 可回到逐条串行。
${withPrefetch(rabbitmq, resolveHooksPrefetch(environment))}
${databaseConfig(environment)}
`
}

function validateHooksConfig(content) {
    if (!/^\s+port:\s*5110\s*$/m.test(content)) throw new Error('Hooks Nacos 配置缺少 server.port: 5110')
    if (!/^rabbitmq:/m.test(content) || !content.includes('/chat-sms')) throw new Error('Hooks Nacos 配置缺少 rabbitmq（vhost /chat-sms）')
    if (!content.includes('chat-web-srm:')) throw new Error('Hooks Nacos 配置缺少 database.chat-web-srm')
    if (!content.includes('chat-web-skyline:')) throw new Error('Hooks Nacos 配置缺少 database.chat-web-skyline')
    const prefetch = Number(/^\s+prefetch:\s*(\d+)/m.exec(content)?.[1])
    if (!Number.isInteger(prefetch) || prefetch < HOOKS_PREFETCH_MIN || prefetch > HOOKS_PREFETCH_MAX)
        throw new Error(`Hooks RabbitMQ prefetch 必须为 ${HOOKS_PREFETCH_MIN}-${HOOKS_PREFETCH_MAX} 之间的整数`)
    if (!content.includes('service_token:') || !content.includes('secret:')) throw new Error('Hooks Nacos 配置缺少网关凭据')
    return content
}

async function ensureHooksConfig(environment = process.env) {
    const dataId = environment.NACOS_CONFIG_DATA_ID?.trim() || 'chat-web-hooks-service.yaml'
    const skyline = await readConfig('chat-web-skyline-service.yaml', environment)
    if (!skyline) throw new Error('未找到 chat-web-skyline-service.yaml，无法复制 database.chat-web-skyline')
    const existing = await readConfig(dataId, environment)
    if (existing) {
        const updated = ensurePrefetch(ensureSkylineDatabase(existing, skyline), resolveHooksPrefetch(environment))
        validateHooksConfig(updated)
        if (updated !== existing) await writeConfig(dataId, updated, environment)
        return updated !== existing
    }
    const source = await readConfig('chat-web-dispatch-service.yaml', environment)
    if (!source) throw new Error('未找到 chat-web-dispatch-service.yaml，无法复制网关和 RabbitMQ 配置')
    const created = ensureSkylineDatabase(createHooksConfig(source, environment), skyline)
    await writeConfig(dataId, validateHooksConfig(created), environment)
    return true
}

/** 网关路由：/api/observe 去掉前缀后转发到 Hooks 的 /simbank/webhook。 */
const HOOKS_ROUTE = {
    id: 'observe-webhook',
    prefix: '/api/observe',
    serviceName: 'chat-web-hooks-service',
    fallbackUrl: 'http://chat-web-hooks-service:5110'
}
/** 设备回执开放接口：网关不校验登录态，Hooks 也不校验签名。 */
const HOOKS_PUBLIC_PATH = '/api/observe/simbank/webhook'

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
    ensureSkylineDatabase,
    ensurePrefetch,
    resolveHooksPrefetch,
    skylineDatabaseBlock,
    HOOKS_PUBLIC_PATH
}
