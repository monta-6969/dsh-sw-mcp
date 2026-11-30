# 装配组件表与实例名（补的两个缺口）

两道缺口都是现场实测出来的，这里只写「下一个会话照着怎么用」，不重复实现细节。

- 缺口 1：读不出装配组件表 —— `inspect` 只有 model/faces/bodies/sketch/figure/measure，没有 assembly；
  `assembly` 工具也没有读动作。整机装配验证（ASM-040 重建后回读）无从判定。
- 缺口 2：`instanceName` 不生效 —— 请求 `probe-b`，回包却是 `CADPROBE-B-1`；按名字调
  `componentRotate` 回 `COMPONENT_NOT_FOUND`。

两个都已修好并有真机读数。下面每条都写明「回包里读哪个字段」，别按请求参数猜。

---

## 一、新动作：`assembly { action: "components" }`

前提：`catalog action="activate" capability="assembly"`（`assembly` 是按需工具），并且目标装配
已经登记过 `designId`（`assemble` 建的、或 `workspace open` 开的那份）。

### 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `action` | 是 | 固定 `"components"` |
| `designId` | 建议 | 要读哪份装配。省略时读当前装配体 —— 多份装配同时开着时那就是「碰运气」 |

### 返回结构

```
status / summary / designId / timings      —— 与其他工具同一套信封
changes.assembly      { title, path }
changes.count         组件数
changes.names         ["probe-a","probe-b"]      ← 调 componentRotate 就抄这里
changes.components[]  每件一条：
    name              组件实例名（**实际名字**，不是请求里写的那个）
    path              零件/子装配的磁盘路径
    fixed             是否被固定
    suppressed        是否压缩
    box               [minX,minY,minZ,maxX,maxY,maxZ] 装配坐标 mm；子装配可能为 null
    pose.origin       [x,y,z] 装配坐标系**绝对**位姿，mm
    pose.axes         3×3 旋转阵，行主序（9 个数）
    poseArray         16 元 SW 数组 [R00..R22,Tx,Ty,Tz,1,0,0,0]，平移量单位米
    nested            true = 装配的特征变换与绝对变换不一致（判不出来时是 null，别当 false 用）
    origin            同 pose.origin（保留旧字段名，历史调用方还在用）
    transform         本次调用读到的那个变换（顶层件等于 pose）
changes.interference  { available, count, volumeMm3, coincidentCount, pairs, rule }
```

`pose` 取自 `IComponent2.GetTotalTransform`（含所有父装配的累积变换），**不是** `Transform2`。
顶层件两者相等，子装配件只有 `GetTotalTransform` 才是绝对位姿 —— 整机验收读 `pose.origin`。

### 例

```jsonc
// 请求
{ "action": "components", "designId": "e2e-s1" }
// 回包（截取，实测）
"changes": {
  "count": 2,
  "names": ["probe-a", "probe-b"],
  "components": [
    { "name": "probe-a", "fixed": false, "box": [-10,40,0,10,60,10],
      "pose": { "origin": [0,50,0], "axes": [1,0,0,0,1,0,0,0,1] }, "nested": false },
    { "name": "probe-b", "fixed": true,  "box": [90,-10,0,110,10,10],
      "pose": { "origin": [100,0,0], "axes": [1,0,0,0,1,0,0,0,1] }, "nested": false }
  ]
}
```

插入时 `x=100,y=0,z=0` 与 `x=0,y=50,z=0`、`placement:"origin"` → 回读 `[100,0,0]` / `[0,50,0]`，
误差 0.000 mm（要求 ≤0.001）。位姿就是插入给的那个数，没有包围盒中心偏移。

`assembly_inspect action="assembly"` 仍然在（同一份读数 + 配合的 DOF 线索）。新动作只是把
**组件表**搬进常用工具，免得为了读一次组件就必须开另一个按需组。

---

## 二、`instanceName` 的新行为

### 现在能生效，但要另起一次调用

请求的名字会真的落到组件上：

```jsonc
// assemble 回包
"instanceNames": [
  { "requested": "probe-b", "resolvedName": "probe-b", "renamed": true, "via": "IFeature.Name", "saved": true },
  { "requested": "probe-a", "resolvedName": "probe-a", "renamed": true, "via": "IFeature.Name", "saved": true }
],
"components": [ { "name": "probe-b", ... }, { "name": "probe-a", ... } ]
```

**按 `resolvedName` / `changes.names` 调 `componentRotate` / `componentTranslate`，不要用请求里
写的那串字**。名字没落上时 `resolvedName` 给的是实际名字、`renamed:false`，照它调照样能找件。

### 为什么是「另起一次调用」

实测（SOLIDWORKS 2026 SP3.2 / interop 34.3.2.3）：

| 改名的时机 | 结果 |
|---|---|
| 插零件的那一次调用里改（`assembly {action:"assemble"}` 内部顺手改） | 调用结束就被特征树重建退回 `CADPROBE-B-1` |
| 插完之后**单独一次**调用改 | 稳定生效：重建、存盘、换个进程重开都还在 |

所以 `assemble` 在插完之后逐件补一次 `componentRename`（桥接器 op），把落定后的名字写回回包。
`IComponent2.Name2` 的 setter 在本机是哑的（不报错、回读不变），真正生效的是装配特征树里那件
组件的 `Reference` 特征名（`IFeature.Name`），回包的 `via:"IFeature.Name"` 就是这条。

