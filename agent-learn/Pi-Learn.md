# Pi 源码研究-v1.5.2

> 分析版本：**v1.5.2**（tag `v1.5.2`，2026-11-10）｜分支：`v1.5.2-learn`
>
> 旧版笔记：[Pi-Learn-v0.80.3.md](./Pi-Learn-v0.80.3.md)（冻结快照，仅供回溯）

# 目录

[toc]

---

# 版本跨度概览

## 0.1 规模

`v0.80.3`（2026-06-30）→ `v1.5.2`（2026-11-10），约 4.5 个月。

| 范围                      | 提交 | 文件 | 增/删            |
| ------------------------- | ---- | ---- | ---------------- |
| 全仓库                    | 2945 | 4107 | +741742 / -72086 |
| `packages/agent`        | —   | 61   | +3121 / -11886   |
| `packages/ai`           | —   | 438  | +51107 / -27553  |
| `packages/coding-agent` | —   | 686  | +95576 / -24450  |
| `packages/tui`          | —   | 119  | +19369 / -1660   |

`packages/agent` 的删除量大于新增量，是因为整个 `harness/` 被移出（见 0.3）。

## 0.2 包结构变化

| v0.80.3                                    | v1.5.2                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| agent, ai, coding-agent, orchestrator, tui | agent, ai, **chord, codemode, durable, env, evals, mcp, schema, telemetry**, coding-agent, tui |

- `@earendil-works/pi-orchestrator`（experimental）被删除；它的 Radius 网关能力并入
  `packages/coding-agent/src/core/radius.ts`、`radius-mcp.ts`。
- 顶层新增 `apps/`（`p2`、`p3`）、`nix/`、`flake.nix`、`vitest.base.ts`。
- 工具链：TypeScript 7.0.2、Biome 2.3.5、Vitest 4.1.12、`node >= 22.19.0`。

## 0.3 关键迁移：AgentHarness → pi-durable

这是两个版本之间**最重要的结构性变化**，也是旧笔记失效的主要来源。

- v0.80.3：`packages/agent/src/harness/` 下有 `AgentHarness`、`Session`/`SessionStorage`/`SessionRepo`、
  compaction、skills、prompt-templates、`ExecutionEnv`，通过 `./harness/*` 与 `./node` 子路径导出。
- v1.0.0：这部分被整体移出 `pi-agent-core`，`./node`、`./harness/*`、`./experimental/pico3` 子路径全部删除。
- v1.5.2：`pi-agent-core` 只剩 `Agent`、agent loop、proxy stream 和类型；
  持久化/会话/工具环境的新家是 **`@earendil-works/pi-durable`**，且模型从
  "通用 harness" 改成 "durable agent runtime"：会话、turn、工具调用在展示前先落盘，
  进程中途死掉可恢复。

## 与旧笔记的对应关系

| 旧笔记（v0.80.3）             | 本文状态                                    |
| ----------------------------- | ------------------------------------------- |
| Pi Ai 源码分析                | 保留，补 1.4/1.5                            |
| Agent Core 一、入口与执行链条 | 已重写（2.1/2.2）                           |
| Agent Core 二、设计原则       | 1 条作废（两条并行上层路径），其余仍成立    |
| Agent Core 三、循环逻辑       | 已重写（2.4）                               |
| Agent Core 四、Agent Harness  | **作废**，改看第三章                  |
| Agent Core 五、Session 设计   | **作废**，改看第三章                  |
| Coding Agent 全章             | 保留，修正 4.2；补 4.4                      |
| Skill 加载（两套实现）        | pi-agent-core 侧作废；coding-agent 侧仍有效 |

**结论：旧笔记第四、五章（Agent Harness + Session）不作修订，直接作废；同类设计去 `packages/durable` 重新研究（见第三章）。**

---

# Pi Ai 源码分析

包名`@earendil-works/pi-ai`。

> 旧笔记的第一章基本仍然成立，只需替换断链与 TypeBox 相关内容。

## 1.1 阅读入口

- `packages/ai/src/index.ts` —— 核心入口，**只做纯导出、无副作用**
- `packages/ai/src/types.ts` —— `Message`/`Model`/`Provider`/`StreamOptions` 等
- `packages/ai/src/models.ts` —— `Models` 集合与 `createProvider()`
- `packages/ai/src/providers/all.ts` —— `builtinModels()` / `getBuiltinModel()` 等静态查询
- `packages/ai/src/providers/deepseek.ts` —— 单个内置 provider 的最小样例
- `packages/ai/src/api/openai-completions.ts` —— 单个 API 实现的最小样例

## 1.2 入口点划分

`package.json` 的 `exports` 明确了副作用边界：

| 子路径            | 内容                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `.`（主入口）   | 核心类型与工具；不加载 catalog、provider 工厂、API registry、OAuth、compat                       |
| `./models`      | 只含模型集合与 provider 构造，不加载 TypeBox / 内置 catalog / provider SDK                       |
| `./compat`      | 旧版全局 API（`stream`/`complete`/`streamSimple`/`completeSimple`、`getModel` 等别名） |
| `./providers/*` | 各 provider 工厂（`deepseekProvider()`、`openaiProvider()`…）                               |
| `./api/*`       | 各 API 实现，多为 `*.lazy.ts` 动态 `import()`                                                |

`index.ts` 里的注释原文是 "Core only, side-effect free"，可以作为判断某能力放哪里的依据。

## 1.3 三层抽象

> v0.80.3版本旧结论仍成立。

- `Models`：统一注册表，持有 provider、模型列表、auth 解析，并提供 stream/complete。
- `Provider`：运行单元，含 id/name/auth/模型列表/`api` 实现。
- `Model`：纯数据（id、name、api、provider、baseUrl、cost、contextWindow、maxTokens…），不含请求方法。

## 1.4 与 v0.80.3 的 API 差异

| 变化                                                                                                                     | 影响                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 1.5.0 起主入口不再 re-export TypeBox（`Type`/`Static`/`TSchema`），`typebox` 不再是依赖                          | 工具 schema 改用 `@earendil-works/pi-schema` 的 `obj`/`str`/`Static`，或直接从 `typebox` 导入              |
| 1.5.0 工具参数校验改由 pi-schema 完成（`compile(schema,{coerce:true}).parse()`）                                       | 错误文案、强制转换规则都变了；纯 JSON Schema 工具（如 MCP）也获得同样转换                                            |
| `StringEnum()` 仍从 pi-ai 导出                                                                                         | 但返回类型是 pi-schema 的 `Schema<T>`                                                                              |
| 0.99.0 图像模型并入统一 `Provider`/`Models`                                                                          | `createImagesModels()` 等一批 API 删除，改用 `models.getModelOfType("image", ...)` / `models.generateImages()` |
| 0.84.0 认证/刷新全链路要求 `AbortSignal`；`RefreshModelsContext.store` → `context.stored` + `context.publish()` | 自定义 provider 的 `refreshModels` 需要改写                                                                        |
| 1.4.0 新增 client identity / `User-Agent` 格式变化                                                                     | `Models` 与请求选项都受影响                                                                                        |

## 1.5 provider 目录组织

- 每个 provider 拆成 `<provider>.ts`（工厂 + auth）与 `<provider>.models.ts`（catalog 条目）。
- 模型 catalog 的生成规则从单一脚本搬到 `packages/ai/catalog/` 下的每 provider 一个定义文件，
  生成产物 `providers/data/*.json` 与 `models.generated.ts` 是 gitignored 的，需 `npm run hydrate:model-data`。
- **缺 data 目录时，模型 ID 的字面量联合会塌缩成 `never`**，导致所有 `getModel(provider, id)` 调用类型报错。
  这是搭环境时最容易踩的坑。

---

# Pi Agent Core 源码分析

包名：`@earendil-works/pi-agent-core`。

## 2.1 入口文件及执行链路

### 2.1.1 入口文件

v1.5.2 的 `pi-agent-core` 只有 6 个源文件，结构是"一个无状态循环内核 + 一个事件驱动的有状态壳"：

