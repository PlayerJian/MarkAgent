package com.markagent.camera;

import com.markagent.common.dto.TaskRecord;
import com.markagent.store.TaskStore;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import static com.markagent.api.GlobalExceptionHandler.badRequest;
import static com.markagent.api.GlobalExceptionHandler.notFound;

/**
 * 摄像头采集 REST 端点（camera_see 工具的浏览器侧通道）：
 * <ul>
 *   <li>POST /api/v1/tasks/{taskId}/camera/{callId}/frames：投递一帧画面
 *       （body {image}，JPEG 等 data URL 或 base64），收齐 frameCount 帧时
 *       释放完成闩唤醒 camera_see 工具线程。</li>
 *   <li>POST /api/v1/tasks/{taskId}/camera/{callId}/decline：关闭采集（用户关掉弹框
 *       或未授权摄像头），不视为采集成功、操作中止，唤醒工具线程返回「未获得画面」。</li>
 * </ul>
 * 鉴权与归属校验同 {@link com.markagent.ask.AskController}：JWT 认证（SecurityConfig 的
 * anyRequest().authenticated() 已覆盖本路径）+ 任务归属校验（不存在或非本人一律 404）。
 */
@RestController
@RequestMapping("/api/v1")
public class CameraController {

    /** 单帧数据上限（base64 字符数，约 6MB 原始字节）：浏览器 JPEG 帧远小于此，防异常客户端撑爆内存 */
    static final int MAX_FRAME_CHARS = 8 * 1024 * 1024;

    /** 投帧请求体：image 为 data URL（data:image/jpeg;base64,...）或纯 base64 */
    public record CameraFrameRequest(String image) {
    }

    /** 投帧结果：received=已收帧数，frameCount=采集目标帧数（收齐时后端已唤醒工具线程） */
    public record CameraFrameReceived(String callId, boolean ok, int received, int frameCount) {
    }

    /** 关闭采集结果 */
    public record CameraDeclined(String callId, boolean ok) {
    }

    private final TaskStore taskStore;
    private final CameraRegistry captures;

    public CameraController(TaskStore taskStore, CameraRegistry captures) {
        this.taskStore = taskStore;
        this.captures = captures;
    }

    /** 投递一帧画面：收齐目标帧数时释放完成闩，camera_see 工具线程继续执行视觉分析 */
    @PostMapping("/tasks/{taskId}/camera/{callId}/frames")
    public CameraFrameReceived frames(@PathVariable String taskId, @PathVariable String callId,
            @RequestBody CameraFrameRequest body, Authentication authentication) {
        requireOwned(taskId, authentication);
        if (body == null || body.image() == null || body.image().isBlank()) {
            throw badRequest("image 不能为空");
        }
        if (body.image().length() > MAX_FRAME_CHARS) {
            throw badRequest("单帧数据过大（上限 8MB base64）");
        }
        PendingCapture capture = captures.get(callId);
        if (capture == null) {
            throw notFound("摄像头采集 " + callId);
        }
        if (!capture.taskId().equals(taskId)) {
            // callId 属于其他任务：与不存在同样处理，不泄露存在性
            throw notFound("摄像头采集 " + callId);
        }
        if (!capture.addFrame(body.image())) {
            // 登记仍在但收帧未生效：已完成/已取消/已超时（迟到帧、重复投递）
            throw badRequest("摄像头采集 " + callId + " 已结束（已采集完成或已取消）");
        }
        return new CameraFrameReceived(callId, true, capture.received(), capture.frameCount());
    }

    /** 关闭采集：用户关掉弹框或未授权摄像头（不视为采集成功，操作中止），释放完成闩 */
    @PostMapping("/tasks/{taskId}/camera/{callId}/decline")
    public CameraDeclined decline(@PathVariable String taskId, @PathVariable String callId,
            Authentication authentication) {
        requireOwned(taskId, authentication);
        PendingCapture capture = captures.get(callId);
        if (capture == null) {
            throw notFound("摄像头采集 " + callId);
        }
        if (!capture.taskId().equals(taskId)) {
            // callId 属于其他任务：与不存在同样处理，不泄露存在性
            throw notFound("摄像头采集 " + callId);
        }
        if (!captures.decline(callId)) {
            throw badRequest("摄像头采集 " + callId + " 已结束（已采集完成、已关闭或已取消）");
        }
        return new CameraDeclined(callId, true);
    }

    /** 任务归属校验：不存在或非本人一律 404（不泄露他人任务存在性），同 AskController.requireOwned */
    private TaskRecord requireOwned(String taskId, Authentication authentication) {
        TaskRecord task = taskStore.get(taskId).orElseThrow(
                () -> notFound("任务 " + taskId));
        if (!task.userId().equals(authentication.getName())) {
            throw notFound("任务 " + taskId);
        }
        return task;
    }
}
