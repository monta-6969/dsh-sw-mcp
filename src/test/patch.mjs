// 用预设**真正挂上去的那条命令**起 MCP server，做完握手再列工具。
//
// 为什么要这样测：新会话里 mcp__sw__* 出不来时，可能是 preset 没挂上，也可能是
// 这条 command/args 写错了。这里把第二种可能单独排掉 —— 它跑的是同一份配置。
//
// 2026-11-28 起 mcp-sw 不再是 cordis.patch.yml 里写死的 command/args，而是
// preset/sw-mcp-link.js 在装配时按自身位置算出来再 ctx.plugin 挂上。所以这里
// 不再解析 YAML 文本，直接调那个模块的 resolveMcpConfig()，拿到的就是真实挂载参数。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { resolveMcpConfig } from '../preset/sw-mcp-link.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

// 解释器由 resolveMcpConfig 决定：测试进程的 execPath 就是 node.exe，与生产路径同一段逻辑。
const { config } = resolveMcpConfig(join(root, 'preset'))
console.log('serverName :', config.serverName)
console.log('command    :', config.command)
console.log('args       :', config.args)

if (!config.command || config.args.length === 0) {
  console.error('sw-mcp-link 算不出 command/args')
  process.exit(1)
}

const serverName = config.serverName
// 只验 command/args 能起 server 并列出工具；不带 config.env，否则 SW_MCP_BROKER_ENSURE 会去拉 SOLIDWORKS。
// broker 路径由 test/broker*.mjs 单独覆盖。
const child = spawn(config.command, config.args, { stdio: ['pipe', 'pipe', 'inherit'] })
let buffer = ''
let nextId = 1
const waiters = new Map()

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    const waiter = waiters.get(message.id)
    if (!waiter) continue
    waiters.delete(message.id)
    waiter(message.result ?? message.error)
  }
})

const send = (method, params) =>
  new Promise((resolvePromise, rejectPromise) => {
    const id = nextId++
    waiters.set(id, resolvePromise)
    // 起不来的进程只会静默不回答，超时必须自己设。
    setTimeout(() => rejectPromise(new Error(`${method} 超时`)), 60_000)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })

try {
  const init = await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'patch-probe', version: '0' },
  })
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
  console.log('server     :', init.serverInfo?.name, init.serverInfo?.version)

  const { tools = [] } = await send('tools/list', {})
  const prefixed = tools.map((t) => `mcp__${config.serverName}__${t.name}`)
  console.log('tools      :', prefixed.join(', '))

  // status 已划进按需的 workspace_ops，默认工具面上没有；这里用核心的 preflight 握手。
  const probe = await send('tools/call', { name: 'workspace', arguments: { action: 'preflight' } })
  const payload = JSON.parse(probe.content?.[0]?.text ?? '{}')
  console.log('preflight  :', payload.status, '|', String(payload.summary ?? '').slice(0, 80))

  const ok = prefixed.length >= 8 && prefixed.every((n) => n.startsWith(`mcp__${config.serverName}__`))
  console.log(ok ? '\nPASS  patch 里的命令能起 server，工具前缀正确' : '\nFAIL  工具数量或前缀不对')
  if (!ok) process.exitCode = 1
} catch (error) {
  console.error('\nFAIL ', error.message)
  process.exitCode = 1
} finally {
  child.kill()
}
