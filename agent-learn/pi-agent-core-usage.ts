// 练习 pi-agent-core 使用
//
// 目标版本：@earendil-works/pi-agent-core v1.5.2（源码见 packages/agent/src，说明见 packages/agent/README.md）。
//
// 相比 v0.80.3 版本的脚本，主要差异：
//   - v1.0.0 起 harness 被整体移出 pi-agent-core：AgentHarness、Session/SessionRepo、
//     ExecutionEnv、skills / prompt templates、compaction、branch summary 都不在了，
//     持久化能力迁到 @earendil-works/pi-durable。因此删除 showAgentHarness* 系列示例。
//   - Agent 的 streamFn 变为必填；pi-ai 主入口不再导出 TypeBox，工具 schema 改用 pi-schema。
//   - AgentContext 只剩 messages / tools，systemPrompt 以 system message 的形式存在。
//   - v0.87.0 用 finishTurn 取代 shouldStopAfterTurn，并新增 prepareRequest。
//   - 新增 runToolCall、streamProxy、setDefaultStreamFn、peekQueuedMessages、工具 durationMs 等能力。
//
// 运行方式（仓库根目录，Node v22.19+ 自带 TS 剥离，但需要用 source-resolver 解析 workspace 别名）：
//   node --import ./packages/coding-agent/src/experimental/source-resolver.ts \
//     agent-learn/pi-agent-core-usage.ts
//   只运行某个示例：在上面命令末尾追加示例名，例如 showFauxProviderOffline。
// 除 showFauxProviderOffline（纯内存、无需网络）外，其余示例都依赖本地 Ollama，
// 或把 USED_MODEL 换成 deepseek + DEEPSEEK_API_KEY 环境变量。
// ---------------------------- pi-ai ----------------------------
import type { 
  // 注意：Static / TSchema 不再由 pi-ai 导出（TypeBox 已不是依赖），
  // 它们现在来自 @earendil-works/pi-schema，见下方该包的 import。
  Api, KnownProvider, Model, 
  CreateModelsOptions, CreateProviderOptions,
  Provider, MutableModels, Models,
  ModelThinkingLevel, Transport, 
  StreamOptions, SimpleStreamOptions, ProviderStreamOptions,
  Context, Tool, ToolCall, Usage, StopReason,
  AssistantMessage, UserMessage, ToolResultMessage, Message,
  AssistantMessageEvent,
  // OpenAI兼容性配置类型
  OpenAICompletionsCompat,
  // 缓存和会话相关
  CacheRetention, ClientIdentity,
  // 凭证相关
  CredentialStore, AuthResult,
} from "@earendil-works/pi-ai";
// ------ 新版的 Provider + Models API ------
import { 
  builtinModels, builtinProviders, 
  getBuiltinModels, getBuiltinProviders, getBuiltinModel,
} from '@earendil-works/pi-ai/providers/all';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import {
  // Type,  // TypeBox 的构造函数同样不再由 pi-ai 导出，改用 @earendil-works/pi-schema
  createModels, createProvider, getSupportedThinkingLevels, hasApi,
  clampThinkingLevel, calculateCost, modelsAreEqual,
  InMemoryCredentialStore,
  // AssistantMessageEventStream 只在 pi-ai 中以 type 形式导出，
  // 若需要它的值（例如自己 push 事件），请用 createAssistantMessageEventStream()
  type AssistantMessageEventStream, 
  validateToolArguments, validateToolCall,
  // 认证相关
  envApiKeyAuth,
  // 测试用 Faux Provider
  fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall,
  // TypeBox 风格辅助工具（返回的是 pi-schema 的 Schema<T>）
  StringEnum,
} from "@earendil-works/pi-ai";
// OpenAI-completions API 实现（lazy 加载，用于自定义 Provider）
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
// 工具 schema 构造器：v1.5.0 起由 @earendil-works/pi-schema 提供。
// obj() 默认生成闭合对象（additionalProperties: false），Static<T> 是 schema 对应的值类型。
import { obj, opt, str, num, bool, type Static } from "@earendil-works/pi-schema";
// ---------------------------- pi-agent-core ----------------------------
import type {
  AgentOptions, AgentInitialState,
  // 来自 agent/types.ts
  AgentLoopConfig, AgentMessage, AgentState, AgentContext, AgentEvent, 
  AgentTool, AgentToolParams, AgentToolCall, AgentToolResult, AgentToolCallOutcome,
  ToolExecutionMode, QueueMode,
  BeforeToolCallContext, AfterToolCallContext,
  BeforeToolCallResult, AfterToolCallResult,
  ThinkingLevel, AgentLoopTurnUpdate, PrepareNextTurnContext,
  // v0.87.0 起用于替代 shouldStopAfterTurn 的一组类型
  AgentTurnContext, AgentTurnDecision, FinishTurn,
  PrepareRequest, PrepareRequestContext, AgentRequestUpdate,
  StreamFn,
} from "@earendil-works/pi-agent-core";
import { 
  // 来自 agent/agent.ts
  Agent, 
  // 来自 agent/agent-loop.ts
  agentLoop, agentLoopContinue, runAgentLoop, runAgentLoopContinue, runToolCall,
  // 来自 agent/proxy.ts 与 agent/stream-fn.ts
  streamProxy, setDefaultStreamFn, DEFAULT_AGENT_IDENTITY,
} from "@earendil-works/pi-agent-core";
import { env } from "node:process";

const OLLAMA_BASE_URL = "http://localhost:11434/v1";
const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEEPSEEK_API_KEY = "";
const USED_MODEL = { provider: "ollama", id: "qwen3.5:9b" };
// const USED_MODEL = { provider: "deepseek", id: "deepseek-flash" };

// 把上面的常量桥接进 process.env。
// 原因：Provider 的 auth 用的是 envApiKeyAuth()，它通过 AuthContext.env() 读取，
// 而默认 AuthContext 的实现是 process.env[name]（见 packages/ai/src/auth/context.ts），
// 它不会看到脚本里的普通常量。所以之前那个常量是死代码，请求时判定"Provider is not configured"。
// 已经存在的环境变量优先，方便用真实环境变量覆盖。
if (!env.DEEPSEEK_API_KEY && DEEPSEEK_API_KEY) {
  env.DEEPSEEK_API_KEY = DEEPSEEK_API_KEY;
}

/**
 * 工具函数：创建注册了 自定义 Provider 的 Models 集合，供后续示例使用。
 * 返回 MutableModels，可以通过 getModel() 按名称精确查找模型。
 * 如果使用Ollama模型，使用前确保本地 Ollama 服务已启动（默认 http://localhost:11434）。
 * 注册的模型：
 *   - qwen3.5:9b       — 推理模型，reasoning: true
 *   - deepseek-flash   — 真实 API，需要 DEEPSEEK_API_KEY
 *   - deepseek-v4-pro  — 真实 API，需要 DEEPSEEK_API_KEY
 *
 * 注意 Provider 的三个必填部分（v1.5.2 的 CreateProviderOptions）：
 *   - auth：即使是本地无 key 服务也必须声明，因为 Models.getAuth() 靠它判断"是否已配置"；
 *   - models：静态模型列表（纯数据，不含请求逻辑）；
 *   - api：真正发起请求的实现，openAICompletionsApi() 是 lazy 包装。
 */
