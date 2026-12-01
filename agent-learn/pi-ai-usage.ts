/**
 * 研究 pi-ai 使用。
 * 使用参考文档见 packages/ai/README.md。
 *
 * 目标版本：@earendil-works/pi-ai v1.5.2。
 * 与 v0.80.3 相比，影响本文件的主要变化：
 *  - 1.5.0：主入口不再导出 TypeBox（Type / Static / TSchema），
 *    工具 schema 改用 @earendil-works/pi-schema 的 obj / str / opt / arr；
 *    工具参数校验统一走 pi-schema（compile(schema, { coerce: true })）。
 *  - 0.99.0：image / classifier 模型并入统一的 Model / Provider / Models，
 *    通过 models.getModelOfType() + models.generateImages() / models.classify() 使用。
 *  - 0.84.0：动态模型目录走 createProvider({ fetchModels })，
 *    刷新出的目录通过 ModelsStore 持久化；refresh() 返回 { aborted, errors }。
 *  - 1.4 / 1.5：client identity、transformHeaders、deferred 响应、
 *    会话级 prompt cache（sessionId / cacheRetention）、telemetry。
 *
 * 迁移说明还可以参考 packages/ai/README.md 的 "Migrating from the Old Global API" 章节。
 */
import type { 
  // Static / TSchema 曾由 TypeBox 提供；v1.5.0 起 pi-ai 不再导出它们，
  // 现在从 @earendil-works/pi-schema 导入（见文件末尾的 schema 导入）
  // Static, TSchema,
  Api, KnownProvider, Model, 
  CreateModelsOptions, CreateProviderOptions,
  Provider, MutableModels, Models,
  ModelThinkingLevel, Transport, 
  StreamOptions, SimpleStreamOptions, ProviderStreamOptions,
  Context, Tool, ToolCall, Usage, StopReason,
  AssistantMessage, UserMessage, ToolResultMessage, Message, SystemMessage,
  AssistantMessageEvent, AssistantMessageEventStream,
  AnyModel, ImageModel, ClassifierModel,
  // OpenAI兼容性配置类型
  OpenAICompletionsCompat,
  // 缓存和会话相关
  CacheRetention, ClientIdentity,
  // 凭证相关
  CredentialStore, Credential, AuthResult, AuthInteraction,
} from "@earendil-works/pi-ai";
// ------ compat 中的 Provider/Model 是旧版的全局API，不推荐使用了 ------
// import { 
//   getProviders, getModels, getModel,
//   stream, complete, streamSimple, completeSimple,
// } from "@earendil-works/pi-ai/compat"
// ------ 新版的 Provider + Models API ------
import { 
  builtinModels, builtinProviders, 
  getBuiltinModels, getBuiltinProviders, getBuiltinModel,
  getBuiltinImageModel, getBuiltinClassifierModel, getAllBuiltinModels,
  getBuiltinModelDataGeneratedAt,
} from '@earendil-works/pi-ai/providers/all';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
// import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
// import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import {
  // Type,  // TypeBox 的构造函数也不再由 pi-ai 导出，改用 @earendil-works/pi-schema
  createModels, createProvider, getSupportedThinkingLevels, hasApi,
  clampThinkingLevel, calculateCost, modelsAreEqual,
  InMemoryCredentialStore, InMemoryModelsStore,
  // AssistantMessageEventStream 是 type-only 导出，已移到上面的 import type
  validateToolArguments, validateToolCall,
  // 认证相关
  envApiKeyAuth,
  // 测试用 Faux Provider
  fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall,
  // TypeBox 辅助工具（返回的是 pi-schema 的 Schema<T>）
  StringEnum,
  // 系统消息 / 会话
  normalizeContext, getCurrentSystemPrompt, getCurrentTools,
  cleanupSessionResources,
  // prompt cache 预热策略
  getPromptCacheTtlMs, getCacheWarmingDelayMs, evaluateCacheWarming, getCacheWarmingRequestOptions,
  // 错误归类与遥测
  isContextOverflow, isRetryableAssistantError, ModelsError, AI_TELEMETRY_SCHEMA,
  // client identity
  withClientIdentity, formatUserAgent, getIdentityHeaders, mergeClientIdentity,
} from "@earendil-works/pi-ai";
// OpenAI-completions API 实现（lazy 加载，用于自定义 Provider）
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
// 图像生成 / 分类 API 实现（同样 lazy 加载）
import { openrouterImagesApi } from "@earendil-works/pi-ai/api/openrouter-images.lazy";
import { llamaCppClassifyApi } from "@earendil-works/pi-ai/api/llama-cpp-classify.lazy";
// 工具 schema 构造器：v1.5.0 起由 @earendil-works/pi-schema 提供（obj 默认是闭合对象）
import { obj, opt, str, arr, type Static } from "@earendil-works/pi-schema";
// 内存版遥测适配器：演示 options.telemetry 的父 span
import { InMemoryTelemetryContext } from "@earendil-works/pi-telemetry";

const OLLAMA_BASE_URL = "http://localhost:11434/v1";
const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
const DEEPSEEK_API_KEY = "";
const USED_MODEL = {provider: "ollama", id: "qwen3.5:9b"};
// const USED_MODEL = {provider: "deepseek", id: "deepseek-flash"};

/**
 * pi-ai 中对模型的抽象分为 3 个层次：
 * 
 *  - interface Models: 为所有的模型使用提供了一个统一的注册对象。
 *    - 用于注册多个模型提供商Provider的不同模型。
 *    - 提供了 Provider / Model 获取的方法
 *    - 提供了 stream / complete / streamSimple / completeSimple 等请求方法
 *    - 提供了 getAuth() / checkAuth() / getAvailable() 用于查询认证状态
 *    - 提供了 refresh() 用于刷新动态模型列表
 *    - 一般通过 createModels() / builtinModels() 方法获取
 * 
 *  - interface Provider: 它是 runtime unit，包含了模型配置、API-Key、stream 方法
 *    - 通过 createProvider() 或内置工厂函数（如 deepseekProvider()）创建
 *    - 每个 Provider 拥有自己的 auth 解析逻辑（env var / 存储凭证 / OAuth）
 * 
 *  - interface Model: 它是某个模型的静态配置（纯数据），不包含请求方法。
 *    - 包含 id、name、api、provider、baseUrl、cost、contextWindow、maxTokens 等字段
 *    - 从 0.99.0 起，Model 还可能是 ImageModel / ClassifierModel（由 type 字段区分）
 *    - 可以通过 hasApi() 类型守卫来窄化到特定 API 以获取完整的 options 类型
 */
function showModelsUsage() {
  console.log("---------------------------- showModelsUsage ----------------------------")

  console.log("\n========== 创建 Models 并注册 Provider ==========");

  // 1. 使用 createModels 创建一个空的 Models 注册对象
  // v1.5.2 的 CreateModelsOptions: credentials / modelsStore / authContext / identity
  const modelsOptions: CreateModelsOptions = {
    credentials: new InMemoryCredentialStore(),  // 凭证存储（默认内存）
    modelsStore: new InMemoryModelsStore(),      // 动态模型目录的持久化（默认内存）
  };
  const models: MutableModels = createModels(modelsOptions);
  // 2. 手动注册需要的 Provider
  models.setProvider(deepseekProvider());
  models.setProvider(openaiProvider());

  // 也可以直接使用注册了所有内置模型提供商的 Models
  const modelsAll: MutableModels = builtinModels(); 

  console.log("\n========== 查询 Provider / Model ==========");

  // ---- 查询 Provider ----
  const providers = models.getProviders();           // 所有已注册的 Provider 对象
  const provider = models.getProvider('deepseek');   // 按 id 查找单个 Provider

  // ---- 查询 Model（同步，返回最后已知的列表） ----
  const all = models.getModels();                    // 所有 Provider 的所有 chat Model
  const deepseekModels = models.getModels('deepseek'); // 按 provider 过滤
  const model = models.getModel('deepseek', 'deepseek-flash'); // 按 provider + model id 查找

  // ---- 按模型类型查询（0.99.0 起 image / classifier 与 chat 共用一个 Models） ----
  // getModels() / getModel() 只返回 chat 模型；其他类型用 *OfType / getAllModels
  const imageModels = modelsAll.getModelsOfType('image', 'openrouter');
  const classifier = modelsAll.getModelOfType('classifier', 'typesafe', 'jev-latest');
  const everyModel: readonly AnyModel[] = modelsAll.getAllModels('openai');

  console.log(`Providers: ${providers.length}, chat models: ${all.length}`);
  console.log(`DeepSeek: provider=${provider?.name ?? '(none)'}, models=${deepseekModels.length}`);
  console.log(`OpenRouter image models: ${imageModels.length}`);
  console.log(`Typesafe classifier: ${classifier?.id ?? '(none)'}`);
  console.log(`OpenAI models of every type: ${everyModel.length}`);

  console.log("\n========== 模型元数据查询 ==========");

  // ---- 模型元数据查询 ----
  if (model) {
    console.log(`Model: ${model.id} (${model.name})`);
    console.log(`  API: ${model.api}`);
    console.log(`  Provider: ${model.provider}`);
    console.log(`  Context window: ${model.contextWindow} tokens`);
    console.log(`  Max output: ${model.maxTokens} tokens`);
    console.log(`  Supports vision: ${model.input.includes('image')}`);
    console.log(`  Supports reasoning: ${model.reasoning}`);
    console.log(`  Cost: $${model.cost.input}/M input, $${model.cost.output}/M output`);
    // 1.5.2：prompt cache 生命周期（秒），未标注时为 undefined
    console.log(`  Prompt cache TTL:`, model.promptCache ?? '(unknown)');

    // hasApi() 类型守卫：窄化 Model<Api> 到具体的 API 类型
    if (hasApi(model, 'openai-completions')) {
      // model 现在被窄化为 Model<'openai-completions'>，可以安全使用 compat 属性
      console.log(`  Compat settings:`, model.compat);
    }
  }

  console.log("\n========== 动态刷新 / 认证 / 凭证 / 模型比较 ==========");

  // ---- 动态刷新模型列表（仅对动态 Provider 有效，内置静态 Provider 是 no-op） ----
  // v1.5.2 的 refresh() 不再返回 void，而是 { aborted, errors }
  // await models.refresh();                                        // 并发刷新所有 Provider（有网络请求）
  // await models.refresh({ providers: ['deepseek'] });             // 只刷新指定 Provider
  // await models.refresh({ allowNetwork: false });                 // 只从 ModelsStore 恢复缓存，不联网
  // await models.refresh({ force: true });                         // 跳过 Provider 的新鲜度检查
  // const result = await models.refresh({ providers: ['deepseek'] });
  // for (const [providerId, error] of result.errors) console.error(providerId, error);

  // ---- 查询认证状态 ----
  // checkAuth 只做无副作用的可用性判断，不会刷新 OAuth
  // const check = await models.checkAuth('deepseek');       // { source, type } | undefined
  // const auth = await models.getAuth('deepseek');          // 会解析凭证，必要时刷新 OAuth
  // if (auth) {
  //   console.log(`Auth source: ${auth.source}`);           // e.g. "DEEPSEEK_API_KEY" / "stored credential" / "OAuth"
  //   console.log(`Auth headers: ${JSON.stringify(auth.auth.headers)}`); // 含 model.headers 合并结果
  // }

  // ---- 只列出已配置凭证的模型 ----
  // const availableModels = await models.getAvailable('deepseek');
  // const availableImages = await modelsAll.getAvailableOfType('image', 'openrouter');
  // const availableEverything = await modelsAll.getAllAvailable();

  // ---- 使用 CredentialStore 持久化凭证 ----
  // const store = new InMemoryCredentialStore();
  // const modelsWithStore = createModels({ credentials: store });
  // 也可以传入自定义的持久化存储（如文件系统、localStorage 等）

  // ---- 使用 modelsAreEqual 比较两个 Model 是否相同（type + provider + id） ----
  const model2 = models.getModel('deepseek', 'deepseek-flash');
  console.log(`Models equal: ${modelsAreEqual(model, model2)}`); // true
}

