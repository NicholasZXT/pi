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

## 2.4 实现细节讨论

### 2.4.1 `declareToolChanges`：工具声明的增量记账

`declareToolChanges`（[`agent-loop.ts:387`](../packages/agent/src/agent-loop.ts:387)）只在两处被调用：`runAgentLoop` 处理首次输入（[`agent-loop.ts:132`](../packages/agent/src/agent-loop.ts:132)），以及内层循环处理 `preparedMessages + pendingMessages`（[`agent-loop.ts:251`](../packages/agent/src/agent-loop.ts:251)）。

它不做任何 provider 适配，只解决一个记账问题：**运行时能执行什么，与转录里已经声明了什么，可能不一致，必须每轮对齐一次。**

#### 2.4.1.1 签名、输入与返回值

```typescript
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[]
```

两个输入都只读：函数不修改 `context`，也不原地修改 `pendingMessages` 中的对象（改写一律通过 `withToolChanges` 生成新对象）。

| 参数 | 类型 | 要求与语义 |
| --- | --- | --- |
| `context.messages` | `AgentMessage[]` | **已提交**的转录。折叠它得到模型当前被声明的工具集 `S_c`。 |
| `context.tools` | `AgentTool[] \| undefined` | 本次 run 可执行的工具（[`agent/types.ts:514`](../packages/agent/src/types.ts:514)）。**缺省按空数组处理**，即"没有工具可执行"——会把转录里已声明的一切都算成删除。 |
| `pendingMessages` | `AgentMessage[]` | 本批次待追加的消息，**尚未进入** `context.messages`。函数在它之上补一条、或改写其中一条 system message 的工具字段。 |

返回 `AgentMessage[]`，语义是"这一批实际要追加的消息"。调用方拿它去 `emit` 并追加进转录：

- **长度只可能是原长或原长 + 1**，从不丢消息；`user` / `assistant` / `toolResult` 原样透传，保持对象引用。
- **顺序不变**，新增的 system message 只在没有锚点时插到批次最前面。
- **无变化时返回同一个数组对象**（`===`），需要改写或插入时返回新数组。调用方无需做深度比较。
- **幂等**：把返回值再当作 `pendingMessages` 传入，语义结果相同，不会叠加声明。

两处调用点的用法完全一致：

```typescript
// runAgentLoop：给首次输入补上工具声明
const initialMessages = declareToolChanges(context, prompts);
const newMessages: AgentMessage[] = [...initialMessages];
const currentContext: AgentContext = {
	...context,
	messages: [...context.messages, ...initialMessages],
};

// runLoop：给 prepared + steering 批次补上工具声明
for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
	await emit({ type: "message_start", message });
	await emit({ type: "message_end", message });
	currentContext.messages.push(message);
	newMessages.push(message);
}
```

由此得到一条硬契约：**`pendingMessages` 必须与 `context.messages` 不相交**，追加由调用方负责。若把已提交的消息再当 pending 传入，它会既计入折叠基准、又被追加一次，声明于是重复。另一点值得注意：返回消息里的 `toolsAdded` 已经是 `toToolDeclaration` 归一化后的**声明**，而 `context.tools` 是带 `execute` 的 `AgentTool`——两者类型不同，写回时不能混用。

#### 2.4.1.2 前置背景：请求模型与工具声明的位置

讨论之前先把模型 API 的行为分清，否则容易把三件事混成一件事。

**多轮对话是本地状态。** 默认路径每次请求发送完整历史：`streamAssistantResponse` 把 `context.messages` 经 `convertToLlm`（[`agent-loop.ts:449`](../packages/agent/src/agent-loop.ts:449)）和 `normalizeContext`（[`agent-loop.ts:451`](../packages/agent/src/agent-loop.ts:451)）处理后整体发出，OpenAI Responses 侧还显式 `store: false`（[`openai-responses.ts:372`](../packages/ai/src/api/openai-responses.ts:372)）。

模型 API 内部不保留会话，服务端状态只出现在 Codex 的 WebSocket 续传里——它用 `previous_response_id` 加 delta input（[`openai-codex-responses.ts:1495`](../packages/ai/src/api/openai-codex-responses.ts:1495)），属于连接作用域的传输优化，不是"模型记住了上一轮"。

**KV cache 不是会话状态。** 厂商缓存的是前缀 token，用于加速；它不携带语义。但正因为它按前缀命中，**消息列表头部任何变动都会让缓存全失效**——这条约束贯穿本节所有设计（见 2.4.1.7）。

**工具声明在线上出现的位置因协议而异**，这才是各家真正的差异点：

| 协议 | 工具声明位置 | 能否中途变更 |
| --- | --- | --- |
| OpenAI Chat Completions | 请求顶层 `tools` 参数 | 只能整体替换 |
| OpenAI Chat Completions + Kimi 扩展 | 消息流里 `{ role: "system", tools: [...] }` | 可追加 |
| OpenAI Responses | 消息流里的 `additional_tools` item | 可追加、可同名替换，不能删除 |
| Anthropic Messages（`inline-tools` beta） | system message 里的 `tool_addition` / `tool_removal` 块 | 可增可删 |
| Anthropic Messages（无 beta） | 请求顶层 `tools` 参数，由转录折叠而来 | 只能整体替换 |

因此 `SystemMessage.toolsAdded` / `toolsRemoved`（[`ai/types.ts:569`](../packages/ai/src/types.ts:569)）是 **Pi 本地的结构化表示**，不等于"塞进系统提示词的文本"。

这些消息的 `content` 通常是空字符串，模型看不到"新增了某工具"这句话；只有不支持原生删除的传输方式，才会用文本告知"以下工具不再可用"。

#### 2.4.1.3 三份状态与目标不变量

| 名称 | 来源 | 含义 |
| --- | --- | --- |
| 已提交状态 `S_c` | `context.messages` 按序折叠 | 模型**已经被告知**的工具集 |
| 执行状态 `S_e` | `context.tools` | 运行时**实际能执行**的工具集 |
| 待处理批次 `P` | 参数 `pendingMessages` | 即将追加、但尚未进入 `context.messages` 的消息 |

`S_e` 是每次 run 开始时的快照（`Agent.createContextSnapshot` 做 `.slice()`，[`agent.ts:487`](../packages/agent/src/agent.ts:487)），所以本次 run 期间外部改动不影响正在跑的循环，下一次 run 才生效。

函数要保证的不变量是：

```text
fold(S_c + P') = S_e            // P' 为返回值，fold 即 getCurrentTools
```

四个分支、`baseline` 的构造、`withToolChanges` 的字段省略，全部由这条等式推导而来。

#### 2.4.1.4 前提：工具声明是增量，不是全量

