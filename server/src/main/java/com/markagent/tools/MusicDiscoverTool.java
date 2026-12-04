package com.markagent.tools;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.agentscope.core.tool.Tool;
import io.agentscope.core.tool.ToolParam;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * QQ音乐官方 Agent Skill 能力接入（tencentmusic/qqmusic-skills v0.0.3，Apache-2.0）。
 * <p>
 * 官方开放平台「Agent Gateway」调用规范（取自 skill 仓库 SKILL.md）：
 * <ul>
 *   <li>统一入口：POST https://a.y.qq.com/{path}</li>
 *   <li>鉴权：Header {@code Authorization: Bearer <QQMUSIC_API_KEY>}（Key 格式 qmk-xxx，
 *       在 https://y.qq.com/n/ryqq_v2/qqmusic_skills 登录生成，与账号绑定）</li>
 *   <li>请求体：业务参数必须包在 {@code params} 内，且每次请求带
 *       {@code comm.skill_version}（取 SKILL.md 顶部 version）</li>
 *   <li>响应：公共字段（traceId/ts/ret/sub_ret/msg）与业务字段平铺在顶层</li>
 * </ul>
 * 本工具只负责「发现层」（搜索/推荐/榜单/歌单/听歌报告，返回 songMid 与元数据，无音频直链）；
 * 播放直链由 {@link MusicPlayerTool} 经 vkey 接口换取并投递 PotPlayer。
 */
@Component
public class MusicDiscoverTool {

    private static final Logger log = LoggerFactory.getLogger(MusicDiscoverTool.class);

    private static final String BASE_URL = "https://a.y.qq.com";
    /** 当前 skill 版本（tencentmusic/qqmusic-skills README，请求 comm.skill_version 必填） */
    private static final String SKILL_VERSION = "0.0.3";
    private static final String KEY_APPLY_URL = "https://y.qq.com/n/ryqq_v2/qqmusic_skills";
    private static final String NO_KEY_MSG = "未配置官方 API Key（QQMUSIC_API_KEY）。请访问 "
            + KEY_APPLY_URL + " 登录 QQ音乐账号生成 API Key（qmk- 开头），"
            + "然后配置环境变量 QQMUSIC_API_KEY 或 application.yml 的 markagent.qqmusic.api-key。"
            + "未配置 Key 时仍可播放：music_recommend_play 会回退本地 Cookie 通道，"
            + "music_search/music_play 也可直接用。";