/**
 * pi-ai 提供的一系列静态模型查询工具函数（来自 providers/all）。
 * 这些函数直接从生成的目录中读取，不依赖 Models 集合，适合工具脚本和类型推导场景。
 * 
 * - builtinProviders(): 返回所有内置 Provider 的数组，用于自行注册到 createModels() 中
 * - getBuiltinModels(provider): 获取内置 chat 模型列表，返回字面量类型
 * - getBuiltinImageModels(provider) / getBuiltinClassifierModels(provider): 其余两类模型
 * - getBuiltinProviders(): 获取内置 Provider 名称列表（字符串）
 * - getBuiltinModel(provider, id): 精确查找单个内置 chat 模型，返回完整类型（如 Model<'openai-responses'>）
 * - getBuiltinImageModel / getBuiltinClassifierModel: 精确查找另外两类模型
 * - getAllBuiltinModels(provider): 某个 Provider 的全部类型模型（AnyModel[]）
 * - getBuiltinModelDataGeneratedAt(): 内置目录的生成时间
 * 
 * 与 Models 集合方法的区别：
 * - getBuiltin* 是静态查询，不需要 Models 实例，返回类型更精确（字面量类型）
 * - models.getModel() 是运行时查询，动态模型列表也适用，返回 Model<Api>（需 hasApi 窄化）
 *
 * 注意：src/providers/data/*.json 是 gitignored 的生成产物，
 * 缺少 data 时模型 id 的字面量联合会塌缩成 never，需要 `npm run hydrate:model-data`。
 */
function showModelsUtilFunctionUsage() {
  console.log("\n---------------------------- showModelsUtilFunctionUsage ----------------------------")

  console.log("\n========== builtinProviders / getBuiltinProviders ==========");

  // 获取所有内置 Provider（可用于自行注册到 createModels() 中）
  const allProviders: Provider<Api>[] = builtinProviders();
  console.log(`Builtin providers count: ${allProviders.length}`);
  for (const p of allProviders.slice(0, 8)) {
    console.log(`  - ${p.id}: ${p.name}`);
  }
  console.log(`  ... ${allProviders.length - 8} more`);

  // 获取所有内置 Provider 名称（字符串数组）
  const providerNames: string[] = getBuiltinProviders();
  console.log(`Provider names: ${providerNames.join(', ')}`);

  // 内置目录的生成时间
  const generatedAt = getBuiltinModelDataGeneratedAt();
  console.log(`Catalog generated at: ${generatedAt ? new Date(generatedAt).toISOString() : '(unknown)'}`);

  console.log("\n========== getBuiltinModels ==========");

  // 按 Provider 获取 chat 模型（需要传入 provider 参数）
  const openaiModels = getBuiltinModels('openai');
  console.log(`OpenAI models: ${openaiModels.length}`);
  for (const m of openaiModels.slice(0, 5)) {
    console.log(`  - ${m.id}: ${m.name} (context: ${m.contextWindow}, reasoning: ${m.reasoning})`);
  }

  console.log("\n========== getBuiltinModel + getSupportedThinkingLevels ==========");

  // 精确查找单个模型 — 返回完整字面量类型，无需 hasApi 窄化
  const gpt4o = getBuiltinModel('openai', 'gpt-4o-mini');
  if (gpt4o) {
    // gpt4o 类型为 Model<'openai-responses'>，可以直接使用 API 特定选项
    console.log(`Found: ${gpt4o.name}`);
    console.log(`  Reasoning: ${gpt4o.reasoning}`);
    // 支持的推理级别（v1.5.2 起包含 "off"，且可能包含 "max"）
    const levels = getSupportedThinkingLevels(gpt4o);
    console.log(`  Supported thinking levels: ${levels.join(', ')}`);
  }

  console.log("\n========== 其他类型的模型 ==========");

  // image 模型：必须带 type: "image"，只能用 generateImages() 调用
  const imageModel = getBuiltinImageModel('openrouter', 'google/gemini-3.1-flash-image');
  console.log(`Image model: ${imageModel.id} (api: ${imageModel.api}, output: ${imageModel.output.join('+')})`);

  // classifier 模型：必须带 type: "classifier"，只能用 classify() 调用
  const jev = getBuiltinClassifierModel('typesafe', 'jev-latest');
  console.log(`Classifier model: ${jev.id} (api: ${jev.api})`);

  // 某个 Provider 的全部类型模型
  const openrouterAll = getAllBuiltinModels('openrouter');
  console.log(`OpenRouter models of every type: ${openrouterAll.length}`);

  // 注意：getBuiltinModel 只查内置目录，对动态 Provider（如 Ollama 自定义）返回 undefined
}

/**
 * pi-ai 自定义 Provider。
 * 一般适用于本地模型服务或者自建模型服务，比如 Ollama、vLLM、LM Studio 等。
 * 
 * 使用 createProvider() 函数，需要提供：
 *   - id / name: Provider 标识
 *   - auth: 认证方式（envApiKeyAuth 或自定义 resolve）
 *   - models: 静态模型列表（chat / image / classifier 混在一个数组里，用 type 区分）
 *   - fetchModels: 动态模型列表（createProvider 的选项；Provider 接口上对应 refreshModels）
 *   - api: chat 请求实现；images / classifiers: 其余两类操作的实现
 * 
 * 对于 OpenAI 兼容的服务，使用 openAICompletionsApi() 作为 api 实现。
 * 对于 Anthropic 兼容的服务，使用 anthropicMessagesApi()。
 * 混合 API 的 Provider 可以传一个按 model.api 分发的映射表。
 * 
 * 注意：Provider 接口里只有返回所有模型的 getModels()，不能按名称精确查询，
 * 所以还是建议将其注册到 Models 里，再通过 models.getModel() / getModelOfType() 使用。
 */
