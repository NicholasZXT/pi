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

### 2.2.1 模块结构：协议、内核与封装

```text
pi-ai 协议层        Message · Tool · AssistantMessageEventStream · TranscriptContext
                        ▲                                    ▲
        ┌───────────────┘                                    └──────────────┐
   pi-agent-core                                                      pi-durable
   ├─ runAgentLoop   内核，可被绕过                                    自己的 run loop
   └─ Agent          可选封装：持有状态、队列、事件订阅
        ▲
   coding-agent
```

**层级只有三层，前两层都可以绕过。**

- **`pi-ai` 协议**是唯一必需的：`Message` / `Tool` / `AssistantMessageEventStream` / `TranscriptContext`，不含任何 agent 语义。
- **`runAgentLoop`** 是内核，但它是公开导出（`index.ts` 的 `export * from "./agent-loop.ts"`），可以直接使用而不经 `Agent`；`agentLoop()` 只是它的流式适配器；`pi-durable` 更进一步，连它也不使用。
- **`Agent`** 只是其中一种封装，提供状态、队列与事件订阅。`coding-agent` 走这条路径。

包内依赖严格单向无环：`agent.ts → agent-loop.ts → types.ts → pi-ai`。`types.ts` 不 import 本包任何文件，`agent-loop.ts` 也不认识 `agent.ts`。

唯一实质的边界是**状态所有权**：只有 `Agent` 持有 transcript、两个消息队列与 `activeRun`；内核不持有任何运行期状态，其 `context` 由调用方传入、`newMessages` 由返回值带出。全包只有一处模块级可变状态——`stream-fn.ts` 的 `let defaultStreamFn`；其余模块级常量（`EMPTY_USAGE`、`DEFAULT_MODEL`、`NO_CHANGES`）均为只读。

### 2.2.2 核心设计原则

**1. 无状态内核 + 有状态外壳。** `agent-loop.ts` 不持有任何运行期状态，同样输入不一定得到同样事件序列（因为 `streamFn` 与工具执行有 IO 副作用），但它不知道"上一次运行"发生了什么；状态全部收敛到 `Agent`。两个测试文件互不依赖——`agent-loop.test.ts` 不构造 `Agent`，`agent.test.ts` 不碰 `runLoop`——正是这条边界干净的证据。

**2. transcript 是唯一事实源。** 系统提示词与工具声明**本身就是消息**，不是与 `messages` 并列的请求字段。`AgentState.systemPrompt` 因此是 `readonly` 的，注释写明"要改 prompt 就追加一条 system message"。这条决策传导出四个结果：

- **`StreamFn` 收 `TranscriptContext` 而非 `Context`。** `pi-ai` 用 `unique symbol` brand 区分两者，只有 `normalizeContext()` 能产出前者，想在请求时绕过消息直接塞 prompt 在类型层面就不成立。
- **工具变更变成可回放的消息。** `declareToolChanges()`（[`agent-loop.ts:384`](../packages/agent/src/agent-loop.ts:384)）把差量写成带 `toolsAdded` / `toolsRemoved` 的 system message，`pi-ai` 的 `getCurrentTools()` 按序 replay 得到当前工具集。
- **`reset()` 只能回到基线。** 它保留重放出的那条 system message 而非清空，因为清空等于丢弃人格设定。
- **持久化天然可行。** 拿到消息序列即可重建完整对话状态，所以 `pi-durable` 能直接消费 transcript 落盘，不需要 `pi-agent-core` 暴露内部状态。

代价是工具集每变一次就多一条 system message，长会话会累积（`pi-ai` 侧用 `collapseSystemMessages()` 为不接受中途 system message 的 API 折叠）。

**3. 控制反转：环境依赖全部做成回调。** `runLoop` 不认识外部世界，凡"只有调用方才知道的事"都是 `AgentLoopConfig` 上的函数：