`SystemMessage` 上两个字段语义不同：

- `toolsAdded?: Tool[]` —— **完整定义**（名字、描述、参数 schema）
- `toolsRemoved?: ToolReference[]` —— 只有 `{ name }`，删除不需要定义

当前工具集由 `getCurrentTools`（[`transcript.ts:58`](../packages/ai/src/utils/transcript.ts:58)）按顺序折叠：

```typescript
for (const message of messages) {
	if (!isSystemMessage(message)) continue;
	for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
}
```

**后声明覆盖先声明**，这条规则决定了后面"必须找最后一条 system message"的做法。

声明之所以存在转录里而不是只留 `context.tools`，有三个实际原因：

1. **持久化与恢复。** 会话文件存的是消息数组；恢复时靠回放重建工具栏（`_restoreToolsFromTranscript`，[`agent-session.ts:1894`](../packages/coding-agent/src/core/agent-session.ts:1894)）。`context.tools` 只在内存，重启即丢。
2. **分支与压缩的局部性。** 每个分支有自己的工具演化史；压缩估算甚至把 `toolsAdded` 的 JSON 长度计入 token（`compaction.ts:310`），说明它被当作上下文内容而非外部配置。
3. **延迟加载是对话内事件。** tool search 加载一个工具，必须发生在对话的那个位置，后续轮次才看得到（断言见 [`durable/test/tool-search.test.ts:104`](../packages/durable/test/tool-search.test.ts:104)）。

#### 2.4.1.5 三个步骤与四个分支

**第一步：反向扫描，找最后一个 system message 作为锚点。**

```typescript
let systemIndex = -1;
for (let i = pendingMessages.length - 1; i >= 0; i--) {
	if (pendingMessages[i].role === "system") { systemIndex = i; break; }
}
```

不是"随便找一条"。因为折叠是顺序的，只有**最后一条**带工具字段的 system message 能影响最终状态；改前面的会被后面的覆盖。

**第二步：用 `NO_CHANGES` 构造 `baseline`，清空锚点的工具字段。**

```typescript
const baseline = pending
	? pendingMessages.map((message, index) =>
			index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
		)
	: pendingMessages;
```

保留 `content` / `sections` / `timestamp`，只抹掉 `toolsAdded` / `toolsRemoved`。原因：锚点上的字段是**尚未提交的意图**，若把它算进基准，差量会被抵消成空。

反例（不清空会坏成什么样）：

```text
已提交 S0 { prompt, +alpha, +omega }        → fold = [alpha, omega]
传入  S1 { sections:{skills}, +github_get_issue }
context.tools = [alpha, omega, github_get_issue]
```

回放 `S0 + S1` 已等于目标 → 差量为空 → 写回 `S1` 时字段被剥离 → 模型只看到 3 个工具，而工具结果刚告诉它"loaded 1 tool, available from your next call"，自相矛盾。清空后回放得 `[alpha, omega]`，差量为 `+github_get_issue`，声明得以保留。

一句话：**差量必须相对于已提交历史计算，而不是相对于"已提交历史 + 本次意图"。**

**第三步：算差量。**

```typescript
const changes = getToolStateChanges(
	getCurrentTools([...context.messages, ...baseline]),
	(context.tools ?? []).map(toToolDeclaration),
);
```

`toToolDeclaration`（[`transcript.ts:123`](../packages/ai/src/utils/transcript.ts:123)）剥掉 `execute` 等运行时字段并对 schema 做 JSON 往返，保证比较稳定；`getToolStateChanges`（[`transcript.ts:150`](../packages/ai/src/utils/transcript.ts:150)）把"定义被修改"判定为"先删后加"，而不是原地更新。

**四个分支：**

| 条件 | 行为 | 位置 |
| --- | --- | --- |
| 有锚点，差量空，锚点本身无工具字段 | 原样返回同一数组（保持对象身份） | [`409`](../packages/agent/src/agent-loop.ts:409) |
| 有锚点，其余情况 | 用差量重写锚点；差量空则**剥离**字段 | [`410`](../packages/agent/src/agent-loop.ts:410) |
| 无锚点，差量空 | 原样返回（最常见：工具没变） | [`412`](../packages/agent/src/agent-loop.ts:412) |
| 无锚点，差量非空 | 在 `P` 最前面插一条 `content: ""` 的 system message | [`413`](../packages/agent/src/agent-loop.ts:413) |

第二种分支即"executable set wins"：锚点携带的字段只被当作意图，每次请求前重新裁决一次，所以同一条消息被重复处理不会叠加（幂等）。

`withToolChanges`（[`agent-loop.ts:422`](../packages/agent/src/agent-loop.ts:422)）有三个实现细节：

```typescript
const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
return {
	...rest,
	...(toolsAdded.length > 0 ? { toolsAdded } : {}),
	...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
};
```

- **空数组省略键而不是写 `[]`。** 转录会被序列化，`[]` 与缺失语义相同却污染 JSON；下游也有 `'toolsAdded' in message` 型判断。测试用 `toEqual` 精确匹配，`[]` 会失败。
- **`...rest` 保留 `timestamp`。** 合并时沿用原时间戳（测试断言 `timestamp: 1`），只有新建消息才用 `Date.now()`。
- **只碰工具字段。** `sections` 是提示词分段（按名覆盖、`null` 删除），由上游 `_preparePromptAndToolLoadout` 用 `diffSystemPromptSections`（[`agent-session.ts:1835`](../packages/coding-agent/src/core/agent-session.ts:1835)）产出，与工具声明并列共存于同一条 system message。

#### 2.4.1.6 示例追踪

初态 `S0 { prompt, +first }`，`S_e` 依次为 `[first]`、`[second]`、`[second]`。

| 轮次 | `context.messages` | `P` | 命中分支 | 返回 |
| --- | --- | --- | --- | --- |
| 1 | `[S0]` | `[U1]` | 无锚点，差量空 | `[U1]` |
| 2 | `[S0, U1, A1]` | `[U2]` | 无锚点，差量 `{+second, -first}` | `[S1{+second,-first}, U2]` |
| 3 | `[S0, U1, A1, S1, U2, A2]` | `[S2{sections}, U3]` | 锚点 `S2`，差量空 | `[S2{sections}, U3]` |

关键在第三轮：工具没变，但上游塞进来一条 `sections` 补丁。函数**不能**因此再造工具声明，也不能复制 `S2`——直接返回原数组，`sections` 补丁原封不动生效。

若第三轮 `S_e = [second, third]`，则锚点被**原地改写**为 `{ sections:{skills}, +third }`。对比"再插一条"的方案：那会得到 `[S2{sections}, S1'{+third}, U3]`，两条相邻 system message 表达同一件事，消息数增长且留下过期的工具意图。