function showCreateProviderUsage() {
  console.log("\n---------------------------- showCreateProviderUsage ----------------------------")

  console.log("\n========== 示例1: 静态 Ollama Provider ==========");

  // ===== 示例1: 创建静态模型列表的 Ollama Provider =====
  // 先配置 Provider 的options
  const options: CreateProviderOptions<Api> = {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: OLLAMA_BASE_URL,
    // 认证：每个 Provider 必须有 auth 声明。
    // 注意 keyless 服务也要给一个占位 key：OpenAI 兼容适配器在既没有
    // apiKey、也没有 Authorization 头时会直接报 "No API key for provider"。
    // Ollama 会忽略这个值。
    auth: {
      apiKey: {
        name: 'Ollama',
        resolve: async () => ({ auth: { apiKey: 'ollama' }, source: 'local server' }),
      },
    },
    // 静态模型列表
    models: [
      {
        id: 'llama-3.1-8b',
        name: 'Llama 3.1 8B (Ollama)',
        api: 'openai-completions',
        provider: 'ollama',
        baseUrl: OLLAMA_BASE_URL,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 32000,
      },
    ],
    // OpenAI 兼容 API 实现
    api: openAICompletionsApi(),
  }
  // 调用 createProvider() 函数创建
  const ollamaProvider = createProvider(options);

  console.log("\n========== 示例2: 使用 envApiKeyAuth 的动态 Provider ==========");

  // ===== 示例2: 使用 envApiKeyAuth 创建带 API Key 的自定义代理 =====
  const proxyProvider = createProvider({
    id: 'my-proxy',
    name: 'My Proxy',
    // envApiKeyAuth: 先查存储凭证，再查环境变量
    auth: { apiKey: envApiKeyAuth('My Proxy API Key', ['MY_PROXY_API_KEY']) },
    models: [],
    // 动态模型列表：首次 refresh() 时从远程获取
    // v1.5.2 的签名是 fetchModels(context)，context 带 credential / stored / publish / signal
    fetchModels: async ({ signal }) => {
      // 实际场景：fetch('http://my-proxy/v1/models', { signal }) 并映射为 Model[]
      return [];
    },
    api: openAICompletionsApi(),
  });

  console.log("\n========== 示例3: 带兼容性配置的推理模型 ==========");

  // ===== 示例3: 带兼容性配置的模型（用于非标准 OpenAI 兼容服务）=====
  const compat: OpenAICompletionsCompat = {
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
  };
  const ollamaReasoningModel: Model<'openai-completions'> = {
    id: 'qwen3:14b',
    name: 'Qwen3 14B (Ollama)',
    api: 'openai-completions',
    provider: 'ollama',
    baseUrl: OLLAMA_BASE_URL,
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 32000,
    // 映射 pi 思考级别到模型实际支持的值，null 表示不支持该级别
    // 键集合是 off / minimal / low / medium / high / xhigh / max
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: 'high',
      xhigh: null,
      max: null,
    },
    // 兼容性配置：Ollama 不支持 developer role 和 reasoning_effort
    compat,
  };
  // 将带推理的模型也注册到 Provider 中（需要重新 createProvider 或使用动态模型）

  console.log("\n========== 示例4: 只提供图像生成 / 分类能力的 Provider ==========");

  // v1.5.2 中一个 Provider 可以同时拥有 chat（api）、图像（images）、分类（classifiers）能力。
  // 这里只给 images / classifiers，此时 api 可以省略。
  const imageProvider = createProvider({
    id: 'my-images',
    name: 'My Images',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: { apiKey: envApiKeyAuth('OpenRouter API key', ['OPENROUTER_API_KEY']) },
    models: [
      {
        type: 'image',
        id: 'google/gemini-3.1-flash-image',
        name: 'Gemini 3.1 Flash Image',
        api: 'openrouter-images',
        provider: 'my-images',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text', 'image'],
        output: ['image', 'text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    images: { 'openrouter-images': openrouterImagesApi() },
  });

  // 本地 llama.cpp 的分类能力：把 chat 模型当作分类器使用
  // 它同样需要一个 apiKey（llama.cpp 未用 --api-key 启动时会忽略这个值）
  const localClassifierProvider = createProvider({
    id: 'local-llama',
    name: 'Local llama.cpp',
    auth: { apiKey: { name: 'llama.cpp', resolve: async () => ({ auth: { apiKey: 'llama.cpp' } }) } },
    models: [
      {
        type: 'classifier',
        id: 'qwen3-4b',
        name: 'Qwen3 4B (llama.cpp)',
        api: 'llama-cpp-classify',
        provider: 'local-llama',
        baseUrl: 'http://127.0.0.1:8080',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
      },
    ],
    classifiers: { 'llama-cpp-classify': llamaCppClassifyApi() },
  });

  console.log(`Created Ollama provider: ${ollamaProvider.id}`);
  console.log(`Models: ${ollamaProvider.getModels().length}`);
  console.log(`Proxy provider: ${proxyProvider.id} (dynamic, getModels()=${proxyProvider.getModels().length})`);
  console.log(`Image provider: ${imageProvider.id}, models=${imageProvider.getAllModels?.().length ?? 0}`);
  console.log(
    `Classifier provider: ${localClassifierProvider.id}, ` +
      `models=${localClassifierProvider.getAllModels?.().length ?? 0}`,
  );
}

/**
 * 工具函数：创建注册了 自定义 Provider 的 Models 集合，供后续示例使用。
 * 返回 MutableModels，可以通过 getModel() 按名称精确查找模型。
 * 如果使用Ollama模型，使用前确保本地 Ollama 服务已启动（默认 http://localhost:11434）。
 * 注册的模型：
 *   - qwen3:8b     — 基础对话模型，无推理能力
 *   - qwen3.5:9b   — 推理模型，reasoning: true
 *   - deepseek-flash / deepseek-v4-pro — 自定义 DeepSeek Provider
 */
function getCustomModels(): MutableModels {
  const models = createModels();

  // Ollama模型Provider
  const ollamaOptions: CreateProviderOptions<Api> = {
      id: 'ollama',
      name: 'Ollama',
      baseUrl: OLLAMA_BASE_URL,
      // keyless 服务也要给一个占位 key（见 showCreateProviderUsage 的说明）
      auth: {
        apiKey: {
          name: 'Ollama',
          resolve: async () => ({ auth: { apiKey: 'ollama' }, source: 'local server' }),
        },
      },
      // 注册两个模型：一个基础模型，一个推理模型
      models: [
        {
          id: 'qwen3:8b',
          name: 'Qwen3 8B (Ollama)',
          api: 'openai-completions',
          provider: 'ollama',
          baseUrl: OLLAMA_BASE_URL,
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131072,
          maxTokens: 32000,
        },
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
          // Ollama 支持 reasoning_effort，但不认识 developer role
          thinkingLevelMap: {
            off: 'none',
            minimal: null,
            low: null,
            medium: null,
            high: 'high',
            xhigh: null,
            max: null,
          },
          compat: {
            supportsDeveloperRole: false,
          },
        },
      ],
      api: openAICompletionsApi(),
    }
  const ollamaProvider: Provider<Api> = createProvider(ollamaOptions);

  // DeepSeek 模型 Provider（演示如何自定义一个带真实 API Key 的 Provider）
  // 模型元数据与 packages/ai/catalog/providers/deepseek.ts 保持一致
  const deepseekOptions: CreateProviderOptions<Api> = {
      id: "deepseek",
      name: "DeepSeek",
      baseUrl: DEEPSEEK_BASE_URL,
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
          thinkingLevelMap: {"off":null,"minimal":null,"low":"low","medium":null,"high":"high","xhigh":null,"max":"max"},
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
          thinkingLevelMap: {"off":null,"minimal":null,"low":null,"medium":null,"high":"high","xhigh":null,"max":"max"},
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
  const customDeepseekProvider: Provider<Api> = createProvider(deepseekOptions);

  models.setProvider(ollamaProvider);
  models.setProvider(customDeepseekProvider);
  return models;
}


/**
 * 练习 pi-ai 的模型基本调用（流式 + 非流式）。
 * 
 * 核心流程：
 *   1. 获取 Provider → 获取 Model
 *   2. 构建 Context (systemPrompt + messages)
 *   3. 调用 stream() 进行流式输出，或 complete() 获取完整结果
 *   4. 从 AssistantMessage 中获取 usage（token 消耗）和 cost（费用）
 *   5. 将 assistant 消息 push 回 context.messages，继续多轮对话
 */
async function showModelUsage(): Promise<void> {
  console.log("\n---------------------------- showModelUsage ----------------------------")

  const customModels = getCustomModels();

  // 通过 getModel() 按名称精确查找模型
  const model = customModels.getModel(USED_MODEL.provider, USED_MODEL.id);
  if (!model) {
    console.error(`"Model '${USED_MODEL.id}' not found in provider '${USED_MODEL.provider}'"`);
    return;
  }

  // 初始化上下文（systemPrompt 与 tools 只是首条 system message 的简写）
  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "你好啊，请用一句话介绍你自己", timestamp: Date.now() }],
  };

  console.log("\n========== 方式1: 流式调用 stream() ==========");

  // ===== 方式1: 流式调用 stream() =====
  // stream() 返回 AssistantMessageEventStream，是一个 AsyncIterable
  const s: AssistantMessageEventStream = customModels.stream(model, context);

  console.log("\n\n>>> Stream Chat with Ollama Model:\n");
  for await (const event of s) {
    switch (event.type) {
      case "start":
        // stream 开始，event.partial 是初始的 AssistantMessage 骨架
        console.log(`[Stream started, model: ${event.partial.model}]`);
        break;
      case "text_start":
        console.log("\n[Text started]");
        break;
      case "text_delta":
        // 增量文本，逐字输出
        process.stdout.write(event.delta);
        break;
      case "text_end":
        console.log("\n[Text ended]");
        break;
      case "thinking_start":
        // 推理模型开始思考（仅 reasoning: true 的模型）
        console.log("[Model is thinking...]");
        break;
      case "thinking_delta":
        // 思考过程增量
        process.stdout.write(event.delta);
        break;
      case "thinking_end":
        console.log("[Thinking complete]");
        break;
      case "toolcall_start":
        console.log(`\n[Tool call started: index ${event.contentIndex}]`);
        break;
      case "toolcall_delta": {
        // 工具调用参数的增量 JSON 片段。
        // 注意：event.partial 是"实时响应"本身，不是事件时刻的快照；参数可能不完整
        // （字段缺失、字符串被截断、数组未结束），至少要按 arguments 可能是 {} 来写。
        const partialCall = event.partial.content[event.contentIndex];
        if (partialCall?.type === "toolCall") {
          console.log(`[Streaming args for ${partialCall.name}]`);
        }
        break;
      }
      case "toolcall_end":
        // 工具调用完成，参数已完整但未验证
        console.log(`\nTool called: ${event.toolCall.name}`);
        console.log(`Arguments: ${JSON.stringify(event.toolCall.arguments)}`);
        break;
      case "done":
        // 正常结束，event.reason 为 "stop" | "length" | "toolUse" | "deferred"
        console.log(`\n[Finished: ${event.reason}]`);
        break;
      case "error":
        // 错误或中止，event.reason 为 "error" | "aborted"
        console.error(`[Error: ${event.reason}]`, event.error.errorMessage);
        break;
    }
  }

  // 流结束后通过 result() 获取最终的 AssistantMessage
  const finalMessage = await s.result();
  console.log(
    "\n\n>>> Stream Chat final result:\n",
    JSON.stringify(finalMessage.content, null, 2),
  );
  // 打印 token 消耗和费用
  // v1.5.2 的 Usage 增加了 reasoning / cacheWrite1h / cost.totalFromProvider 字段
  const usage: Usage = finalMessage.usage;
  logUsage(usage);
  // 1.5.2 新增字段：响应耗时（毫秒）与上游实际处理的模型
  console.log(`Duration: ${finalMessage.durationMs ?? "?"} ms, responseModel: ${finalMessage.responseModel ?? "(n/a)"}`);
  // 将 assistant 消息加入上下文，以便继续多轮对话
  context.messages.push(finalMessage);

  console.log("\n========== 方式2: 非流式调用 complete() ==========");

  // ===== 方式2: 非流式调用 complete() =====
  // Models 上提供了 complete() 便捷方法，等价于 stream().result()
  context.messages.push({
    role: "user",
    content: "再用一句话总结你刚才说的话",
    timestamp: Date.now(),
  });
  const response = await customModels.complete(model, context);
  console.log("\n\n>>> Complete (non-streaming):");
  for (const block of response.content) {
    if (block.type === "text") {
      console.log(block.text);
    } else if (block.type === "thinking") {
      console.log(`[Thinking: ${block.thinking}]`);
    }
  }
  // 使用 calculateCost 手动计算费用（v1.5.2 支持 model.cost.tiers 长上下文分段计价）
  const cost = calculateCost(model, response.usage);
  console.log(`Calculated cost: $${cost.total.toFixed(6)}`);

  console.log("\n========== 方式3: 使用 abort 中止请求 ==========");

  // ===== 方式3: 使用 abort 中止请求 =====
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1000); // 1秒后中止

  const abortStream = customModels.stream(
    model, 
    {
      messages: [{ role: "user", content: "请写一篇很长的文章", timestamp: Date.now() }],
    }, 
    { signal: controller.signal }
  );

  for await (const event of abortStream) {
    if (event.type === "text_delta") {
      process.stdout.write(event.delta);
    } else if (event.type === "error") {
      console.log(`\n[Request ${event.reason === 'aborted' ? 'aborted' : 'errored'}]`);
    }
  }
  const aborted = await abortStream.result();
  console.log(`Aborted message stopReason: ${aborted.stopReason}`);
  // 被中止的消息也可以加入上下文，在后续请求中继续
  // context.messages.push(aborted);
}