| 文件                  | 性质                                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/agent-loop.ts` | **无状态循环内核**：输入 `AgentContext` + `AgentLoopConfig` + 一个 `streamFn`，通过 `emit` 输出事件 |
| `src/agent.ts`      | **有状态封装**：持有 transcript、两个消息队列、`activeRun`；把循环事件 reduce 回状态并分发给订阅者        |
| `src/types.ts`      | 全部类型定义，无运行时代码                                                                                        |
| `src/stream-fn.ts`  | 默认 stream 函数的全局注入点                                                                                      |
| `src/proxy.ts`      | 走服务器中转的 stream 函数实现                                                                                    |
| `src/index.ts`      | 5 行纯 re-export                                                                                                  |

**包入口只有一个。**

`package.json` 的 `exports` 仅保留 `"."` 与 `"./package.json"`；

旧版的 `./node`、`./harness/*`、`./experimental/pico3` 在 1.0.0 被删除，持久化与会话改由 `@earendil-works/pi-durable` 承担。

#### index.ts

`src/index.ts` 的实际内容：

```typescript
export * from "./agent.ts";
export * from "./agent-loop.ts";
export * from "./proxy.ts";
export { setDefaultStreamFn } from "./stream-fn.ts";
export * from "./types.ts";
```

注意 `getDefaultStreamFn` 有意不导出，它只服务于包内部的兜底调用。

**入口实际暴露了三种粒度的 API**（不是只有 `Agent`）：

| 粒度     | 导出                                            | 说明                                                                                              | 使用者                                                              |
| -------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 高层     | `Agent` 类                                    | 持有状态、队列、事件订阅                                                                          | `coding-agent/src/core/sdk.ts`、`examples/mcp-codemode/main.ts` |
| 中层     | `agentLoop()` / `agentLoopContinue()`       | 把底层循环包装成 `EventStream<AgentEvent, AgentMessage[]>`，最后一个 `agent_end` 事件即流终点 | 目前仅测试（`test/agent-loop.test.ts`）                           |
| 底层     | `runAgentLoop()` / `runAgentLoopContinue()` | `emit` 回调 + Promise，返回本次新增消息                                                         | `Agent` 内部；也可被上层直接使用                                  |
| 单次工具 | `runToolCall()`                               | 走与模型发起时相同的校验与 hook 流程，但不发事件、不写消息                                        | `coding-agent/src/core/nested-tool-calls.ts`（工具内部再调工具）  |

中层 API 的适配只有两行有效逻辑，这也解释了它为什么"薄"却又存在：`agentLoop` 先用 `createAgentStream()` 建流（完成条件为 `event.type === "agent_end"`），然后 `void runAgentLoop(...).then(messages => stream.end(messages))`。因为 `.then` 在拒绝时不会执行，底层契约因此要求 `convertToLlm`、`transformContext`、`getApiKey`、`getSteeringMessages`、`getFollowUpMessages` 一律不得抛错或返回 rejected promise——这条要求直接写在 `types.ts` 的各字段注释里。

#### types.ts

**`types.ts` 是入口的形状来源**，2.1 只需点到三组：

- 数据契约：`AgentContext`（只有 `messages` 与可选 `tools`）、`AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages]`（应用侧靠声明合并扩展）、`AgentEvent`（9 种事件）。
- 配置契约：`AgentLoopConfig extends SimpleStreamOptions`。请求参数（`temperature`、`headers`、`transport`、`thinkingBudgets` 等）与 `model`、`convertToLlm`、各生命周期 hook 在**同一个对象**里，这是循环内能直接用 `{ ...config }` 拼出 provider 请求选项的前提。
- 生命周期钩子：`prepareRequest` / `prepareNextTurn` / `finishTurn` / `beforeToolCall` / `afterToolCall`，外加两个队列拉取器。`finishTurn` 在 0.87.0 取代了 `shouldStopAfterTurn`，执行时机从"轮末判断"提前到 `turn_end` 事件之前。

**`stream-fn.ts`：为什么流函数必须外部注入。** 包不依赖模型目录或兼容层，因此没有内置 provider。`Agent` 构造时取 `runtimeOptions.streamFn ?? getDefaultStreamFn()`，而 `getDefaultStreamFn()` 在未配置时直接抛错。`coding-agent` 的做法是在模块顶层执行 `setDefaultStreamFn(streamSimple)`，注释说明这是为兼容 0.81 之前"构造 Agent 时不传 streamFn"的旧扩展代码。

#### proxy.ts

`proxy.ts`负责把 streamFn 换成 HTTP 中转。

`streamProxy()` 是 `StreamFn` 的一种实现，用于"客户端不直接持有 provider 凭据、由服务器代理请求"的部署形态。它不参与 agent 循环，只是被当作 `streamFn` 传进去，所以在此只说明它的契约：

- 向 `${proxyUrl}/api/stream` POST `{model, context, options}`，服务端回 SSE，每行 `data: {...}`。
- 为省带宽，服务端下发的 delta 事件**剥掉了 `partial` 字段**；客户端在 `streamProxy` 内维护一份 `partial: AssistantMessage`，逐个事件把它拼回完整消息，再产出标准的 `AssistantMessageEvent`。
- 工具调用参数不走整块 JSON：每个 `contentIndex` 对应一个 `ToolCallArgumentsStream`，`toolcall_delta` 增量喂入，避免每次 delta 重新解析累积文本（1.5.0 修的就是这个）。
- 正常 EOF 但没收到 `done`/`error` 时，合成一个 `stopReason: "error"` 的终止事件，避免消费方永久等待；abort 时通过 `reader.cancel()` 中断读取并给出 `reason: "aborted"`。
- 返回类型是 `AssistantMessageEventStream`，所以经代理的响应与直连响应一样会带上 `durationMs` 计时。

### 2.1.2 执行链路

`prompt()` 的完整链路如下（`continue()` 只是把第二段换成 `runAgentLoopContinue`）：

```text
Agent.prompt(input, images)                        [agent.ts:397]
  └─ normalizePromptInput()                        string → UserMessage
       └─ runPromptMessages(messages)               [agent.ts:456]
            └─ runWithLifecycle(executor)           [agent.ts:538]
                 │  建 AbortController、置 activeRun、isStreaming = true
                 └─ executor(signal)
                      ├─ createContextSnapshot()   复制 messages / tools
                      ├─ createLoopConfig()         [agent.ts:497] 装配 AgentLoopConfig
                      └─ runAgentLoop(prompts, context, config, emit, signal, streamFn)
                                                            [agent-loop.ts:123]
                           ├─ declareToolChanges() 工具增删转成 system message
                           ├─ emit agent_start / turn_start
                           ├─ emit message_start / message_end（initialMessages）
                           ├─ runLoop(...)          [agent-loop.ts:191]
                           │    └─ emit tool_execution_* / turn_* ...
                           └─ emit agent_end
                 （finally）finishRun()  清 activeRun、isStreaming、resolve promise
```

关键跳转位置：

| 步骤                                             | 位置                                                            |
| ------------------------------------------------ | --------------------------------------------------------------- |
| `prompt()` 入口与并发保护                      | [`agent.ts:397`](../packages/agent/src/agent.ts:397)           |
| `runPromptMessages()` 调 `runAgentLoop`      | [`agent.ts:456`](../packages/agent/src/agent.ts:456)           |
| `runWithLifecycle()`：`activeRun` 唯一赋值点 | [`agent.ts:538`](../packages/agent/src/agent.ts:538)           |
| `createLoopConfig()`：装配 `AgentLoopConfig` | [`agent.ts:497`](../packages/agent/src/agent.ts:497)           |
| `runAgentLoop()`：合并输入、发首段事件         | [`agent-loop.ts:123`](../packages/agent/src/agent-loop.ts:123) |
| `runLoop()`：双层循环                          | [`agent-loop.ts:191`](../packages/agent/src/agent-loop.ts:191) |

链路中有三个"接线点"值得记住：

1. **`emit` 是唯一的回流通道。** `createLoopConfig` 传入的 `(event) => this.processEvents(event)` 就是 `runAgentLoop` 的 `emit` 参数；循环不直接改 `Agent` 的状态，只发事件。`processEvents` 负责（a）按事件更新 `streamingMessage`、`messages`、`pendingToolCalls`、`errorMessage`，（b）按订阅顺序 `await` 每个 listener，并把当前 `activeRun` 的 `signal` 一并传入。
2. **idle 语义由此确定。** `agent_end` 是最后一个事件，但 `isStreaming` 与 `activeRun` 要等该事件的 listener 全部 settle 后，才在 `finally → finishRun()` 里清理；所以 `waitForIdle()` 直接返回 `activeRun.promise`，`await agent.prompt()` 也覆盖了 listener 的执行时间。
3. **abort 的所有权在 `Agent`。** `activeRun.abortController` 由 `runWithLifecycle` 创建，`agent.abort()` 只是调它的 `abort()`；循环侧只接收 `signal` 并在检查点判断。

`continue()` 的分支比 `prompt()` 多，因为它要处理"尾部消息不能直接续跑"的情况（[`agent.ts:408`](../packages/agent/src/agent.ts:408)）：

- 空 transcript 或全为 system → 抛错，且**不消耗队列**。
- 尾部是 assistant（provider 不接受以 assistant 收尾）→ 先 drain 一次 steering，没有则 drain 一次 follow-up，退化成 `runPromptMessages`。steering 这条分支带 `skipInitialSteeringPoll: true`，通过 `createLoopConfig` 内的闭包把"首次拉取"置空一次，防止刚 drain 出来的消息在循环入口被二次注入。
- 其余情况 → `runAgentLoopContinue`：不注入新 prompt、不发首条消息事件，内部复用同一个 `runLoop`。

失败路径统一收在 `runWithLifecycle` 外层：`catch` → `handleRunFailure()` 合成一条 `stopReason` 为 `"error"` 或 `"aborted"` 的 assistant 消息，再依次补发 `message_start`、`message_end`、`turn_end`、`agent_end`，保证 UI 侧事件序列完整、不出现"半截流"。

---

## 2.2 整体设计思路和架构

本节回答“各部分负责什么，为什么这样划分”；2.3 按一次运行的顺序串起实现，2.4 则保留工具声明、轮次回调、取消机制与运行生命周期的专题详解。

### 2.2.1 分层与调用关系

```text
宿主应用，例如 coding-agent
  → Agent：状态、消息队列、事件订阅、运行控制
    → runAgentLoop / runAgentLoopContinue
      → runLoop：轮次与工具调度
        → 注入的 streamFn：模型请求出口

pi-ai：提供上述各层使用的模型、消息、工具声明与流事件协议
```

`Agent` 是便利封装，不是低层循环的必需依赖。宿主可以直接调用两个 run 入口，自己保存消息、实现队列回调和处理事件；`agentLoop()` / `agentLoopContinue()` 则将这两个入口包装为 `EventStream`。这些 API 由包入口导出，见 2.1。

包内的主要依赖方向是 `agent.ts → agent-loop.ts`，二者使用 `types.ts` 的契约和 `pi-ai` 的协议；底层循环不导入 `Agent`。因此，“循环怎么执行”和“调用方怎样保存、展示、控制这次执行”可以分别实现。

`streamFn` 也由外部注入，包不必为了运行循环而加载某个内置模型目录或固定 provider。宿主可通过 `setDefaultStreamFn` 安装兜底实现；未显式传入且未安装默认实现时，`getDefaultStreamFn()` 抛错。这个默认值是模块级配置，不是会话历史或运行恢复状态。

### 2.2.2 状态所有权：Agent、循环与宿主分别保存什么

| 层次 | 保存或维护的数据 | 生命周期 |
| --- | --- | --- |
| `Agent` 实例 | 消息历史、工具实现、模型与思考等级；两个输入队列；订阅者；`ActiveRun`；流式显示与错误状态。 | 随实例存在，可经历多次 run。 |
| 底层循环 | 当前上下文与配置、上一轮完成信息、待注入消息、续跑标记、本次新增消息。 | 服务于本次 run，通过参数、局部变量和返回值衔接。 |
| 上层宿主 | 持久会话、分支、压缩记录、权限和模型路由等应用策略。 | 由宿主决定，可能跨进程保存。 |

所谓“无状态循环内核”，是指底层不自行保存跨 run 的实例状态，下一次调用需要重新传入起点；不是说它没有运行状态，也不是说它是纯函数。循环会修改消息数组、替换上下文，并调用具有 I/O 副作用的模型和工具。

通过 `Agent` 启动时，`createContextSnapshot()` 复制 messages、tools 的顶层数组；状态 setter 也复制被赋入的数组。这样可以避免数组本身直接共用，但消息和工具对象仍可能共享引用，不是深拷贝或不可变快照。

因此，运行中替换 `agent.state.messages` 不会自动替换循环手中的数组；但宿主回调可以主动重新读取 Agent 或会话状态，并通过返回值刷新运行上下文。需要区分“自动同步”与“显式刷新”。

### 2.2.3 消息历史与工具执行能力

Pi 将系统提示词与工具声明保存在 system 消息中。

按序重放这些消息，可以得到当前提示词和工具声明；`AgentState.systemPrompt` 因此是只读 getter，修改提示词应通过消息表达。

但消息历史不是整个运行环境的唯一来源：

```text
消息历史：对话内容、提示词、工具声明及其变化
context.tools：实际能执行的工具，包括 execute 等实现
运行配置：模型、思考等级和请求选项
队列与 ActiveRun：尚未注入的输入和当前运行控制
```

例如历史仍声明 read、write，当前运行时只有 read、search，`declareToolChanges` 就以当前可执行集合为目标，准备移除 write、添加 search 的 system 声明。它可以复用待追加的 system 消息，不一定每次都新建一条。详细背景和算法见 2.4.1。

这种表示保留工具变化的位置，支持声明重放，也给协议适配与前缀复用留下条件。它不能从序列化消息恢复 execute 函数，后者仍需宿主提供。`collapseSystemMessages` 为特定请求格式折叠消息，也不会清理本地历史。

`Agent.reset()` 使用重放结果保留当前提示词与工具声明基线，清除普通对话和队列；这里的基线是当前 system 状态，不是必然回到构造时的初始配置。

### 2.2.4 可替换的策略与执行出口

循环定义执行步骤，宿主通过配置提供策略。

这种将具体策略交给调用方的方式称为控制反转：例如循环知道何时准备请求，但不内置会话存储或压缩策略。

| 接口 | 宿主负责的事情 |
| --- | --- |
| `convertToLlm`、`transformContext` | 转换自定义消息、选择或整理本次请求上下文。 |
| `prepareNextTurn`、`prepareRequest` | 轮间准备、上下文刷新、实际模型选择与思考等级更新。 |
| `finishTurn` | 根据完成结果决定结束、继续，或保留默认调度。 |
| `getSteeringMessages`、`getFollowUpMessages` | 提供在不同时间点注入的排队输入。 |
| `beforeToolCall`、`afterToolCall` | 阻止调用、审计和调整工具结果。 |
| `getApiKey` | 按请求解析凭据，例如会过期的 token。 |
| `streamFn` | 实际发起模型请求，并产生统一的 assistant 流事件。 |
| `emit` | 将循环事件交给宿主；使用 Agent 时接入 `processEvents`。 |

`onPayload`、`onResponse`、`onProviderStreamEvent` 属于传给 provider 的请求选项，不由 Agent 循环直接调用。`onPayload` 可以检查或替换请求体；后两者用于观察响应信息和原始流事件，不能将三者笼统称为只读回调。

`emit` 是事件通道，不是所有数据的唯一出口：底层入口还返回本次新增消息，循环也会修改运行数据。使用 Agent 时，事件负责将这些执行结果同步到实例状态，而不是靠返回后再次批量追加历史。

异常处理按接口区分。部分转换和取消息回调明确要求不抛错；工具流程会把部分异常转换为错误结果；轮次回调或监听器抛错则可能中断低层事件链，由 Agent 外层尝试处理。不能概括为所有回调都以同一种方式处理异常。

### 2.2.5 一次运行的控制与完成边界

`ActiveRun` 将本次运行的三个能力放在一起：controller 发出取消通知，promise 允许外部等待，resolve 在收尾时解除等待。`runWithLifecycle()` 负责建立这个对象、拒绝重复启动、等待执行、处理异常，并在 finally 中清理运行状态。

同一个 Agent 同时只允许一个活动 run，额外输入进入 steering 或 follow-up 队列。取消是协作通知，不是强制中断；完成等待则必须覆盖执行方与事件监听器的收尾。

```text
循环发出 agent_end
  → processEvents 更新状态并等待监听器
  → 底层调用返回
  → runWithLifecycle 的 finally / finishRun
  → 清理 ActiveRun，解除 waitForIdle 的等待
```

因此 `agent_end` 是循环的结束事件，不代表监听器已经完成，也不代表 Agent 当场空闲。状态更新和完成边界的执行细节见 2.3.6、2.3.7；取消与 Promise 机制分别见 2.4.4、2.4.5。

### 2.2.6 与 pi-durable 的关系及能力边界

`pi-durable` 的包依赖中没有 `pi-agent-core`。两者使用 `pi-ai` 的模型与消息协议，但分别实现运行控制；durable 不是在 Agent 外面简单增加一层存储。旧版 AgentHarness 移出后的迁移背景见 0.3。

`pi-agent-core` 本身主要管理内存中的运行数据，没有提供持久执行和崩溃恢复保证。宿主仍可以在被 await 的事件监听器中保存消息，事件接口并不排斥持久化。

需要区分两种恢复：保存历史后重新发起一次模型请求，与精确处理进程中断时已经开始、但结果未知的工具操作。前者可以围绕 core 实现；后者还需要工具副作用、持久化提交与恢复策略等机制，不能仅凭消息落盘就认为已经解决。

---

## 2.3 基本 Agent 循环实现逻辑

本节按一次运行串起 `agent.ts` 与 `agent-loop.ts`。

先明确执行单位和数据，再看入口、单轮、双层调度与最终收尾；各机制的背景与完整展开仍见 2.4。

### 2.3.1 执行单位与关键数据

| 单位 | 含义 |
| --- | --- |
| message | 一条 system、user、assistant、toolResult 或应用自定义消息。 |
| 工具批次 | 一条 assistant 消息请求的全部工具调用。 |
| turn | 一次 assistant 响应，加上该响应触发的工具处理与结果；没有工具也构成一轮。 |
| run | 一次底层入口调用，可以包含多个 turn；通过 Agent 调用时由同一次运行生命周期包围。 |

例如“读取文件并总结”通常包含两个 turn：第一轮模型要求 read 并取得结果，第二轮模型根据结果输出总结。同一轮请求两个工具，不会因此变成两个 turn。

还要区分三份消息数据：

| 数据 | 用途 | 更新方式 |
| --- | --- | --- |
| `Agent.state.messages` | Agent 对外提供的已结束消息历史。 | `processEvents` 收到 message_end 时追加；宿主也可显式替换。 |
| `currentContext.messages` | 当前运行上下文，供后续请求转换使用。 | 循环追加输入和结果，流式期间更新 partial；回调可替换上下文。 |
| `newMessages` | 本次 run 新增消息的累计列表。 | 普通入口含本次输入，Continue 从空列表开始；之后累计新增消息，最终返回。 |

数组不同不代表其中的消息对象互不共享。请求前还可能转换、裁剪或替换上下文，不能将运行上下文直接等同于最终网络请求体。

### 2.3.2 入口初始化：新输入与 Continue

`Agent.prompt()` 先将字符串等输入规范化为消息，再经 `runWithLifecycle` 调用 `runAgentLoop`；已有输入需要接续时，可经对应路径调用 `runAgentLoopContinue`。

| 入口 | 初始化行为 |
| --- | --- |
| `runAgentLoop` | 对 prompts 准备工具差量，建立“历史 + 初始消息”的新数组；发出 agent_start、turn_start 和初始消息事件。 |
| `runAgentLoopContinue` | 校验历史非空且不以 assistant 收尾；newMessages 为空，浅拷贝上下文对象；发出 agent_start、turn_start，不重发历史消息事件。 |

两者进入同一个 `runLoop`（`agent-loop.ts`），都开启新的 run，不恢复上次调用的局部变量。Continue 初始仍共享传入的消息数组；Agent 在调用前已复制顶层数组，直接使用低层 API 则需要留意这个差异。完整对比见 2.4.3。

进入 `runLoop` 后，先读取一次 steering；第一次模型请求前仍会处理这批消息并对齐工具声明。因此 Continue 虽不追加初始 prompt，也可能新增工具声明或队列消息。

### 2.3.3 单个 turn 的执行路径

**一、首次 turn：入口已发出 turn_start。**

```text
普通入口先处理初始输入；Continue 使用现有历史
  → runLoop 处理 pending 消息与工具声明
  → prepareRequest
  → streamAssistantResponse，取得最终 assistant
  → 非 error/aborted 时，处理该消息中的工具批次
  → 追加工具结果，构造完成轮次信息
  → finishTurn
  → turn_end
```

**二、后续 turn：确定继续后，先进行轮间准备。**

```text
prepareNextTurn(上一轮完成信息)
  → 应用返回的 context / model / thinkingLevel，取得 preparedMessages
  → pending 为空时补读 steering
  → turn_start
  → 对 preparedMessages + pendingMessages 准备工具声明
  → 发送消息事件并追加消息
  → prepareRequest
  → 模型响应、工具处理、finishTurn、turn_end
```

`prepareNextTurn` 不在首次 turn 调用，也不会自己促成下一轮；只有调度决定继续才进入。补读 steering 是为了接收准备期间排入的消息，已有 pending 时不重复读取，以免 one-at-a-time 模式在同一轮多取消息。

`prepareRequest` 在本轮消息已追加后执行，包括首次请求；它可以基于完整输入刷新上下文或选择模型。若它替换了上下文，本次请求前不会再自动执行一次工具声明对齐。三个回调的输入、返回值和宿主示例见 2.4.2。

`lastCompletedTurn` 保存的是完成轮次信息，其中 context 和 newMessages 是引用，不是冻结的定稿快照。后续迭代的准备还发生在 turn_start 之前，因此事件边界与内层迭代的起点不完全重合。

### 2.3.4 双层循环与续跑决策

[`runLoop`](../packages/agent/src/agent-loop.ts:191) 使用以下关键状态：

| 变量 | 含义 |
| --- | --- |
| `currentContext` | 当前运行上下文，可被两个准备回调整体替换。 |
| `config` | 当前运行配置；回调返回值可更新其中的模型与思考等级。 |
| `lastCompletedTurn` | 上一轮完成信息；首次为 undefined，后续用于 prepareNextTurn。 |
| `pendingMessages` | 即将注入的消息，来自 steering 或外层选中的 follow-up。 |
| `hasMoreToolCalls` | 外层开始时设为 true，确保进入请求；每轮先设 false，有工具批次时再取 !terminate。 |
| `explicitContinuation` | finishTurn 是否要求下一次请求；若已有自然续跑来源，则不额外增加请求。 |

`hasMoreToolCalls` 这个名称不能理解为始终存在“尚未执行的工具”：第一次为 true 时还没有模型响应；批次处理后，它表示是否因工具结果默认续跑。

**一、双层结构负责不同的调度阶段。**

```text
首次读取 steering
while true：
  hasMoreToolCalls = true
  while hasMoreToolCalls 或 pending 非空：
    准备并完成一个 turn
    assistant 为 error/aborted → 硬退出
    finishTurn 决定 end → 退出
    记录 continue 决定，读取 steering
    若工具结果或 steering 已要求下一轮，消除额外 continue 意图
  读取 follow-up：非空则设为 pending，回到外层顶部
  若仍有显式 continue 意图，回到外层顶部
  否则退出
发出 agent_end
```

内层处理工具结果触发的请求与 steering；它准备停止后，外层检查 follow-up，并在没有自然续跑来源时兑现显式 continue。

显式 continue 通过回到外层顶部、重置 hasMoreToolCalls 来促成下一次请求。这种 context-only turn 表示没有队列输入作为继续来源，不保证上下文原样重发：准备回调仍可替换上下文或追加消息。

**二、结束条件优先于队列读取。**

| 条件 | 行为 |
| --- | --- |
| assistant 为 error/aborted | 不执行该响应中的工具；调用 finishTurn 但忽略决定，发出结束事件并返回。 |
| 正常轮次的 finishTurn 返回 end | 在 turn_end 后结束，不再读取队列或调用 prepareNextTurn。 |
| 工具批次未要求 terminate，或有 steering | 内层继续。 |
| 内层结束，有 follow-up | 外层把它交给下一轮。 |
| 没有自然继续来源，finishTurn 要求 continue | 用当前运行状态再准备一次请求。 |
| 以上均无 | 正常结束。 |

这里描述的是循环的调度动作。宿主回调也可能操作外部队列，不能据此保证整个 run 期间队列从未被消费或修改。

**三、两个队列的区别是投递时机。**

| 项目 | steering | follow-up |
| --- | --- | --- |
| 用途 | 当前工作中的插话或引导。 | 等当前自然工作链结束后追加任务。 |
| 读取点 | runLoop 入口、后续轮次准备后且 pending 为空时、正常 turn_end 后且未被 end 截止时。 | 内层退出后、处理显式 continue 之前。 |
| 是否抢占当前工具 | 不抢占；已进入的工具批次照常处理，取消另由 signal 控制。 | 不抢占。 |

队列由 Agent 或其他宿主实现，循环只调用取消息函数。

Agent 的默认模式为 one-at-a-time，也支持 all；peek 预览选中消息，drain 消费这些消息。返回类型是 AgentMessage，并不在低层强制改成 user 消息。

### 2.3.5 模型响应与工具结果的数据流

**一、模型请求前还有消息转换与凭据解析。**

[`streamAssistantResponse`](../packages/agent/src/agent-loop.ts:439) 的请求路径是：

```text
currentContext.messages
  → transformContext（可选）
  → convertToLlm
  → normalizeContext
  → 动态解析 API key
  → streamFunction(model, context, options)
```

transformContext 返回的消息用于这次请求转换，函数本身没有自动将返回数组赋回运行上下文。工具声明通过消息承载，context.tools 留给执行器；provider 负责生成具体线上格式。

**二、流式 assistant 占用同一个消息位置。**

| 流事件 | 运行上下文与 Agent 事件 |
| --- | --- |
| start | 追加 partial assistant，发出 message_start。 |
| text/thinking/toolcall 的更新 | 替换上下文末尾的 partial，发出 message_update。 |
| done/error | 取得最终结果，替换 partial 或直接追加，发出 message_end。 |

没有 start 时会补发 message_start；流自然结束时也会尝试从 result() 取得最终消息。每个文本片段不会作为独立历史消息追加。最终 assistant 返回 runLoop 后，才被加入 newMessages；工具只在完整响应结束后执行，不在 toolcall_end 时立即启动。

**三、工具批次分为准备、执行、结果整理。**

```text
tool_execution_start
  → 查找工具、prepareArguments、校验参数、beforeToolCall
  → 执行获准的工具，产生可选的 tool_execution_update
  → afterToolCall
  → tool_execution_end
  → toolResult 的 message_start / message_end
```

未知工具、准备失败或被阻止时，可以直接形成错误结果，跳过 execute 和 afterToolCall；执行异常通常也转为错误工具结果。afterToolCall 若替换 content 却未提供 structuredContent，会移除旧 structuredContent，避免两者不一致。

全局 toolExecution 为 sequential，或本批任一工具要求 sequential 时，整批串行；否则默认并行。并行模式仍依次准备全部调用，再并发执行获准工具。执行结束事件按各调用完成次序产生，toolResult 消息与 turn_end.toolResults 则按 assistant 原始调用顺序整理。

这些工具结果的消息事件由批次辅助函数发送，批次返回后 runLoop 再统一追加到 currentContext.messages 和 newMessages。应区分事件发送、Agent 状态追加与运行数组追加的具体位置。

**四、截断与 terminate 处理不同问题。**

assistant 的 stopReason 为 length 且带工具调用时，runLoop 改走 failToolCallsFromTruncatedMessage，整批生成错误结果而不执行。因为被截断的参数即使可解析，也可能语义残缺，模型需要重新发出完整调用。

terminate 则在已安排调用完成后汇总：非空批次的每个最终结果都为 terminate=true，才取消“因工具结果而默认再请求模型”的行为。它不跳过剩余工具，不直接结束 run；steering、follow-up 或 finishTurn 的 continue 仍可促成下一轮。beforeToolCall 的阻止结果也可以参与这条规则。

导出的 runToolCall 复用单次工具的准备、校验和前后回调，但不自动发事件或写消息；需要工具内部再调用工具时，可以通过它接入同一套策略。它不是重新启动一轮 Agent 循环。

### 2.3.6 事件如何形成 Agent 状态

使用 Agent 时，底层的 emit 接入 [`processEvents`](../packages/agent/src/agent.ts:616)。该方法先更新实例状态，再按注册顺序 await 订阅者：

| 事件 | Agent 状态变化 |
| --- | --- |
| message_start / message_update | 更新 streamingMessage，供界面或调用方读取当前消息。 |
| message_end | 清除 streamingMessage，将完成消息追加到 state.messages。 |
| tool_execution_start / tool_execution_end | 创建新的 pendingToolCalls 集合并添加或移除调用 id。 |
| turn_end | 若 assistant 带 errorMessage，更新错误状态。 |
| agent_end | 清除 streamingMessage；此处尚不释放 ActiveRun。 |

因此模型流期间，currentContext.messages 已经含 partial，而 Agent.state.messages 通常还没有这条 assistant；后者在 message_end 才接收完成消息。工具执行状态与对话历史也分别由不同事件维护。

这解释了为什么 Agent 调用底层后不再根据返回值批量追加消息：历史已经随 message_end 更新，再追加会重复。底层返回值主要供直接使用低层入口的调用方获取本次新增消息。

订阅者执行时能看到已经更新的 Agent 状态，并接收当前 signal。慢监听器会延迟循环后续步骤；不是无等待的后台通知。订阅的取消函数只解除后续订阅关系，不负责取消正在运行的 Agent。

### 2.3.7 正常结束、失败与取消的收尾

**一、正常结束由循环决定，空闲由外层生命周期决定。**

没有工具结果续跑、队列输入或显式 continue，或者 finishTurn 返回 end 时，循环发出 agent_end。Agent 等待该事件的监听器后，底层调用返回，runWithLifecycle 才进入 finally，调用 finishRun。

finishRun 重置 isStreaming、streamingMessage、pendingToolCalls，完成 ActiveRun.promise 并清除 activeRun。waitForIdle 因而等待的是运行收尾，不是单纯等待某个结束事件，也不以业务成功为前提。详细机制见 2.4.5。

**二、协议内失败与直接抛错分开处理。**

模型通过 error/aborted assistant 表达失败时，循环可正常完成结束事件。若配置回调或监听器直接抛错，低层调用可能 reject；Agent 外层通过 handleRunFailure 尝试合成失败 assistant 并补发消息与结束事件，finally 仍会清理状态。

若失败处理的监听器再次抛错，补发不保证全部完成。直接调用低层入口时，也没有 Agent 这层统一异常收尾，调用方需遵守接口契约并处理拒绝。

**三、取消是协作通知，不是双层循环的统一退出条件。**

Agent.abort 触发 controller，信号向模型、工具与部分回调传递。工具准备和批次调度有局部检查，但 while 条件没有 !signal.aborted；工具取消错误也不会自动等同于 aborted assistant。

因此取消后仍可能经过工具结果、finishTurn、下一次请求准备，直到对应路径结束。执行方若不配合，外层不能强制打断；已经发生的副作用也不会自动回滚。完整传递与检查路径见 2.4.4。

---


### 2.3.8 对外回调接口：分类、传递与 Agent 适配

本节从宿主接入角度汇总回调，重点区分“谁提供函数”“谁传递函数”和“谁实际调用函数”。

轮次回调的完整时序与设计见 2.4.2。

#### 2.3.8.1 接口边界与总体分类

`runLoop()` 是 `agent-loop.ts` 内部函数，公开入口是 `runAgentLoop()`、`runAgentLoopContinue()`；两个入口接收配置、事件出口和模型流函数，再交给内部循环。所谓无状态，是不保存跨 run 的实例状态，不代表执行期间没有局部状态或副作用。

从整个底层执行链看，对外提供的函数分为以下几组：

| 分类 | 接口 | 作用与实际调用层 |
| --- | --- | --- |
| 事件通知 | 独立参数 `emit` | 入口、循环及辅助函数发送生命周期、消息和工具执行事件。 |
| 轮次准备与调度 | `prepareRequest`、`prepareNextTurn`、`finishTurn` | 循环更新运行状态，或取得结束、继续决定。 |
| 工具干预 | `beforeToolCall`、`afterToolCall` | 工具辅助流程阻止执行或调整最终结果。 |
| 请求消息转换 | `transformContext`、`convertToLlm` | 请求辅助函数整理 AgentMessage，再转换为模型可接受的 Message。 |
| 动态输入 | `getSteeringMessages`、`getFollowUpMessages` | 循环在不同调度点向宿主获取待注入消息。 |
| 动态凭证 | `getApiKey` | 请求辅助函数在每次模型请求前解析凭证。 |
| 模型执行实现 | 独立参数 `streamFn` | 请求辅助函数调用它取得标准化 assistant 响应流。它是执行实现的注入点。 |
| provider 请求回调 | `onPayload`、`onResponse`、`onProviderStreamEvent` | 由配置转交模型流函数及 provider 实现，循环本身不直接调用。 |

除 `emit`、`streamFn` 是独立参数外，表中其余函数都通过 `AgentLoopConfig` 属性传入。

`convertToLlm` 在底层配置中必填，Agent 则提供默认转换实现；其他列出的配置回调均可选。契约见 [`types.ts`](../packages/agent/src/types.ts)。

`transformContext` 的返回数组用于本次请求转换，不会自动赋回 `currentContext.messages`；两个准备回调返回的 context 则会替换循环持有的运行上下文。消息转换与运行状态更新因此需要分别理解。

工具定义自身还可以提供 `prepareArguments` 和必需的 `execute`，后者接收用于报告部分结果的 `onUpdate`。

这些属于工具实现契约，不属于 `AgentLoopConfig` 的全局前后钩子；工具执行路径见 2.3.5。

#### 2.3.8.2 事件通知与执行干预的区别

`emit` 的类型是：

```typescript
export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;
```

循环不会从它的返回值读取“结束”“继续”“阻止工具”等业务决定。因此应称为**事件通知接口，没有返回值决策协议**，而不能绝对称为“只读、无法影响执行”。

例如，在 Agent 的 `turn_end` 监听器里调用 `agent.steer(message)`，监听器返回后循环再取 steering，可能因此进入下一轮；调用 `agent.abort()` 则发出协作取消信号。这些影响来自其他控制 API，不来自监听器返回值。

此外，事件发送点会等待 `emit`，耗时会延迟后续步骤，异常可能打断正常事件链。事件参数也没有统一深拷贝或冻结，部分消息对象共享引用；接口并不提供强制不可变隔离，不应依赖修改事件对象来实施策略。

策略回调则有明确的返回值协议：

| 回调 | 调用位置 | 可通过返回值改变什么 |
| --- | --- | --- |
| `prepareNextTurn` | 已决定继续后、下一轮 turn_start 前；首次不调用。 | context、model、thinkingLevel，以及交给正常消息流程追加的 messages。 |
| `prepareRequest` | 每次请求前，包括首次；本轮待输入消息已追加。 | context、model、thinkingLevel，不提供 messages 字段。 |
| `finishTurn` | assistant 与工具结果完成后、turn_end 前。 | end、continue，或不返回决定以使用默认调度。 |
| `beforeToolCall` | 参数准备、校验通过后，execute 前。 | block、reason，以及被阻止结果的 terminate 提示。 |
| `afterToolCall` | 实际执行结束后，tool_execution_end 和结果消息前。 | content、details、structuredContent、isError、usage、terminate。 |

工具前后钩子同样属于执行干预，区别在于作用范围是单次工具调用。未知工具、参数失败或被阻止的调用会跳过 execute 和 after；实际执行抛错并形成错误结果后，仍会进入 after。截断响应中的工具调用走专门的失败路径，不执行这两个钩子。

`finishTurn` 的 continue 保证下一次模型请求，但不会与工具或队列已促成的请求叠加；error/aborted assistant 仍是硬退出。工具结果的 terminate 则只参与批次默认续跑规则，不等于直接结束 run。完整规则分别见 2.4.2、2.3.5。

异常处理也不能一概而论：消息转换、队列取消息和凭证回调的契约要求不抛错并返回安全值；工具流程捕获部分异常并转换为错误结果；轮次回调或监听器异常可能使低层入口 reject，Agent 再尝试外层失败收尾，见 2.3.7。

#### 2.3.8.3 配置对象如何携带回调向下传递

疑问的典型例子是：`createLoopConfig()` 设置了三个 provider 回调，为什么 `runAgentLoop()` 没有三个同名形参？原因是它们属于一个配置对象的属性，而非独立实参。

[`createLoopConfig`](../packages/agent/src/agent.ts:502) 返回的对象包含：

```typescript
onPayload: this.onPayload,
onResponse: this.onResponse,
onProviderStreamEvent: this.onProviderStreamEvent,
```

调用时，整个对象占据第三个实参位置：

```typescript
await runAgentLoop(
    messages,
    this.createContextSnapshot(),
    this.createLoopConfig(options),
    (event) => this.processEvents(event),
    signal,
    this.streamFunction,
);
```

`runAgentLoop` 通过 `config: AgentLoopConfig` 接收它，再把对象传给 `runLoop` 的 `initialConfig`；内部用局部变量 config 维护运行配置。轮次准备更新模型等字段时也通过对象展开保留其余配置，不会因此丢掉这些回调。

类型上，三个属性由继承关系进入 `AgentLoopConfig`：

```text
AgentLoopConfig extends SimpleStreamOptions
  → SimpleStreamOptions extends StreamOptions
    → StreamOptions extends ProviderRequestOptions<Model<Api>>
```

`onPayload`、`onResponse` 定义在 ProviderRequestOptions；StreamOptions 定义 onProviderStreamEvent，并重新声明 onResponse，补充它在消费响应体前调用的说明。见 [`pi-ai/types.ts`](../packages/ai/src/types.ts:161)。类型继承允许配置包含这些属性，运行时真正携带它们的是配置对象。

最终，底层在 [`streamAssistantResponse`](../packages/agent/src/agent-loop.ts:439) 中调用：

```typescript
const response = await streamFunction(config.model, llmContext, {
    ...config,
    apiKey: resolvedApiKey,
    identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
    signal,
});
```

`...config` 将回调函数引用也放进请求 options，后面的字段覆盖对应属性。整条路径是：

```text
Agent 的回调属性
  → createLoopConfig() 返回对象
  → runAgentLoop(..., config, ...)
  → runLoop(..., initialConfig, ...) 的局部 config
  → streamAssistantResponse(..., config, ...)
  → streamFunction(model, llmContext, { ...config, ... })
  → provider 实现读取并调用回调
```

因此，“接受并传递回调”和“实际调用回调”是两项职责。若注入的 streamFunction 忽略某个选项，循环不会代替它触发相应回调。

#### 2.3.8.4 三个 provider 回调的用途与层次

这三个函数关注模型请求的协议细节，与 Agent 的 turn、message、tool 生命周期事件属于不同层次。

| 回调 | 参数与时机 | 返回值及边界 |
| --- | --- | --- |
| `onPayload(payload, model)` | provider 请求体构建后、发送前，检查请求内容。 | 可同步或异步返回替换请求体；undefined 表示保留。因此不是只读观察接口。 |
| `onResponse(response, model)` | 收到 HTTP 响应后、消费响应体流前，观察状态码、响应头等信息。 | void 或 Promise<void>，没有替换响应的返回值协议。 |
| `onProviderStreamEvent(data, model)` | provider 流事件解析后、转换为 Pi 标准事件前，观察 adapter 提供的数据。 | void 或 Promise<void>；数据由 adapter 拥有，契约要求只读。不支持的 adapter 不调用它。 |

上述触发仍取决于 streamFunction 和具体 adapter；不能把三个回调理解为由 runLoop 保证发生的生命周期节点，也不能把模型请求次数直接当成各回调的触发次数。

```text
prepareRequest                         确定运行上下文、模型与思考等级
  → transformContext → convertToLlm    形成请求消息视图
  → normalizeContext → getApiKey
  → streamFunction
      → onPayload                      观察或替换 provider 请求体
      → onResponse                     观察 HTTP 响应信息
      → onProviderStreamEvent          观察 provider 原始流事件
  → 消费标准化 assistant 响应流
      → emit message_start/update/end  通知 Agent 层消息进展
```

这表示接口所处的层次；provider 请求在后台产出流事件时，原始事件回调与外层标准化消息通知可以交错发生，并非先完成全部原始回调再发送全部消息事件。

#### 2.3.8.5 Agent 对底层接口的适配

Agent 除了在构造选项中接收回调、保存为公开属性，还通过 `createLoopConfig` 与事件处理完成三种适配。

**一、单一事件出口适配为多个订阅者，并先更新实例状态。**

```text
底层 await emit(event)
  → Agent.processEvents(event)
      → 按事件更新 Agent.state
      → 按注册顺序 await listener(event, signal)
  → 底层继续执行
```

外部通过 `subscribe(listener)` 注册监听器，返回函数用于取消订阅。

listeners 实际是 Set，重复注册同一函数引用不会增加第二份监听。

`processEvents` 不只是转发：例如 message_end 先追加 state.messages，再通知监听器，因此监听器能看到更新后的实例状态。具体状态变化见 2.3.6。

**二、取消息回调适配为消息队列 API。**

| 底层接口 | Agent 安装的实现 | 宿主操作 |
| --- | --- | --- |
| `getSteeringMessages` | 从 steeringQueue 按当前模式 drain；特定 Continue 路径跳过首次读取。 | 调用 `steer(message)` 入队。 |
| `getFollowUpMessages` | 从 followUpQueue 按当前模式 drain。 | 调用 `followUp(message)` 入队。 |

宿主通过 Agent 使用时通常不直接提供这两个回调；直接调用底层入口时，则需要自行提供输入来源。读取时机和 all / one-at-a-time 模式见 2.3.4。

**三、轮间准备接口适配参数。**

低层只有 `config.prepareNextTurn(previousTurn)`；Agent 则提供：

```text
prepareNextTurn(signal?)
prepareNextTurnWithContext(previousTurn, signal?)
```

两者同时配置时优先调用 prepareNextTurnWithContext，不会依次调用两个；包装层补入当前运行的 signal。其他轮次回调和工具前后钩子直接转交底层配置，provider 回调也作为属性转交，而非注册进 listeners。

最后，`agent_end` 监听器仍属于本次运行的等待范围，完成后才进入 finishRun 并解除 waitForIdle。监听器内部不能等待当前 run 的 waitForIdle，否则运行等监听器、监听器又等运行完成，形成相互等待。完成边界见 2.3.7、2.4.5。

---

## 2.4 实现细节讨论

### 2.4.1 `declareToolChanges`：让工具声明与可执行工具保持一致

`declareToolChanges`（[`agent-loop.ts:389`](../packages/agent/src/agent-loop.ts:389)）解决的是一个具体问题：**消息历史里声明的工具，可能与运行时实际能执行的工具不一致。**

例如，历史中声明了 `read`、`write`，但当前运行时已经移除 `write`，新增 `search`。下一次请求前，需要把这个变化记录到消息中：

```text
历史声明：read、write
当前可执行工具：read、search
待追加消息：user("查找相关文件")

处理后待追加的消息：
  system：移除 write，添加 search 的声明
  user("查找相关文件")
```

函数只准备这批消息。发送事件、追加上下文、调用模型，都由调用方负责。

#### 2.4.1.1 前置背景：多轮对话、KV cache 与工具声明

讨论函数实现前，先分清三件事：**会话历史提供上下文，KV cache 复用计算，工具协议决定声明放在哪里。**

**一、多轮对话：模型本身与 API 服务的状态要分开理解**

多轮对话依赖会话历史：

- 应用通常在本地保存用户消息、assistant 回复和工具结果，下一轮将所需历史一起提交。
- 模型根据本次推理可见的上下文生成回答，不会因为两次请求来自同一个客户端，就自动知道上一轮说了什么。

例如，第一轮用户问“北京有哪些景点”，第二轮只问“其中哪些适合冬天去”，模型需要看到第一轮的问答，才能理解“其中”指什么。

以传统的**无状态调用**方式为例，**历史确实由 Agent 维护**，每次请求显式携带本轮所需的历史：

```text
第一轮：Agent → API：[U1]             → 返回 A1
第二轮：Agent → API：[U1, A1, U2]     → 返回 A2
第三轮：Agent → API：[U1, A1, U2, A2, U3]
```

将这种连续对话理解为“Agent 用本地历史消息构造出来的”，是准确的。所谓多轮对话的“假象”，指的是模型并没有在独立请求之间自动记住上一轮；连续性来自本次提供的上下文。

但不能进一步推导出“所有模型 API 都不保存会话”——**模型本身不会自动记忆，与 API 服务能否替客户端保存历史，是两个问题。**

随着模型提供商API的发展演进，对话历史也可以由服务端保存：客户端通过会话或响应标识引用已有上下文，只发送新增内容。

例如 OpenAI 后来的 Responses API 可以用 `previous_response_id` 接续上一条响应，或通过 Conversations API 管理持久会话：

```text
第一轮：Agent → API：input = U1
        API → Agent：A1，响应标识 R1

第二轮：Agent → API：previous_response_id = R1，input = U2
        服务端接续 R1 的上下文，生成 A2
```

客户端只传 U2，不代表模型只根据 U2 回答；此前上下文由服务端提供。

多轮对话不要求每次都在网络上重传完整历史，但每次推理都必须有足够的上下文。服务端保存会话也不等于修改模型权重；它仍然是在为本次推理组织输入。Responses 的这两种状态管理方式见 [OpenAI 会话状态文档](https://developers.openai.com/api/docs/guides/conversation-state)。

无状态调用也不意味着必须永久提交从会话开始以来的每条消息；应用可以选择、裁剪或压缩历史，提交本轮需要的上下文。

**二、KV cache：历史参与推理，不等于历史计算全部重做**

KV cache 缓存的是计算状态，不是会话记录。KV 指注意力计算中的 Key、Value。生成后续 token 时，模型可以复用先前 token 的这些中间结果，而不必重新计算已有部分。服务端的前缀缓存则可以在后续请求使用相同输入前缀时，复用对应的计算结果。

因此，即使客户端再次提交相同历史，也可能命中缓存。缓存不会让缺少历史的请求自动获得对话内容，也不能替代应用的会话存储。

“每次模型对整个消息列表进行推理”更准确的含义是：历史上下文仍会影响本轮生成，而不是所有历史 token 都一定从头计算。服务端续传主要减少历史管理和传输的负担，缓存复用则减少重复计算，两者不能等同。

使用 `previous_response_id` 也不意味着历史输入不再计费；OpenAI 文档明确说明，响应链中的历史输入 token 仍作为输入计费，缓存计价是另一项机制。见 [会话状态文档](https://developers.openai.com/api/docs/guides/conversation-state)。

前缀复用要求输入保持一致。如果在输入靠前的位置修改提示词或工具定义，从变化处开始的后续计算通常就无法直接复用；在末尾追加内容，则更有利于保留已有前缀。实际命中还取决于服务端的缓存规则、有效期和请求格式，不能概括为“头部任何变化都会让全部缓存失效”。

**三、传统工具声明：顶层 `tools` 与历史中的工具调用各管什么**

工具声明也是模型输入的一部分，但在线上出现的位置因协议而异。

工具的名称、描述和参数 schema 用来告诉模型“能调用什么、怎样调用”，执行函数仍留在应用侧。

工具增删时，既要更新应用能执行的工具，也要让下一次请求中的声明与之对应。

传统 Chat Completions 将当前工具的完整定义放在请求顶层的 `tools` 参数中，`messages` 则记录用户消息、assistant 发起的工具调用和工具结果：

```text
tools：read 的名称、描述、参数定义

messages：
  user：读取文件
  assistant：tool_calls = read(path)
  tool：文件内容
```

所以，“历史消息不包含工具定义列表”是准确的，但“历史里没有任何工具上下文”不准确。**工具定义、工具调用、工具结果是三种不同的信息。** 历史里调用过 read，不会代替本次请求对 read 的定义；希望模型继续调用它时，仍需在本次 `tools` 中提供声明。

传统方式也可以随着对话更换工具，只是每次提交的都是本次完整集合：

```text
第一轮：tools = [read]
第二轮：tools = [read, search]
第三轮：tools = [search]
```

这里已经发生了新增和移除，只是没有在消息历史中记录“从哪个位置起，工具集合发生了变化”。

**四、增量工具声明：在历史中表达变化，且各协议的增删能力不同**

如果协议只接受请求顶层的完整 `tools` 列表，工具变化就需要更新这份列表；如果允许在消息历史中追加声明，就可以将变化放在发生的位置，保留之前的前缀。这是将工具变化记录为消息的一项实际价值。

Responses 仍支持顶层 `tools`；在支持的路径中，还可以向 `input` 放入 `additional_tools` 项，使工具从特定位置起可用：

```text
input：
  用户消息 U1
  assistant 回复 A1
  additional_tools：添加 search
  用户消息 U2
```

手动重传历史时需要保留该项的位置。它不是与 Pi 的 `toolsAdded / toolsRemoved` 一一对应的原生增删接口；特别是本仓库使用的 Responses 增量路径，移除工具通过文本告知模型，后面会展开说明。见 [OpenAI 工具追加文档](https://developers.openai.com/api/docs/guides/tools-tool-search#add-tools-at-a-specific-point-in-the-input)。

Anthropic Messages 的普通路径也使用顶层 `tools`，并非所有 Messages 请求都能中途增删。支持相应模型、平台和 beta 扩展时，才可以在 `messages` 的 system 消息中使用 `tool_addition` / `tool_removal` 块；`inline-tools-2026-09-15` 还允许添加块直接携带完整工具定义：

```text
messages：
  ……之前的对话
  system：tool_addition 添加 search，tool_removal 移除 read
  ……之后的对话
```

这里的 removal 是结构化的协议操作，与发送“不要再调用 read”的普通文本不同。见 [Anthropic 中途工具变化文档](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages)。

**增量声明与服务端会话状态相互独立。** 即使每次重传完整历史，也可以在其中记录工具变化；能在历史中增删工具，不意味着 API 一定替客户端保存这段历史。变化的是声明的位置与表达方式，而不只是下一轮的工具数量。

**五、Pi 的 provider 适配：统一记录变化，再按协议表达**

结合本仓库，provider 适配分成两个层面。

`declareToolChanges` 生成 `SystemMessage.toolsAdded` / `toolsRemoved`，这是 Pi 内部的结构化表示，不等于往提示词里写一句“新增工具”。

随后 `pi-ai` 根据模型能力转换成具体请求：

- [`resolveTranscript`](../packages/ai/src/utils/transcript.ts:115) 处理能否保留对话中途的 system 消息；不能保留时，将当前提示词和工具状态折叠到开头。
- [`resolveTranscriptTools`](../packages/ai/src/utils/transcript.ts:252) 处理工具声明放在请求顶层，还是放在消息历史中的变化位置。

支持中途 system 消息，不代表支持在其中声明工具；这两项能力需要分别判断。折叠也只是构造请求，不会删除本地保存的历史。

**各协议在当前实现中的主要路径如下：**

| 协议路径 | 工具声明在线上放在哪里 | 如何处理后续变化 |
| --- | --- | --- |
| 普通 OpenAI Chat Completions 兼容路径 | 请求顶层 `tools` | 每次发送重放得到的当前完整工具集合。 |
| 支持 Kimi 工具追加扩展的 Chat Completions 路径 | 初始工具放顶层，后续通过 `{ role: "system", tools: [...] }` 追加 | 支持追加；删除或同名重定义需要重新折叠到顶层集合。 |
| 支持 `additional_tools` 且支持中途 system 消息的 Responses 路径 | 包括初始工具在内，都放入 `input` 中的 `additional_tools` item | 可以追加和替换先前 item 中的同名声明；移除用文本告知模型，不是原生删除。 |
| Responses 的 tool-search 兼容路径 | 顶层集合与合成的 `tool_search_call` / `tool_search_output` | 通过 search output 追加声明；删除或重定义需要重新折叠。 |
| Anthropic 原生工具变化路径 | 初始工具放顶层；后续放在中途 system 消息的 `tool_addition` / `tool_removal` 块中 | 原生增删；同名新定义替换旧定义。 |
| Anthropic 未启用原生变化的路径 | 请求顶层 `tools` | 发送当前完整工具集合。 |

这些路径由模型兼容配置和当前上下文共同决定，不能只看厂商名称。例如 Anthropic 的原生路径还要求支持中途 system 消息、支持工具变化，并且开头有初始工具，见 [`buildParams`](../packages/ai/src/api/anthropic-messages.ts:1432)。

Chat Completions 的扩展路径可对照 [`resolveTranscriptTools` 的调用](../packages/ai/src/api/openai-completions.ts:798) 与 [`kimiToolMessage` 的构造](../packages/ai/src/api/openai-completions.ts:1246)：前者决定哪些声明放顶层，后者将未折叠的新增工具放入 system 消息。

**通用的 `TranscriptToolSupport` 有三种取值：**

| 取值 | `resolveTranscriptTools` 的行为 | 当前使用示例 |
| --- | --- | --- |
| `none` | 将全部工具变化折叠成当前完整集合，放在请求顶层。 | 普通 Chat Completions 工具列表。 |
| `additions` | 将历史折叠到最后一次删除或重定义的位置；其后的纯新增仍放在原位置。 | Kimi 工具追加、Responses tool-search 路径。 |
| `changes` | 顶层工具集合为空，所有工具从初始声明起都在历史位置表达；允许同名替换。 | Responses `additional_tools` 路径；删除用文本模拟。 |

**Anthropic 原生增删独立于通用 `changes` 分支。** 它在自己的适配器中独立生成原生块，而通用 `changes` 的注释明确说明其线上删除用文本表达。

`additions` 的折叠可以用一个例子理解：

```text
历史：S0 添加 read
      S1 添加 search
      S2 移除 read
      S3 添加 write

不能就地删除时：
  顶层 tools = S0 到 S2 重放后的结果 = [search]
  S3 仍在原位置追加 write
```

它不必从此把所有后续新增都塞回顶层；下一次只有新增时，可以继续保留这段已构建的前缀。返回值中的 `foldedSystemMessages` 就标记了多少条 system 消息的工具变化已经计入顶层集合，避免重复声明。

**Responses 的同名覆盖还有一条限制。** 源码注释记录：`additional_tools` 可以覆盖先前 item 中的同名定义，但不能覆盖请求顶层声明。因此 `changes` 路径从第一批工具起就使用 `additional_tools`，而不是先放顶层、以后再尝试覆盖。选择规则见 [`getResponsesToolSupport`](../packages/ai/src/api/openai-responses-shared.ts:167)。

这条路径还会在后续工具批次前补充文本，说明“这是增量更新，原有工具继续可用”；移除时告知模型不要再调用，并在后续更新中重申仍不可用的工具。见 [`convertResponsesMessages`](../packages/ai/src/api/openai-responses-shared.ts:192)。这说明内部声明状态与线上可表达的状态未必完全一致，适配层需要弥补协议限制；运行时仍按实际工具集合查找并执行。

Anthropic 原生路径则能生成真正的 `tool_removal` 块。同名重定义时，本地记录的“移除 + 添加”会转换为新定义的 `tool_addition`，省略同名 removal，见 [`anthropic-messages.ts`](../packages/ai/src/api/anthropic-messages.ts:1652)。

这种分层让 `declareToolChanges` 不必接收 `model`：它只记录工具变化，具体表达方式由请求时选中的适配器决定。即使 `prepareRequest` 切换模型，也不需要把本地历史改写成另一家的协议格式。

**六、具体的缓存优化：Anthropic 的占位工具**

缓存优化还会影响具体的适配实现。Anthropic 的原生路径有一个具体例子：首次请求就在顶层初始工具后加入延迟加载的 `__pi_deferred_placeholder__`。源码注释说明，服务端会为中途工具变化引入隐藏的提示结构，提前声明这个占位工具，可以从第一次请求起稳定这部分前缀；注释记录了未使用它时首次变化出现完整缓存未命中的测量结果。占位工具不被激活，模型不可见。见 [`DEFERRED_TOOL_PLACEHOLDER`](../packages/ai/src/api/anthropic-messages.ts:215) 和 [`params.tools` 的构造](../packages/ai/src/api/anthropic-messages.ts:1527)。

**七、仓库中的会话续传：完整上下文可以在传输层转成增量请求**

会话续传与上述工具适配是不同的机制。本仓库的 Codex WebSocket 可通过 `previous_response_id` 发送增量 `input`（[`openai-codex-responses.ts:1481`](../packages/ai/src/api/openai-codex-responses.ts:1481)）；Anthropic message threads 可通过 `previous_message_id` 发送新增消息（[`anthropic-messages.ts:363`](../packages/ai/src/api/anthropic-messages.ts:363)）。两者都会检查已有前缀能否继续使用，不能继续时重新构建完整请求或新建 thread。因此不能把本地提供完整上下文、线上只发送增量、服务端命中缓存这三种行为混为一谈。

#### 2.4.1.2 输入与输出

```typescript
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[]
```

| 输入 | 含义 |
| --- | --- |
| `context.messages` | 已进入上下文的历史消息，其中的 system 消息记录过去的工具声明。 |
| `context.tools` | 当前运行时可执行的工具，是本次对齐的目标。`undefined` 按空集合处理，历史中仍声明的工具会被移除。 |
| `pendingMessages` | 即将追加、尚未进入上下文的消息，可能包含 system、user 等消息。 |

输出是**处理后的待追加消息数组**，不包含完整历史。长度保持不变，或因新增一条 system 消息而增加 1；原有消息的相对顺序不变。

函数不会修改输入数组或其中的消息对象。需要替换 system 消息时，创建新对象并保留其 `content`、`sections`、`timestamp` 等其他字段；其他消息继续复用原对象。

它有两个调用位置：

- [`runAgentLoop`](../packages/agent/src/agent-loop.ts:132)：处理首次传入的 `prompts`。
- [`runLoop`](../packages/agent/src/agent-loop.ts:251)：处理下一次请求前的 `preparedMessages + pendingMessages`；后者可能来自 steering 或 follow-up。

调用方应传入尚未追加的这一批消息，避免把同一批历史重复追加。这是使用方式上的要求，不是函数检查的对象引用“不相交”约束。

#### 2.4.1.3 前置规则：怎样从消息恢复工具集合

工具变化保存在 system 消息的两个字段中：

- `toolsAdded`：新增或更新工具的完整声明，包括名称、描述、参数 schema 等。
- `toolsRemoved`：待移除工具的名称，如 `{ name: "write" }`。

[`getCurrentTools`](../packages/ai/src/utils/transcript.ts:58) 按消息顺序处理这些字段，这个过程称为“重放”：

```typescript
for (const message of messages) {
    if (!isSystemMessage(message)) continue;
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
}
```

这里的 `tools` 是以名称为键的 `Map`。每条消息先删除，再添加；添加同名工具会覆盖旧定义，其他工具继续保留。**后面的 system 消息不是全量替换前面的工具集合。**

```text
system 1：添加 read、write  → read、write
system 2：添加 search       → read、write、search
system 3：移除 write        → read、search
```

`context.tools` 则包含 `execute` 等执行能力。比较前通过 [`toToolDeclaration`](../packages/ai/src/utils/transcript.ts:123) 提取模型可见的声明，并对参数 schema 做 JSON 序列化和解析。只更换执行函数、声明不变时，不需要通知模型。

#### 2.4.1.4 执行步骤：选择消息、建立基准、计算并写回差量

**第一步：选择待追加消息中的最后一条 system 消息。**

函数反向扫描 `pendingMessages`，找到后将它作为承载本次差量的位置。它不会修改历史中的 system 消息。

选择最后一条的原因是：在它之后没有其他 system 消息再改变工具状态，所以可以在这里统一补齐差异。若修改前面的消息，后续同名添加或删除可能影响最终结果。

**第二步：暂时清除选中消息的工具字段，得到 `baseline`。**

```typescript
const baseline = pending
    ? pendingMessages.map((message, index) =>
        index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
      )
    : pendingMessages;
```

这里只清除选中消息的 `toolsAdded`、`toolsRemoved`。其他字段保留；如果前面还有待追加的 system 消息，其工具声明也保留。

为什么先清除？因为该位置即将被计算结果覆盖，不能把它原来的内容也当成已生效的基准。下一小节用例子说明。

**第三步：重放基准，与可执行工具比较。**

```typescript
const changes = getToolStateChanges(
    getCurrentTools([...context.messages, ...baseline]),
    (context.tools ?? []).map(toToolDeclaration),
);
```

比较基准是“历史消息 + 清除了选中工具字段的待追加消息”，**不只是历史消息**。

[`getToolStateChanges`](../packages/ai/src/utils/transcript.ts:150) 按名称比较两组声明：

| 变化 | 计算结果 |
| --- | --- |
| 新增工具 | 放入 `toolsAdded`。 |
| 工具消失 | 名称放入 `toolsRemoved`。 |
| 同名工具的描述、参数等声明变化 | 同时移除旧声明、添加新声明。 |
| 声明相同 | 不产生差量。 |

**第四步：将差量写入输出消息。**

| 条件 | 返回结果 |
| --- | --- |
| 有选中的 system 消息，差量为空，原工具字段也不存在或为空 | 直接返回原数组。 |
| 有选中的 system 消息，其他情况 | 创建新消息，用差量替换它的工具字段，再返回新数组。 |
| 没有 system 消息，差量为空 | 直接返回原数组。 |
| 没有 system 消息，差量非空 | 在批次开头新增一条 `content: ""` 的 system 消息。 |

[`withToolChanges`](../packages/agent/src/agent-loop.ts:424) 只替换工具字段，空差量对应的字段会被省略。因此即使差量为空，也可能需要返回新数组，以清除原消息里不符合运行时状态的声明。

没有 system 消息且批次为空时，输出就是新建声明消息组成的单元素数组。源码中的 `findIndex` 此时返回 `-1`，由后面的分支选择插入位置 0。

#### 2.4.1.5 关键例子：为什么先清除，再重新计算

假设调用方已经在待追加 system 消息里写了新增工具：

```text
历史声明：read
当前可执行工具：read、search
待追加消息：
  system({ sections: { skills: "..." }, toolsAdded: [search] })
  user("查找相关文件")
```

如果不清除原字段，直接重放并计算：

```text
历史 + 待追加声明 → read、search
与可执行工具比较 → 没有差量
用空差量覆盖待追加声明 → search 声明被删掉
最终重放结果 → 只剩 read，与运行时不一致
```

实际实现则是：

```text
先清除选中消息的工具字段 → 基准只声明 read
与可执行工具比较         → 需要添加 search
写回 toolsAdded: [search] → 最终声明 read、search
```

`sections` 始终保留。因此提示词分段更新与工具更新可以共用一条 system 消息。

反过来，如果运行时只有 `read`，即使待追加消息声称添加 `search`，该声明也会被清除。**修改待追加声明本身不会注册工具；最终目标始终是当前的 `context.tools`。**

#### 2.4.1.6 设计思路与职责边界

这个设计把两件事连接起来：运行时用 `context.tools` 执行工具，消息历史用声明记录工具何时可用。调用方只需提供当前完整工具集合，函数负责计算要追加的变化。

**一、直接发送当前工具集合可行，为什么还要记录历史**

如果只要求下一次请求能调用当前工具，可以直接从 `context.tools` 提取声明，将完整集合放进 API 的顶层 `tools`。

这种实现更简单，并不需要先计算历史差量；Pi 适配不支持增量声明的协议时，最终也会生成这样的完整工具列表。

Pi 选择记录变化，是因为它还要表达“工具从对话的哪个位置起可用”，并利用支持增量声明的协议保留已有请求前缀。

例如，Agent 开始只有 `read`，中途通过工具搜索加载了 `search`：

```text
直接发送当前集合：
  顶层 tools：[read, search]
  messages：此前历史 + 工具搜索结果

记录增量声明：
  初始声明：read
  此前历史
  工具搜索结果：已加载 search
  新增声明：search
```

前一种方式足以让模型继续工作，但声明只表达本次请求的可用集合；后一种方式还保留了 `search` 加入的时间位置。

**二、记录位置，为当前会话的前缀复用保留条件**

如果工具每次都放在请求开头，新增 `search` 就需要修改开头的列表；支持在历史位置声明工具时，则可以保持旧声明和旧消息不动，只追加本次变化：

```text
之前请求：初始声明 read + 历史 H
后续请求：初始声明 read + 历史 H + 新增 search + 新消息
          └────── 已有前缀可保持一致 ──────┘
```

因此这套机制不只是为了日后恢复会话，也服务于正在进行的长会话：减少工具变化对已有输入前缀的影响。实际缓存收益仍由具体协议和服务端行为决定。

**三、历史重放恢复声明状态，执行实现仍由上层提供**

将变化保存在消息中，可以保留工具演化的时间顺序，供上层会话存储和恢复使用；`pi-agent-core` 自身并不负责落盘。例如依次重放“添加 read → 添加 search → 移除 read”，得到的当前声明集合就是 `[search]`。

重放恢复的是名称、描述、参数等工具声明，不能从序列化消息中恢复 `execute` 函数。上层仍需从工具注册表等来源获取实现。因此，历史声明与运行时工具有关联，但不是同一种数据。

**四、`declareToolChanges` 的职责是将声明对齐到当前执行集合**

既然声明记录在历史中，就可能与当前运行时工具不一致。例如历史仍声明 `[read, write]`，而当前只能执行 `[read, search]`，就需要生成移除 `write`、添加 `search` 的变化。

这里的目标由本次调用时的 `context.tools` 决定，历史只是计算差量的基准。函数不根据历史注册工具，也不改写已进入上下文的消息；有待追加 system 消息时复用该位置，没有时才新增消息。

为避免把输入与输出混淆，先定义：

```text
原始 pending 消息 = 传入的 pendingMessages
处理后的 pending 消息 = declareToolChanges(context, pendingMessages) 的返回值
```

本次调用完成后，期望满足：

```text
重放(本次调用时的 context.messages + 处理后的 pending 消息)得到的工具声明
    = 本次调用时的 context.tools 对应的工具声明
```

`+` 表示按顺序拼接消息数组。左边必须是**处理后的 pending 消息**，不能直接换成原始 `pendingMessages`，因为补充或替换工具声明正是本函数的工作。右边是**当前执行到这个调用点时**的工具声明，不是会话初始工具，也不是整次 run 永远固定的集合。

这里比较的是名称与声明内容，不包括执行函数，也不要求工具排列顺序相同。在相同历史和执行集合下，重复处理返回消息，声明结果保持一致，但不保证每次都返回同一数组对象。

**五、设计取舍与职责边界**

只需要本次工具调用时，直接提交完整集合即可；需要保留工具变化历史，并适配不同协议的增量声明和前缀复用时，才需要这套记录与对齐机制。Pi 统一保存增量历史，适配层再按协议能力选择增量表达或完整集合。

几个边界需要区分：

- **当前工具集合可以更新。** `Agent` 初始传入数组快照，但 `prepareNextTurn` / `prepareRequest` 可以替换运行上下文。不能将它理解为整次 run 永远固定的工具集；而且 `prepareRequest` 位于本函数之后，其返回上下文不会在同次请求前再次经过本函数对齐。
- **声明格式与 provider 格式分层。** `toolsAdded` / `toolsRemoved` 是 Pi 的内部结构，并非直接拼入提示词的文本。[`resolveTranscript`](../packages/ai/src/utils/transcript.ts:115) 与 [`resolveTranscriptTools`](../packages/ai/src/utils/transcript.ts:252) 等适配逻辑决定如何转换为具体 API 请求。
- **传输能力不同。** `TranscriptToolSupport` 区分仅支持全量工具、支持追加、支持就地声明变化等情况；内部移除声明不代表线上协议一定能原生删除工具。
- **增量历史给前缀复用留下空间。** 在历史末尾记录变化，可以避免主动改写旧消息；实际缓存效果仍取决于 provider 如何组织请求，不能据此推断“头部变化必定让全部缓存失效”。
- **不在这里压缩历史。** `collapseSystemMessages` 是为特定请求格式折叠消息，不会清理本地保存的会话历史。

源码测试可从 [`agent.test.ts`](../packages/agent/test/agent.test.ts:164) 的三个用例阅读：工具变更在下次请求前声明、变化合并进待追加 system 消息、原有声明被重算为与可执行工具一致。


---

### 2.4.2 双层循环中的三个轮次回调

`prepareNextTurn`、`prepareRequest`、`finishTurn` 都由调用方通过 `AgentLoopConfig` 注入。

`pi-agent-core` 定义输入、输出和调用时机，具体策略由宿主实现；不配置它们，循环仍能按默认规则工作。

这三个点不能统称为“更新上下文”：**前两个准备运行状态，`finishTurn` 决定运行是否继续。**

理解区别之前，先明确 turn 的边界。

#### 2.4.2.1 turn 的边界与回调时序

**一、一次 turn 是一次模型响应，加上该响应触发的整批工具调用及其结果。**

内层 `while` 每迭代一次，对应一个 turn：

- 模型不调用工具，也构成一个 turn；
- 同一条 assistant 消息请求多个工具，执行这一整批工具仍属于同一个 turn。

工具结果交回模型后产生的响应，属于下一个 turn。

例如，用户要求“读取文件并总结”：

```text
一次 run：
  turn 1：模型要求调用 read → 执行 read → 追加 toolResult
  turn 2：模型根据 toolResult 输出总结
```

因此，turn 不是一次单独的工具调用，也不等于从用户提问到最终回答的整个过程。后者在一次 run 中可能经历多个 turn。

**二、首次 turn 与后续 turn 的准备时序不同。**

```text
首次 turn：
  入口发出 turn_start，处理首次输入
  内层循环注入排队消息，并对齐工具声明
  prepareRequest
  请求模型，接收完整 assistant 响应
  若有工具调用：处理整批调用，追加工具结果
  finishTurn
  turn_end
  判断是否继续

后续 turn（确定需要继续之后）：
  prepareNextTurn(上一轮完成结果)
  pending 为空时补取 steering
  turn_start
  注入 preparedMessages + pendingMessages，并对齐工具声明
  prepareRequest
  请求模型，接收完整 assistant 响应
  若有工具调用：处理整批调用，追加工具结果
  finishTurn
  turn_end
  判断是否继续
```

这里的“补取 steering”发生在 `prepareNextTurn` 之后，用来接收准备期间的新输入；已有 pending 时不再取，避免同一轮多取消息。pending 也可能由外层循环交付 follow-up 消息。

从事件看，turn 由 `turn_start`、`turn_end` 标记；从代码看，后续内层迭代还包含 `turn_start` 之前的准备工作。所以“内层迭代对应一个 turn”不代表迭代的第一行就是 `turn_start`。

#### 2.4.2.2 `prepareNextTurn`：已经决定继续，准备下一轮

调用位置：[`agent-loop.ts:225`](../packages/agent/src/agent-loop.ts:225)。它只在已有 `lastCompletedTurn` 时调用，**首次 turn 不调用，也不会为了运行这个回调而主动创建下一轮。**

输入是上一轮完成结果，类型为 `PrepareNextTurnContext`：

| 字段 | 含义 |
| --- | --- |
| `message` | 上一轮完成的 assistant 消息。 |
| `toolResults` | 上一轮产生的工具结果；未调用工具时为空。 |
| `context` | 已追加该轮 assistant 和工具结果的运行上下文。 |
| `newMessages` | 本次 run 到目前为止累计新增的消息，不只是上一轮消息。 |

返回值为 `AgentLoopTurnUpdate`，可以包含：

```typescript
{
    context?,       // 整体替换运行上下文
    messages?,      // 交给循环追加的本轮新消息
    model?,         // 更新模型
    thinkingLevel?, // 更新思考等级
}
```

**典型用途是轮间整理**：上一轮读取了大量文件，下一轮前压缩历史；工具执行改变了环境，下一轮前刷新工具集合或补充系统说明。

`context` 和 `messages` 的含义不同。返回 `context` 时，循环直接替换引用，不做字段级合并；返回 `messages` 时，循环将它与 pending 合并，经过 `declareToolChanges` 后发送消息事件，并追加到上下文和 `newMessages`。

```text
context：下一轮已有的上下文是什么
messages：还需要通过正常消息流程追加什么
```

这里的更新会成为后续运行的起点，而不是只在下一次调用模型时临时使用。

#### 2.4.2.3 `prepareRequest`：本轮消息已齐，确定实际请求状态

调用位置：[`agent-loop.ts:262`](../packages/agent/src/agent-loop.ts:262)。它在每次模型请求前执行，**包括首次请求**；此时本轮消息已经追加，相关消息事件也已发送。

它接收 `{ context, model, thinkingLevel }` 和 `signal`，可以返回替换后的 `context`、`model`、`thinkingLevel`。返回类型 `AgentRequestUpdate` 特意排除了 `messages` 字段，见 [`types.ts:185`](../packages/agent/src/types.ts:185)。

**一、为什么消息准备完成后，还允许更换上下文。**

对于固定模型、直接维护消息列表的简单 Agent，“历史 + 本轮新增消息”就可以作为最终请求上下文，这个回调可以不配置。

但循环完成消息追加，只说明它完成了自己的准备工作，不代表宿主已经确定最终请求。宿主可能需要根据外部会话状态重新生成消息，或者先选择实际模型，再根据该模型的上下文容量压缩历史。

**二、`coding-agent` 的实际用途：重新生成上下文、路由模型、按实际模型压缩。**

[`_installAgentRequestProjection`](../packages/coding-agent/src/core/agent-session.ts:848) 在这个回调中调用 `sessionManager.buildSessionProjection()`。这里的 projection（会话投影）指从已保存的会话及当前分支、压缩记录等生成本次应提交的消息列表。

```text
本轮消息经事件进入上层会话管理流程
  → 从会话生成当前请求上下文
  → 若选择的是虚拟模型，根据本轮完整输入选择实际模型
  → 检查实际模型的上下文压缩阈值
  → 若超限，压缩并重新生成上下文
  → 返回实际上下文、模型和思考等级
```

因此，“只剩模型能改，上下文已经固定”这个前提在这里不成立：模型选择本身可能使上下文需要重新准备。

**三、为什么不全部放进 `prepareNextTurn`。**

`prepareNextTurn` 不覆盖首次请求，执行时本轮 pending 也尚未追加。例如用户的新 steering 消息可能影响模型选择；请求准备需要在它进入上下文之后进行。

两者可以这样区分：

```text
prepareNextTurn：在轮间整理状态，产生本轮待追加消息
prepareRequest：本轮输入已齐，确定实际使用的上下文与模型
```

请求状态确定后，仍会经过 `streamAssistantResponse` 中的 `transformContext`、`convertToLlm`、`normalizeContext` 等转换，并非已经得到最终网络请求体。

**四、它不是任意请求参数的修改入口。**

循环只读取返回值中的 `context`、`model`、`thinkingLevel`，不能通过返回 `topK`、`temperature` 等字段任意更新配置。返回上下文也不会自动产生新增消息事件，更新会保留在运行变量中，供本次和后续请求使用。

**五、适用场景较专门，不等于执行次数少。**

简单 Agent 通常无需配置它；会话投影、动态模型路由、模型相关压缩等宿主集成场景更需要它。但三个回调在实际项目中的采用率没有统计依据，不能确定谁用得最多。

一旦配置，`prepareRequest` 每次请求都执行，包括首次；`prepareNextTurn` 只在后续轮次执行。因此应区分“多少应用需要这个扩展点”与“配置后执行多少次”。

#### 2.4.2.4 `finishTurn`：评估本轮结果，决定结束或继续

调用位置：[`agent-loop.ts:337`](../packages/agent/src/agent-loop.ts:337)。它在 assistant 消息和工具结果已经追加并发送消息事件之后、`turn_end` 之前执行。

输入为 `AgentTurnContext` 和 `signal`；完成轮次的四个字段与 `prepareNextTurn` 接收的相同。

它的返回值是调度决定，而不是上下文更新：

| 返回值 | 循环行为 |
| --- | --- |
| `{ action: "end" }` | 发出 `turn_end`，随后结束 run；不再读取队列，也不准备下一轮。 |
| `{ action: "continue" }` | 正常响应下确保下一次模型请求。已有工具结果或排队消息触发的请求可以满足这个决定，不额外叠加一次。 |
| `undefined` / 不返回值 | 使用默认调度：根据工具批次、steering、follow-up 判断是否继续。 |

例如模型已输出答案、没有工具调用，宿主检查后仍要求再校验一次，可以返回 `continue`。如果没有其他继续来源，外层循环重新进入内层，使用当前上下文再请求一次。

但 **`continue` 本身不添加“请校验”的指令**。需要补充新消息时，可以在接下来的 `prepareNextTurn` 中返回 `messages`。如果每轮都无条件返回 `continue`，循环也会持续请求，因此结束条件由宿主策略负责。

assistant 的 `stopReason` 为 `error` 或 `aborted` 时走特殊分支：仍调用 `finishTurn`，但忽略它返回的决定，随后发出 `turn_end`、`agent_end` 并结束。它不能通过返回 `continue` 将这类失败响应改成正常续跑。

#### 2.4.2.5 三者的分工、组合与使用边界

**一、三个回调分属不同决策阶段。**

| 回调 | 要回答的问题 | 可以通过返回值改变什么 |
| --- | --- | --- |
| `finishTurn` | 看过本轮结果后，还要继续吗？ | 本次 run 的结束或继续决定。 |
| `prepareNextTurn` | 已确定继续，下一轮需要准备什么？ | 上下文、模型、思考等级，以及待追加消息。 |
| `prepareRequest` | 本轮输入已齐，实际请求使用什么？ | 上下文、模型、思考等级。 |

拆分的收益是把“结果评估”“轮间整理”“请求选择”放在各自需要的数据已经具备的位置。

结束时不必执行下一轮准备，首次请求也有统一的请求准备入口。

例如一次“回答后再校验”的流程可以组合为：

```text
turn 1：模型给出初稿
  finishTurn：决定再校验，返回 continue
  turn_end

准备 turn 2：
  prepareNextTurn：返回 messages，要求校验初稿
  turn_start → 追加校验消息
  prepareRequest：根据完整输入选择实际模型与上下文
  模型给出校验结果
  finishTurn：不再要求继续，交回默认调度
  turn_end → 队列为空时结束 run
```

**二、更新有优先顺序，也有一致性责任。**

- 两个准备回调返回的更新会保存到循环局部变量，后续轮次继续使用；不是执行后自动恢复的临时覆盖。
- 同一轮中，`prepareRequest` 在后，它显式返回的字段可以覆盖 `prepareNextTurn` 的结果；省略字段则保留当前值。`thinkingLevel: "off"` 会关闭思考，`undefined` 则保持原配置。
- `declareToolChanges` 位于 `prepareRequest` 之前。如果后者替换了上下文或工具集合，本次请求前不会再次自动对齐；宿主应确保返回上下文中的声明与执行工具对应。它不是对任意上下文替换都自动成立的保证。
- `lastCompletedTurn` 虽被称为快照，其中的 `context`、`newMessages` 实际是引用，没有深拷贝或冻结。上述分工说明的是返回值契约，并不是回调参数被强制限制为不可变数据。
- 所有回调都被 `await`，耗时会阻塞后续步骤。低层循环没有统一捕获回调异常；若回调抛错，正常事件链可能中断。`Agent` 类另有外层失败处理。

**三、`Agent` 类负责把宿主回调接入低层配置。**

[`createLoopConfig`](../packages/agent/src/agent.ts:497) 直接转交 `finishTurn`、`prepareRequest`。对于 `prepareNextTurn`，优先包装带完成轮次上下文的 `prepareNextTurnWithContext`，否则调用 `Agent` 上只接收 signal 的 `prepareNextTurn`。

因此阅读代码时，要区分低层 `config.prepareNextTurn(lastCompletedTurn)` 与 `Agent` 类上同名属性的签名。

---

### 2.4.3 `runAgentLoop` 与 `runAgentLoopContinue`：新增输入与接续现有上下文

两个入口最终调用同一个 `runLoop`，区别在于启动状态：`runAgentLoop` 接收并追加新输入，`runAgentLoopContinue` 直接处理已准备好的上下文。

**Continue 表示接续对话，不是恢复上一次循环的局部变量或执行位置。** 两者每次调用都会开启新的 run。

#### 2.4.3.1 初始化、事件与返回值对照

源码：[`runAgentLoop`](../packages/agent/src/agent-loop.ts:123)、[`runAgentLoopContinue`](../packages/agent/src/agent-loop.ts:156)。

| 项目 | `runAgentLoop` | `runAgentLoopContinue` |
| --- | --- | --- |
| 新输入参数 | 有 `prompts`。 | 没有；待处理输入已在上下文中。 |
| 入口校验 | 不检查历史末尾角色。 | 拒绝空历史、末尾为 assistant 的历史。 |
| 初始消息 | `declareToolChanges(context, prompts)`。 | 无。 |
| `newMessages` 初值 | 初始消息，包含 prompts 和可能补充的工具声明。 | 空数组。 |
| 初始上下文 | 历史消息 + 初始消息。 | 原有上下文。 |
| 入口事件 | `agent_start`、`turn_start`，然后逐条发送初始消息的 `message_start` / `message_end`。 | `agent_start`、`turn_start`，不重发既有历史消息事件。 |
| 后续执行 | 交给 `runLoop`。 | 交给同一个 `runLoop`。 |
| 返回值 | 本次 run 新增消息，包含本次 prompts。 | 本次 run 新增消息，不包含调用前已有的输入或工具结果。 |

两者的返回值都不是完整历史。返回值中的新增消息还可能包括工具声明、排队消息、assistant 响应和工具结果。

#### 2.4.3.2 选择依据：本次输入是否已经进入上下文

已有历史为 `[U1, A1]`，用户又提交 U2。若 U2 尚未加入上下文，使用普通入口：

```text
context.messages = [U1, A1]
prompts = [U2]
    ↓ runAgentLoop
请求前上下文 = [U1, A1, U2]
```

如果调用方已经保存 U2，则使用 Continue：

```text
context.messages = [U1, A1, U2]
    ↓ runAgentLoopContinue
直接请求模型响应现有 U2
```

这时再把 U2 作为 prompts 交给普通入口，会重复追加成 `[U1, A1, U2, U2]`。因此，两者不是“第一次对话”和“后续对话”的区别：普通入口同样可以携带很长的历史，只要本次还要追加新输入。

Continue 常用于重试或从待响应的上下文继续，但它自身不实现错误重试、历史清理或恢复策略。调用方需要先准备好合法上下文；如果历史末尾仍是失败的 assistant 消息，不能直接传给这个低层入口。

#### 2.4.3.3 Continue 的前置校验与执行起点

Continue 在发出生命周期事件前检查两件事：历史不能为空，最后一条消息不能是 assistant。预期的接续状态通常有两种：

| 历史末尾 | 含义 |
| --- | --- |
| user | 用户输入已经存在，等待模型回答。 |
| toolResult | 工具结果已经存在，等待模型根据结果继续。 |

例如：

```text
U1：读取文件并总结
A1：请求调用 read
T1：文件内容
    ↓ runAgentLoopContinue
A2：根据文件内容总结
```

它不会扫描历史并重新执行 A1 中的工具调用；进入 `runLoop` 后首先发起新的模型请求，历史中的 T1 已作为上下文供模型使用。

入口校验不是完整的协议验证：它没有严格限定末尾只能为 user 或 toolResult，自定义消息如何转换仍由 `convertToLlm` 决定。调用方应保证转换后的消息适合目标模型接口。普通入口虽然没有同样的末尾检查，也需要保证追加 prompts 后的上下文适合请求。

还要区分低层函数与 [`Agent.continue()`](../packages/agent/src/agent.ts:408)：后者在尾部为 assistant 时，会尝试取出 steering 或 follow-up 并改走普通 prompt 路径；`runAgentLoopContinue` 自身没有这种处理。

#### 2.4.3.4 Continue 是新的 run，共享后续调度规则

两个入口都会重新发出 `agent_start`、`turn_start`，并在新的 `runLoop` 中初始化 `lastCompletedTurn = undefined`、`explicitContinuation = false` 等局部状态。

因此，Continue 的第一次请求与普通入口一样：不调用 `prepareNextTurn`，会调用 `prepareRequest`；之后正常处理工具、`finishTurn`、steering 和 follow-up。

上一轮 run 内通过回调产生的局部模型或上下文更新，不会自动成为这次运行的起点；需要调用方通过传入的 `context`、`config` 提供。底层也不保存可供恢复的循环栈或执行游标。

虽然 Continue 入口不生成初始输入消息，但进入 `runLoop` 后，第一次请求前仍会调用 `declareToolChanges`。即使没有新用户消息，只要工具集合变化，也可能追加 system 声明；队列消息也照常注入。因此准确说法是：**Continue 不重复追加既有输入，而不是整个 run 不新增消息。**

#### 2.4.3.5 消息数组的复制边界不同

普通入口创建新的消息数组：

```typescript
const currentContext: AgentContext = {
    ...context,
    messages: [...context.messages, ...initialMessages],
};
```

Continue 只浅拷贝上下文对象：

```typescript
const currentContext: AgentContext = { ...context };
```

因此 Continue 初始共享传入的 `context.messages` 数组。如果后续没有替换运行上下文或其消息数组，流式 assistant 更新和追加工具结果会修改这个数组；普通入口的正常追加则发生在新数组上。两者都没有深拷贝其中的消息对象。

通过 `Agent` 类调用时，[`createContextSnapshot`](../packages/agent/src/agent.ts:487) 已提前复制 messages 和 tools 数组，因此上述 Continue 的数组共享发生在传入的快照上，不是直接共享 `Agent.state.messages`。直接使用低层 API 时，需要自行理解并处理这个所有权差异。

---

### 2.4.4 `AbortController` 与 `signal`：协作式取消及运行收尾

`runLoop` 的 `signal: AbortSignal | undefined` 用来传递本次 run 的取消意图。

它采用**通知与协作式取消**：调用方发出通知，模型、工具和回调各自响应；不是强制中断任意异步任务。

#### 2.4.4.1 基础机制：控制器发出通知，执行方接收信号

**一、这是运行环境提供的 API，不是 JavaScript 语法。**

`AbortController` 源自 Web 标准，浏览器与 Node.js 都提供，并非 Node.js 独有。

它为支持取消的操作提供统一通知方式；普通 Promise 本身没有通用的 `cancel()` 方法。接口说明见 [Node.js 文档](https://nodejs.org/api/globals.html#class-abortcontroller)。

```typescript
const controller = new AbortController();
const signal = controller.signal;

console.log(signal.aborted); // false
controller.abort();
console.log(signal.aborted); // true
```

| 对象 | 通常由谁持有 | 职责 |
| --- | --- | --- |
| `AbortController` | 决定何时停止的调用方。 | 调用 `abort()` 发起取消。 |
| `AbortSignal` | 执行具体操作的接收方。 | 检查取消状态、监听通知，或继续向下传递。 |

`abort(reason)` 将 signal 标记为已取消，记录原因并触发 `abort` 事件；原因可通过 `signal.reason` 读取。不传 reason 时使用默认取消原因。

通常只向执行方传 signal，不必将控制器一起交出去。

**二、取消是否生效，取决于接收方的行为。**

```text
controller.abort()
  → signal.aborted 变为 true，发出 abort 事件
  → 接收方检查状态或收到通知
  → 接收方停止操作、清理资源、返回或抛错
```

若接收方忽略 signal，任务就可能继续执行。`abort()` 不会自动结束 Promise、杀死子进程、回滚文件写入，也不能抢占正在执行的同步代码。

同一个 signal 可以交给多个操作，使一次取消通知覆盖整个任务；一旦取消就不能重置，新任务通常创建新的 controller。重复调用 `abort()` 不会产生新的取消事件或替换首次取消原因。

#### 2.4.4.2 执行方怎样响应取消

**一、交给支持取消的底层 API。**

例如网络请求支持 signal，调用方先启动请求，再在用户要求停止时取消：

```typescript
const controller = new AbortController();
const task = fetch("https://example.com/data", {
    signal: controller.signal,
});

// 实际应用中，这一行可由“停止”按钮或其他外部事件触发。
controller.abort();

try {
    const response = await task;
    const text = await response.text();
    console.log(text);
} catch (error) {
    if (controller.signal.aborted) {
        console.log("已请求取消");
    } else {
        throw error;
    }
}
```

这里是 fetch 自身支持取消，不是 controller 直接销毁了 Promise。示例中的状态判断只说明取消已发生，不能单凭它证明捕获的任意错误都由取消引起。

**二、自定义操作主动检查或监听。**

执行方可以在各个工作节点调用 `signal.throwIfAborted()`：已取消则抛出取消原因，未取消则继续。也可以监听事件以停止正在等待的底层工作：

```typescript
signal.throwIfAborted();
signal.addEventListener("abort", () => {
    // 在这里执行具体的停止与资源清理，例如通知子进程退出。
}, { once: true });
```

先检查是为了处理“注册之前就已取消”的情况，监听器不会补发过去的事件。`once: true` 让监听器在通知后自动移除；如果操作先正常结束，仍应移除不再使用的监听器。示例只展示通知入口，真正的资源清理与任务完成逻辑由操作实现提供。

按节点检查也有边界：如果一个耗时子操作不接收 signal，外层通常只能等它返回后再检查；单纯在同步死循环里检查，也无法让同一线程尚未执行的取消回调获得运行机会。

#### 2.4.4.3 Pi 中的信号所有权与传递路径

[`Agent.runWithLifecycle`](../packages/agent/src/agent.ts:538) 为每次 run 创建新的 `AbortController`，保存在 `activeRun` 中。

模型与工具只接收它的 signal：

```text
Agent.runWithLifecycle：创建 controller
  → runAgentLoop / runAgentLoopContinue：接收 controller.signal
  → runLoop：接收同一个 signal
  → 模型请求、工具执行、部分回调：协作响应

外部调用 agent.abort()
  → activeRun.abortController.abort()
  → 通知本次 run 的所有信号接收方
```

[`Agent.abort`](../packages/agent/src/agent.ts:365) 只是发出通知，`Agent.signal` 则暴露当前 run 的 signal；没有活动 run 时两者分别不执行取消、返回 undefined。

直接使用低层入口时，控制器由调用方创建和管理。低层也允许传入 undefined，此时没有通过这个参数提供的取消通知。

#### 2.4.4.4 哪些操作接收信号，哪些不会自动停止

| 接收点 | 使用方式 |
| --- | --- |
| `prepareRequest`、`finishTurn` | 直接接收 signal，由回调实现响应；取消后仍可能需要收尾。 |
| `transformContext` | 接收 signal，供耗时上下文处理使用。 |
| `streamFunction` | 从请求 options 接收 signal，继续交给网络请求或 SDK。 |
| `beforeToolCall`、`afterToolCall` | 接收 signal，权限询问等耗时操作需要自行响应。 |
| `tool.execute` | 接收 signal，由工具停止实际工作并清理资源。 |

`convertToLlm`、`getApiKey`、`getSteeringMessages`、`getFollowUpMessages` 的调用不直接传 signal，不能认为这些等待都自动可取消。

低层 `config.prepareNextTurn` 也只接收上一轮结果。

不过 [`Agent.createLoopConfig`](../packages/agent/src/agent.ts:497) 的包装会将当前 signal 传给宿主的 `prepareNextTurnWithContext` 或 `prepareNextTurn`。`Agent.processEvents` 同样把 signal 传给事件订阅者，但仍会等待监听器返回。

因此，runLoop 传递同一个 signal，不代表链条上的每一步都已经实现取消。

#### 2.4.4.5 模型请求与工具批次怎样处理取消

**一、模型请求：由流函数响应，再通过 assistant 消息表达取消。**

[`streamAssistantResponse`](../packages/agent/src/agent-loop.ts:439) 将 signal 放入 `streamFunction` 的请求选项。

按 `StreamFn` 契约，流函数应将请求取消编码为流事件和最终 `stopReason: "aborted"` 的 assistant 消息，而不是因为请求取消直接 reject。

```text
模型生成期间取消
  → 流函数响应 signal，结束生成
  → 返回 aborted assistant，发送 message_end
  → runLoop 调用 finishTurn，忽略其返回决定
  → turn_end → agent_end
```

这里的硬退出依据是 assistant 的 `stopReason`，不是仅凭 signal.aborted。如果自定义流函数不响应 signal，模型请求不会因此自动停止。

**二、工具准备：在进入实际执行前检查。**

[`prepareToolCall`](../packages/agent/src/agent-loop.ts:767) 在 `beforeToolCall` 返回后，以及进入执行前检查 `signal?.aborted`。发现取消时生成 `isError: true`、内容为 `Operation aborted` 的工具结果，不进入实际 `execute`。

检查不是准备函数的第一行：工具查找、参数处理、甚至 `beforeToolCall` 都可能先发生。所以不能用这个检查替代回调自身的取消处理。

**三、串行批次：完成当前调用的收尾后，停止安排后续调用。**

[`executeToolCallsSequential`](../packages/agent/src/agent-loop.ts:589) 向工具传 signal，并在每个调用完成结果与消息收尾后检查取消：

```text
模型请求工具 A、B、C
  → 开始 A
  → 用户取消
  → A 响应取消并完成收尾
  → 批次检查 aborted，跳出，不再安排 B、C
```

如果 A 忽略取消且一直不返回，循环也会一直等待 A。工具执行抛出的异常通常被转换为错误工具结果，`afterToolCall` 仍可能执行；取消不会自动跳过全部收尾回调。

**四、并行批次：停止继续准备，并在任务启动前再次检查。**

[`executeToolCallsParallel`](../packages/agent/src/agent-loop.ts:645) 依次准备工具，准备期间检查取消；获准的调用先保存为执行函数，准备结束后才并发启动。各执行函数启动前再次检查 signal，已取消则生成错误结果，不调用实际工具。

已经启动的工具共享同一个 signal，各自响应。批次仍通过 `Promise.all` 等待已安排任务完成，不能因为发出通知就提前返回；一个不配合取消的工具仍可能拖延整批收尾。

#### 2.4.4.6 发出取消、退出循环与完成收尾不是同一时刻

**一、双层 while 没有把 `!signal.aborted` 作为循环条件。**

工具取消错误不等于 assistant 的 `stopReason: "aborted"`。工具批次检查到取消也只是停止该批次后续安排，并非直接 return 整个 runLoop。

因此代码允许出现这样的路径：

```text
工具执行期间取消
  → 工具生成取消错误，批次收尾
  → 追加已有工具结果
  → finishTurn → turn_end
  → 如果默认调度仍要求继续，准备下一次请求
  → 流函数收到已经 aborted 的 signal，返回 aborted assistant
  → finishTurn → turn_end → agent_end
```

这不是每次取消必经的流程：`finishTurn` 可以直接返回 end，工具批次的终止规则也可能使默认调度停止。但不能假设取消发生后低层就不会再进入任何回调或请求准备。

因输出截断而走 `failToolCallsFromTruncatedMessage` 时，该辅助函数也不接收 signal，而是逐条生成失败工具结果。

**二、`abort()` 发出请求，`waitForIdle()` 等待真正结束。**

```typescript
agent.abort();
await agent.waitForIdle();
```

第一行不等待工具停止或事件处理完毕。第二行等待当前 run 完成，包括被等待的 `agent_end` 监听器。正常情况下，外层最终进入 [`finishRun`](../packages/agent/src/agent.ts:584)，清除 activeRun、重置 isStreaming 和 pendingToolCalls，然后解除等待。

若回调等操作抛错，低层循环可能中断正常事件链；`Agent.runWithLifecycle` 的 catch 会调用 `handleRunFailure`，根据 signal 是否已取消生成 aborted 或 error assistant，并尝试补发消息与结束事件，finally 再完成运行状态清理。直接调用低层入口时，没有这层 Agent 封装替调用方处理异常。

**三、取消完成不代表副作用已撤销。**

已写入的文件、已发送的请求、远端已经完成的操作不会因 signal 变为 aborted 自动回滚。

实际停止、释放资源和必要的补偿行为，都属于执行方定义的取消语义。

理解这条路径时，应始终区分：**哪里发出通知、哪里响应通知、哪里等待运行完成。** 

Pi 的 controller 负责第一件事，模型与工具等接收方负责第二件事，运行生命周期负责第三件事。



---

### 2.4.5 `runWithLifecycle` 与 `ActiveRun`：一次运行的控制与收尾

`Agent` 是底层循环的有状态封装；[`runWithLifecycle`](../packages/agent/src/agent.ts:538) 则以 `ActiveRun` 为中心，统一管理一次运行的互斥、协作取消、完成等待、失败处理和状态收尾。

理解它需要分清两类工作：底层循环负责执行 Agent，生命周期封装负责管理“这次执行何时开始、如何控制、何时真正结束”。

#### 2.4.5.1 整体定位：为底层循环管理运行生命周期

调用关系如下：

```text
Agent.prompt()
  → runPromptMessages()
    → runWithLifecycle(executor)
      → executor(signal)
        → runAgentLoop(...)

Agent.continue()
  → runContinuation()，或在有排队输入时改走 runPromptMessages()
    → runWithLifecycle(executor)
      → 对应的底层入口
```

`runWithLifecycle` 不判断本次应走普通入口还是 Continue，不处理模型流、工具调度或消息队列；它接收一个执行函数，将具体工作交给该函数完成。

其自身管理的流程是：

```text
拒绝重复启动
  → 建立取消与完成通知机制
  → 标记运行开始
  → 等待具体执行完成
  → 处理意外异常
  → 清理状态，通知等待者
```

这里的并发控制准确说是**同一个 Agent 的运行互斥与完成同步**：同时只允许一个活动 run，而不是调度多个并发 run。一个 run 内部的工具并行执行仍由底层循环负责。

#### 2.4.5.2 `ActiveRun`：三个字段连接三项运行能力

源码中的结构为：

```typescript
type ActiveRun = {
    promise: Promise<void>;
    resolve: () => void;
    abortController: AbortController;
};
```

| 字段 | 含义 | 使用位置 |
| --- | --- | --- |
| `abortController` | 本次 run 的取消控制器。 | `abort()` 发出取消，`signal` 向执行方传递通知；详见 2.4.4。 |
| `promise` | 本次 run 的完成通知，收尾前保持 pending。 | `waitForIdle()` 将它返回给外部等待者。 |
| `resolve` | 完成上述 Promise 的函数。 | `finishRun()` 调用它，解除等待。 |

`activeRun` 存在，表示这次运行仍占用 Agent；不存在，表示当前没有活动 run。它不只表示模型正在生成 token：工具执行、准备回调和被等待的事件监听器也属于这个运行期间。

`promise` 不执行 Agent，也不保存模型回答；`resolve` 不负责取消。这三个字段分别解决控制、等待和完成通知的问题。

#### 2.4.5.3 前置基础：手动创建 Promise 的执行机制

**一、Promise 表达未来结果，不自动把代码变成异步。**

Promise 可以是 pending（尚未完成）、fulfilled（成功完成）、rejected（失败完成）。

外部通过 `await` 等待结果：成功时取得值，失败时在等待处抛出失败原因。

但用 Promise 包住一段同步计算，并不会让它到后台线程执行。耗时同步代码仍会阻塞当前 JavaScript 执行；异步能力来自内部使用的异步操作或外部事件。

**二、构造器接收一个 executor，立即同步执行。**

```typescript
const promise = new Promise<string>((resolve, reject) => {
    // 用户实现初始化逻辑，在适当时机交付结果。
});
```

`new Promise` 只有一个函数参数，即用户编写的 executor。`resolve`、`reject` 是该函数的两个形参；对应的实参是 Promise 内部创建并传入的函数，用户不需要自己实现它们，形参名也可以更换。

创建 Promise 时 executor 立即执行，不是到 await 时才执行。如果 executor 内有耗时同步逻辑，构造过程和后面的代码就会等待它完成。

**三、同步启动操作，不等于同步等待操作结束。**

executor 可以启动异步操作、登记完成回调，然后立即返回。

以文件读取为例：

```typescript
import { readFile } from "node:fs";

function readText(path: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        readFile(path, "utf8", (error, text) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(text);
        });
    });
}
```

```text
调用 readText
  → executor 同步执行，调用 readFile 并登记回调
  → readFile 返回，executor 返回
  → readText 返回尚未完成的 Promise，调用方可以继续
  → 文件读取完成，运行环境调用已登记的回调
  → 回调调用 resolve(text) 或 reject(error)
  → Promise 完成，等待者随后继续
```

文件读取回调通过闭包保留了 `resolve/reject`，因此 executor 返回后仍能调用它们。

网络请求、子进程退出、数据库回调和用户事件也可以采用这种衔接方式，不局限于定时器。

实际开发中 Node.js 已有 `node:fs/promises`，这里手动封装只为说明机制。

**四、executor 的返回与 Promise 的完成不是同一件事。**

| 操作 | 含义 |
| --- | --- |
| `new Promise(...)` 的返回值 | 一个 Promise 对象。 |
| `executor` 执行 `return value` | 返回值被构造器忽略，不会成为 Promise 结果。 |
| `resolve(value)`，value 为普通值 | 使 Promise 成功完成，await 得到 value。 |
| `resolve()` | 成功结果为 undefined，适合只表示完成通知。 |
| `reject(error)` | 使 Promise 失败，await 抛出 error。 |
| `executor` 同步抛出异常 | 构造器将该异常转换为 Promise 的失败结果。 |

如果既不调用完成函数，也不抛出异常，Promise 可以一直 pending，即使 executor 早已返回。`reject` 本身不是 throw，也不自动终止回调里的后续代码，因此文件读取示例中明确写了 return。

`resolve` 还可以接收另一个 Promise，此时接续其最终结果，可能成功也可能失败，而非立即成功。

一旦通过首次 resolve/reject 确定处理路径，后续重复调用不能覆盖它。

**五、await 暂停当前异步函数，不阻塞主线程。**

`await promise` 会暂停当前函数的后续步骤，让出执行机会；结果准备好后，再通过微任务恢复执行。

resolve/reject 可以在未来的回调中被调用，但不是它们自身自动在后台异步执行。

因此，即使不 await，executor 的同步耗时工作仍会阻塞；即使 await，等待异步 I/O 也不会因此阻塞整个线程。

**六、通常不使用 async executor 等待已有 Promise。**

语法上可以写 `new Promise(async (resolve, reject) => { ... })`，但 async executor 自己返回的 Promise 会被构造器忽略。如果其中等待的操作失败，内部 Promise 可能失败，外层却一直 pending。这比单纯“理解起来复杂”更值得注意。

如果业务操作已经返回 Promise，通常直接 await、return 或使用 `.then()` 即可，不必再手动包装一层。手动创建 Promise 更适合衔接回调接口，或像 ActiveRun 一样保存完成函数，等待将来的显式通知。

#### 2.4.5.4 源码追踪：`promise` 与 `resolve` 如何建立联系

[`runWithLifecycle`](../packages/agent/src/agent.ts:538) 的初始化代码很短：

```typescript
const abortController = new AbortController();
let resolvePromise = () => {};
const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
});
this.activeRun = { promise, resolve: resolvePromise, abortController };
```

**一、空函数只是占位值，不是最后保存的完成逻辑。**

`resolvePromise` 是一个可重新赋值的变量，起初指向什么都不做的函数。创建 Promise 时 executor 同步执行，将它替换成 Promise 内部提供的真正 resolve。

随后写入 `activeRun.resolve` 的，已经是替换后的函数引用：

```text
resolvePromise → 占位空函数
  → new Promise 立即调用 executor(resolve, reject)
  → resolvePromise = resolve，只保存，不调用
  → activeRun 保存 promise 和对应的 resolve
  → promise 仍为 pending
```

这里只接收第一个形参 resolve，没有使用 reject，因为这个 Promise 只通知“运行已经收尾”，并不交付业务成功或失败结果。

**二、闭包保存函数，Promise 内部建立关联。**

executor 通过闭包访问外层变量 resolvePromise，将内部提供的完成函数保存出来。resolve 与 promise 的联系由 Promise 机制建立；赋值语句只是将这条完成通道暴露到外部。

文件读取示例将 resolve 保留在完成回调的闭包里；这里则先保存到局部变量，再保存到 Agent 的 activeRun 对象里，供另一个方法 `finishRun` 调用。两者都允许在 executor 返回后完成 Promise。

**三、两个 executor 只是同名，不是同一函数。**

| executor | 执行内容 |
| --- | --- |
| `new Promise((resolve) => { ... })` 的回调 | 取得并保存完成函数，没有启动 Agent，也没有等待 Agent。 |
| `runWithLifecycle(executor)` 的参数 | 调用 `runAgentLoop` 或 `runAgentLoopContinue`，执行真正的运行。 |

完成通知的 Promise 与底层执行函数返回的 Promise 是两个不同对象：前者在 finishRun 中手动完成，后者由 await executor(signal) 等待。它们通过生命周期代码衔接，不是自动关联。

#### 2.4.5.5 `runWithLifecycle` 的执行路径

**一、先拒绝并发启动，再登记本次运行。**

```typescript
if (this.activeRun) {
    throw new Error("Agent is already processing.");
}
```

例如第一次 prompt 正在等待网络，第二次 prompt 被调用，会发现 activeRun 已存在而拒绝启动，防止两个 run 同时更新同一 Agent 的状态。运行期间的新输入应使用 steering 或 follow-up 队列。

检查和登记之间没有 await，执行器启动前 activeRun 就已保存；这保证回调和外部控制方法能看到当前运行。检查位于 try 外部，第二次调用被拒绝时不会进入 finally，误清理第一次运行的状态。prompt、continue 等公共入口也有各自的提前检查。

**二、初始化运行状态，不清空会话。**

```typescript
this._state.isStreaming = true;
this._state.streamingMessage = undefined;
this._state.errorMessage = undefined;
```

isStreaming 覆盖整个 run，包括工具执行和监听器等待，不只是模型输出 token 的阶段。这里清除旧流式显示和错误状态，但不清空消息历史和两个队列，所以新 run 不等于空白新会话。

**三、具体执行、失败处理和收尾共享一个框架。**

```typescript
try {
    await executor(abortController.signal);
} catch (error) {
    await this.handleRunFailure(error, abortController.signal.aborted);
} finally {
    this.finishRun();
}
```

executor 决定执行什么；生命周期框架负责传入信号、等待执行，并统一处理意外异常和释放运行占用。具体的请求、工具以及消息事件仍在底层循环中处理。

#### 2.4.5.6 完成边界：`finishRun` 与 `waitForIdle`

**一、`waitForIdle` 返回可等待对象，不直接读取 Promise 状态。**

```typescript
waitForIdle(): Promise<void> {
    return this.activeRun?.promise ?? Promise.resolve();
}
```

有活动 run 时返回它的完成通知；没有时返回已完成的 Promise。外部通过 await 等待即可，不需要轮询状态。

启动方可以直接 await agent.prompt(...)，但其他代码未必持有那次调用的 Promise。例如单独处理停止操作的代码，只持有 agent，也可以调用 abort() 后 waitForIdle()。

多个调用方可以同时等待同一个 activeRun.promise。finishRun 调用一次 resolve，就能让这些等待者随后继续。该 Promise 没有业务失败的 reject 路径，因此完成只表示运行已结束，不表示任务成功；结果应从消息、事件和错误状态中判断。

**二、`finishRun` 完成状态清理与通知。**

源码：[`finishRun`](../packages/agent/src/agent.ts:584)。

```typescript
this._state.isStreaming = false;
this._state.streamingMessage = undefined;
this._state.pendingToolCalls = new Set<string>();
this.activeRun?.resolve();
this.activeRun = undefined;
```

代码先 resolve，再清除 activeRun，但等待者不会在两行之间插入执行：Promise 后续处理通过微任务运行，届时这段同步清理已经完成。

它保留历史消息与本次错误状态，也没有自动清空消息队列；主要释放本次运行的临时状态和占用。

**三、`agent_end` 监听器仍属于运行期间。**

[`processEvents`](../packages/agent/src/agent.ts:599) 按注册顺序 await 每个 listener，因此正常完成路径是：

```text
底层发出 agent_end
  → 更新事件对应状态
  → 等待 agent_end 的全部监听器
  → 底层调用及 executor 完成
  → finally / finishRun
  → Agent 空闲，完成通知解除等待
```

这避免上一轮的异步监听器还在保存数据，下一轮就已经开始。因而不能在当前 run 的监听器中 await agent.waitForIdle()：运行等待监听器返回，监听器又等待运行结束，会形成相互等待。

waitForIdle 等待的是调用时取得的那次运行，不负责持续监控未来是否又启动了新的 run。

#### 2.4.5.7 失败、取消与设计边界

**一、协议内失败与直接抛出的异常走不同路径。**

| 失败方式 | 处理路径 |
| --- | --- |
| 模型流返回 stopReason 为 error 或 aborted 的 assistant | 底层循环正常发出结束事件并返回，通常不进入外层 catch。 |
| 配置回调、事件监听器等直接抛错，导致 executor reject | 进入 runWithLifecycle 的 catch，由 handleRunFailure 尝试补发失败事件。 |

[`handleRunFailure`](../packages/agent/src/agent.ts:566) **合成失败 assistant message**，按 signal 是否已取消选择 aborted 或 error，然后依次通过 processEvents 发送 message_start、message_end、turn_end、agent_end。

**这使状态更新和外部订阅者尽量通过原有事件通道观察失败**。

失败处理不是对任意异常都能补齐事件的保证：若监听器在这条路径中再次抛错，异常仍可向外传播；finally 仍会清理运行状态。

正常完成失败处理时，原始异常不会再次抛出，所以 prompt 正常返回也不能单独证明业务成功。

**二、取消通知与完成通知分开。**

abortController 表达“请停止本次运行”；promise/resolve 表达“本次运行已经收尾”。abort 不等于 resolve，取消后仍可能要等待模型、工具与监听器完成。

在接收方正常响应取消且事件处理完成的情况下，一条完整轨迹是：

```text
调用 prompt，进入 runWithLifecycle
  → 创建 ActiveRun，标记正在运行
  → executor 开始执行底层循环

外部调用 abort()
  → controller 发出取消通知
外部 await waitForIdle()
  → 等待 activeRun.promise

执行方响应 signal，完成工具或模型的取消处理
  → 循环及事件监听器收尾
  → executor 返回
  → finally 调用 finishRun
  → 清理状态，调用 resolve，清除 activeRun
  → 等待者继续执行
```

**三、生命周期封装不承担业务恢复。**

它不自动重试、不回滚工具副作用，也不保存上次循环的执行位置。

如果底层操作不响应取消或永不返回，生命周期代码无法强制结束等待。其职责是在执行能够完成或失败返回时，统一控制和释放一次 run 的运行状态。

---

# Pi Coding Agent 源码分析

包名：`@earendil-works/pi-coding-agent`。

本章基于当前 v1.5.2 源码，区分会话编排、应用宿主与底层 Agent 执行。3.1 说明职责，3.2 说明入口与模式，3.3 给出全局流程；SDK 使用留待 3.4，具体实现集中在 3.5。与 v0.80.3 的对照暂保留研究主题，不据此断定各机制的引入版本。

## 3.1 整体设计思路

### 3.1.1 定位：宿主与会话编排

`pi-coding-agent` 主要依赖的 Pi 包包括 `pi-agent-core`、`pi-ai`、`pi-tui`、`pi-codemode`、`pi-mcp`，不依赖 `pi-durable`。它直接使用 `Agent`，并提供自己的会话记录、上下文压缩、工具、扩展和应用入口。

- `pi-agent-core` 负责模型响应、工具执行、双队列和轮次调度。
- `pi-coding-agent` 决定使用什么上下文与工具、如何解析模型和凭证、如何保存会话，以及怎样与终端或外部程序交互。

例如“读取文件并解释”仍由 Agent 执行模型与工具循环；coding-agent 负责提供 read 工具、项目上下文、提示词和历史，并在执行过程中保存结果。它通过 Agent 的回调和事件参与循环，无需维护另一份循环实现。

### 3.1.2 分层结构

这里的分层表示职责，不是每次请求必经的逐层调用链。创建工厂、依赖集合和持续运行的对象要分别理解：

```text
CLI / RPC 进程入口                         SDK 调用方
  → main.ts                                → src/index.ts 的公开 API
      → 确定会话、cwd、设置和模式              → createAgentSession(options)
      → createAgentSessionRuntime(factory)             │
          → factory：创建 services、解析选项           │
          → createAgentSessionFromServices()           │
              → createAgentSession() ←─────────────────┘
                  → 创建 Agent + AgentSession

CLI 模式宿主 ──持有──→ AgentSessionRuntime
                       ├─ 当前 AgentSession ──编排──→ Agent ──请求──→ pi-ai
                       ├─ 当前 AgentSessionServices
                       └─ 创建工厂，供会话替换时复用

SDK 调用方也可直接持有 AgentSession，不经过 main.ts 或模式宿主。
```

三个关键事实：

1. **Services 是依赖集合。** [`AgentSessionServices`](../packages/coding-agent/src/core/agent-session-services.ts) 包含 `cwd / agentDir / modelRuntime / settingsManager / resourceLoader / diagnostics`。凭证由 ModelRuntime 管理；AgentSession 的 `_buildRuntime()` 创建 ExtensionRunner，并为其提供 ModelRegistry 视图。Services 本身不执行 Agent。
2. **创建服务与创建会话可以分开。** CLI 先按目标 cwd 调用 `createAgentSessionServices()`，在 `main.ts` 中解析模型范围和 CLI 会话选项，再经 `createAgentSessionFromServices()` 转交 SDK 工厂。`createAgentSession()` 继续处理默认值、恢复已有会话并组装对象。直接使用 SDK 时，也可让工厂创建未显式传入的依赖。
3. **Runtime 稳定，当前会话与服务被替换。** [`AgentSessionRuntime`](../packages/coding-agent/src/core/agent-session-runtime.ts) 保存工厂；new、resume、fork、import 等操作经过各自的校验与可取消事件，再结束旧会话，创建新会话与服务，通过 `apply()` 更新持有内容。依赖旧 Session 的宿主订阅和 UI 需要通过 `setRebindSession()` 重新绑定。不是替换 Runtime 对象本身。

### 3.1.3 设计原则

**1. 会话记录是上下文重建的权威来源，执行状态由 Agent 维护。**

[`SessionManager`](../packages/coding-agent/src/core/session-manager.ts) 保存带 `parentId` 的 entry 树，可使用 JSONL 持久化，也可仅保存在内存。`buildSessionProjection()` 将当前分支、压缩记录和 context edit 转换为请求上下文；这里的“投影”就是从会话记录计算出的消息视图。

AgentSession 在请求前采用该投影，并在需要时刷新 `agent.state.messages`。但 Agent 仍拥有当前模型、工具实现、执行中消息、队列和取消状态，不能把整个 `agent.state` 都当成会话树的被动副本。直接赋值 `agent.state.messages` 也不会改写 SessionManager 中的历史。

提示词与工具声明的变化可以作为 system 消息保留并重放；`session.systemPrompt` 则根据当前提示词选项构建，可能包含尚未发送的变化，不能简单理解成读取历史中的首条 system 消息。

**2. 通过回调与事件扩展 Agent 的行为。**

AgentSession 在构造时安装工具前后处理、请求投影、轮间刷新和轮次边界等回调，并订阅 Agent 事件。例如工具结果交给扩展处理、下轮请求前压缩上下文，都在既有循环的接入点完成。具体六组接入见 3.6 的“AgentSession 的回调接入与请求投影”；底层循环本身见第二章。

**3. 与 cwd 相关的服务按目标会话重新创建。**

例如恢复另一个项目的会话时，设置、AGENTS.md 和项目扩展应按目标 cwd 解析。CLI 在会话选择后建立服务；替换会话时复用工厂重新创建 Session 与 Services，Runtime 继续存在。CLI 资源路径在进入工厂前解析为绝对路径，避免切换 cwd 后改变含义。

**4. 项目信任决定项目设置与资源如何参与加载。**

CLI 需要解析信任时，向 [`DefaultResourceLoader.reload()`](../packages/coding-agent/src/core/resource-loader.ts:541) 传入解析回调。预加载阶段先将项目设置视为不受信任，加载允许的用户/全局、临时 CLI 扩展和内联工厂，内置扩展留到正式阶段；随后进行信任决策、更新设置，再加载最终资源集合。预加载不是按“是否声明 project_trust 处理器”筛选扩展。

这套询问流程由 CLI 宿主接入，不应假设直接调用 SDK 会自动采用相同的交互式信任流程。

**5. 工具定义、模型声明和工具间调用分别管理。**

[`ToolDefinition`](../packages/coding-agent/src/core/extensions/types.ts:600) 包含参数、执行函数、提示词贡献、`exposure`、`defaultActive` 和 `prepareLoadout` 等信息，再适配为 AgentTool。

`exposure` 区分 direct、model-only、codemode、deferred、hidden：例如 model-only 不允许其他工具调用，codemode/deferred 注册后可供工具间调用而不必先向模型声明。活动集合通常对应声明给模型的工具，但 `prepareLoadout.hiddenDeclarations` 还可只在请求中隐藏声明，保留活动状态与历史声明。因此“已注册”“活动”“本次请求可见”“可被其他工具调用”不能混为一谈。

**6. 模式适配交互与协议，会话层承担执行语义。**

模式层负责输入、输出、扩展 UI、会话操作绑定和退出协调，不实现底层模型与工具循环。核心通过 ExtensionUIContext 等接口使用宿主能力，不依赖某个具体 TUI 组件。SDK 调用方也可以提供自己的事件处理和界面。

### 3.1.4 模块清单

| 目录 / 文件 | 职责 |
| --- | --- |
| [`src/index.ts`](../packages/coding-agent/src/index.ts) | 包的公开 API，导出 SDK、会话类型、工具、模式与扩展接口。 |
| [`cli.ts`](../packages/coding-agent/src/cli.ts)、[`rpc-entry.ts`](../packages/coding-agent/src/rpc-entry.ts) | 进程设置与 main 调用。 |
| [`main.ts`](../packages/coding-agent/src/main.ts)、[`cli/`](../packages/coding-agent/src/cli) | 子命令、参数、会话选择、服务组装和模式分发。 |
| [`modes/`](../packages/coding-agent/src/modes) | Interactive、Print/JSON、RPC 及 RpcClient。 |
| [`agent-session-runtime.ts`](../packages/coding-agent/src/core/agent-session-runtime.ts) | 持有当前会话和服务，协调替换、重绑与退出。 |
| [`agent-session-services.ts`](../packages/coding-agent/src/core/agent-session-services.ts) | 创建 cwd 绑定的依赖集合，并转交会话创建选项。 |
| [`sdk.ts`](../packages/coding-agent/src/core/sdk.ts) | 默认值与会话恢复、模型和工具选择、Agent 与 AgentSession 的组装。 |
| [`agent-session.ts`](../packages/coding-agent/src/core/agent-session.ts) | 输入、上下文投影、压缩、重试、工具装载、扩展与事件编排。 |
| [`session-manager.ts`](../packages/coding-agent/src/core/session-manager.ts) | entry 树、JSONL、分支、上下文编辑与投影。 |
| [`core/extensions/`](../packages/coding-agent/src/core/extensions)、[`extensions/`](../packages/coding-agent/src/extensions) | 扩展契约与运行器；CLI 提供的内置扩展。 |
| [`core/tools/`](../packages/coding-agent/src/core/tools) | 内置工具定义、执行与渲染器。 |
| [`resource-loader.ts`](../packages/coding-agent/src/core/resource-loader.ts)、[`settings-manager.ts`](../packages/coding-agent/src/core/settings-manager.ts) | 资源发现与加载、设置合并及信任状态。 |
| [`model-runtime.ts`](../packages/coding-agent/src/core/model-runtime.ts) | 模型目录、凭证、provider 注册和虚拟模型路由。 |
| [`system-prompt.ts`](../packages/coding-agent/src/core/system-prompt.ts)、[`messages.ts`](../packages/coding-agent/src/core/messages.ts) | 提示词分段与差量、自定义消息到模型消息的转换。 |
| [`core/compaction/`](../packages/coding-agent/src/core/compaction) | 上下文用量估计、摘要、压缩与分支摘要。 |

### 3.1.5 与旧版结论的对照

以下按旧笔记的研究主题归纳当前实现，不判断具体机制在哪个版本引入。

| 旧笔记主题 | 当前源码应如何理解 |
| --- | --- |
| 模式无关的 AgentSession | 保留；模式负责交互与协议适配，会话负责执行编排。 |
| cwd 绑定服务层 | Services 包含六项；ModelRegistry 和 ExtensionRunner 不在该集合中。 |
| createRuntime 工厂 | 创建并替换 Session 与 Services；Runtime 本身保持稳定。 |
| 自建会话、压缩、扩展 | 直接使用 Agent，通过回调和事件实现，不依赖 AgentHarness 或 pi-durable。 |
| 工具工厂与扩展工具 | 结合 ToolDefinition、exposure、活动集合和请求声明理解。 |
| JSONL 与 parentId 树 | 区分会话记录、请求投影与 Agent 执行状态。 |

## 3.2 执行模式

### 3.2.1 执行入口与模式选择

进程入口和 SDK API 入口是两条路径：

| 入口 | 调用关系 | 职责 |
| --- | --- | --- |
| [`cli.ts`](../packages/coding-agent/src/cli.ts) | `setupCli()` → `main(argv)` | 设置进程标题、环境标记、warning 和 HTTP dispatcher，再启动 CLI。 |
| [`rpc-entry.ts`](../packages/coding-agent/src/rpc-entry.ts) | 独立进程设置 → `main(["--mode", "rpc", ...argv])` | 使用 RPC 进程标题并指定默认模式；不调用 setupCli()。 |
| [`src/index.ts`](../packages/coding-agent/src/index.ts) | 导出 `createAgentSession` 等 API | 由调用方创建、驱动和释放会话，可绕过 CLI/TUI。 |

SDK 是程序化接入方式，不是 `resolveAppMode()` 的另一个模式。

默认 SDK 工厂仍可能加载设置和项目资源；CLI 内置扩展由 main() 提供，SDK 若需要应自行配置。使用步骤留待 3.4。

CLI 模式有三个独立实现、四种运行期取值（JSON 与文本同属 `runPrintMode()`）：

| 模式         | 入口文件                                                                                                           | CLI 触发方式                       | 生命周期       | 说明                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | -------------- | ----------------------------------------- |
| Interactive  | [`modes/interactive/interactive-mode.ts`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:469) | 默认（stdin 与 stdout 都是 TTY）   | 持续运行       | 完整 TUI：滚动区 + 输入坞，扩展可插入组件 |
| Print (text) | [`modes/print-mode.ts`](../packages/coding-agent/src/modes/print-mode.ts:33)                                      | `pi -p "…"`、流重定向、管道输入 | 给定消息序列执行后退出 | 只输出末条 assistant 文本                 |
| Print (JSON) | 同上                                                                                                               | `pi --mode json "…"`            | 给定消息序列执行后退出 | 输出 JSONL 事件流                         |
| RPC          | [`modes/rpc/rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54)                                  | `pi --mode rpc`                  | 长期驻留       | stdin/stdout JSONL 双向协议               |
| RPC Client   | [`modes/rpc/rpc-client.ts`](../packages/coding-agent/src/modes/rpc/rpc-client.ts:56)                              | SDK 编程调用                       | 随宿主进程     | 不是模式，是 spawn 子进程的便利封装       |

判定集中在 [`resolveAppMode()`](../packages/coding-agent/src/main.ts:115)。

CLI 层有两个容易混淆的类型：参数里的 [`Mode`](../packages/coding-agent/src/cli/args.ts:11) 是 `"text" | "json" | "rpc"`（输出接口），运行期的 [`AppMode`](../packages/coding-agent/src/core/project-trust.ts:13) 是 `"interactive" | "print" | "json" | "rpc"`（实际跑法），前者推后者：

```text
--mode rpc            → rpc
--mode json           → json
--print / 任一流非 TTY → print
其余                  → interactive
```

三个易错点：

1. **`--mode text` 不强制单次执行。** 它只是文本输出偏好；stdin 与 stdout 都是终端时仍进 `interactive`。真正选择执行后退出模式的是 `--print` 或流重定向（`docs/cli.md` 亦如此说明）。
2. **管道通常在初始判定时就选择 print。** `cat x | pi` 的 stdin 不是 TTY，resolveAppMode() 已返回 print。随后还有内容检查作为补充路径：[`main.ts:958`](../packages/coding-agent/src/main.ts:958) 读到 stdin 内容后，若当前是 `interactive` 则改为 `print`。
3. **`json` 与 `print` 共用实现。** 二者都调 [`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33)，差别只是 [`toPrintOutputMode()`](../packages/coding-agent/src/main.ts:128) 给的 `"json" | "text"`；分发点在 [`main.ts:1010`](../packages/coding-agent/src/main.ts:1010) 起。

### 3.2.2 模式一览与共同职责

| 维度              | Interactive                                        | Print / JSON                                                             | RPC                                                                      |
| ----------------- | -------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 核心类            | `InteractiveMode`                                | [`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33) | [`runRpcMode()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54) |
| I/O               | `pi-tui` 渲染终端                                | stdout 文本；JSONL 事件流                                                | stdin/stdout 双向 JSONL                                                  |
| 生命周期          | 持续，等待输入                                     | 给定消息序列后退出                                                               | 长期驻留，`Promise<never>` 挂住进程                                    |
| 输出内容          | 组件树                                             | 末条 assistant 文本 / 全部事件                                           | 响应 + 事件 + 扩展 UI 请求                                               |
| 扩展 UI           | 完整 TUI 上下文                                    | 无（落到 `noOpUIContext`）                                             | 代理到客户端，`ctx.hasUI` 为真                                         |
| `ExtensionMode` | `"tui"`                                          | `"print"` / `"json"`                                                 | `"rpc"`                                                                |
| 命令上下文动作    | 全套                                               | 全套，但多数 UI 方法无效                                                 | 全套                                                                     |
| 会话替换          | 支持 `/new`、`/resume`、`/fork`、`/import` | 支持                                                                     | 支持（对应 RPC 命令）                                                    |

三种模式都接收 `AgentSessionRuntime`，主要接入点如下；stdout 接管由 main() 提前完成，不是模式函数自动执行的初始化：

| 契约                         | 交互模式                         | Print / JSON                                     | RPC                              |
| ---------------------------- | -------------------------------- | ------------------------------------------------ | -------------------------------- |
| `setRebindSession()`       | 重绑订阅并重画                   | 重绑订阅                                         | 重绑订阅与 UI 上下文             |
| `session.bindExtensions()` | `mode: "tui"` + 完整 UI 上下文 | `mode` 为 `print` / `json`，不传 UI 上下文 | `mode: "rpc"` + 代理 UI 上下文 |
| 会话事件与结果输出   | 订阅事件，更新 TUI 组件                    | JSON 订阅事件；text 完成后读取末条消息                            | 订阅并转成 JSONL                       |
| stdout 处置                  | 直接使用                         | `takeOverStdout()`                             | `takeOverStdout()`             |

两点值得单独说明：

- **扩展绑定包含生命周期启动。** 默认 print 模式和 noOpUIContext 允许基本会话在无 UI 绑定时工作，但 [`bindExtensions()`](../packages/coding-agent/src/core/agent-session.ts:3413) 还会绑定命令动作、发送 session_start、报告未处理的 MCP 配置并触发 resources_discover。省略绑定不只是少了 UI，不能将其视为完整扩展启动的等价路径。
- **stdout 接管保护协议流。** [`takeOverStdout()`](../packages/coding-agent/src/core/output-guard.ts:45) 把 `process.stdout.write` 改道到 stderr，协议输出改走 `writeRawStdout()`——单队列串行写入，遇 `ENOBUFS` / `EAGAIN` 退避重试；上层可用 `waitForRawStdoutBackpressure()` 反压。触发条件是“非交互且不是纯元数据命令”（[`main.ts:703`](../packages/coding-agent/src/main.ts:703)），纯元数据形式的 `--help`、`--list-models` 保持正常 stdout；显式携带 --print 或 --mode 时不属于这个例外。直接以 SDK 调用模式函数时，也不能假设已接管 stdout。

### 3.2.3 InteractiveMode

本节按渲染、布局、事件和输入四部分理解交互宿主。

**1. 两个渲染器，一棵组件树。**

[`createInteractiveTui()`](../packages/coding-agent/src/modes/interactive/tui-renderer.ts:22) 按 `tuiMode` 返回 `TuiMainScreen`（regular）或 `TuiAltScreen`（fullscreen）。运行时切换由 [`switchTuiMode()`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:937) 完成：摘下 `children`、停旧渲染器、建新渲染器、[`mountInteractiveTui()`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:920) 挂回、恢复焦点。组件持有的是 `createInteractiveTuiReference()` 返回的 Proxy，所以换掉底层 `TUI` 后组件的调用会自动落到新实例上，不需要重新构造。

**2. 布局是“滚动区 + 固定输入坞”。**

```text
┌─────────────────────────────────────────────┐
│  ScrollView  document                       │
│  ├─ headerContainer      启动信息 / 资源提示 │
│  ├─ loadedResourcesContainer                │
│  └─ chatContainer        消息与工具调用      │
├─────────────────────────────────────────────┤
│  pendingMessagesContainer   待发消息          │
│  statusContainer            状态指示          │
│  widgetContainerAbove       扩展插入（上）    │
│  editorContainer            输入编辑器        │
│  widgetContainerBelow       扩展插入（下）    │
│  footerContainer            cwd/模型/token   │
└─────────────────────────────────────────────┘
```

[`createChatViewport()`](../packages/coding-agent/src/modes/interactive/chat-viewport.ts:22) 上半用 `ScrollView(follow: "end")`，下半用 `VStack` 固定高度；fullscreen 模式下滚动条与“跳到最新”提示也在这里配置。

**3. 事件到组件是显式映射，没有通用抽象。**

`handleEvent()` 的 `switch` 逐类处理：`message_update` 增量刷新流式组件，并就地创建 `ToolExecutionComponent`；`message_end` 定稿或标记错误；`tool_execution_end` 收尾；`compaction_end` 换成摘要组件。需要界面反馈的事件由对应分支处理；并不是每种会话事件都必须新增一个组件分支。

**4. 输入循环是“拉取 + 回调”双通道。**

```text
while (true) {
  userInput = await getUserInput()   // 先查 pendingUserInputs，再挂 onInputCallback
  await session.prompt(userInput)
}
```

编辑器提交时若已有等待者就直接交付，否则入队（[`interactive-mode.ts:3516`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:3516)）。这样启动期（`init()` 尚未结束）的输入不丢，用户也不用等循环转一圈。流式期间提交不走这条路径，而是 `prompt(text, { streamingBehavior: "steer" })`，把排队责任交给会话层；压缩期间另有 `compactionQueuedMessages` 暂存。

### 3.2.4 Print 与 JSON

[`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33) 顺序处理初始消息与后续 messages，再释放 runtime；一次启动不等于只能执行一个 prompt。

```text
json：先写 session header 一行
  → bindExtensions(mode) → 订阅事件
  → 顺序执行初始消息与后续 messages
      ├─ json：执行期间每个事件写一行
      └─ text：全部完成后取末条 assistant 消息写正文
finally: runtimeHost.dispose()
```

三个细节：

- **JSON 事件经过裁剪。** [`toJsonEvent()`](../packages/coding-agent/src/modes/json-event.ts) 剥掉 `message_update` 里的 `partial` 快照，只留增量、usage 与工具调用 id/名称。`message_start` 提供初始消息，`message_end` 提供最终权威消息；中间不重复发送累计快照。
- **退出码有语义。** `text` 模式下 `stopReason` 为 `error` / `aborted` 时写 stderr 并返回 1，`length` 时写截断提示并返回 1。
- **信号处理器保留到 dispose 完成。** 注释说明是为了不在 MCP token 刷新中途被杀；重复信号才强杀。

### 3.2.5 RPC 与 RpcClient

[`runRpcMode()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54) 的返回类型是 `Promise<never>`，末尾以 `return new Promise(() => {})` 挂住进程，靠信号或 stdin EOF 退出。

**输入包括命令与扩展 UI 响应；输出包括命令响应、会话事件与扩展 UI 请求，靠 `type` 区分：**

```text
stdin  ← { id?, type: "prompt" | "steer" | "abort" | ... , ... }
stdout → { id?, type: "response", command, success, data | error }
stdout → { type: "agent_start" | "message_update" | ... }        事件，无 "response"
stdout → { type: "extension_ui_request", id, method, ... }       扩展要 UI
stdin  ← { type: "extension_ui_response", id, value | confirmed | cancelled }
```

四个设计点：

1. **不用 Node `readline`。** [`attachJsonlLineReader()`](../packages/coding-agent/src/modes/rpc/jsonl.ts) 自己按 `\n` 切分，注释写明原因：readline 还会在 JSON 字符串里合法的 U+2028 / U+2029 处断行。
2. **扩展 UI 是代理的。** 扩展要弹选择框时，模式侧发 `extension_ui_request` 并把一个 Promise 存进 `pendingExtensionRequests`，等客户端回 `extension_ui_response` 再 resolve。这是 RPC 下 `ctx.hasUI` 为真的原因——有对话框能力，只是渲染在客户端。
3. **扩展请求关闭有三重闸门。** [`checkShutdownRequested()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:763) 要求 `inputReady && activeCommands === 0 && session.isIdle` 同时成立才执行这条关闭请求。信号和 stdin EOF 则直接进入 shutdown()；信号处理中，单次信号启动或等待清理，重复信号可强制退出。
4. **命令可并发，响应靠 id 关联。** 每行输入独立启动处理，不保证按请求顺序回复。prompt 不等待整次执行完成，而在 preflight 确认 started / queued / handled 后回复；其他响应按相应命令完成时机产生。stdout 队列保持写入调用顺序，但这不等于请求顺序。RPC 通过背压等待限制输出积压；prompt 的 preflight 回调直接发出响应，不应概括为每条响应都在同一位置 await 背压。

[`RpcClient`](../packages/coding-agent/src/modes/rpc/rpc-client.ts:56) 是配套客户端：`spawn("node", [cli.js, "--mode", "rpc", ...])`，按请求 `id` 关联响应，事件通过监听器回调。它属于 SDK 便利层，不属于模式本身；跨语言集成时按 `docs/rpc.md` 的协议直接实现即可。

### 3.2.6 与旧版对照

沿用旧笔记的模式分类；以下只列当前实现，不断言这些机制均晚于 v0.80.3 引入。

| 旧笔记主题 | 当前源码应如何理解 |
| --- | --- |
| Interactive / Print / RPC | 三种实现；Print 同时支持 text 和 JSON。--mode text 不强制 Print。 |
| 终端渲染 | regular 与 fullscreen 可切换，组件树可复用。 |
| 模式层职责 | 输入、输出、扩展绑定、会话重绑及退出协调。 |
| Print 生命周期 | 顺序完成给定消息序列，text 输出末条 assistant 正文。 |
| RPC | JSONL 命令、响应、事件与 UI 代理；并发处理，响应由 id 关联。 |
| stdout | main() 决定接管；协议输出使用独立写入队列及背压机制。 |

## 3.3 整体执行流程

本节只串起创建、执行与收尾，不展开私有方法和分支。

CLI 初次启动会创建会话；会话替换也可能在同一进程内再次创建服务。

一次输入则可能触发多个底层 run，不能把进程、会话和 run 视为同一个生命周期。

### 3.3.1 创建与启动概览

```text
CLI 进程入口
  → main()：处理子命令、解析参数、选择模式
  → 确定目标会话与 cwd
  → createAgentSessionRuntime(factory)
      → factory：准备设置、信任、模型与资源，解析 CLI 会话选项
      → createAgentSessionFromServices()
          → createAgentSession()：创建 Agent 与 AgentSession
      → Runtime 持有创建结果与工厂
  → 模式宿主：绑定扩展、订阅事件、开始接收或提交输入

SDK 调用方
  → createAgentSession(options)
  → 持有 Session，自行提交输入、订阅事件与释放资源
```

CLI 先选目标 cwd，再创建与目录有关的服务，避免恢复其他项目会话时误用启动目录的资源。

默认 SDK 工厂也会补齐未传入的设置、资源加载器和会话管理器，因此绕过 CLI 不等于关闭资源发现。

### 3.3.2 一次输入的执行概览

```text
模式宿主或 SDK 提交输入
  → AgentSession 处理输入、扩展命令、模板和排队
  → 准备本次上下文、提示词与工具集合
  → 委托 Agent 执行模型与工具循环
      ↔ Session 通过回调参与请求准备和轮次处理
      → 事件回流：会话处理、记录与宿主输出
  → 必要时重试、压缩或续跑
  → 会话执行收尾，发出 agent_settled
```

输入不一定启动模型请求：扩展可能直接处理它，运行期间的新输入也可能进入队列。

底层 agent_end 表示一次 Agent run 的循环结束，会话层仍可能继续处理重试或续跑；agent_settled 表达会话层的收尾通知。

具体完成与等待规则见 3.6 的“输入准备、运行后处理与完成边界”。

### 3.3.3 会话替换与退出概览

```text
会话替换：校验目标并允许扩展取消
  → 结束旧会话并通知扩展
  → 工厂创建新 Session 与 Services
  → Runtime 更新持有内容
  → 模式宿主重绑订阅与 UI

进程退出：取消并等待当前执行
  → session_shutdown
  → 释放 Session
  → 等待凭证写入
  → 模式与进程入口完成各自的终端、输出或信号清理
```

这是 CLI Runtime 的资源协调路径。

直接持有 Session 的 SDK 调用方需要负责对应的生命周期管理；不能将 Runtime.dispose() 的完整行为直接等同于同步的 session.dispose()。

### 3.3.4 与旧版对照

| 旧笔记研究主题 | 当前概览中的位置 |
| --- | --- |
| 启动阶段与依赖创建 | 先确定目标会话，再准备服务并创建 Session。 |
| 模式分发 | 创建后由模式绑定扩展、订阅事件和适配输入输出。 |
| Agent 执行 | Session 准备输入，Agent 执行，事件回流到 Session 与宿主。 |
| 重试与压缩 | 属于会话编排，可能使一次输入经历多个底层 run。 |
| 会话切换与清理 | Runtime 稳定，Session 与 Services 可重建；退出另有资源收尾。 |

## 3.4 SDK接入流程

本节说明 SDK 如何创建并驱动会话，保留工厂装配和执行主线。

AgentSession 的构造、输入分流、并发保护与收尾机制统一放在 [3.5.6 AgentSession](#agent-session-details)；系统提示词的构建与更新见 3.5.5。

### 3.4.1 SDK入口与整体调用关系

入口是 [`sdk.ts`](../packages/coding-agent/src/core/sdk.ts) 的 `createAgentSession()`。

SDK 调用方可绕过 CLI 参数处理和 TUI，自行创建、驱动、监听会话。

```text
createAgentSession(options)
  → 准备基础组件、恢复状态、计算初始策略
  → new Agent(...)：注入消息转换、模型请求及扩展回调
  → new AgentSession(...)：接入事件、生命周期、工具和提示词配置
  → 返回 { session, extensionsResult, modelFallbackMessage }

调用方执行 session.prompt(text, options)
  → 输入分流与运行准备
  → agent.prompt(messages)
  → 按需 agent.continue()
  → 会话层收尾通知
```

| 对象 | 本节关注的职责 |
| --- | --- |
| `createAgentSession()` | 选择和连接组件，确定初始状态，创建 Agent 与 AgentSession。 |
| 底层 `Agent` | 执行模型与工具循环，维护执行状态和消息队列。 |
| `AgentSession` | 管理输入、历史、请求上下文、重试、压缩和扩展，组织完整会话运行。 |

工厂中的回调定义不等于当场执行。例如 `streamFn` 在后续模型请求时调用，`transformContext` 在请求上下文转换时调用。

创建工厂没有调用 `agent.prompt()`，不会在这里启动一次对话运行。

### 3.4.2 createAgentSession()：恢复状态与组装组件

#### 执行步骤

| 阶段 | 主要操作 |
| --- | --- |
| 基础组件 | 确定 `cwd`、`agentDir`；复用传入的 `ModelRuntime`、`SettingsManager`、`SessionManager`、`ResourceLoader`，缺失时创建默认实现。 |
| 资源加载 | 只有工厂自己创建 DefaultResourceLoader 时才调用 `reload()`。 |
| 上下文恢复 | 调用 `sessionManager.buildSessionContext()`，取得当前分支的消息与思考等级；另从分支解析模型选择。 |
| 初始配置 | 确定模型、思考等级，计算工具选择策略。 |
| 运行时回调 | 定义消息转换、请求出口、provider 事件、扩展上下文处理和缓存预热逻辑。 |
| 创建 Agent | 注入初始状态、回调、队列模式和请求配置。 |
| 记录元数据 | 新会话记录初始模型和思考等级；已有会话缺少思考等级记录时补写。 |
| 创建会话 | 创建 `AgentSession`，继续完成会话层装配，再返回结果。 |

`cwd` 的优先级是显式参数、传入 `SessionManager` 的 cwd、进程 cwd。

调用方自行传入多个组件时，应使这些组件的工作目录和配置保持一致；工厂不是所有外部组件的重新配置器。

#### 状态恢复与初始配置

模型选择顺序是：显式 `options.model` → 尝试恢复分支中的选择 → `findInitialModel()` 按配置与可用模型选择。恢复时要求模型存在且 provider 已配置认证；恢复失败可以回退，并返回提示信息。找不到模型时仍可创建会话，普通 prompt 在输入检查时再报错。

模型选择不能只看最后一条 assistant 消息：虚拟模型选择可能路由到不同的实际模型，assistant 记录的是实际回答的模型，虚拟选择需要通过 `model_change` 记录恢复。工厂向 `findInitialModel()` 传入的是空 `scopedModels`；`options.scopedModels` 另交给 AgentSession 用于模型切换。

思考等级的顺序需要区分新旧会话：

| 情况 | 选择顺序 |
| --- | --- |
| 显式指定 | 使用 `options.thinkingLevel`。 |
| 已有消息且未显式指定 | 有等级记录则恢复；没有则使用全局默认或内置默认。 |
| 新会话且未显式指定 | 模型专属配置 → 全局默认 → 内置默认。 |

最终按模型能力限制等级；没有模型时设为 `off`。已有会话缺少等级记录时，代码先选择全局或内置默认，因此不会再进入模型专属默认的分支。

`hasExistingSession` 检查的是重建后的消息是否非空，不是会话文件是否存在。默认创建新 SessionManager，不自动寻找上次会话；恢复已有会话应传入相应 manager。源码注释中的 `continueSession: true` 示例与当前 options 接口不一致，应以接口和执行代码为准。

#### 工具策略与实际工具装配

工厂先计算策略，`AgentSession` 再建立实际工具集合：

| 配置结果 | 含义 |
| --- | --- |
| `initialActiveToolNames` | 初始希望启用的工具名称。 |
| `allowedToolNames` | 显式允许范围。 |
| `excludedToolNames` | 排除范围。 |
| `usesDefaultTools`、`defaultToolModifiers` | 恢复与重载时如何处理默认工具。 |

例如 `tools: ["read", "bash"]` 是显式名单；`tools: ["-bash"]` 是在默认选择上移除 bash，两者不能等同。修改项与普通名单不能混用。MCP 还有“保留注册供其他工具调用”和“直接向模型声明”的区别，不能只根据初始活动名称推断全部可调用工具。

`noTools: "builtin"` 抑制默认内置选择，但保留扩展、自定义工具的默认启用路径；`"all"` 在没有显式选择时关闭全部工具。排除策略在允许策略之后应用。最终注册、包装、exposure 规则和历史工具恢复由会话层处理。

#### 创建 Agent 的关键注入项

| 注入项 | 作用 |
| --- | --- |
| `initialState.messages` | 使用恢复的历史消息。初始 `systemPrompt` 为 `""`、`tools` 为 `[]`，后续由会话层准备。 |
| `convertToLlm` | 将 coding-agent 自定义消息转为模型消息，并按当前 `blockImages` 设置替换图片内容。 |
| `streamFn` | 构建请求选项，经 ModelRuntime 发请求，并接入缓存预热。 |
| `transformContext` | 调用当前 ExtensionRunner 的上下文处理。 |
| `onPayload`、`onResponse`、`onProviderStreamEvent` | 接入 provider 请求和响应相关扩展事件。请求 headers 另在请求选项中处理。 |
| 队列模式、transport、thinking budgets 等 | 初始化底层 Agent 的执行策略。 |

`extensionRunnerRef` 解决创建顺序问题：先创建共享对象，Agent 回调捕获它；随后 `AgentSession` 创建 `ExtensionRunner` 并写入 `current`。回调执行时读取当前 runner，扩展重载也可以更新这个引用。

部分设置在运行时读取，例如图片屏蔽设置和每次请求的部分超时、重试设置；其他设置先在构造时赋给 Agent，不能一概视为动态读取。

CacheWarmer 用于提示词缓存预热。普通会话请求与压缩、摘要请求用 session ID 区分，避免摘要请求替换会话的预热目标。`markRuntimeStreamFunction()` 标记该流函数自行通过 ModelRuntime 解析认证，摘要路径据此避免重复传入预解析凭证，尤其避免 OAuth 凭证被误作显式 API key。

### 3.4.3 会话构造与扩展启动概览

工厂把底层 Agent 和基础组件交给 `AgentSession`。

构造函数订阅 Agent 事件、安装生命周期回调，并建立扩展运行环境、工具集合和提示词配置。使用默认工具策略时，还会根据历史声明恢复活动工具。

构造完成不等于完整扩展启动：后续 `bindExtensions()` 绑定宿主能力并发送 `session_start`。

构造步骤、关键函数和回调职责见 [3.5.6.1](#agent-session-details)。

### 3.4.4 输入与运行概览

```text
session.prompt(text, options)
  → 根据当前阶段处理、拒绝、入队或延后输入
  → 需要新运行时进入 _startRun()
  → agent.prompt(messages)，按需 agent.continue()
  → 会话层收尾与 agent_settled 通知
```

调用 prompt 不一定发起模型请求。新运行包含自动重试与恢复；底层 `agent_end` 也不等于整个会话调用完成。

不同输入分支的返回时机见 3.5.6.2，状态保护、RPC 输入结果通知和结束通知机制分别见 3.5.6.3—3.5.6.5。

`_startRun()`、请求准备和扩展执行的内部机制尚未研究完，后续继续扩充 3.5.6，避免将实现细节反复加入 SDK 接入概览。

### 3.4.5 AgentSession 的回调接口与底层 Agent 接线

本节说明宿主、扩展和底层 Agent 之间如何连接回调。

底层接口的通用契约见 2.3.8，三个轮次回调的执行规则见 2.4.2；会话内部的输入与收尾机制见 3.5.6。

#### 接口分类与职责边界

需要先区分三层接口：

| 层次 | 接口形式 | 谁提供、谁调用 |
| --- | --- | --- |
| `AgentSession` 公开接口 | `subscribe(listener)`、操作参数中的回调、`bindExtensions(bindings)` | 宿主应用提供函数，由 Session 或其绑定的运行时调用。 |
| 扩展事件处理器 | 扩展通过 `pi.on(event, handler)` 注册 | 扩展提供函数，`ExtensionRunner` 分发，Session 或 SDK 使用结果。 |
| 底层 Agent 接入点 | `beforeToolCall`、`finishTurn`、`transformContext` 等属性，以及 `Agent.subscribe()` | Session 或 SDK 安装适配函数，由 Agent 及其底层执行链调用。 |

例如扩展注册 tool_call 处理器时，这个 handler 不会原样赋给 agent.beforeToolCall；Session 安装自己的函数，构造扩展事件、调用 Runner，再把结果返回底层。一次底层调用可以分发给多个扩展处理器。

不是所有会话回调都会向下传给 Agent，也不是扩展类型定义中的所有事件都由 AgentSession 直接触发。

下文分别标明安装位置和执行方向。

#### 扩展回调与 Agent 钩子的对应总表

| 会话或扩展能力 | 底层接入 | 安装位置与连接方式 |
| --- | --- | --- |
| 扩展 `tool_call` | `Agent.beforeToolCall` | Session 构造时安装工具钩子，调用 emitToolCall 并返回结果。 |
| 扩展 `tool_result` | `Agent.afterToolCall` | Session 构造时安装，扩展处理后还进行结果图片归一化。 |
| 扩展 `turn_end` 策略 | `Agent.finishTurn` | Session 构造时安装边界钩子，提交记录并合并继续决定。 |
| 扩展生命周期、消息与工具执行事件；Session 公开订阅 | `Agent.subscribe()` | Session 注册一个内部处理器，向上分发；公开 listeners 不逐个注册到底层。 |
| 会话请求投影、模型路由与必要压缩 | `Agent.prepareRequest` | Session 构造时包装已有请求准备逻辑，不对应单个同名扩展事件。 |
| 轮间压缩、提示词与工具刷新 | `Agent.prepareNextTurnWithContext` | Session 构造时包装已有准备逻辑；Agent 再适配为低层 `config.prepareNextTurn`。 |
| 扩展上下文处理 | `Agent.transformContext` | SDK 创建 Agent 时安装，调用 `runner.emitContext`。 |
| 隐藏工具声明、before_agent_start 指定的强制提示词 | `Agent.transformContext` | Session 在已有转换外依次追加两层包装，使用已保存的会话策略。 |
| 扩展 `before_provider_request` | `Agent.onPayload` | SDK 创建 Agent 时安装，实际由请求实现触发。 |
| 扩展 `after_provider_response` | `Agent.onResponse` | SDK 创建 Agent 时安装，转发响应状态和 headers。 |
| 扩展 `provider_stream_event` | `Agent.onProviderStreamEvent` | SDK 创建 Agent 时安装，转发原始流数据和模型信息。 |
| `session.steer()`、`followUp()` | Agent 队列及其取消息回调 | Session 调用 Agent 入队 API，`Agent.createLoopConfig` 安装 drain 回调。 |

Session 的安装入口见 [`构造函数`](../packages/coding-agent/src/core/agent-session.ts:526)，SDK 安装入口见 [`new Agent`](../packages/coding-agent/src/core/sdk.ts:403)。

`Agent` 再通过 `createLoopConfig` 把属性传入 `AgentLoopConfig`，通用传递机制见 2.3.8.3。

#### 工具与轮次策略如何向下接入

**一、工具前后钩子：转换事件和结果。**

[`_installAgentToolHooks`](../packages/coding-agent/src/core/agent-session.ts:722) 直接设置：

```typescript
this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
this.agent.afterToolCall = (context) => this._afterToolCall(context);
```

执行方向为：

```text
底层准备工具调用
  → agent.beforeToolCall
  → Session._beforeToolCall
  → runner.emitToolCall → 扩展 tool_call
  → 将阻止执行等结果返回底层

工具实际执行结束
  → agent.afterToolCall
  → Session._afterToolCall
  → runner.emitToolResult → 扩展 tool_result
  → 归一化结果图片 → 返回覆盖结果
```

这两个属性直接替换原钩子，不组合原实现。未知工具、参数失败、被阻止等路径是否进入 after，由底层工具执行规则决定，见 2.3.5。

嵌套工具调用另通过 runToolCall 接入同一组 Session 辅助函数，并携带 parentToolCallId，不必重新启动一轮 Agent。

**二、轮末边界：把会话决定转换成底层调度决定。**

扩展 turn_end 返回 `{ entries?, continue? }`，而底层 finishTurn 接受的结果是 `{ action: "continue" }`、`{ action: "end" }` 或 undefined，因此需要适配：

```text
底层调用 agent.finishTurn(turn, signal)
  → Session._dispatchTurnEndBoundary
      → 扩展 turn_end 处理器
      → 提交返回的会话记录草稿
      → 检查提交后的上下文能否继续
  → 调用原有 finishTurn
  → 合并并返回底层决定
```

合并优先级是：原 finishTurn 返回 end 时优先结束；否则扩展有效地要求继续或原回调返回 continue，就返回 continue；其余返回 undefined，保留底层默认调度。error/aborted assistant 的决定仍受底层硬退出规则约束。

因此，正常路径中的扩展 turn_end 在底层 turn_end 通知之前执行。Session 用消息标记避免随后收到同名事件时重复分发；外层失败收尾等未经过该钩子的路径，则在事件处理分支补充分发。见 [`_installAgentBoundaryHooks`](../packages/coding-agent/src/core/agent-session.ts:956)。

**三、请求准备与轮间刷新：安装会话策略，而非转发同名扩展回调。**

| 钩子 | Session 处理顺序 | 对原有钩子的处理 |
| --- | --- | --- |
| prepareRequest | 构建会话投影与可执行工具上下文 → 调用原准备函数 → 如为虚拟模型则路由 → 必要时按实际模型压缩并重新准备上下文。 | 保留原函数；压缩后的重新准备可能再次调用它。 |
| prepareNextTurnWithContext | 从投影刷新上下文并按需压缩 → 调用原准备函数 → 刷新提示词和工具装载 → 返回下一轮状态及待追加消息。 | 优先组合原 WithContext；否则适配 Agent 上只接收 signal 的 prepareNextTurn。 |

下一轮准备的最终返回以 Agent 当前状态确定 model、thinkingLevel 和工具，不能把原回调结果视为所有字段的最终值。首次请求不调用 prepareNextTurn，prepareRequest 则覆盖首次请求。

例如 session_before_compact 并不直接赋给 prepareNextTurn；只有准备流程进入压缩时，才由压缩流程调用它。before_agent_start 也先在 Session 启动阶段执行，结果用于组装初始消息和保存本次提示词选项，不是 prepareRequest 的别名。

源码见 [`_installAgentRequestProjection`](../packages/coding-agent/src/core/agent-session.ts:857) 和 [`_installAgentNextTurnRefresh`](../packages/coding-agent/src/core/agent-session.ts:968)。构造后直接重写 Agent 的这些属性可能覆盖会话已安装的逻辑。

#### 事件如何向上传递

Session 通过 `agent.subscribe(this._handleAgentEvent)` 注册自己的内部处理器，公开订阅另存于 Session 的 listeners 数组。

普通底层消息事件的主路径是：

```text
底层 await emit(event)
  → Agent.processEvents：先更新 Agent.state
  → await Session._handleAgentEvent
      → 必要的消息、队列预处理
      → await 扩展事件处理
      → 同步通知 Session 公开监听器
      → message_end 分支将适用消息追加到 SessionManager
```

扩展 message_end 可返回同角色的替换消息；Session 原地更新完成消息对象，使 Agent 状态、后续事件和保存路径使用同一份修改。公开监听器因此能看到扩展处理后的消息，但不能仅凭收到该事件就认定对应记录已追加。

上述顺序适用于这个事件处理分支。Bash、摘要、主动追加的自定义消息等有其他保存路径，不能推导成全部事件都先通知后保存。

| 调用关系 | 等待语义 |
| --- | --- |
| Agent → Session 内部处理器 | Agent await 该处理器。 |
| Session → 本路径的扩展处理器 | Session await Runner 分发；同名 turn_end 的策略通常已在 finishTurn 内处理。 |
| Session → session.subscribe 的公开监听器 | 按数组顺序同步调用，不等待返回的 Promise。 |

Session._emit 没有统一捕获同步监听器异常；异步监听器返回的 Promise 也不会纳入本次分发等待。两类订阅都没有返回值决策协议，但监听器仍可通过其他 API 影响运行。见 [`_handleAgentEvent`](../packages/coding-agent/src/core/agent-session.ts:1179) 和 [`subscribe`](../packages/coding-agent/src/core/agent-session.ts:1468)。

Session 事件除底层事件外，还包括队列、记录追加、压缩、重试、摘要重试、Bash 输出和设置变化；agent_end 增加 willRetry，嵌套工具执行事件可带 parentToolCallId。完整字段以 AgentSessionEvent 定义为准，而非全部归入 AgentEvent。

#### SDK 安装的上下文与 provider 回调

标准 SDK 路径先创建 Agent，再创建 AgentSession。

SDK 回调捕获 `extensionRunnerRef`，在执行时读取 current；Session 构建或重载扩展运行时时更新它。这样不必在每次重载时重新创建这些回调。

| Agent 属性 | SDK 实现 | 扩展接入 |
| --- | --- | --- |
| transformContext | 读取当前 Runner，调用 emitContext。 | context 等请求上下文处理。 |
| onPayload | transformProviderPayload。 | before_provider_request，可替换请求体。 |
| onResponse | handleProviderResponse。 | after_provider_response，观察状态码与响应头。 |
| onProviderStreamEvent | handleProviderStreamEvent。 | provider_stream_event，观察标准化前的流数据。 |

Session 随后包装已有 transformContext，实际请求转换顺序为：

```text
prepareRequest 确定运行上下文
  → SDK 安装的扩展上下文处理
  → Session 过滤隐藏工具声明
  → Session 应用 before_agent_start 保存的强制系统提示词
  → convertToLlm → normalizeContext
  → streamFunction → provider 请求回调
```

隐藏声明与强制提示词改变请求视图，不直接把转换后的数组写回会话历史。三个 provider 回调随 config/options 向下传递，由模型请求实现调用，并非 runLoop 直接分发；触发仍依赖具体实现支持。请求 headers 的扩展接入另在 SDK 请求选项构建中完成，不能等同于上述三个属性。

SDK 还安装 convertToLlm 和 streamFn：前者转换 coding-agent 消息并处理图片屏蔽设置，后者经 ModelRuntime 发请求、接入缓存预热和认证；它们是执行实现，不是某个 Session 事件的直接别名。

源码见 [`sdk.ts`](../packages/coding-agent/src/core/sdk.ts:373) 和 [`Session 的请求转换包装`](../packages/coding-agent/src/core/agent-session.ts:1872)。直接构造 AgentSession 并传入自建 Agent 时，不会自动获得 SDK 工厂的全部安装逻辑。

#### 留在会话层的回调与宿主能力

**一、会话层自己执行的策略与操作回调。**

| 接口 | 执行位置与作用 |
| --- | --- |
| 扩展 input | 输入预处理，放行、转换或消费输入。 |
| 扩展 before_agent_start | 运行前调整提示词构建选项、追加消息或指定完整提示词。 |
| 扩展 agent_before_settle | 外层收尾前提交记录、检查是否还需继续，不传给 finishTurn。 |
| 扩展 session_before_compact、session_before_tree | 压缩或树导航内部，取消操作或提供替代结果等。 |
| 扩展 resources_discover | 扩展绑定、重载后发现技能、模板和主题路径。 |
| prompt 的 preflightResult | 通知 handled、queued、started；started 在消息准备后、agent.prompt 前，不代表请求已发送。 |
| executeBash 的 onChunk | 接收本次命令输出增量；Session 另发 bash_execution_update。 |
| reload 的 beforeSessionStart | 新运行时构建后、session_start 前被 await；仅在 hasBindings 分支触发。 |
| 扩展 ctx.compact 的 onComplete/onError | Session 绑定层把 compact Promise 结果适配成回调；session.compact 本身返回 Promise。 |
| 工具定义的 prepareLoadout | 工具装载时同步调整声明描述和隐藏集合；不等同于工具执行前钩子。 |

preflightResult、onChunk、压缩结果回调在各自调用处不被 await。会话生命周期通知还包括 session_start、session_compact、session_tree、模型与思考等级变化等，不能将每个扩展通知都视为有返回值干预的策略接口。

**二、为扩展接入当前运行模式提供的操作能力。**

这里的宿主是交互终端、RPC 等承载会话的应用代码。扩展可以请求确认、取消或退出，但具体如何展示界面、协调取消、关闭应用，由当前模式决定。

[`bindExtensions`](../packages/coding-agent/src/core/agent-session.ts:3456) 接收：

| 绑定项 | 能力与调用方向 |
| --- | --- |
| uiContext | 模式提供选择、确认、输入、通知等方法，供扩展通过 ctx.ui 使用。 |
| commandContextActions | 模式提供等待空闲、新建、切换、分叉、导航、重载等命令操作。 |
| abortHandler | 扩展请求取消时交给模式；未提供则回退到 session.abort。 |
| shutdownHandler | 扩展请求退出时由模式处理。 |
| onError | 接收 Runner 报告的扩展错误，由模式展示或记录。 |

以取消为例：

```text
模式调用 bindExtensions({ abortHandler: handleAbort })
  → Session 保存函数
扩展随后调用 ctx.abort()
  → Runner 调用 Session 绑定的 abort 实现
  → 有宿主处理器：调用 handleAbort 后返回
  → 没有处理器：void session.abort()
```

提供处理器后，不会再自动叠加默认取消。uiContext 和 commandContextActions 是包含多个函数的能力对象，不是单个生命周期回调。这组接口的方向是“扩展请求宿主执行操作”；扩展事件的方向则是“Session 通知或询问扩展”。它们都不需要作为 AgentLoopConfig 回调向下传递。接线见 [`_bindExtensionCore`](../packages/coding-agent/src/core/agent-session.ts:3558)。

#### 两层续跑与完成边界

```text
一个底层 turn 完成
  → finishTurn → 扩展 turn_end 策略
  → 底层 turn_end 通知
  → 底层根据工具、队列和决定继续，或发出 agent_end 返回

Session 接回控制权
  → 处理自动重试、压缩恢复与排队消息
  → 必要时 agent.continue()，开启另一次底层 run
  → 没有自动续跑时，调用 agent_before_settle
      → 提交记录并检查继续条件
      → 需要时再次 agent.continue()
  → 最终分发 agent_settled
```

turn_end 经 finishTurn 影响当前底层 run；agent_before_settle 在 Session 外层决定是否再启动一次继续执行。扩展的 continue 请求仍需满足上下文可运行等条件，取消路径也会限制续跑。

agent_end 只表示一次底层 run 结束，附带的 willRetry 也不能涵盖全部会话续跑来源。agent_settled 表示本次自动执行链进入最终通知阶段；扩展通知被等待，公开订阅仍不等待异步返回值。

通知期间通过 prompt 或触发运行的自定义消息请求新工作，会先进入延后动作队列，待当前通知完成后执行。因此收到 agent_settled 也不应被解释为此后不会有新工作。

底层监听器完成与 Agent 空闲的区别见 2.3.7，会话延后动作和等待机制见 3.5.6。

## 3.5 组件实现细节

### 3.5.1 SettingsManager：配置管理

源码：[`settings-manager.ts`](../packages/coding-agent/src/core/settings-manager.ts)，配套定义为 [`settings-schema.ts`](../packages/coding-agent/src/core/settings-schema.ts) 和 [`settings-defaults.ts`](../packages/coding-agent/src/core/settings-defaults.ts)。

#### 主要职责

SettingsManager 为一个工作目录管理配置的加载、合并、读取、修改和保存。

它向其他组件提供策略参数，例如默认模型、自动压缩开关和重试次数；具体策略由 AgentSession、ModelRuntime、ResourceLoader 等调用方执行。

它保留三份配置：

| 数据 | 含义 |
| --- | --- |
| `globalSettings` | 用户级配置，文件存储下来自 `<agentDir>/settings.json`，通常是 `~/.pi/agent/settings.json`。 |
| `projectSettings` | 当前加载的项目配置，文件存储下来自 `<cwd>/.pi/settings.json`。 |
| `settings` | 全局与项目配置合并后的有效配置，也可叠加临时覆盖。 |

项目配置优先于全局配置；普通嵌套对象递归合并，数组通常整体替换。

`defaultTools` 另有规则：普通工具名列表替换继承集合，纯 `+name/-name` 列表则修改继承集合。

内置默认值主要由具体 getter 补齐，并非加载时全部写入 `settings`。

配置定义需要区分三个层次：

| 定义 | 作用 |
| --- | --- |
| `SettingsSchema` | 集中声明主配置文件 `settings.json` 的内置字段、输入格式、说明和默认值元信息，并用于生成 JSON Schema；包含部分旧格式。 |
| `Settings` | 从 Schema 推导并调整后的内部 TypeScript 类型，例如排除旧字段 `queueMode`、`websockets`，将 `skills` 收敛为字符串数组。 |
| SettingsManager 的 getter | 提供实际运行值，包括默认值、部分校验、归一化和字段特有的优先级。 |

例如旧配置的 `queueMode` 会迁移为 `steeringMode`。但加载过程只进行 JSON 解析与迁移，没有调用 SettingsSchema 完整校验；Schema 本身也允许额外字段。拼错的字段可能被保留，却不会产生预期作用。Schema 的 `default` 不会在这里自动填充配置，其他文件如 `models.json`、`auth.json` 也不属于它的范围。

#### 对外主要方法

**1. 创建实例。** 构造函数私有，通过工厂方法选择存储方式：

| 方法 | 作用 |
| --- | --- |
| `SettingsManager.create(cwd, agentDir?, options?)` | 使用文件存储创建实例，并加载全局与项目配置。 |
| `SettingsManager.fromStorage(storage, options?)` | 使用自定义 SettingsStorage。 |
| `SettingsManager.inMemory(settings?, options?)` | 使用内存存储，无文件 I/O，适合 SDK 显式配置和测试。 |

**2. 读取整体配置。**

| 方法 | 作用 |
| --- | --- |
| `getSettings()` | 返回当前有效配置的深拷贝。 |
| `getGlobalSettings()` | 返回用户级配置的深拷贝。 |
| `getProjectSettings()` | 返回当前加载的项目配置的深拷贝。 |

修改这些返回值不会更新 Manager。`getSettings()` 也不是填满默认值的完整运行参数，因此业务代码通常使用具体 getter。

**3. 读取和修改具体配置。**

按领域掌握代表方法即可：

| 配置领域 | 代表方法 |
| --- | --- |
| 默认模型与思考等级 | `getDefaultProvider()`、`getDefaultModel()`、`setDefaultModelAndProvider()`、`getModelThinkingLevel()`。 |
| 队列 | `getSteeringMode()`、`getFollowUpMode()` 及对应 setter。 |
| 上下文管理 | `getCompactionSettings(model?)`、`setCompactionEnabled()`、`getBranchSummarySettings()`。 |
| 重试与请求 | `getRetrySettings()`、`getProviderRetrySettings()`、`getHttpIdleTimeoutMs()`、`getTransport()`。 |
| 工具与资源 | `getDefaultTools()`、`getPackages()`、`getExtensionPaths()`、`getSkillPaths()`。 |
| 图片与 shell | `getBlockImages()`、`getImageAutoResize()`、`getShellPath()` 及对应 setter。 |
| 界面 | `getTheme()`、`setTheme()`、TUI、编辑器和滚动条等配置方法。 |

普通 setter 通常修改全局配置；项目级写入使用 `setProjectPackages()`、`setProjectExtensionPaths()` 等显式方法，并非每个字段都有项目 setter。例如项目已指定主题时，`setTheme()` 修改全局主题后，当前有效主题仍可能由项目配置决定。

getter 也不全是简单取字段：`getCompactionSettings(model?)` 的 token 参数按“模型覆盖 → 普通配置 → 内置默认值”选择；`getCacheWarmingMode()` 只读全局配置，因为缓存预热会产生费用。

#### 设计意图

- **区分来源与有效值。** 保留全局和项目配置，才能在合并后仍明确应向哪一层保存；getter 集中处理字段的默认值与读取规则。
- **存储可替换。** SettingsStorage 将读取与修改后写回封装在 `withLock()` 中，文件和内存实现共用配置管理逻辑。
- **减少并发写入覆盖。** setter 先更新内存，再排队保存；写入时加锁读取最新文件，只合入已标记的修改字段，部分嵌套 setter 细化到子键。它不是任意深度的冲突合并，同字段修改仍可能覆盖。
- **配置管理与行为执行分开。** Manager 提供配置，不通用广播变更或自动重建运行组件；某项修改何时生效，取决于调用方何时读取或显式同步。

### 3.5.2 ModelRuntime：模型运行环境

源码：[`model-runtime.ts`](../packages/coding-agent/src/core/model-runtime.ts)。

#### 主要职责

ModelRuntime 是 coding-agent 对底层 pi-ai 的应用层封装，统一组织模型目录、Provider 配置、凭证和实际请求。

它实现 pi-ai 的 `Models` 接口，内部持有 `MutableModels`，通过组合与委托复用模型能力，具体厂商协议仍由 pi-ai 实现。

```text
createAgentSession()
  → 创建或接收 ModelRuntime，查询模型与认证配置
  → 将 modelRuntime.streamSimple 接入 Agent.streamFn

Agent 发起请求
  → ModelRuntime 解析本次认证并准备请求参数
  → Provider.streamSimple()
  → pi-ai 的厂商 API 实现
```

主要职责有四类：

- **组织模型与 Provider。** 组合内置实现、models.json 配置、扩展注册和虚拟模型；查询并刷新模型目录。
- **管理认证。** 提供认证状态查询、请求凭证解析、登录登出和临时 API key。
- **提供请求入口。** 支持对话流与完整回复，也提供图片生成、分类和延迟响应操作。
- **同步运行状态。** 维护可用模型与认证快照，在配置、目录或凭证变化后更新。

它不执行工具循环、不保存会话历史，也不决定上下文压缩策略。会话初始模型的选择主要由 SDK 与模型解析逻辑完成；ModelRuntime 提供模型集合和请求能力。

#### 对外主要方法

**1. 创建、刷新与查询。**

| 方法 | 作用 |
| --- | --- |
| `ModelRuntime.create(options?)` | 准备凭证、模型配置与目录存储，组装 Provider，并按选项执行初始刷新。 |
| `refresh(options?)` | 重新加载模型配置、重组 Provider，刷新目录与可用性；可限定 Provider。 |
| `getProviders()`、`getProvider(id)` | 查询 Provider。 |
| `getModels(providerId?)`、`getModel(providerId, modelId)` | 查询对话模型。 |
| `getModelsOfType()`、`getModelOfType()`、`getAllModels()` | 按类型或跨类型查询模型。 |
| `getAvailable()`、`getAvailableOfType()`、`getAllAvailable()` | 异步查询具备使用条件的模型。 |
| `getAvailableSnapshot()` | 同步读取已有的可用对话模型快照，不执行刷新。 |
| `getError()` | 汇总配置、Provider 组合和可用性刷新相关错误。 |

创建时可用 `credentials`、`modelsStore` 替换存储，`modelsPath: null` 跳过 models.json。`allowModelNetwork` 控制创建阶段是否联网刷新目录，默认不允许；`refreshOnCreate: false` 跳过初始刷新。即使不联网，内置静态目录仍然存在。

模型“在目录中”和“当前可用”是不同概念。可用性主要依据 Provider 的认证条件判断，不保证每个模型的权限、额度或服务状态已经通过实际请求验证。

**2. 认证与凭证。**

| 方法 | 作用 |
| --- | --- |
| `hasConfiguredAuth(providerId)` | 同步读取认证配置快照。 |
| `checkAuth(providerId, options?)` | 异步查询认证状态。 |
| `getAuth(providerId或model, overrides?)` | 解析本次请求需要的认证信息。 |
| `getProviderAuthStatus()`、`isUsingOAuth()`、`isUsingSubscription()` | 查询认证来源和方式。 |
| `login()`、`logout()` | 登录或登出，并同步本地模型与认证状态。 |
| `setRuntimeApiKey()`、`removeRuntimeApiKey()` | 设置或移除内存中的临时 key，不因此写入 auth.json。 |
| `listCredentials()` | 查询凭证元信息。 |
| `settleCredentialWrites()` | 等待已经开始的凭证写入完成或失败，供退出前收尾使用。 |

`hasConfiguredAuth()` 与 `checkAuth()` 回答“是否具备认证条件”，`getAuth()` 则回答“这次请求实际使用什么认证信息”。快照查询不能代替请求时的认证解析。

**3. 发起模型请求。**

| 方法 | 作用 |
| --- | --- |
| `stream()`、`complete()` | 使用 API 特定参数请求对话模型。 |
| `streamSimple()`、`completeSimple()` | 使用统一简化参数请求对话模型；Agent 主路径使用 streamSimple。 |
| `generateImages()`、`classify()` | 图片生成与分类。 |
| `streamDeferred()`、`fetchDeferred()`、`cancelDeferred()` | 获取或取消 Provider 支持的延迟响应。 |

普通物理模型的请求路径是：规范化上下文 → `prepareRequest()` 查找 Provider、解析认证、应用 baseUrl 并合并 headers/env 等参数 → 调用 Provider。`completeSimple()` 等待对应流的 `.result()`，不另实现一套请求逻辑。

这里私有的 `prepareRequest()` 准备认证与传输参数，和 Agent 的同名回调不是一回事；后者是宿主调整模型和上下文的接入点。

**4. 注册 Provider 与虚拟模型。**

| 方法 | 作用 |
| --- | --- |
| `registerProvider(id, config)` | 注册配置形式的扩展 Provider。 |
| `registerNativeProvider(provider)` | 注册完整的 pi-ai Provider 对象。 |
| `unregisterProvider(id)` | 移除扩展注册，仍可能保留内置或文件配置提供的 Provider。 |
| `registerVirtualModel()`、`unregisterVirtualModel()` | 管理具有路由逻辑的虚拟模型。 |
| `resolveModel()`、`getPhysicalModel()` | 将虚拟模型路由为实际物理模型，或查询非虚拟的对话模型。 |

例如会话选中 my-router，本次请求由路由器选择 provider-A/model-X。`resolveModel()` 校验目标属于物理模型且具有认证配置，并限制思考等级符合目标能力；路由状态由调用方保存，不由 Runtime 保存到会话历史。

#### 配套模块分工

| 模块 | 作用及与 Runtime 的关系 |
| --- | --- |
| [`model-config.ts`](../packages/coding-agent/src/core/model-config.ts) | 加载支持注释的 models.json，执行 schema 校验，提供不可变配置快照；不创建可执行 Provider。 |
| [`model-registry.ts`](../packages/coding-agent/src/core/model-registry.ts) | 面向扩展的兼容门面，大部分方法委托 Runtime；同步 getAvailable() 读取已有快照，不是另一套独立注册表。 |
| [`model-resolver.ts`](../packages/coding-agent/src/core/model-resolver.ts) | 解析用户的模型名称、模式、范围和初始选择，处理匹配与歧义；不是虚拟模型的逐请求路由。 |
| [`models-store.ts`](../packages/coding-agent/src/core/models-store.ts) | 实现 pi-ai 的 ModelsStore，提供文件与内存两种动态模型目录缓存；文件实现处理加锁与读取复用。 |
| [`runtime-credentials.ts`](../packages/coding-agent/src/core/runtime-credentials.ts) | 在底层凭证存储上叠加临时 API key，并跟踪正在进行的凭证写入。 |
| [`provider-composer.ts`](../packages/coding-agent/src/core/provider-composer.ts) | 将内置 Provider、文件配置和扩展配置组合为 Runtime 使用的 Provider。 |

三个文件用途不同：`models.json` 是用户编写的模型与 Provider 配置，`models-store.json` 是程序维护的动态目录缓存，`auth.json` 保存认证凭证。

#### 设计意图

- **应用配置与通用模型能力连接。** Runtime 将 coding-agent 的配置、凭证和扩展接入 pi-ai，调用方无需自行组织厂商请求；无额外配置时保留原 Provider 的行为。
- **请求时解析认证。** 会话创建后 token 可能过期，因此请求前重新解析认证与地址、headers 等参数，支持凭证刷新。
- **异步刷新与同步快照并存。** 模型选择和界面可立即读取快照；异步刷新后更新状态，并通过序号避免旧刷新结果覆盖新状态。快照可能暂时滞后。
- **凭证变化需要同步模型状态。** 同一 Provider 的登录、登出和临时 key 操作串行安排；修改凭证后更新目录与认证快照。若凭证已提交但同步失败，以 CredentialSynchronizationError 区分，不能据此认定凭证修改已回滚。
- **退出前等待凭证写入。** OAuth 刷新可能消耗旧 token，宿主应等待已开始的新凭证写入结束，避免中途退出丢失结果；等待结束不代表所有写入成功。

阅读主线可先跟踪 `create() → rebuildProviders() → refresh()` 和 `streamSimple() → prepareRequest() → getAuth() → Provider.streamSimple()`，再研究虚拟模型与并发同步细节。

### 3.5.3 DefaultResourceLoader：资源发现与加载

源码：[`resource-loader.ts`](../packages/coding-agent/src/core/resource-loader.ts)。

DefaultResourceLoader 实现 `ResourceLoader` 接口，为 SDK 和模式宿主提供默认的资源发现与加载规则；调用方也可以提供自己的接口实现。

#### 主要职责

将文件、配置路径、资源包和扩展工厂组织成 AgentSession 可以使用的资源集合，管理以下六类资源：

| 资源 | 加载结果与用途 |
| --- | --- |
| Extensions | 加载扩展工厂并收集注册信息，供 AgentSession 创建 ExtensionRunner，接入工具、命令和事件。 |
| Skills | 技能元数据与路径，用于技能说明及 `/skill:name` 展开。 |
| Prompt templates | 已解析模板，用于 `/模板名` 输入展开。 |
| Themes | 主题对象，供终端界面使用。 |
| 项目上下文文件 | 路径与正文，作为构建系统提示词的材料。 |
| 系统提示词输入 | 自定义系统提示词及追加正文，交给提示词构建逻辑使用。 |

它主要协调其他组件，而非自行实现所有文件解析：

```text
SettingsManager：提供资源配置
  → DefaultPackageManager：解析包、目录与启用的资源路径
  → 分类加载器：加载扩展、技能、模板、主题
  → DefaultResourceLoader：合并、去重，记录来源与诊断
  → AgentSession / 模式宿主：使用加载结果
```

加载扩展会执行扩展工厂，但后续生命周期事件与运行编排由 ExtensionRunner、AgentSession 负责。加载提示词材料也不等于已经构建最终系统提示词，更不意味着立即向模型发送这些内容。

#### 对外主要方法

**1. 构造实例：确定加载策略。**

`new DefaultResourceLoader(options)` 保存策略、准备依赖并初始化空结果，不执行完整资源加载。

主要选项如下：

| 选项组 | 代表参数 | 作用 |
| --- | --- | --- |
| 基础环境 | `cwd`、`agentDir`、`settingsManager`、`eventBus` | 确定加载环境与共享依赖。 |
| 显式资源 | `additionalExtensionPaths`、`additionalSkillPaths`、`extensionFactories` 等 | 指定额外路径，或直接提供扩展工厂。 |
| 发现开关 | `noExtensions`、`noSkills`、`noPromptTemplates`、`noThemes`、`noContextFiles` | 控制默认资源发现或加载，具体规则按资源类别区分。 |
| 结果覆盖 | `extensionsOverride`、`skillsOverride`、`agentsFilesOverride` 等 | 对默认加载结果进行替换或调整。 |

`noSkills`、`noExtensions` 等不应统一理解为禁止任何该类资源；显式路径、内联工厂或结果覆盖仍可能提供资源。

**2. `reload()`：执行完整加载。**

```text
必要时清除扩展加载缓存
  → 可选的项目信任预加载与决策
  → 重新加载设置
  → 解析资源包、默认资源和显式路径
  → 加载最终扩展集合
  → 加载技能、模板和主题
  → 加载上下文文件、系统提示词与追加正文
  → 保存结果、来源信息和诊断
```

SDK 的约定是：未传入 ResourceLoader 时，`createAgentSession()` 创建默认实例并调用 reload；显式传入时，SDK 不自动调用 reload，调用方需要先准备好加载结果。

**3. 各类 getter：读取当前加载结果。**

| 方法 | 返回内容 |
| --- | --- |
| `getExtensions()` | 扩展集合、加载错误、警告与扩展运行时。 |
| `getSkills()`、`getPrompts()`、`getThemes()` | 对应资源集合与诊断。 |
| `getAgentsFiles()` | 上下文文件路径与正文。 |
| `getSystemPrompt()`、`getAppendSystemPrompt()` | 自定义系统提示词与追加正文列表。 |
| `getSystemPromptSource()`、`getAppendSystemPromptSources()` | 提示词输入对应的文件来源，如果存在。 |

getter 不会每次重新扫描文件。资源集合通常直接引用内部结果，不是深拷贝，应作为加载结果读取。

**4. `extendResources()`：补充扩展发现的资源。**

接受带来源元数据的技能、模板和主题路径，合并去重后重新加载受影响的类别，不用于追加扩展代码。典型调用链是：

```text
AgentSession.bindExtensions()
  → session_start
  → resources_discover：扩展返回额外资源路径
  → resourceLoader.extendResources()
  → AgentSession 重建系统提示词
```

它与完整 reload 不同：下一次完整加载会重建资源集合，需要扩展再次参与发现。

**5. `loadProjectTrustExtensions()`：信任决策前预加载。**

这是类额外公开的方法，不属于基础 ResourceLoader 接口。它先将项目设置视为不受信任，再加载允许的用户/全局、临时 CLI 扩展与内联工厂，供外层进行信任决策；内置扩展延后到正式阶段。

reload 只有收到 `resolveProjectTrust` 回调才执行这套预加载流程。它按信任范围限制来源，不是按是否声明 project_trust 处理器筛选扩展；加载器也不自行提供确认界面。

#### 设计意图

- **隔离资源来源与会话执行。** 用户目录、项目目录、资源包、显式路径和扩展发现的资源先组织成统一结果，AgentSession 无需分别处理每种来源。SDK 可通过替换 ResourceLoader 改变整套发现机制。
- **区分发现、加载与使用。** 包管理器解析路径，分类加载器生成资源，Session 和模式宿主消费结果；不必在每次模型请求时重新扫描和解析。
- **明确顺序与冲突。** 路径去重保留首次出现者；模板和主题按名称保留先出现者并记录诊断。扩展另有 replaceable 替换规则，其他冲突也可能记录为错误，不能统一理解为后加载者覆盖先加载者。
- **保留资源来源。** SourceInfo 记录用户、项目、包或临时扩展等来源，供诊断与展示使用，而不只是返回一组无来源的对象。
- **信任分阶段处理。** 项目扩展是会执行的代码，不能先全部加载再询问信任；预加载结果在正式阶段尽量复用。内置扩展延后加载，以便项目设置决定是否启用，避免提前执行后无法撤销初始化。

不同上下文材料采用不同规则：上下文文件按全局、祖先目录到当前目录组织，每个目录按候选文件名顺序选择一个文件；自动发现 SYSTEM.md、APPEND_SYSTEM.md 时则优先选择可信项目的 `.pi/` 文件，否则回退到用户目录。显式提示词输入还可为文件或正文，因此不能笼统说项目资源总是覆盖全局资源。

阅读主线可先跟踪 `constructor → reload → getXxx`，再看 `extendResources` 与 AgentSession 的 resources_discover 接线；包安装、主题解析与诊断细节按需深入。

### 3.5.4 SessionManager：会话记录与上下文重建

源码：[`session-manager.ts`](../packages/coding-agent/src/core/session-manager.ts)。

本节用“上下文重建”描述根据记录生成消息的过程；源码中的 Project/Projection 表示记录在本次上下文中的表现，不代表修改原始历史。

#### 主要职责与边界

SessionManager 保存会话记录树，管理当前分支位置，并从记录重建后续执行所需的上下文。

它提供**文件持久化**和**内存**两种模式，也支持会话发现、恢复和派生。

```text
全部记录：消息、状态变化、摘要结果、编辑等
  → 当前分支：沿 parentId 从根到当前位置的路径
  → 重建上下文：按压缩和编辑规则选择、转换消息
```

它不调用模型、不执行工具，不决定何时压缩或生成摘要，也不自动调整 Agent 的运行配置。

例如 appendCompaction 接收已经生成的摘要，build 方法负责使用该摘要重建消息，而非再次执行摘要请求。

#### 核心数据结构与存储模型

`FileEntry = SessionHeader | SessionEntry`。

持久化时，每个 `FileEntry` 序列化为 JSONL 文件中的一行；加载后按记录顺序存入 `SessionManager.fileEntries`。

Header 保存会话 ID、版本、cwd 和可选的来源会话，SessionEntry 保存树节点。

| SessionEntry 类别 | 含义与上下文用途 |
| --- | --- |
| `message` | 普通运行时消息，包括 system、user、assistant、toolResult 等。 |
| `model_change`、`thinking_level_change` | 记录选择变化，恢复模型与思考等级，不直接生成消息。 |
| `compaction`、`branch_summary` | 保存已生成的摘要；重建时转换为摘要消息。压缩记录还可保存系统提示词与工具状态快照。 |
| `context_edit` | 指定早先记录在上下文中的正文替换或省略规则。 |
| `custom` | 扩展状态，不直接进入模型上下文。 |
| `custom_message` | 扩展注入的上下文消息；display 控制展示，不决定是否进入上下文。 |
| `usage`、`label`、`session_info` | 用量、标签、会话名称等，不直接生成模型消息。 |

`SessionManager`内部主要字段的分工：

| 字段 | 作用 |
| --- | --- |
| `sessionFile` | 持久化文件路径；有路径不等于文件已经创建。 |
| **`fileEntries`** | 含 Header 的全部记录，**所有分支混合按追加顺序存放**。 |
| `byId` | 非 Header 节点的 ID 索引，供父节点查找等操作使用。 |
| `parentId` | 每条 SessionEntry 的父节点 ID，表达树关系。 |
| `leafId` | 当前选择的位置；可以指向已有子节点的历史节点，并不要求是树的末端。 |

例如列表的追加顺序与分支路径不同：

```text
fileEntries：[Header, U1, A1, U2, A2, U3, A3]

parentId 表达的树：
U1 → A1 ─┬→ U2 → A2
         └→ U3 → A3

leafId = A3 时，当前路径：[U1, A1, U3, A3]
```

存储没有按分支拆成多个列表，但 parentId 已保存分支关系；使用时沿父指针取路径，而不是截取文件中的连续区间。

#### 对外主要方法

**一、创建、打开与发现**

| 方法 | 作用 |
| --- | --- |
| `SessionManager.create(cwd, sessionDir?, options?)` | 创建启用持久化的新会话。 |
| `SessionManager.open(path, sessionDir?, cwdOverride?)` | 加载指定文件，恢复记录和索引。 |
| `SessionManager.continueRecent(cwd, sessionDir?)` | 打开最近会话，没有则新建。 |
| `SessionManager.inMemory(cwd?, options?, entries?)` | 创建不写文件的会话，可从外部记录初始化。 |
| `SessionManager.forkFrom(sourcePath, targetCwd, ...)` | 复制源会话全部非 Header 记录，在目标 cwd 创建新会话。 |
| `SessionManager.findById()`、`list()`、`listAll()` | 查找或列出会话信息。 |
| 实例 `newSession()`、`setSessionFile()` | 重置实例管理的会话，或切换记录文件。 |

这些是记录层操作，不自动重建模型服务、资源加载器或界面订阅；完整宿主中的会话替换由 AgentSessionRuntime 协调。

**二、追加记录**

| 方法 | 作用 |
| --- | --- |
| `appendMessage()` | 追加消息。 |
| `appendModelChange()`、`appendThinkingLevelChange()` | 记录模型与思考等级选择。 |
| `appendCompaction()` | 记录摘要、保留起点及当前系统状态。 |
| `appendCustomEntry()`、`appendCustomMessageEntry()` | 分别保存扩展状态和参与上下文的扩展消息。 |
| `appendContextEdit()` | 为活动分支上的早先消息追加编辑规则，不原地修改目标。 |
| `appendUsage()`、`appendSessionInfo()`、`appendLabelChange()` | 保存用量、名称和标签。 |

追加的共同路径是：创建 ID 并令 parentId 指向当前 leaf → 加入 fileEntries 和 byId → 更新 leaf → 按持久化规则写入。

记录、索引与位置立即更新，不是所有操作都等到 build 时执行。

**三、查询记录与结构**

| 方法 | 作用 |
| --- | --- |
| `getHeader()`、`getSessionId()`、`getSessionFile()`、`getCwd()` 等 | 读取会话基本信息。 |
| `getEntries()`、`getEntryCount()` | 全部非 Header 记录或数量，包含其他分支。 |
| `getEntry(id)`、`getChildren(id)` | 查询节点与直接子节点。 |
| `getLeafId()`、`getLeafEntry()` | 查询当前位置。 |
| `getBranch(fromId?)` | 返回从根到指定节点或当前 leaf 的完整路径。 |
| `getTree()` | 生成带 children 和标签的树形展示结构，详见后文。 |
| `getSessionName()`、`getLabel()` | 读取名称或标签。 |

getEntries 创建新数组，但 entry 对象仍共享；应通过追加接口改变记录语义，而非修改查询结果。

**四、分支导航与派生**

| 方法 | 行为 |
| --- | --- |
| `branch(id)` | 只将 leaf 移到已有节点，下一次追加形成它的新子节点，不删除任何分支。 |
| `resetLeaf()` | 将位置移到所有记录之前，下一次追加创建新根。 |
| `branchWithSummary()` | 移动位置，并追加已提供正文的分支摘要。 |
| `createBranchedSession(id)` | 提取根到指定节点的一条路径，整理标签和父子关系，形成新会话，并让当前实例管理它。 |
| 静态 `forkFrom()` | 复制整个源会话的记录树，返回新的 Manager；不是只提取一条路径。 |

单独 branch 不写入位置切换记录。

重新加载文件时，leaf 默认恢复为最后一条 entry；后续追加才通过新记录的 parentId 将选定路径体现在文件里。

**五、上下文重建接口** 

类中的 `buildContextEntries`、`buildSessionProjection` 和 `buildSessionContext` 传入当前实例的数据；

主要算法在文件级函数中实现，下面分别说明输入与输出。

#### 上下文重建的核心流程

除单条记录转换外，几个文件级构建函数共用以下输入：

| 参数 | 含义 |
| --- | --- |
| `entries: SessionEntry[]` | 全部非 Header 记录，可包含多个分支；实例方法传入 getEntries() 的结果，不是直接传含 Header 的 fileEntries。 |
| `leafId?: string \| null` | 路径终点；null 明确表示空路径，省略时采用最后一条记录。当前实现找不到指定 ID 时也回退到最后一条记录。 |
| `byId?: Map<string, SessionEntry>` | 可选的节点索引；未提供时根据 entries 建立，实例方法复用 this.byId。 |

**（1）`buildSessionPath()`：全部记录 → 当前分支路径**

```ts
function buildSessionPath(
    entries: SessionEntry[],
    leafId?: string | null,
    byId?: Map<string, SessionEntry>,
): SessionEntry[]
```

确定终点后，沿 parentId 逐个查找父节点，收集“终点到根”的记录，再反转为“根到终点”。空路径返回空数组；父节点不存在时也停止回溯。

函数不修改记录、不做压缩和编辑，只确定选中的分支。

它将文件追加顺序与对话关系分开，使分支导航只需移动 leaf，下一次使用时再重建路径。

**（2）`buildContextEntries()`：全部记录 → 压缩后参与重建的记录**

```ts
export function buildContextEntries(
    entries: SessionEntry[],
    leafId?: string | null,
    byId?: Map<string, SessionEntry>,
): SessionEntry[]
```

先调用 `buildSessionPath`，再取路径上最新的 compaction。没有压缩则返回整条路径；有压缩则输出：

```text
最新 compaction
  + 从 firstKeptEntryId 开始、到 compaction 之前的保留记录
  + compaction 之后的全部记录
```

最新 compaction 被放在结果首部，提供摘要与系统状态基线；压缩前保留区间中的普通 system 消息被排除，避免重复应用旧状态。firstKeptEntryId 指向 compaction 自身时，不保留它之前的记录。

输出仍是 `SessionEntry[]`，可以包含状态、编辑和展示记录。设计上先决定范围，再由后续函数解释记录的消息贡献；旧历史仍保存在原集合中。

**（3）`projectContextEntry()`：单条记录 + 已选定编辑 → 消息数组**

```ts
export function projectContextEntry(
    entry: SessionEntry,
    edit: ContextEditEntry | undefined,
): AgentMessage[]
```

entry 是一条已选中的源记录，edit 是外层为它选择的编辑，不由此函数搜索。

先通过 `sessionEntryToContextMessages` 转换基础消息，再应用编辑：无 edit 则保留；replacement 为 null 则返回空数组；有替换内容则对 user、assistant、toolResult、custom 替换 content，保留其他字段。

assistant/toolResult 的字符串替换归一化为文本块数组。

| 输入记录 | 无编辑时的消息贡献 |
| --- | --- |
| message | 原消息，必要时修复缺失 content 的旧数据格式。 |
| custom_message | custom 消息。 |
| 有正文的 branch_summary | branchSummary 消息。 |
| compaction | 可选的 system 快照，加上 compactionSummary。 |
| custom、模型变化、标签、编辑等 | 空数组。 |

它只计算记录在上下文中的表现，不修改原记录。一条 entry 可贡献零条、一条或多条消息。

**（4）`buildSessionProjection()`：全部记录 → 带源对应关系的上下文**

```ts
export function buildSessionProjection(
    entries: SessionEntry[],
    leafId?: string | null,
    byId?: Map<string, SessionEntry>,
): SessionProjection
```

输出结构为：

```ts
interface SessionProjection {
    entries: { sourceEntry: SessionEntry; messages: AgentMessage[] }[];
    messages: AgentMessage[];
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
}
```

处理分为五步：

1. 从完整分支恢复模型与思考等级。模型变化和 assistant 消息都可更新模型，思考等级变化更新等级，后出现者生效；默认值为 null 和 off。
2. 调用 `buildContextEntries`，选择压缩后记录范围。
3. 从选中记录收集 context_edit，按 targetId 建 Map，同一目标后出现的编辑生效。不是扫描所有分支或所有历史编辑。
4. 为每条记录保留 sourceEntry，并通过 `projectContextEntry` 计算消息。若保留范围跨过旧 compaction，旧记录仍在来源明细中，但不贡献摘要或系统快照，只有首部最新压缩记录贡献这些消息。
5. 将各项 messages 展开，形成完整消息列表。

输入 entries 是完整原始记录集合，输出 entries 是选中记录及其消息贡献，含义不同；输出 entries 与 messages **不保证等长**。编辑记录可能贡献零条消息，压缩记录可能贡献两条。

设计上，状态恢复使用完整分支，消息选择使用压缩后的范围，避免早先的模型或等级设置因消息压缩而丢失；来源明细则让上层能追溯修改后的消息属于哪条记录。这里恢复的是记录层状态，虚拟模型选择等会话语义仍由外层专门处理。

**（5）`buildSessionContext()`：全部记录 → 简化上下文**

```ts
export function buildSessionContext(
    entries: SessionEntry[],
    leafId?: string | null,
    byId?: Map<string, SessionEntry>,
): SessionContext
```

调用 `buildSessionProjection`，仅返回 messages、thinkingLevel 和 model，省去来源明细，不另写重建算法。

输出 messages 仍是 `AgentMessage[]`，可包含摘要和自定义消息，后续还需 convertToLlm 与 Provider 适配才能成为实际请求。

**调用关系与贯穿示例**

```text
buildSessionContext
  └─ buildSessionProjection
       ├─ buildSessionPath → 完整分支 → 恢复模型与等级
       ├─ buildContextEntries → 压缩后记录范围
       ├─ 收集当前范围内的最新编辑
       ├─ projectContextEntry → 每条源记录的消息贡献
       └─ 保留来源明细，并展开为完整消息列表
```

不是五个函数依次串联：`buildSessionProjection` 是协调者，`buildSessionContext` 简化其结果。

```text
追加顺序：[Header, S0, T, U1, A1, U2, A2, U3, A3, C, E, U4]

树关系：
S0 → T(high) → U1 → A1 ─┬→ U2 → A2
                       └→ U3 → A3 → C → E → U4

C：摘要正文，firstKeptEntryId = U3，systemMessage = 当前系统状态快照
E：targetId = U3，replacement.content = 修改后的问题
当前 leaf = U4
```

| 阶段 | 结果 |
| --- | --- |
| `buildSessionPath` | `[S0, T, U1, A1, U3, A3, C, E, U4]`，排除另一分支 U2/A2。 |
| 完整分支状态恢复 | 等级为 high；模型按该路径上的模型变化或 assistant 记录恢复。 |
| `buildContextEntries` | `[C, U3, A3, E, U4]`，以 C 为压缩后的新基线。 |
| 收集编辑并转换 | C 贡献 system 快照和摘要；U3 使用 E 的正文；E 自身不生成消息。 |
| `buildSessionProjection` | 消息为 `[system快照, 摘要, 修改后的U3, A3, U4]`，另保留五条来源明细；E 对应空消息数组。 |
| `buildSessionContext` | 返回同一消息列表、模型与等级，省略来源明细。 |

这个例子中两组数组恰好都是五项，不代表总是等长：没有 E 时，四条源记录可以贡献五条消息。原始 U3 和另一分支均仍保存在 fileEntries。

#### getTree 与内部会话管理的区别

getTree 将全部非 Header 记录组织成 `{ entry, children, label, labelTimestamp }` 节点，连接父子关系并按时间排序子节点，返回根节点数组。

它不只包含消息节点，也包含其他操作与状态记录；原始 entry 仍共享，不修改 fileEntries。

当前直接用于 InteractiveMode 的树形选择和 RPC get_tree 查询，可为用户选择跳转目标提供数据，但不执行跳转。

branch 更新 leaf，getBranch/buildSessionPath 沿父指针回溯，内部上下文重建不依赖这份 children 展示结构。

#### 设计思路与易混淆点

- **保留历史，按选定路径使用。** 所有分支追加到同一列表，通过 parentId 表达关系；导航移动位置而非删除旧对话，使用时再提取当前路径。
- **记录不全是待执行指令。** 消息和摘要包含已产生的结果，编辑记录包含解释规则，模型变化包含状态。追加立即更新索引、位置并按规则写入，不应概括为所有行为延迟到 build 执行。
- **压缩分成摘要生成与上下文选择。** 上层先生成摘要，appendCompaction 保存结果及系统状态；build 方法使用它们省略旧消息，不调用模型，也不删除原始历史。
- **编辑只改变上下文内容。** context_edit 追加在当前分支上，重建时替换正文或省略目标，不原地修改原消息，也不会自动撤销工具副作用。
- **正常新会话延迟首次落盘。** 只有初始化记录时留在内存，出现 user/assistant 消息后首次写入已有记录，随后追加写入，避免空会话文件，也保留未完成首轮的用户问题。isPersisted 表示启用持久化，不保证文件已创建。
- **记录保存不等于执行恢复。** 追加写入失败时撤销本次内存追加并恢复 leaf，避免后续引用未保存父节点；这不构成数据库事务或工具副作用恢复保证。正常追加不改旧记录，但迁移等路径仍会重写文件。

与旧版 v0.80.3 Harness 的 Session 相同，核心思路都是追加式记录树、按路径重建上下文，旧版 appendCompaction 也接收已生成摘要，并非把摘要生成延迟到 build。旧版 Session 委托 SessionStorage，当前 SessionManager 自身包含文件、索引和树管理；这种相似性说明设计思路一致，不据此断定具体迁移来源。

#### 补充专题：Label 是节点书签，LabelEntry 是标签修改记录

Label 为会话树中的某个节点提供书签名称，方便识别、搜索和导航。

例如给某条 assistant 消息标记“方案确定”，给另一条标记“实现完成”。

它不是模型消息正文，也不是分支名称或整个会话的名称。

```text
U1 → A1 → U2 → A2
     ↑         ↑
  “方案确定”  “实现完成”
```

树形界面将标签显示在目标节点旁，支持标签编辑、搜索与只显示带标签节点；扩展也可以通过 `setLabel(entryId, label)` 设置标签。

`SessionManager` 通过 `appendLabelChange(targetId, label)` 保存这次修改：

```ts
{
    type: "label",
    id: "L1",
    parentId: "A2",
    targetId: "A1",
    label: "方案确定",
    timestamp: "..."
}
```

| 字段或对象 | 含义 |
| --- | --- |
| `parentId` | 本次修改记录位于会话树的哪里；追加时指向当前 leaf。 |
| `targetId` | 标签实际贴在哪个节点上，不要求等于当前 leaf。 |
| `LabelEntry` | 一次标签设置、改名或清除的历史记录，不直接改写目标 entry。 |
| `labelsById` | 从全部标签记录计算出的“目标 ID → 当前标签”查询表。 |
| `labelTimestampsById` | 当前标签最近一次设置时的时间，供界面按需展示。 |

例如依次追加“A1 → 方案确定”“A1 → 最终方案”，历史中保留两条 LabelEntry，但 `getLabel("A1")` 返回“最终方案”。空字符串或 undefined 表示清除标签，查询表中删除对应项，历史记录仍保留。

加载时 `_buildIndex()` 按追加顺序重建标签索引；运行中 appendLabelChange 在追加成功后立即更新索引。getTree 将索引中的当前标签附到目标树节点，界面无需每次绘制都扫描修改历史。

标签不生成模型上下文消息，也不会把“方案确定”自动发送给模型。但 LabelEntry 本身是实际树节点，追加它会移动 leaf，后续消息可能以它为父节点：

```text
U1 → A1 → A2 → L1 → U3
     ↑          │
     └── targetId
```

因此提取分支路径时不能随意丢弃标签节点；转换为上下文消息时让它贡献空数组即可。若确实要从新会话路径中去掉标签记录，就必须重新连接父子关系。

#### 补充专题：记录在树上，不代表所有状态都按当前分支恢复

`SessionManager` 对不同状态采用不同的读取范围。

关键不只在于 entry 位于哪条分支，还在于使用者遍历哪些记录、怎样解释它们。

| 状态或内容 | 读取范围与解释规则 |
| --- | --- |
| 模型与思考等级 | buildSessionProjection 从根到当前 leaf 的完整路径恢复，不因消息压缩而丢失早先设置。 |
| 上下文消息、摘要 | 沿当前路径，进一步应用最新压缩记录的保留规则。 |
| context_edit | 从当前压缩后记录范围收集，同一目标最后出现的编辑生效；其他分支的编辑不参与。 |
| 节点标签 | `_buildIndex()` 遍历全部 fileEntries 建立标签索引；运行时追加标签也直接更新该索引。 |
| 会话名称 | getSessionName 从全部 fileEntries 末尾向前寻找最新 session_info，空名称表示清除。 |
| 扩展自定义状态 | 由扩展决定；读取 getEntries 和 getBranch 会得到不同范围，SessionManager 不统一规定。 |

例如在分支 A 上给共享节点设置标签，并添加一条上下文编辑，再切到不包含该编辑记录的分支 B：

```text
节点标签：仍可通过全会话标签索引读取
正文编辑：不在 B 的有效路径中，不影响 B 的上下文
会话名称：仍采用全会话最新名称，不自动回滚
```

因此，“切回历史位置”主要改变后续上下文与追加位置，并不等于将整个 Manager 的所有状态回滚到那个时刻。标签和名称属于当前实现中按全会话记录解释的展示状态，不是按分支自动隔离的状态。

#### 补充专题：createBranchedSession 不只是复制一条路径

`createBranchedSession(leafId)` 将根到指定节点的路径提取成新会话，并让当前 Manager 管理这个新会话。

输入为源树中的节点 ID；持久化模式返回新文件路径，内存模式返回 undefined。

源会话文件不被这次提取覆盖。

其处理过程为：

1. 通过 getBranch(leafId) 取得完整路径；目标不存在时抛错。
2. 去掉路径上的旧 LabelEntry，为保留记录重新连接 parentId；普通保留记录沿用原 ID。
3. 若 compaction.firstKeptEntryId 指向被去掉的标签节点，将该保留边界映射到标签之后的下一条保留记录；指向 compaction 自身的“不保留前文”语义保持不变。
4. 创建新会话 ID 与 Header，保留 cwd；持久化模式用 parentSession 记录源文件路径。
5. 从当前全会话标签索引中筛出目标仍在新路径上的标签，生成新 LabelEntry，保留标签最近修改时间，并接到新路径末尾。
6. 替换当前实例的 fileEntries、会话 ID 等，重建索引；持久化模式已有 user/assistant 消息时写出新文件，否则继续延迟首次落盘。

为什么不能简单过滤或复制？例如源路径包含：

```text
U1 → A1 → L1 → U2 → A2
     ↑      │
     └─ targetId
```

删除 L1 后，如果保留 U2.parentId = L1，U2 就成为找不到父节点的孤立记录。因此需要重新连接为：

```text
U1 → A1 → U2 → A2 → L2
     ↑                │
     └──── targetId ──┘
```

L2 是根据当前标签索引重新生成的记录，不是原封不动保留 L1。如果标签后来被改名或清除，新会话携带的是当前有效标签，而不是所选路径终点时的历史标签；即使最后一次标签修改发生在其他分支，只要目标在保留路径上，也可能被带入。

压缩边界也需要同样维护。例如 C.firstKeptEntryId 原先指向 L1，过滤 L1 后应改为 U2，避免新上下文找不到保留起点。

该方法生成的是经过整理的单路径新会话，不是原文件的连续切片，也不是无副作用的导出：当前实例会切换到新会话。

相比之下，branch 只移动原会话的 leaf，静态 forkFrom 则复制源会话的全部记录树并返回另一个 Manager。

#### 补充专题：存储抽象与数据库接入边界

当前 pi-coding-agent 以本地 JSONL 文件作为内置会话持久化方案，另提供内存模式，没有可直接替换为 PG、Redis 等后端的 SessionStorage 接口。

与旧版 Harness 的结构区别是：

```text
v0.80.3 Harness：
Session → SessionStorage 接口 → JSONL / 内存实现

当前 pi-coding-agent：
AgentSession → 具体 SessionManager
                ├─ 文件读写与会话发现
                ├─ 记录树与索引
                └─ 上下文重建
```

SDK 的 `sessionManager` 参数是具体的 `SessionManager` 类型；该类构造函数私有，没有 storage 注入参数，文件路径、同步读写及目录发现直接实现在类中。

传入一个 `SessionManager` 实例只是选择会话对象，不等于注入可替换的持久化后端。

数据库接入需要区分两个目标：

| 目标 | 当前可行方式与边界 |
| --- | --- |
| 应用自行保存会话到数据库 | 可以从数据库读取 FileEntry 列表，通过 `SessionManager.inMemory(cwd, options, entries)` 初始化，再由应用自行保存记录与当前位置。保存时机、失败处理和一致性需要应用负责。 |
| 数据库作为原生会话存储后端 | 当前没有现成替换点，需要调整 SessionManager 与调用方的依赖边界，处理异步数据库写入的完成语义，并重新考虑依赖文件路径的会话发现等能力。 |

第一种属于应用层外部持久化，不是原生数据库后端。仅订阅消息事件也不保证覆盖标签、上下文编辑、模型变化等全部记录；若要恢复未追加新记录前的分支导航位置，还需处理 leafId 的单独保存与恢复。

因此能从源码确认的是：当前实现没有保留旧版 SessionStorage 的存储可替换性，而是将会话语义与本地存储放在同一个具体实现中。不能进一步推断项目以后不准备支持其他存储；这是长期方向还是当前简化，需要设计文档或维护者说明。

### 3.5.5 System Prompt：系统提示词的构建与更新

源码：[`system-prompt.ts`](../packages/coding-agent/src/core/system-prompt.ts)。

本文件主要构建提示词、渲染文本和计算分段变化；文件发现与读取由 ResourceLoader 完成，不在这里加载 `SYSTEM.md` 或 `AGENTS.md`。

#### 职责边界与主入口

```text
ResourceLoader.reload()
  → 读取自定义提示词、追加正文、项目上下文和技能信息
AgentSession._rebuildSystemPrompt()
  → 收集资源、工具说明与 cwd，保存为构建选项
system-prompt.ts
  → 构建有序分段、完整文本或分段变化补丁
```

需要完整字符串时，文件级入口是 `buildSystemPrompt()`；需要结构化提示词时，核心入口是 `buildSystemPromptSections()`。

`AgentSession` 正常执行主要使用后者并计算差量，而不是每次把完整文本追加到历史。

当前包的 `src/index.ts` 没有将这些函数作为公开 SDK API 导出。

#### 构建选项与各函数的作用

输入 `BuildSystemPromptOptions` 描述本次构建所需材料：

| 字段 | 作用 |
| --- | --- |
| `customPrompt` | 自定义前置提示词，替换默认身份、工具说明、规则与文档指引部分。 |
| `forceSystemPrompt` | 强制使用的完整文本，不再自动拼接其他分段。 |
| `selectedTools`、`hiddenTools` | 活动工具与本次隐藏声明的工具。 |
| `toolSnippets`、`toolGuidelines` | 工具简短说明与使用规则。 |
| `promptGuidelines` | 额外规则。 |
| `appendSystemPrompt` | 在项目上下文、技能和 cwd 前追加的正文。 |
| `contextFiles`、`skills` | 已加载的上下文文件和技能，不在本文件重新读取。 |
| `cwd`、`sections` | 工作目录与调用方自定义分段。 |

| 函数 | 输入 → 输出 | 作用 |
| --- | --- | --- |
| `normalizeBuildSystemPromptOptions()` | 构建选项 → 补齐字段的选项 | 为未提供的集合填入空数组、空对象等，复制可编辑的数据，供扩展调整；默认 selectedTools 为 read/bash/edit/write。 |
| `buildSystemPromptSections()` | 构建选项 → `SystemPromptSections` | 组织有序分段，核心组装算法。 |
| `buildSystemPromptState()` | 构建选项 → `{ content, sections? }` | 在完整强制文本与结构化分段之间选择。 |
| `buildSystemPrompt()` | 构建选项 → 字符串 | 调用 buildSystemPromptState，再用 pi-ai 的 getSystemMessageText 渲染完整正文。 |
| `diffSystemPromptSections()` | 旧分段、新分段 → 补丁或 undefined | 比较分段文本，表示新增、修改和删除。 |
| 内部 `renderProjectContext()` | 文件路径与正文列表 → 字符串 | 按输入顺序包装项目指令。 |
| 内部 `buildRules()` | 可见工具、工具规则、额外规则 → 字符串 | 组织规则，trim、跳过空值并去重。 |

#### 提示词材料的发现与读取

默认用户目录通常是 `~/.pi/agent/`，项目目录为 `<cwd>/.pi/`；自定义 agentDir 时使用相应目录。

| 材料 | ResourceLoader 的选择规则 |
| --- | --- |
| 自定义系统提示词 | 显式 systemPrompt 优先，可为正文或文件路径；未提供时先查可信项目的 `.pi/SYSTEM.md`，再查用户目录的 `SYSTEM.md`。 |
| 追加正文 | 显式 appendSystemPrompt 列表优先；未提供时先查可信项目的 `.pi/APPEND_SYSTEM.md`，再查用户目录的 `APPEND_SYSTEM.md`。 |
| 项目上下文 | 由上下文文件发现逻辑提供有序列表，交给构建器逐个包装。 |
| 技能 | 由技能加载器提供元数据与路径，构建时生成可用技能说明。 |

`SYSTEM.md` 和 `APPEND_SYSTEM.md` 都是可选文件，Pi 不默认生成，需要用户或项目主动提供。

两处 `SYSTEM.md` 都没有时，自定义提示词为 undefined，使用代码中的默认部分；自动发现追加文件时也只选择项目或用户的一份，不自动拼接两份。显式多份追加正文由 AgentSession 用空行连接后交给构建器。

因此“资源层合并”是选择材料，“构建层合并”是组织材料，两者需要分开理解。

#### 系统提示词的组装顺序

**一、确定默认部分或自定义前置部分。**

没有非空 customPrompt 时，构建四个代码中定义的默认分段：

```text
preamble：编码助手身份与任务
tools：工具简短说明
rules：工具使用规则及固定行为要求
docs：Pi 文档、示例路径与阅读指引
```

tools 只列出 selectedTools 中未被 hiddenTools 隐藏、且具有 toolSnippets 的工具，随后附加可能存在其他工具的说明。

这是提示词中的简短列表，不是完整工具参数 schema，后者通过工具声明路径进入请求。

rules 依次汇总：根据 bash/PowerShell 与搜索工具组合生成的文件操作提示 → 各可见工具的规则 → promptGuidelines → 固定的简洁回答、清晰展示路径规则。trim 后按文本去重，保留首次出现者。

有非空 customPrompt 时，仅令 preamble 为自定义正文，跳过默认 tools、rules、docs；后面的材料仍继续加入。因此 `SYSTEM.md` 替换的是默认前置部分，不等于替换最终完整提示词。想保留默认部分并补充要求，可使用 `APPEND_SYSTEM.md`。

**二、追加其他材料。**

| 分段 | 条件与内容 |
| --- | --- |
| `addendum` | appendSystemPrompt 非空时添加。 |
| `project_context` | 有 contextFiles 时，按输入顺序包装路径与正文，不在这里做语义合并或去重。 |
| `skills` | 有可用的 read/bash 读取方式，且技能格式化结果非空时添加。 |
| `cwd` | 始终添加，反斜杠转换为正斜杠。 |
| 自定义 sections | 最后应用，非空同名内容覆盖已有分段，新的名字追加。 |

项目上下文的格式大致为：

```xml
<project_context>
Project-specific instructions and guidelines:

<project_instructions path="/project/AGENTS.md">
文件正文
</project_instructions>
</project_context>
```

skills 分段列出技能名称、描述、文件位置和按需读取说明，不展开全部 SKILL.md 正文；disableModelInvocation 技能不列入。若 read/bash 活动但声明被隐藏，仍生成不点名工具的间接读取提示；两者均不活动则不生成技能分段。

自定义分段名必须匹配 `^[a-z][a-z0-9_-]*$`，不能为 preamble。空内容被忽略，不表示删除默认分段。覆盖已有分段时沿用其位置，新分段追加到末尾。

**三、包装分段并渲染文本。**

preamble 保持普通正文，其他分段包装为同名标签。正常状态为 `{ content: "", sections: ... }`，`buildSystemPrompt` 用空行连接分段得到完整文本。

`forceSystemPrompt` 不为 undefined 时，`buildSystemPromptState` 直接返回 `{ content: forceSystemPrompt }`，不构建其他分段，空字符串也是有效的强制替换。区别是：`customPrompt` 替换默认前置部分；`forceSystemPrompt` 指定完整正文。

#### 分段变化、历史记录与请求文本

普通执行路径先构建目标分段，再与历史 system 消息重放出的当前分段比较：

```text
历史重放出的当前 sections + 本次目标 sections
  → diffSystemPromptSections(previous, current)
  → 仅有变化时生成 system 消息补丁
```

| 比较结果 | 补丁内容 |
| --- | --- |
| 新增或正文变化 | `{ 分段名: 新正文 }`。 |
| 旧分段在新结果中消失 | `{ 分段名: null }`。 |
| 全部相同 | undefined，不追加提示词分段补丁。 |

重放时按名称替换或删除分段，而非反复累加相同正文。

工具增删另由 Agent 循环准备声明变化，不能把提示词中的 tools 分段与工具声明混为一谈。

扩展 before_agent_start 可以修改构建选项，也可以返回完整 systemPrompt，后者成为 forceSystemPrompt。

AgentSession 正常记录路径仍计算结构化分段补丁；专门的请求转换再将强制正文放到请求首条 system 消息，保留当前工具声明，并移除请求中的其他 system 消息。它改变本次请求文本，不直接把完整强制正文写入历史。

设计上的关键是将材料读取、结构化组装、完整文本渲染和历史差量更新分开：既能保留可重建的提示词状态，也能在运行期间更新部分内容或采用扩展指定的完整文本。



<a id="agent-session-details"></a>

### 3.5.6 AgentSession：会话编排与输入边界

源码：[`agent-session.ts`](../packages/coding-agent/src/core/agent-session.ts)。

SDK 工厂装配见 3.4；本节集中记录已讨论的实现机制。构造与 prompt 的调用关系先形成阅读框架，后续继续补充 `_startRun()`、请求准备、事件处理和扩展调用细节。

#### 3.5.6.1 constructor()：建立会话运行环境

入口为 [`AgentSession` 构造函数](../packages/coding-agent/src/core/agent-session.ts)。

其主线是：

```text
保存组件与初始策略
  → agent.subscribe(_handleAgentEvent)
  → 安装六组生命周期回调
  → _buildRuntime()
  → 使用默认工具策略时，从历史声明恢复活动工具集合
```

##### 保存依赖与订阅事件

构造函数保存 `Agent`、`SessionManager`、`SettingsManager`、`ResourceLoader`、`ModelRuntime`、工具策略等，并将工具允许名单、排除名单转为名称匹配函数。

内部订阅 `agent.subscribe(this._handleAgentEvent)` 始终建立，不依赖应用是否调用 `session.subscribe()`。它连接扩展事件、公开通知、消息记录和最近 assistant 响应等会话状态。普通事件处理路径中，先交给扩展，再通知公开监听者，随后在 `message_end` 分支记录适用消息；其他类型或边界另有记录路径。完整事件处理机制留待后续专题。

`_handleAgentEvent` 是值为箭头函数的实例字段，保证直接作为回调传递后，`this` 仍指向当前 AgentSession。普通方法也能实现，但需要绑定或包装；`private`、`async` 本身不会绑定 `this`。

##### 安装运行时接入点

安装函数此时主要设置回调，其主体在后续执行阶段运行。

| 安装方法 | 接入职责 |
| --- | --- |
| `_installAgentToolHooks()` | 工具调用前后交给扩展，归一化结果图片。 |
| `_installAgentNextTurnRefresh()` | 后续轮次准备时按需压缩，刷新提示词与工具集合。 |
| `_installAgentRequestProjection()` | 每次请求前取得 SessionManager 的消息投影，处理虚拟模型路由及相应阈值检查。 |
| `_installAgentBoundaryHooks()` | 接入底层 `finishTurn`，处理轮次边界。 |
| `_installHiddenDeclarationsProjection()` | 从本次请求视图过滤隐藏工具声明。 |
| `_installAgentForcedPromptProjection()` | 将强制提示词放到请求首部。 |

投影是从会话记录得到本次请求视图。过滤声明、替换请求首部文本不等于直接删除或重写原始历史。回调的组合顺序与内部算法后续再展开。

##### _buildRuntime() 与工具恢复

`_buildRuntime()` 创建内置工具定义或采用替代工具，从 `ResourceLoader` 取得已加载扩展，创建 `ExtensionRunner`，回填共享引用，并将会话操作绑定给扩展。随后 `_refreshToolRegistry()` 合并内置、扩展和 SDK 自定义工具，应用工具策略，包装可执行工具，更新活动集合及提示词配置。

扩展加载与建立 `ExtensionRunner` 是不同阶段。构造函数还不发送 `session_start`；后续 `bindExtensions()` 绑定宿主能力并发送启动事件、处理扩展资源发现。省略绑定不能等同于完整扩展启动。

`usesDefaultTools` 为真时，构造函数调用 `_restoreToolsFromTranscript()`，按历史 system 消息中的声明恢复工具集合，再应用默认工具修改项。尚未注册的允许工具可暂存为 pending，实际注册时再启用；到下一次运行开始仍未注册的名称会被清理。

#### 3.5.6.2 prompt()：输入分流与完整运行概览

`prompt()` 不一定请求模型：可能被扩展命令处理、被输入处理器消费、加入已有运行的队列，或先登记为延后操作。

```text
prompt(text, options)
  ├─ 正在分发 agent_settled → 延后整个调用并返回
  ├─ 命中扩展命令 → 执行命令并返回
  ├─ 手动压缩 / 树导航进行中 → 拒绝普通输入
  └─ 计数保护下执行 _preparePrompt()
       ├─ 输入已处理 → 返回
       ├─ 已有运行 → 按 streamingBehavior 入队，或报错
       └─ 返回运行触发信息 → _startRun()
```

##### 输入准备与消息准备

`_preparePrompt()` 先执行 input 处理，再展开 skill 与 prompt template，然后判断已有运行；空闲路径再检查模型和认证。返回值是运行触发信息，尚不是最终起始消息数组。

`_startRun()` 在第一次等待前同步设置 `_isAgentRunActive = true`，再调用 `_prepareRun()`。后者的执行概览为：

```text
运行前按需压缩
  → before_agent_start
  → 按最终模型限制处理图片
  → 组装用户 / 自定义消息及附加上下文
  → 准备工具集合与提示词更新消息
```

普通用户输入的起始数组顺序为：system 更新消息（有变化时）、用户消息、待发送的 nextTurn 消息、处理器返回的附加消息。图片处理在 before_agent_start 之后，使扩展更换模型时采用最终模型的限制。

##### 底层执行与会话层续跑

`_startRun()` 写入适用的待发消息、记录模型选择后调用 `agent.prompt(messages)`。

返回后，外层仍可通过 `_handlePostAgentRun()` 处理重试、压缩恢复和排队消息，再调用 `agent.continue()`；准备结束时还会经过 `_runBeforeSettleBoundary()`。

```text
agent.prompt(messages)
  → _handlePostAgentRun() 判断是否继续
  → 必要时 agent.continue()，再重复判断
  → _runBeforeSettleBoundary() 判断是否还能结束
  → finally 清理并 await _emitAgentSettled()
```

例如一次请求失败产生 `agent_end` 后，会话层仍可能等待重试并重新执行。

因此底层 `agent_end` 不等于整个 `session.prompt()` 已完成。扩展边界如何主动干预继续或终止，留待后续研究。

`_prepareRun()` 失败有独立的清理路径：复位活动标记、写入适用的待发消息并尝试唤醒等待者，然后抛错；它不进入后段执行的 finally，也不发送 agent_settled。

| prompt 分支 | 本次调用等待到哪里 |
| --- | --- |
| 扩展命令或 input 已处理 | 对应处理完成。 |
| 加入当前运行队列 | 入队完成，不等待该消息执行。 |
| 启动新运行 | 底层执行、外层续跑及收尾流程，包括正常执行到的延后操作。 |
| 结束通知期间登记延后操作 | 登记后返回，不等待延后输入执行。 |

#### 3.5.6.3 并发输入的状态判断与保护边界

本专题只讨论输入的拒绝、入队、延后及上下文保护，不展开回调主动决定终止运行的逻辑。

##### 状态字段与三类队列

| 字段 | 作用与新输入行为 |
| --- | --- |
| `_isAgentRunActive` | 从运行准备起覆盖执行、重试和自动续跑。`isStreaming` 直接返回它；运行中输入需指定 steer / followUp，否则报错。 |
| `_isEmittingAgentSettled` | 正在分发结束通知，将新 prompt 整体延后，详见 3.5.6.5。 |
| `_compactionAbortController` | 手动压缩状态，存在时拒绝普通 prompt。 |
| `_branchSummaryAbortController` | 树导航操作的状态，包括可能的分支摘要阶段，存在时拒绝普通 prompt。 |
| `_autoCompactionAbortController` | 自动压缩状态，不在 prompt 的直接拒绝条件中；正常运行内的自动压缩仍由活动运行标记接收新输入入队。 |
| `_promptPreflightCount` | 预处理调用数量，用于阻止树导航，不拦截其他 prompt。 |

这些字段各自保护特定阶段。扩展命令在手动压缩检查之前处理；`_isEmittingAgentSettled` 在命令处理之前检查。

| 队列 | 内容与用途 |
| --- | --- |
| `_deferredSettledActions` | 尚未调用的异步函数，结束通知后重新执行完整输入调用。 |
| `_steeringMessages`、`_followUpMessages` | 会话层维护的待交付用户消息文本，用于显示和 queue_update 通知。 |
| 底层 Agent 的 steer / followUp 队列 | 真正交给 Agent 循环读取的 AgentMessage。 |

`_queueSteer()` / `_queueFollowUp()` 同时维护展示数组并向底层队列提交消息。展示数组本身不驱动模型循环。

##### _promptPreflightCount：保护预处理期间的上下文

```typescript
this._promptPreflightCount++;
try {
    trigger = await this._preparePrompt(text, options);
} finally {
    this._promptPreflightCount--;
}
```

它不是累计调用数，也不是排队消息数。finally 保证成功、提前返回或抛错都减少计数。

`navigateTree()` 检查 `isStreaming || _promptPreflightCount > 0`，防止输入正在等待异步处理或认证时，另一个操作切换当前分支。

```text
输入准备开始：count = 1，尚未有活动运行
  → 异步等待期间，树导航被 count 阻止
输入准备完成：count 减少
  → 同步进入 _startRun()，活动运行标记接替保护
```

计数能覆盖多个重叠的预处理：A 开始为 1，B 开始为 2，A 完成为 1，直到 B 完成才为 0；布尔值无法表达这一点。

不过它不把预处理串行化。两个 prompt 可能都在空闲时通过 isStreaming 检查，再等待异步认证，随后都返回启动信息；`_startRun()` 入口也没有再次进行互斥检查。底层 Agent 的 `activeRun` 会拒绝重叠执行，但不能据此声称会话层会自动将任意交错转换为排队。

这里的状态检查不是一把覆盖整个 prompt 的锁。

#### 3.5.6.4 preflightResult：输入分派结果通知

[`PromptOptions`](../packages/coding-agent/src/core/agent-session.ts) 中定义：

```typescript
preflightResult?: (disposition: PromptDisposition) => void;
```

| 结果 | 含义与通知时机 |
| --- | --- |
| `handled` | 扩展命令或 input 处理器已经消费输入，对应处理完成后通知。 |
| `queued` | 已加入当前运行的 steer / followUp 队列，入队后通知。 |
| `started` | 起始消息准备完成、即将调用底层 agent.prompt；不表示模型已经响应。 |

主要使用者是 [`rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts)。新运行的 session.prompt 通常要等执行与收尾结束才返回，而 RPC 需要先答复“提交成功及处理去向”，再通过事件报告执行进度。RPC 将此回调转换为 prompt 成功响应；通知前抛错则发送失败响应。

`_promptPreflightCount` 是内部上下文保护，preflightResult 是对外通知，两者不一一对应。计数在 `_preparePrompt()` 结束时减少，而 started 要等随后 `_prepareRun()` 完成才发送。延后登记时不会立即通知，稍后重新处理输入时才走相应分支；登记成功不代表最终接受。

它不参与会话决策：返回类型是 void，调用方返回值不被读取，也不等待异步返回；不传回调不改变正常分流。但它被同步调用且没有单独隔离异常，回调抛错或主动操作会话仍可能影响流程。handled 只表示输入被处理，不保证扩展命令自己的业务执行成功。

#### 3.5.6.5 agent_settled：结束通知与延后启动机制

##### 事件含义与运行边界

```typescript
{ type: "agent_settled"; aborted: boolean }
```

agent_settled 表示本次会话运行结束了执行和自动续跑，进入结束通知阶段。

它不表示执行成功；aborted 反映是否请求取消本次会话运行，false 仍可能对应错误结束。

| 事件 | 所属层与边界 |
| --- | --- |
| `agent_end` | 底层 Agent 的一次运行结束，外层可能继续重试或恢复。 |
| `agent_before_settle` | 会话准备结束前的扩展边界，仍可能决定继续。 |
| `agent_settled` | 会话层已结束本次执行，正在通知相关处理器。处理器仍能提交下一次输入。 |

```text
session.prompt(A)
  → 请求失败 → agent_end
  → 会话层准备重试 → agent.continue()
  → 请求成功 → agent_end
  → 不再续跑
  → agent_settled
```

事件本身不是一个持续状态；`_isEmittingAgentSettled` 只标记正在分发这个事件的短暂阶段。

##### 处理器在哪里注册、在哪里执行

有两条路径，源码中的“处理器”不是框架固定提交下一项任务的逻辑，而是扩展或应用自行注册的函数。

| 路径 | 注册与存储 | 执行 |
| --- | --- | --- |
| 扩展 | `pi.on("agent_settled", handler)`；loader 将函数存入扩展 handlers 表。 | `ExtensionRunner.emit()` 按事件取处理器并依次 await handler(event, ctx)。 |
| SDK 公开监听 | `session.subscribe(listener)`；存入 `_eventListeners`，监听者自行检查 event.type。 | `_emit()` 同步依次调用，不等待监听者返回的 Promise。 |

注册实现在 [`extensions/loader.ts`](../packages/coding-agent/src/core/extensions/loader.ts)，扩展执行在 [`extensions/runner.ts`](../packages/coding-agent/src/core/extensions/runner.ts)。

扩展处理器通常通过 `pi.sendUserMessage()` 间接提交输入：

```text
pi.sendUserMessage(content)
  → runtime 绑定函数
  → AgentSession.sendUserMessage()
  → AgentSession.prompt()
```

扩展 API 的 `pi.sendUserMessage` 返回 void，runtime 将异步错误交给扩展错误处理。

SDK 公开监听者持有 session，可直接调用 prompt。

两条路径都可能请求启动下一次运行；若每次结束都无条件提交新输入，就会持续触发新运行，应用需自行控制提交条件。

##### 标记的读写与保护目标

```typescript
private _isEmittingAgentSettled = false;
private readonly _deferredSettledActions: Array<() => Promise<void>> = [];
```

标记只有初始化、进入通知前置 true、通知 finally 中复位 false 三处设置。

`_emitAgentSettled()` 先通知缓存预热组件，再将 `_isAgentRunActive` 设为 false，然后开启标记：

```text
_isAgentRunActive = false
_isEmittingAgentSettled = true
  → await 扩展 agent_settled 处理器
  → 同步通知公开监听者
finally: _isEmittingAgentSettled = false
  → 执行延后操作
```

标记覆盖异步扩展通知的等待期间，所以外部恰好到达的用户输入也受影响。

它**不区分用户输入与回调输入，不提供来源隔离**；保护的是结束通知与新运行之间的顺序。

例如没有延后机制时，A 的第一个结束处理器启动并等待 B，B 又分发结束通知，A 的后续监听者可能先收到 B 的结束，再收到 A 的结束。即使处理器不等待，也可能在 A 通知完成前读到 B 正在改变的会话状态。这是这里所说的重入：上一轮通知尚未结束，同一套运行流程就再次进入。

正常执行中则不同：当前运行仍能接收 steer / followUp 消息，因此不应在 `_startRun()` 开始就设置此标记，否则补充输入会被整体拖到运行结束后，无法进入当前循环。

**入口最先检查它，是为了延后完整调用**，包括可能执行并修改会话的扩展命令。等通知结束后重新进入 prompt，再按当时状态处理命令、压缩限制和输入检查；它不是提前接受输入，也不是冻结整个会话的所有操作。

##### 延后操作的两个登记入口

prompt 开头登记：

```typescript
if (this._isEmittingAgentSettled) {
    this._deferredSettledActions.push(async () => await this.prompt(text, options));
    return;
}
```

`sendCustomMessage` 在准备触发新运行的分支也检查同一标记，登记一个重新调用自身的函数。deliverAs 为 nextTurn、无需触发运行的追加等路径另有处理，不能概括为所有自定义消息都延后。

数组保存的是尚未执行的闭包，不是已开始执行的 Promise；调用 action() 才重新执行原方法。捕获的是参数引用，不是参数的深拷贝。readonly 只禁止给字段重新赋数组，不禁止 push 或 splice。

##### 取走批次并顺序执行

通知结束、标记复位后，代码执行：

```typescript
const deferred = this._deferredSettledActions.splice(0);
if (deferred.length > 0) {
    try {
        for (const action of deferred) await action();
    } finally {
        this._resolveIdleWaitIfIdle();
    }
    return;
}
this._resolveIdleWaitIfIdle();
```

splice(0) 同时取走当前批次、清空共享数组。执行其中某项可能启动新运行，新运行结束又进入 `_emitAgentSettled()`；清空后，这个嵌套收尾不会再次看到旧批次，只处理新登记的操作。

当前批次逐项 await。例如 A 的通知期间，A1、A2、A3 三个处理器提交输入，外部 B 在 A1、A2 之间登记，则取出的顺序为：

```text
[prompt(A1-msg), prompt(B), prompt(A2-msg), prompt(A3-msg)]

A 的全部通知完成
  → A1-msg 完整执行并收尾
  → B 完整执行并收尾
  → A2-msg 完整执行并收尾
  → A3-msg 完整执行并收尾
  → A 原本的 _emitAgentSettled() 返回
```

这里假设没有异常、取消或其他输入干扰，且每项正常启动运行。B 的位置取决于实际调用时刻；外部事件不能插入一段同步 JavaScript 调用栈，只能在异步交接等机会执行。因此不能仅凭“同时到达”预设 B 的位置。

这些操作没有进入 A 的底层消息队列，而是稍后逐一重新执行 prompt。不过它不是全局先进先出调度器：若 A1-msg 的结束通知登记 X，X 在 A1-msg 的收尾中执行，之后才轮到 B，顺序可以是 A1-msg → X → B。

##### 返回、空闲判断与异常边界

通知中的 prompt 登记后立即返回，这是避免循环等待所必需的：

```text
当前通知等待处理器结束
  → 若处理器等待延后运行完成
  → 延后运行又等待当前通知结束才启动
  → 形成循环等待
```

所以在通知期间调用 await session.prompt(...)，只等到登记完成。原先启动 A 的 prompt 则沿 `_startRun()` 的 finally 等待 `_emitAgentSettled()`，后者会等待正常执行到的延后批次，因此 A 的返回还可能包含后续任务耗时。

isIdle 的实际条件是 `!_isAgentRunActive && !isCompacting`，不包含正在通知标记、预处理计数或延后数组。通知开始时可以已经为 true；此时新调用 waitForIdle 可能立即返回。此前已经挂起的空闲等待者会在相关清理点尝试唤醒，但嵌套运行也有自己的唤醒点，不能将 waitForIdle 当作所有通知与后续批次全部完成的屏障。

通知 finally 保证标记复位，不保证异常后仍执行延后批次。ExtensionRunner 通常捕获单个扩展处理器错误并报告；公开 `_emit()` 没有逐个隔离异常，监听者同步抛错会跳过后面的通知及批次执行。延后批次同样没有逐项 catch：某项抛错后，剩余项不会继续，取走的剩余项也不会自动放回；finally 仍尝试唤醒空闲等待者。

这套机制解决的是结束通知期间特定启动入口的重入，不提供全部会话操作互斥、全局任务调度或失败任务重试保证。


------

## 3.6 其他

### AgentSession 的回调接入与请求投影

以下六组接入由构造函数安装。其中工具前后回调直接接入会话处理，其余实现按需要组合已有回调：

| 接入                                     | 位置                                                                                | 作用                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `_installAgentToolHooks`               | [`agent-session.ts:713`](../packages/coding-agent/src/core/agent-session.ts:713)   | `tool_call` / `tool_result` 交给扩展；顺带归一化工具结果中的图片   |
| `_installAgentRequestProjection`       | [`agent-session.ts:848`](../packages/coding-agent/src/core/agent-session.ts:848)   | 请求上下文取自投影；虚拟模型路由；阈值自动压缩                         |
| `_installAgentNextTurnRefresh`         | [`agent-session.ts:959`](../packages/coding-agent/src/core/agent-session.ts:959)   | 轮间压缩、重算系统提示与工具装载                                       |
| `_installAgentBoundaryHooks`           | [`agent-session.ts:947`](../packages/coding-agent/src/core/agent-session.ts:947)   | `turn_end` 边界事件，扩展可决定继续                                  |
| `_installHiddenDeclarationsProjection` | [`agent-session.ts:1857`](../packages/coding-agent/src/core/agent-session.ts:1857) | 按 `prepareLoadout` 的隐藏集合过滤工具声明                           |
| `_installAgentForcedPromptProjection`  | [`agent-session.ts:1877`](../packages/coding-agent/src/core/agent-session.ts:1877) | `before_agent_start` 的强制 prompt 只投影到请求的首条 system 消息，不写入 transcript |


请求准备需要区分三个步骤：prepareNextTurn 在决定继续后的后续轮次刷新状态并按需压缩，首次轮次不调用；prepareRequest 在每次请求前采用 SessionManager 的当前投影并确定实际模型；transformContext 再执行扩展上下文处理、隐藏声明和强制提示词投影，随后 convertToLlm 转换消息。

历史记录与请求视图可以不同。例如隐藏声明仍保存在 transcript 中以便恢复活动工具集合，但本次请求会过滤这些声明；强制提示词替换请求首部文本，而结构化提示词分段仍按自身规则记录。两者不应被概括为直接重写持久化历史。

### 输入准备、运行后处理与完成边界

```text
AgentSession.prompt(text, options)
  ├─ 正在 emit agent_settled → 压入 _deferredSettledActions 延后
  ├─ 以 "/" 开头且命中扩展命令 → 直接执行，返回（preflight: handled）
  ├─ 压缩 / 分支摘要进行中 → 抛错
  ├─ _preparePrompt
  │   ├─ input 扩展事件（handled 或 transform）
  │   ├─ /skill: 与 prompt template 展开
  │   ├─ 流式中 → 按 streamingBehavior 入 steer / followUp 队列
  │   └─ 校验模型与凭证
  └─ _startRun
      ├─ _isAgentRunActive = true
      ├─ _prepareRun
      │   ├─ _checkCompaction(上一条 assistant, false)
      │   ├─ emitBeforeAgentStart → 改 prompt 选项 / 追加消息 / 强制 prompt
      │   ├─ 组装起始消息：用户消息或自定义消息 + 下轮上下文 + 处理器消息
      │   └─ system 补丁置最前（提示词或工具装载有变化时）
      ├─ flush 待发 bash / 自定义消息
      ├─ agent.prompt(messages)          ← 进入 pi-agent-core 的双层循环
      └─ while (!_agentRunAbortRequested)
          ├─ _handlePostAgentRun()
          │     ├─ 可重试错误 → _prepareRetry → continue()
          │     ├─ _checkCompaction → 溢出 / 阈值 → 压缩后 continue()
          │     └─ hasQueuedMessages() → continue()
          ├─ _runBeforeSettleBoundary()  → agent_before_settle 扩展可要求继续
          └─ agent.continue()
         finally: _emitAgentSettled()（含 agent_settled 事件与延后动作）
```

三个关键点：

**1. `agent.prompt()` 返回不等于结束。** `pi-agent-core` 按工具结果、队列和 finishTurn 决定是否继续，也可因错误或显式结束而返回；重试、溢出后的压缩重试、`agent_before_settle` 要求的继续，都由外层 `while` 再调一次 `agent.continue()`。所以 SDK 文档说 `prompt()` 要“包含自动重试”后才 resolve。

**2. 运行前会检查是否需要压缩。** [`_prepareRun`](../packages/coding-agent/src/core/agent-session.ts:1996) 开头将上一条 assistant 交给 `_checkCompaction`，避免把已经超限的上下文再发一次。这条和 `_handlePostAgentRun` 里的检查是同一函数，参数不同：运行前 `skipAbortedCheck = false`，所以被中止的响应也参与判断。

**3. 收尾通知不同于底层循环结束。** `_startRun()` 在底层调用后处理自动重试、压缩恢复和队列；agent_before_settle 处理器也可能请求继续。最终进入 `_emitAgentSettled()`，并处理收尾期间延后的动作。因此不能只监听 agent_end 就断定整个会话已空闲，也不应在可能继续执行的收尾回调中将当下状态当成永久完成。SDK 等待行为后续在 3.4 结合使用流程展开。

### 事件转发与会话记录

[`_handleAgentEvent()`](../packages/coding-agent/src/core/agent-session.ts:1164) 的普通事件处理顺序为：先交给扩展，再通知公开监听者，随后在 message_end 分支将适用的消息追加到 SessionManager。Agent 在调用这个监听器之前，已经按事件更新自身状态。

例如收到 assistant 的 message_end 时，公开监听者可以看到更新后的 Agent 消息，但该事件对应的会话 entry 尚未在此分支追加。正常完成处理后，system、user、assistant、toolResult 和 custom 等适用消息才进入相应记录；bashExecution 与摘要等类型在其他路径记录。

这描述的是当前处理顺序，不保证每类消息都在这里持久化，也不表示每次通知都已经落盘。SessionManager 可以是内存模式，异常也可能中断处理。turn_end 的扩展边界则另通过 finishTurn 接入，不能将普通事件转发顺序泛化到所有扩展边界。

### CLI 启动与资源收尾的补充

- **启动设置分阶段创建。** bootstrapSettingsManager 使用 projectTrusted: false 读取全局代理设置；迁移后创建 startupSettingsManager，处理启动配置与会话选择。sessionDir 来自 CLI、环境变量或 startupSettingsManager。最终服务再按目标 cwd 和信任状态创建，不能把前两者都称为最终会话配置。
- **创建工厂在 Runtime 工厂内部调用。** createAgentSessionRuntime() 先检查 cwd，再 await createRuntime(options)，最后构造持有结果的 Runtime。它不是先独立创建完会话、再启动另一个不相关的创建阶段。
- **帮助与模型列表在运行时创建后处理。** main() 中 --help 可以包含扩展注册的 flag；--list-models 使用已经完成 provider 注册的模型运行时。stdin 内容也在这之后读取，但不能仅凭这个顺序推断它与帮助命令有同一个设计原因。
- **退出等待凭证写入。** [`AgentSessionRuntime.dispose()`](../packages/coding-agent/src/core/agent-session-runtime.ts:415) 先 abort、发送 session_shutdown、清理 Session，再等待 modelRuntime.settleCredentialWrites()，避免 OAuth 刷新已消耗旧 token 而新凭证尚未写完就退出。终端、主题和输出清理由各模式及入口按自己的路径处理，不是所有模式共享一条完全相同的 finally。

---

# 其他包

| 包               | 定位（来自 package.json description）                                            |
| ---------------- | -------------------------------------------------------------------------------- |
| `pi-schema`    | 不依赖 eval 的 JSON Schema 校验，draft 2020-12 / 7，编译成普通闭包               |
| `pi-codemode`  | 沙箱 JS 执行，唯一能力是调用注入的工具                                           |
| `pi-mcp`       | 独立的 MCP 客户端                                                                |
| `pi-telemetry` | 厂商中立的遥测契约与 schema 工具                                                 |
| `pi-env`       | pi-durable 的远程执行环境（SSH 部署的小守护进程 + 客户端）                       |
| `chord`        | 跨进程的对象运行时：contracts、documents、store、links、插件热重载、HTTP/workers |
| `pi-evals`     | 评测集与 harness                                                                 |
| `pi-tui`       | 终端 UI 库，差分渲染                                                             |
