package com.markagent.voice;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.markagent.agent.AgentChatService;
import com.markagent.common.dto.ChatAccepted;
import com.markagent.common.dto.ChatMessage;
import com.markagent.common.dto.ChatRequest;
import com.markagent.common.dto.DocSource;
import com.markagent.common.dto.SessionRecord;
import com.markagent.common.dto.TaskRecord;
import com.markagent.common.dto.TaskStatus;
import com.markagent.common.sse.SseEvent;
import com.markagent.config.MarkAgentProperties;
import com.markagent.events.SseEmitterRegistry;
import com.markagent.store.SessionStore;
import com.markagent.store.TaskStore;
import com.markagent.util.Ids;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 一次浏览器语音会话（一条浏览器 WS 连接 ⇄ 一条 qwen 实时会话）。
 *
 * <p>职责：</p>
 * <ul>
 *   <li>上行：浏览器发来的 qwen 客户端事件（input_audio_buffer.append 等）透传给 qwen；</li>
 *   <li>下行：qwen 服务端事件全部透传给浏览器（音频/字幕/ASR 增量由前端消费）；</li>
 *   <li>意图桥接：qwen 的 run_task 函数调用 → 复用 {@link AgentChatService#start} 启动现有智能体任务
 *       （fire-and-forget，不阻塞语音流）；任务终态经 polling 感知，结果回灌 qwen 会话播报摘要；</li>
 *   <li>持久化：语音会话落在 SessionRecord（会话历史面板可见），用户转写/助手回答逐条回填；</li>
 *   <li>文档绑定：浏览器 voice.configure 指定的库/文件来源透传为任务的 DocSource（会话级继承照旧）。</li>
 * </ul>
 */
public class VoiceSession {

    private static final Logger log = LoggerFactory.getLogger(VoiceSession.class);

    /** 默认会话标题：首次有效转写到达后替换为前 40 字 */
    private static final String DEFAULT_TITLE = "语音对话";

    /** 任务结果回灌文本上限（qwen 上下文保护，超长截断） */
    private static final int MAX_RESULT_CHARS = 4000;

    private final String userId;
    private final WebSocketSession browser;
    private final ObjectMapper mapper;
    private final MarkAgentProperties.Voice props;
    private final QwenRealtimeClient qwen;
    private final SessionStore sessionStore;
    private final TaskStore taskStore;
    private final AgentChatService chatService;
    private final SseEmitterRegistry registry;

    private final String sessionId = Ids.session();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final Object browserSendLock = new Object();
    private final Object storeLock = new Object();

    /** 语音会话内仍在执行（含 PAUSED）的任务：同一会话的 AgentScope 状态按 (userId,sessionId) 单实例，禁止并发任务 */
    private final Set<String> runningTaskIds = ConcurrentHashMap.newKeySet();
    /** 浏览器配置的检索来源（voice.configure），run_task 时透传为任务 DocSource */
    private volatile DocSource source;

    public VoiceSession(String userId, WebSocketSession browser, ObjectMapper mapper,
            MarkAgentProperties.Voice props, SessionStore sessionStore, TaskStore taskStore,
            AgentChatService chatService, SseEmitterRegistry registry) {
        this.userId = userId;
        this.browser = browser;
        this.mapper = mapper;
        this.props = props;
        this.sessionStore = sessionStore;
        this.taskStore = taskStore;
        this.chatService = chatService;
        this.registry = registry;
        this.qwen = new QwenRealtimeClient(buildWsUrl(props), props.apiKey(), new QwenRealtimeClient.Callbacks() {
            @Override
            public void onOpen() {
                onQwenOpen();
            }

            @Override
            public void onEvent(String json) {
                onQwenEvent(json);
            }

            @Override
            public void onClose(int statusCode, String reason) {
                log.info("qwen 连接关闭 userId={} code={} reason={}", userId, statusCode, reason);
                sendToBrowser(Map.of("type", "voice.closed", "code", statusCode, "reason", reason));
                close();
            }

            @Override
            public void onError(Throwable error) {
                log.error("qwen 连接错误 userId={}: {}", userId, error.getMessage());
                sendToBrowser(Map.of("type", "voice.error", "code", "QWEN_CONNECT_FAILED",
                        "message", error.getMessage() == null ? "qwen 连接失败" : error.getMessage()));
                close();
            }
        });
    }

    /** 语音会话对应的 SessionRecord id（run_task 任务同属该会话，历史/文档绑定照常） */
    public String sessionId() {
        return sessionId;
    }

    /** 建会话记录 + 异步连接 qwen；连接结果经回调回报浏览器 */
    public void start() {
        String now = Instant.now().toString();
        synchronized (storeLock) {
            sessionStore.save(new SessionRecord(sessionId, userId, DEFAULT_TITLE, List.of(), now, now, null));
        }
        if (!props.enabled()) {
            sendToBrowser(Map.of("type", "voice.error", "code", "VOICE_DISABLED",
                    "message", "实时语音功能未启用（markagent.voice.enabled=false）"));
            close();
            return;
        }
        if (props.apiKey().isBlank()) {
            sendToBrowser(Map.of("type", "voice.error", "code", "NO_API_KEY",
                    "message", "未配置 DASHSCOPE_API_KEY，实时语音不可用"));
            close();
            return;
        }
        qwen.connect();
    }

    // ==================== 浏览器侧 ====================

    /** 浏览器文本帧：voice.* 为控制消息，其余按 qwen 客户端事件透传 */
    public void onBrowserText(String json) {
        if (closed.get()) {
            return;
        }
        try {
            JsonNode node = mapper.readTree(json);
            String type = node.path("type").asText("");
            if ("voice.configure".equals(type)) {
                JsonNode sourceNode = node.path("source");
                if (sourceNode.isMissingNode() || sourceNode.isNull()) {
                    source = null;
                } else {
                    String libraryId = textOrNull(sourceNode.get("libraryId"));
                    String uploadId = textOrNull(sourceNode.get("uploadId"));
                    source = (libraryId == null && uploadId == null) ? null : new DocSource(libraryId, uploadId);
                }
                log.info("voice 检索来源更新 userId={} libraryId={} uploadId={}", userId,
                        source == null ? null : source.libraryId(),
                        source == null ? null : source.uploadId());
                return;
            }
            qwen.send(json);
        } catch (Exception e) {
            log.warn("浏览器消息处理失败 userId={}: {}", userId, e.getMessage());
        }
    }

    public void onBrowserClose() {
        close();
    }

    public void onBrowserError(Throwable error) {
        log.warn("浏览器连接异常 userId={}: {}", userId, error.getMessage());
        close();
    }

    // ==================== qwen 侧 ====================

    private void onQwenOpen() {
        // 首个 session.update：音色/轮次检测/系统指令/run_task 工具（意图理解 + 智能体桥接的协议通道）。
        // 注意 ObjectNode.set 返回 JsonNode（Jackson 2），不可与后续 set 链式混写
        com.fasterxml.jackson.databind.node.ObjectNode session = mapper.createObjectNode();
        session.putArray("modalities").add("text").add("audio");
        session.put("voice", props.voice());
        session.put("instructions", props.instructions());
        com.fasterxml.jackson.databind.node.ObjectNode turnDetection = mapper.createObjectNode();
        turnDetection.put("type", "smart_turn_v2");
        session.set("turn_detection", turnDetection);
        com.fasterxml.jackson.databind.node.ArrayNode tools = mapper.createArrayNode();
        tools.add(runTaskToolDef());
        session.set("tools", tools);
        com.fasterxml.jackson.databind.node.ObjectNode update = mapper.createObjectNode();
        update.put("type", "session.update");
        update.set("session", session);
        qwen.send(update.toString());
        sendToBrowser(Map.of("type", "voice.ready",
                "sessionId", sessionId,
                "model", props.model(),
                "voice", props.voice()));
    }

    private void onQwenEvent(String json) {
        // 全部透传浏览器（音频增量/字幕/ASR 增量由前端渲染与播放）
        sendToBrowserRaw(json);
        try {
            JsonNode node = mapper.readTree(json);
            String type = node.path("type").asText("");
            switch (type) {
                case "conversation.item.input_audio_transcription.completed" ->
                        persistUserUtterance(node);
                case "response.function_call_arguments.done" ->
                        maybeRunTask(node);
                case "response.done" -> persistAssistantUtterance(node);
                case "error" -> {
                    if ("server_error".equals(node.path("error").path("type").asText(""))) {
                        log.error("qwen server_error 终止连接 userId={}: {}", json);
                        sendToBrowser(Map.of("type", "voice.error", "code", "QWEN_SERVER_ERROR",
                                "message", node.path("error").path("message").asText("qwen 服务端错误")));
                        close();
                    }
                }
                default -> { /* 其余事件仅透传 */ }
            }
        } catch (Exception e) {
            log.warn("qwen 事件处理失败 userId={}: {} msg={}", userId, e.getMessage(),
                    json.length() > 200 ? json.substring(0, 200) : json);
        }
    }

    // ==================== run_task 智能体桥接 ====================

    private void maybeRunTask(JsonNode event) {
        if (!"run_task".equals(event.path("name").asText(""))) {
            return;
        }
        String callId = event.path("call_id").asText("");
        String arguments = event.path("arguments").asText("");
        String goal = "";
        try {
            goal = mapper.readTree(arguments).path("goal").asText("").trim();
        } catch (Exception e) {
            log.warn("run_task 参数解析失败 userId={}: {}", userId, arguments);
        }
        if (goal.isBlank()) {
            writeFunctionOutput(callId, Map.of("status", "error", "message", "任务目标为空，请追问用户要执行什么任务"));
            qwen.send("{\"type\":\"response.create\"}");
            return;
        }
        if (!runningTaskIds.isEmpty()) {
            writeFunctionOutput(callId, Map.of("status", "busy",
                    "message", "已有任务在执行中，告知用户当前任务完成后再说"));
            qwen.send("{\"type\":\"response.create\"}");
            return;
        }
        ChatRequest request = new ChatRequest(sessionId, goal, null, source);
        ChatAccepted accepted;
        try {
            accepted = chatService.start(request, userId);
        } catch (Exception e) {
            log.error("run_task 启动任务失败 userId={}: {}", userId, e.getMessage(), e);
            writeFunctionOutput(callId, Map.of("status", "error", "message",
                    "任务启动失败：" + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage())));
            qwen.send("{\"type\":\"response.create\"}");
            return;
        }
        runningTaskIds.add(accepted.taskId());
        log.info("语音启动任务 userId={} taskId={} goal={}", userId, accepted.taskId(), goal);
        sendToBrowser(Map.of("type", "voice.task_started",
                "taskId", accepted.taskId(), "sessionId", sessionId, "goal", goal));
        writeFunctionOutput(callId, Map.of("status", "started", "taskId", accepted.taskId()));
        qwen.send("{\"type\":\"response.create\"}");
        Thread.ofVirtual().name("voice-watch-" + accepted.taskId()).start(() -> watchTask(accepted.taskId()));
    }

    /** 轮询任务终态（agent 任务分钟级，fire-and-forget 语义；PAUSED 不算终态，等 resume 或 stop） */
    private void watchTask(String taskId) {
        String status = "FAILED";
        String message = "任务执行失败";
        try {
            while (!closed.get()) {
                var record = taskStore.get(taskId).orElse(null);
                if (record != null && isTerminal(record.status())) {
                    status = record.status().name();
                    if (record.status() == TaskStatus.FAILED) {
                        message = "任务执行失败：" + (record.errorMessage() == null ? "" : record.errorMessage());
                    }
                    break;
                }
                Thread.sleep(Duration.ofMillis(1000));
            }
            if (closed.get()) {
                return;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
        }
        runningTaskIds.remove(taskId);
        String text = taskFinalText(taskId);
        log.info("语音任务终态 taskId={} status={} textLen={}", taskId, status, text.length());
        sendToBrowser(Map.of("type", "voice.task_finished", "taskId", taskId,
                "status", status, "text", text));
        // 结果回灌：qwen 据此口头播报摘要（会话内注入 system 消息，避免伪造用户语音）。
        // 任务可能在结果里留了待用户确认的选项（如歌曲版本列表）：明确要求模型在用户确认后
        // 再次调用 run_task 继续执行，避免模型把整个对话滑入「只口头答应」的纯聊天模式。
        String notice = switch (status) {
            case "COMPLETED" -> "（系统通知）你刚才启动的任务 " + taskId + " 已完成，结果：\n" + text
                    + "\n\n请用一两句话向用户口头播报结果要点。如果结果中还有待用户确认/选择的事项"
                    + "（如歌曲版本选择），等用户确认后你必须立即再次调用 run_task 工具继续执行"
                    + "（goal 写明最终选择）；严禁口头答应而不调用工具。";
            case "CANCELLED" -> "（系统通知）任务 " + taskId + " 已被用户停止。请简短告知用户。";
            default -> "（系统通知）任务 " + taskId + " " + message + "。请简短告知用户。";
        };
        qwen.send(mapper.createObjectNode()
                .put("type", "conversation.item.create")
                .set("item", mapper.createObjectNode()
                        .put("type", "message")
                        .put("role", "system")
                        .set("content", mapper.createArrayNode().add(
                                mapper.createObjectNode().put("type", "input_text").put("text", notice))))
                .toString());
        qwen.send("{\"type\":\"response.create\"}");
    }

    /** 从任务事件日志重建最终正文（TEXT 增量拼接），比读会话回填更精确（不受语音会话消息交错影响） */
    private String taskFinalText(String taskId) {
        StringBuilder sb = new StringBuilder();
        for (SseEvent event : registry.readAll(taskId)) {
            if ("TEXT".equals(event.type().name())) {
                JsonNode data = event.data();
                if (data != null && data.has("delta")) {
                    sb.append(data.get("delta").asText());
                }
            }
        }
        String text = sb.toString();
        return text.length() > MAX_RESULT_CHARS ? text.substring(0, MAX_RESULT_CHARS) + "…" : text;
    }

    private void writeFunctionOutput(String callId, Map<String, Object> payload) {
        try {
            String output = mapper.writeValueAsString(payload);
            qwen.send(mapper.createObjectNode()
                    .put("type", "conversation.item.create")
                    .set("item", mapper.createObjectNode()
                            .put("type", "function_call_output")
                            .put("call_id", callId)
                            .put("output", output))
                    .toString());
        } catch (Exception e) {
            log.warn("function_call_output 序列化失败 userId={}: {}", userId, e.getMessage());
        }
    }

    // ==================== 会话持久化 ====================

    /** 用户有效转写 → user 消息回填；首次转写同步更新会话标题 */
    private void persistUserUtterance(JsonNode event) {
        String transcript = textOrNull(event.get("transcript"));
        if (transcript == null) {
            transcript = textOrNull(event.get("text"));
        }
        if (transcript == null || transcript.isBlank()) {
            return;
        }
        appendMessage(new ChatMessage(Ids.message(), "user", transcript, null, List.of(),
                Instant.now().toString()));
    }

    /** 助手完整回答（response.done completed）→ assistant 消息回填；被打断的部分输出不落库 */
    private void persistAssistantUtterance(JsonNode event) {
        String status = event.path("response").path("status").asText("");
        if (!"completed".equals(status)) {
            return;
        }
        StringBuilder sb = new StringBuilder();
        for (JsonNode item : event.path("response").path("output")) {
            if (!"message".equals(item.path("type").asText(""))) {
                continue; // function_call 输出项无口播文本
            }
            for (JsonNode content : item.path("content")) {
                String text = textOrNull(content.get("transcript"));
                if (text == null) {
                    text = textOrNull(content.get("text"));
                }
                if (text != null && !text.isBlank()) {
                    sb.append(text).append('\n');
                }
            }
        }
        String text = sb.toString().trim();
        if (text.isEmpty()) {
            return;
        }
        appendMessage(new ChatMessage(Ids.message(), "assistant", text, null, List.of(),
                Instant.now().toString()));
    }

    private void appendMessage(ChatMessage message) {
        synchronized (storeLock) {
            sessionStore.get(userId, sessionId).ifPresent(existing -> {
                List<ChatMessage> messages = existing.messages() == null
                        ? new ArrayList<>() : new ArrayList<>(existing.messages());
                messages.add(message);
                String title = existing.title();
                if (DEFAULT_TITLE.equals(title) && "user".equals(message.role())) {
                    title = message.content().length() > 40
                            ? message.content().substring(0, 40) + "…" : message.content();
                }
                sessionStore.save(new SessionRecord(existing.id(), existing.userId(), title,
                        messages, existing.createdAt(), Instant.now().toString(), existing.docLibraryId()));
            });
        }
    }

    // ==================== 收尾 ====================

    public void close() {
        if (closed.compareAndSet(false, true)) {
            qwen.close();
            try {
                synchronized (browserSendLock) {
                    if (browser.isOpen()) {
                        browser.close();
                    }
                }
            } catch (Exception e) {
                log.warn("关闭浏览器连接失败 userId={}: {}", userId, e.getMessage());
            }
            // 会话 updatedAt 收尾
            synchronized (storeLock) {
                sessionStore.get(userId, sessionId).ifPresent(existing ->
                        sessionStore.save(new SessionRecord(existing.id(), existing.userId(),
                                existing.title(), existing.messages(), existing.createdAt(),
                                Instant.now().toString(), existing.docLibraryId())));
            }
        }
    }

    // ==================== 工具方法 ====================

    private JsonNode runTaskToolDef() {
        com.fasterxml.jackson.databind.node.ObjectNode goalProp = mapper.createObjectNode();
        goalProp.put("type", "string");
        goalProp.put("description", "完整具体的任务目标，包含用户意图、范围与交付物要求");
        com.fasterxml.jackson.databind.node.ObjectNode properties = mapper.createObjectNode();
        properties.set("goal", goalProp);
        com.fasterxml.jackson.databind.node.ArrayNode required = mapper.createArrayNode();
        required.add("goal");
        com.fasterxml.jackson.databind.node.ObjectNode parameters = mapper.createObjectNode();
        parameters.put("type", "object");
        parameters.set("properties", properties);
        parameters.set("required", required);
        com.fasterxml.jackson.databind.node.ObjectNode function = mapper.createObjectNode();
        function.put("name", "run_task");
        function.put("description", "启动 MarkAgent 智能体执行任务。智能体可以查询数据库、检索文档库、"
                + "调用各种工具并多步骤自主完成，执行进度会显示在用户的对话界面上。"
                + "用户要求「看实物/认东西」（如看看我手里有什么，会打开摄像头拍摄识别）也属于任务。"
                + "当用户要求执行具体任务时调用；纯闲聊直接回答，不要调用。");
        function.set("parameters", parameters);
        com.fasterxml.jackson.databind.node.ObjectNode tool = mapper.createObjectNode();
        tool.put("type", "function");
        tool.set("function", function);
        return tool;
    }

    private void sendToBrowser(Map<String, Object> payload) {
        try {
            sendToBrowserRaw(mapper.writeValueAsString(payload));
        } catch (Exception e) {
            log.warn("浏览器消息序列化失败 userId={}: {}", userId, e.getMessage());
        }
    }

    /** 浏览器下行统一出口：单锁串行 + isOpen 检查（qwen 回调线程与 watcher 线程并发投递） */
    private void sendToBrowserRaw(String json) {
        if (closed.get()) {
            return;
        }
        try {
            synchronized (browserSendLock) {
                if (browser.isOpen()) {
                    browser.sendMessage(new TextMessage(json));
                }
            }
        } catch (Exception e) {
            log.warn("浏览器消息发送失败 userId={}: {}", userId, e.getMessage());
            close();
        }
    }

    private static boolean isTerminal(TaskStatus status) {
        return status == TaskStatus.COMPLETED || status == TaskStatus.FAILED || status == TaskStatus.CANCELLED;
    }

    private static String textOrNull(JsonNode node) {
        return node == null || node.isNull() ? null : node.asText();
    }

    private static String buildWsUrl(MarkAgentProperties.Voice props) {
        return props.wsUrl().replace("{model}", props.model());
    }
}