/** 打印一份完整的 Usage：token 分类、缓存 token 与费用来源。 */
function logUsage(usage: Usage) {
  console.log(`Tokens: ${usage.input} in / ${usage.output} out / ${usage.totalTokens} total`);
  console.log(`Cache: ${usage.cacheRead} read / ${usage.cacheWrite} write (1h: ${usage.cacheWrite1h ?? 0})`);
  // reasoning 是 output 的子集，只有上报了推理 token 的 Provider 才有值
  console.log(`Reasoning tokens: ${usage.reasoning ?? "(not reported)"}`);
  // cost.total 是"可获得的最优总价"：Provider 上报时以它为准，否则按目录价估算
  console.log(
    `Cost: $${usage.cost.total.toFixed(6)}` +
      ` (${usage.cost.totalFromProvider ? "provider-reported" : "catalog estimate"})`,
  );
}


/**
 * 练习 pi-ai 的工具调用（Tool Calling / Function Calling）。
 * 
 * 核心流程：
 *   1. 用 @earendil-works/pi-schema 的 obj / str / opt / arr 定义参数的 JSON Schema
 *      （v1.5.0 起 pi-ai 不再 re-export TypeBox；也可以直接用 TypeBox 或手写 JSON Schema）
 *   2. 将 Tool 附加到 Context.tools 中
 *   3. 调用模型，模型可能返回 toolCall 类型的 content block
 *   4. 执行工具逻辑，将结果包装为 ToolResultMessage 追加到 context
 *   5. 再次调用模型，让其基于工具结果生成最终回复
 * 
 * 验证工具参数：
 *   - validateToolCall(tools, toolCall): 校验 + 强制类型转换，验证失败抛异常
 *   - validateToolArguments(tool, toolCall): 与 validateToolCall 类似，但接收 Tool + 原始 arguments
 *   - 两者都用 pi-schema 的 compile(schema, { coerce: true })：
 *     "42" → 42、单个值 → 单元素数组、null → 可选字段的 undefined，错误文案是 pi-schema 的路径格式
 */
async function showToolCallingUsage() {
  console.log("\n---------------------------- showToolCallingUsage ----------------------------")

  const customModels = getCustomModels();
  const model = customModels.getModel(USED_MODEL.provider, USED_MODEL.id);
  if (!model) {
    console.error(`"Model '${USED_MODEL.id}' not found in provider '${USED_MODEL.provider}'"`);
    return;
  }

  console.log("\n========== 定义工具并调用模型 ==========");

  // 1. 定义工具参数的 schema（obj() 默认是闭合对象：additionalProperties: false）
  //    StringEnum() 仍从 pi-ai 导出，但返回 pi-schema 的 Schema<T>：
  //    JSON 是 { type: "string", enum: [...] }，Google 等不支持 anyOf/const 的 Provider 也能接受
  const timeParameters = obj({
    timezone: opt(
      str({
        description:
          "Timezone identifier, e.g. 'UTC', 'America/New_York', default 'Asia/Shanghai'",
      }),
    ),
    format: opt(StringEnum(["iso", "human"], { description: "Output format", default: "human" })),
  });
  const calculateParameters = obj({
    expression: str({
      description: "Math expression to evaluate, e.g. '2 + 3 * 4'",
    }),
  });
  const searchParameters = obj({
    query: str({ description: "Search query" }),
    tags: arr(str(), { maxItems: 5, description: "Optional tag filter" }),
  });
  type TimeArgs = Static<typeof timeParameters>;
  type CalculateArgs = Static<typeof calculateParameters>;
  type SearchArgs = Static<typeof searchParameters>;

  // 2. 定义工具描述；constrainedSampling 是 v1.5.x 的新能力：
  //    'prefer' 在 Provider 支持时使用严格的 JSON Schema 约束，否则退回普通工具调用
  const tools: Tool[] = [
    {
      name: "getCurrentTime",
      description: "Get the current time in a specified timezone.",
      parameters: timeParameters,
    },
    {
      name: "calculate",
      description: "Perform a simple arithmetic calculation.",
      parameters: calculateParameters,
      constrainedSampling: { type: "json_schema", strict: "prefer" },
    },
    {
      name: "searchNotes",
      description: "Search notes by query and optional tags.",
      parameters: searchParameters,
    },
  ];

  console.log("\n========== 直接校验并强制转换参数 ==========");

  // pi-schema 的强制转换：单个字符串会被包装成数组
  const coerced = validateToolArguments(tools[2]!, {
    type: "toolCall",
    id: "demo-1",
    name: "searchNotes",
    arguments: { query: "pi-ai", tags: "typescript" },
  }) as SearchArgs;
  console.log(`Coerced tags: ${JSON.stringify(coerced.tags)}`);

  // 缺少必填字段、多余字段都会抛出异常，错误文案是 pi-schema 的 `路径: 原因` 格式
  try {
    validateToolArguments(tools[1]!, {
      type: "toolCall",
      id: "demo-2",
      name: "calculate",
      arguments: {},
    });
  } catch (error) {
    console.log(`Validation error:\n${(error as Error).message}`);
  }

  // 3. 将 Tool 附加到 Context 中
  const context: Context = {
    systemPrompt: "You are a helpful assistant with access to tools. Use them when appropriate.",
    messages: [
      {
        role: "user",
        content: "你好，请问现在是什么时间？另外帮我算一下 123 * 456 等于多少",
        timestamp: Date.now(),
      },
    ],
    tools,
  };

  // 4. 使用 complete() 获取完整响应（非流式，适合工具调用场景）
  const response = await customModels.complete(model, context);
  console.log(`\n>>> Stop reason: ${response.stopReason}`);
  console.log(">>> Response content blocks:");
  for (const block of response.content) {
    if (block.type === "text") {
      console.log(`  [text]: ${block.text}`);
    } else if (block.type === "toolCall") {
      console.log(`  [toolCall]: ${block.name}(${JSON.stringify(block.arguments)})`);
    }
  }

  // 5. 将 assistant 消息追加到上下文
  context.messages.push(response);

  console.log("\n========== 处理工具调用 ==========");

  // 6. 处理工具调用
  console.log("\n>>> Processing Tool Calls...");
  const toolCalls = response.content.filter((b): b is ToolCall => b.type === "toolCall");
  for (const call of toolCalls) {
    // 使用 validateToolCall 校验参数（自动进行类型转换，失败时抛出异常）
    let result: string;
    try {
      // 根据工具名称执行对应逻辑（每个工具的 schema 不同，因此分别窄化）
      switch (call.name) {
        case "getCurrentTime": {
          const args = validateToolCall(tools, call) as TimeArgs;
          result =
            args.format === "iso"
              ? new Date().toISOString()
              : new Date().toLocaleString("zh-CN", {
                  timeZone: args.timezone || "Asia/Shanghai",
                  dateStyle: "full",
                  timeStyle: "long",
                });
          break;
        }
        case "calculate": {
          const args = validateToolCall(tools, call) as CalculateArgs;
          result = `Result: ${evaluateArithmetic(args.expression)}`;
          break;
        }
        case "searchNotes": {
          const args = validateToolCall(tools, call) as SearchArgs;
          result = `Found notes for "${args.query}" with tags ${JSON.stringify(args.tags ?? [])}`;
          break;
        }
        default:
          result = `Unknown tool: ${call.name}`;
      }
    } catch (validationError) {
      // 参数校验失败时，将错误信息作为 isError: true 的 toolResult 返回
      // 模型可以利用这个错误信息重新尝试
      result = `Validation error: ${(validationError as Error).message}`;
      context.messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: result }],
        isError: true,
        timestamp: Date.now(),
      });
      continue;
    }

    // 添加工具结果到上下文
    console.log(`  ${call.name}: ${result}`);
    const toolResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: result }],
      isError: false,
      timestamp: Date.now(),
    };
    context.messages.push(toolResult);
  }

  console.log("\n========== 继续对话（基于工具结果） ==========");

  // 7. 如果有工具调用，让模型基于工具结果继续生成回复
  if (toolCalls.length > 0) {
    const continuation = await customModels.complete(model, context);
    context.messages.push(continuation);
    console.log("\n>>> After tool execution:");
    for (const block of continuation.content) {
      if (block.type === "text") {
        console.log(`  ${block.text}`);
      }
    }
  }

  console.log(`\n>>> Conversation has ${context.messages.length} messages`);
}

