package com.markagent.voice;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.markagent.agent.AgentChatService;
import com.markagent.config.MarkAgentProperties;
import com.markagent.events.SseEmitterRegistry;
import com.markagent.store.SessionStore;
import com.markagent.store.TaskStore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 浏览器实时语音端点：/api/v1/voice/realtime（鉴权在握手拦截器，见 {@link VoiceWebSocketConfig}）。
 * 每条浏览器连接对应一个 {@link VoiceSession}（一条 qwen 实时会话 + 会话记录 + 任务桥接）。
 */
@Component
public class VoiceRealtimeHandler extends TextWebSocketHandler {

    private static final Logger log = LoggerFactory.getLogger(VoiceRealtimeHandler.class);

    /** 握手拦截器写入的用户标识 attribute */
    public static final String ATTR_USER_ID = "voiceUserId";

    private final ObjectMapper mapper;
    private final MarkAgentProperties props;
    private final SessionStore sessionStore;
    private final TaskStore taskStore;
    private final AgentChatService chatService;
    private final SseEmitterRegistry registry;
    private final Map<String, VoiceSession> sessions = new ConcurrentHashMap<>();

    public VoiceRealtimeHandler(ObjectMapper mapper, MarkAgentProperties props,
            SessionStore sessionStore, TaskStore taskStore,
            AgentChatService chatService, SseEmitterRegistry registry) {
        this.mapper = mapper;
        this.props = props;
        this.sessionStore = sessionStore;
        this.taskStore = taskStore;
        this.chatService = chatService;
        this.registry = registry;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        Object userIdObj = session.getAttributes().get(ATTR_USER_ID);
        if (userIdObj == null) {
            reject(session, "voice.user-not-authenticated");
            return;
        }
        String userId = userIdObj.toString();
        VoiceSession voice = new VoiceSession(userId, session, mapper, props.voice(),
                sessionStore, taskStore, chatService, registry);
        sessions.put(session.getId(), voice);
        log.info("语音会话建立 userId={} sessionId={}", userId, voice.sessionId());
        voice.start();
    }

    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        VoiceSession voice = sessions.get(session.getId());
        if (voice != null) {
            voice.onBrowserText(message.getPayload());
        }
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        VoiceSession voice = sessions.remove(session.getId());
        if (voice != null) {
            voice.onBrowserClose();
        }
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) {
        VoiceSession voice = sessions.get(session.getId());
        if (voice != null) {
            voice.onBrowserError(exception);
        }
    }

    private void reject(WebSocketSession session, String code) {
        try {
            session.sendMessage(new TextMessage("{\"type\":\"voice.error\",\"code\":\"" + code
                    + "\",\"message\":\"未认证或 token 无效\"}"));
            session.close(CloseStatus.NOT_ACCEPTABLE);
        } catch (Exception e) {
            log.warn("拒绝未认证语音连接失败: {}", e.getMessage());
        }
    }
}
