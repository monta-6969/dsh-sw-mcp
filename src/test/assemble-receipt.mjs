// 装配回执的判定回归：改名/存盘失败时，总回执不许报 ok。
//
// 报告的原样复现（2026-12-01）：
//   要求的实例名没改成、也没保存，装配仍报 status:"ok", saved:true。
//   用真实 MCP 服务端 + 模拟桥接器跑出来，改名回执是 renamed:false, saved:false，
//   而总回执照样 ok —— 因为总判定沿用了**改名之前**那次 componentInsert 的 saved。
//
// 时间线是这样的（这也是它为什么一直没被发现）：
//   1. componentInsert 插完零件，自己存了一次盘 → saved:true。这是真的。
//   2. 实例名不能在那次调用里改（重建会把名字退回 part-1），所以 server 事后
//      另起 componentRename 逐件补刀。那一次**自己又存了一次盘**。
//   3. 第 2 步的 renamed / saved 只写进了 changes.instanceNames，从来没有参与
//      `complete` 的计算。于是盘上还是 part-1，回包说「装配体已存入 N 个零件」。
//
// 这条用例用假 broker + 假 worker，不需要 SOLIDWORKS：
//   - 改名成功、存盘成功 → ok
//   - 改名失败（renamed:false）→ 不许 ok，summary 要说出「实例名没改成」
//   - 改名成功但存盘失败（saved:false）→ 不许 ok，summary 要说出「没保存」
//   - 没有要求实例名的老路子 → 判定不受影响（别把正常装配判成失败）
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSession } from './lib/mcp.mjs'
import { BrokerClient } from '../server/broker/client.mjs'

