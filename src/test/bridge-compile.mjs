// 桥接器源码能不能编译 —— 这条用例是补一次真实事故的。
//
// 2026-12-01：组件表改成递归读子装配时，写的是 `component.IsSubAssembly()`。
// `IComponent2` 上没有这个方法（interop 34.3.2.3 编译期直接 CS1061），但当时
// 手边所有用例都是「假 broker + 假 worker」跑 JS 侧的，C# 一行都没编译过：
// 测试 30/30、15/15 全绿，而 build.ps1 一跑就是红的。更糟的是这个错在仓库里
// 躺了一整天没人发现 —— 因为没人跑 build.ps1，bin 里还是 11-27 的旧 exe，
// 旧 exe 当然能跑，于是「测试过了」被当成了「改动能用」。
//
// 所以这里做两件事：
//   1. 真编译一遍 bridge/src/*.cs（csc + 本机 interop 程序集），不产生任何副作用
//      —— 输出到临时目录，不碰 bin/、不重生成 dispatch.generated.mjs。
//   2. 静态盯住那次事故的形状：不许再出现 IComponent2.IsSubAssembly()；递归必须
//      按文档类型判（GetModelDoc2() as IAssemblyDoc）；环保护必须按祖先文档，
//      不许按组件路径去重（否则两台同样的电机只会剩一台）。
//
// 没装 csc 或没有 interop 程序集的机器上直接跳过（退出码 0），不算失败。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = resolve(here, '..')
const bridge = join(src, 'bridge')
const bridgeSrc = join(bridge, 'src')
const bin = join(bridge, 'bin')
const solidworks = 'C:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS'

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) passed++
  else failures.push(`${name}: ${JSON.stringify(detail)}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
}

function findCsc() {
  return [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ].find((path) => existsSync(path))
}

function interopDir() {
  // bin 里那两份是随包发布的，优先用它们：没装 SOLIDWORKS 的机器也能编译检查。
  if (existsSync(join(bin, 'SolidWorks.Interop.sldworks.dll'))) return bin
  if (existsSync(join(solidworks, 'SolidWorks.Interop.sldworks.dll'))) return solidworks
  return null
}

// ---------------------------------------------------------------------------
// 1. 真编译
const csc = findCsc()
const interop = interopDir()
if (!csc || !interop) {
  console.log(`SKIP  桥接器编译检查：${!csc ? '没有 csc.exe' : '没有 SolidWorks interop 程序集'}`)
} else {
  const out = mkdtempSync(join(tmpdir(), 'sw-bridge-compile-'))
  try {
    const sources = readdirSync(bridgeSrc)
      .filter((name) => name.endsWith('.cs'))
      .map((name) => join(bridgeSrc, name))
    check('bridge/src 里有源码', sources.length > 0, sources.length)
    const args = [
      '-nologo',
      '-codepage:65001',
      '-optimize+',
      '-target:exe',
      `-out:${join(out, 'SwBridge-check.exe')}`,
      '-r:System.Web.Extensions.dll',
      '-r:System.Drawing.dll',
      '-r:System.Windows.Forms.dll',
      `-r:${join(interop, 'SolidWorks.Interop.sldworks.dll')}`,
      `-r:${join(interop, 'SolidWorks.Interop.swconst.dll')}`,
      ...sources,
    ]
    let compiled = true
    let output = ''
    try {
      execFileSync(csc, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      compiled = false
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`
    }
    // CS0649 是既有告警（Measure.cs 里几个反序列化字段），只拦错误。
    const errors = output
      .split(/\r?\n/)
      .filter((line) => /: error CS\d+/.test(line))
      .slice(0, 5)
    check('bridge/src/*.cs 编译通过（csc，无 error）', compiled, compiled ? undefined : errors)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 2. 那次事故的形状
const assemblyPath = join(bridgeSrc, 'Assembly.cs')
const assembly = readFileSync(assemblyPath, 'utf8')

check(
  '不再调用 IComponent2.IsSubAssembly()（interop 34.3.2.3 没有这个成员）',
  !/\.IsSubAssembly\s*\(/.test(assembly),
  (assembly.match(/.*\.IsSubAssembly\s*\(.*/) ?? [])[0]?.trim(),
)

check(
  '递归按文档类型判子装配（GetModelDoc2() as IAssemblyDoc）',
  /GetModelDoc2\(\)\s*as\s+IAssemblyDoc/.test(assembly),
)

check('递归有深度上限', /MaxComponentDepth/.test(assembly), undefined)

check(
  '环保护按祖先文档，不按组件路径去重',
  /ancestors\.Contains\(/.test(assembly) && !/seen\.Contains\(componentPath\)/.test(assembly),
  {
    ancestorsGuard: /ancestors\.Contains\(/.test(assembly),
    componentPathDedupe: /seen\.Contains\(componentPath\)/.test(assembly),
  },
)

// 组件表必须「每一件都进表」：同一个文件的两个实例是两件。
check(
  '组件表按实例计数，不去重同名文件',
  /items\.Add\(Describe\(null,\s*component,\s*null\)\)/.test(assembly) &&
    !/if\s*\(\s*seen\.Contains\(/.test(assembly),
)

// ---------------------------------------------------------------------------
console.log(`\n${failures.length === 0 ? 'ALL PASS' : 'FAILED'}  ${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