另需注意插入位置：`findIndex(m => m.role !== "system")`（[`agent-loop.ts:414`](../packages/agent/src/agent-loop.ts:414)）在这一支里**恒为 0**（能走到这里说明 `P` 中无 system message），写成 `findIndex` 是对批次结构的稳健表达，不是暗示存在其他情形。插入落在 `P` 首位，追加后自然位于上一轮 `A` 之后——工具变更属于"从这一刻起生效"，不在转录头部。

#### 2.4.1.7 与 provider 的分层

职责边界很清晰：

- `declareToolChanges`（agent 层）产出 **provider 中立**的差量，签名里没有 model。
- `pi-ai` 负责把它投影成各家线上格式：`resolveTranscript` / `collapseSystemMessages`（[`transcript.ts:115`](../packages/ai/src/utils/transcript.ts:115)）处理"能否中途插 system message"，`resolveTranscriptTools`（[`transcript.ts:252`](../packages/ai/src/utils/transcript.ts:252)）处理"工具声明放哪、能否增删"。

必须分开的原因是 `prepareRequest` 可以在请求前换 model（[`agent-loop.ts:262`](../packages/agent/src/agent-loop.ts:262)）：agent 层若按某个 provider 的能力生成声明，换路由就错了。声明是意图，不是已编码的 wire format。

两条适配轴彼此正交，其中第二条是 `TranscriptToolSupport`（[`transcript.ts:230`](../packages/ai/src/utils/transcript.ts:230)）：

| 能力 | 含义 | 归属 |
| --- | --- | --- |
| `none` | 只有顶层 `tools`，每次必须是完整当前集合 | 多数 OpenAI 兼容端点；Anthropic 不支持 beta 时 |
| `additions` | 可追加声明，不能删除、不能重定义 | Responses 的 `additional_tools`、tool search；**Kimi 走 Chat Completions 也在此列**（[`openai-completions.ts:1246`](../packages/ai/src/api/openai-completions.ts:1246)） |
| `changes` | 每个工具（含初始的）就地声明，同名覆盖 | Anthropic `inline-tools` beta 路径（[`anthropic-messages.ts:1664`](../packages/ai/src/api/anthropic-messages.ts:1664)） |

两点澄清：

- **能力划分不是按厂商。** 同一协议可能落在不同能力上，取决于 model compat。
- **`changes` 的"删除"是模拟的。** 文档明确写着删除在线上不可表达，传输层改用文本告知"不再可用"，声明仍保留（[`transcript.ts:236`](../packages/ai/src/utils/transcript.ts:236)）。只有 Anthropic 的 `tool_removal` 块是真正的 wire 原语。

顺带解释一个看似多余的设计：Anthropic 原生路径会额外声明一个 `__pi_deferred_placeholder__` 假工具（[`anthropic-messages.ts:216`](../packages/ai/src/api/anthropic-messages.ts:216)），注释写明"从首次请求就声明它，能把诱发的隐藏脚手架留在缓存前缀里，实测不这么做会整段 miss"。这是 2.4.1.1 那条"头部变动即全失效"约束的直接产物。

#### 2.4.1.8 边界与取舍

1. **只在批次级合并，不回溯历史。** 已提交的 system message 不会被清理；改变工具集 N 次就留下 N 条声明。长会话的累积由 `collapseSystemMessages` 在不支持中途 system message 的 provider 侧抹平，而非在此处回收。
2. **`context.tools` 不能直接当 `tools` 参数。** 它带 `execute` / `executionMode` 等运行时字段（[`agent/types.ts:514`](../packages/agent/src/types.ts:514)），必须先过 `toToolDeclaration`；而且"可执行"不等于"该声明"——扩展可以隐藏声明而保留执行能力（[`agent-session.ts:1858`](../packages/coding-agent/src/core/agent-session.ts:1858)）。更根本的是，只发当前集合会丢掉"某工具从第几轮起可用"这一时序信息，并使前缀缓存立即失效。
3. **锚点字段只是意图，执行集合有最终裁决权。** 对应测试 [`agent.test.ts:247`](../packages/agent/test/agent.test.ts:247)：待处理消息声称 `+second, -first`，但 `S_e` 仍是 `[first]`，最终 `+second` / `-first` 被剥离，只留 `sections`。
4. **与 `sections`、`tools` 的关系是并列而非嵌套。** 一条 system message 可以同时改提示词分段与工具集，`declareToolChanges` 只负责后者。
5. **测试锚点：** 增量声明的整体行为见 [`agent.test.ts:164`](../packages/agent/test/agent.test.ts:164)，合并进待处理 system message 见 [`agent.test.ts:212`](../packages/agent/test/agent.test.ts:212)，"执行集合胜出"见 [`agent.test.ts:247`](../packages/agent/test/agent.test.ts:247)。

---

# Pi Coding Agent 源码分析

包名：`@earendil-works/pi-coding-agent`。

> 旧笔记中“模式、执行流程、`createRuntime` 闭包”的骨架仍成立；主要变化是服务清单收缩、`AgentSession` 改为“投影 + 钩子”结构，以及新增 `importFromJsonl()`、诊断对象与工具 `exposure` 模型。

## 3.1 整体设计思路

### 3.1.1 定位：宿主，而不是内核

`pi-coding-agent` 的依赖只有 `pi-agent-core`、`pi-ai`、`pi-tui`、`pi-codemode`、`pi-mcp`，不含 `pi-durable`；`src` 内检索 `AgentHarness` 为零命中。它承接的是 `AgentHarness` 移出后留下的位置：

- `pi-agent-core` 回答“一轮怎么跑”：循环、双队列、事件、工具执行。
- `pi-coding-agent` 回答“这一轮该发什么上下文、能用哪些工具、跑在哪个目录、结果怎么落盘、扩展怎么插手”。

因此它不复制 `Agent` 的循环，而是把 `Agent` 当作可装饰的底座：循环里凡“只有宿主才知道”的环节，都通过 `prepareRequest` / `prepareNextTurn` / `finishTurn` / `beforeToolCall` / `afterToolCall` / `transformContext` 注入实现。这一条决定了后面所有分层与命名。

### 3.1.2 分层结构

自上而下逐层依赖，每一格是一种职责边界：

