# Pi 源码研究（v1.5.2）

> 分析版本：**v1.5.2**（tag `v1.5.2`，2026-11-10）｜分支：`v1.5.2-learn`
>
> 旧版笔记：[Pi-Learn-v0.80.3.md](./Pi-Learn-v0.80.3.md)（冻结快照，仅供回溯）
>
> 本文只记录**已在源码中核实过的结论**。尚未分析的部分标记为 `[待补充]`，
> 结构会随研究推进调整；行号一律不写，只写文件与符号，避免版本漂移后失效。

# 目录

[TOC]

---

# 零、版本跨度速览

## 0.1 规模

`v0.80.3`（2026-06-30）→ `v1.5.2`（2026-11-10），约 4.5 个月。

| 范围 | 提交 | 文件 | 增/删 |
| --- | --- | --- | --- |
| 全仓库 | 2945 | 4107 | +741742 / -72086 |
| `packages/agent` | — | 61 | +3121 / -11886 |
| `packages/ai` | — | 438 | +51107 / -27553 |
| `packages/coding-agent` | — | 686 | +95576 / -24450 |
| `packages/tui` | — | 119 | +19369 / -1660 |

`packages/agent` 的删除量大于新增量，是因为整个 `harness/` 被移出（见 0.3）。

## 0.2 包结构变化（已确认）

| v0.80.3 | v1.5.2 |
| --- | --- |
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

**结论：旧笔记第四、五章（Agent Harness + Session）不作修订，直接作废；
同类设计去 `packages/durable` 重新研究（见第三章）。**

---

# 一、pi-ai（`@earendil-works/pi-ai`）

> 旧笔记的第一章基本仍然成立，只需替换断链与 TypeBox 相关内容。

## 1.1 阅读入口

- `packages/ai/src/index.ts` —— 核心入口，**只做纯导出、无副作用**
- `packages/ai/src/types.ts` —— `Message`/`Model`/`Provider`/`StreamOptions` 等
- `packages/ai/src/models.ts` —— `Models` 集合与 `createProvider()`
- `packages/ai/src/providers/all.ts` —— `builtinModels()` / `getBuiltinModel()` 等静态查询
- `packages/ai/src/providers/deepseek.ts` —— 单个内置 provider 的最小样例
- `packages/ai/src/api/openai-completions.ts` —— 单个 API 实现的最小样例

## 1.2 入口点划分（已确认）

`package.json` 的 `exports` 明确了副作用边界：

| 子路径 | 内容 |
| --- | --- |
| `.`（主入口） | 核心类型与工具；不加载 catalog、provider 工厂、API registry、OAuth、compat |
| `./models` | 只含模型集合与 provider 构造，不加载 TypeBox / 内置 catalog / provider SDK |
| `./compat` | 旧版全局 API（`stream`/`complete`/`streamSimple`/`completeSimple`、`getModel` 等别名） |
| `./providers/*` | 各 provider 工厂（`deepseekProvider()`、`openaiProvider()`…） |
| `./api/*` | 各 API 实现，多为 `*.lazy.ts` 动态 `import()` |

`index.ts` 里的注释原文是 "Core only, side-effect free"，可以作为判断某能力放哪里的依据。

## 1.3 三层抽象（旧结论仍成立）

- `Models`：统一注册表，持有 provider、模型列表、auth 解析，并提供 stream/complete。
- `Provider`：运行单元，含 id/name/auth/模型列表/`api` 实现。
- `Model`：纯数据（id、name、api、provider、baseUrl、cost、contextWindow、maxTokens…），不含请求方法。

## 1.4 与 v0.80.3 的 API 差异（已确认）

| 变化 | 影响 |
| --- | --- |
| 1.5.0 起主入口不再 re-export TypeBox（`Type`/`Static`/`TSchema`），`typebox` 不再是依赖 | 工具 schema 改用 `@earendil-works/pi-schema` 的 `obj`/`str`/`Static`，或直接从 `typebox` 导入 |
| 1.5.0 工具参数校验改由 pi-schema 完成（`compile(schema,{coerce:true}).parse()`） | 错误文案、强制转换规则都变了；纯 JSON Schema 工具（如 MCP）也获得同样转换 |
| `StringEnum()` 仍从 pi-ai 导出 | 但返回类型是 pi-schema 的 `Schema<T>` |
| 0.99.0 图像模型并入统一 `Provider`/`Models` | `createImagesModels()` 等一批 API 删除，改用 `models.getModelOfType("image", ...)` / `models.generateImages()` |
| 0.84.0 认证/刷新全链路要求 `AbortSignal`；`RefreshModelsContext.store` → `context.stored` + `context.publish()` | 自定义 provider 的 `refreshModels` 需要改写 |
| 1.4.0 新增 client identity / `User-Agent` 格式变化 | `Models` 与请求选项都受影响 |

