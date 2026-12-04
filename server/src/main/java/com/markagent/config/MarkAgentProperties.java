package com.markagent.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.ConstructorBinding;

/**
 * markagent.* 自定义配置。
 * 所有密钥一律环境变量注入，不落配置文件。
 */
@ConfigurationProperties(prefix = "markagent")
public record MarkAgentProperties(
        Storage storage,
        Llm llm,
        Embedding embedding,
        Context context,
        Security security,
        Web web,
        Mcp mcp,
        Agent agent,
        Memory memory,
        Compact compact,
        SessionMemory sessionMemory,
        Audit audit,
        AskUser askUser,
        Inbox inbox,
        Docs docs,
        Voice voice,
        Wake wake
) {

    /** 显式声明绑定构造器：类上有旧签名兼容构造时，引导 Boot 固定走 canonical 构造绑定 */
    @ConstructorBinding
    public MarkAgentProperties {
    }

    /** 旧签名兼容构造（audit/ask-user/inbox/docs/voice/wake 置 null 走各自缺省归一），存量测试夹具无需改动 */
    public MarkAgentProperties(Storage storage, Llm llm, Embedding embedding, Context context,
            Security security, Web web, Mcp mcp, Agent agent, Memory memory, Compact compact,
            SessionMemory sessionMemory) {
        this(storage, llm, embedding, context, security, web, mcp, agent, memory, compact,
                sessionMemory, null, null, null, null, null, null);
    }

    public record Storage(String root) {
        public Storage {
            root = root == null ? "./data" : root;
        }
    }

    /** 自装配 ReActAgent 的构建参数（不依赖 agentscope starter 的 agent.* 配置） */
    public record Agent(String name, String sysPrompt, int maxIters, long streamTimeoutMinutes) {
        public Agent {
            name = name == null ? "MarkAgent" : name;
            sysPrompt = sysPrompt == null ? "你是一名专业的企业级 AI 助手。" : sysPrompt;
            maxIters = maxIters <= 0 ? 30 : maxIters;
            streamTimeoutMinutes = streamTimeoutMinutes <= 0 ? 10 : streamTimeoutMinutes;
        }
    }

    /** 长期记忆索引：注入 prompt 的行数/字节硬截断保护与注入开关（非法值回退默认） */
    public record Memory(int indexMaxLines, int indexMaxBytes, Boolean injectIndex) {
        public Memory {
            indexMaxLines = indexMaxLines <= 0 ? 200 : indexMaxLines;
            indexMaxBytes = indexMaxBytes <= 0 ? 25000 : indexMaxBytes;
            injectIndex = injectIndex == null ? Boolean.TRUE : injectIndex;
        }
    }

    /** 自动上下文压缩：有效窗口 = maxTokens − reserveTokens；再留 bufferTokens 提前触发；连续失败熔断（非法值回退默认） */
    public record Compact(Boolean enabled, int reserveTokens, int bufferTokens, int maxConsecutiveFailures, int tailTokens) {
        public Compact {
            enabled = enabled == null ? Boolean.TRUE : enabled;
            reserveTokens = reserveTokens <= 0 ? 20000 : reserveTokens;
            bufferTokens = bufferTokens <= 0 ? 13000 : bufferTokens;
            maxConsecutiveFailures = maxConsecutiveFailures <= 0 ? 3 : maxConsecutiveFailures;
            tailTokens = tailTokens <= 0 ? 8000 : tailTokens;
        }
    }

    /** 会话滚动记忆：起始阈值 initTokens / 增量阈值 deltaTokens / 工具调用间隔 toolCallInterval（非法值回退默认） */
    public record SessionMemory(Boolean enabled, long initTokens, long deltaTokens, int toolCallInterval) {
        public SessionMemory {
            enabled = enabled == null ? Boolean.TRUE : enabled;
            initTokens = initTokens <= 0 ? 10000 : initTokens;
            deltaTokens = deltaTokens <= 0 ? 5000 : deltaTokens;
            toolCallInterval = toolCallInterval <= 0 ? 3 : toolCallInterval;
        }
    }

    /** 工具调用审计：data/audit/{yyyy-MM-dd}.jsonl 按日落盘，enabled=false 完全关闭 */
    public record Audit(Boolean enabled) {
        public Audit {
            enabled = enabled == null ? Boolean.TRUE : enabled;
        }
    }

    /** 人工审批（ask_user 工具）：超时秒数与超时自动批准开关 */
    public record AskUser(int defaultTimeoutSeconds, Boolean autoApprove) {
        public AskUser {
            defaultTimeoutSeconds = defaultTimeoutSeconds <= 0 ? 120 : defaultTimeoutSeconds;
            autoApprove = autoApprove == null ? Boolean.FALSE : autoApprove;
        }
    }

    /** 跨会话信箱（send_message 工具）：cross-user=false 时仅允许发往当前用户自己的会话 */
    public record Inbox(Boolean crossUser) {
        public Inbox {
            crossUser = crossUser == null ? Boolean.TRUE : crossUser;
        }
    }

    /** 文档库：MinerU 解析服务（WSL 容器 file-parse-server）接入参数与解析并发（非法值回退默认）。
     *  overall-timeout-minutes 兜底大文件：CPU 小模型解析数百页财报可耗时数十分钟 */
    public record Docs(String mineruUrl, int waitTimeoutSeconds, int overallTimeoutMinutes, int parseConcurrency) {
        public Docs {
            mineruUrl = mineruUrl == null || mineruUrl.isBlank() ? "http://127.0.0.1:8003" : mineruUrl;
            waitTimeoutSeconds = waitTimeoutSeconds <= 0 ? 180 : waitTimeoutSeconds;
            overallTimeoutMinutes = overallTimeoutMinutes <= 0 ? 60 : overallTimeoutMinutes;
            parseConcurrency = parseConcurrency <= 0 ? 2 : Math.min(parseConcurrency, 8);
        }
    }

    /** 本地唤醒词检测（浏览器 sherpa-onnx WASM）：资源目录磁盘托管，经 /wake/** 静态映射（不进 jar）。
     *  assets-dir 相对路径按启动工作目录解析为绝对路径。 */
    public record Wake(String assetsDir) {
        public Wake {
            assetsDir = assetsDir == null || assetsDir.isBlank() ? "./wake-assets" : assetsDir;
        }
    }

    /** 实时语音对话（Qwen-Audio-Realtime）：浏览器 WS 代理端点 + 服务端 ws 客户端参数。
     *  ws-url 模板中 {model} 占位替换为实际模型名；workspace 专属域名可用
     *  {WorkspaceId}.cn-beijing.maas.aliyuncs.com（百炼建议迁移目标）。 */
    public record Voice(Boolean enabled, String apiKey, String wsUrl, String model, String voice,
            String instructions) {
        public static final String DEFAULT_WS_URL = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model={model}";
        public static final String DEFAULT_MODEL = "qwen-audio-3.1-realtime-plus";
        public static final String DEFAULT_VOICE = "longanqian_v3.1";
        public static final String DEFAULT_INSTRUCTIONS = """
                你是 MarkAgent 的实时语音助手。用与用户相同的语言（默认中文）回答，保持口语化、简短。
                - 用户闲聊、问常识、要建议时直接口头回答，不要调用工具。
                - 用户要求执行具体任务（查询数据、检索文档、写报告、多步骤操作等）时，调用 run_task 工具，把任务目标整理成完整具体的 goal 传入；工具返回后告知用户任务已开始、执行进度会显示在对话界面上。
                - 用户让你「看实物/认东西」（如「看看我手里有什么」）时，调用 run_task，goal 写明用 camera_see 打开摄像头拍摄并识别；拍摄窗口弹出后简短提醒用户把东西对准摄像头即可。
                - 任务结束后你会收到一条任务结果通知，请用一两句话向用户口头播报结果要点。
                """;

        public Voice {
            enabled = enabled == null ? Boolean.TRUE : enabled;
            apiKey = apiKey == null ? "" : apiKey;
            wsUrl = wsUrl == null || wsUrl.isBlank() ? DEFAULT_WS_URL : wsUrl;
            model = model == null || model.isBlank() ? DEFAULT_MODEL : model;
            voice = voice == null || voice.isBlank() ? DEFAULT_VOICE : voice;
            instructions = instructions == null || instructions.isBlank() ? DEFAULT_INSTRUCTIONS : instructions;
        }
    }

    /** 双通道：deepseek-direct（Spring AI 直连）| bailian（百炼，AgentScope dashscope starter） */
    public record Llm(String provider, String defaultModel) {
        public Llm {
            provider = provider == null ? "deepseek-direct" : provider;
            defaultModel = defaultModel == null ? "deepseek-flash" : defaultModel;
        }
    }

    public record Embedding(boolean enabled, String provider, String baseUrl, String model) {
        public Embedding {
            provider = provider == null ? "bailian-compatible" : provider;
            baseUrl = baseUrl == null ? "https://dashscope.aliyuncs.com/compatible-mode/v1" : baseUrl;
            model = model == null ? "text-embedding-v3" : model;
        }
    }

    public record Context(long maxTokens, double compactThreshold) {
        public Context {
            maxTokens = maxTokens <= 0 ? 16000 : maxTokens;
            compactThreshold = compactThreshold <= 0 ? 0.75 : compactThreshold;
        }
    }

    public record Security(Jwt jwt, BootstrapAdmin bootstrapAdmin) {
        public record Jwt(String secret, long ttlHours) {
            public Jwt {
                secret = secret == null ? "" : secret;
                ttlHours = ttlHours <= 0 ? 72 : ttlHours;
            }
        }

        public record BootstrapAdmin(String username, String password) {
            public BootstrapAdmin {
                username = username == null ? "admin" : username;
                password = password == null ? "admin123" : password;
            }
        }
    }

    public record Web(String staticLocations) {
        public Web {
            staticLocations = staticLocations == null ? "classpath:/static/" : staticLocations;
        }
    }

    public record Mcp(long stdioTimeoutMs) {
        public Mcp {
            stdioTimeoutMs = stdioTimeoutMs <= 0 ? 10000 : stdioTimeoutMs;
        }
    }
}