```text
┌────────────────────────────────────────────────────────────────────┐
│ 进程入口  cli.ts / rpc-entry.ts · setupCli() 设 title、undici、环境│
├────────────────────────────────────────────────────────────────────┤
│ main.ts  子命令分流 · 参数解析                                     │
│ 组装 createRuntime 闭包 · 选择运行模式                             │
├────────────────────────────────────────────────────────────────────┤
│ modes/  InteractiveMode(TUI) │ runPrintMode │ runRpcMode           │
│         只订阅 AgentSessionEvent，核心不认识界面                   │
├────────────────────────────────────────────────────────────────────┤
│ AgentSessionRuntime  持有当前 session 与 services                  │
│ new / resume / fork / import：先 teardown 再 createRuntime 重建    │
├────────────────────────────────────────────────────────────────────┤
│ AgentSessionServices  cwd 绑定的基础设施（仅 6 项）                │
│ cwd · agentDir · modelRuntime · settingsManager · resourceLoader   │
├────────────────────────────────────────────────────────────────────┤
│ createAgentSession  sdk.ts  编排器：造 Agent 与 AgentSession       │
├────────────────────────────────────────────────────────────────────┤
│ AgentSession  会话语义层（约 4.2k 行）                             │
│ 投影 · 压缩 · 重试 · 工具装载 · 扩展绑定 · 持久化                  │
├────────────────────────────────────────────────────────────────────┤
│ Agent  pi-agent-core  循环 · 双队列 · 事件 · 工具执行              │
├────────────────────────────────────────────────────────────────────┤
│ pi-ai  Message · Model · streamSimple                              │
└────────────────────────────────────────────────────────────────────┘
```

三个关键事实：

1. **`AgentSessionServices` 只是基础设施。** [`agent-session-services.ts:73`](../packages/coding-agent/src/core/agent-session-services.ts:73) 的内容为 `cwd / agentDir / modelRuntime / settingsManager / resourceLoader / diagnostics`。凭证在 `ModelRuntime` 内部（`RuntimeCredentials`），`ModelRegistry` 由 `AgentSession` 在 [`_buildRuntime()`](../packages/coding-agent/src/core/agent-session.ts:3761) 里现场创建，`ExtensionRunner` 完全归 `AgentSession` 所有。旧笔记把这三者列进 services 已不成立。
2. **服务与会话分两步创建。** [`createAgentSessionServices()`](../packages/coding-agent/src/core/agent-session-services.ts:135) 先按目标 cwd 建服务，[`createAgentSessionFromServices()`](../packages/coding-agent/src/core/agent-session-services.ts:214) 再用服务解析模型、思考等级、工具后调用 [`createAgentSession()`](../packages/coding-agent/src/core/sdk.ts:191)。原因写在接口注释里：投影、模型与工具选项必须针对**目标** cwd 解析，而不是启动时的 cwd。
3. **`AgentSessionRuntime` 是唯一会被替换的对象。** [`AgentSessionRuntime`](../packages/coding-agent/src/core/agent-session-runtime.ts:74) 持有当前 `AgentSession` 与 `AgentSessionServices`，并将创建它的工厂一起存下，`switchSession()` / `newSession()` / `fork()` / `importFromJsonl()` 都走同一条路径：先 `emitBeforeX` 求可否取消，再 `teardownCurrent()`（abort → `session_shutdown` → `dispose`），再 `createRuntime()`，最后 `rebindSession()` 让宿主重新订阅。宿主侧必须实现 `setRebindSession()`，否则替换后订阅会挂在旧会话上。

### 3.1.3 设计原则

**1. 会话是唯一事实源，`agent.state.messages` 只是投影。**

`SessionManager` 拥有 entry 树（JSONL + `parentId`），[`buildSessionProjection()`](../packages/coding-agent/src/core/session-manager.ts:544) 把“当前叶路径 + 最新压缩 + context edit”算成模型上下文。`AgentSession` 在每次请求前用投影覆盖 `Agent` 的依据：

- [`_installAgentRequestProjection()`](../packages/coding-agent/src/core/agent-session.ts:848) 在 `prepareRequest` 里把 `context.messages` 换成当前投影，`tools` 保留可执行实现。
- [`_refreshFinalizedContext()`](../packages/coding-agent/src/core/agent-session.ts:999) 在投影变化后写回 `agent.state.messages`，供 UI 与工具读取。

由此派生三个日常现象：`systemPrompt` 是 getter，从 [`buildSystemPromptSections()`](../packages/coding-agent/src/core/system-prompt.ts:128) 现算；工具集变更写成带 `toolsAdded` / `toolsRemoved` 的 system message，恢复会话时 [`_restoreToolsFromTranscript()`](../packages/coding-agent/src/core/agent-session.ts:1900) 重放得到当前装载；外部无法靠赋值 `agent.state.messages` 改写持久化历史（SDK 文档明确写了这一点）。

**2. 装饰 `Agent`，不 fork 它。**

`AgentSession` 构造函数里连装六个装置，全部包装 `pi-agent-core` 已有的可替换属性：

| 装置                                     | 位置                                                                                | 作用                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `_installAgentToolHooks`               | [`agent-session.ts:713`](../packages/coding-agent/src/core/agent-session.ts:713)   | `tool_call` / `tool_result` 交给扩展；顺带归一化工具结果中的图片   |
| `_installAgentRequestProjection`       | [`agent-session.ts:848`](../packages/coding-agent/src/core/agent-session.ts:848)   | 请求上下文取自投影；虚拟模型路由；阈值自动压缩                         |
| `_installAgentNextTurnRefresh`         | [`agent-session.ts:959`](../packages/coding-agent/src/core/agent-session.ts:959)   | 轮间压缩、重算系统提示与工具装载                                       |
| `_installAgentBoundaryHooks`           | [`agent-session.ts:947`](../packages/coding-agent/src/core/agent-session.ts:947)   | `turn_end` 边界事件，扩展可决定继续                                  |
| `_installHiddenDeclarationsProjection` | [`agent-session.ts:1857`](../packages/coding-agent/src/core/agent-session.ts:1857) | 按 `prepareLoadout` 的隐藏集合过滤工具声明                           |
| `_installAgentForcedPromptProjection`  | [`agent-session.ts:1877`](../packages/coding-agent/src/core/agent-session.ts:1877) | `before_agent_start` 的强制 prompt 只投影到请求头，不写入 transcript |

代价是控制流分散：一次请求的“消息从哪来、模型换成谁、是否先压缩”要在三个函数里拼出来。收益是核心保持供应商无关，宿主不必维护循环副本。

**3. cwd 绑定服务，靠工厂闭包重建。**

凡是与目录相关的东西（`.pi/settings.json`、`AGENTS.md`、项目扩展、会话目录）都封在 services 里。切换 cwd 不迁移状态，而是丢弃旧 runtime 后用同一个 factory 重建。工厂来自 [`main()`](../packages/coding-agent/src/main.ts:611) 内的闭包（[`main.ts:793`](../packages/coding-agent/src/main.ts:793)），捕获解析后的 CLI 参数、trust store 与诊断收集器。CLI 给出的资源路径在进入闭包前即 `resolveCliPaths()` 成绝对路径，避免换 cwd 后被重新解释。