## 1.5 provider 目录组织（已确认）

- 每个 provider 拆成 `<provider>.ts`（工厂 + auth）与 `<provider>.models.ts`（catalog 条目）。
- 模型 catalog 的生成规则从单一脚本搬到 `packages/ai/catalog/` 下的每 provider 一个定义文件，
  生成产物 `providers/data/*.json` 与 `models.generated.ts` 是 gitignored 的，需 `npm run hydrate:model-data`。
- **缺 data 目录时，模型 ID 的字面量联合会塌缩成 `never`**，导致所有 `getModel(provider, id)` 调用类型报错。
  这是搭环境时最容易踩的坑。

## 1.6 待补充

- [待补充] `catalog/` 定义文件到最终 catalog 的生成管线细节
- [待补充] `pi-messages` / `radius` / classifier / image 各 API 的实现差异
- [待补充] `compat.ts` 里 `legacy-api-aliases` 的具体映射

---

# 二、pi-agent-core（`@earendil-works/pi-agent-core`）

## 2.1 包的边界（已确认）

`packages/agent/src` 从 25 个文件减到 6 个：

```
src/
├── agent.ts        Agent 类（有状态封装、事件、队列）
├── agent-loop.ts   无状态循环：runAgentLoop / runLoop / 工具执行
├── proxy.ts        代理流（经服务端路由 LLM 调用）
├── stream-fn.ts    setDefaultStreamFn（0.81.0 引入的全局兜底）
├── types.ts        全部类型
└── index.ts        仅 5 行 re-export
```

`package.json` 的 `exports` 只剩 `"."`，`./node`、`./harness/*` 均已不存在。

## 2.2 分层（已确认）

```
AgentSessionRuntime / AgentSession     ← pi-coding-agent 自建
        │ agent.prompt() / continue()
        ▼
Agent（有状态封装）                     ← packages/agent/src/agent.ts
        │ runAgentLoop(...)
        ▼
runLoop（双层循环，无状态）              ← packages/agent/src/agent-loop.ts
        │ streamFunction
        ▼
pi-ai（LLM 访问）
```

与旧版相比少了一条平行路径：**不再有 `AgentHarness` 与 `Agent` 并存**。

## 2.3 Agent 类（已确认）

公共面：`prompt()` / `continue()` / `steer()` / `followUp()` / `abort()` / `reset()` /
`subscribe()` / `peekQueuedMessages()` / `peek()`，属性 `state`、`signal`、
`steeringMode`、`followUpMode`、`identity`、`prepareNextTurn`、`prepareRequest`、`finishTurn`。

两个队列的语义未变：

- `steeringQueue`：下一轮 LLM 请求之前注入，用于中途干预。
- `followUpQueue`：内层循环判定要停止时才注入，用于追加任务。
- 两者都支持 `"all"` / `"one-at-a-time"`。

注：`nextTurn()` / `nextTurnQueue` **从来不在 `Agent` 上**，旧笔记里把它写成 Agent 的 API 是错的。

## 2.4 底层循环（已确认，与旧版差异较大）

`runAgentLoop(prompts, context, config, emit, signal, streamFn)`：把 prompts 追加到
`context.messages` 得到 `currentContext`，同时用 `newMessages` 记录本次新增的消息，
最终返回 `newMessages`。两个数组职责不同，不是重复存储。

`runLoop` 仍是双层循环，但轮次内的顺序变了：

1. 内层循环开头：若上一轮已完成，调用 `prepareNextTurn` 拿新快照
   （**0.84.4 起只在确定还要再跑一轮时才调用**），然后 emit `turn_start`。
2. `declareToolChanges()`：把 `context.tools` 与 transcript 的差量写进 system message
   （`toolsAdded` / `toolsRemoved`）。
3. 注入 prepared + pending（steering）消息。
4. `prepareRequest()`：每次请求前都跑，含第一次；可替换 context/model/thinking。
5. `streamAssistantResponse()`。
6. 若 `stopReason` 为 `error`/`aborted`：调用 `finishTurn`，emit `turn_end` + `agent_end`，直接返回。
7. `executeToolCalls()`；`stopReason === "length"` 时整批工具调用直接判失败，不执行。
8. `finishTurn()` → emit `turn_end`；返回 `{action:"end"}` 则结束，`{action:"continue"}` 则保证再发一次请求。

