package com.markagent.camera;

import org.springframework.stereotype.Component;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 待决摄像头采集登记表：camera_see 工具阻塞等待期间把 {@link PendingCapture} 登记于此，
 * REST 端点经 callId 逐帧投递画面（{@link #addFrame}）或关闭（{@link #decline}），
 * 任务 pause/stop 收尾经 {@link #cancelPending} 统一取消，任务终结时
 * {@link #removeByTask} 清理。
 * <p>
 * 线程安全与幂等语义同 {@link com.markagent.ask.AskRegistry}：登记表用
 * {@link ConcurrentHashMap}，单个待决项的终态跳变收敛在 PendingCapture 内部的 CAS 上。
 */
@Component
public class CameraRegistry {

    private final Map<String, PendingCapture> byCallId = new ConcurrentHashMap<>();

    /** 登记待决采集（callId 全局唯一，重复登记视为 bug 直接抛异常） */
    public void register(PendingCapture capture) {
        PendingCapture prev = byCallId.putIfAbsent(capture.callId(), capture);
        if (prev != null) {
            throw new IllegalStateException("摄像头采集已登记: " + capture.callId());
        }
    }

    /** 按 callId 查询；不存在返回 null */
    public PendingCapture get(String callId) {
        return byCallId.get(callId);
    }

    /** 移除登记（工具等待结束的 finally 清理用），返回是否存在过 */
    public boolean remove(String callId) {
        return byCallId.remove(callId) != null;
    }

    /** 收帧：追加画面帧，收齐时释放完成闩；不存在或已结束返回 false（幂等） */
    public boolean addFrame(String callId, String frame) {
        PendingCapture capture = byCallId.get(callId);
        if (capture == null) {
            return false;
        }
        return capture.addFrame(frame);
    }

    /** 关闭：用户关掉采集弹框或未授权摄像头（不视为采集成功），释放完成闩；幂等 */
    public boolean decline(String callId) {
        PendingCapture capture = byCallId.get(callId);
        if (capture == null) {
            return false;
        }
        return capture.decline();
    }

    /** 取消任务下所有「待采」的采集（任务 pause/stop 联动）：统一置取消标记并 countDown；幂等 */
    public int cancelPending(String taskId) {
        int cancelled = 0;
        for (PendingCapture capture : byCallId.values()) {
            if (capture.taskId().equals(taskId) && capture.cancel()) {
                cancelled++;
            }
        }
        return cancelled;
    }

    /** 移除任务下所有登记（任务终结 cleanup 用），返回移除数量；幂等 */
    public int removeByTask(String taskId) {
        int removed = 0;
        for (Map.Entry<String, PendingCapture> entry : byCallId.entrySet()) {
            if (entry.getValue().taskId().equals(taskId)
                    && byCallId.remove(entry.getKey(), entry.getValue())) {
                removed++;
            }
        }
        return removed;
    }

    /** 当前登记数量（观测/测试用） */
    public int size() {
        return byCallId.size();
    }
}
