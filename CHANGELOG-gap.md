# 变更记录（本文件只记这两道缺口）

插件原来没有 CHANGELOG，版本信息在 `src/package.json`（0.6.0）。按仓库惯例，变更说明写进
commit message；这份文件是给「接着做的人」的定点记录，两份缺口各自的文件、行号、实测结论。

日期：2026-11-27　目标机：SOLIDWORKS Design Premium 2026 SP3.2 / interop 34.3.2.3 / pid 3152
使用说明：`docs/assembly-components.md`

---

## 缺口 1：读不出装配组件表 —— 已修

**症状**：`inspect` 的 action 枚举只有 model/faces/bodies/sketch/figure/measure，没有 assembly；
`assembly` 工具没有读动作。ASM-040 重建后无法回读「有哪些组件、各自位姿、组件名」。

**改了什么**

| 文件 | 位置 | 改动 |
|---|---|---|
| `src/bridge/src/Assembly.cs` | `Components`（443 行） | 增加 `names[]`；文档说明这是缺口要的读数 |
| `src/bridge/src/Assembly.cs` | `Describe`（701 行） | 增加 `pose{origin,axes}` / `poseArray` / `nested`：位姿改用 `IComponent2.GetTotalTransform`（累积到顶层），`nested` 用 `IsRoot()` 判 |
| `src/server/tool-face.mjs` | `TOOL_SPLITS.model` 的 assembly 组（243 行） | actions 增加 `components` |
| `src/server/server.mjs` | `case 'components'`（3772 行） | 新动作：读组件表并回 `changes.{count,names,components,interference}` |

**实测**（`_scratch/bridge-gap/E2E-SRV-s1.SLDASM`，两件探针，`placement:"origin"`）：

```
"names": ["probe-a","probe-b"],
"components": [
  { "name":"probe-a", "fixed":false, "box":[-10,40,0,10,60,10],
    "pose":{"origin":[0,50,0],"axes":[1,0,0,0,1,0,0,0,1]}, "nested":false },
  { "name":"probe-b", "fixed":true,  "box":[90,-10,0,110,10,10],
    "pose":{"origin":[100,0,0],"axes":[1,0,0,0,1,0,0,0,1]}, "nested":false }
]
```

插入 `[100,0,0]` / `[0,50,0]` → 回读同值，误差 0.000 mm（要求 ≤0.001）。
子装配另测通过一次：位姿 `[200,0,0]` 是装配坐标的绝对值（同一路径随后崩过一次，见文末「遗留」）。

`nested` 的判定改过两次，都以实测为准：`GetParent`（本机对 COM 代理回 null）和 `IsRoot`
（对普通顶层件也回 false）都不可靠，最后改成比 `Transform2` 与 `GetTotalTransform`
是否相等 —— 相等就是顶层件（这一级的变换已经是绝对的）。

**成不成**：成。

---

## 缺口 2：instanceName 不生效 —— 已修（有前提，见下）

**症状**：请求 `probe-b`，回包是 `CADPROBE-B-1`；按名字调 `componentRotate` 回 `COMPONENT_NOT_FOUND`。

**根因**（不是「桥接器没收到」也不是「AddComponent5 忽略」）

1. 桥接器**收到了** `instanceName`，也确实去写 `IComponent2.Name2`。但本机这个 setter 是哑的：
   不抛异常、回读不变。以前只回读一次就报 `INSTANCE_NAME_FAILED`，调用方拿到的仍是 `CADPROBE-B-1`。
2. 真正生效的是装配特征树里那件组件的 `Reference` 特征：改 `IFeature.Name` 之后
   `IComponent2.Name2` 才跟着变、`GetComponentByName` 才认。
3. 更关键：**在插零件的那一次调用里改名，调用结束就被特征树重建退回去**；同样的改名换成
   独立的一次调用就稳定生效（重建、存盘、换进程重开都在）。

**改了什么**