    private final ObjectMapper mapper = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(15))
            .build();
    private final String apiKey;

    public MusicDiscoverTool(@Value("${markagent.qqmusic.api-key:}") String apiKey) {
        this.apiKey = apiKey;
    }

    /** 是否已配置官方 API Key（供 MusicPlayerTool 决定推荐通道：官方优先 / Cookie 兜底） */
    public boolean hasKey() {
        return apiKey != null && !apiKey.isBlank();
    }

    // ==================== 工具方法 ====================

    /**
     * 统一搜索：歌曲(0)/专辑(1)/歌单(2)/MV(3)/电台(4)/歌手(5)。
     */
    @Tool(name = "music_discover_search",
            description = "用 QQ音乐官方接口搜索曲库（需官方 API Key）。type 可选：0=歌曲(默认)、1=专辑、2=歌单、"
                    + "3=MV、4=电台、5=歌手。歌曲结果含 songMid（可交给 music_batch_play/music_play 播放）。"
                    + "用户只说「搜xx」时用 type=0。",
            strict = true, readOnly = true)
    public String search(@ToolParam(name = "keyword", required = true,
            description = "搜索关键词（歌名/专辑名/歌单名/歌手名等）") String keyword,
            @ToolParam(name = "type", required = false,
                    description = "搜索类型：0=歌曲(默认) 1=专辑 2=歌单 3=MV 4=电台 5=歌手") String type) {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            String t = type == null || type.isBlank() ? "0" : type;
            JsonNode root = post("/discover/search",
                    Map.of("keyword", keyword, "type", t));
            StringBuilder sb = new StringBuilder("官方搜索「").append(keyword).append("」：\n");
            switch (t) {
                case "0" -> {
                    sb.append("歌曲（songMid 可用于 music_batch_play 播放）：\n");
                    int i = 1;
                    for (JsonNode s : root.path("songs")) {
                        sb.append(i++).append(". ").append(s.path("songName").asText())
                                .append(" - ").append(s.path("singerName").asText())
                                .append("  songMid=").append(s.path("songMid").asText())
                                .append("  ").append(h5(s, "songH5Url", "song", s.path("songMid").asText()))
                                .append('\n');
                    }
                }
                case "1" -> appendSimple(sb, root.path("albums"), "专辑", "albumName", "singerName", "publicTime");
                case "2" -> appendSimple(sb, root.path("playlists"), "歌单（dissId 可用 music_playlist_detail 查看歌曲）",
                        "dissName", "creatorName", "dissDesc");
                case "3" -> appendSimple(sb, root.path("mvs"), "MV", "mvName", "singerName", "publicTime");
                case "4" -> appendSimple(sb, root.path("radios"), "电台", "albumName", "singerName", "albumDesc");
                case "5" -> appendSimple(sb, root.path("singers"), "歌手", "singerName", "songNum", "albumNum");
                default -> sb.append("未知类型 ").append(t);
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_discover_search failed: {}", e.getMessage());
            return "官方搜索失败：" + e.getMessage();
        }
    }

    /** 每日推荐：每日 30 首个性化推荐 */
    @Tool(name = "music_daily_recommend",
            description = "获取 QQ音乐官方「每日推荐」30 首个性化歌曲（需官方 API Key）。"
                    + "返回编号列表（歌名/歌手/songMid），songMid 可交给 music_batch_play 生成播放列表交给 PotPlayer 连播。",
            strict = true, readOnly = true)
    public String dailyRecommend() {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/discover/daily-mix", null);
            return formatSongList("今日推荐（每日 30 首）", root.path("songlist"));
        } catch (Exception e) {
            log.warn("music_daily_recommend failed: {}", e.getMessage());
            return "获取每日推荐失败：" + e.getMessage();
        }
    }

    /** 猜你喜欢电台 */
    @Tool(name = "music_guess_you_like",
            description = "获取 QQ音乐官方「猜你喜欢」电台推荐歌曲（需官方 API Key）。"
                    + "返回编号列表（歌名/歌手/songMid），songMid 可交给 music_batch_play 播放。",
            strict = true, readOnly = true)
    public String guessYouLike() {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/discover/radio", null);
            return formatSongList("猜你喜欢", root.path("songlist"));
        } catch (Exception e) {
            log.warn("music_guess_you_like failed: {}", e.getMessage());
            return "获取猜你喜欢失败：" + e.getMessage();
        }
    }

    /** AI 歌单列表 */
    @Tool(name = "music_ai_playlists",
            description = "获取 QQ音乐官方 AI 推荐歌单列表（需官方 API Key）。"
                    + "返回编号列表（歌单名/描述/dissId），选中后可用 music_playlist_detail 查看歌曲、"
                    + "music_batch_play 播放整单。",
            strict = true, readOnly = true)
    public String aiPlaylists() {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/discover/ai-playlists", Map.of("reqType", "all"));
            JsonNode playlists = root.path("playlists");
            StringBuilder sb = new StringBuilder("AI 歌单：\n");
            int i = 1;
            for (JsonNode p : playlists) {
                sb.append(i++).append(". ").append(p.path("dissName").asText())
                        .append(" — ").append(p.path("dissDesc").asText())
                        .append("  dissId=").append(p.path("dissId").asLong()).append('\n');
            }
            if (i == 1) {
                return "未获取到 AI 歌单列表";
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_ai_playlists failed: {}", e.getMessage());
            return "获取 AI 歌单失败：" + e.getMessage();
        }
    }

    /** 排行榜分组 */
    @Tool(name = "music_charts",
            description = "查看 QQ音乐官方排行榜（需官方 API Key）。返回榜单分组（巅峰榜/地区榜等），"
                    + "每组下含榜单名/topId/收听人数。选中后可用 music_chart_detail 看完整榜单歌曲。",
            strict = true, readOnly = true)
    public String charts() {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/charts", null);
            StringBuilder sb = new StringBuilder("QQ音乐排行榜：\n");
            for (JsonNode group : root.path("groupList")) {
                sb.append("【").append(group.path("groupName").asText()).append("】\n");
                for (JsonNode top : group.path("groupTopList")) {
                    sb.append("  · ").append(top.path("topName").asText())
                            .append("（").append(top.path("listenNum").asInt()).append("人听）")
                            .append(" topId=").append(top.path("topId").asInt()).append('\n');
                }
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_charts failed: {}", e.getMessage());
            return "获取排行榜失败：" + e.getMessage();
        }
    }

    /** 榜单详情 */
    @Tool(name = "music_chart_detail",
            description = "查看 QQ音乐指定排行榜的完整歌曲列表（需官方 API Key）。"
                    + "topId 来自 music_charts。返回排名/歌名/歌手/songMid，songMid 可交给 music_batch_play 播放。",
            strict = true, readOnly = true)
    public String chartDetail(@ToolParam(name = "topId", required = true,
            description = "榜单 ID（来自 music_charts 结果）") int topId) {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/charts/detail", Map.of("topId", topId));
            return formatSongList("榜单「" + root.path("topName").asText() + "」"
                    + (root.hasNonNull("updateTime") ? "（更新于 " + root.path("updateTime").asText() + "）" : ""),
                    root.path("trackList"));
        } catch (Exception e) {
            log.warn("music_chart_detail failed: {}", e.getMessage());
            return "获取榜单详情失败：" + e.getMessage();
        }
    }

    /** 歌单详情 */
    @Tool(name = "music_playlist_detail",
            description = "查看 QQ音乐指定歌单的完整歌曲列表（需官方 API Key）。"
                    + "dissId 来自 music_discover_search(type=2) 或 music_ai_playlists。"
                    + "返回歌单名/歌曲总数/编号列表（歌名/歌手/songMid），songMid 可交给 music_batch_play 整单播放。",
            strict = true, readOnly = true)
    public String playlistDetail(@ToolParam(name = "dissId", required = true,
            description = "歌单 ID（来自搜索歌单或 AI 歌单结果）") long dissId) {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/playlists/detail", Map.of("dissId", dissId));
            String header = "歌单「" + root.path("dissName").asText() + "」"
                    + "（共 " + root.path("totalNum").asLong() + " 首）";
            if (root.hasNonNull("desc") && !root.path("desc").asText().isBlank()) {
                header += "：" + root.path("desc").asText();
            }
            return formatSongList(header, root.path("trackList"));
        } catch (Exception e) {
            log.warn("music_playlist_detail failed: {}", e.getMessage());
            return "获取歌单详情失败：" + e.getMessage();
        }
    }

    /** 听歌报告 */
    @Tool(name = "music_listen_report",
            description = "获取 QQ音乐官方听歌报告（需官方 API Key），按日/周/月聚合听歌时长、Top 歌手、Top 歌曲、"
                    + "活跃时段等个人听歌统计。timeKey：d=日报、w=周报、m=月报（默认）。"
                    + "注意：这是用户个人听歌隐私数据，仅向用户本人展示。",
            strict = true, readOnly = true)
    public String listenReport(@ToolParam(name = "timeKey", required = false,
            description = "时间维度：d=日报 w=周报 m=月报（默认）") String timeKey) {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            String tk = timeKey == null || timeKey.isBlank() ? "m" : timeKey;
            JsonNode root = post("/me/report", Map.of("timeKey", tk));
            JsonNode data = switch (tk) {
                case "d" -> root.path("dayData");
                case "w" -> root.path("weekData");
                default -> root.path("monthData");
            };
            StringBuilder sb = new StringBuilder("听歌报告（")
                    .append(switch (tk) {
                        case "d" -> "今日";
                        case "w" -> "本周";
                        default -> "本月";
                    }).append("）：\n");
            if (data.path("listenTime").asInt(0) > 0) {
                sb.append("听歌时长：").append(data.path("listenTime").asInt() / 60).append(" 分钟");
                if (tk.equals("w") && data.hasNonNull("floatNumber")) {
                    sb.append("（较上周 ").append(data.path("floatNumber").asDouble() > 0 ? "+" : "")
                            .append(data.path("floatNumber").asDouble()).append("%）");
                }
                sb.append('\n');
            }
            if (tk.equals("d") && data.path("activeHour").asInt(0) > 0) {
                sb.append("活跃时段：").append(data.path("activeHour").asInt()).append(" 点\n");
            }
            appendNamedEntries(sb, "Top 歌手", data.path("singerListen"));
            appendNamedEntries(sb, "Top 歌曲", data.path("songListen"));
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_listen_report failed: {}", e.getMessage());
            return "获取听歌报告失败：" + e.getMessage();
        }
    }

    /** AI 解读：基于用户 QQ音乐旅程的风格画像（官方接口为 SSE 流式，此处读取完整流后返回全文） */
    @Tool(name = "music_ai_interpretation",
            description = "基于用户 QQ音乐听歌旅程做 AI 解读（风格画像/「我是什么样的听众」类问题，需官方 API Key）。"
                    + "仅当用户明确要求分析/解读/画像时使用；结构化数据问题（听了几小时等）改用 music_listen_report。"
                    + "接口为流式 SSE，本工具等待完整解读完成后一次返回。",
            strict = true, readOnly = true)
    public String aiInterpretation(@ToolParam(name = "query", required = true,
            description = "解读问题（用户原话稍作整理，追问时把上下文并入）") String query,
            @ToolParam(name = "assetTypes", required = false,
                    description = "资产类型数组：1=收藏歌曲 2=听歌记录；不传默认全选") List<Integer> assetTypes) {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            Map<String, Object> params = new LinkedHashMap<>();
            params.put("query", query);
            if (assetTypes != null && !assetTypes.isEmpty()) {
                params.put("assetTypes", assetTypes);
            }
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("params", params);
            body.put("comm", Map.of("skill_version", SKILL_VERSION));
            HttpRequest req = HttpRequest.newBuilder(URI.create(BASE_URL + "/assistant/ai_interpretation"))
                    .timeout(Duration.ofSeconds(90))
                    .header("Authorization", "Bearer " + apiKey)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)))
                    .build();
            HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() != 200) {
                return "AI 解读失败：HTTP " + resp.statusCode() + "（检查 API Key 是否有效）";
            }
            String text = parseSseText(resp.body());
            if (text.isBlank()) {
                return "AI 解读无内容返回（ret=" + resp.body() + "）";
            }
            return text;
        } catch (Exception e) {
            log.warn("music_ai_interpretation failed: {}", e.getMessage());
            return "AI 解读失败：" + e.getMessage();
        }
    }

    /** 技能升级检查：/skill/version（官方 skill 版本 0.0.3 起提供） */
    @Tool(name = "music_skill_version",
            description = "检查 QQ音乐官方 skill 是否有新版本（需官方 API Key）。返回升级信息，不自动升级。",
            strict = true, readOnly = true)
    public String skillVersion() {
        if (!hasKey()) {
            return NO_KEY_MSG;
        }
        try {
            JsonNode root = post("/skill/version", null);
            JsonNode upgrade = root.path("upgradeInfo");
            if (!upgrade.isMissingNode() && upgrade.path("needUpgrade").asBoolean(false)) {
                return "QQ音乐 skill 有新版 " + upgrade.path("latestVersion").asText()
                        + "（当前 " + SKILL_VERSION + "）：" + upgrade.path("upgradeMessage").asText("");
            }
            return "QQ音乐 skill 已是最新版本（当前 " + SKILL_VERSION + "）。";
        } catch (Exception e) {
            log.warn("music_skill_version failed: {}", e.getMessage());
            return "检查版本失败：" + e.getMessage();
        }
    }

    /** 解析 SSE 文本：逐行剥离 data: 前缀；JSON 行取 content/text/delta 字段，其余保留原文本 */
    private String parseSseText(String body) {
        StringBuilder sb = new StringBuilder();
        for (String line : body.lines().toList()) {
            String t = line.strip();
            if (t.isEmpty() || t.startsWith(":") || t.startsWith("event:")) {
                continue;
            }
            if (t.startsWith("data:")) {
                t = t.substring(5).strip();
            }
            if (t.isBlank() || "[DONE]".equals(t)) {
                continue;
            }
            if (t.startsWith("{")) {
                try {
                    JsonNode n = mapper.readTree(t);
                    String field = n.hasNonNull("content") ? n.path("content").asText()
                            : n.hasNonNull("text") ? n.path("text").asText()
                            : n.hasNonNull("delta") ? n.path("delta").asText() : "";
                    if (!field.isBlank()) {
                        sb.append(field);
                        continue;
                    }
                } catch (IOException ignored) {
                    // 非 JSON 文本，按原文处理
                }
            }
            sb.append(t);
        }
        return sb.toString().trim();
    }

    // ==================== 供 MusicPlayerTool 串联的包内方法（非工具） ====================

    /** 每日推荐曲目（官方接口；无 Key 或失败时返回空列表，调用方回退 Cookie 通道） */
    public List<SongRef> dailyMixTracks() {
        try {
            JsonNode root = post("/discover/daily-mix", null);
            return toSongRefs(root.path("songlist"));
        } catch (Exception e) {
            log.warn("dailyMixTracks failed: {}", e.getMessage());
            return List.of();
        }
    }

    /** 猜你喜欢曲目（官方接口；失败返回空列表） */
    public List<SongRef> radioTracks() {
        try {
            JsonNode root = post("/discover/radio", null);
            return toSongRefs(root.path("songlist"));
        } catch (Exception e) {
            log.warn("radioTracks failed: {}", e.getMessage());
            return List.of();
        }
    }

    /** AI 歌单曲目：随机挑一个 AI 歌单并取其歌曲列表（官方接口；失败返回空列表） */
    public List<SongRef> aiPlaylistTracks() {
        try {
            JsonNode playlists = post("/discover/ai-playlists", Map.of("reqType", "all")).path("playlists");
            List<Long> ids = new ArrayList<>();
            for (JsonNode p : playlists) {
                if (p.path("dissId").asLong() > 0) {
                    ids.add(p.path("dissId").asLong());
                }
            }
            if (ids.isEmpty()) {
                return List.of();
            }
            long picked = ids.get(new java.util.Random().nextInt(ids.size()));
            JsonNode root = post("/playlists/detail", Map.of("dissId", picked));
            return toSongRefs(root.path("trackList"));
        } catch (Exception e) {
            log.warn("aiPlaylistTracks failed: {}", e.getMessage());
            return List.of();
        }
    }

    // ==================== 内部实现 ====================

    /** 统一 POST：{params, comm:{skill_version}}，Bearer 鉴权，ret/sub_ret 非 0 抛异常 */
    private JsonNode post(String path, Map<String, Object> params) throws IOException, InterruptedException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("params", params == null ? Map.of() : params);
        body.put("comm", Map.of("skill_version", SKILL_VERSION));
        HttpRequest req = HttpRequest.newBuilder(URI.create(BASE_URL + path))
                .timeout(Duration.ofSeconds(20))
                .header("Authorization", "Bearer " + apiKey)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)))
                .build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("HTTP " + resp.statusCode() + "（检查 API Key 是否有效）");
        }
        JsonNode root = mapper.readTree(resp.body());
        int ret = root.path("ret").asInt(0);
        int subRet = root.path("sub_ret").asInt(0);
        if (ret != 0 || subRet != 0) {
            throw new IOException("官方接口错误 ret=" + ret + " sub_ret=" + subRet
                    + " msg=" + root.path("msg").asText(""));
        }
        return root;
    }

    /** songlist/trackList → SongRef 列表（官方接口无时长，interval=0） */
    private List<SongRef> toSongRefs(JsonNode list) {
        List<SongRef> refs = new ArrayList<>();
        for (JsonNode s : list) {
            String mid = s.path("songMid").asText("");
            String name = s.path("songName").asText("");
            String singer = s.path("singerName").asText("");
            if (!mid.isBlank() && !name.isBlank()) {
                refs.add(new SongRef(mid, name, singer, 0));
            }
        }
        return refs;
    }

    /** 歌曲列表 → 编号文本（歌名/歌手/songMid，提示可交 music_batch_play 播放） */
    private String formatSongList(String header, JsonNode list) {
        StringBuilder sb = new StringBuilder(header).append('\n');
        int i = 1;
        for (JsonNode s : list) {
            sb.append(i++).append(". ").append(s.path("songName").asText())
                    .append(" - ").append(s.path("singerName").asText())
                    .append("  songMid=").append(s.path("songMid").asText()).append('\n');
        }
        if (i == 1) {
            sb.append("（无歌曲数据）");
        } else {
            sb.append("songMid 列表可交给 music_batch_play 生成播放列表由 PotPlayer 连播。");
        }
        return sb.toString().trim();
    }

    /** 专辑/歌单/MV/电台/歌手等非歌曲类型的编号展示（nameField/singerField/extraField 动态取） */
    private void appendSimple(StringBuilder sb, JsonNode list, String label,
            String nameField, String secondField, String thirdField) {
        sb.append(label).append("：\n");
        int i = 1;
        for (JsonNode n : list) {
            sb.append(i++).append(". ").append(n.path(nameField).asText());
            if (!secondField.isBlank()) {
                String v = n.path(secondField).isNumber()
                        ? String.valueOf(n.path(secondField).asLong()) : n.path(secondField).asText("");
                if (!v.isBlank()) {
                    sb.append(" - ").append(v);
                }
            }
            if (!thirdField.isBlank()) {
                String v = n.path(thirdField).isNumber()
                        ? String.valueOf(n.path(thirdField).asLong()) : n.path(thirdField).asText("");
                if (!v.isBlank()) {
                    sb.append("（").append(v).append("）");
                }
            }
            sb.append('\n');
        }
        if (i == 1) {
            sb.append("（无结果）");
        }
    }

    /** 报告条目（歌手条目取 singerName，歌曲条目取 songName） */
    private void appendNamedEntries(StringBuilder sb, String label, JsonNode entries) {
        if (!entries.isArray() || entries.isEmpty()) {
            return;
        }
        sb.append(label).append("：");
        int i = 1;
        for (JsonNode e : entries) {
            String name = e.path("singerName").asText("");
            if (name.isBlank()) {
                name = e.path("songName").asText("");
            }
            if (name.isBlank()) {
                continue;
            }
            if (i > 1) {
                sb.append("，");
            }
            sb.append(name);
            i++;
        }
        sb.append('\n');
    }

    /** H5 链接：回包自带优先，否则按 skill 规范拼接 */
    private String h5(JsonNode node, String field, String kind, String id) {
        String url = node.path(field).asText("");
        if (url.isBlank()) {
            url = "https://i2.y.qq.com/a/" + kind + "/" + id;
        }
        return "https://i2.y.qq.com".equals(url) ? "" : "（" + url + "）";
    }
}