关键 API 变化：

| v0.80.3 | v1.5.2 |
| --- | --- |
| `shouldStopAfterTurn` | **删除**，改用 `finishTurn`（返回 `{action}`；在 `turn_end` 之前、正常/错误/中止响应都会调用） |
| — | 新增 `prepareRequest` |
| `prepareNextTurn` 每轮结束后调用 | 挪到内层循环开头，且只在确定继续时调用 |
| — | 新增 `declareToolChanges` |

`AgentLoopConfig` 现在 `extends SimpleStreamOptions`，所以流式选项与循环配置合为一体。

## 2.5 工具执行（基本未变）

`prepareToolCall`（查 tool → `prepareArguments` → `validateToolArguments` → `beforeToolCall`）
→ `execute`（顺带 emit `tool_execution_update`）→ `finalizeExecutedToolCall`（`afterToolCall`）
→ `createToolResultMessage`。`sequential` / `parallel` 两种模式与旧版一致。

新增：`BeforeToolCallResult.terminate`（0.84.1）、`durationMs` 写入工具结果与
`tool_execution_end`（1.1.0）、`runToolCall()` 作为单次调用的导出封装。

## 2.6 工具 schema 类型（1.5.0）

`AgentTool<TParameters extends object>`，`params` 由 `AgentToolParams<TParameters>` 推导；
schema 可以是 pi-schema builder、TypeBox schema 或普通对象，其它情况退化为 `unknown`。

## 2.7 待补充

- [待补充] `declareToolChanges` 在工具增删/回放场景下的完整规则
- [待补充] `proxy.ts` 与 `stream-fn.ts` 的职责边界
- [待补充] `prepareRequest` 与 `prepareNextTurn` 的典型用法（coding-agent 怎么用）

---

# 三、pi-durable（`@earendil-works/pi-durable`）

## 3.1 定位（已确认）

- 包描述：`Durable conversation, task, and document runtime for Pi`
- README 自述为 **Experimental**，API 不保证兼容
- 核心承诺：会话、模型轮次、工具调用在展示前先提交到存储；进程中途死亡后重开存储可继续；
  死掉的请求记为一次失败尝试并重试
- 依赖 `@earendil-works/pi-ai`（模型访问）与 `@earendil-works/chord`（文档状态）

## 3.2 目录结构（已确认）

```
src/
├── harness/     Harness、defineTool/defineExtension、task-graph、inbox、scheduler、telemetry
├── session/     createSession、forks、transaction、writer、conversation-tails
├── storage/     memory / jsonl / sqlite / store 四种后端 + scan
├── tools/       read / write / edit / bash / image / file-mutation-queue
├── codemode/    沙箱执行 + models 描述
├── tool-search/ 工具检索
├── env/         ExecutionEnv（Node 实现、行扫描、watch）
├── images/      图像处理（Cloudflare、EXIF、photon-wasm）
└── documents.ts / tasks.ts / timers.ts / search.ts
```

对外主要导出：`Harness`、`createSession`、`createRegistry`、`MemoryStorage`、
`defineTool`/`defineExtension`/`hook`、`defineTask`/`runEndTask`。

## 3.3 待补充

- [待补充] `Harness` 的 open/root/恢复流程（对照旧笔记的 AgentHarness 状态模型）
- [待补充] `session/` 的 lane/transaction 设计与 v4 Session 的关系
- [待补充] 四种 storage 后端的取舍与一致性保证（另见 `docs/group-commit.md`、`docs/spec.md`、`docs/suspendable/`）
- [待补充] task-graph / timers / inbox 的调度语义

---

# 四、pi-coding-agent（`@earendil-works/pi-coding-agent`）

> 旧笔记第二章（模式、执行流程、`createRuntime` 闭包）基本仍成立，只有服务清单与钩子签名需要修正。

## 4.1 分层（已确认，仍适用）

```
modes/            InteractiveMode（TUI） | runPrintMode | runRpcMode | RpcClient
AgentSessionRuntime     运行时管理 · newSession/fork/switchSession/replace
AgentSessionServices    cwd 绑定服务工厂
sdk.ts                  createAgentSession() 编排器
AgentSession            core/agent-session.ts，包装 pi-agent-core 的 Agent
Agent / runAgentLoop    pi-agent-core
pi-ai
```

`main.ts` 里仍有 `createRuntime: CreateAgentSessionRuntimeFactory` 闭包，捕获 CLI 参数、
切换 cwd 时重建全部服务。

## 4.2 服务层变化（已确认）

