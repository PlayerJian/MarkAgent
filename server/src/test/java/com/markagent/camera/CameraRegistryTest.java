package com.markagent.camera;

import com.markagent.agent.model.TaskIdContext;
import com.markagent.common.sse.SseEventType;
import com.markagent.tools.VisionTool;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * CameraRegistry / PendingCapture / CameraTool 单测：
 * 登记表与收帧幂等、收齐完成、取消只影响指定任务、removeByTask 清理，
 * 以及工具的无任务上下文报错、未启用、参数钳制、正常采集（帧 → 视觉链路）、
 * 取消唤醒、关闭唤醒路径。
 * （CameraTool 用包级构造器注入捕获 Broadcaster 与无 Key 的 VisionTool stub，
 * 绕开 SseEmitterRegistry 重依赖且不发任何网络请求。）
 */
class CameraRegistryTest {

    private static final String TASK = "t_test";

    private CameraRegistry captures;

    @BeforeEach
    void setUp() {
        captures = new CameraRegistry();
    }

    @AfterEach
    void tearDown() {
        TaskIdContext.clear();
    }

    private static PendingCapture pending(String callId, String taskId) {
        return new PendingCapture(callId, taskId, "用户手里拿的是什么？", 3);
    }

    private static CameraTool tool(CameraRegistry registry, VisionTool vision,
            boolean enabled, int frames, int intervalMs, int timeout,
            CameraTool.Broadcaster broadcaster) {
        return new CameraTool(registry, vision, enabled, frames, intervalMs, timeout, broadcaster);
    }

    /** 无 Key 的 VisionTool：analyzeImages 在解码前即返回确定性错误文案，不发网络请求 */
    private static VisionTool visionStub() {
        return new VisionTool("https://api.deepseek.com", "", "deepseek-flash", 4096, "./data");
    }

    /** 等待 CAMERA_CAPTURE 广播事件出现并返回事件载荷 */
    private static Map<String, Object> awaitBroadcast(AtomicReference<Map<String, Object>> ref)
            throws InterruptedException {
        long deadline = System.currentTimeMillis() + 3000;
        while (System.currentTimeMillis() < deadline) {
            Map<String, Object> event = ref.get();
            if (event != null) {
                return event;
            }
            Thread.sleep(10);
        }
        throw new IllegalStateException("等待 CAMERA_CAPTURE 广播超时");
    }

    // ==================== CameraRegistry / PendingCapture ====================

    @Test
    void registerGetRemove() {
        PendingCapture p = pending("cam_1", TASK);
        captures.register(p);
        assertEquals(1, captures.size());
        assertEquals(p, captures.get("cam_1"));
        assertNull(captures.get("cam_2"));
        assertTrue(captures.remove("cam_1"));
        assertEquals(0, captures.size());
        assertFalse(captures.remove("cam_1")); // 重复移除幂等
    }

    @Test
    void registerDuplicateThrows() {
        captures.register(pending("cam_1", TASK));
        assertThrows(IllegalStateException.class, () -> captures.register(pending("cam_1", TASK)));
    }

