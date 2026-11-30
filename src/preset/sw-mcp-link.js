/**
 * SW MCP 的挂载层：把 server/server.mjs 接到 DSH 的 MCP 客户端上。
 *
 * 为什么不是一个 static 的 @deepseek-ai/dsh-mcp-client 行（与 dsh-eplan/preset/mcp-link.js 同理）：
 * MCP 客户端要的是「可执行文件 + 参数」的绝对路径，而包装到哪台机器、哪个目录
 * 是装的时候才知道的。以前这里写死 `C:\Users\…\插件\dsh-sw建模自动化\src\server\server.mjs`，
 * 项目目录一改名（插件 → dsh插件）服务端就起不来。
 * 这里在装配时按 import.meta.url 算出自己的路径，再用 ctx.plugin 把 MCP 客户端挂上，
 * 于是 link: 装、github: 装、npm 装、目录改名，都是同一份配置。
 *
 * 以前那一行里的环境变量与超时原样保留在下面：它们是 SW broker 的运行参数，不是路径。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'sw-mcp-link'

// 不在这里静态 import @deepseek-ai/dsh-mcp-client：解析失败会让整个模块加载失败，
// 预设里挂在这一行上的一切跟着消失，用户看到的是「这个模式不见了」。
// 改成 apply 里动态 import 并吞掉失败：最坏情况是 SW 工具没挂上，预设本身照常出现。
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'

const here = dirname(fileURLToPath(import.meta.url))

/** 解释器：Electron/Node 的 execPath 若是 node 就用它，否则在 PATH 上找 node.exe，都没有就回 execPath。 */
function resolveNode(env = process.env) {
  const exe = process.execPath
  if (exe && /[\\/]node(\.exe)?$/i.test(exe)) return exe

  const paths = (env.PATH ?? '').split(';').filter(Boolean)
  const names = process.platform === 'win32' ? ['node.exe'] : ['node']
  for (const dir of paths) {
    for (const name of names) {
      const candidate = join(dir, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // PATH 里可能有读不了的目录，跳过。
      }
    }
  }
  return exe // 最后一条路：Electron 自带的 node，需要下面那个开关。
}

/** broker 的运行参数：与原来写死在 cordis.patch.yml 里的那一组一字不差。 */
const SW_ENV = {
  // 默认走共享 broker：重操作提交给常驻实例 worker，首调用可自动拉起 SW。
  SW_MCP_BROKER: '1',
  SW_MCP_BROKER_ENSURE: '1',
  // 并行通道池：每个 designId 固定落在一条通道上，各自绑一个 SOLIDWORKS。
  SW_MCP_LANES: '4',
  SW_MCP_MAX_INSTANCES: '6',
  // 空闲 worker 的回收时间：存盘后没人用的实例 5 分钟就退出，避免实例积压。
  SW_MCP_WORKER_IDLE_MS: '300000',
}

/**
 * 算出交给 @deepseek-ai/dsh-mcp-client 的那份 config。纯函数、不碰 ctx，
 * 测试直接拿它当「真正挂上去的命令」用（test/patch.mjs、test/presets.mjs）。
 *
 * @param {string} baseUrl 本文件所在目录（默认按 import.meta.url 算），测试可注入
 * @param {object} env    环境变量来源（默认 process.env），测试可注入
 */
export function resolveMcpConfig(baseUrl = here, env = process.env) {
  const server = join(baseUrl, '..', 'server', 'server.mjs')
  const explicit = env.SW_MCP_NODE
  // 显式指定的解释器优先；否则 execPath 是 node 就用它，再否则在 PATH 上找。
  const command = explicit && existsSync(explicit) ? explicit : resolveNode(env)

  // 只有在退到 Electron 自带 node 时才需要这个开关；普通 node.exe 不需要。
  const isElectron = !/[\\/]node(\.exe)?$/i.test(command)
  return {
    server,
    exists: existsSync(server),
    config: {
      serverName: 'sw',
      transport: 'stdio',
      command,
      args: [server],
      env: { ...SW_ENV, ...(isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      // 一次 build / 装配 / 出图可以跑几分钟，默认 60 秒会误杀。
      toolCallTimeoutMs: 300000,
      // SW 没开会连不上：这里不抛，让预设照常起来，由 catalog(status) 给出可执行的提示。
      failOnStartupError: false,
    },
  }
}

export async function apply(ctx) {
  const { server, exists, config } = resolveMcpConfig()
  if (!exists) {
    process.stderr.write(`[sw] 缺少 MCP 服务端 ${server}（包装坏了？重装一次 dsh-sw-preset）\n`)
    return
  }

  let McpClient
  try {
    McpClient = await import(MCP_CLIENT)
  } catch (error) {
    process.stderr.write(
      `[sw] 挂不上 MCP 客户端（${MCP_CLIENT}）: ${error instanceof Error ? error.message : String(error)}\n` +
        `[sw] SW 工具这次不可用；预设其它部分照常。检查 DSH 版本是否与 peerDependencies 匹配。\n`,
    )
    return
  }

  ctx.plugin(McpClient, config)
  process.stderr.write(`[sw] MCP 服务端: ${server}\n[sw] 解释器: ${config.command}\n`)
}