/** 只支持 `a op b` 的极简求值，避免在示例里使用 eval。 */
function evaluateArithmetic(expression: string): string {
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*([+\-*/])\s*(-?\d+(?:\.\d+)?)\s*$/.exec(expression);
  if (!match) return `unsupported expression: ${expression}`;
  const left = Number(match[1]);
  const right = Number(match[3]);
  const result = match[2] === "+" ? left + right
    : match[2] === "-" ? left - right
    : match[2] === "*" ? left * right
    : right === 0 ? Number.NaN
    : left / right;
  return Number.isNaN(result) ? "not a number" : String(result);
}


// ===============================================================
// 以下为进阶示例
// ===============================================================

/**
 * 练习 pi-ai 的错误处理机制。
 * 
 * pi-ai 的请求失败不会抛出异常，而是通过流事件和 AssistantMessage 传递错误信息：
 *   - 流式: event.type === "error"，event.reason 为 "error" 或 "aborted"
 *   - 非流式: response.stopReason === "error" 或 "aborted"
 *   - errorMessage 属性包含错误描述，content 包含错误前的部分内容，usage 包含部分 token
 * 
 * v1.5.2 提供的错误归类工具：
 *   - isContextOverflow(message, contextWindow?): 判断是否为上下文溢出
 *   - isRetryableAssistantError(message): 判断是否值得重试（限流、连接中断等）
 *   - ModelsError: Models 层错误，code 为 model_source / model_validation / provider / stream / auth / oauth
 * 
 * 注意：请求开始前的 setup 失败（Provider 未注册、未配置凭证）也走 error 事件，
 * 不再从 Models 层同步抛出异常。
 */
async function showErrorHandlingUsage() {
  console.log("\n---------------------------- showErrorHandlingUsage ----------------------------")

  const customModels = getCustomModels();
  const model = customModels.getModel(USED_MODEL.provider, USED_MODEL.id);
  if (!model) {
    console.error(`"Model '${USED_MODEL.id}' not found in provider '${USED_MODEL.provider}'"`);
    return;
  }

  console.log("\n========== 场景1: 流式请求中的错误处理 ==========");

  // ===== 场景1: 流式请求中的错误处理 =====
  const context: Context = {
    messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
  };

  const eventKinds: AssistantMessageEvent["type"][] = [];
  const s = customModels.stream(model, context);
  for await (const event of s) {
    eventKinds.push(event.type);
    if (event.type === "error") {
      // event.reason: "error"（网络/认证等错误）或 "aborted"（主动取消）
      console.error(`[Stream error] reason=${event.reason}`);
      console.error(`  message: ${event.error.errorMessage}`);
      // event.error 是一个 AssistantMessage，包含部分内容
      console.error(`  partial content blocks: ${event.error.content.length}`);
      console.error(`  partial tokens: ${event.error.usage.totalTokens}`);
    }
  }
  const message = await s.result();
  console.log(`Events seen: ${eventKinds.join(" → ")}`);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    console.log(`Request failed: ${message.errorMessage}`);
    console.log(`  isContextOverflow: ${isContextOverflow(message, model.contextWindow)}`);
    console.log(`  isRetryable: ${isRetryableAssistantError(message)}`);
    // 即使失败，message 也可以被加入上下文继续对话
    // context.messages.push(message);
    // context.messages.push({ role: "user", content: "Please continue", timestamp: Date.now() });
    // await customModels.complete(model, context);
  }

  console.log("\n========== 场景2: complete() 直接检查 stopReason ==========");

  // ===== 场景2: complete() 直接检查 stopReason =====
  const response = await customModels.complete(model, context);
  const stopLabel: Record<StopReason, string> = {
    pending: "no result yet",
    stop: "success",
    length: "truncated at max tokens",
    toolUse: "waiting for tool results",
    deferred: "continues asynchronously",
    error: "failed",
    aborted: "cancelled",
  };
  console.log(`stopReason=${response.stopReason} → ${stopLabel[response.stopReason]}`);
  if (response.stopReason === "error") {
    console.error(`Complete failed: ${response.errorMessage}`);
  } else if (response.stopReason === "length") {
    console.warn(`Output truncated at max tokens: ${response.usage.output} tokens`);
  }

  console.log("\n========== 场景3: 使用 onPayload / onResponse 调试请求 ==========");

  // ===== 场景3: 使用 onPayload / onResponse 调试请求 =====
  // onPayload 可以返回替换后的 payload；返回 undefined 表示不修改
  const debugOptions: StreamOptions = {
    onPayload: (payload: unknown) => {
      console.log("Request payload:", JSON.stringify(payload).substring(0, 200) + "...");
      return undefined;
    },
    onResponse: (resp) => {
      // 在收到响应后检查 HTTP 状态和头部
      console.log(`HTTP ${resp.status}, headers:`, Object.keys(resp.headers));
    },
  };
  await customModels.complete(model, context, debugOptions);

  console.log("\n========== 场景4: Models 层错误码 ==========");

  // Models 层的错误（未注册的 Provider、凭证存储失败等）会以 ModelsError 出现
  const unknownProviderModel: Model<Api> = {
    ...model,
    provider: "not-registered",
    baseUrl: "http://localhost:1",
  };
  const unknownStream = customModels.stream(unknownProviderModel, context);
  const unknownResult = await unknownStream.result();
  console.log(`stopReason: ${unknownResult.stopReason}`);
  console.log(`errorMessage: ${unknownResult.errorMessage}`);
  console.log(`ModelsError codes: model_source / model_validation / provider / stream / auth / oauth`);
  console.log(`ModelsError is an Error subclass: ${new ModelsError("provider", "example") instanceof Error}`);
}

/**
 * 练习 pi-ai 的统一推理/思考接口（streamSimple / completeSimple）。
 * 
 * streamSimple / completeSimple 提供了一个跨提供商的统一推理级别参数：
 *   - reasoning: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
 *     （v1.5.2 新增 'max'，且 xhigh / max 需要模型显式支持）
 * 
 * 与 stream / complete（provider-specific options）的区别：
 *   - stream/complete: 需要 hasApi 窄化后使用 API 特定选项（如 thinkingEnabled, reasoningEffort）
 *   - streamSimple/completeSimple: 统一 reasoning 参数，pi 自动转换为各 Provider 的原生参数
 * 
 * 获取模型支持的推理级别：
 *   - getSupportedThinkingLevels(model): 返回 ModelThinkingLevel[]，包含 "off"
 *   - clampThinkingLevel(model, level): 将请求的级别调整为最接近的可用级别
 */
async function showThinkingUsage() {
  console.log("\n---------------------------- showThinkingUsage ----------------------------")

  const customModels = getCustomModels();
  // 通过 getModel() 按名称精确查找推理模型
  const reasoningModel = customModels.getModel('ollama', 'qwen3.5:9b');
  if (!reasoningModel) {
    console.log("No reasoning model available (qwen3.5:9b not found)");
    return;
  }

  console.log("\n========== 查询推理能力 ==========");
  const supportedLevels = getSupportedThinkingLevels(reasoningModel);
  console.log(`Model: ${reasoningModel.id}`);
  console.log(`  Reasoning: ${reasoningModel.reasoning}`);
  console.log(`  Supported thinking levels: ${supportedLevels.join(', ')}`);

  // 如果请求的级别不被支持，clampThinkingLevel 会找到最接近的可用级别
  const requestedLevel: ModelThinkingLevel = "xhigh";
  const actualLevel = clampThinkingLevel(reasoningModel, requestedLevel);
  console.log(`  Requested: ${requestedLevel} → Clamped to: ${actualLevel}`);

  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "请解释量子纠缠的基本原理", timestamp: Date.now() }],
  };

  console.log("\n========== completeSimple：统一推理参数 ==========");

  // ===== 使用 completeSimple + 统一 reasoning 参数 =====
  const options: SimpleStreamOptions = { reasoning: 'medium' };
  const response = await customModels.completeSimple(reasoningModel, context, options);

  console.log(`\n>>> Reasoning response (stopReason: ${response.stopReason}):`);
  for (const block of response.content) {
    if (block.type === "thinking") {
      // 注意：某些 Provider 在 streamSimple 中会流式输出 thinking 事件
      console.log(`[Thinking]: ${block.thinking.substring(0, 200)}...`);
    } else if (block.type === "text") {
      console.log(`[Text]: ${block.text}`);
    }
  }
  console.log(`Tokens: ${response.usage.totalTokens}, Cost: $${response.usage.cost.total.toFixed(6)}`);
  // 1.5.x：记录请求的 pi 级别与 Provider 原生级别，便于对齐两套词汇
  console.log(
    `Requested level: ${response.thinkingLevel ?? "(n/a)"}, provider level: ${response.providerThinkingLevel ?? "(n/a)"}`,
  );

  console.log("\n========== streamSimple：流式推理 ==========");

  // ===== 流式推理：streamSimple =====
  const s = customModels.streamSimple(reasoningModel, context, { reasoning: 'high' });
  for await (const event of s) {
    switch (event.type) {
      case "thinking_start":
        console.log("[Model started thinking]");
        break;
      case "thinking_delta":
        process.stdout.write(event.delta);
        break;
      case "thinking_end":
        console.log("\n[Thinking complete]");
        break;
      case "text_delta":
        process.stdout.write(event.delta);
        break;
      case "done":
        console.log(`\n[Finished: ${event.reason}]`);
        break;
      case "error":
        console.log(`\n[Error: ${event.reason}] ${event.error.errorMessage}`);
        break;
    }
  }
}