    @Test
    void addFrameCompletesWhenFrameCountReached() throws Exception {
        PendingCapture p = pending("cam_1", TASK);
        captures.register(p);
        assertTrue(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertFalse(p.isComplete());
        assertTrue(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertFalse(p.isComplete());
        assertTrue(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertTrue(p.isComplete());
        assertTrue(p.latch().await(1, TimeUnit.SECONDS));
        assertEquals(3, p.received());
        assertEquals(3, p.framesSnapshot().size());
        // 已完成再收帧（迟到帧/重复投递）：拒绝
        assertFalse(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertEquals(3, p.received());
    }

    @Test
    void addFrameUnknownCallIdReturnsFalse() {
        assertFalse(captures.addFrame("cam_missing", "data:image/jpeg;base64,AAAA"));
    }

    @Test
    void declineReleasesLatchAndMarksDeclined() throws Exception {
        PendingCapture p = pending("cam_1", TASK);
        captures.register(p);
        assertTrue(captures.decline("cam_1"));
        assertTrue(p.isDeclined());
        assertFalse(p.isCancelled());
        assertTrue(p.latch().await(1, TimeUnit.SECONDS));
        // 已关闭再收帧/再关闭/取消：均幂等返回 false，终态不被覆盖
        assertFalse(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertFalse(captures.decline("cam_1"));
        assertFalse(p.cancel());
        assertEquals(0, p.received());
    }

    @Test
    void declineUnknownCallIdReturnsFalse() {
        assertFalse(captures.decline("cam_missing"));
    }

    @Test
    void cancelPendingOnlyCancelsPendingOfTask() throws Exception {
        PendingCapture complete = pending("cam_1", TASK);
        PendingCapture pending1 = pending("cam_2", TASK);
        PendingCapture otherTask = pending("cam_3", "t_other");
        captures.register(complete);
        captures.register(pending1);
        captures.register(otherTask);
        complete.addFrame("f1");
        complete.addFrame("f2");
        complete.addFrame("f3"); // cam_1 已收齐完成
        // 只取消 t_test 下「待采」的 cam_2
        assertEquals(1, captures.cancelPending(TASK));
        assertTrue(pending1.isCancelled());
        assertTrue(pending1.latch().await(1, TimeUnit.SECONDS));
        assertFalse(complete.isCancelled());
        assertTrue(complete.isComplete());
        assertFalse(otherTask.isCancelled());
        // 幂等：t_test 再无待采项；他任务仍可被独立取消
        assertEquals(0, captures.cancelPending(TASK));
        assertEquals(1, captures.cancelPending("t_other"));
        assertTrue(otherTask.isCancelled());
    }

    @Test
    void removeByTaskOnlyRemovesMatchingTask() {
        captures.register(pending("cam_1", TASK));
        captures.register(pending("cam_2", TASK));
        captures.register(pending("cam_3", "t_other"));
        assertEquals(2, captures.removeByTask(TASK));
        assertEquals(1, captures.size());
        assertNull(captures.get("cam_1"));
        assertNull(captures.get("cam_2"));
        assertNotNull(captures.get("cam_3"));
        // 重复清理幂等
        assertEquals(0, captures.removeByTask(TASK));
    }

    @Test
    void timeoutMarkerRejectsLateFrames() {
        PendingCapture p = pending("cam_1", TASK);
        captures.register(p);
        assertTrue(p.timeout());
        assertFalse(captures.addFrame("cam_1", "data:image/jpeg;base64,AAAA"));
        assertEquals(0, p.received());
        // 超时后取消/关闭均无效（终态已定）
        assertFalse(p.cancel());
        assertFalse(p.decline());
    }

    @Test
    void addFrameAndCancelRaceExactlyOneWins() throws Exception {
        PendingCapture p = new PendingCapture("cam_1", TASK, "q", 1); // 1 帧即完成
        ExecutorService pool = Executors.newFixedThreadPool(2);
        CountDownLatch start = new CountDownLatch(1);
        try {
            Future<Boolean> add = pool.submit(() -> {
                start.await();
                return p.addFrame("f1");
            });
            Future<Boolean> cancel = pool.submit(() -> {
                start.await();
                return p.cancel();
            });
            start.countDown();
            boolean added = add.get(3, TimeUnit.SECONDS);
            boolean cancelled = cancel.get(3, TimeUnit.SECONDS);
            assertTrue(added ^ cancelled, "收帧与取消必须恰好一方生效");
            assertTrue(p.latch().await(1, TimeUnit.SECONDS));
            if (cancelled) {
                assertTrue(p.isCancelled());
                assertEquals(0, p.received());
            } else {
                assertTrue(p.isComplete());
                assertEquals(1, p.received());
            }
        } finally {
            pool.shutdownNow();
        }
    }

    // ==================== CameraTool ====================

    @Test
    void noTaskContextReturnsError() {
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, event) -> { });
        String out = tool.see("用户手里拿的是什么？", null, null);
        assertEquals("错误：无任务上下文（camera_see 只能在任务内调用）", out);
        assertEquals(0, captures.size());
    }

    @Test
    void disabledReturnsMessage() {
        TaskIdContext.set(TASK);
        CameraTool tool = tool(captures, visionStub(), false, 3, 800, 60, (taskId, type, event) -> { });
        String out = tool.see("用户手里拿的是什么？", null, null);
        assertTrue(out.contains("markagent.camera.enabled=false"), out);
        assertEquals(0, captures.size());
    }

    @Test
    void emptyQuestionReturnsError() {
        TaskIdContext.set(TASK);
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, event) -> { });
        String out = tool.see("  ", null, null);
        assertEquals("错误：question 参数为空，请写明要让视觉模型回答的问题", out);
        assertEquals(0, captures.size());
    }

    @Test
    void normalCapturePathBroadcastsAnalysesAndCleansUp() throws Exception {
        TaskIdContext.set(TASK);
        AtomicReference<Map<String, Object>> event = new AtomicReference<>();
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, data) -> {
            if (type == SseEventType.CAMERA_CAPTURE) {
                event.set(data);
            }
        });
        Thread shooter = Thread.ofVirtual().start(() -> {
            try {
                Map<String, Object> data = awaitBroadcast(event);
                String callId = (String) data.get("callId");
                captures.addFrame(callId, "data:image/jpeg;base64,AAAA");
                captures.addFrame(callId, "data:image/jpeg;base64,AAAA");
                captures.addFrame(callId, "data:image/jpeg;base64,AAAA");
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        String out = tool.see("用户手里拿的是什么？", null, null);
        // 无 Key 的 VisionTool stub 在解码前返回确定性文案 —— 证明帧已交到视觉分析链路
        assertTrue(out.contains("未配置视觉模型 API Key"), out);
        shooter.join(3000);
        // 广播事件内容与 SseEventType.CAMERA_CAPTURE 契约一致
        Map<String, Object> data = event.get();
        assertNotNull(data);
        assertTrue(((String) data.get("callId")).startsWith("cam_"));
        assertEquals("用户手里拿的是什么？", data.get("question"));
        assertEquals(3, data.get("frameCount"));
        assertEquals(800, data.get("intervalMs"));
        assertEquals(60, data.get("timeoutSeconds"));
        // 工具 finally 已移除登记
        assertEquals(0, captures.size());
    }

    @Test
    void frameCountAndTimeoutClamped() throws Exception {
        TaskIdContext.set(TASK);
        AtomicReference<Map<String, Object>> event = new AtomicReference<>();
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, data) -> {
            if (type == SseEventType.CAMERA_CAPTURE) {
                event.set(data);
            }
        });
        Thread shooter = Thread.ofVirtual().start(() -> {
            try {
                Map<String, Object> data = awaitBroadcast(event);
                String callId = (String) data.get("callId");
                for (int i = 0; i < 5; i++) {
                    captures.addFrame(callId, "data:image/jpeg;base64,AAAA");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        String out = tool.see("q", 99, 1);
        assertTrue(out.contains("未配置视觉模型 API Key"), out);
        shooter.join(3000);
        // 钳制：帧数 99→5，超时 1→10
        assertEquals(5, event.get().get("frameCount"));
        assertEquals(10, event.get().get("timeoutSeconds"));
        assertEquals(0, captures.size());
    }

    @Test
    void cancelPendingWakesToolWithCancelledMessage() throws Exception {
        TaskIdContext.set(TASK);
        AtomicReference<Map<String, Object>> event = new AtomicReference<>();
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, data) -> {
            if (type == SseEventType.CAMERA_CAPTURE) {
                event.set(data);
            }
        });
        Thread canceller = Thread.ofVirtual().start(() -> {
            try {
                awaitBroadcast(event);
                captures.cancelPending(TASK);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        String out = tool.see("用户手里拿的是什么？", null, null);
        assertEquals("摄像头采集已取消（任务暂停或停止）", out);
        canceller.join(3000);
        assertEquals(0, captures.size());
    }

    @Test
    void declineWakesToolWithDeclinedMessage() throws Exception {
        TaskIdContext.set(TASK);
        AtomicReference<Map<String, Object>> event = new AtomicReference<>();
        CameraTool tool = tool(captures, visionStub(), true, 3, 800, 60, (taskId, type, data) -> {
            if (type == SseEventType.CAMERA_CAPTURE) {
                event.set(data);
            }
        });
        Thread decliner = Thread.ofVirtual().start(() -> {
            try {
                Map<String, Object> data = awaitBroadcast(event);
                captures.decline((String) data.get("callId"));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        });
        String out = tool.see("用户手里拿的是什么？", null, null);
        assertTrue(out.contains("未授权摄像头，未获得画面"), out);
        decliner.join(3000);
        assertEquals(0, captures.size());
    }
}