| 需求                   | 回调                                              | 不这么做会怎样                 |
| ---------------------- | ------------------------------------------------- | ------------------------------ |
| 自定义消息 → LLM 消息 | `convertToLlm`                                  | 核心必须认识应用的 UI 消息类型 |
| 裁剪 / 压缩上下文      | `transformContext`                              | 核心必须知道 token 预算        |
| 短时 OAuth token       | `getApiKey`                                     | 核心必须知道认证体系           |
| 中途插话 / 收尾追加    | `getSteeringMessages` / `getFollowUpMessages` | 核心必须内置队列               |
| 权限 / 审计            | `beforeToolCall` / `afterToolCall`            | 核心必须知道策略               |
| 会话重建               | `prepareRequest` / `prepareNextTurn`          | 核心必须知道存储               |

配套契约很严格：这些回调**一律不得抛错或返回 rejected promise**，必须给出安全兜底。原因是 `agentLoop()` 用 `.then()` 收尾，拒绝会让 `stream.end()` 不执行、事件静默丢失。这是"以文档契约替代 try/catch"的选择，代价是违约时表现为静默失败而非明确异常。

**4. 事件驱动，状态靠投影收敛。** 循环不直接改 `Agent` 的状态，只通过 `emit` 发出 `AgentEvent`；`processEvents` 负责 reduce 状态并按注册顺序 `await` 每个 listener（慢 listener 会阻塞循环，这是刻意的，换来"`agent_end` 的 listener 全部完成才算 idle"）。三个配套手法：

- **不可变快照**：`set tools` / `set messages` 都 `.slice()`，`pendingToolCalls` 每次 `new Set(old)` 再增删。
- **投影而非共享数组**：`_state.messages` 不是 `runLoop` 的 `currentContext.messages`，后者是运行期局部变量。运行中改 `agent.state.messages` 影响不到正在跑的循环。
- **`activeRun` 单飞锁**：唯一赋值点在 `runWithLifecycle`，`prompt` / `continue` / `reset` 都先检查它；并发提交走 `steer()` / `followUp()` 队列。

**5. 传输层可替换。** 包不依赖模型目录或兼容层，`streamFn` 由外部注入；`getDefaultStreamFn()` 未配置时直接抛错，`coding-agent` 在模块顶层 `setDefaultStreamFn(streamSimple)` 兜底老扩展。

### 2.2.3 pi-agent-core 与 pi-durable 的关系

v0.80.3 的 `AgentHarness` 在 1.0.0 被整体移出，其位置由独立包 `pi-durable` 承接。关键事实是：**`pi-durable` 不依赖 `pi-agent-core`**（其 `package.json` 的 dependencies 中没有它）。

两者只共享 `pi-ai` 的模型与消息协议，控制流各自实现：

- `pi-agent-core`：`runAgentLoop` 只通过 `emit` 向外通知，状态在内存里。
- `pi-durable`：在 [`generation.ts:747`](../packages/durable/src/harness/generation.ts:747) 直接 `runtime.models.streamSimple(...)` 并自行 `for await` 迭代事件。

原因在于粒度：durable 需要在"provider 返回 → 工具执行 → 结果落盘"的每个点插入一次 commit，而 `emit` 只是通知，不是可中断的检查点。因此两者是**并列关系**，共享协议而不共享控制流。

据此，`pi-agent-core` 的定位是**内存态 Agent 的参考实现**：进程存活期间够用，崩溃即丢；需要恢复的场景走 `pi-durable`。

---

## 2.3 基本 Agent 循环实现逻辑

### 2.3.1 循环骨架：双层 + 五个局部变量

`runLoop`（[`agent-loop.ts:191`](../packages/agent/src/agent-loop.ts:191)）用五个变量决定走向，它们**全是函数局部变量**，没有任何一个挂在对象上：

| 变量                     | 初值 / 重置时机                 | 含义                                                                    |
| ------------------------ | ------------------------------- | ----------------------------------------------------------------------- |
| `currentContext`       | `initialContext`              | 运行期上下文；`prepareRequest` / `prepareNextTurn` 可整体替换       |
| `config`               | `initialConfig`               | 运行期配置；同上可被替换                                                |
| `hasMoreToolCalls`     | 每个外层迭代开始重置为 `true` | 内层是否还有活干；每轮由工具批次的 `terminate` 取反                   |
| `pendingMessages`      | 进循环前先拉一次 steering       | 待注入消息，可能来自 steering，也可能来自外层的 follow-up               |
| `explicitContinuation` | `false`                       | `finishTurn` 返回 `{ action: "continue" }` 时记录的"再请求一次"意图 |

