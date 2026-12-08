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