**4. 信任边界在资源加载之前。**

[`DefaultResourceLoader.reload()`](../packages/coding-agent/src/core/resource-loader.ts:541) 先只加载“声明了 `project_trust` 处理器”的扩展，调用 [`resolveProjectTrusted()`](../packages/coding-agent/src/core/project-trust.ts:47) 拿到决定后执行 `settingsManager.setProjectTrusted()`，再完整加载项目设置与资源。顺序是硬约束：项目扩展是以进程权限执行的代码，不是数据。

**5. 工具是“定义优先”的。**

注册单位是 [`ToolDefinition`](../packages/coding-agent/src/core/extensions/types.ts:600)，带 `exposure`（[`types.ts:537`](../packages/coding-agent/src/core/extensions/types.ts:537)）、`defaultActive`、`promptSnippet`、`promptGuidelines`、`namespace`、`prepareLoadout`，再经 [`wrapToolDefinition()`](../packages/coding-agent/src/core/tools/tool-definition-wrapper.ts:27) 适配成 `AgentTool`。两个后果值得记住：

- “能否被模型调用”与“能否被其他工具调用”是两件事。`getActiveToolNames()` 给前者，`_getCallableTools()` 给后者；`codemode` / `deferred` 工具不声明也能被调。
- 系统提示里的工具清单是从定义派生的，所以 `prepareLoadout` 改描述或隐藏声明时，prompt 的 tools 段与 rules 段会一起变。

**6. 模式只做 I/O，核心不认识界面。**

[`resolveAppMode()`](../packages/coding-agent/src/main.ts:115) 把所有入口压成 `interactive | print | json | rpc`，三种非交互实现都只订阅 `AgentSessionEvent` 往外写。两个不显眼但关键的机制：

- [`takeOverStdout()`](../packages/coding-agent/src/core/output-guard.ts:45) 把 `process.stdout.write` 改道到 stderr，保证 JSON / RPC 的 stdout 不被第三方日志污染；`writeRawStdout()` 串行化写入并处理背压。
- 扩展有独立的 `ExtensionMode`（`tui | rpc | json | print`），UI 能力按模式降级，所以同一个扩展在各种模式下都能加载，只是可用的界面手段不同。

### 3.1.4 模块清单

| 目录 / 文件                                                                                      | 职责                                                                                                                                                              | 规模（行）                        |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| [`main.ts`](../packages/coding-agent/src/main.ts)                                               | 子命令分流、参数解析、组装 `createRuntime` 闭包、选择模式                                                                                                       | 963                               |
| [`cli/`](../packages/coding-agent/src/cli)                                                      | 参数解析、登录/登出、文件参数、启动 UI、会话选择                                                                                                                  | —                                |
| [`modes/interactive/`](../packages/coding-agent/src/modes/interactive)                          | TUI 模式：`pi-tui` 组件、主题、选择器、树视图                                                                                                                   | 其中 `interactive-mode.ts` 6669 |
| [`modes/print-mode.ts`](../packages/coding-agent/src/modes/print-mode.ts)                       | 单次执行，文本或 JSONL 事件流                                                                                                                                     | 165                               |
| [`modes/rpc/`](../packages/coding-agent/src/modes/rpc)                                          | stdin/stdout JSON 协议，含 `RpcClient`                                                                                                                          | —                                |
| [`core/agent-session-runtime.ts`](../packages/coding-agent/src/core/agent-session-runtime.ts)   | 会话替换（new / resume / fork / import）与服务重建                                                                                                                | 419                               |
| [`core/agent-session-services.ts`](../packages/coding-agent/src/core/agent-session-services.ts) | cwd 绑定服务工厂                                                                                                                                                  | 220                               |
| [`core/sdk.ts`](../packages/coding-agent/src/core/sdk.ts)                                       | 编排：模型解析、工具选择、`Agent` 与 `AgentSession` 创建                                                                                                      | 446                               |
| [`core/agent-session.ts`](../packages/coding-agent/src/core/agent-session.ts)                   | 会话语义：投影、压缩、重试、工具装载、扩展绑定、Bash                                                                                                              | 4162                              |
| [`core/session-manager.ts`](../packages/coding-agent/src/core/session-manager.ts)               | entry 树、JSONL 持久化、投影与压缩裁剪                                                                                                                            | 1837                              |
| [`core/extensions/`](../packages/coding-agent/src/core/extensions)                              | 扩展契约（`types.ts` 2069 行）、加载器、`ExtensionRunner`                                                                                                     | —                                |
| [`core/tools/`](../packages/coding-agent/src/core/tools)                                        | 内置工具定义与渲染器                                                                                                                                              | —                                |
| [`core/resource-loader.ts`](../packages/coding-agent/src/core/resource-loader.ts)               | 扩展、技能、模板、主题、上下文文件的发现与装载                                                                                                                    | 1191                              |
| [`core/settings-manager.ts`](../packages/coding-agent/src/core/settings-manager.ts)             | 全局 + 项目设置合并、信任状态                                                                                                                                     | 1248                              |
| [`core/model-runtime.ts`](../packages/coding-agent/src/core/model-runtime.ts)                   | 模型目录、凭证、provider 注册、虚拟模型路由                                                                                                                       | 1008                              |
| [`core/system-prompt.ts`](../packages/coding-agent/src/core/system-prompt.ts)                   | 结构化 system prompt 的分段构建与差量                                                                                                                             | 210                               |
| [`core/messages.ts`](../packages/coding-agent/src/core/messages.ts)                             | `bashExecution` / `custom` / 摘要等自定义消息与 [`convertToLlm()`](../packages/coding-agent/src/core/messages.ts:148)                                        | 179                               |
| [`extensions/`](../packages/coding-agent/src/extensions)                                        | 内置扩展：`llama.cpp`、`codemode`、`tool-search`、`mcp`（后三者 `replaceable`，见 [`index.ts:7`](../packages/coding-agent/src/extensions/index.ts:7)） | —                                |

`src` 合计约 71k 行，分布很不均匀：TUI 与会话语义占大部分，SDK 编排与运行时只有数百行。这本身说明设计取舍——复杂度压在“会话如何组织上下文”和“界面如何呈现”，而不是“如何拼装对象”。

### 3.1.5 与旧版结论的对照