```text
while (true)                                     ← 外层：处理 follow-up
  hasMoreToolCalls = true
  while (hasMoreToolCalls || pendingMessages.length > 0)   ← 内层：处理 turn
      若上轮已完成：prepareNextTurn（可能替换 context / model / reasoning）
      若上轮已完成且 pending 为空：补拉一次 steering
      若上轮已完成：emit turn_start
      注入 prepared + pending（经 declareToolChanges）→ message_start / message_end
      prepareRequest
      streamAssistantResponse → 追加 assistant 消息
      ├ stopReason 为 error / aborted → finishTurn → turn_end → agent_end → return
      └ 否则：有 toolCall 则 executeToolCalls 并追加 toolResults
      finishTurn → turn_end
      decision 为 "end" → agent_end → return
      explicitContinuation = (decision 为 "continue")
      pendingMessages = 拉 steering
      若 仍有工具调用 或 pending 非空 → explicitContinuation = false
  拉 follow-up：非空 → pendingMessages = followUp，continue
  explicitContinuation 为真 → 置 false，continue
  break
emit agent_end
```

**`explicitContinuation` 的兑现方式需要单独说明**：它本身不直接触发请求。内层退出后若两个队列都空，外层 `continue` 回到顶部把 `hasMoreToolCalls` 重置为 `true`，于是内层以"无新消息、纯重发当前上下文"的方式跑一轮——也就是注释里说的 context-only turn。

**这是原则 1（无状态内核）在内核侧的落地。** `runLoop` 的六个参数里没有任何状态容器：`initialContext` 是调用方传入的副本，`newMessages` 只是往调用方给的数组里追加，运行期的全部变化都收敛在上述五个局部变量中。函数返回后它们随之消失，下一次运行的起点完全由调用方重新决定。

### 2.3.2 一轮的精确时序

```text
prepareNextTurn(上一轮的 turn 快照)     ← 位置在下一轮开头，不是上一轮末尾
  ↓ 可能替换 context / model / reasoning
steering 补充轮询（仅当此前没取到消息）
  ↓
emit turn_start
  ↓
注入消息（declareToolChanges 可能顺带插入工具增删的 system message）
  ↓
prepareRequest                          ← 每次 provider 请求前，含第一次
  ↓
streamAssistantResponse
  ↓
工具执行
  ↓
finishTurn                              ← 在 turn_end 之前
  ↓
emit turn_end
  ↓
steering 轮询 → 决定内层是否继续
```

三处容易看错的地方：

1. **`prepareNextTurn` 位于下一轮开头，不在轮末。** 源码注释明确标注这是 v1.5.2 的位置。好处是它拿到"已追加完本轮消息"的定稿快照，且返回值能直接改下一轮的 `context`；代价是 `turn_start` 事件排在它之后——UI 看到 `turn_start` 时，准备阶段（压缩这类长耗时操作）已经结束。
2. **双轮询规则。** `prepareNextTurn` 可能跑很久，期间用户可能刚插话，所以下一行补拉一次 steering，但**仅当此前 `pendingMessages` 为空**；否则 `one-at-a-time` 模式会在同一轮投递两条。`agent-loop.test.ts:1580` 覆盖了这个场景。
3. **`prepareRequest` 不轮询队列。** 它的契约只有"替换 context / model / thinkingLevel"，运行中排队的 steering 要等下一次正常轮询点。