/**
 * 练习系统消息（System Messages）—— v1.5.x 的对话内提示更新。
 *
 * Context.systemPrompt / Context.tools 只是首条 system message 的简写，
 * 请求前由 normalizeContext() 折叠成 TranscriptContext。
 * 之后的对话可以在任意位置插入新的 system message，用来：
 *   - content: 追加指令
 *   - sections: 按名字替换/删除命名段落（null 表示删除）
 *   - toolsAdded / toolsRemoved: 动态增删工具
 *
 * 不同模型的处理方式不同（见 Model.compat.supportsMidConvoSystemMessages）：
 *   - 支持中途 system 消息的模型：原样就地发送，缓存前缀不失效
 *   - 其他模型：collapseSystemMessages() 把整段历史重放成首条 system message
 *
 * 重放工具：
 *   - getCurrentSystemPrompt(messages): 得到当前提示词
 *   - getCurrentTools(messages): 得到当前工具集合
 */
async function showSystemMessageUsage() {
  console.log("\n---------------------------- showSystemMessageUsage ----------------------------")

  const readTool: Tool = {
    name: "read",
    description: "Read a file from disk.",
    parameters: obj({ path: str({ description: "File path" }) }),
  };
  const searchTool: Tool = {
    name: "search",
    description: "Search the workspace.",
    parameters: obj({ query: str({ description: "Query" }) }),
  };

  const initialSystem: SystemMessage = {
    role: "system",
    content: "You are a helpful assistant.",
    sections: { rules: "<rules>Be brief.</rules>" },
    toolsAdded: [readTool],
    timestamp: 1,
  };
  const firstUser: UserMessage = { role: "user", content: "hi", timestamp: 2 };
  const updatedSystem: SystemMessage = {
    role: "system",
    content: "",
    sections: { rules: "<rules>Be thorough.</rules>" },
    toolsAdded: [searchTool],
    toolsRemoved: [{ name: "read" }],
    timestamp: 3,
  };
  const messages: Message[] = [initialSystem, firstUser, updatedSystem];

  console.log("\n========== 重放当前提示词与工具 ==========");
  console.log(`Current prompt:\n${getCurrentSystemPrompt(messages)}`);
  console.log(`Current tools: ${getCurrentTools(messages).map((tool) => tool.name).join(", ")}`);

  console.log("\n========== normalizeContext 折叠简写 ==========");
  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    tools: [readTool],
  };
  const transcript = normalizeContext(context);
  console.log(`First transcript message role: ${transcript.messages[0]?.role}`);
  console.log(`System prompt from transcript: ${getCurrentSystemPrompt(transcript.messages)}`);
  // 注意：TranscriptContext 只有 messages，systemPrompt / tools 已折叠进 system message

  console.log("\n========== 用 Faux Provider 验证整段对话可发送 ==========");
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText("Thorough answer, as requested.")])]);
  const response = await models.complete(faux.getModel(), { messages });
  console.log(`stopReason: ${response.stopReason}, text: ${response.content.map((b) => (b.type === "text" ? b.text : "")).join("")}`);
}

/**
 * 练习 Faux Provider —— 用于单元测试的模拟 Provider。
 * 
 * Faux Provider 提供可预编程的响应队列，适合：
 *   - 单元测试：不依赖真实 API
 *   - 开发调试：确定性输出
 *   - 演示：无需 API key
 * 
 * 核心 API（v1.5.2 返回的是一个 handle，而不是全局注册表）：
 *   - fauxProvider(options): 创建 handle
 *   - faux.provider: 注册到 Models 用
 *   - faux.models / faux.getModel(id): 访问模型
 *   - faux.setResponses([...]): 设置响应队列（替换所有待消费响应）
 *   - faux.appendResponses([...]): 追加响应到队列末尾
 *   - faux.getPendingResponseCount(): 查看剩余响应数
 *   - faux.state.callCount / deferredFetchCount / cancelledDeferred
 *   - fauxAssistantMessage(blocks, options): 构建预设的 AssistantMessage
 *   - fauxText(text), fauxThinking(text), fauxToolCall(name, args): 构建 content blocks
 */
async function showFauxProviderUsage() {
  console.log("\n---------------------------- showFauxProviderUsage ----------------------------")

  // 创建 Faux Provider
  const faux = fauxProvider({
    tokensPerSecond: 50, // 可选：限制 token 输出速率，模拟真实延迟
  });

  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel(); // 获取默认 faux 模型

  console.log("\n========== 第一轮：预设工具调用响应 ==========");

  // 构建上下文
  const context: Context = {
    messages: [{ role: "user", content: "Summarize package.json and then call echo", timestamp: Date.now() }],
  };

  // 预设第一轮响应：模型返回思考 + 工具调用
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxThinking("Need to inspect package metadata first."),
        fauxToolCall("echo", { text: "package.json" }),
      ],
      { stopReason: "toolUse" },
    ),
  ]);

  // 第一轮请求
  const first = await models.complete(model, context, {
    sessionId: "session-1",
    cacheRetention: "short",
  });
  context.messages.push(first);
  console.log(`First response stopReason: ${first.stopReason}`);
  for (const block of first.content) {
    if (block.type === "thinking") console.log(`  Thinking: ${block.thinking}`);
    if (block.type === "toolCall") console.log(`  ToolCall: ${block.name}(${JSON.stringify(block.arguments)})`);
  }

  // 模拟工具执行结果
  const toolCallBlock = first.content.find((b) => b.type === "toolCall");
  if (toolCallBlock && toolCallBlock.type === "toolCall") {
    context.messages.push({
      role: "toolResult",
      toolCallId: toolCallBlock.id,
      toolName: toolCallBlock.name,
      content: [{ type: "text", text: "package.json contents here" }],
      isError: false,
      timestamp: Date.now(),
    });
  }

  console.log("\n========== 第二轮：预设文本回复 + 流式输出 ==========");

  // 预设第二轮响应：最终文本回复
  faux.setResponses([
    fauxAssistantMessage([
      fauxThinking("Now I can summarize the tool output."),
      fauxText("Here is the summary: package.json contains project metadata."),
    ]),
  ]);

  // 第二轮流式请求
  const s = models.stream(model, context);
  for await (const event of s) {
    if (event.type === "text_delta") process.stdout.write(event.delta);
    if (event.type === "thinking_delta") process.stdout.write(`[think] ${event.delta}`);
  }
  console.log();

  console.log("\n========== 状态检查 & 多模型 Faux ==========");

  // 检查状态
  console.log(`Pending responses: ${faux.getPendingResponseCount()}`);
  console.log(`Total calls: ${faux.state.callCount}`);
  console.log(`Models: ${faux.models.map((m) => m.id).join(", ")}`);

  // 多模型 Faux Provider（用于模型切换测试）
  const multiFaux = fauxProvider({
    provider: "faux-multi",
    models: [
      { id: "faux-fast", reasoning: false },
      { id: "faux-thinker", reasoning: true },
    ],
  });
  models.setProvider(multiFaux.provider);
  const thinker = multiFaux.getModel("faux-thinker");
  console.log(`Faux thinker model reasoning: ${thinker?.reasoning}`);
}

/**
 * 练习 deferred（延迟/异步）响应。
 *
 * 1.5.x 支持"先返回句柄，再轮询结果"的 Provider（如 OpenAI 的 background 模式）：
 *   - 请求时传 streamSimple(..., { deferred: true }) 或 { deferred: { window: '1h' } }
 *   - 首个结果是 stopReason === "deferred"，带 deferred 句柄
 *   - models.fetchDeferred(model, handle) 轮询；未就绪时仍是 "deferred"
 *   - models.cancelDeferred(model, handle) 取消
 *   - models.streamDeferred() 是流式版本，每一步都会产生一个 pi.ai.poll span
 *
 * Faux Provider 用 { deferred: { pendingFetches, pollAfterMs } } 模拟这个过程。
 */