| 旧笔记结论                                                      | 1.5.2 状态                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 多种运行模式，模式无关的核心 `AgentSession`                   | 成立。补充 `importFromJsonl()` 与扩展侧 `ExtensionMode`                                  |
| `AgentSessionServices` 是 cwd 绑定服务层                      | 成立，但**服务清单要改**：无 `AuthStorage` / `ModelRegistry` / `ExtensionRunner` |
| `createRuntime` 工厂闭包                                      | 成立。需补诊断对象、`setRebindSession()`、trust 解析时机                                   |
| 不使用 `AgentHarness`，自建会话 / 压缩 / 消息 / 扩展 / 提示词 | 成立。更准确的表述是：自建在**投影与钩子**上，不另写循环                               |
| 工具工厂 `createXxxTool(cwd, options)`                        | 成立，但一等公民是 `ToolDefinition`，工厂只是内置定义的构造方式                            |
| 会话 JSONL + `parentId` 树                                    | 成立。需强调 `SessionManager` 是上下文权威，`agent.state.messages` 是镜像                |
| 扩展可注册工具、命令、快捷键、UI                                | 成立。补充 `exposure` 模型、`prepareLoadout`、`replaceable` 内置扩展                   |

旧笔记没有、新增值得关注的部分：会话投影作为唯一事实源、六个装饰装置、工具 `exposure` 五态、内置扩展的可替换机制、stdout 接管与背压、把诊断作为返回值而非直接打印。

## 3.2 执行模式

### 3.2.1 执行模式一览

对外只有三个独立实现，但用户可感知的入口有四个（JSON 与文本同属 `runPrintMode()`）：

| 模式         | 入口文件                                                                                                           | CLI 触发方式                       | 生命周期       | 说明                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | -------------- | ----------------------------------------- |
| Interactive  | [`modes/interactive/interactive-mode.ts`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:469) | 默认（stdin 与 stdout 都是 TTY）   | 持续运行       | 完整 TUI：滚动区 + 输入坞，扩展可插入组件 |
| Print (text) | [`modes/print-mode.ts`](../packages/coding-agent/src/modes/print-mode.ts:33)                                      | `pi -p "…"`、流重定向、管道输入 | 单次执行后退出 | 只输出末条 assistant 文本                 |
| Print (json) | 同上                                                                                                               | `pi --mode json "…"`            | 单次执行后退出 | 输出 JSONL 事件流                         |
| RPC          | [`modes/rpc/rpc-mode.ts`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54)                                  | `pi --mode rpc`                  | 长期驻留       | stdin/stdout JSONL 双向协议               |
| RPC Client   | [`modes/rpc/rpc-client.ts`](../packages/coding-agent/src/modes/rpc/rpc-client.ts:56)                              | SDK 编程调用                       | 随宿主进程     | 不是模式，是 spawn 子进程的便利封装       |

判定集中在 [`resolveAppMode()`](../packages/coding-agent/src/main.ts:115)。CLI 层有两个容易混淆的类型：参数里的 [`Mode`](../packages/coding-agent/src/cli/args.ts:11) 是 `"text" | "json" | "rpc"`（输出接口），运行期的 [`AppMode`](../packages/coding-agent/src/core/project-trust.ts:13) 是 `"interactive" | "print" | "json" | "rpc"`（实际跑法），前者推后者：

```text
--mode rpc            → rpc
--mode json           → json
--print / 任一流非 TTY → print
其余                  → interactive
```

三个易错点：

1. **`--mode text` 不强制单次执行。** 它只是文本输出偏好；stdin 与 stdout 都是终端时仍进 `interactive`。真正强制一次性的是 `--print` 或流重定向（`docs/cli.md` 亦如此说明）。
2. **管道输入会降级模式。** [`main.ts:958`](../packages/coding-agent/src/main.ts:958) 读到 stdin 内容后，若当前是 `interactive` 则改为 `print`，所以 `cat x | pi` 不开 TUI。
3. **`json` 与 `print` 共用实现。** 二者都调 [`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33)，差别只是 [`toPrintOutputMode()`](../packages/coding-agent/src/main.ts:128) 给的 `"json" | "text"`；分发点在 [`main.ts:1010`](../packages/coding-agent/src/main.ts:1010) 起。

### 3.2.2 三种模式对比

| 维度              | Interactive                                        | Print / JSON                                                             | RPC                                                                      |
| ----------------- | -------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 核心类            | `InteractiveMode`                                | [`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33) | [`runRpcMode()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54) |
| I/O               | `pi-tui` 渲染终端                                | stdout 文本；JSONL 事件流                                                | stdin/stdout 双向 JSONL                                                  |
| 生命周期          | 持续，等待输入                                     | 单次后退出                                                               | 长期驻留，`Promise<never>` 挂住进程                                    |
| 输出内容          | 组件树                                             | 末条 assistant 文本 / 全部事件                                           | 响应 + 事件 + 扩展 UI 请求                                               |
| 扩展 UI           | 完整 TUI 上下文                                    | 无（落到 `noOpUIContext`）                                             | 代理到客户端，`ctx.hasUI` 为真                                         |
| `ExtensionMode` | `"tui"`                                          | `"print"` / `"json"`                                                 | `"rpc"`                                                                |
| 命令上下文动作    | 全套                                               | 全套，但多数 UI 方法无效                                                 | 全套                                                                     |
| 会话替换          | 支持 `/new`、`/resume`、`/fork`、`/import` | 支持                                                                     | 支持（对应 RPC 命令）                                                    |

三种模式都接收同一个 `AgentSessionRuntime`，因此**共同契约只有四条**：

| 契约                         | 交互模式                         | Print / JSON                                     | RPC                              |
| ---------------------------- | -------------------------------- | ------------------------------------------------ | -------------------------------- |
| `setRebindSession()`       | 重绑订阅并重画                   | 重绑订阅                                         | 重绑订阅与 UI 上下文             |
| `session.bindExtensions()` | `mode: "tui"` + 完整 UI 上下文 | `mode` 为 `print` / `json`，不传 UI 上下文 | `mode: "rpc"` + 代理 UI 上下文 |
| 订阅 `AgentSessionEvent`   | 转成 TUI 组件                    | 转成 JSONL 或末条文本                            | 转成 JSONL                       |
| stdout 处置                  | 直接使用                         | `takeOverStdout()`                             | `takeOverStdout()`             |

两点值得单独说明：

- **扩展绑定是可选加固，不是必需初始化。** [`AgentSession`](../packages/coding-agent/src/core/agent-session.ts:494) 的默认状态是 `_extensionMode = "print"` 且 `uiContext` 为 [`noOpUIContext`](../packages/coding-agent/src/core/extensions/runner.ts:331)。某个模式忘了绑定不会崩，只是扩展拿不到 UI、`ctx.hasUI` 为假。同一个扩展能在四种模式下加载，靠的就是 `ctx.mode` 与 `ctx.hasUI` 这两条判断，模式差异被收敛到扩展里，而不是让扩展去探测终端。
- **stdout 接管保护协议流。** [`takeOverStdout()`](../packages/coding-agent/src/core/output-guard.ts:45) 把 `process.stdout.write` 改道到 stderr，协议输出改走 `writeRawStdout()`——单队列串行写入，遇 `ENOBUFS` / `EAGAIN` 退避重试；上层可用 `waitForRawStdoutBackpressure()` 反压。触发条件是“非交互且不是纯元数据命令”（[`main.ts:703`](../packages/coding-agent/src/main.ts:703)），这样 `--help`、`--list-models` 仍能正常打印。

### 3.2.3 InteractiveMode 骨架

`interactive-mode.ts` 有 6669 行，但骨架只有四件事。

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

`handleEvent()` 的 `switch` 逐类处理：`message_update` 增量刷新流式组件，并就地创建 `ToolExecutionComponent`；`message_end` 定稿或标记错误；`tool_execution_end` 收尾；`compaction_end` 换成摘要组件。新增事件类型必须显式加分支，这是刻意的——每类事件的呈现差异太大，抽象反而更绕。

**4. 输入循环是“拉取 + 回调”双通道。**

```text
while (true) {
  userInput = await getUserInput()   // 先查 pendingUserInputs，再挂 onInputCallback
  await session.prompt(userInput)
}
```

编辑器提交时若已有等待者就直接交付，否则入队（[`interactive-mode.ts:3516`](../packages/coding-agent/src/modes/interactive/interactive-mode.ts:3516)）。这样启动期（`init()` 尚未结束）的输入不丢，用户也不用等循环转一圈。流式期间提交不走这条路径，而是 `prompt(text, { streamingBehavior: "steer" })`，把排队责任交给会话层；压缩期间另有 `compactionQueuedMessages` 暂存。

### 3.2.4 Print 与 JSON

[`runPrintMode()`](../packages/coding-agent/src/modes/print-mode.ts:33) 只有 165 行。

```text
bindExtensions(mode) → 订阅事件
  ├─ json：写 session header 一行，然后每个事件写一行
  └─ text：跑完所有 prompt 后取末条 assistant 消息写正文
finally: runtimeHost.dispose()
```

三个细节：

- **JSON 事件经过裁剪。** [`toJsonEvent()`](../packages/coding-agent/src/modes/json-event.ts) 剥掉 `message_update` 里的 `partial` 快照，只留增量、usage 与工具调用 id/名称。整条消息在 `message_start` 与 `message_end` 各给一次，中间不重复传输。
- **退出码有语义。** `text` 模式下 `stopReason` 为 `error` / `aborted` 时写 stderr 并返回 1，`length` 时写截断提示并返回 1。
- **信号处理器保留到 dispose 完成。** 注释说明是为了不在 MCP token 刷新中途被杀；重复信号才强杀。

### 3.2.5 RPC 与 RpcClient

[`runRpcMode()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:54) 的返回类型是 `Promise<never>`，末尾以 `return new Promise(() => {})` 挂住进程，靠信号或 stdin EOF 退出。