时序图里"注入消息"这一步由 `declareToolChanges` 完成，它返回的是**待注入消息数组本身**，必要时才在最前面插一条带 `toolsAdded` / `toolsRemoved` 的 system message，`prompts` 原样带回。两个后果：`runAgentLoop` 的 `newMessages` 初值含 prompt，`runAgentLoopContinue` 的初值为空（即 `AgentTurnContext.newMessages` 注释里"prompt runs include the initial prompt messages; continuation runs do not"的由来）；若待注入消息里已有 system message，其工具字段会被视为**意图**，替换成"已提交 transcript 与可执行工具集之间的真实差量"，保证 replay 结果恰好等于 `context.tools`。

**这是原则 2（transcript 是唯一事实源）在循环侧的落地。** 工具集的变动不是靠某个字段更新，而是追加一条可回放的 system message；循环每次都从 transcript 重放出当前工具集，因此 `pi-ai` 的 `getCurrentTools()` 只需按序扫描消息即可，不需要额外状态。

### 2.3.3 steering 与 follow-up 双队列

|                   | steering                                                   | follow-up          |
| ----------------- | ---------------------------------------------------------- | ------------------ |
| 拉取点            | 循环入口、`prepareNextTurn` 之后、每轮 `turn_end` 之后 | 内层循环全部退出后 |
| 语义              | 在 Agent 工作时插话                                        | 等 Agent 干完再说  |
| 是否打断当前 turn | 不打断，当前 assistant 消息的工具照常执行                  | 此时已无活可干     |
| 队列模式          | `one-at-a-time`（默认）/ `all`                         | 同上               |

`Agent` 侧对应 `steeringMode` / `followUpMode` 两个 setter。`PendingMessageQueue` 把 `peek()` 与 `drain()` 拆开：`peek` 按模式返回 1 条或全部，`drain` 按同样切片删除，前者支撑 `peekQueuedMessages()` 这类只读预览。

这一节没有对应的设计原则，它是**纯粹的时间点约定**：两个队列都是循环通过 `getSteeringMessages` / `getFollowUpMessages` 主动拉取的，队列本身不存在于循环中，只是被调用方实现（`Agent` 用 `PendingMessageQueue`，其他宿主可换成任何有同样语义的来源）。这一点仍属原则 3（控制反转）。

### 2.3.4 工具执行策略

**工具批次**指的是一条 assistant 消息里的全部 `toolCall`。

`runLoop` 用 `message.content.filter(c => c.type === "toolCall")` 取出它们，交给 `executeToolCalls`（[`agent-loop.ts:560`](../packages/agent/src/agent-loop.ts:560)）一次性处理，返回 `{ messages, terminate }`。

不同 assistant 消息属于不同批次，跨轮次不合并。

**工具执行模式有两种**，由批次内容决定：

- **串行**：`config.toolExecution === "sequential"`，或批次中任一工具带 `executionMode: "sequential"`，整批逐个执行。
- **并行**：其余情况。准备阶段仍然串行（逐个发 `tool_execution_start`、校验参数、跑 `beforeToolCall`），通过的工具再并发 `execute()`。`tool_execution_end` 按完成顺序发出，但 toolResult 消息与 `turn_end.toolResults` 按 assistant 源码顺序排列。

**截断拦截发生在批次之前，不在 `executeToolCalls` 里。** 当 `message.stopReason === "length"` 时，`runLoop` 直接改走 `failToolCallsFromTruncatedMessage`，`executeToolCalls` 根本不会被调用，批次里每个工具调用都返回一条错误结果，一个都不执行。原因是流式工具参数靠"尽力而为的 JSON 补全"收尾，被截断的参数可能语法合法但内容残缺，执行它比拒绝更危险。

**提前结束整批的条件**见 `shouldTerminateToolBatch`：只有每个结果 finalize 后都带 `terminate === true` 才提前收尾，否则继续正常执行。`beforeToolCall` 返回的 block 结果也可以带 `terminate`，参与同一条规则。

**工具内部再调工具复用同一段流程。** 导出的 `runToolCall()`（[`agent-loop.ts:863`](../packages/agent/src/agent-loop.ts:863)）依次执行参数准备、schema 校验、`beforeToolCall`、`execute`、`afterToolCall`，但不发事件、不写消息，所以权限校验不会因为调用层级而漏掉（`coding-agent/src/core/nested-tool-calls.ts` 即此用法）。`finalizeExecutedToolCall` 还有一处处理：`afterToolCall` 若替换了 `content` 却没提供 `structuredContent`，会删掉原来的 `structuredContent`，避免它和新 content 不一致。

