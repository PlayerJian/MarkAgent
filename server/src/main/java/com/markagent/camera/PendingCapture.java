package com.markagent.camera;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 一次待决摄像头采集：camera_see 工具阻塞等待期间登记在 {@link CameraRegistry}，
 * Web 前端逐帧 POST 画面（{@link CameraRegistry#addFrame}）、关闭弹框
 * （{@link CameraRegistry#decline}）或任务 pause/stop 收尾
 * （{@link CameraRegistry#cancelPending}）时释放完成闩，工具线程据此把帧交给视觉
 * 模型分析，或按取消/关闭/超时返回文案。
 * <p>
 * 线程安全：帧列表用 {@link Collections#synchronizedList} 累加；「待采 → 已完成 /
 * 已取消 / 已关闭 / 已超时」单向跳变收敛在 state 的 CAS 上（与
 * {@link com.markagent.ask.PendingAsk} 同构），完成闩只在跳变成功时 countDown（幂等），
 * 保证应答线程、取消线程与工具等待线程三方都不悬挂。
 */
public final class PendingCapture {

    /** 完成哨兵：收齐 frameCount 帧后置入（addFrame 最后一帧触发） */
    private static final String COMPLETE_MARKER = "\u0000__complete__";
    /** 取消哨兵：cancelPending（任务 pause/stop 联动）置入 */
    private static final String CANCEL_MARKER = "\u0000__cancelled__";
    /** 关闭哨兵：用户关掉采集弹框/未授权（decline 端点）置入 */
    private static final String DECLINE_MARKER = "\u0000__declined__";
    /** 超时哨兵：工具线程等闩超时后置入，迟到帧据此拒收 */
    private static final String TIMEOUT_MARKER = "\u0000__timeout__";

    private final String callId;
    private final String taskId;
    private final String question;
    private final int frameCount;
    private final Instant createdAt = Instant.now();
    private final CountDownLatch latch = new CountDownLatch(1);
    /** 已收到的画面帧（data URL 或 base64），按到达顺序 */
    private final List<String> frames = Collections.synchronizedList(new ArrayList<>());
    /** 状态：null=待采；完成/取消/关闭/超时哨兵=终态 */
    private final AtomicReference<String> state = new AtomicReference<>();

    public PendingCapture(String callId, String taskId, String question, int frameCount) {
        this.callId = callId;
        this.taskId = taskId;
        this.question = question;
        this.frameCount = frameCount;
    }

    public String callId() {
        return callId;
    }

    public String taskId() {
        return taskId;
    }

    public String question() {
        return question;
    }

    public int frameCount() {
        return frameCount;
    }

    public Instant createdAt() {
        return createdAt;
    }

    /** 完成闩：收齐帧或取消/关闭时 countDown，工具线程靠它限时等待 */
    public CountDownLatch latch() {
        return latch;
    }

    /** 已收到帧数 */
    public int received() {
        return frames.size();
    }

    /**
     * 收帧：仅「待采」状态接受，追加后若收齐 frameCount 帧则置完成哨兵并释放完成闩。
     * 返回是否接受；已完成/已取消/已关闭/已超时一律拒绝（迟到帧、重复投递）。
     */
    public boolean addFrame(String frame) {
        if (state.get() != null) {
            return false;
        }
        synchronized (frames) {
            if (state.get() != null) {
                return false;
            }
            frames.add(frame);
            if (frames.size() >= frameCount && state.compareAndSet(null, COMPLETE_MARKER)) {
                latch.countDown();
            }
            return true;
        }
    }

    /** 帧快照（工具线程拿到后交给视觉模型），空列表 = 未收齐 */
    public List<String> framesSnapshot() {
        synchronized (frames) {
            return List.copyOf(frames);
        }
    }

    /** 取消（任务 pause/stop 联动）：仅「待采」状态生效，置取消哨兵并释放完成闩；幂等 */
    public boolean cancel() {
        if (!state.compareAndSet(null, CANCEL_MARKER)) {
            return false;
        }
        latch.countDown();
        return true;
    }

    /** 关闭（用户关掉弹框/未授权摄像头）：仅「待采」状态生效；幂等 */
    public boolean decline() {
        if (!state.compareAndSet(null, DECLINE_MARKER)) {
            return false;
        }
        latch.countDown();
        return true;
    }

    /** 超时（工具线程等闩超时后标记，迟到帧拒收用）：仅「待采」状态生效；幂等 */
    public boolean timeout() {
        if (!state.compareAndSet(null, TIMEOUT_MARKER)) {
            return false;
        }
        latch.countDown();
        return true;
    }

    /** 是否已收齐帧 */
    public boolean isComplete() {
        return state.get() == COMPLETE_MARKER;
    }

    /** 是否已取消（任务暂停或停止） */
    public boolean isCancelled() {
        return state.get() == CANCEL_MARKER;
    }

    /** 是否已关闭（用户关掉弹框/未授权） */
    public boolean isDeclined() {
        return state.get() == DECLINE_MARKER;
    }

    /** 是否仍待采 */
    public boolean isPending() {
        return state.get() == null;
    }
}