**消息分三类，靠 `type` 区分：**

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
3. **关闭是三重闸门。** [`checkShutdownRequested()`](../packages/coding-agent/src/modes/rpc/rpc-mode.ts:763) 要求 `inputReady && activeCommands === 0 && session.isIdle` 同时成立才真正退出；单个 SIGTERM 只触发一次优雅关闭，重复信号才强杀。
4. **命令处理是并发许可、响应保序。** `prompt` 立即返回、响应在 preflight 成功后才发，其余命令 `await` 后返回；每条响应写完都 `await waitForRawStdoutBackpressure()`，避免管道阻塞时内存堆积。

[`RpcClient`](../packages/coding-agent/src/modes/rpc/rpc-client.ts:56) 是配套客户端：`spawn("node", [cli.js, "--mode", "rpc", ...])`，按请求 `id` 关联响应，事件通过监听器回调。它属于 SDK 便利层，不属于模式本身；跨语言集成时按 `docs/rpc.md` 的协议直接实现即可。

### 3.2.6 与旧版对照

| 旧结论                                               | 1.5.2 状态                                                                                        |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 三种模式（Interactive / Print / RPC）+ `RpcClient` | 成立。但 print 与 json 是同一函数；`--mode text` 不强制单次执行                                 |
| InteractiveMode 基于 pi-tui 全屏渲染                 | 部分过时。现在有 regular 主屏与 fullscreen 备用屏，可运行时切换且组件树复用                       |
| 各模式只负责 I/O 层                                  | 成立。需补两条隐性契约：`setRebindSession()` 与 stdout 接管                                     |
| TUI 结构：Header / Messages / Editor / Footer        | 成立。需改成“滚动区 + 固定输入坞”，并补扩展可插入的 above/below 组件                            |
| （旧版无）                                           | 新增：`toJsonEvent` 剥 partial、LF-only JSONL、RPC 扩展 UI 代理、关闭三重闸门、管道输入降级模式 |

## 3.3 整体执行流程

旧版把“启动”和“运行”画在同一张五阶段图里，1.5.2 需要拆开：启动流程每个进程一次，单次运行流程每个 prompt 一次，而后者在 `AgentHarness` 移出后明显变复杂了。

### 3.3.1 启动流程

以 `pi -p "hello"` 为例，从进程入口到进入某个模式：