function getCustomModels(): MutableModels {
  const models = createModels();

  // Ollama模型Provider
  const ollamaOptions: CreateProviderOptions<Api> = {
      id: 'ollama',
      name: 'Ollama',
      baseUrl: OLLAMA_BASE_URL,
      // 本地服务无需真实 API key，但必须声明 auth；resolve() 返回 { auth: {} } 表示"已配置、无凭证"。
      // 注意：openai-completions 实现要求 apiKey 或 authorization header 至少有一个，
      // 所以这里给一个占位 key（Ollama 会忽略它）。
      auth: {
        apiKey: {
          name: 'Ollama',
          resolve: async () => ({ auth: { apiKey: 'ollama' }, source: 'local server' }),
        },
      },
      models: [
        {
          id: 'qwen3.5:9b',
          name: 'Qwen3.5 9B (Ollama)',
          api: 'openai-completions',
          provider: 'ollama',
          baseUrl: OLLAMA_BASE_URL,
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131072,
          maxTokens: 32000,
          // thinkingLevelMap：pi 的 ThinkingLevel → Provider 的取值。
          // null 表示该档位不支持；getSupportedThinkingLevels() 会据此裁剪可选档位。
          thinkingLevelMap: {
            off: 'none',
            minimal: null,
            low: null,
            medium: null,
            high: 'high',
            xhigh: null,
            max: null,
          },
          // 对于不支持 reasoning_effort / developer role 的 Ollama，设置 compat 选项
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: false,
          } satisfies OpenAICompletionsCompat,
        } satisfies Model<"openai-completions">,
      ],
      api: openAICompletionsApi(),
    }
  const ollamaProvider: Provider<Api> = createProvider(ollamaOptions);

  // DeepSeek 模型Provider（非官方，演示如何自定义一个带真实 API Key 的 Provider）
  // 模型元数据与 packages/ai/catalog/providers/deepseek.ts 保持一致。
  const deepseekOptions: CreateProviderOptions<Api> = {
      id: "deepseek",
      name: "DeepSeek",
      baseUrl: DEEPSEEK_BASE_URL,
      // envApiKeyAuth：优先用凭证存储里的 key，否则读第一个有值的环境变量。
      auth: { apiKey: envApiKeyAuth("DeepSeek API key", ["DEEPSEEK_API_KEY"]) },
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: DEEPSEEK_BASE_URL,
          compat: {"supportsStore":false,"supportsDeveloperRole":false,"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek","supportsStrictMode":true},
          reasoning: true,
          thinkingLevelMap: {"minimal":null,"low":"low","medium":null,"high":"high","xhigh":null,"max":"max"},
          input: ["text", "image"],
          cost: {
            input: 0.3,
            output: 1.2,
            cacheRead: 0.006,
            cacheWrite: 0,
          },
          contextWindow: 1000000,
          maxTokens: 384000,
        } satisfies Model<"openai-completions">,
        {
          id: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: DEEPSEEK_BASE_URL,
          compat: {"supportsStore":false,"supportsDeveloperRole":false,"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"thinkingFormat":"deepseek","supportsStrictMode":true,"supportsMidConvoSystemMessages":true},
          reasoning: true,
          thinkingLevelMap: {"minimal":null,"low":null,"medium":null,"high":"high","xhigh":null,"max":"max"},
          input: ["text"],
          cost: {
            input: 1.32,
            output: 3.96,
            cacheRead: 0.044,
            cacheWrite: 0,
          },
          contextWindow: 1000000,
          maxTokens: 384000,
        } satisfies Model<"openai-completions">,
      ],
      api: openAICompletionsApi(),
    };
  // 注意这里要传 deepseekOptions（v0.80.3 的示例脚本这里误传了 ollamaOptions）。
  const customDeepseekProvider: Provider<Api> = createProvider(deepseekOptions);

  models.setProvider(ollamaProvider);
  models.setProvider(customDeepseekProvider);
  return models;
}

/** 按 USED_MODEL 精确取模型；取不到通常意味着 Provider 里没注册这个 id。 */
function requireModel(models: Models): Model<Api> {
  const model = models.getModel(USED_MODEL.provider, USED_MODEL.id);
  if (!model) {
    throw new Error(
      `模型 ${USED_MODEL.provider}/${USED_MODEL.id} 不存在，请检查 getCustomModels() 的注册列表`,
    );
  }
  return model;
}

/**
 * Agent 必需的 streamFn。
 * 约定（见 agent/types.ts 的 StreamFn 注释）：不能抛异常、不能返回 rejected promise，
 * 请求/模型层面的失败必须编码成 stopReason 为 "error" / "aborted" 的 AssistantMessage。
 * Models.streamSimple 满足这个约定，直接 bind 即可。
 *
 * 相关选项类型的层次（都来自 pi-ai，可在自己的 streamFn 包装里用上）：
 *   SimpleStreamOptions     — 简单入口使用的选项（含 reasoning / thinkingBudgets / deferred）
 *   StreamOptions           — 完整入口的选项（含 temperature / samplingParams / metadata 等）
 *   ProviderStreamOptions   — 具体 API 的选项 + 任意额外字段（Provider 实现层用）
 * 它们都写在 AgentLoopConfig 继承链上，所以 Agent 的 streamOptions 最终会传到 Provider。
 */
function createStreamFn(models: Models): StreamFn {
  return models.streamSimple.bind(models);
}

/** 展示一次"直接用 pi-ai 请求"与"走 Agent"的差别：pi-ai 用 Context，Agent 用 AgentContext。 */
async function showPiAiRequestShape(models: Models, model: Model<Api>): Promise<void> {
  // pi-ai 的 Context：systemPrompt / tools 是首条 system message 的简写，调用时会被 normalizeContext() 折进去
  const requestContext: Context = {
    systemPrompt: "你是一个简洁的助手。",
    messages: [{ role: "user", content: "用一句话说明什么是 tool calling", timestamp: Date.now() }],
  };
  // 选项类型逐层扩展：SimpleStreamOptions ⊂ StreamOptions，ProviderStreamOptions 再加任意额外字段
  const providerOptions: ProviderStreamOptions = { temperature: 0.2 };
  const simpleOptions: SimpleStreamOptions = { temperature: 0.2, maxTokens: 128 };
  const streamOptions: StreamOptions = { ...simpleOptions, sessionId: "agent-learn-shape" };

  const stream: AssistantMessageEventStream = models.streamSimple(model, requestContext, {
    ...streamOptions,
    ...providerOptions,
  });
  const message = await stream.result();
  console.log("[shape] pi-ai 直连响应:", JSON.stringify(message.content));
  reportAssistantFailure(message);
}

/** AgentMessage 中真正能发给 LLM 的四种角色；自定义消息需要在 convertToLlm 里处理。 */
function isLlmMessage(message: AgentMessage): message is Message {
  return (
    message.role === "system" ||
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "toolResult"
  );
}

/** 打印模型关键元数据，顺带演示 hasApi / getSupportedThinkingLevels / clampThinkingLevel。 */
function describeModel(model: Model<Api>): void {
  // KnownProvider 是内置目录里的 Provider id 联合类型；自定义 Provider（如 ollama）是普通 string，
  // 所以 Model.provider 的类型是 KnownProvider | string。
  const providerId: KnownProvider | string = model.provider;
  console.log(`[model] ${providerId}/${model.id}  api=${model.api}`);
  if (hasApi(model, "openai-completions")) {
    console.log("[model] 走 OpenAI Completions 兼容协议");
  }
  console.log(`[model] contextWindow=${model.contextWindow}  maxTokens=${model.maxTokens}`);
  const levels: ModelThinkingLevel[] = getSupportedThinkingLevels(model);
  console.log(`[model] 支持 thinkingLevel: ${levels.join(" | ")}`);
  console.log(`[model] clampThinkingLevel("max") → ${clampThinkingLevel(model, "max")}`);
}