async function showDeferredUsage() {
  console.log("\n---------------------------- showDeferredUsage ----------------------------")

  const faux = fauxProvider({ deferred: { pendingFetches: 1, pollAfterMs: 0 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();

  faux.setResponses([fauxAssistantMessage([fauxText("Background result ready.")])]);

  const context: Context = {
    messages: [{ role: "user", content: "Run this in the background", timestamp: Date.now() }],
  };

  console.log("\n========== 提交请求，拿到 deferred 句柄 ==========");
  const submitted = await models.streamSimple(model, context, { deferred: true }).result();
  console.log(`stopReason: ${submitted.stopReason}`);
  const handle = submitted.deferred;
  if (!handle) {
    console.log("Provider did not return a deferred handle");
    return;
  }
  console.log(`handle: ${handle.provider}/${handle.modelId} id=${handle.id}, pollAfterMs=${handle.pollAfterMs ?? 0}`);

  console.log("\n========== 轮询 ==========");
  const firstPoll = await models.fetchDeferred(model, handle);
  console.log(`poll #1 stopReason: ${firstPoll.stopReason}`);
  console.log(`deferredFetchCount: ${faux.state.deferredFetchCount}`);

  const finalPoll = await models.fetchDeferred(model, handle);
  console.log(`poll #2 stopReason: ${finalPoll.stopReason}`);
  for (const block of finalPoll.content) {
    if (block.type === "text") console.log(`  ${block.text}`);
  }

  // 取消：需要一个仍在进行中的句柄
  // await models.cancelDeferred(model, handle);
}

/**
 * 练习跨 Provider 模型切换（Cross-Provider Handoffs）。
 * 
 * pi-ai 支持在同一对话中切换不同 Provider 的模型，自动处理消息格式转换：
 *   - 用户消息和工具结果：原样传递
 *   - 同 Provider/API/模型的 assistant 消息：原样保留（包括 thinking 签名）
 *   - 不同模型的 assistant 消息：thinking 块被丢弃（签名只对原模型有效）
 *   - 工具调用和文本内容：原样保留
 * 
 * 适用场景：
 *   - 用快速模型处理简单任务，切换到强模型处理复杂推理
 *   - Provider 故障时切换到备用 Provider
 *   - 比较不同模型对同一对话的响应
 */
async function showCrossProviderHandoffUsage() {
  console.log("\n---------------------------- showCrossProviderHandoffUsage ----------------------------")

  // 注册多个 Provider 到同一个 Models 集合
  const models = createModels();
  models.setProvider(deepseekProvider());
  models.setProvider(openaiProvider());

  const context: Context = { messages: [] };

  // 先确认两个 Provider 是否配置了凭证；checkAuth 不会刷新 OAuth、没有副作用
  const deepseekAuth = await models.checkAuth('deepseek');
  const openaiAuth = await models.checkAuth('openai');
  console.log(`deepseek auth: ${deepseekAuth ? deepseekAuth.source : 'not configured'}`);
  console.log(`openai auth: ${openaiAuth ? openaiAuth.source : 'not configured'}`);
  if (!deepseekAuth || !openaiAuth) {
    console.log('需要 DEEPSEEK_API_KEY 与 OPENAI_API_KEY（或存储凭证），跳过此示例');
    return;
  }

  console.log("\n========== 第一轮：DeepSeek ==========");

  // 第一轮：使用 DeepSeek 模型
  const deepseekModel = models.getModel('deepseek', 'deepseek-flash');
  if (deepseekModel) {
    context.messages.push({
      role: "user",
      content: "What is 25 * 18?",
      timestamp: Date.now(),
    });
    const response = await models.complete(deepseekModel, context, {
      // 显式 apiKey 优先级最高；留空时回落到 provider 的 envApiKeyAuth / 存储凭证
      apiKey: DEEPSEEK_API_KEY || undefined,
    });
    context.messages.push(response);
    console.log(`[DeepSeek]: ${textOf(response)}`);
  }

  console.log("\n========== 第二轮：切换到 OpenAI ==========");

  // 第二轮：切换到 OpenAI 模型继续对话
  const openaiModel = models.getModel('openai', 'gpt-4o-mini');
  if (openaiModel) {
    context.messages.push({
      role: "user",
      content: "Is that calculation correct?",
      timestamp: Date.now(),
    });
    const response = await models.complete(openaiModel, context);
    context.messages.push(response);
    console.log(`[OpenAI]: ${textOf(response)}`);
  }

  console.log(`Conversation: ${context.messages.length} messages across providers`);
}

/** 取一条 assistant 消息里的文本；失败时给出 stopReason 与错误信息。 */
function textOf(message: AssistantMessage): string {
  const text = message.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
    .trim();
  if (text) return text;
  return `(${message.stopReason}${message.errorMessage ? `: ${message.errorMessage}` : ''})`;
}

/**
 * 练习 Context 的序列化与反序列化。
 * 
 * Context 对象可以通过 JSON.stringify/JSON.parse 进行序列化，用于：
 *   - 持久化对话历史到数据库或文件
 *   - 在浏览器中保存到 localStorage
 *   - 在服务之间传输对话上下文
 *   - 实现聊天记录的导入/导出
 * 
 * 注意：
 *   - Model 也是纯数据（没有函数），可以一起序列化，用于记住"这段对话用的是哪个模型"
 *   - 如果消息中包含图片（base64）或工具 schema，也会被序列化
 *   - 序列化后可以在任意时间点恢复并继续对话，甚至切换到不同模型
 */
function showContextSerializationUsage() {
  console.log("\n---------------------------- showContextSerializationUsage ----------------------------")

  // 构建上下文
  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [
      { role: "user", content: "What is TypeScript?", timestamp: Date.now() },
    ],
    tools: [
      {
        name: "get_time",
        description: "Get the current time",
        parameters: obj({ timezone: opt(str({ description: "Optional timezone" })) }),
      },
    ],
  };

  console.log("\n========== 序列化 ==========");

  // 序列化上下文
  const serialized = JSON.stringify(context);
  console.log(`Serialized context: ${serialized.length} chars`);

  // 可以保存到任何地方
  // localStorage.setItem('conversation', serialized);
  // await db.save(serialized);
  // fs.writeFileSync('conversation.json', serialized);

  console.log("\n========== 反序列化恢复 ==========");

  // 反序列化恢复
  const restored = JSON.parse(serialized) as Context;
  console.log(`Restored messages: ${restored.messages.length}`);
  console.log(`System prompt: ${restored.systemPrompt}`);
  console.log(`Restored tools: ${getCurrentTools(normalizeContext(restored).messages).map((t) => t.name).join(", ")}`);

  // 恢复后可以继续对话（需要 model 实例）
  // restored.messages.push({ role: "user", content: "Tell me more", timestamp: Date.now() });
  // const response = await models.complete(model, restored);
}

/**
 * 练习 CredentialStore 与登录/登出。
 * 
 * CredentialStore 用于持久化存储 API key 和 OAuth token：
 *   - InMemoryCredentialStore: 内存存储（默认，进程重启后丢失）
 *   - 可自定义实现：文件存储、数据库存储、localStorage 等
 * 
 * 契约（v1.5.2）：
 *   - read(providerId)            读取凭证（可能已过期）
 *   - list()                      列出非机密的 { providerId, type } 元数据
 *   - modify(providerId, fn)      唯一的写入路径，串行化的读-改-写
 *   - delete(providerId)          删除凭证（登出）
 * 
 * 认证解析优先级：stored credential > 环境变量。
 * 存储的凭证"拥有"该 Provider：存储后环境变量不再被查询。
 * 登录/登出由 Models 编排：models.login() / models.logout()。
 */
async function showCredentialStoreUsage() {
  console.log("\n---------------------------- showCredentialStoreUsage ----------------------------")

  // 创建内存凭证存储
  const store: CredentialStore = new InMemoryCredentialStore();

  // 将 store 注入到 Models 中
  const models = createModels({ credentials: store });
  models.setProvider(deepseekProvider());

  console.log("\n========== CredentialStore 操作 ==========");

  // 写入凭证：modify 是唯一写路径，fn 拿到当前值
  const credential: Credential = { type: "api_key", key: "sk-demo-not-a-real-key" };
  await store.modify("deepseek", async () => credential);

  // 读取凭证
  const stored = await store.read("deepseek");
  console.log(`Credential type: ${stored?.type}`);

  // 枚举元数据（不会解析 or 暴露 secret）
  const listed = await store.list();
  console.log(`Stored providers: ${listed.map((info) => `${info.providerId}:${info.type}`).join(", ")}`);

  // 写入后，getAuth 会优先使用存储的凭证，并标注来源
  const auth: AuthResult | undefined = await models.getAuth("deepseek");
  console.log(`Auth source: ${auth?.source}`);

  console.log("\n========== models.login / models.logout ==========");

  // login 走 Provider 自己的 auth 流程；envApiKeyAuth 会弹出一个 secret prompt
  const interaction: AuthInteraction = {
    prompt: async (prompt) => {
      console.log(`  [prompt] ${prompt.type}: ${prompt.message}`);
      return "sk-entered-by-user";
    },
    notify: (event) => console.log(`  [notify] ${event.type}`),
  };
  const loggedIn = await models.login("deepseek", "api_key", interaction);
  console.log(`Logged in credential type: ${loggedIn.type}`);

  // 删除凭证（登出）
  await models.logout("deepseek");
  console.log(`After logout, credential: ${(await store.read("deepseek"))?.type ?? "(none)"}`);

  console.log(`\nInMemoryCredentialStore is the default when no store is provided`);
}

/**
 * 练习 client identity 与请求头改写。
 *
 * 1.4.0 起可以声明"应用身份"，pi-ai 会映射到各 Provider 的归属头：
 *   - userAgent: "detailed" | "short" | { custom }
 *   - attribution: { name, url, categories }，缺失或 null 表示不发送
 *     例如 OpenRouter 的 HTTP-Referer / X-OpenRouter-Title / X-OpenRouter-Categories
 *
 * 两种设置方式：
 *   - createModels({ identity }) 作为默认值
 *   - 单次请求 options.identity 覆盖默认值（按字段合并）
 *
 * transformHeaders 是 Models 独有的能力：在 auth / model.headers / options.headers
 * 合并之后、分发到 Provider 之前运行，拥有最终控制权（返回 null 可删除某个头）。
 * 它是 Models 层选项，Provider 永远看不到它。
 */
async function showIdentityUsage() {
  console.log("\n---------------------------- showIdentityUsage ----------------------------")

  const identity: ClientIdentity = {
    userAgent: "short",
    attribution: { name: "pi-learn", url: "https://example.com/pi-learn", categories: ["learning"] },
  };

  const models: MutableModels = createModels({ identity });
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);

  const model = faux.getModel();
  console.log(`User-Agent: ${formatUserAgent(identity)}`);
  console.log(`Merged identity: ${JSON.stringify(mergeClientIdentity(identity, { version: "9.9.9" }))}`);
  // 归属头按 Provider 端点生成（这里用 OpenRouter 的模型元数据做演示）
  const openrouterModel = getBuiltinModel('openrouter', 'openrouter/auto');
  console.log(`OpenRouter headers: ${JSON.stringify(getIdentityHeaders(openrouterModel, identity))}`);

  console.log("\n========== 单次请求覆盖 + transformHeaders ==========");
  const response = await models.complete(
    model,
    { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
    {
      identity: { attribution: null },  // 本次请求不发送归属头
      transformHeaders: async (headers) => ({ ...headers, "X-Learn-Request": "pi-ai-usage" }),
    },
  );
  console.log(`stopReason: ${response.stopReason}`);

  console.log("\n========== withClientIdentity 包装 ==========");
  const wrapped: Models = withClientIdentity(models, { userAgent: { custom: "pi-learn/1.0" } });
  console.log(`Wrapped still sees ${wrapped.getModels().length} model(s); User-Agent is per request`);
}

/**
 * 练习图像生成（0.99.0 起并入统一 Provider）。
 *
 * 要点：
 *   - ImageModel 带 type: "image"，只能用于 generateImages()，stream() 会拒绝
 *   - 认证与 chat 请求共用同一个 Provider 凭证
 *   - 失败不会 reject，而是返回 stopReason: "error" 的 AssistantImages
 *   - 输出既可能是图片，也可能是图片 + 文本（看 model.output）
 */
async function showImageGenerationUsage() {
  console.log("\n---------------------------- showImageGenerationUsage ----------------------------")

  const models = builtinModels();
  const imageModel: ImageModel<string> | undefined = models.getModelOfType(
    'image',
    'openrouter',
    'google/gemini-3.1-flash-image',
  );
  if (!imageModel) {
    console.log("Image model not found in the built-in catalog");
    return;
  }
  console.log(`model: ${imageModel.id}, input: ${imageModel.input.join("+")}, output: ${imageModel.output.join("+")}`);

  // 先确认该 Provider 已配置凭证，避免一次必然失败的请求
  const available = await models.getAvailableOfType('image', 'openrouter');
  if (available.length === 0) {
    console.log("OPENROUTER_API_KEY is not configured, skipping the request");
    return;
  }

  const result = await models.generateImages(imageModel, {
    input: [{ type: "text", text: "Generate a red circle on a plain white background." }],
  });
  console.log(`stopReason: ${result.stopReason}${result.errorMessage ? ` (${result.errorMessage})` : ""}`);
  for (const block of result.output) {
    if (block.type === "text") console.log(`  [text] ${block.text}`);
    else console.log(`  [image] ${block.mimeType}, ${block.data.length} base64 chars`);
  }
  if (result.usage) console.log(`Cost: $${result.usage.cost.total.toFixed(6)}`);
}

/**
 * 练习结构化分类（classifier 模型）。
 *
 * 要点：
 *   - ClassifierModel 带 type: "classifier"，只能用于 classify()
 *   - 输入是 JSON state + 可选的图片，问题类型有 choice / score / bool
 *   - 与 generateImages 一样，失败不 reject，返回 stopReason: "error"
 *   - 答案带置信度/概率，usage 按目录价计费
 */
async function showClassificationUsage() {
  console.log("\n---------------------------- showClassificationUsage ----------------------------")

  const models = builtinModels();
  const classifier: ClassifierModel<string> | undefined = models.getModelOfType(
    'classifier',
    'typesafe',
    'jev-latest',
  );
  if (!classifier) {
    console.log("Classifier model not found in the built-in catalog");
    return;
  }

  const available = await models.getAvailableOfType('classifier', 'typesafe');
  if (available.length === 0) {
    console.log("TYPESAFE_API_KEY is not configured, skipping the request");
    return;
  }

  const result = await models.classify(classifier, {
    state: { message: "The change works perfectly, thanks." },
    questions: {
      category: {
        type: "choice",
        instructions: "Classify the message.",
        criteria: {
          approval: "The user approves of the result",
          correction: "The user requests a correction",
        },
      },
      satisfaction: {
        type: "score",
        instructions: "Score user satisfaction.",
        criteria: ["dissatisfied", "neutral", "satisfied"],
      },
      approved: {
        type: "bool",
        instructions: "Does the user approve?",
        criteria: { true: "Approval", false: "No approval" },
      },
    },
  });

  console.log(`stopReason: ${result.stopReason}${result.errorMessage ? ` (${result.errorMessage})` : ""}`);
  console.log(JSON.stringify(result.answers, null, 2));
  if (result.usage) console.log(`Cost: $${result.usage.cost.total.toFixed(6)}`);
}

/**
 * 练习 telemetry（pi-ai 自带的 pi.ai.request span）。
 *
 * 传入的是父 span（TelemetrySpan），不是 adapter：
 *   - Models.stream() / streamSimple() 创建 pi.ai.request
 *   - streamDeferred() 每次轮询创建一个 pi.ai.poll
 *   - 直接调用 api/* 实现不会产生 span
 *
 * AI_TELEMETRY_SCHEMA 描述了 Pi 自有词汇（属性、事件、指标）。
 * span 只记录 token、成本、块大小等元数据，不记录提示词、生成文本或工具参数。
 */
async function showTelemetryUsage() {
  console.log("\n---------------------------- showTelemetryUsage ----------------------------")

  console.log(`Schema version: ${AI_TELEMETRY_SCHEMA.version}`);
  console.log(`Spans: ${Object.keys(AI_TELEMETRY_SCHEMA.spans).join(", ")}`);
  console.log(`Metrics: ${Object.keys(AI_TELEMETRY_SCHEMA.metrics ?? {}).join(", ")}`);

  const telemetry = new InMemoryTelemetryContext();
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText("hello from telemetry demo")])]);

  const model = faux.getModel();
  const context: Context = {
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
  };

  await telemetry.startSpan({ name: "application.turn" }, async (span) => {
    const response = await models.completeSimple(model, context, { telemetry: span });
    console.log(`\nResponse: ${response.content.map((b) => (b.type === "text" ? b.text : "")).join("")}`);
  });

  const { traces } = await telemetry.findTraces({});
  for (const trace of traces) {
    for (const span of trace.spans) {
      console.log(`  span ${span.name} (${span.endedMs - span.startedMs} ms) attributes=${JSON.stringify(span.attributes)}`);
      for (const event of span.events) console.log(`    event ${event.name}`);
    }
  }
}

