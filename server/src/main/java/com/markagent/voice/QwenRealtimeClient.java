package com.markagent.voice;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.time.Duration;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 服务端 → 百炼 Qwen-Audio-Realtime 的 WebSocket 客户端。
 * <ul>
 *   <li>握手带 Authorization: Bearer（长期 API Key 不落浏览器，浏览器经本服务代理接入）；</li>
 *   <li>出站消息经队列 + 独立虚拟线程泵串行发送：sendText 的 CF 只在该线程 join，
 *       不会阻塞 HttpClient 的 listener 回调线程（避免同线程 join 死锁）；</li>
 *   <li>onText 回调在 HttpClient 线程池上执行，直接转发给 {@link VoiceSession}。</li>
 * </ul>
 */
public class QwenRealtimeClient {

    private static final Logger log = LoggerFactory.getLogger(QwenRealtimeClient.class);

    /** 下行事件回调（qwen → markagent）：文本 JSON 一行一个事件 */
    public interface Callbacks {
        void onOpen();

        void onEvent(String json);

        void onClose(int statusCode, String reason);

        void onError(Throwable error);
    }

    private final URI uri;
    private final String apiKey;
    private final Callbacks callbacks;
    private final BlockingQueue<String> outbound = new LinkedBlockingQueue<>();
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean open = new AtomicBoolean(false);
    private volatile WebSocket socket;
    /** 未收完的分片累积（onText last=false 时追加） */
    private final StringBuilder fragmentBuffer = new StringBuilder();

    public QwenRealtimeClient(String wsUrl, String apiKey, Callbacks callbacks) {
        this.uri = URI.create(wsUrl);
        this.apiKey = apiKey;
        this.callbacks = callbacks;
    }

    /** 异步建连（不阻塞调用线程）；连接结果经 callbacks.onOpen/onError 回报 */
    public void connect() {
        WebSocket.Listener listener = new WebSocket.Listener() {
            @Override
            public void onOpen(WebSocket ws) {
                socket = ws;
                open.set(true);
                ws.request(1);
                // 出站泵：独立虚拟线程串行发送，join 只发生在这里
                Thread.ofVirtual().name("qwen-voice-send").start(QwenRealtimeClient.this::pump);
                callbacks.onOpen();
            }

            @Override
            public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
                // 千问会把大消息（如 response.audio.delta 的 10~30KB base64）拆成多个文本分片帧，
                // onText 会分多次回调（last=false 表示后续还有）。必须按 last 累积拼完整再分发，
                // 否则半个 JSON 被当完整事件解析失败，音频事件整条丢失（表现为"只出文本没声音"）。
                if (!last) {
                    fragmentBuffer.append(data);
                } else if (fragmentBuffer.length() > 0) {
                    fragmentBuffer.append(data);
                    callbacks.onEvent(fragmentBuffer.toString());
                    fragmentBuffer.setLength(0);
                } else {
                    callbacks.onEvent(data.toString());
                }
                ws.request(1);
                return null;
            }

            @Override
            public CompletionStage<?> onClose(WebSocket ws, int statusCode, String reason) {
                open.set(false);
                if (closed.compareAndSet(false, true)) {
                    callbacks.onClose(statusCode, reason);
                }
                return null;
            }

            @Override
            public void onError(WebSocket ws, Throwable error) {
                open.set(false);
                if (closed.compareAndSet(false, true)) {
                    callbacks.onError(error);
                }
            }
        };
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(20))
                .build();
        client.newWebSocketBuilder()
                .header("Authorization", "Bearer " + apiKey)
                .header("user-agent", "markagent-voice/0.1")
                // 数据合规检查：文档示例同款（音频内容不送合规扫描，避免握手/流被拦截）
                .header("X-DashScope-DataInspection", "disable")
                .buildAsync(uri, listener)
                .exceptionally(error -> {
                    if (closed.compareAndSet(false, true)) {
                        callbacks.onError(error);
                    }
                    return null;
                });
    }

    /** 入队一条 JSON 事件（qwen 客户端协议），非阻塞 */
    public void send(String json) {
        if (closed.get()) {
            log.warn("qwen 连接已关闭，丢弃出站事件: {}", json.length() > 120 ? json.substring(0, 120) : json);
            return;
        }
        outbound.offer(json);
    }

    public boolean isOpen() {
        return open.get() && !closed.get();
    }

    public void close() {
        if (closed.compareAndSet(false, true)) {
            outbound.offer("\u0000"); // 泵终止哨兵（不真正发出）
            WebSocket ws = socket;
            if (ws != null && open.get()) {
                try {
                    ws.sendClose(WebSocket.NORMAL_CLOSURE, "voice session end").join();
                } catch (Exception e) {
                    ws.abort();
                }
            }
        }
    }

    /** 出站泵：串行发送；哨兵或关闭时退出 */
    private void pump() {
        try {
            while (!closed.get()) {
                String msg = outbound.take();
                if ("\u0000".equals(msg)) {
                    return;
                }
                WebSocket ws = socket;
                if (ws == null) {
                    continue;
                }
                try {
                    ws.sendText(msg, true).join();
                } catch (Exception e) {
                    if (!closed.get()) {
                        log.error("qwen 发送失败: {}", e.getMessage());
                        callbacks.onError(e);
                    }
                    return;
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