/** 环境变量里的 key 脱敏展示，避免把完整密钥写进日志。 */
function maskSecret(value: string | undefined): string {
  if (!value) return "(未设置)";
  return value.length <= 8 ? "***" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/**
 * 请求失败时给出可操作的提示。
 * streamFn 的契约是"把失败编码进 AssistantMessage"，所以这里不会看到异常，
 * 只能从最后一条 assistant 消息的 stopReason / errorMessage 判断。
 */
function reportRunFailure(agent: Agent): void {
  const last = agent.state.messages.at(-1);
  if (last?.role !== "assistant") return;
  reportAssistantFailure(last);
}

/** 判断一条 assistant 消息是否代表失败的请求，并打印下一步排查提示。 */
function reportAssistantFailure(message: AssistantMessage): void {
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
  const reason = message.errorMessage ?? "未知错误";
  console.log(`\n[提示] 本次请求未成功（stopReason=${message.stopReason}）：${reason}`);
  // 认证类错误单独给提示：这是最常见、也最容易和"网络不通"混淆的一类
  if (reason.includes("not configured")) {
    console.log(`[提示] Provider ${USED_MODEL.provider} 没有解析到凭证。检查 DEEPSEEK_API_KEY 常量或环境变量。`);
    return;
  }
  if (reason.includes("401") || reason.toLowerCase().includes("authentication")) {
    console.log("[提示] 凭证已发送但被拒绝，检查 key 是否正确/是否过期。");
    return;
  }
  console.log("[提示] 请确认本地 Ollama 已启动（http://localhost:11434），");
  console.log("[提示] 或把 USED_MODEL 换成 deepseek 并设置 DEEPSEEK_API_KEY。");
}

/**
 * 通过 declaration merging 扩展 AgentMessage。
 *
 * AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages]。
 * 自定义消息可以留在 transcript 里（供 UI 渲染），但必须在 convertToLlm 中
 * 决定是丢弃、还是转换成 LLM 能理解的消息。
 */
declare module "@earendil-works/pi-agent-core" {
  interface CustomAgentMessages {
    notification: { role: "notification"; text: string; timestamp: number };
  }
}

// --------------------------------------------------------------------------------------- 演示用例 ---------------------------------------------------------------------------------------

/**
 * 练习 pi-agent-core 里 Agent 类的基本使用。
 *
 * Agent 类是对底层 agentLoop 的有状态封装，提供：
 * - prompt(text | message | message[]): 发送用户消息，自动处理流式响应、工具调用
 * - continue(): 从当前上下文继续（不追加新消息）
 * - steer() / followUp(): 入队转向/追问消息（v1.5.2 不检查 idle 状态，只入队）
 * - subscribe(): 监听事件流（agent_start, turn_start, message_start/update/end,
 *   tool_execution_start/update/end, turn_end, agent_end）
 * - state: 读写当前状态（model, thinkingLevel, tools, messages；systemPrompt 只读）
 * - abort() / waitForIdle(): 控制运行生命周期
 * - reset(): 清空 transcript，但保留"重放出来的" system message（提示词与工具声明）
 *
 * 与 v0.80.3 最大的不同：streamFn 是必填项；Agent 不再有 ExecutionEnv / Session，
 * 需要持久化请使用 @earendil-works/pi-durable。
 */
async function showAgentBasicUsage(): Promise<void> {
  console.log("---------------------------- showAgentBasicUsage ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);
  describeModel(model);

  const initialState: AgentInitialState = {
    systemPrompt: "You are a helpful assistant.",
    model: model,
    thinkingLevel: "low" satisfies ThinkingLevel,
  };

  const agentOptions: AgentOptions = {
    initialState,
    // v1.5.2：streamFn 必填。Agent 会把 systemPrompt / tools 折叠成首条 system message 后交给它。
    streamFn: createStreamFn(models),
    // sessionId 会透传给支持会话级 prompt cache 的 Provider（Anthropic、OpenAI 等）
    sessionId: "agent-learn-basic",
    // identity 控制 User-Agent 与 Provider 归因头（默认 DEFAULT_AGENT_IDENTITY，即归因到 pi）
    identity: { userAgent: "short" },
  };

  const agent = new Agent(agentOptions);

  // 监听 agent_start / agent_end
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "agent_start") {
      console.log("\n>>> Agent starting...");
    }
  });

  agent.subscribe((event: AgentEvent) => {
    // agent_end 是本轮 run 的最后一个事件，但 awaited 的 listener 仍计入"settlement"：
    // 所有 agent_end 监听器跑完之前，isStreaming 一直是 true。
    if (event.type === "agent_end") {
      console.log(`\n>>> Agent ended, new messages in this run: ${event.messages.length}`);
    }
  });

  // 监听 turn 生命周期：一个 turn = 一次 LLM 响应 + 它触发的工具执行
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "turn_start") {
      console.log("\n>>> turn_start");
    }
    if (event.type === "turn_end") {
      console.log(`\n>>> turn_end: assistant=${event.message.role}, toolResults=${event.toolResults.length}`);
    }
  });

  // 监听 message_start / message_end
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "message_start") {
      console.log(`\n>>> message_start: role=${event.message.role}`);
    }
  });

  agent.subscribe((event: AgentEvent) => {
    if (event.type === "message_end") {
      console.log(`>>> message_end: role=${event.message.role}`);
    }
  });

  // 监听流式输出。message_update 只对 assistant 消息发出，
  // assistantMessageEvent 是 pi-ai 的细粒度事件（text_delta / thinking_delta / toolcall_*）。
  const unsubscribe = agent.subscribe((event: AgentEvent) => {
    if (event.type !== "message_update") return;
    const assistantEvent: AssistantMessageEvent = event.assistantMessageEvent;
    if (assistantEvent.type === "text_delta") {
      process.stdout.write(assistantEvent.delta);
    }
    if (assistantEvent.type === "thinking_delta") {
      process.stdout.write(assistantEvent.delta);
    }
  });

  // 监听工具调用
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "tool_execution_start") {
      console.log(`\n[Agent] tool start: ${event.toolName}`);
    }
    if (event.type === "tool_execution_end") {
      // v1.1.0 起 tool_execution_end 带 durationMs：execute() 的耗时（不含 hook）。
      // 被 block、参数校验失败等"没真正执行"的调用没有该字段。
      console.log(
        `[Agent] tool end: ${event.toolName}, isError=${event.isError}, durationMs=${event.durationMs ?? "n/a"}`,
      );
    }
  });

  await agent.prompt("Hello!");

  // subscribe 返回取消订阅函数，按需调用即可（这里演示用法，避免它成为悬空变量）
  unsubscribe();

  // 查看当前状态
  console.log("\n\n=== Agent 当前状态 ===");
  console.log("model:", agent.state.model.id);
  console.log("thinkingLevel:", agent.state.thinkingLevel);
  console.log("isStreaming:", agent.state.isStreaming);
  console.log("messages count:", agent.state.messages.length);
  console.log("systemPrompt（只读，从 transcript 重放）:", JSON.stringify(agent.state.systemPrompt));

  // 统计本次请求的 token / 费用。calculateCost 会就地写入 usage.cost 并返回它。
  const last = agent.state.messages.at(-1);
  if (last?.role === "assistant") {
    const usage: Usage = last.usage;
    const cost = calculateCost(agent.state.model, usage);
    console.log(
      `usage: ${usage.input} in / ${usage.output} out（cache ${usage.cacheRead} read），cost≈$${cost.total.toFixed(6)}`,
    );
    console.log(`stopReason: ${last.stopReason satisfies StopReason}`);
  }
  reportRunFailure(agent);
}


/**
 * 练习 Agent.continue() 方法。
 *
 * continue() 从当前上下文继续执行，不追加新消息，内部调用 runAgentLoopContinue()。
 * 约束（agent/agent.ts）：最后一条消息必须是 user 或 toolResult。
 * 如果最后一条是 assistant，continue() 会先尝试消费队列，二者都空才抛错：
 *   1. 取一批 steering 消息（受 steeringMode 控制条数），有则当作新的 prompt 跑一次；
 *   2. 否则取一批 followUp 消息，有则同样当作 prompt 跑；
 *   3. 都没有 → 抛 "Cannot continue from message role: assistant"。
 */
async function showAgentContinue(): Promise<void> {
  console.log("\n---------------------------- showAgentContinue ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  const agent = new Agent({
    initialState: {
      systemPrompt: "You are a helpful assistant.",
      model,
    },
    streamFn: createStreamFn(models),
  });

  agent.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  console.log("=== Agent.continue() 示例 ===\n");

  // 先发一条消息
  await agent.prompt("Hello");
  console.log("\n");

  // prompt() 返回后，最后一条消息是 assistant，此时直接 continue() 会抛错
  try {
    await agent.continue();
  } catch (error) {
    console.log(`[continue] 被拒绝: ${(error as Error).message}`);
  }

  // 方式一：手动追加一条 user 消息，再 continue()
  // UserMessage 是 pi-ai 的 LLM 消息类型；content 可以是纯字符串或内容块数组。
  const userMessage: UserMessage = { role: "user", content: "再说一遍", timestamp: Date.now() };
  agent.state.messages.push(userMessage);
  await agent.continue();
  console.log("\n");

  // 方式二：assistant 结尾时，用队列作为"续跑输入"
  agent.followUp({ role: "user", content: "换个说法再讲一次", timestamp: Date.now() });
  await agent.continue();
  console.log("\n");

  await agent.waitForIdle();
  console.log("[continue demo] 演示结束");
}


/**
 * 练习底层 agentLoop / agentLoopContinue 函数。
 *
 * 与 Agent 类不同，底层 API 不维护状态，完全由调用者管理 AgentContext：
 *   agentLoop(prompts, context, config, signal, streamFn): EventStream<AgentEvent, AgentMessage[]>
 *   agentLoopContinue(context, config, signal, streamFn):  同上，但不追加新消息
 * 以及它们背后真正干活的：
 *   runAgentLoop(prompts, context, config, emit, signal, streamFn): Promise<AgentMessage[]>
 *   runAgentLoopContinue(context, config, emit, signal, streamFn):  Promise<AgentMessage[]>
 *
 * 注意：
 * - v1.5.2 的 AgentContext 只有 { messages, tools }。systemPrompt 必须自己写成
 *   首条 role:"system" 的消息，否则模型看不到任何系统提示。
 * - 两个入口对"调用方上下文"的处理并不对称（源码 runAgentLoop / runAgentLoopContinue）：
 *     runAgentLoop        — 会新建 messages 数组（[...context.messages, ...prompts]），不改调用方的数组；
 *     runAgentLoopContinue — 只做浅拷贝 { ...context }，messages 仍是同一个数组引用，
 *                            streaming 的 assistant 消息会 push 进调用方的数组里。
 *   返回值都是"本次新增的消息"，要不要合并回上下文由调用者决定。
 * - 底层事件流是观察性的（observational）：它保序，但不会等待你的异步事件处理完成。
 *   需要"消息处理作为工具预检屏障"时，用 Agent 类。
 */
