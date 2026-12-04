package com.markagent.voice;

import com.markagent.auth.JwtTokenProvider;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.util.Map;

/**
 * 实时语音 WS 端点注册。
 * 浏览器 WebSocket API 无法设置自定义请求头（Authorization 放不进握手），
 * 鉴权改为 query 参数 token：握手拦截器校验 JWT，通过后把 userId 写入
 * session attributes（{@link VoiceRealtimeHandler#ATTR_USER_ID}）。
 * 对应路径已在 SecurityConfig permitAll（HTTP 层放行握手，认证由本拦截器承担）。
 */
@Configuration
@EnableWebSocket
public class VoiceWebSocketConfig implements WebSocketConfigurer {

    private final VoiceRealtimeHandler handler;
    private final JwtTokenProvider jwt;

    public VoiceWebSocketConfig(VoiceRealtimeHandler handler, JwtTokenProvider jwt) {
        this.handler = handler;
        this.jwt = jwt;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        registry.addHandler(handler, "/api/v1/voice/realtime")
                .setAllowedOriginPatterns("*")
                .addInterceptors(new HandshakeInterceptor() {
                    @Override
                    public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response,
                            WebSocketHandler wsHandler, Map<String, Object> attributes) {
                        String query = request.getURI().getQuery();
                        String token = null;
                        if (query != null) {
                            for (String pair : query.split("&")) {
                                if (pair.startsWith("token=")) {
                                    token = pair.substring("token=".length());
                                }
                            }
                        }
                        String userId = token == null || token.isBlank() ? null : jwt.verify(token);
                        if (userId == null) {
                            response.setStatusCode(HttpStatus.UNAUTHORIZED);
                            return false;
                        }
                        attributes.put(VoiceRealtimeHandler.ATTR_USER_ID, userId);
                        return true;
                    }

                    @Override
                    public void afterHandshake(ServerHttpRequest request, ServerHttpResponse response,
                            WebSocketHandler wsHandler, Exception exception) {
                        // 无后续动作
                    }
                });
    }
}