```text
cli.ts / rpc-entry.ts
  └─ setupCli()        title · PI_CODING_AGENT · 屏蔽 emitWarning · undici
      └─ main(argv)
          │
          ├─ Phase 1  早退型子命令（不建 runtime）
          │   ├─ auth / package / config / mcp 子命令
          │   └─ Windows 自更新残留清理 · cleanupManagedInstall
          │
          ├─ Phase 2  参数与元信息
          │   ├─ parseArgs → 诊断（error 直接退出）
          │   ├─ --version · --export
          │   ├─ resolveAppMode() + takeOverStdout()
          │   └─ --fork / --session-id / rpc+@file 的互斥检查
          │
          ├─ Phase 3  启动期设置与会话选择
          │   ├─ bootstrapSettingsManager (projectTrusted: false) → httpProxy
          │   ├─ runMigrations(cwd)
          │   ├─ startupSettingsManager → 首启向导（仅 interactive）
          │   ├─ sessionDir = --session-dir ?? ENV ?? 设置默认
          │   ├─ createSessionManager()
          │   │     --fork / --session / --resume / --continue /
          │   │     --session-id / --no-session / 默认新建
          │   └─ getMissingSessionCwdIssue()
          │         交互：选择器（continue / fork）；非交互：报错退出
          │
          ├─ Phase 4  createRuntime 闭包（可被会话替换重复调用）
          │   ├─ 项目信任判定（可能交互询问）
          │   ├─ SettingsManager.create(cwd, agentDir, { projectTrusted })
          │   ├─ createAgentSessionServices()
          │   │     └─ DefaultResourceLoader.reload()
          │   │           ├─ loadProjectTrustExtensions → resolveProjectTrust
          │   │           └─ 正式加载 extensions / skills / prompts / themes / AGENTS.md
          │   ├─ 收集 diagnostics（trust · services · settings · extension errors）
          │   ├─ resolveModelScope(--models)
          │   ├─ buildSessionOptions(--model / --thinking / --tools / ...)
          │   ├─ --api-key → ModelRuntime.setRuntimeApiKey()
          │   └─ createAgentSessionFromServices()
          │         └─ createAgentSession()  [sdk.ts]
          │             ├─ 恢复或选择模型、思考等级
          │             ├─ new Agent({ streamFn, convertToLlm, transformContext,
          │             │             steeringMode, followUpMode, ... })
          │             └─ new AgentSession({ agent, sessionManager, ... })
          │                   ├─ 订阅 agent 事件 → _handleAgentEvent
          │                   ├─ 六个投影/钩子装置
          │                   └─ _buildRuntime() → 工具注册表 + ExtensionRunner
          │
          ├─ Phase 5  createAgentSessionRuntime(factory)
          │   ├─ 持有 AgentSession + services，保存 factory 供后续替换
          │   └─ 用真实设置重新应用 capability overrides / http 超时
          │
          ├─ Phase 6  元信息命令与模式分发
          │   ├─ --help / --list-models → 打印后退出（需 runtime 才能列扩展 flag）
          │   ├─ 读 stdin：非 rpc 时读；读到内容且为 interactive → 降级 print
          │   ├─ prepareInitialMessage（@file + 管道内容）
          │   ├─ initTheme
          │   ├─ 非交互报告诊断；有 error 或无模型 → 退出
          │   └─ rpc → runRpcMode · interactive → new InteractiveMode().run()
          │      print/json → runPrintMode()
          │
          └─ Phase 7  清理
              ├─ runtimeHost.dispose() → session.dispose() + settleCredentialWrites
              └─ stopThemeWatcher() · restoreStdout() · killTrackedDetachedChildren
```

四处需要点明的安排：

1. **两个 SettingsManager。** [`main.ts:644`](../packages/coding-agent/src/main.ts:644) 的 `bootstrapSettingsManager` 以 `projectTrusted: false` 创建，只用来读 httpProxy 和后面算 `sessionDir`；[`main.ts:720`](../packages/coding-agent/src/main.ts:720) 才建正式的 `startupSettingsManager`。真正的项目设置要等 trust 判定之后，在 `createRuntime` 里才出现。
2. **cwd 先定，服务后建。** [`main.ts:739`](../packages/coding-agent/src/main.ts:739) 到 [`main.ts:744`](../packages/coding-agent/src/main.ts:744) 之间只做会话选择，因为 `--session` / `--resume` 可能指向另一个项目。源码注释明确写了 `startupSettingsManager` 仅用于此阶段的 sessionDir 查找。
3. **`--help` 与 stdin 都在 runtime 之后。** 帮助要列出扩展注册的 flag，所以必须先把扩展加载完；管道输入虽然会降级模式，但同样省不掉 runtime 的构建成本。这两条是同一个原因：**扩展与资源是帮助文本和输入语义的来源**。
4. **Phase 7 的 dispose 会等凭证写完。** [`AgentSessionRuntime.dispose()`](../packages/coding-agent/src/core/agent-session-runtime.ts:415) 除了 abort 与 `session_shutdown`，还 `await modelRuntime.settleCredentialWrites()`（[`agent-session-runtime.ts:423`](../packages/coding-agent/src/core/agent-session-runtime.ts:423)），避免 OAuth 刷新到一半退出而丢掉新 token。

### 3.3.2 单次运行流程

每个 prompt 走一遍。旧版没有单独展开这一段，但它是 1.5.2 变化最大的地方。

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

**1. `agent.prompt()` 返回不等于结束。** `pi-agent-core` 的循环只跑到“没有工具调用、没有排队消息”为止；重试、溢出后的压缩重试、`agent_before_settle` 要求的继续，都由外层 `while` 再调一次 `agent.continue()`。所以 SDK 文档说 `prompt()` 要“包含自动重试”后才 resolve。

**2. 运行前会先压缩。** [`_prepareRun`](../packages/coding-agent/src/core/agent-session.ts:1996) 开头用上一条 assistant 的用量做 `_checkCompaction`，避免把已经超限的上下文再发一次。这条和 `_handlePostAgentRun` 里的检查是同一函数，参数不同：运行前 `skipAbortedCheck = false`，所以被中止的响应也参与判断。

**3. 事件顺序：扩展 → 公开监听者 → 持久化。** [`_handleAgentEvent`](../packages/coding-agent/src/core/agent-session.ts:1164) 里 `_emitExtensionEvent()` 先跑，然后 `_emit()` 通知模式层，最后 `message_end` 时才 `sessionManager.appendMessage()`。所以扩展看到的事件早于落盘一步，但 `message_end` 返回后 transcript 一定已含该条。

还有一个与 3.1 呼应的细节：`_prepareRun` 发出的起始消息里，system 补丁可能排在最前。这不是“额外加一条提示词”，而是 3.1.3 里“会话是唯一事实源”的实现方式——提示词与工具装载的变化都以可回放的 system message 形式进入 transcript。

### 3.3.3 与旧版对照

| 旧结论 | 1.5.2 状态 |
| --- | --- |
| 五阶段一张图，启动与运行混写 | 需拆成启动流程与单次运行流程两条 |
| Phase 2a 含 `AuthStorage` / `ModelRegistry` | 已并入 `ModelRuntime`；`AgentSessionServices` 只剩 6 项 |
| 未提信任判定时机 | trust 在 `resourceLoader.reload()` 内部、正式资源加载之前 |
| 未提 `--help` 位置 | `--help` / `--list-models` 在 runtime 之后，因为要列扩展 flag |
| 未提 stdin 降级 | 管道输入把 interactive 改成 print，且发生在 runtime 之后 |
| 未提运行后循环 | `_handlePostAgentRun` / `_runBeforeSettleBoundary` 是 1.5.2 的核心新增 |
| Phase 5 清理 | 基本成立，需补 `settleCredentialWrites()` |

## 3.4 组件实现细节讨论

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