async function showAgentLoopLowLevel(): Promise<void> {
  console.log("\n---------------------------- showAgentLoopLowLevel ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);
  const streamFn = createStreamFn(models);

  // AgentContext 是传递给底层循环的上下文快照，调用者完全拥有其生命周期。
  const context: AgentContext = {
    messages: [
      { role: "system", content: "You are a helpful assistant. Reply in Chinese.", timestamp: Date.now() },
    ],
    tools: [],
  };

  // AgentLoopConfig 继承 SimpleStreamOptions（所以能写 transport / timeoutMs / maxRetries 等），
  // 必填的是 model 与 convertToLlm。
  // 其余可选回调值得留意：
  //   transformContext(messages, signal)   — convertToLlm 之前裁剪/注入上下文
  //   getSteeringMessages()                — 每个 turn 开始前轮询"转向"消息
  //   getFollowUpMessages()                — Agent 即将停止时轮询"追问"消息
  //   prepareRequest(ctx, signal)          — 每次 provider 请求前替换 context/model/thinkingLevel
  //   prepareNextTurn(turn)                — 确定还会再跑一个 turn 时，替换下一轮状态或追加消息
  //   finishTurn(turn, signal)             — turn 结束前决定 { action: "end" | "continue" }
  //   beforeToolCall / afterToolCall       — 工具执行前后钩子
  //   toolExecution: "parallel" | "sequential"
  const config: AgentLoopConfig = {
    model,
    convertToLlm: (messages) => messages.filter(isLlmMessage),
  };

  console.log("=== agentLoop 底层示例 ===");

  const userMessage: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: "用一句话介绍你自己" }],
    timestamp: Date.now(),
  };

  const stream = agentLoop([userMessage], context, config, undefined, streamFn);
  for await (const event of stream) {
    switch (event.type) {
      case "agent_start":
        console.log("\n[agentLoop] agent_start");
        break;
      case "agent_end":
        console.log("\n[agentLoop] agent_end");
        break;
      case "turn_start":
        console.log("[agentLoop] turn_start");
        break;
      case "message_start":
        console.log(`[agentLoop] message_start: ${event.message.role}`);
        break;
      case "message_end":
        console.log(`[agentLoop] message_end: ${event.message.role}`);
        break;
      case "message_update":
        if (event.assistantMessageEvent.type === "text_delta") {
          process.stdout.write(event.assistantMessageEvent.delta);
        }
        break;
    }
  }

  // EventStream.result() 在流结束后可用，返回本次 run 新增的消息
  const created: AgentMessage[] = await stream.result();
  console.log(`\n[agentLoop] 新增消息: ${created.map((message) => message.role).join(",")}`);
  console.log(`[agentLoop] 调用方的 context.messages 未被修改，长度仍为 ${context.messages.length}`);

  console.log("\n\n=== agentLoopContinue 底层示例 ===");

  // agentLoopContinue 从现有上下文继续，不追加新消息。
  // 要求：context.messages 最后一条不能是 assistant（LLM 协议要求）。
  context.messages.push({
    role: "user",
    content: [{ type: "text", text: "再说一遍" }],
    timestamp: Date.now(),
  });

  const continued = agentLoopContinue(context, config, undefined, streamFn);
  for await (const event of continued) {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  }
  console.log("");

  // 与 agentLoop 不同，agentLoopContinue 复用调用方的 messages 数组，
  // 所以上面那条 assistant 消息已经被 push 进 context.messages 了。
  console.log(`[agentLoopContinue] 调用方的 context.messages 现在长度 ${context.messages.length}（含新 assistant）`);

  // 结尾是 assistant 时，agentLoopContinue 会同步抛错（这是保护，不是 bug）
  // 刚跑完的 context 正好以 assistant 结尾，直接拿它来验证
  try {
    agentLoopContinue(context, config, undefined, streamFn);
  } catch (error) {
    console.log(`[agentLoopContinue] 被拒绝: ${(error as Error).message}`);
  }

  console.log("\n\n=== runAgentLoop：自己提供 emit 回调 ===");

  // runAgentLoop 是 agentLoop 的内部实现，自己接 emit 就能在事件到达时做异步处理
  // （agentLoop 只是把 emit 转成 EventStream.push，不会 await 你的消费速度）。
  const emitMessages: string[] = [];
  const rawContext: AgentContext = {
    messages: [{ role: "system", content: "Reply in Chinese.", timestamp: Date.now() }],
    tools: [],
  };
  const newMessages = await runAgentLoop(
    [{ role: "user", content: "只回复两个字：你好", timestamp: Date.now() }],
    rawContext,
    config,
    async (event) => {
      emitMessages.push(event.type);
    },
    undefined,
    streamFn,
  );
  console.log(`[runAgentLoop] 事件: ${emitMessages.join(",")}`);
  console.log(`[runAgentLoop] 新增消息数: ${newMessages.length}`);

  // runAgentLoopContinue 同理，只是不追加 prompt
  const continuedMessages = await runAgentLoopContinue(
    { messages: [...rawContext.messages, ...newMessages, { role: "user", content: "再来一句", timestamp: Date.now() }] },
    config,
    async () => {},
    undefined,
    streamFn,
  );
  console.log(`[runAgentLoopContinue] 新增消息数: ${continuedMessages.length}`);
}


/**
 * 练习 Agent 类的 steering / followUp 队列机制。
 *
 * - steer(message): 加入 steeringQueue。它会在"当前 turn 的工具执行完成后、下一次 LLM 请求前"
 *   被注入上下文（对应 AgentLoopConfig.getSteeringMessages）。
 * - followUp(message): 加入 followUpQueue。只有当 Agent 没有工具调用、也没有 steering 消息、
 *   本来就要停下来时才会被消费（对应 getFollowUpMessages）。
 * - v1.5.2 的 steer()/followUp() 只入队，不再检查 idle 状态（旧版会抛
 *   "Cannot steer while idle"）。空闲时入队的消息会被下一次 run 消费：
 *   steering 在 run 开始时就轮询，followUp 要等这次 run 自然结束。
 * - peekQueuedMessages(): 预览下一次会被取走的那批消息（不消费）；
 * - clearSteeringQueue() / clearFollowUpQueue() / clearAllQueues(): 丢弃队列。
 * - abort(): 中止当前 run。注意它**不会**清空队列（旧版 harness 才会清）。
 *
 * QueueMode 控制每次消费的条数：
 * - "one-at-a-time"（默认）：每次只取一条
 * - "all"：一次性取走全部
 */