本节是机制描述，不承载原则。唯一与原则相关的是 `beforeToolCall` / `afterToolCall` 的**位置**：它们在循环内部被调用，而不是由工具自己决定是否执行——这正是原则 3 的表现，策略由调用方通过 config 注入，循环本身不含任何权限判断。

### 2.3.5 回调Hooks

`AgentOptions` 与 `AgentLoopConfig` 上的可配置项来自三个地方，作用范围各不相同：

| 来源                 | 配置项                                                     | 何时被调用                                        | 能改什么                                                  |
| -------------------- | ---------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------- |
| `pi-ai` 的请求选项 | `onPayload` / `onResponse` / `onProviderStreamEvent` | 构造请求时由 `streamAssistantResponse` 原样转交 | 请求体、响应头、原始流事件（只读）                        |
| Agent 循环自己定义   | `prepareRequest` / `prepareNextTurn` / `finishTurn`  | 请求前 / 轮次间 / `turn_end` 前                 | `context` / `model` / `thinkingLevel`，以及是否继续 |
| Agent 循环自己定义   | `beforeToolCall` / `afterToolCall`                     | 单次工具执行前后                                  | 单个工具结果，或阻止执行                                  |
| 依赖注入             | `streamFn`                                               | 每次 provider 请求                                | 整个请求出口，不传时用 `getDefaultStreamFn()` 兜底      |

前三个 `on*` 选项 agent-core 既不定义也不调用，只是在 `streamAssistantResponse` 里 `{ ...config }` 一并传给 provider——`AgentLoopConfig extends SimpleStreamOptions` 让它们"顺带"可用，这也是它们出现在 `AgentOptions` 上的原因。

后两组是循环自己的回调，区别在于作用范围：轮次回调可以替换整个运行状态（`context` / `model` / `thinkingLevel`）并决定是否继续下一轮；工具回调只能改单次工具结果。`coding-agent` 的用法印证了这个区别——它把 `prepareRequest` 包了一层做虚拟模型重定向（`agent-session.ts:850`），这个动作必须在请求前发生，且与工具无关。

**本节是原则 3（控制反转）的集中体现。** 这张表可以反过来读：循环内部没有任何一行代码直接访问会话存储、token 缓存、工具策略或上下文预算，全部经由外部函数注入。原则 4 也在此有一半落地——`emit` 是循环唯一的输出通道，它不返回状态、不写共享对象；另一半（状态如何被 `processEvents` 收敛、`activeRun` 如何加锁）在 `Agent` 侧，不属于本节范围。原则 5 对应表中最后一行的 `streamFn`：不传时 `getDefaultStreamFn()` 抛错，说明它是必需依赖而不是可选增强。

### 2.3.6 实现边界

1. **`prepareNextTurn` 每轮都会被调用**，包括"上轮正常结束、仅因 steering 而继续"的情况；想在这里做压缩的实现需自行判断必要性。
2. **`turn_start` 在准备之后发出**，长耗时准备期间 UI 收不到"新一轮开始"的信号。
3. **abort 只在少数检查点判断**（工具执行前、并行批预处理后、工具批结束后）；`streamAssistantResponse` 内部依赖 provider 自行响应 signal。若工具实现不理会 `signal`，abort 无法强制中断。
4. **`length` 截断导致整批失败**是安全优先的强规则，但批次中"既有完整调用又有截断调用"时偏保守——完整的那一个也被牺牲。

---

# Pi-Durable 源码分析

包名：`@earendil-works/pi-durable`。

---

# Pi Coding Agent 源码分析

包名：`@earendil-works/pi-coding-agent`。

> 旧笔记第二章（模式、执行流程、`createRuntime` 闭包）基本仍成立，只有服务清单与钩子签名需要修正。

## 4.1 整体设计思路

## 4.2 执行模式

## 4.3 整体执行流程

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