/**
 * 练习会话级 prompt cache 与相关工具函数。
 *
 * 请求级参数：
 *   - sessionId: 会话标识；Provider 用它做前缀缓存、会话粘性路由、会话级连接复用
 *   - cacheRetention: "none" | "short" | "long"
 *
 * 会话结束时调用 cleanupSessionResources(sessionId)，释放：
 *   - Anthropic message threads（1.5.1 起，带 sessionId 时默认开启）
 *   - Codex 的 WebSocket 连接池
 *   - 按会话记录的重试/严格工具状态
 *
 * prompt cache 预热策略（cache-warming.ts，1.5.1 从 coding-agent 移入 pi-ai）：
 *   - getPromptCacheTtlMs(model, options): 该请求会写入的缓存生命周期
 *   - getCacheWarmingDelayMs(ttlMs): 何时预热
 *   - evaluateCacheWarming(model, promptTokens, phase): 预热是否划算
 *   - getCacheWarmingRequestOptions(options, signal): 预热请求的选项（maxTokens: 1、禁用续接）
 */
async function showSessionsAndCacheUsage() {
  console.log("\n---------------------------- showSessionsAndCacheUsage ----------------------------")

  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  faux.setResponses([
    fauxAssistantMessage([fauxText("first")]),
    fauxAssistantMessage([fauxText("second")]),
  ]);

  const cacheRetention: CacheRetention = "short";
  const sessionId = "learn-session-1";
  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "A reasonably long prompt so the cache math is visible.", timestamp: 1 }],
  };

  console.log("\n========== 同一会话的两次请求（Faux 模拟缓存） ==========");
  const first = await models.complete(model, context, { sessionId, cacheRetention });
  console.log(`#1 input=${first.usage.input} cacheRead=${first.usage.cacheRead} cacheWrite=${first.usage.cacheWrite}`);
  // 不把上一条回复写回上下文，保证提示词不变，才能命中缓存前缀
  const second = await models.complete(model, context, { sessionId, cacheRetention });
  console.log(`#2 input=${second.usage.input} cacheRead=${second.usage.cacheRead} cacheWrite=${second.usage.cacheWrite}`);

  console.log("\n========== prompt cache 预热策略（真实模型元数据） ==========");
  const claude = getBuiltinModel('anthropic', 'claude-sonnet-5');
  const ttlMs = getPromptCacheTtlMs(claude, { cacheRetention });
  console.log(`promptCache=${JSON.stringify(claude.promptCache)}, ttl=${ttlMs ?? "(none)"} ms`);
  if (ttlMs !== undefined) {
    console.log(`Warm after ${getCacheWarmingDelayMs(ttlMs)} ms`);
  }
  const decision = evaluateCacheWarming(claude, 50_000, "idle");
  console.log(
    `evaluateCacheWarming: action=${decision.action}, warmCost=$${decision.warmCost.toFixed(4)}, ` +
      `missCost=$${decision.missCost.toFixed(4)}, expectedSavings=$${decision.expectedSavings.toFixed(4)}`,
  );
  const warmingInput: SimpleStreamOptions = { reasoning: "high" };
  const warmingOptions = getCacheWarmingRequestOptions(warmingInput, new AbortController().signal);
  console.log(`warm request options: maxTokens=${warmingOptions.maxTokens}, disableContinuation=${warmingOptions.disableContinuation}`);

  console.log("\n========== 会话清理 ==========");
  cleanupSessionResources(sessionId);
  console.log(`cleanupSessionResources("${sessionId}") done`);
}

// ===============================================================
async function main() {
  // -------- 不需要网络 / API Key 的示例 --------
  showModelsUsage();
  showModelsUtilFunctionUsage();
  showCreateProviderUsage();
  showContextSerializationUsage();
  await showCredentialStoreUsage();
  await showSystemMessageUsage();
  await showFauxProviderUsage();
  await showDeferredUsage();
  await showTelemetryUsage();
  await showIdentityUsage();
  await showSessionsAndCacheUsage();

  // -------- 需要真实模型连接的示例 --------
  await showModelUsage();
  await showToolCallingUsage();

  // -------- 需要额外条件，按需打开 --------
  // await showErrorHandlingUsage();          // 依赖本地 Ollama 或真实 Provider
  // await showThinkingUsage();               // 依赖本地 Ollama 的推理模型
  // await showCrossProviderHandoffUsage();   // 依赖 DEEPSEEK_API_KEY / OPENAI_API_KEY
  // await showImageGenerationUsage();        // 依赖 OPENROUTER_API_KEY
  // await showClassificationUsage();         // 依赖 TYPESAFE_API_KEY
}

await main()