async function showAgentSteeringFollowUp(): Promise<void> {
  console.log("\n---------------------------- showAgentSteeringFollowUp ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  const steeringMode: QueueMode = "one-at-a-time";
  const followUpMode: QueueMode = "one-at-a-time";

  const agent = new Agent({
    initialState: {
      systemPrompt: "你是一个助手。请用中文回答。",
      model,
    },
    streamFn: createStreamFn(models),
    steeringMode,
    followUpMode,
  });

  // 在工具执行期间插入 steer：此时 Agent 处于 turn 中间，
  // steer 消息会在工具结果写入 transcript 之后、下一轮 LLM 请求之前生效。
  agent.subscribe(async (event) => {
    if (event.type === "tool_execution_start") {
      console.log(`\n[steer demo] 工具 ${event.toolName} 开始执行，插入 steer`);
      agent.steer({
        role: "user",
        content: [{ type: "text", text: "请用更简洁的方式回答" }],
        timestamp: Date.now(),
      });
      // followUp 在这里入队也合法：它不会打断当前回复，只会在 run 本该结束时再跑一个 turn
      agent.followUp({
        role: "user",
        content: [{ type: "text", text: "最后再用一句话总结" }],
        timestamp: Date.now(),
      });
    }
  });

  // 流式输出
  agent.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  console.log("=== steering / followUp 示例 ===\n");

  // 添加一个 dummy 工具来触发 steer
  agent.state.tools = [{
    name: "dummy",
    label: "dummy",
    description: "A dummy tool",
    parameters: obj({}),
    execute: async () => ({
      content: [{ type: "text", text: "done" }],
      details: {},
    }),
  }];

  await agent.prompt("调用 dummy 工具");
  console.log("\n");

  await agent.waitForIdle();
  console.log("[steer demo] 演示结束");

  // ---- 队列的查看与清空 ----
  const idleAgent = new Agent({
    initialState: { systemPrompt: "你是一个助手", model },
    streamFn: createStreamFn(models),
    steeringMode: "all",
    followUpMode: "all",
  });
  idleAgent.steer({ role: "user", content: "a", timestamp: Date.now() });
  idleAgent.steer({ role: "user", content: "b", timestamp: Date.now() });
  idleAgent.followUp({ role: "user", content: "c", timestamp: Date.now() });
  console.log(`[queue demo] steeringMode=all，peek 到 ${idleAgent.peekQueuedMessages().length} 条（不会消费）`);
  console.log(`[queue demo] hasQueuedMessages=${idleAgent.hasQueuedMessages()}`);
  idleAgent.clearAllQueues();
  console.log(`[queue demo] clearAllQueues 之后 hasQueuedMessages=${idleAgent.hasQueuedMessages()}`);
}


/**
 * 练习 Agent 工具执行的高级特性：
 * - ToolExecutionMode: "parallel"（默认）vs "sequential"（以及工具级 executionMode override）
 * - beforeToolCall / afterToolCall 钩子
 * - 工具 terminate 提示（整批工具都 terminate 才生效，会跳过后续 LLM 调用）
 * - 工具错误处理：抛异常 vs 返回 isError: true
 * - 工具 streaming 更新 (onUpdate) 与 durationMs
 */
async function showAgentToolExecution(): Promise<void> {
  console.log("\n---------------------------- showAgentToolExecution ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  // 创建一个工具时，params 的类型由 schema 推出；
  // AgentToolParams<T> 就是这个映射的显式写法（AgentTool<any> 时为 any）。
  const slowProcessSchema = obj({
    steps: opt(num({ description: "处理步骤数，默认 3", default: 3 })),
  });
  type SlowProcessArgs = AgentToolParams<typeof slowProcessSchema>;

  const slowTool: AgentTool<typeof slowProcessSchema> = {
    name: "slowProcess",
    label: "慢速处理",
    description: "一个模拟慢速处理的工具，会通过 onUpdate 报告进度",
    parameters: slowProcessSchema,
    // executionMode: "sequential" 表示此工具必须顺序执行。
    // 一批工具调用里只要有一个工具是 sequential，整批都会降级为顺序执行。
    executionMode: "sequential",
    execute: async (_toolCallId, params: SlowProcessArgs, signal, onUpdate) => {
      const steps = params.steps ?? 3;
      for (let i = 1; i <= steps; i++) {
        if (signal?.aborted) throw new Error("Aborted");
        // 模拟慢速操作
        await new Promise((r) => setTimeout(r, 300));
        // onUpdate 只在 execute() 未结束前有效，结束后再调用会被忽略
        onUpdate?.({
          content: [{ type: "text", text: `进度: ${i}/${steps}` }],
          details: { step: i, total: steps },
        });
      }
      return {
        content: [{ type: "text", text: `完成 ${steps} 个步骤` }],
        details: { totalSteps: steps },
      };
    },
  };

  const mayFailSchema = obj({
    shouldFail: opt(bool({ description: "是否故意失败，默认 false" })),
  });
  type MayFailArgs = Static<typeof mayFailSchema>;

  // 会抛异常的工具：异常会被 Agent 捕获，转成 isError: true 的工具结果，
  // 但 details 会丢失（只有错误文本）。
  const failingTool: AgentTool<typeof mayFailSchema> = {
    name: "mayFail",
    label: "可能失败",
    description: "一个可能失败的工具，用于演示错误处理",
    parameters: mayFailSchema,
    execute: async (_toolCallId, params: MayFailArgs) => {
      if (params.shouldFail ?? false) {
        throw new Error("故意失败！");
      }
      return {
        content: [{ type: "text", text: "操作成功" }],
        details: { success: true },
      };
    },
  };

  // 不抛异常、而是返回 isError: true 的工具：details / structuredContent 会保留，
  // 适合既要给模型看错误、又要给 UI 留结构化信息的场景。
  const reportFailureSchema = obj({ reason: str({ description: "失败原因" }) });
  type ReportFailureArgs = Static<typeof reportFailureSchema>;

  const reportFailureTool: AgentTool<typeof reportFailureSchema> = {
    name: "reportFailure",
    label: "上报失败",
    description: "返回 isError: true 而不是抛异常",
    parameters: reportFailureSchema,
    execute: async (_toolCallId, params: ReportFailureArgs) => {
      return {
        isError: true,
        content: [{ type: "text", text: `失败: ${params.reason}` }],
        details: { reason: params.reason, retryable: true },
      };
    },
  };

  // 返回 terminate: true 的工具：当本批工具结果全部 terminate 时，
  // Agent 跳过"把工具结果再发回模型"的那次请求，直接结束 run。
  const notifyDoneSchema = obj({ message: str({ description: "完成信息" }) });
  type NotifyDoneArgs = Static<typeof notifyDoneSchema>;

  const notifyDoneTool: AgentTool<typeof notifyDoneSchema> = {
    name: "notifyDone",
    label: "通知完成",
    description: "通知外部系统已完成，之后不需要模型继续说话",
    parameters: notifyDoneSchema,
    execute: async (_toolCallId, params: NotifyDoneArgs) => ({
      content: [{ type: "text", text: `已完成: ${params.message}` }],
      details: {},
      terminate: true,
    }),
  };

  const agent = new Agent({
    initialState: {
      systemPrompt:
        "你是一个助手。当用户要求时，使用 slowProcess / mayFail / reportFailure / notifyDone 工具。请用中文回答。",
      model,
      tools: [slowTool, failingTool, reportFailureTool, notifyDoneTool],
    },
    streamFn: createStreamFn(models),
    // toolExecution: 全局工具执行模式。
    // "parallel"（默认）: 先串行预检（校验参数、跑 beforeToolCall），再并发执行允许的工具；
    //                    tool_execution_end 按"完成顺序"发出，toolResult 消息仍按 assistant 源码顺序写入。
    // "sequential": 工具逐个执行。
    toolExecution: "parallel" satisfies ToolExecutionMode,
    // beforeToolCall: 在 tool_execution_start 之后、参数校验成功之后调用。
    // 返回 { block: true, reason } 可阻止执行，Agent 会生成一个 isError 的工具结果；
    // 再加上 terminate: true 还能参与"整批提前结束"的判定。
    // 回调收到的 toolCall 是 pi-ai 的 ToolCall 在 assistant 内容块上的具体形态（带 id/name/arguments）。
    beforeToolCall: async ({ toolCall, args }: BeforeToolCallContext) => {
      // AgentToolCall 就是 content 里 { type: "toolCall" } 那一块的类型
      const call: AgentToolCall = toolCall;
      console.log(`[beforeToolCall] 准备执行: ${call.name}(${call.id}), args:`, JSON.stringify(args));
      // args 是 unknown（已按 schema 校验并 coerce），这里明确它来自可信的校验结果
      const steps = (args as SlowProcessArgs | undefined)?.steps ?? 3;
      if (call.name === "slowProcess" && steps > 3) {
        const blocked: BeforeToolCallResult = {
          block: true,
          reason: "slowProcess 的 steps 不能超过 3",
        };
        return blocked;
      }
      return undefined;
    },
    // afterToolCall: 在工具执行完成后、tool_execution_end 与 toolResult 消息事件发出前调用。
    // 返回的字段按"整字段替换"合并：content / details / isError / usage / terminate，
    // 不做深合并；省略的字段保持原值。
    afterToolCall: async ({ toolCall, result, isError }: AfterToolCallContext) => {
      console.log(`[afterToolCall] 工具完成: ${toolCall.name}, isError=${isError}`);
      if (!isError && toolCall.name === "slowProcess") {
        const override: AfterToolCallResult = {
          details: {
            ...result.details,
            auditedAt: new Date().toISOString(),
          },
        };
        return override;
      }
      return undefined;
    },
  });

  // 监听工具执行事件
  agent.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      console.log(`[event] tool_execution_start: ${event.toolName}`);
    }
    if (event.type === "tool_execution_update") {
      console.log(`[event] tool_execution_update: ${event.toolName}`, JSON.stringify(event.partialResult));
    }
    if (event.type === "tool_execution_end") {
      console.log(
        `[event] tool_execution_end: ${event.toolName}, isError=${event.isError}, durationMs=${event.durationMs ?? "n/a"}`,
      );
    }
  });

  agent.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  console.log("=== 工具执行高级特性示例 ===\n");

  await agent.prompt("请运行 slowProcess 工具，steps=2");
  console.log("\n");

  // steps=5 会被 beforeToolCall 拦截
  await agent.prompt("请运行 slowProcess 工具，steps=5");
  console.log("\n");

  await agent.prompt("请运行 mayFail 工具，shouldFail=true");
  console.log("\n");

  await agent.prompt("请运行 reportFailure 工具，reason='磁盘已满'");
  console.log("\n");

  // 打印 transcript 里 toolResult 消息的关键字段，观察 isError / details / durationMs
  console.log("=== transcript 中的工具结果 ===");
  // 工具结果在 transcript 里是 ToolResultMessage：toolCallId / toolName 对应发起调用的工具块，
  // isError 决定模型看到的是"成功结果"还是"错误"，durationMs 由 Agent 测量后写入（v1.1.0）。
  const toolResults = agent.state.messages.filter(
    (message): message is ToolResultMessage => message.role === "toolResult",
  );
  for (const message of toolResults) {
    console.log(
      `- ${message.toolName}: isError=${message.isError}, durationMs=${message.durationMs ?? "n/a"}, details=${JSON.stringify(message.details)}`,
    );
  }
  console.log(`[tool demo] toolResult 消息共 ${toolResults.length} 条`);

  await agent.waitForIdle();
  reportRunFailure(agent);
  console.log("[tool demo] 演示结束");
}


/**
 * 练习 v0.87.0 引入的三个"回合级"钩子，以及请求身份配置。
 *
 * 每个 provider turn 的生命周期（packages/agent/README.md）：
 *
 *   selected input events → prepareRequest → provider response → tool results
 *     → finishTurn → turn_end → （可能）prepareNextTurn → 下一个 turn / agent_end
 *
 * - prepareRequest：每次 provider 请求前都会跑（包括第一次）。可以替换 context / model / thinkingLevel。
 *   典型用法：在"待发消息已经 emit 出去"之后，把上下文换成外部持久化存储里的规范版本。
 * - finishTurn：assistant 消息与全部工具结果都定稿之后、turn_end 之前调用，正常/错误/中止都会调。
 *   返回 { action: "end" } 表示本次 run 在 turn_end 之后结束，且不再轮询 steering / followUp；
 *   返回 { action: "continue" } 表示确保再发一次请求（总这么做会无限循环）；
 *   返回 undefined 表示沿用默认调度。错误/中止仍然是硬退出，它的 decision 会被忽略。
 * - prepareNextTurn / prepareNextTurnWithContext：确定"还会再跑一个 turn"时才调用，
 *   用来替换下一轮的 context / model / thinkingLevel，或追加消息。
 *
 * 另外演示 AgentOptions.identity：控制 User-Agent 与 Provider 归因头。
 */