### 坑：位姿变换会把实例名退回去

`componentRotate` / `componentTranslate` 之后，实例名会回到默认名。这不是 bug 报告，
是**本机行为**，所以两个动作现在都把它写在回包里：

```jsonc
// componentRotate 回包
"component": "CADPROBE-A-2",        // 改完之后这件实际叫什么
"componentRequested": "probe-b",    // 你刚才用的名字
"instanceNameDropped": true         // true = 名字被退回默认名了
```

下一步要再动同一件，用回包里的 `component`。`instanceNameDropped:false` 时名字保住了。

改名本身可以随时补回来：再调一次 `assemble` 不行（会跳过已存在的件），直接用
`assembly {action:"componentRotate"}` 之前先按 `components` 回读的名字来即可；需要恢复实例名
就重新 `assemble` 一份新的装配，或在 SOLIDWORKS 里手改特征名。

---

## 三、这一轮的验证读数（真机，pid 3152）

两件探针 `CADPROBE-A.SLDPRT` / `CADPROBE-B.SLDPRT`，插在
`_scratch/bridge-gap/E2E-SRV-s1.SLDASM`：

```jsonc
// assembly {action:"assemble"} —— 实例名落定
"instanceNames": [
  { "requested": "probe-b", "resolvedName": "probe-b", "renamed": true, "via": "IFeature.Name", "saved": true },
  { "requested": "probe-a", "resolvedName": "probe-a", "renamed": true, "via": "IFeature.Name", "saved": true }
]
// assembly {action:"components"} —— 名称 + 绝对位姿 + 包围盒
"names": ["probe-a", "probe-b"],
"components": [
  { "name": "probe-a", "fixed": false, "box": [-10,40,0,10,60,10],
    "pose": { "origin": [0,50,0], "axes": [1,0,0,0,1,0,0,0,1] } },
  { "name": "probe-b", "fixed": true, "box": [90,-10,0,110,10,10],
    "pose": { "origin": [100,0,0], "axes": [1,0,0,0,1,0,0,0,1] } }
]
// assembly {action:"componentRotate", component:"probe-b", angleDeg:30, axis:"z"}
"summary": "已转动 probe-b 30°（z 轴，装配坐标系）；新位姿 origin (100,0,0)；centerDrift 0 mm",
"component": "CADPROBE-A-2", "instanceNameDropped": true,
"pose": { "origin": [100,0,0], "axes": [0.866025,-0.5,0,0.5,0.866025,0,0,0,1] }
```

插入 `[100,0,0]` → 回读 `[100,0,0]`；绕 z 转 30° → `cos30=0.866025 / sin30=0.5`，旋转点不变
（`centerDrift 0 mm`）。按 `components` 回的名字调 `componentRotate` 成功。

子装配（`CADPROBE-sub.SLDASM` + 一件零件）跑通过一次：位姿是被插到的装配坐标 `[200,0,0]`，
`componentTranslate` 按名字平移 `200,0,0 → 205,0,0`。但同一路径下随后崩过一次，见下面的警告。

> ⚠️ 子装配这条路上碰到过一次 `RPC_S_CALL_FAILED`（0x800706BE），随后 SOLIDWORKS 进程
> 整个崩掉（Application Error 1000，`SLDWORKS.exe` / `ntdll.dll`，异常码 **0xc0000374**
> = STATUS_HEAP_CORRUPTION）。就是 `Assembly.cs` 文件头注释里记的那个本机老毛病：
> `InsertImportedComponent` / 一次进程里第二次插入会带走 SOLIDWORKS。
> 所以：**同一进程里插入多件（尤其是子装配）仍然可能崩**，这不属于本次改动能修的范围。
> 整机验收要插很多东西时，按 designId 分几次调用、让每个桥接器进程只做少量插入，
> 并且先存盘再继续。

---

## 四、重启与复验

改了**桥接器**（C#）和 **MCP 服务**（`server.mjs`）两侧，两边都要重启才生效：

1. `SwBridge.exe` 每个请求起一个进程、自己会退出 —— 没有常驻进程要重启；
   `build.ps1` 已经把新 exe 发布成 `local/bridge-bin/SwBridge.exe`（时间戳最新那个）。
2. MCP 服务 `node server/server.mjs` 由 DSH 每次会话拉起：**开一个新会话**即可，
   当前会话里改的 `server.mjs` 不会热更新。若挂着 broker worker（`brokerd.mjs` 子进程），
   它会在下一个作业里重新挑最新 exe，不必手工杀。

复验（新会话里跑一遍就够）：

```jsonc
catalog  { action: "activate", capability: "assembly" }
assembly { action: "assemble", designId: "<id>", outputPath: "<abs>.SLDASM",
           components: [ { path: "<A>.SLDPRT", x: 100, y: 0, z: 0, placement: "origin", instanceName: "probe-b" },
                         { path: "<B>.SLDPRT", x: 0, y: 50, z: 0, placement: "origin", instanceName: "probe-a" } ] }
assembly { action: "components", designId: "<id>" }              // 2 条、name=probe-a/probe-b、pose.origin 对得上
assembly { action: "componentRotate", designId: "<id>", component: "probe-b", angleDeg: 30, axis: "z" }
```

判据：`components.changes.count == 2`；`pose.origin` 与插入值差 ≤0.001 mm；`names` 里是请求的
实例名；`componentRotate` 的 `status == "ok"`（不是 `COMPONENT_NOT_FOUND`）。
