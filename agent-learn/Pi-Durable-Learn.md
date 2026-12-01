# Pi Durable 源码研究-v1.5.2

> 分析版本：**v1.5.2**（tag `v1.5.2`，2026-11-10）
> 对照版本：**v0.80.3**（tag `v0.80.3`，2026-06-30），旧 `AgentHarness` 的冻结快照
> 范围：`AgentHarness` 与 `@earendil-works/pi-durable`。`pi-ai` / `pi-agent-core` / `pi-coding-agent` 的内部逻辑见 [Pi-Learn.md](./Pi-Learn.md)
> 本篇定位：**演进与定位（第 1 章）、对照与实践（第 2 章）、架构与职责（第 3 章）**。逐模块的源码研究从第四章开始补（见附录 C）

# 目录

[toc]

---

# 演进与定位

这一章回答两个问题：`pi-durable` 为什么存在，以及它到底取代了什么。

## 1.1 方法：四种证据，四种可信度

本篇的每个结论都标注了来源类型。它们能证明的东西不同，混淆会导致误判。

| 证据类型              | 代表位置                                                              | 能证明         | 不能证明                   |
| --------------------- | --------------------------------------------------------------------- | -------------- | -------------------------- |
| **规范**        | [docs/spec.md](../packages/durable/docs/spec.md)                       | 设计契约，法定 | 是否已实现                 |
| **源码 + 测试** | `src/**`、`test/**`                                               | 当前实现事实   | 作者当时为什么这么写       |
| **已删除文档**  | `git show 7fd478a2e^:packages/agent/docs/harness.md`                | 历史设计状态   | 当前状态                   |
| **作者博客**    | [earendil.com/posts/pi-durable](https://earendil.com/posts/pi-durable) | 产品定位与意图 | 当前 API（两个月内已漂移） |

第三类是本次讨论的关键。旧 harness 的规范文档随删除一起没了，只能从历史提交里取：

```bash
# 旧 harness 的规范（1,468 行）
git show 7fd478a2e^:packages/agent/docs/harness.md | head -150

# 旧 harness 的"简化"记录（391 行）
git show 7fd478a2e^:packages/agent/docs/runtime-simplification.md

# 旧 harness 的欠账清单（254 行）
git show 7fd478a2e^:packages/agent/docs/post-wp05-roadmap.md

# Pico5（pi-durable 的直接前身）规范
git show 7fd478a2e^:packages/durable/docs/pico-v5.md
```

`7fd478a2e^` 是删除提交的父提交，此时两套代码并存，因此这个 commit 是全仓唯一能同时看到"旧 harness 完整形态"与"pi-durable 刚成型"的位置。

## 1.2 时间线

```mermaid
flowchart LR
  A["2026-06-30<br/>v0.80.3<br/>AgentHarness 已存在"] --> B["2026-08-06<br/>v0.84.0<br/>harness 升为默认导出"]
  B --> C["2026-09-14<br/>pico3 内核"]
  C --> D["2026-09-18<br/>pi-durable 建包<br/>(Pico 移出 agent)"]
  D --> E["2026-10-01<br/>v1.0.0<br/>删除旧 harness"]
  E --> F["2026-10-12<br/>删除实验 server 栈"]
  F --> G["2026-11-02<br/>v1.5.0"]
  G --> H["2026-11-03<br/>apps/p2 从私有仓导入"]
  H --> I["2026-11-06<br/>apps/p3 文档"]
  I --> J["2026-11-10<br/>v1.5.2"]
```

关键提交：

| commit        | 日期       | 事件                                                                                                |
| ------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `080160162` | 2026-09-18 | `feat(durable): move Pico into dedicated package`，`packages/durable` 首次出现，只有 3 个源文件 |
| `48dd1e2f0` | 2026-10-01 | `feat(coding-agent): port the experimental client/server to pi-durable`，session worker 换运行时  |
| `7fd478a2e` | 2026-10-01 | `feat(agent): remove the experimental harness from pi-agent-core`                                 |
| `7472cda0d` | 2026-10-12 | 删除 `src/experimental`、`packages/{client,protocol,server}`                                    |
| `05dc8d239` | 2026-11-03 | `feat: add apps/p2 (imported from pi-private at 7dadff697)`                                       |
| `6c069557d` | 2026-11-06 | `docs(p3): handoff`，p3 首次出现                                                                  |

`48dd1e2f0` 与 `7fd478a2e` 相隔 **20 秒**，同一小时内的两次提交（含义见 1.7.1）。

tag 对照：

| tag         | 日期       | `AgentHarness`                   | `packages/durable` | `apps/`      |
| ----------- | ---------- | ---------------------------------- | -------------------- | -------------- |
| `v0.80.3` | 2026-06-30 | 存在，默认导出                     | 不存在               | 不存在         |
| `v0.84.0` | 2026-08-06 | 从实验入口**提升**为默认导出 | 不存在               | 不存在         |
| `v1.0.0`  | 2026-10-01 | **已删除**                   | 1.0.0（16,412 行）   | 不存在         |
| `v1.5.0`  | 2026-11-02 | 已删除                             | 1.5.0                | 不存在         |
| `v1.5.2`  | 2026-11-10 | 已删除                             | 1.5.2（32,013 行）   | `p2`、`p3` |

> 注意 `v1.5.1` 只有 CHANGELOG 条目，没有对应 git tag。

## 1.3 旧 AgentHarness 的物理形态

它在 `packages/agent/src/harness/`，规模不像一个"实验探针"：

| 指标                                                                           | 数值                                                                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| 文件数                                                                         | 109                                                                                             |
| 代码行数                                                                       | 5,336                                                                                           |
| 同期核心循环（`agent.ts` + `agent-loop.ts` + `types.ts` + `proxy.ts`） | 1,912                                                                                           |
| 占 `packages/agent/src` 比重                                                 | 约 74%                                                                                          |
| 独立测试配置                                                                   | `vitest.harness.config.ts` + `test:harness` 脚本                                            |
| 独立设计文档                                                                   | `agent-harness.md`、`durable-harness.md`、`hooks.md`、`models.md`、`observability.md` |
| 子路径导出                                                                     | `./node`、`./harness/*`、`./experimental/pico3`                                           |

也就是说，`@earendil-works/pi-agent-core` 这个"core"包里，超过七成代码属于一条**没有内部调用者**的支线。

## 1.4 它与 `Agent` 的真实关系：并列，不是父子

v0.80.3 的 `agent-harness.ts` 第 2 行（该文件已删除，用 `git show v0.80.3:packages/agent/src/harness/agent-harness.ts` 查看）：

```ts
import { runAgentLoop } from "../agent-loop.ts";
```

而 [agent.ts](../packages/agent/src/agent.ts) 用的是同一对函数：

```ts
import { runAgentLoop, runAgentLoopContinue } from "./agent-loop.ts";
```

所以两者是**同一个底层循环的两个前端**：

```mermaid
flowchart TB
  L["agent-loop.ts<br/>runAgentLoop / runAgentLoopContinue"]
  A["Agent 类<br/>内存态、事件订阅"]
  H["AgentHarness<br/>会话、压缩、hooks"]
  A --> L
  H --> L
  A -. 共享 .-> T["types.ts<br/>AgentMessage / AgentTool / AgentLoopConfig"]
  H -. 共享 .-> T
```

没有继承、没有组合、没有互相调用。这一点直接推翻了"harness 是 `Agent` 的上层封装"的直觉。

## 1.5 pi-coding-agent 当时的第三套实现

v0.80.3 的 coding-agent 完全不用 harness，而是自建了一套功能高度重合的模块：

| 能力             | harness 版本                                                           | coding-agent 的版本                            |
| ---------------- | ---------------------------------------------------------------------- | ---------------------------------------------- |
| 会话持久化       | `harness/session/jsonl-storage.ts` 264 行 + `jsonl-repo.ts` 164 行 | `core/session-manager.ts` **1,406 行** |
| compaction       | `harness/compaction/` 892 行                                         | `core/compaction/` **1,243 行**        |
| skills           | `harness/skills.ts` 337 行                                           | `core/skills.ts` **414 行**            |
| prompt templates | `harness/prompt-templates.ts` 250 行                                 | `core/prompt-templates.ts` 246 行            |
| system prompt    | `harness/system-prompt.ts` 29 行                                     | `core/system-prompt.ts` 143 行               |
| 执行环境         | `harness/env/nodejs.ts` 504 行                                       | 无（直接用 Node API）                          |

全仓用 `AgentHarness` 的只有它自己的源码与测试：

```bash
git grep -l AgentHarness v0.80.3 -- packages
# 只命中 packages/agent/{src,test,docs}
```

`core/agent-session.ts` 直接持有 `Agent` 实例，`core/sdk.ts` 直接 `new Agent(...)`。**两条线从第一天起就是分开的。**

## 1.6 旧设计为什么撑不住

这一点不需要推断，v0.80.3 自己的文档已经写明。

### 1.6.1 目标被自己否定

`durable-harness.md` 开头（已删除，用 `git show v0.80.3:packages/agent/docs/durable-harness.md` 查看）：

> A fully durable `AgentHarness` is **not realistic** by itself because important dependencies are runtime JS supplied by the host app: tool implementations, model/auth providers, extensions and hook handlers, resource loaders, system-prompt callbacks/modifiers.
>
> The practical target is a **semi-durable** harness.

即：这个形状的 harness 只能做到"会话持久、宿主负责重建运行时依赖"。而"进程死掉可恢复"恰恰需要运行时依赖也在持久边界内。

### 1.6.2 状态全在内存里

`agent-harness.ts` 的运行时字段：

```ts
private phase: AgentHarnessPhase = "idle";        // "idle" | "turn" | "compaction" | "branch_summary" | "retry"
private pendingSessionWrites: PendingSessionWrite[] = [];
private steerQueue: UserMessage[] = [];
private followUpQueue: UserMessage[] = [];
private nextTurnQueue: AgentMessage[] = [];
```

崩溃即丢。重开只能从"会话条目"恢复，队列、阶段、待写全部丢失。

### 1.6.3 大量契约"已设计未实现"

`agent-harness.md` 里的原话（已删除）：

- `A public pending-writes/session-facade API is planned but not implemented yet.`
- `Auto-compaction and retry decision points are not implemented in AgentHarness yet.`
- 多个 `Status: Planned` 小节，以及一节 `Implementation todo`。

### 1.6.4 模型选错，导致改造成本随规模上升

旧模型是 **Branch（可移动 tip）+ AgentLane（配置 + 队列 + 至多一个 operation）**，操作状态是 13 个扁平叶子：

```text
starting · checkpoint · assistant.ready · assistant.effect_pending · assistant.retry_wait
tools · deferred.suspended · deferred.effect_pending
summary.deciding · summary.ready · summary.effect_pending · summary.retry_wait
navigation.ready_to_commit
```

`runtime-simplification.md`（已删除，`git show 7fd478a2e^:packages/agent/docs/runtime-simplification.md`）记录了围绕这套叶子的多次简化：5,358 行 → 4,654 行（−13.1%），但**模型本身没变**。同文档的验收要求是"keep the visible durable procedure order: prepare → publish intent → perform effect → publish outcome"，说明真正的难点在语义而非行数。

`post-wp05-roadmap.md` 列出的七项欠账：

| 编号 | 内容                                                            |
| ---- | --------------------------------------------------------------- |
| R12  | `watchSession()` 是唯一抛 `SliceNotImplemented` 的公开方法  |
| J1   | JSONL snapshot compaction 规范有、实现无，死字节永不回收        |
| C1   | 规范要求 `RemoteSession`，产品已改成 process-local，两边冲突  |
| T1   | telemetry 声明了一大套 span，生产只起了一个 `pi.harness.hook` |
| S3   | search 只有骨架，且与规范冲突                                   |
| R11  | 迁移机制规范有、实现无（激活门控）                              |
| H1   | `OperationStatus` 公开类型与实际观测不一致                    |

### 1.6.5 结论

旧 harness 不是"功能少"，而是**抽象选错导致核心目标无法达成**：`durable-harness.md` 自己承认只能 semi-durable；而 semi-durable 无法支撑"跨进程存活"这个卖点。

## 1.7 移除与定位

### 1.7.1 两个可核实的事实

关于"为什么删除"，能站住的是两个事实。其余解释属于推测，本篇不作断言。

**事实一：它以默认导出的身份空置了约八周。**

- `v0.84.0`（2026-08-06）：harness 从实验入口**提升**为默认导出，见 [agent/CHANGELOG.md](../packages/agent/CHANGELOG.md) 第 153 行。
- `v1.0.0`（2026-10-01）：删除。

这八周里它没有内部消费者。所以"无人使用"解释不了删除时机——真要删，八周前就可以；要只是删代码，`git rm -r src/harness` 一行即可，不必先花两周建新包。

**事实二：删除时仓库里存在真实的需求线。**

`7fd478a2e`（删除 harness）与 `48dd1e2f0`（session worker 移植到 durable）相隔 20 秒。后者提交信息：

> Session workers now host a durable Harness over a per-session sqlite storage. The server keeps each session in `<sessionDir>/<id>/` with `meta.json` and `session.sqlite` and **never opens the storage itself**. Workers hold retirement while the Harness task graph has live tasks and **resume interrupted work on open**.

这是"进程可被杀、重开续跑"的需求。而被替换掉的 `experimental/session-worker.ts` 用的正是 `harness.lane("main")` 与 `run_start`/`run_suspend`/`run_fault` 事件，即 1.6.1 判定撑不住持久化的那套。

一个可核实的旁证：重写没有背负兼容包袱。[spec.md §13](../packages/durable/docs/spec.md) 的非目标里写着 `compatibility layer for earlier harness prototypes`，而 `lane` 在整个 `spec.md` 里 **0 命中**——Branch / AgentLane 模型被整体抛弃，换成 Conversation / Document / Task。

### 1.7.2 作者声明的定位

同日发布的博客直接给出了产品层面的答案：

> **It does not replace the Pi coding agent.** It is a framework for building any agentic application, coding agents included.

> Pi the coding agent is built to run on your (remote) machine, inside a terminal, driven by one person. If the process dies, you look at what happened and tell it to continue. That is what Pi 1.0 focuses on and excels at, and **that is not changing.**

> It also lets us explore designs in this space **without disrupting Pi the coding agent**. Lessons we learn building agentic applications on Pi Durable **will flow back into Pi the coding agent as they prove themselves valuable.**

所以 v1.0.0 是**双产品同时发布**：Pi 1.0（终端 coding agent，成熟化）＋ Pi Durable（新实验包，平台化）。

### 1.7.3 五个目标 → 五个能力

| 博客原文需求                               | 落地能力                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| runs anywhere                              | `Storage` / `setTimer` / `ExecutionEnv` 全部可注入：Memory、Node SQLite、JSONL、IndexedDB、Cloudflare DO |
| reached from different surfaces            | 一切 UI 状态即已提交状态；`watch()` 下发 Chord ops，客户端重放                                               |
| supports infinitely long conversations     | compaction 不阻塞对话；`ConversationView` 只带窗口                                                           |
| survives catastrophic failures             | task checkpoint + `resume()` + 崩溃计数 `restartLimit`                                                     |
| lets multiple humans steer the same agents | `Submission` 的 `steer` / `followUp` / `whenBusy` / `whenIdle`                                       |

### 1.7.4 可读性被当成一等约束

> The entire source code, without tests, is about **15,000 lines**, which comes out to about 150,000 tokens with GPT and about 250,000 with Claude. That's the worst case. To build on Pi Durable, your agent rarely needs all of it; **the storage backends alone are 3,000 lines it can usually skip.**

这解释了为什么 `docs/spec.md` 会有 365 KB、为什么每层都要独立成文件——分层的目的之一是让 agent 能按需只读一层。

## 1.8 "实验性质"的准确含义

`pi-durable` 从 1.0.0 到 1.5.2 的横幅一字未改：

> **Experimental.** The API changes without notice between releases.

但"实验"有两种，需要区分：

|                  | 旧 `AgentHarness`                                 | `pi-durable`                                    |
| ---------------- | --------------------------------------------------- | ------------------------------------------------- |
| 形状是否定型     | 否（13 叶状态机反复重构、`Status: Planned` 遍地） | 是（Conversation / Document / Task 三层稳定至今） |
| 是否有真实消费者 | 无                                                  | 有（`apps/p2`、`packages/env`）               |
| 是否达成核心目标 | 否（自认 semi-durable）                             | 是（task checkpoint 跨进程恢复）                  |
| 实验标记的来源   | v1.0.0 删除时才追认为 "the experimental harness"    | 发布时即声明                                      |

所以更准确的说法是：**旧 harness 是"未定型的探索，失败并被回收"；pi-durable 是"已定型、但刻意保持 experimental 的平台"**。二者都叫实验，差别在**是否找到了形状**。

顺带一个细节：v0.80.3 的导出表只有 `.` 与 `./node`，harness 通过 `export *` 直接挂在默认入口上，**当时并没有任何 experimental 标记**。`./experimental/pico3` 是 9 月才加的。所以"它一直是实验性质"在代码组织层面并不成立。

## 1.9 本章结论

1. 旧 `AgentHarness` 与 `Agent` 是**同一循环的两个前端**，与 `pi-coding-agent` 从无依赖关系。
2. 它能被删除的前提是**抽象无法达成核心目标**（1.6，有文档实证）；"无人使用"解释了为什么没人修，也解释了为什么重写没有兼容成本——但删除的直接触发是一旁的真实需求线（1.7.1），这一点是事实而非推断。
3. `pi-durable` 是 Earendil 的**通用 agent 应用平台**，与 coding agent 并列；隔离实验是它的设计目的之一，由作者在博客中声明。
4. 两个包都标 experimental，但含义相反：一个是失败的探索，一个是刻意的不稳定平台。

---

# 对照与实践

这一章把 pi-durable 放回两个参照系：与旧 harness 的抽象差异，以及它在仓库生态中的实际位置。它不展开内部实现，实现细节留给第 3 章。

## 2.1 抽象对照：旧 vs 新

| 维度     | 旧 AgentHarness                                             | pi-durable                                                          |
| -------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| 会话结构 | entry tree + Branch（可移动 tip）+ AgentLane                | Conversation（`parent.at`）+ 线性 transcript + `head`/`edits` |
| 可变状态 | 绑定 value / list（`namespace/key`）                      | Chord 文档（有 base/delta、checkpoint、history/fork 策略）          |
| 执行单元 | Operation（run / compaction / navigation），13 叶固定状态机 | 通用 Task（`defineTask` phase map + checkpoint），可替换          |
| 记录种类 | entries / values+lists / usage ledger                       | entries / documents / task 记录 / submission 记录                   |
| 内置行为 | 硬编码在 scheduler                                          | 三个内置任务，与自定义任务同机制                                    |
| 观察方式 | 事件（`run_start`、`queue_update`…）                   | watch + Chord ops（状态即结果）                                     |

四个关键替换，逐个看"问题 → 例子 → 方案"：

### 2.1.1 Branch + AgentLane → Conversation

**问题**：Lane 把"数据路径"与"执行配置"绑在一个可移动 tip 上，导致"数据视点"和"运行态"无法分开演进。

**例子**：Slack 频道里开一个 thread。旧模型要为 thread 复制一条 lane；tip 移动时历史与运行态耦合。

**方案**：fork 只记 `parent` + `parent.at`，子会话看到父在 `at` 之前的历史，不拷贝；配置独立存在 `pi.agent` 文档里，可按 fork 点取历史值（`fork: "asOf"`）。

### 2.1.2 Value / List → Document

**问题**：`namespace/key` 的 value/list 只能整体替换或整体删除，无法表达"部分变更"，也无法回溯。

**例子**：一个 todo 列表追加一项，旧模型要么整表重写，要么自己编码成 list 元素。

**方案**：Chord 文档记录 op 序列 + 定期 base（`checkpointWhen`），因此天然支持：部分变更、按 seq 回溯（`history: "rewindable"`）、fork 时选 `asOf` / `current` / `initial`。

### 2.1.3 Operation(13 叶) → Task(phase map)

**问题**：13 个叶子 × 每个叶子的后置条件，行为一变就要动状态机；且只有 run / compaction / navigation 三种内置 operation 可表达。

**例子**：想加"每天 9 点提醒我"——旧模型无处安放；新模型是 `defineTask` 里一个 `sleep` 阶段。

**方案**：任务只约定"提交完整 checkpoint"，phase map 由扩展定义；`waiting` / `sleeping` / `completing` / 阻塞 都是通用机制。调度器不认识 prompt、工具参数、摘要。

### 2.1.4 语义事件 → watch + ops

**问题**：事件流要求每个客户端理解每种事件，新增信息就要新增事件类型；重连要重放。

**例子**：新加一个"后台压缩失败"字段，事件模型要给所有客户端加一个事件。

**方案**：客户端只消费**状态**（`ConversationView` + 内置文档），增量是 Chord ops。Durable 在 1.5.0 直接删掉了 `watchEvents()`，理由写在 CHANGELOG：

> A renderer renders state instead of assembling it from events: everything the events carried that a renderer draws is in the conversation view … and new information becomes a field there rather than an event type every client must learn.

## 2.2 包依赖与生态位置

### 2.2.1 durable 的直接依赖

`packages/durable/package.json` 声明 5 个内部依赖，源码引用规模如下：

| 子包                                 | 作用                                                                            | 文件数 / 导入语句数 |
| ------------------------------------ | ------------------------------------------------------------------------------- | ------------------- |
| [chord](../packages/chord)            | 文档 draft/op、`Context`、watch、sqlite facade、`OutputBuffer`/`Progress` | **64 / 132**  |
| [pi-ai](../packages/ai)               | `Models`、`AssistantMessage`、`ToolCall`、provider 流                     | 16 / 25             |
| [pi-schema](../packages/schema)       | 工具参数校验、`Static` 类型推导                                               | 9 / 10              |
| [pi-telemetry](../packages/telemetry) | `TelemetryContext`、`SpanAttributes`、schema 定义                           | 8 / 8               |
| [pi-codemode](../packages/codemode)   | codemode 沙箱协议、`toCodemodeIdentifier`、`resolveSchemaRef`               | 4 / 7               |

一个粒度问题：`pi-codemode` 只被两个**可选子路径**用到，根入口不需要它。

```text
src/index.ts                ← 不导出 codemode，不 import pi-codemode
src/codemode/*.ts           ← 3 个文件
src/tool-search/*.ts        ← 1 个文件（只要 resolveSchemaRef）
```

只 `import from "@earendil-works/pi-durable"` 的消费者，运行时不触碰 `pi-codemode`。

### 2.2.2 反向依赖与关系图

```mermaid
graph LR
  subgraph CLI["coding-agent 链路"]
    CA[pi-coding-agent]
    AC[pi-agent-core]
    TUI[pi-tui]
    MCP[pi-mcp]
  end
  subgraph DUR["durable 链路"]
    DU[pi-durable]
    CH[chord]
    EV[pi-env]
  end
  subgraph SHARED["共用基础"]
    AI[pi-ai]
    CM[pi-codemode]
    SC[pi-schema]
    TE[pi-telemetry]
  end
  P2[apps/p2]

  CA --> AC & TUI & MCP & AI & CM
  AC --> AI & SC
  DU --> CH & AI & SC & TE & CM
  EV --> DU & CH
  CH --> SC & TE
  AI --> SC & TE
  P2 --> DU & CH & EV & AI & CM & MCP & TUI
```

### 2.2.3 三个需要单独说明的包

**chord** —— 与 durable 是**共同演进的姊妹包**，不是单向依赖：

- 规模 54,433 行，全仓最大；`spec.md` 里 `lane` 零命中，但 `chord` 被引用 132 处；
- 代码是**互相搬运**的：`WatchHandle`/`Watch`、`@earendil-works/chord/sqlite`、`@earendil-works/chord/output`（`OutputBuffer`、`Progress`）都标注为 "Moved from Durable"；
- [chord/docs/design.md](../packages/chord/docs/design.md) 专设 §24 `Durable integration and portability`。

**pi-env** —— 唯一"字面为 durable 而写"的包：

- 描述原文：`Remote execution environments for Pi Durable`；
- 依赖方向**反向**：`pi-env` → `pi-durable`（用它的 `ExecutionEnv` 接口）；
- 全仓唯一消费者是 `apps/p2`（18 个文件），coding-agent 一次没用过。

**pi-durable 自身** —— coding-agent 的 `package.json`、`src`、`test`、`docs` 全量搜索均 0 命中。

### 2.2.4 名义共用 vs 真共用

| 子包              | 直接依赖它的包                   | coding-agent 源码 import | 归类         |
| ----------------- | -------------------------------- | ------------------------ | ------------ |
| `pi-ai`         | agent、coding-agent、durable、p2 | 69 文件                  | 真共用       |
| `pi-codemode`   | coding-agent、durable、p2        | 3 文件                   | 真共用       |
| `pi-schema`     | chord、agent、ai、durable、p2    | **0**              | 仅传递       |
| `pi-telemetry`  | chord、ai、durable               | **0**              | 仅传递       |
| `pi-tui`        | coding-agent、p2                 | 89 文件                  | CLI 专用     |
| `pi-mcp`        | coding-agent、p2                 | 9 文件                   | CLI 专用     |
| `pi-agent-core` | coding-agent                     | 31 文件                  | CLI 专用     |
| `chord`         | durable、pi-env、p2              | **0**              | durable 生态 |
| `pi-env`        | p2                               | **0**              | durable 生态 |

注意 `pi-schema` / `pi-telemetry` 不能算"为 durable 准备"：coding-agent 源码零导入，但它们是 `pi-ai`、`pi-agent-core`、`chord` 的共同基础，删了会通过传递伤到 CLI。

### 2.2.5 coding-agent 零依赖的四层验证

```text
package.json      dependencies 中没有 pi-durable
src/**            "@earendil-works/pi-durable" 0 命中
test/**           同上
package-lock.json 声明依赖 pi-durable 的只有 apps/p2 与 packages/env
```

唯一容易误判的是 [examples/tsconfig.json](../packages/coding-agent/examples/tsconfig.json)：它有一条 `@earendil-works/pi-durable` 的 paths 映射，但那是从根 `tsconfig.json` 同步过来的 workspace 路径表，`examples/` 下没有任何文件 import 它。

## 2.3 落地实践：apps/p2 与 apps/p3

两个目录在 `v1.5.0` 与 `v1.5.2` 之间才出现，v0.80.3 与 v1.0.0 都没有。

### 2.3.1 p2：durable 最重的真实消费者

| 指标         | 数值                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| 源码         | 157 `.ts` + 34 `.tsx`，约 30,875 行                                                                            |
| 插件         | 42 个                                                                                                              |
| 测试         | 196 个文件                                                                                                         |
| 引用 durable | 171 个文件 / 209 处                                                                                                |
| 依赖         | 直接声明 `@earendil-works/pi-durable`、`chord`、`pi-env`、`pi-ai`、`pi-codemode`、`pi-mcp`、`pi-tui` |

集成方式：worker 里 `/...` 打开 Harness，存储用 `StoreStorage` 塞进 Chord 的 store，与 kit 的 `Files` 共处同一个 SQLite。

```ts
// apps/p2/src/runtime/session-store.ts
export function durableStorage(store: Store, context: Context): Promise<StoreStorage> {
  return StoreStorage.open(store, "p2.durable", context);
}
```

它几乎逐条对应博客的五个目标：多设备接入（web/TUI/Discord）、多 worker、fork 分支（`/tree`）、subagents、sharing。

但 p2 自己标着：

> **p2 is a prototype. It will be gone soon.** It is not supported, its data formats and APIs change without notice, and it will be replaced.

### 2.3.2 p3：p2 的替代设计，目前零代码

`apps/p3` 目录下只有 `docs/`（12 个 `.md` 加若干 HTML 规范），没有 `package.json`、没有 `.ts`。

定位（[p3/docs/handoff.md](../apps/p3/docs/handoff.md)）：

> p3 is the **successor of p2 (Pi Mobile)**, built **tabula rasa on the Chord v2 app kit**, next to p2. The owner: **"leave p2 to the kids."**

> **Nothing is specced or built yet.**

关键差异：p2 把 durable 当运行时；p3 把 durable **降为一个插件**。

> The **harness** is Durable's `Harness` on a session's store, owned by the Chord object `Harness`.

> **The harness is a plugin.** A host-lifetime object in the `harness` plugin opens Durable **paused** on the session's store, serves the `Extensions` and `ModelProviders` registries and **resumes once every plugin is loaded.**

p3 还在反过来向 durable 提需求，例如"hooks 与 wraps 应始终生效，扩展选择只过滤工具"——这在 durable 当前语义下做不到，需要在 Chord 层组合。

## 2.4 成熟度的客观读数

| 维度       | 事实                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| 稳定性声明 | `Experimental. The API changes without notice between releases.` 从 1.0.0 到 1.5.2 一字未改      |
| 破坏性变更 | 12 个版本，**6 次** `### Breaking Changes`（1.0.3、1.0.4、1.1.0、1.2.0、1.4.0、1.5.0）     |
| API 漂移   | 博客主推的 `viewState()`、`documentState()`、`watchEvents()` 在 1.5.0 全部移除，距发布一个月 |
| 规模       | v1.0.0 16,412 行 → v1.5.2 32,013 行（其中 storage 5,756 行）                                      |
| 消费者     | `apps/p2`（自标将被替换）、`packages/env`                                                      |
| 发布节奏   | 12 个版本 / 6 周                                                                                   |

结论：**能用，但不稳定**。它已经具备承载真实产品的能力（p2 就是证明），但 API 仍在快速收敛，不适合作为长期依赖的基础。

## 2.5 本章结论

1. 它的抽象是 **Conversation + Document + Task** 三元组，分别替代旧 harness 的 Branch+AgentLane、Value/List、Operation；三者的共同变化是"把策略从机制里剥离"。
2. 生态上它与 `chord` 是姊妹关系（互相搬运代码），`pi-env` 是唯一专属周边；与 coding-agent 只共享 `pi-ai` / `pi-codemode` / `pi-schema` / `pi-telemetry`。
3. 唯一的重度消费者 `apps/p2` 证明它能承载真实产品，但 p2 自身也标着将被替换；p3 则把 durable 降为插件——生态仍在移动。
4. 综合来看：**能用，但不稳定**。API 仍在快速收敛，不适合作为长期依赖的基础。

---

# 架构与职责

这一章回答：pi-durable 由什么组成，每一层负责什么，边界在哪里。

## 3.1 分层总览

```mermaid
flowchart TB
  HOST["Host<br/>应用 / Worker / Durable Object / Chord store"]
  H["Harness<br/>conversations · submissions · registry · tasks"]
  S["TaskScheduler<br/>调度 · 所有权 · abort 级联 · sleep"]
  B["内置任务<br/>pi.generation / pi.tool / pi.compaction"]
  K["Session 内核<br/>单条 mutation line · 原子提交 · 观察发布"]
  ST["Storage<br/>Memory / JSONL / SQLite / IndexedDB / StoreStorage"]
  E["ExecutionEnv<br/>Node / 远程(pi-env) / 自定义"]

  HOST --> H
  H --> S
  S --> B
  B --> H
  H --> K
  K --> ST
  B --> E
```

| 层           | 主要文件                                                                                                                                                                        | 一句话职责                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Session 内核 | [session/session.ts](../packages/durable/src/session/session.ts)、[session/transaction.ts](../packages/durable/src/session/transaction.ts)                                        | 唯一写入者、原子提交、提交后发布           |
| Harness      | [harness/harness.ts](../packages/durable/src/harness/harness.ts)                                                                                                                 | 会话句柄、提交受理、registry、宿主生命周期 |
| Scheduler    | [harness/scheduler.ts](../packages/durable/src/harness/scheduler.ts)                                                                                                             | 任务保留、阶段推进、所有权、取消级联       |
| 内置任务     | [generation.ts](../packages/durable/src/harness/generation.ts)、[tool.ts](../packages/durable/src/harness/tool.ts)、[compaction.ts](../packages/durable/src/harness/compaction.ts) | 模型请求、工具调用、上下文压缩             |
| 存储         | [storage/](../packages/durable/src/storage/)                                                                                                                                     | 五类后端，同一 `Storage` 契约            |
| 环境         | [env/](../packages/durable/src/env/)                                                                                                                                             | 文件与 shell，按调用构建                   |

核心不变式（[spec.md](../packages/durable/docs/spec.md) 第 36 行）：

> A Session atomically commits immutable entries, full task records, and Chord-tracked documents. **Only committed state is observable.**

## 3.2 职责一：Session 内核

[SessionImpl](../packages/durable/src/session/session.ts) 的行为可以概括为五条：

| 能力            | 说明                                                                         |
| --------------- | ---------------------------------------------------------------------------- |
| 单写入者        | 一条 mutation line，一次只跑一个 job；提交回调可异步                         |
| 跨类型原子性    | entries、task 记录、submission 记录、document 变更同一次提交                 |
| group commit    | 一次存储调用承载多个逻辑提交，各自保留 `seq`                               |
| deferred commit | 只改 `history: "latest"` 且 `fork: "initial"` 的既有文档时，先发布后落盘 |
| 提交即发布      | 落盘成功后按 line 顺序发布；失败即 `SessionFailed`，Harness 自关闭         |

两条硬规则：

- **外部副作用不在事务内执行**（spec invariant 4）。模型请求、工具、网络都在 line 之外。
- **不存储就不展示**，唯一的例外是 deferred commit，它明确把"可见"提前到"落盘"之前，代价是崩溃可能丢失约 `persistWithinMs`（默认 1,000 ms）的流式内容。

group commit 的动机有实测数据（[docs/group-commit.md](../packages/durable/docs/group-commit.md)）：32 个并发会话、模拟 4 ms 往返时，串行 26.8 runs/s，合并后约 250 runs/s。

## 3.3 职责二：会话与 transcript

`Conversation` 是 transcript 的作用域，句柄无状态，按 `id` 比较。

| 概念      | 关键点                                                                   |
| --------- | ------------------------------------------------------------------------ |
| fork      | `parent` + `parent.at`；子会话看到父在 `at` 之前的条目，不拷贝历史 |
| 引用      | 孩子条目 + 沿 `parent.at` 上溯                                         |
| `head`  | 上下文头标记；`reset()` 与 compaction 都写它                           |
| `edits` | 目标条目的替换/省略，最新一次生效                                        |
| 顺序保证  | 工具结果被移到对应 assistant 之后，满足 provider 协议                    |

内置条目种类：

| kind               | 内容                                    | 写入者                       |
| ------------------ | --------------------------------------- | ---------------------------- |
| `pi.user`        | `UserMessage`                         | submission、`onYield` 续跑 |
| `pi.assistant`   | `AssistantMessage`，含失败与中断      | generation                   |
| `pi.system`      | `SystemMessage`，位置化               | generation 准备阶段          |
| `pi.tool-result` | `ToolResultMessage` + diagnostics     | tool 任务                    |
| `pi.reset`       | 无内容或 handoff 文本，`head: "self"` | `reset()`、handoff 工具    |
| `pi.compaction`  | 摘要 + `head` 指向首个保留条目        | compaction 任务              |

面向 UI 的是**窗口化视图**而非全量：`watch()` 默认起始 50 条、上限 100 条；跨断线的补齐由 [ConversationTranscript](../packages/durable/src/harness/transcript.ts) 的 `merge()` / `resume` / `loadEarlier` / `fillGap` 完成。

## 3.4 职责三：agent 执行（三个内置任务）

[registry.ts](../packages/durable/src/harness/registry.ts) 第 10 行：

```ts
export const BUILTIN_TASKS = [GenerationTask, ToolTask, CompactionTask];
```

`Harness.open` 会校验 registry 缺一不可。

| kind              | 职责                                                     | 文件                                                              |
| ----------------- | -------------------------------------------------------- | ----------------------------------------------------------------- |
| `pi.generation` | 准备 system prompt 与工具、请求/轮询模型、重试、分类响应 | [generation.ts:160](../packages/durable/src/harness/generation.ts) |
| `pi.tool`       | 校验、hook、执行、持久化输出与细节、追加结果             | [tool.ts:130](../packages/durable/src/harness/tool.ts)             |
| `pi.compaction` | 选区间、总结、写入带 `head` 的摘要                     | [compaction.ts:116](../packages/durable/src/harness/compaction.ts) |

### generation

- 直接 `runtime.models.streamSimple(...)` 并自行 `for await` 消费事件流——这是它无法复用 `pi-agent-core` 的 `emit` 机制的根本原因：**持久化需要在事件之间插入 commit**。
- 失败分类落到 `pi.live.runFailure`：`model_error`、`no_model`、`aborted`、`reset`、`interrupted`、`faulted`、`orphaned`、`restart_limit`、`turn_limit`、`nothing_to_answer`。
- 崩溃恢复：进程死掉时正在进行的请求记为一次失败尝试，已提交的部分响应转成 `aborted` 条目；deferred 响应改为重新轮询而非重新请求。

### tool

三段式，每段一个提交：

```text
prepare → 提交 intent → 执行外部效果 → 提交 outcome
```

- `replay: "safe"` 的工具崩溃后可重跑；否则模型收到 `interrupted` 错误结果，附带已持久化的输出。
- 连续被崩溃打断 `restartLimit`（默认 5）次后，改为写入 `restart_limit` 错误结果，防止 crash loop。
- 输出按 `outputLimits` 截断，超出部分写入临时文件并在 diagnostics 中说明。
- 嵌套调用（`api.executeTool`）各自是独立 tool 任务，归属于调用者，结果存 `NestedCallDoc` 并在调用者结算时随之销毁。

### compaction

只改变模型上下文，不删除历史：追加 `pi.compaction` 条目并写 `head`。触发方式有三：手动 `compact()`、阈值（`contextWindow - reserveTokens`）、provider 报上下文溢出后压缩一次重试。

## 3.5 职责四：通用任务运行时

`defineTask` 把"持久化状态机"做成公共能力，而不是内建循环的一部分。

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: 保留
  running --> running: checkpoint 提交
  running --> waiting: on=[任务集合]
  running --> sleeping: until=时间戳
  waiting --> running: 依赖全部 terminal
  sleeping --> running: 时钟到达
  running --> completing: 已定结果，但仍有 owned 工作
  completing --> terminal
  running --> terminal: 无 owned 工作
  terminal --> [*]
```

要点：

| 机制                | 说明                                                                          |
| ------------------- | ----------------------------------------------------------------------------- |
| checkpoint 全量替换 | 每次提交写完整状态，恢复时不依赖历史推断                                      |
| 所有权              | `conversation` 或 `task`；abort 自底向上，先子后父                        |
| `waiting`         | 依赖全部 terminal 后从 checkpoint 续跑；`failFast` / `allSettled`         |
| `sleeping`        | 持久化到期时间；进程重启后按同一时钟续跑；`onWake` 让宿主自己设闹钟         |
| `completing`      | 结果已定，但 owned 工作未结束前不 terminal                                    |
| 阻塞                | 定义缺失 / 版本过旧 / 迁移失败 → `blocked`，不 terminalize，装回定义即恢复 |
| 重启上限            | 连续 `restartLimit` 次被剪断则结束，避免 crash loop                         |

调度器不理解 prompt、工具参数或摘要——这是与旧 harness 最大的区别，也是"改行为不动调度器"的前提（`pico-v3.md` 的原文，已删除：`replace a task definition → change that behavior → keep the scheduler and storage`）。

## 3.6 职责五：扩展与配置

| 概念           | 内容                                                                 |
| -------------- | -------------------------------------------------------------------- |
| Extension      | 具名包：`tools`、`sections`、`hooks`、`wraps`、`tasks`     |
| Registry       | 本进程安装的扩展集合；运行期可改，新工作用新状态                     |
| 按名替换       | `registry.install(sameName)` 一步替换；已运行的工具用旧代码跑完    |
| 配置存储       | 会话只存名字（`pi.agent`），不存代码；重开后按新进程安装的扩展解析 |
| `modelTools` | 模型可见的工具集，可窄于 `tools`                                   |
| `deferred`   | 未加载前不给模型，靠 `tool_search` 按 BM25 检索加载                |

Hooks 分三类内置任务：

| 任务       | hooks                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| generation | `beforeRequest`、`beforeProviderRequest`、`afterResponse`、`onYield`、`afterTools`、`afterRun` |
| tool       | `beforeTool`（可 block/改参）、`afterTool`（可替换结果）                                               |
| compaction | `beforeCompact`（可拒绝或自带摘要）                                                                      |

`afterRun` 值得单独记：它在答案提交、submission 已 `done` 之后运行，创建的任务让会话保持 busy，于是 `waitForIdle()` 包含它们，Esc 会中止它们。

## 3.7 职责六：执行环境与内建工具

[ExecutionEnv](../packages/durable/src/env/index.ts) 第 377 行是 `FileSystem & Shell` 的组合，按调用构建：

```ts
env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() })
```

三条设计约束：

1. **可注入**：一台机器、一个容器、一个远程 SSH 目标都可以。
2. **同 id 串行**：`edit` / `write` 按 `env.id` + 路径串行化，避免并发写同一文件。
3. **可测试**：`registerEnvConformance()` 提供契约测试。

内建工具：`read`、`write`、`edit`、`bash`、`powershell`、`image`（Photon WASM；Node 侧跑 worker thread，30 秒空闲退出以释放 wasm 内存）。`read` 支持图片按 EXIF 扶正、缩放、格式转换。

`@earendil-works/pi-env` 是独立包：Rust daemon 走 SSH，暴露 `RemoteExecutionEnv`，让工具跑在另一台机器而 Harness 留在本地。

## 3.8 职责七：宿主集成与可观测

这一层是"库"与"运行时"的分界：它定义了宿主**必须**实现的契约。

| 接口                                                | 语义                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `Harness.open/close/closed`                       | 打开不做调度；`closed` 在失败或关闭后结算，宿主据此重启                                   |
| `resume()`                                        | 显式启动调度；幂等；只读 Harness 上抛 `ReadOnlySession`                                   |
| `wake()` / `onWake`                             | 告诉宿主"现在有活要干"或"最早何时需要我"；宿主自己设闹钟                                    |
| `readOnly: true`                                  | 只读观察者：不恢复、不写、不调度                                                            |
| `watch()` / `watchDoc()` / `watchTaskGraph()` | 已提交状态的观察，带 Chord ops                                                              |
| `observeXxx()`                                    | 同步观察者，给适配器用：只记录、不 await、不抛                                              |
| `onReport`                                        | 错误与降级报告：`storage_failed`、`task_faulted`、`extension_error`、`host_error`… |
| `DURABLE_TELEMETRY_SCHEMA`                        | 类型化 span/event/metric；属性只含 ID 与控制元数据，不含正文                                |

Cloudflare Durable Object 的典型宿主代码（README 示例）核心是先 `arm` 再 `resume`：

```ts
await this.#arm(this.#harness.wake()); // 早设闹钟无害，漏设会让活卡住
this.#harness.resume();
```

计时器也做了适配：默认 `setTimer` 在 Workers 里主动**放弃**后台 timer，避免阻止 Durable Object 休眠（[timers.ts](../packages/durable/src/timers.ts)）。

## 3.9 职责八：submission

输入本身是一等持久对象，不是函数入参。

| 模式                               | 语义                                                    |
| ---------------------------------- | ------------------------------------------------------- |
| `input`（默认 followUp）         | 排队，在当前 run 结束后放置并启动下一个 run             |
| `input` + `whenBusy: "steer"`  | 在当前工具轮之后插入，加入正在进行的 run                |
| `input` + `whenBusy: "reject"` | 忙时抛 `ConversationBusy`                             |
| `input` + `whenIdle: "reject"` | 闲时抛 `ConversationIdle`                             |
| `write`                          | 只追加条目，不请求模型；仅 `kind`+`data` 时立即追加 |
| `continue`                       | 在失败 run 的上下文上继续，不排队                       |

配套能力：

- `requestId` 幂等：崩溃后重试拿到同一 submission，不会重复提问。
- `submit(tx, draft)`：在宿主自己的提交内受理，与宿主的读写同生共死。
- `abort()` / `abortSubmission()`：撤回排队项，settle 为 `unanswered`。
- `reset(handoff)` 与工具 `control.handoff`：开新上下文，旧条目仍在存储中可检索。

## 3.10 明确不承担的职责

[spec.md §13](../packages/durable/docs/spec.md) 的非目标决定了它的边界：

| 非目标                            | 含义                                          |
| --------------------------------- | --------------------------------------------- |
| 无 whole-session DOM              | 视图是窗口 + 文档，不是整棵树                 |
| 无语义事件 journal                | 状态在文档里，事件只是通知                    |
| 无 session 级 rewindable document | 可回溯只到会话级                              |
| 无自动 checkpoint 启发式          | checkpoint 由任务自己声明                     |
| 无 CRDT / 离线多写                | 一个存储同时只有一个写者                      |
| 无外部效果 exactly-once           | 工具自己幂等，用 `replay` 声明              |
| 无平台调度                        | 不建 alarm、不扫仓库、不租约；只给 `wake()` |
| 无旧 harness 兼容层               | 见 1.7.1                                      |
| 不能强杀不合作扩展                | 同进程内无抢占                                |

这条清单同时解释了为什么它"能在任何地方跑"：它把所有平台特定的事都推给宿主。

## 3.11 本章结论

1. pi-durable 的骨架是"**一条 mutation line 上的原子提交**"，其余一切（会话、任务、文档、观察）都建立在这个不变式上。
2. 三个内置任务（generation / tool / compaction）与自定义任务**同机制**，这是"行为可替换"的关键。
3. 它的边界由"非目标"定义：不做平台调度、不做 exactly-once、不做多写合并——把所有平台特定的事推给宿主，因此能在 Node、浏览器、Cloudflare 上跑。

抽象层面与旧 harness 的对照、包生态位置与落地实践，已在第 2 章交代；本章只讲实现。

---

# 附录

## A. 证据索引

### A.1 规范与文档

| 位置                                                                             | 内容                                                                                                                                     |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [packages/durable/docs/spec.md](../packages/durable/docs/spec.md)                 | 规范，365 KB；§1 术语、§2 记录、§3 文档、§4 事务、§5 任务、§6 submission、§7 扩展、§8 内置任务、§9 观察、§10 存储、§13 非目标 |
| [packages/durable/docs/group-commit.md](../packages/durable/docs/group-commit.md) | group commit 的设计与实测                                                                                                                |
| [packages/durable/README.md](../packages/durable/README.md)                       | 使用指南；概念表在第 92–105 行，存储表在第 871 行附近                                                                                   |
| [packages/chord/docs/design.md](../packages/chord/docs/design.md)                 | Chord v2 设计；§24 是 Durable 集成                                                                                                      |

### A.2 已删除文档（需要历史提交）

| 命令                                                                  | 内容                                        |
| --------------------------------------------------------------------- | ------------------------------------------- |
| `git show 7fd478a2e^:packages/agent/docs/harness.md`                | 旧 harness 规范，1,468 行                   |
| `git show 7fd478a2e^:packages/agent/docs/runtime-simplification.md` | 简化记录，含 13 叶状态机                    |
| `git show 7fd478a2e^:packages/agent/docs/post-wp05-roadmap.md`      | 欠账清单                                    |
| `git show 7fd478a2e^:packages/agent/docs/durable-harness.md`        | "semi-durable" 的自我否定                   |
| `git show v0.80.3:packages/agent/docs/agent-harness.md`             | 旧 harness 生命周期，含 `Status: Planned` |
| `git show 7fd478a2e^:packages/durable/docs/pico-v5.md`              | pi-durable 的直接前身规范                   |

### A.3 关键源码位置

| 主题         | 位置                                                                                                                                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session 内核 | [src/session/session.ts](../packages/durable/src/session/session.ts)（类文档在 193 行起）                                                                                                                         |
| 调度器       | [src/harness/scheduler.ts](../packages/durable/src/harness/scheduler.ts)（类在 298 行）                                                                                                                           |
| 内置任务注册 | [src/harness/registry.ts](../packages/durable/src/harness/registry.ts)（第 10 行）                                                                                                                                |
| Harness 入口 | [src/harness/harness.ts](../packages/durable/src/harness/harness.ts)（584 行）                                                                                                                                    |
| generation   | [src/harness/generation.ts](../packages/durable/src/harness/generation.ts)（160 行）                                                                                                                              |
| tool         | [src/harness/tool.ts](../packages/durable/src/harness/tool.ts)（130 行）                                                                                                                                          |
| compaction   | [src/harness/compaction.ts](../packages/durable/src/harness/compaction.ts)（116 行）                                                                                                                              |
| 内置文档     | [live.ts](../packages/durable/src/harness/live.ts)、[inbox.ts](../packages/durable/src/harness/inbox.ts)、[agent.ts](../packages/durable/src/harness/agent.ts)、[usage.ts](../packages/durable/src/harness/usage.ts) |
| 环境         | [src/env/index.ts](../packages/durable/src/env/index.ts)（377 行 `ExecutionEnv`）                                                                                                                               |
| 计时器       | [src/timers.ts](../packages/durable/src/timers.ts)                                                                                                                                                                |
| 契约测试     | [src/testing/storage-conformance.ts](../packages/durable/src/testing/storage-conformance.ts)、[env-conformance.ts](../packages/durable/src/testing/env-conformance.ts)                                             |

### A.4 关键提交

```bash
git log --oneline 080160162..7fd478a2e -- packages/durable   # durable 从 3 个文件长到 60 个
git show --stat 7fd478a2e                                    # 删除清单
git show --stat 48dd1e2f0                                    # 第一次真实移植
git log --format='%h %ad %s' --date=short -- apps            # apps 的完整历史
```

## B. 术语表

| 术语                      | 含义                                                                            |
| ------------------------- | ------------------------------------------------------------------------------- |
| **Harness**         | 打开一个存储 + 在其上运行 agent 的机制；所有变更走一条提交线                    |
| **Session**         | 提交内核：一条 mutation line、文档缓存、提交后发布                              |
| **Conversation**    | transcript 作用域；可 fork；句柄无状态                                          |
| **Entry**           | 不可变 transcript 记录；内置 6 种 `pi.*` 种类                                 |
| **Document**        | 与 transcript 同事务提交的类型化 JSON，Chord 表示（op + base）                  |
| **Task**            | 持久状态机；每次提交完整 checkpoint；有 owner                                   |
| **Submission**      | 交给会话的东西（输入或条目），可等待其结算                                      |
| **Turn / Run**      | 一个 turn = 一次模型响应 + 它的工具调用；一个 run = 从输入到最终答案的若干 turn |
| **Extension**       | 具名包：tools / sections / hooks / wraps / tasks                                |
| **Registry**        | 本进程安装的扩展集合；运行期可变                                                |
| **Agent**           | 一个会话运行的配置：模型、思考级别、扩展、工具、指令、cwd；存为名字             |
| **Deferred commit** | 只改 `latest`/`initial` 文档时的"先可见后落盘"                              |
| **Replay policy**   | 工具声明崩溃后能否重跑（`replay: "safe"`）                                    |

## C. 后续章节规划

本篇只覆盖"演进与定位"（第 1 章）、"对照与实践"（第 2 章）与"架构与职责"（第 3 章）。以下章节按源码模块展开，留待后续补充：

| 计划章节                 | 内容                                                                                  | 主要文件                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 第四章 Session 内核      | mutation line、group commit、deferred commit、发布顺序、失败语义                      | `session/session.ts`、`session/transaction.ts`、`session/writer.ts` |
| 第五章 存储契约与后端    | `Storage` 契约、Memory / JSONL / SQLite / IndexedDB / `StoreStorage` 的差异与选型 | `storage/**`、`testing/storage-conformance.ts`                        |
| 第六章 任务与调度        | 保留、阶段推进、decision region、所有权索引、abort 级联、sleep/wake                   | `harness/scheduler.ts`、`harness/task-graph.ts`                       |
| 第七章 内置任务          | generation 的请求/重试/分类、tool 的 intent/effect/settle、compaction 的区间选择      | `harness/{generation,tool,compaction}.ts`                               |
| 第八章 文档与 Chord 集成 | draft 生命周期、checkpoint 谓词、fork 策略、历史读取                                  | `documents.ts`、`session/transaction.ts`、`packages/chord/**`       |
| 第九章 扩展与 hooks      | 注册/替换/解析时机、hook 合成规则、`tool_search` 与 codemode                        | `harness/{define,registry,tool}.ts`、`codemode/**`                    |
| 第十章 环境与工具实现    | `ExecutionEnv` 契约、Node 实现细节、图片管线、pi-env 远程                           | `env/**`、`tools/**`、`packages/env/**`                             |
| 第十一章 宿主与可观测    | `open/resume/wake/close`、`onReport`、telemetry schema、只读模式                  | `harness/harness.ts`、`harness/telemetry.ts`                          |
| 第十二章 版本演进        | 1.0.0 → 1.5.2 的六次 breaking 与设计取舍                                             | `CHANGELOG.md` 逐版本                                                   |