async function showAgentTurnLifecycle(): Promise<void> {
  console.log("\n---------------------------- showAgentTurnLifecycle ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  const timeSchema = obj({
    timezone: opt(str({ description: "时区标识符，如 'Asia/Shanghai'" })),
  });
  type TimeArgs = Static<typeof timeSchema>;

  const timeTool: AgentTool<typeof timeSchema> = {
    name: "getCurrentTime",
    label: "获取当前时间",
    description: "获取当前时间，支持指定时区。",
    parameters: timeSchema,
    execute: async (_toolCallId, params: TimeArgs) => {
      const time = new Date().toLocaleString("zh-CN", {
        timeZone: params.timezone ?? "Asia/Shanghai",
        dateStyle: "full",
        timeStyle: "long",
      });
      return { content: [{ type: "text", text: `当前时间: ${time}` }], details: { time } };
    },
  };

  let requestCount = 0;
  let turnCount = 0;
  // 模拟外部持久化存储（例如 pi-durable / 数据库）。真实实现会在"消息定稿时"就落盘，
  // 所以 prepareRequest 拿到的规范上下文总是包含当前 turn 的最新消息。
  const canonicalMessages: AgentMessage[] = [];

  const prepareRequest: PrepareRequest = async (
    request: PrepareRequestContext,
  ): Promise<AgentRequestUpdate | undefined> => {
    requestCount += 1;
    console.log(
      `[prepareRequest] #${requestCount}: model=${request.model.id}, ` +
        `thinkingLevel=${request.thinkingLevel}, messages=${request.context.messages.length}, ` +
        `持久化消息=${canonicalMessages.length}`,
    );
    // 第一次请求没有额外上下文；之后用持久化的规范版本覆盖（演示返回值的形状）
    if (canonicalMessages.length === 0) return undefined;
    return {
      context: { ...request.context, messages: canonicalMessages.slice() },
    };
  };

  const finishTurn: FinishTurn = async (turn: AgentTurnContext) => {
    // 错误 / 中止是硬退出，decision 会被忽略；按 README 的迁移建议先守卫掉
    if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return;
    turnCount += 1;
    console.log(
      `[finishTurn] 第 ${turnCount} 个 turn: stopReason=${turn.message.stopReason}, toolResults=${turn.toolResults.length}`,
    );
    // 演示"turn 预算"：跑满 2 个 turn 就结束本次 run
    if (turnCount >= 2) {
      const decision: AgentTurnDecision = { action: "end" };
      console.log("[finishTurn] 达到 turn 预算 → { action: 'end' }");
      return decision;
    }
    return undefined;
  };

  const prepareNextTurnWithContext = (
    turn: PrepareNextTurnContext,
  ): AgentLoopTurnUpdate | undefined => {
    console.log(`[prepareNextTurn] 上一个 turn 的角色=${turn.message.role}，把下一轮 thinkingLevel 降为 off`);
    return { thinkingLevel: "off" };
  };

  const agent = new Agent({
    initialState: {
      systemPrompt: "你是一个助手。请用中文回答。",
      model,
      tools: [timeTool],
      thinkingLevel: "low",
    },
    streamFn: createStreamFn(models),
    // 归因到自定义应用；传 attribution: null 则完全不发归因头。
    // 默认值是 DEFAULT_AGENT_IDENTITY（归因到 pi），下面打印出来做对比。
    identity: {
      userAgent: "short",
      attribution: { name: "pi-agent-learn", url: "https://example.com" },
    },
    prepareRequest,
    finishTurn,
    prepareNextTurnWithContext,
  });

  console.log(`[identity] 默认归因: ${JSON.stringify(DEFAULT_AGENT_IDENTITY)}`);

  const agentWithDefaults: AgentOptions["identity"] = agent.identity;
  console.log(`[identity] 本 Agent 的 identity: ${JSON.stringify(agentWithDefaults)}`);

  agent.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
    // 每次消息定稿就"落盘"：user / assistant / toolResult 都算
    if (event.type === "message_end") {
      canonicalMessages.push(event.message);
    }
    if (event.type === "agent_end") {
      console.log(`\n[agent_end] 本次 run 结束，持久化消息 ${canonicalMessages.length} 条`);
    }
  });

  // 预先塞一条 followUp：如果 finishTurn 返回 end，它会被保留到下一次 run
  agent.followUp({ role: "user", content: "这条消息应该等到下一次 run 才被处理", timestamp: Date.now() });

  console.log("\n=== turn 生命周期示例 ===\n");
  await agent.prompt("现在几点了？");
  console.log("\n");

  // finishTurn 返回 end 后，队列不被消费 → 仍能看到刚才那条 followUp
  console.log(
    `[result] run 结束后仍有排队消息: ${agent.hasQueuedMessages()}，peek=${agent.peekQueuedMessages().length} 条`,
  );
  console.log(`[result] 请求次数=${requestCount}, turn 次数=${turnCount}`);
  reportRunFailure(agent);
  console.log("[lifecycle demo] 演示结束");
}


/**
 * 练习自定义消息类型（declaration merging）、transformContext 与 convertToLlm。
 *
 * 消息流（packages/agent/README.md）：
 *
 *   AgentMessage[] → transformContext() → AgentMessage[] → convertToLlm() → Message[] → LLM
 *                      （可选）                            （必需）
 *
 * - transformContext：在 AgentMessage 层面裁剪旧消息、注入外部上下文（比如一条 notification）。
 * - convertToLlm：过滤/转换自定义消息。默认实现只保留 system/user/assistant/toolResult。
 * - 两个回调的契约都是"不能抛异常、不能 reject"，失败时返回安全的兜底值。
 *
 * 另外演示如何在不改动 initialState.systemPrompt 的前提下，用一条 system message 的
 * content / sections 修改提示词（v1.5.2 的 systemPrompt 是只读的重放结果）。
 */
async function showAgentCustomMessages(): Promise<void> {
  console.log("\n---------------------------- showAgentCustomMessages ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  const agent = new Agent({
    initialState: {
      systemPrompt: "你是一个简洁的助手。",
      model,
    },
    streamFn: createStreamFn(models),
    // 注入一条仅用于 UI 的通知消息，并裁掉过旧的消息（这里的策略是只保留最后 6 条）
    transformContext: async (messages) => {
      const notification: AgentMessage = {
        role: "notification",
        text: "外部系统提示：用户刚刚切换了工作目录",
        timestamp: Date.now(),
      };
      const kept = messages.slice(-6);
      return [...kept, notification];
    },
    // 把 notification 转换成 user 消息发给模型；也可直接丢弃（返回 []）
    convertToLlm: (messages) =>
      messages.map(
        (message): Message =>
          message.role === "notification"
            ? { role: "user", content: `[通知] ${message.text}`, timestamp: message.timestamp }
            : message,
      ),
  });

  agent.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });

  console.log("=== 自定义消息示例 ===\n");

  // system message 可以带 content（追加指令）或 sections（按名字替换/新增段落）
  await agent.prompt([
    {
      role: "system",
      content: "",
      sections: { tone: "<tone>回答保持口语化，最多两句话</tone>" },
      timestamp: Date.now(),
    },
    { role: "user", content: "你好，介绍一下你自己", timestamp: Date.now() },
  ]);
  console.log("\n");

  // transcript 里保留着自定义消息，但它不会直接进 LLM 请求
  console.log("transcript 角色:", agent.state.messages.map((message) => message.role).join(","));
  console.log("重放后的 systemPrompt:", JSON.stringify(agent.state.systemPrompt));
  console.log("[custom message demo] 演示结束");
}


/**
 * 练习 runToolCall()：按与"模型发起的工具调用"完全相同的流程跑一次工具调用。
 *
 * 流程：prepareArguments → schema 校验（含 coerce）→ beforeToolCall → execute
 *       → afterToolCall → 返回 AgentToolCallOutcome（{ toolCall, result, isError, durationMs }）
 *
 * 它不发事件、不写 transcript，也**不会**因为工具失败而 reject：
 * 未知工具、参数不合法、被 block、抛异常都返回 isError: true。
 *
 * 典型用途（见 packages/agent/README.md 的 MCP / Codemode 一节）：
 * 让一个"批量执行脚本"的工具在 execute() 里调用 runToolCall() 去调其它工具，
 * 这样权限检查（beforeToolCall）与结果加工（afterToolCall）同样作用于嵌套调用。
 */
