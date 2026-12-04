package com.markagent.camera;

import com.markagent.agent.model.TaskIdContext;
import com.markagent.common.sse.SseEventType;
import com.markagent.events.SseEmitterRegistry;
import com.markagent.tools.VisionTool;
import com.markagent.util.Ids;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.ToolParam;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * 摄像头视觉采集工具：用户要求「看实物」（如「看看我手里有什么」）时由模型调用。
 * <ul>
 *   <li>工具线程登记 {@link PendingCapture} 并广播 CAMERA_CAPTURE 事件后阻塞在完成闩上；
 *       Web 前端弹框打开摄像头（getUserMedia），连拍 frameCount 张 JPEG 逐帧 POST
 *       到 REST 端点，收齐后完成闩释放。</li>
 *   <li>随后把画面帧交给 {@link VisionTool} 的视觉模型一次分析（多图不支持时逐帧降级），
 *       分析文本作为工具结果返回给模型，由模型用自然语言回答用户。</li>
 *   <li>用户关闭弹框/未授权摄像头走 decline 端点：工具返回「未获得画面」，不悬挂到超时。</li>
 *   <li>无 Web 界面在线（如 CLI 发起）时广播无人接 → 超时按配置收尾并如实说明。</li>
 *   <li>任务 pause/stop 时集成方调 {@link CameraRegistry#cancelPending} 释放完成闩。</li>
 * </ul>
 */
@Component
public class CameraTool {

    private static final Logger log = LoggerFactory.getLogger(CameraTool.class);

    /** 帧数上下限：过少信息不足，过多拖慢采集与视觉分析 */
    static final int MIN_FRAME_COUNT = 1;
    static final int MAX_FRAME_COUNT = 5;
    /** 超时上下限（秒）：用户需要时间授权摄像头并摆放物品，也不能让任务卡死过久 */
    static final int MIN_TIMEOUT_SECONDS = 10;
    static final int MAX_TIMEOUT_SECONDS = 300;

    /** CAMERA_CAPTURE/CAMERA_CAPTURE_END 事件广播动作：默认走 {@link SseEmitterRegistry}，单测注入捕获替身 */
    @FunctionalInterface
    interface Broadcaster {
        void broadcast(String taskId, SseEventType type, Map<String, Object> event);
    }

    private final CameraRegistry captures;
    private final VisionTool vision;
    private final Broadcaster broadcaster;
    private final boolean enabled;
    private final int defaultFrames;
    private final int intervalMs;
    private final int defaultTimeoutSeconds;

    /** 多构造器（另有测试入口）时必须显式标注装配构造器，否则 Spring 7 报「无默认构造器」 */
    @Autowired
    public CameraTool(CameraRegistry captures, SseEmitterRegistry registry, VisionTool vision,
            @Value("${markagent.camera.enabled:true}") boolean enabled,
            @Value("${markagent.camera.frames:3}") int defaultFrames,
            @Value("${markagent.camera.interval-ms:800}") int intervalMs,
            @Value("${markagent.camera.timeout-seconds:60}") int defaultTimeoutSeconds) {
        this(captures, vision, enabled, defaultFrames, intervalMs, defaultTimeoutSeconds,
                (taskId, type, event) -> registry.broadcast(taskId, type, event));
    }

    /** 测试/定制入口：显式传入广播动作（单测注入捕获替身，绕开 SseEmitterRegistry 重依赖） */
    CameraTool(CameraRegistry captures, VisionTool vision, boolean enabled, int defaultFrames,
            int intervalMs, int defaultTimeoutSeconds, Broadcaster broadcaster) {
        this.captures = captures;
        this.vision = vision;
        this.enabled = enabled;
        this.defaultFrames = defaultFrames;
        this.intervalMs = intervalMs;
        this.defaultTimeoutSeconds = defaultTimeoutSeconds;
        this.broadcaster = broadcaster;
    }

    /**
     * 打开用户设备摄像头连拍若干张照片并交给视觉模型分析，返回分析结果文本。
     * 用户浏览器会弹出摄像头授权与预览窗口（约 5 秒倒计时后自动连拍，可手动提前），
     * 画面帧连同 question 一并交给视觉模型；用户未授权、关闭窗口或超时未拍到画面时
     * 返回失败原因文案，模型应如实告知用户并建议改用上传图片 + vision_analyze。
     */
    @Tool(name = "camera_see",
            description = "打开用户设备的摄像头拍摄若干张照片并交给视觉模型分析，用于「看实物」类需求："
                    + "用户说「看看我手里有什么」「看看我拿的是什么」「看看这个东西/这个人」等时调用。"
                    + "用户浏览器会弹出摄像头授权与预览窗口，自动连拍 frame_count 张（默认 3，间隔约 0.8 秒，"
                    + "拍摄期间用户可转动/翻转物品多角度展示），随后把照片连同 question 交给视觉模型，返回分析结果文本。"
                    + "question 必须写明需要识别/回答的具体问题（如「用户手里拿的是什么物品，什么颜色，什么品牌」）。"
                    + "用户未授权摄像头、关闭拍摄窗口或超时未拍到画面时工具会返回失败原因，请如实告知用户，"
                    + "并建议改用上传图片 + vision_analyze，或请用户重试并允许浏览器摄像头权限。",
            strict = true, readOnly = false)
    public String see(@ToolParam(name = "question", required = true,
            description = "要让视觉模型对拍摄画面回答的具体问题，如「用户手里拿的是什么物品，什么颜色，什么品牌」") String question,
            @ToolParam(name = "frame_count", required = false,
                    description = "连拍张数（1-5，默认 3）；物品多面/细节多时可适当增加") Integer frameCount,
            @ToolParam(name = "timeout_seconds", required = false,
                    description = "最多等待摄像头画面的秒数（默认 60，上限 300，下限 10）；用户需要时间授权摄像头并摆放物品，不宜设过短") Integer timeoutSeconds) {
        if (!enabled) {
            return "摄像头视觉采集未启用（markagent.camera.enabled=false）。"
                    + "请如实告知用户，并建议改用上传图片 + vision_analyze。";
        }
        if (question == null || question.isBlank()) {
            return "错误：question 参数为空，请写明要让视觉模型回答的问题";
        }
        String taskId = TaskIdContext.get();
        if (taskId == null) {
            return "错误：无任务上下文（camera_see 只能在任务内调用）";
        }

        int frames = clampFrames(frameCount);
        int timeout = clampTimeout(timeoutSeconds);
        String callId = Ids.next("cam_");
        PendingCapture capture = new PendingCapture(callId, taskId, question.trim(), frames);
        captures.register(capture);
        try {
            // 广播 CAMERA_CAPTURE 事件（callId 为前端投帧/关闭的凭据）
            try {
                broadcaster.broadcast(taskId, SseEventType.CAMERA_CAPTURE, Map.of(
                        "callId", callId,
                        "question", question.trim(),
                        "frameCount", frames,
                        "intervalMs", intervalMs,
                        "timeoutSeconds", timeout));
            } catch (Exception e) {
                log.warn("CAMERA_CAPTURE 广播失败 task={} callId={}: {}", taskId, callId, e.getMessage());
            }

            boolean released;
            try {
                released = capture.latch().await(timeout, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                // 等待被中断：已被 cancelPending 取消（任务暂停/停止）按取消返回，否则按中断处理
                if (capture.isCancelled()) {
                    return "摄像头采集已取消（任务暂停或停止）";
                }
                return "摄像头采集等待被中断";
            }
            if (!released) {
                capture.timeout();
                return "等待摄像头画面超时（" + timeout + " 秒）。可能原因：当前没有打开的 Web 界面、"
                        + "用户未授权摄像头或摄像头不可用。请如实告知用户，并建议改用上传图片 + vision_analyze。";
            }
            if (capture.isCancelled()) {
                return "摄像头采集已取消（任务暂停或停止）";
            }
            if (capture.isDeclined()) {
                return "用户关闭了摄像头拍摄窗口或未授权摄像头，未获得画面。请如实告知用户，"
                        + "并建议改用上传图片 + vision_analyze，或请用户重试并允许浏览器摄像头权限。";
            }
            List<String> framesData = capture.framesSnapshot();
            if (framesData.isEmpty()) {
                return "未收到摄像头画面，无法分析；可建议用户改用上传图片 + vision_analyze";
            }
            // 交给视觉模型分析（多帧一次请求，多图不支持时 VisionTool 内部逐帧降级）
            return vision.analyzeImages(framesData, question.trim(), null);
        } finally {
            captures.remove(callId);
            // 通知前端关窗（正常采集完成/超时/取消都会走到这里；前端按 callId 出列）
            try {
                broadcaster.broadcast(taskId, SseEventType.CAMERA_CAPTURE_END, Map.of("callId", callId));
            } catch (Exception e) {
                log.warn("CAMERA_CAPTURE_END 广播失败 task={} callId={}: {}", taskId, callId, e.getMessage());
            }
        }
    }

    /** 帧数：缺省用配置 default-frames；超限按上下限（1-5）处理 */
    private int clampFrames(Integer frameCount) {
        int f = frameCount == null ? defaultFrames : frameCount;
        return Math.max(MIN_FRAME_COUNT, Math.min(f, MAX_FRAME_COUNT));
    }

    /** 超时秒数：缺省用配置 default-timeout-seconds；超限按上下限（10-300）处理 */
    private int clampTimeout(Integer timeoutSeconds) {
        int t = timeoutSeconds == null ? defaultTimeoutSeconds : timeoutSeconds;
        return Math.max(MIN_TIMEOUT_SECONDS, Math.min(t, MAX_TIMEOUT_SECONDS));
    }
}