const root = mkdtempSync(join(tmpdir(), 'sw-assemble-receipt-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) passed++
  else failures.push(`${name}: ${JSON.stringify(detail)}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
}

/**
 * 假 worker：装配四步都认，**改名与存盘的结果由脚本参数决定**。
 *
 * `RENAME_SAVED=0` 造的就是报告里那个回执：renamed:false, saved:false。
 * `INSERT_SAVED` 永远为 true —— 那正是「沿用改名前的保存结果」的由来：
 * 插零件那一次确实存过盘，坏的是改名之后没再确认。
 */
function fakeWorkerSource(opsPath, { renameOk, renameSaved, insertSaved }) {
  return `
import { appendFileSync } from 'node:fs'
const OPS = ${JSON.stringify(opsPath)}
const NL = String.fromCharCode(10)
let serial = 1
function record(op, args) {
  appendFileSync(OPS, JSON.stringify({ op, args }) + NL)
}
function handle(op, args) {
  switch (op) {
    case 'instances': return { result: { instances: [] } }
    case 'version': return { result: { ready: true, revision: 'fake-receipt' } }
    case 'status': return { result: { ready: true, revision: 'fake-receipt', documents: [] } }
    case 'cleanup': return { result: { closed: [], remaining: 0, skippedUnknown: 0, skippedOtherSession: 0 } }
    case 'assemblyNew': {
      const title = '装配体' + serial
      serial += 1
      return { result: { document: { title, path: args.path ?? '', type: 'assembly' }, saved: Boolean(args.path), designId: args.designId ?? ('created:' + title) } }
    }
    case 'componentInsert':
      // namesToApply 就是「这次没改、改名要另起一次」的那份账。
      return { result: {
        assembly: { title: '装配体1', path: args.path ?? '' },
        inserted: (args.components ?? []).map((c) => ({ name: 'part-1', path: c.path, placement: 'bbox-center' })),
        failed: [],
        skipped: [],
        // 插零件这一次的存盘结果：报告里的总判定就是错在沿用了它。
        saved: ${insertSaved ? 'true' : 'false'},
        componentCount: (args.components ?? []).length,
        namesToApply: (args.components ?? [])
          .filter((c) => c && c.instanceName)
          .map((c) => ({ name: 'part-1', instanceName: c.instanceName })),
      } }
    case 'componentRename':
      return { result: {
        requested: args.instanceName,
        name: ${renameOk ? 'args.instanceName' : "'part-1'"},
        renamed: ${renameOk ? 'true' : 'false'},
        via: 'SetComponentName',
        // 改名那一步自己存了一次盘，这是盘上名字落不落定的唯一证据。
        saved: ${renameSaved ? 'true' : 'false'},
      } }
    default:
      return { error: { code: 'FAKE_UNKNOWN_OP', message: op } }
  }
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf(NL)) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let request
    try { request = JSON.parse(line) } catch { continue }
    const { id, op, ...args } = request
    record(op, args)
    let outcome
    try { outcome = handle(op, args) } catch (error) {
      outcome = { error: { code: 'FAKE_WORKER_ERROR', message: String(error && error.message ? error.message : error) } }
    }
    const payload = outcome.error ? { id, ok: false, error: outcome.error } : { id, ok: true, ...outcome.result }
    process.stdout.write(JSON.stringify(payload) + NL)
  }
})
process.stdin.on('end', () => process.exit(0))
`
}

const sessions = []
async function openAsmSession(name, workerOptions) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const opsPath = join(dir, 'ops.jsonl')
  writeFileSync(opsPath, '')
  const workerPath = join(dir, 'fake-worker.mjs')
  writeFileSync(workerPath, fakeWorkerSource(opsPath, workerOptions))
  const pipe = '\\\\.\\pipe\\sw-assemble-receipt-' + process.pid + '-' + Date.now() + '-' + name
  const env = {
    ...process.env,
    SW_MCP_BROKER: '1',
    SW_MCP_BROKER_PIPE: pipe,
    SW_MCP_BROKER_DIR: join(dir, 'broker'),
    SW_MCP_BROKER_WORKER_CMD: JSON.stringify([process.execPath, workerPath]),
    SW_MCP_DATA: join(dir, 'data'),
    SW_MCP_INSTANCES_FILE: join(dir, 'instances.json'),
    SW_MCP_TEST: '1',
    SW_MCP_SESSION_SWEEP: '1',
  }
  // 绝不探 ROT、绝不启动 SOLIDWORKS。
  delete env.SW_MCP_BROKER_ENSURE
  delete env.SW_MCP_SESSION_ID
  delete env.SW_MCP_BROKER_INSTANCE
  const session = openSession({ env })
  const ctx = { name, dir, pipe, opsPath, session }
  sessions.push(ctx)
  await session.start()
  return ctx
}

async function closeAsmSession(ctx) {
  try { ctx.session.close() } catch { /* 已经退了 */ }
  try {
    const client = await BrokerClient.connect({ pipe: ctx.pipe, spawnIfMissing: false, timeoutMs: 3000 })
    try { await client.request('shutdown', {}, { timeoutMs: 2000 }) } finally { client.close() }
  } catch { /* broker 已经没了 */ }
  await sleep(250)
  try { rmSync(ctx.dir, { recursive: true, force: true }) } catch { /* 占用中的文件留到下一轮 */ }
}

function readOps(ctx) {
  try {
    return readFileSync(ctx.opsPath, 'utf8').split('\n').map((line) => line.trim())
      .filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** 装配入口是 user-facing 的 assembly 工具（非核心组，要先生效）。 */
async function activateAssembly(ctx) {
  const activated = await ctx.session.tool('catalog', { action: 'activate', capability: 'assembly' })
  if (activated?.status === 'failed') throw new Error(`catalog.activate 失败：${activated?.summary ?? ''}`)
}

const assembleArgs = {
  components: [{ path: 'D:\\fake\\part-a.SLDPRT', x: 0, y: 0, z: 0, instanceName: 'drawer-left' }],
  outputPath: 'D:\\fake\\drawer-asm.SLDASM',
}

// ── 1. 报告的原始形状：改名回执 renamed:false, saved:false ──────────────
{
  console.log('\n--- 改名失败（报告里的原样）---')
  const ctx = await openAsmSession('rename-failed', { renameOk: false, renameSaved: false, insertSaved: true })
  try {
    await activateAssembly(ctx)
    const result = await ctx.session.tool('assembly', { action: 'assemble', ...assembleArgs })
    const renames = readOps(ctx).filter((entry) => entry.op === 'componentRename')
    console.log(`  componentRename 调用次数：${renames.length}`)
    console.log(`  instanceNames：${JSON.stringify(result.changes?.instanceNames)}`)
    console.log(`  summary：${result.summary}`)

    check('确实走了改名那一步', renames.length === 1, renames.length)
    check('改名回执被如实记下', result.changes?.instanceNames?.[0]?.renamed === false,
      result.changes?.instanceNames)
    // 核心断言：这正是报告里那一条 —— 以前这里是 ok / true。
    check('改名失败不许报 ok', result.status !== 'ok', { status: result.status, summary: result.summary })
    check('saved 不许沿用改名之前那次的结果', result.changes?.saved !== true,
      { saved: result.changes?.saved })
    check('summary 要点名「实例名没改成」', /实例名没改成/.test(result.summary ?? ''), result.summary)
    check('nextActions 告诉下一步该查什么',
      (result.nextActions ?? []).some((item) => /实例名没落定/.test(item)), result.nextActions)
  } finally {
    await closeAsmSession(ctx)
  }
}

// ── 2. 改名成功但存盘失败：盘上还是旧名字，同样不许报 ok ────────────────
{
  console.log('\n--- 改名成功、存盘失败 ---')
  const ctx = await openAsmSession('rename-unsaved', { renameOk: true, renameSaved: false, insertSaved: true })
  try {
    await activateAssembly(ctx)
    const result = await ctx.session.tool('assembly', { action: 'assemble', ...assembleArgs })
    console.log(`  summary：${result.summary}`)
    check('改名成功但没写盘，不许报 ok', result.status !== 'ok', { status: result.status, summary: result.summary })
    check('saved 必须是 false', result.changes?.saved === false, result.changes?.saved)
    check('summary 要点名没保存', /没有确认保存/.test(result.summary ?? ''), result.summary)
  } finally {
    await closeAsmSession(ctx)
  }
}

// ── 3. 改名与存盘都成功：判定必须仍然是 ok（别把正常装配判成失败）──────
{
  console.log('\n--- 改名与存盘都成功 ---')
  const ctx = await openAsmSession('all-good', { renameOk: true, renameSaved: true, insertSaved: true })
  try {
    await activateAssembly(ctx)
    const result = await ctx.session.tool('assembly', { action: 'assemble', ...assembleArgs })
    console.log(`  summary：${result.summary}`)
    check('成功路径仍然报 ok', result.status === 'ok', { status: result.status, summary: result.summary })
    check('saved 是 true', result.changes?.saved === true, result.changes?.saved)
    check('改名结果如实回出', result.changes?.instanceNames?.[0]?.renamed === true,
      result.changes?.instanceNames)
    check('组件名换成落定后的名字',
      result.changes?.components?.[0]?.name === 'drawer-left',
      result.changes?.components?.[0]?.name)
  } finally {
    await closeAsmSession(ctx)
  }
}

// ── 4. 没要求实例名的老路子：不能被新判定误伤 ─────────────────────────
{
  console.log('\n--- 不要求实例名（向后兼容）---')
  const ctx = await openAsmSession('no-rename', { renameOk: true, renameSaved: true, insertSaved: true })
  try {
    await activateAssembly(ctx)
    const result = await ctx.session.tool('assembly', {
      action: 'assemble',
      components: [{ path: 'D:\\fake\\part-b.SLDPRT', x: 0, y: 0, z: 0 }],
      outputPath: 'D:\\fake\\plain-asm.SLDASM',
    })
    const renames = readOps(ctx).filter((entry) => entry.op === 'componentRename')
    console.log(`  summary：${result.summary}`)
    check('没要求实例名就不该调改名', renames.length === 0, renames.map((entry) => entry.args))
    check('老路子仍然报 ok', result.status === 'ok', { status: result.status, summary: result.summary })
  } finally {
    await closeAsmSession(ctx)
  }
}

for (const ctx of sessions) {
  try { ctx.session.close() } catch { /* 已退 */ }
}
await sleep(200)

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.log(`  FAILED: ${failure}`)
try { rmSync(root, { recursive: true, force: true }) } catch { /* 下一轮再清 */ }
process.exit(failures.length === 0 ? 0 : 1)