| 文件 | 位置 | 改动 |
|---|---|---|
| `src/bridge/src/Assembly.cs` | 新增 `ComponentRename`（1659 行） | 独立 op：按当前名找件 → 改名 → 回读 → 存盘，回 `{requested,previous,name,renamed,via,saved}` |
| `src/bridge/src/Assembly.cs` | 新增 `Rename`（1715 行）/ `FindComponentFeature`（1765 行） | 先试 `Name2`（写了立即回读），没变再改 `Reference` 特征；两步都不成就返回**实际名字** |
| `src/bridge/src/Assembly.cs` | `Insert`（142 行） | 不再在里面改名；改为回 `namesToApply[{name,instanceName}]` |
| `src/bridge/src/Assembly.cs` | `RotateComponent`（1825 行）/ `TranslateComponent`（1549 行） | 回包增加 `componentRequested` / `instanceNameDropped`，`component` 改成改完之后的实际名 |
| `src/bridge/src/Operations.cs` | `SupportedOps`（29 行）/ `DispatchUnlocked`（187 行） | 登记并分派 `componentRename` |
| `src/server/server.mjs` | `case 'assemble'`（3806 行，改写名在 3869 行） | 插完逐件补 `componentRename`，把落定名写回 `components[]`，并回 `changes.instanceNames` |

**实测**

```
// assemble 回包
"instanceNames": [
  { "requested":"probe-b","resolvedName":"probe-b","renamed":true,"via":"IFeature.Name","saved":true },
  { "requested":"probe-a","resolvedName":"probe-a","renamed":true,"via":"IFeature.Name","saved":true }
]
// componentRotate（按 probe-b 调）
"summary": "已转动 probe-b 30°（z 轴，装配坐标系）；新位姿 origin (100,0,0)；centerDrift 0 mm"
"component": "CADPROBE-A-2", "instanceNameDropped": true,
"pose": { "origin":[100,0,0], "axes":[0.866025,-0.5,0,0.5,0.866025,0,0,0,1] }
```

**成不成**：按名字调用**成了**（`COMPONENT_NOT_FOUND` 消失，转角/位姿都对得上）。
但有一个本机限制，**做不到「一直保持」**：任何位姿变换（`SetTransformAndSolve3` 走完）
都会把实例名退回默认名。这不是桥接器能绕开的 —— 所以两个动作都如实回
`instanceNameDropped:true` 和改完之后的实际名，调用方按回包名字继续调。
替代方案：名字要在变换之后还成立，只能每次变换后补一次 `componentRename`（桥接器已提供该 op）。

---

## 顺手修掉的一个崩溃

`Insert` 里 `((IPartDoc)partDoc).GetPartBox(...)` 对**子装配**强转得到 null，随即解引用 →
`NullReferenceException`，插子装配必崩（缺口 1 的嵌套位姿验收根本跑不起来）。已加判空：
插子装配现在正常，`nested:true`。

## 构建与测试

- `powershell -File src\bridge\build.ps1` 通过（csc，0 error；Measure.cs 的 CS0649 是既有告警）。
- 新增/修改的探针与用例在 `_scratch\bridge-gap\`（不入库）：`e2e-server.mjs`（两道缺口端到端）、
  `e2e-nested.mjs`（子装配位姿 + 平移）、`exp-tail.mjs`（改名时机三组对照）。
- 未跑 `src\test\suite.mjs` 全量（它会自己起 SOLIDWORKS 实例，与 3152 抢 COM 焦点）；
  本次验证一律复用 3152，未新建实例。

## 遗留：验证过程中 SOLIDWORKS 崩了一次

2026-11-27 01:44，验证子装配插入时 SOLIDWORKS（当时是 3152）**崩溃退出**：
Application 日志 Event 1000，`SLDWORKS.exe` 34.3.2.3 / 故障模块 `ntdll.dll` /
异常代码 `0xc0000374`（STATUS_HEAP_CORRUPTION = 堆损坏）。桥接器当时回的是
`RPC_S_CALL_FAILED (0x800706BE)`，也就是被崩掉的进程把在途 COM 调用带走了。

这是本机既有问题，不是本次改动引入的：`Assembly.cs` 文件头注释早就记着
「`InsertImportedComponent` …… a second call in the same process took SOLIDWORKS down
with RPC_S_CALL_FAILED」。本次把子装配插崩的**那处 null 解引用**已经修掉（见上），
但 **一次进程里插入多件** 仍可能触发堆损坏 —— 这一层没有找到规避手段，不建议声称已解决。

结论口径：**两个缺口的功能都实测通过**（平铺两件装配，见上面的读数）；
**子装配 + 多件插入的稳定性不在本次交付范围内**，已知会崩，用的时候按 designId 分多次调用、
每批少量插入并先存盘。