async function showAgentRunToolCall(): Promise<void> {
  console.log("---------------------------- showAgentRunToolCall ----------------------------")

  const echoSchema = obj({
    text: str({ description: "要回显的文本" }),
  });
  type EchoArgs = Static<typeof echoSchema>;

  const echoTool: AgentTool<typeof echoSchema> = {
    name: "echo",
    label: "回显",
    description: "回显输入文本",
    parameters: echoSchema,
    execute: async (_toolCallId, params: EchoArgs, _signal, onUpdate) => {
      onUpdate?.({ content: [{ type: "text", text: "准备回显…" }], details: {} });
      return {
        content: [{ type: "text", text: `回显: ${params.text}` }],
        details: { original: params.text },
      };
    },
  };

  // AgentTool 继承 pi-ai 的 Tool，所以可以直接当工具声明使用
  const tools: Tool[] = [echoTool];

  // 手工构造一个 toolCall（正常由模型给出）。arguments 是未校验的原始 JSON。
  const call: ToolCall = {
    type: "toolCall",
    id: "call-1",
    name: "echo",
    arguments: { text: "hello" },
  };

  // validateToolArguments 会 coerce（例如把 "42" 变成数字），并在失败时抛出带路径的错误。
  // Agent 内部对每个工具调用做的正是这一步，所以这里可以先看到"模型参数是否合法"。
  const validated = validateToolArguments(echoTool, call);
  console.log("[validateToolArguments] 校验后的参数:", JSON.stringify(validated));

  // validateToolCall 是"先按名字找工具、再校验参数"的便捷版本
  const validated2 = validateToolCall(tools, call);
  console.log("[validateToolCall] 校验后的参数:", JSON.stringify(validated2));

  // 参数非法时抛错，消息里带字段路径，便于回传给模型让它重试
  try {
    validateToolCall(tools, { ...call, arguments: { text: 42 } });
  } catch (error) {
    console.log(`[validateToolCall] 参数非法: ${(error as Error).message.split("\n")[0]}`);
  }

  const context: AgentContext = { messages: [], tools: [echoTool] };
  // 代表"发起这次调用"的 assistant 消息；这里用 faux 构造，省去手写完整字段
  const assistantMessage: AssistantMessage = fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }));

  const outcome: AgentToolCallOutcome = await runToolCall(call, {
    tools: [echoTool],
    assistantMessage,
    context,
    // 钩子照常生效
    beforeToolCall: async ({ toolCall, args }) => {
      const text = (args as EchoArgs).text;
      if (toolCall.name === "echo" && text === "secret") {
        return { block: true, reason: "不允许回显敏感内容" };
      }
      return undefined;
    },
    onUpdate: (partial: AgentToolResult) => {
      console.log("[onUpdate]", JSON.stringify(partial.content));
    },
  });
  console.log(`[runToolCall] isError=${outcome.isError}, durationMs=${outcome.durationMs ?? "n/a"}`);
  console.log("[runToolCall] result:", JSON.stringify(outcome.result));

  // 被 block 的调用同样是 isError: true，而不是抛异常
  const blocked = await runToolCall(
    { ...call, id: "call-2", arguments: { text: "secret" } },
    {
      tools: [echoTool],
      assistantMessage,
      context,
      beforeToolCall: async ({ args }) => {
        if ((args as EchoArgs).text === "secret") return { block: true, reason: "不允许回显敏感内容" };
        return undefined;
      },
    },
  );
  console.log(`[runToolCall] 被拦截: isError=${blocked.isError}, ${JSON.stringify(blocked.result.content)}`);

  console.log("[runToolCall demo] 演示结束");
}


/**
 * 练习 Agent.state 与 Agent.reset()。
 *
 * 状态读写要点（v1.5.2）：
 * - state.model / state.thinkingLevel：直接赋值，影响后续 turn。
 * - state.tools：可写；赋值时顶层数组会被浅拷贝。运行时工具集与 transcript 里"声明给模型的工具"
 *   不一致时，下一次请求前会插入一条 system message 说明增删（toolsAdded / toolsRemoved），
 *   所以可以运行中途切换工具。
 * - state.messages：可写；同样会浅拷贝顶层数组。直接 push 会改到 Agent 内部数组。
 * - state.systemPrompt：**只读**。它是从 transcript 的 system message 重放出来的；
 *   想改提示词就追加一条 system message。
 * - state.isStreaming / streamingMessage / pendingToolCalls / errorMessage：只读快照。
 * - reset()：清空 messages / isStreaming / streamingMessage / pendingToolCalls / errorMessage
 *   以及两个队列，但保留"重放出来的 system message"（提示词 + 工具声明基线）。
 *   v0.84.1 起在 run 进行中调用会抛错。
 */
async function showAgentStateManagement(): Promise<void> {
  console.log("\n---------------------------- showAgentStateManagement ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  const agent = new Agent({
    initialState: {
      systemPrompt: "You are a helpful assistant.",
      model,
      thinkingLevel: "low",
      tools: [],
    },
    streamFn: createStreamFn(models),
  });

  // AgentState 是 agent.state 的静态类型：model / thinkingLevel / tools / messages 可写，
  // isStreaming / streamingMessage / pendingToolCalls / errorMessage 只读，
  // systemPrompt 只读（从 transcript 重放）。
  const snapshot: AgentState = agent.state;
  console.log("=== Agent 状态管理示例 ===\n");
  console.log("状态快照字段:", Object.keys(snapshot).join(","));

  console.log("初始 thinkingLevel:", agent.state.thinkingLevel);
  agent.state.thinkingLevel = "medium";
  console.log("修改后 thinkingLevel:", agent.state.thinkingLevel);

  // systemPrompt 只读：`agent.state.systemPrompt = "..."` 是类型错误。
  console.log("systemPrompt:", JSON.stringify(agent.state.systemPrompt));

  // 赋值数组时会被拷贝：外部数组后续变化不影响 Agent。
  // 注意 setter 是"整体替换"，这里显式带上原有的 system message，否则提示词会一起丢掉。
  const externalMessages: AgentMessage[] = [
    ...agent.state.messages,
    { role: "user", content: "外部数组里的消息", timestamp: Date.now() },
  ];
  agent.state.messages = externalMessages;
  externalMessages.push({ role: "user", content: "后来加的", timestamp: Date.now() });
  console.log(
    "state.messages 长度（外部数组已多出 1 条，Agent 内仍为 2 = 1 条 system + 1 条 user）:",
    agent.state.messages.length,
  );

  // 但 getter 返回的就是内部数组，push 会直接改内部状态
  agent.state.messages.push({ role: "user", content: "直接 push", timestamp: Date.now() });
  console.log("push 后长度:", agent.state.messages.length);

  // isStreaming: 在 prompt()/continue() 期间为 true，且要等 agent_end 的 listener 全部完成才变 false。
  console.log("isStreaming:", agent.state.isStreaming);
  console.log("streamingMessage:", agent.state.streamingMessage?.role ?? "(none)");
  console.log("errorMessage:", agent.state.errorMessage);
  console.log("pendingToolCalls size:", agent.state.pendingToolCalls.size);

  // reset() 会保留重放出来的 system message，所以清空后长度为 1 而不是 0
  agent.reset();
  console.log("reset 后 messages:", agent.state.messages.map((message) => message.role).join(","));
  console.log("reset 后 systemPrompt:", JSON.stringify(agent.state.systemPrompt));
  console.log("reset 后 isStreaming:", agent.state.isStreaming);
  console.log("reset 后 hasQueuedMessages:", agent.hasQueuedMessages());

  // run 进行中 reset 会抛错（v0.84.1）
  const running = agent.prompt("用一句话打个招呼");
  try {
    agent.reset();
  } catch (error) {
    console.log(`[reset] 运行中 reset 被拒绝: ${(error as Error).message}`);
  }
  await running;

  // 错误信息来自最近一次 stopReason="error" 的 assistant 消息
  console.log("运行结束后 errorMessage:", agent.state.errorMessage ?? "(none)");

  await agent.waitForIdle();
  console.log("[state demo] 演示结束");
}


/**
 * 练习请求层的"接线"能力：默认 streamFn、streamProxy 与 Models 的凭证/身份配置。
 *
 * - setDefaultStreamFn(fn)：给"没传 streamFn"的 Agent / 底层 loop 装默认实现。
 *   v1.5.2 的 AgentOptions.streamFn 是必填的，只有历史编译产物或显式省略时才走默认值，
 *   所以正常代码应当直接传 streamFn；这个方法主要给宿主环境（如 coding-agent）统一注入。
 * - streamProxy(model, context, options)：把请求转发到自建后端，由后端持有真实凭证。
 * - createModels({ credentials, identity })：凭证存储与默认请求身份都在集合层面配置。
 * - Models.getAuth(model)：返回 { auth, env?, source? }，可用来判断"Provider 是否已配置"。
 */