- `AgentSessionServices` 现在只返回 `cwd`、`agentDir`、`modelRuntime`、`settingsManager`、
  `resourceLoader`、`diagnostics`。
- **`AuthStorage` 与 `ModelRegistry` 不再是服务层的组成部分**：
  `core/model-runtime.ts` 的 `ModelRuntime implements Models`，统一了 catalog、auth、
  credential 同步；`ModelRegistry` 退化为 `new ModelRegistry(modelRuntime)` 的兼容薄壳，
  仅保留给扩展 API 使用。
- `AgentSession.prompt()` 的认证检查从 `modelRegistry.hasConfiguredAuth(...)` 变为
  `modelRuntime.hasConfiguredAuth(...)`。
- 扩展钩子 `emitBeforeAgentStart(trigger, baseSystemPromptOptions)`，参数已与旧版不同。

## 4.3 自建基础设施（结论仍成立）

`packages/coding-agent/src` 中 `AgentHarness` **0 处引用**，会话、压缩、消息、系统提示词、
技能全部自建：`core/session-manager.ts`（parentId 树 + JSONL）、`core/compaction/`、
`core/messages.ts`、`core/system-prompt.ts`、`core/skills.ts`。
旧笔记 4.4 的对照表需要把左列从 "AgentHarness" 换成 "pi-durable"。

## 4.4 新增能力（已确认）

- `src/extensions/{codemode,llama,mcp,tool-search}`：把 MCP、codemode、工具检索做成内置扩展。
  新增依赖 `@earendil-works/pi-codemode`、`@earendil-works/pi-mcp`。
- `core/mcp-servers.ts`、`core/radius.ts`、`core/radius-mcp.ts`。
- `core/tools/powershell.ts`（Windows shell 工具）、`core/tools/renderers/`。
- `modes/interactive/` 拆成 `tui-renderer.ts`、`chat-viewport.ts` + 60 多个 `components/`。
- 1.0.0 起 TUI **默认全屏**（`tuiMode: "regular"` 可回退）。

## 4.5 待补充

- [待补充] codemode 的沙箱边界与工具暴露策略
- [待补充] MCP 客户端生命周期、OAuth、tool_search 的加载时机
- [待补充] `ModelRuntime` 的 credential 同步与 catalog 刷新
- [待补充] `AgentSession.prompt()` 现有完整流程（对照旧笔记 4.9 重画）

---

# 五、其他包

| 包 | 定位（来自 package.json description） |
| --- | --- |
| `pi-schema` | 不依赖 eval 的 JSON Schema 校验，draft 2020-12 / 7，编译成普通闭包 |
| `pi-codemode` | 沙箱 JS 执行，唯一能力是调用注入的工具 |
| `pi-mcp` | 独立的 MCP 客户端 |
| `pi-telemetry` | 厂商中立的遥测契约与 schema 工具 |
| `pi-env` | pi-durable 的远程执行环境（SSH 部署的小守护进程 + 客户端） |
| `chord` | 跨进程的对象运行时：contracts、documents、store、links、插件热重载、HTTP/workers |
| `pi-evals` | 评测集与 harness |
| `pi-tui` | 终端 UI 库，差分渲染 |

[待补充] 各包之间的实际依赖关系图。

---

# 六、与旧笔记的对应关系

| 旧笔记（v0.80.3） | 本文状态 |
| --- | --- |
| Pi Ai 源码分析 | 保留，补 1.4/1.5 |
| Agent Core 一、入口与执行链条 | 已重写（2.1/2.2） |
| Agent Core 二、设计原则 | 1 条作废（两条并行上层路径），其余仍成立 |
| Agent Core 三、循环逻辑 | 已重写（2.4） |
| Agent Core 四、Agent Harness | **作废**，改看第三章 |
| Agent Core 五、Session 设计 | **作废**，改看第三章 |
| Coding Agent 全章 | 保留，修正 4.2；补 4.4 |
| Skill 加载（两套实现） | pi-agent-core 侧作废；coding-agent 侧仍有效 |

---

# 七、待办

- [ ] `pi-agent-core` 的 `declareToolChanges` 规则补全
- [ ] `pi-durable` 第三章展开（重点：Harness 状态模型、session 恢复、storage 一致性）
- [ ] `pi-coding-agent` 的 codemode / MCP / tool_search 专题
- [ ] `pi-ai` 的 catalog 生成管线
- [ ] `agent-learn/` 下两个练习脚本按 v1.5.2 API 修订，修好后把 `agent-learn/*` 重新加入根 `tsconfig.json` 的 `include`