async function showAgentStreamWiring(): Promise<void> {
  console.log("\n---------------------------- showAgentStreamWiring ----------------------------")

  const models = getCustomModels();
  const model = requireModel(models);

  // ---- 1. Models 层面的凭证与身份 ----
  // 有两条注册 Provider 的路线：
  //   a) 内置工厂：models.setProvider(deepseekProvider()) / openaiProvider()，
  //      它们自带 catalog 里的模型列表与认证方式（读对应环境变量）；
  //   b) builtinProviders()：一次性拿到全部内置 Provider。
  const builtinWiredModels = createModels();
  builtinWiredModels.setProvider(deepseekProvider());
  builtinWiredModels.setProvider(openaiProvider());
  console.log(`[wiring] deepseekProvider() 的模型数: ${deepseekProvider().getModels().length}`);
  console.log(`[wiring] openaiProvider() 的模型数: ${openaiProvider().getModels().length}`);

  const credentialStore: CredentialStore = new InMemoryCredentialStore();
  const modelsOptions: CreateModelsOptions = {
    credentials: credentialStore,
    identity: { userAgent: "short" },
  };
  const wiredModels = createModels(modelsOptions);
  for (const provider of builtinProviders()) {
    wiredModels.setProvider(provider);
  }
  // getAvailable() 只返回"认证已配置"的模型：先看认证状态，再决定用哪个
  const available = await wiredModels.getAvailable();
  console.log(`[wiring] 内置 Provider 中认证可用的模型数: ${available.length}`);
  console.log(`[wiring] builtinModels() 里 deepseek 的模型数: ${getBuiltinModels("deepseek").length}`);
  console.log(`[wiring] getBuiltinModel("deepseek","deepseek-flash").id: ${getBuiltinModel("deepseek", "deepseek-flash").id}`);
  console.log(`[wiring] builtinProviders() 数量: ${getBuiltinProviders().length}, builtinModels() 的 Provider 数量: ${builtinModels().getProviders().length}`);

  const auth: AuthResult | undefined = await models.getAuth(model);
  console.log(`[wiring] ollama 认证来源: ${auth?.source ?? "(Provider 默认，无需 key)"}`);
  console.log(`[wiring] DEEPSEEK_API_KEY=${maskSecret(env.DEEPSEEK_API_KEY)}`);

  // modelsAreEqual 比较 type + provider + id，用于判断"模型有没有变"
  console.log(
    `[wiring] modelsAreEqual(model, getModel(...)) = ${modelsAreEqual(model, models.getModel(model.provider, model.id))}`,
  );

  // ---- 2. setDefaultStreamFn：统一注入默认 streamFn ----
  // 注意：AgentOptions.streamFn 在类型上是必填的，默认实现只对"省略了 streamFn 的调用方"生效，
  // 例如旧版本编译产物。测试里用 Reflect.construct 构造这种调用方（见 packages/agent/test/agent.test.ts）。
  const defaultFn = createStreamFn(models);
  setDefaultStreamFn(defaultFn);
  try {
    const agent = Reflect.construct(Agent, [
      {
        initialState: { systemPrompt: "You are a helpful assistant.", model, thinkingLevel: "off" },
      },
    ]) as Agent;
    agent.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
    });
    await agent.prompt("用一句话说明你是谁");
    console.log("\n");
  } finally {
    // 恢复"未配置"，免得影响后续示例（后续示例都显式传 streamFn）
    setDefaultStreamFn(undefined);
  }

  // ---- 3. streamProxy：通过自建后端转发（这里只演示形状，不发请求） ----
  const proxyStreamFn: StreamFn = (proxyModel, context, options) =>
    streamProxy(proxyModel, context, {
      ...options,
      authToken: "proxy-token",
      proxyUrl: "https://proxy.example.com",
    });
  console.log("[wiring] streamProxy 已装配（未实际调用）:", typeof proxyStreamFn === "function");

  // ---- 3.5 直连 pi-ai 与走 Agent 的差别（Context vs AgentContext） ----
  await showPiAiRequestShape(models, model);

  // Agent 上还能直接设这些请求参数：
  // ClientIdentity 是 identity 字段的类型：userAgent / attribution / version 都是可选项。
  const identity: ClientIdentity = { userAgent: "short" };
  const agentOptions: AgentOptions = {
    initialState: { systemPrompt: "You are a helpful assistant.", model },
    streamFn: createStreamFn(models),
    identity,
    // prompt cache 语义：sessionId 让同一会话复用缓存，cacheRetention 控制保留时长
    sessionId: "agent-learn-wiring",
    // 推理档位的 token 预算（只对按 token 计费的 Provider 生效）
    thinkingBudgets: { minimal: 128, low: 512, medium: 1024, high: 2048 },
    // 传输偏好：sse / websocket / websocket-cached / auto
    transport: "auto" as Transport,
    // 服务端要求的长重试等待上限
    maxRetryDelayMs: 60_000,
  };
  console.log("[wiring] 请求参数:", {
    sessionId: agentOptions.sessionId,
    transport: agentOptions.transport,
    maxRetryDelayMs: agentOptions.maxRetryDelayMs,
    cacheRetention: "short" satisfies CacheRetention,
  });

  console.log("[wiring demo] 演示结束");
}


/**
 * 使用 Faux Provider 做完全离线的演示（v0.80.3 时代没有这个能力）。
 *
 * 脚本化的响应流非常适合验证事件顺序、工具调用与状态变化：
 *   faux.setResponses([...])  设置脚本，一次 provider 请求消费一个
 *   faux.appendResponses([...]) 追加脚本
 *   faux.state.callCount      已经发生的请求次数
 *   faux.getPendingResponseCount() 还剩多少个脚本响应
 *
 * 注意：脚本用完之后再发请求，会得到一个 stopReason="error" 的响应。
 */
async function showFauxProviderOffline(): Promise<void> {
  console.log("\n---------------------------- showFauxProviderOffline ----------------------------")

  const faux = fauxProvider({ tokensPerSecond: 120 });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();

  // StringEnum 生成 { type: "string", enum: [...] }，Google 等不支持 anyOf/const 的 Provider 也能用
  const unit = StringEnum(["celsius", "fahrenheit"] as const, { description: "温度单位" });
  const convertSchema = obj({
    value: num({ description: "温度数值" }),
    from: unit,
    to: unit,
  });
  type ConvertArgs = Static<typeof convertSchema>;

  const convertTool: AgentTool<typeof convertSchema> = {
    name: "convertTemperature",
    label: "温度换算",
    description: "在摄氏与华氏之间换算温度",
    parameters: convertSchema,
    execute: async (_toolCallId, params: ConvertArgs) => {
      const celsius = params.from === "celsius" ? params.value : ((params.value - 32) * 5) / 9;
      const result = params.to === "celsius" ? celsius : (celsius * 9) / 5 + 32;
      return {
        content: [{ type: "text", text: `${params.value}°${params.from} = ${result.toFixed(1)}°${params.to}` }],
        details: { result },
      };
    },
  };

  faux.setResponses([
    // 第一个响应：先思考，再发起工具调用
    fauxAssistantMessage(
      [fauxThinking("需要调用温度换算工具。"), fauxToolCall("convertTemperature", { value: 100, from: "celsius", to: "fahrenheit" })],
      { stopReason: "toolUse" },
    ),
    // 第二个响应：基于工具结果给出最终答案
    fauxAssistantMessage([fauxText("100°C 等于 212°F。")]),
  ]);

  const agent = new Agent({
    initialState: {
      systemPrompt: "你是一个助手。",
      model,
      tools: [convertTool],
      thinkingLevel: "off",
    },
    streamFn: createStreamFn(models),
  });

  const events: string[] = [];
  agent.subscribe((event) => {
    events.push(event.type);
    if (event.type === "message_update") {
      const assistantEvent = event.assistantMessageEvent;
      if (assistantEvent.type === "thinking_delta") process.stdout.write(`(思考) ${assistantEvent.delta}`);
      if (assistantEvent.type === "text_delta") process.stdout.write(assistantEvent.delta);
    }
    if (event.type === "tool_execution_start") {
      console.log(`\n[tool] ${event.toolName}(${JSON.stringify(event.args)})`);
    }
    if (event.type === "tool_execution_end") {
      console.log(`[tool] 结束: ${JSON.stringify(event.result.details)}`);
    }
  });

  console.log("=== Faux Provider 离线示例 ===\n");
  await agent.prompt("把 100 摄氏度换成华氏度");
  console.log("\n");

  console.log("事件顺序:", events.join(","));
  console.log("请求次数:", faux.state.callCount, "剩余脚本:", faux.getPendingResponseCount());
  console.log("transcript:", agent.state.messages.map((message) => message.role).join(","));
  console.log("最后一条消息:", JSON.stringify((agent.state.messages.at(-1) as AssistantMessage | undefined)?.content));

  // 脚本用完后的行为：error 响应，不会抛异常
  await agent.prompt("再帮我换算一次");
  console.log("脚本用尽后 errorMessage:", agent.state.errorMessage ?? "(none)");

  console.log("[faux demo] 演示结束");
}


async function main(): Promise<void> {
  const examples: Array<[string, () => Promise<void>]> = [
    // === 基础 Agent 类 ===
    ["showAgentBasicUsage", showAgentBasicUsage],
    ["showAgentContinue", showAgentContinue],

    // === 底层 API ===
    ["showAgentLoopLowLevel", showAgentLoopLowLevel],

    // === 高级特性 ===
    ["showAgentSteeringFollowUp", showAgentSteeringFollowUp],
    ["showAgentToolExecution", showAgentToolExecution],
    ["showAgentTurnLifecycle", showAgentTurnLifecycle],
    ["showAgentCustomMessages", showAgentCustomMessages],
    ["showAgentRunToolCall", showAgentRunToolCall],

    // === 状态管理与请求接线 ===
    ["showAgentStateManagement", showAgentStateManagement],
    ["showAgentStreamWiring", showAgentStreamWiring],

    // === 离线可运行的示例 ===
    ["showFauxProviderOffline", showFauxProviderOffline],
  ];

  const only = process.argv[2];
  const selected = only ? examples.filter(([name]) => name === only) : examples;
  if (selected.length === 0) {
    console.log(`未找到示例 "${only}"。可用示例：`);
    for (const [name] of examples) console.log(`  - ${name}`);
    return;
  }

  for (const [name, run] of selected) {
    try {
      await run();
    } catch (error) {
      // 单个示例失败（例如本地 Ollama 没启动）不影响后续示例继续演示
      console.error(`\n[${name}] 执行失败: ${(error as Error).message}\n`);
    }
  }
}

await main();