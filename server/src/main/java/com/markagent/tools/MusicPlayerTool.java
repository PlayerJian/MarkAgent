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
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * QQ音乐播放执行通道（2026-12 重构，替代原「下载 + QQ音乐客户端」链路）：
 * <p>
 * 链路：搜索/推荐（music_search / MusicDiscoverTool 官方 skill API）拿 songMid →
 * vkey 接口换播放直链（免费歌免登录，VIP 歌需浏览器登录 Cookie）→
 * 生成 .m3u 播放列表（#EXTINF 带歌名，PotPlayer 窗口标题即显示歌名）→
 * PotPlayerMini64.exe 一次调起整组流播（直链即时生效，无需下载音频文件）。
 * <p>
 * 直链中的 vkey 凭证数小时内过期，m3u 即用即弃，不适合长期收藏。
 * 音质 filename 前缀规则取自 wangkezun/qq-music-mcp（MIT）的 QUALITY_TYPE 映射：
 * M500=128k mp3、M800=320k、F000=flac、A000=ape、RS01=臻品母带、Q001=全景声；
 * 高级音质需要绿钻 + 有效登录 Cookie，拿不到直链时自动回退默认音质。
 */
@Component
public class MusicPlayerTool {

    private static final Logger log = LoggerFactory.getLogger(MusicPlayerTool.class);

    private static final String SEARCH_URL = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp";
    private static final String VKEY_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
    private static final String REFERER = "https://y.qq.com/";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    /** 自持设备 GUID：vkey 请求必须一致（实测 8339428816 可用） */
    private static final String GUID = "8339428816";
    /** 默认音质：不带 filename（服务端返回 C400 m4a），免费/游客态均可用 */
    private static final String QUALITY_STANDARD = "standard";
    /** 高级音质 → vkey filename 前缀/扩展名（qq-music-mcp QUALITY_TYPE） */
    private static final Map<String, String> QUALITY_PREFIX = Map.of(
            "mp3-128", "M500", "320", "M800", "flac", "F000",
            "ape", "A000", "hires", "RS01", "atmos", "Q001");
    private static final Map<String, String> QUALITY_EXT = Map.of(
            "mp3-128", "mp3", "320", "mp3", "flac", "flac",
            "ape", "ape", "hires", "flac", "atmos", "flac");

    /** 推荐一组默认曲目数 */
    private static final int GROUP_SIZE = 8;
    private static final java.util.Random RANDOM = new java.util.Random();

    private final ObjectMapper mapper = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(15))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();

    /** cookie 位置：classpath: 前缀表示 jar 内资源；否则为文件路径 */
    private final String cookieLocation;
    private final String potplayerExe;
    private final Path playlistDir;
    /** 官方 skill API（发现层，供推荐播放优先使用；无 Key 时回退 Cookie 板块通道） */
    private final MusicDiscoverTool discover;

    public MusicPlayerTool(
            @Value("${markagent.qqmusic.cookie-file:}") String cookieFile,
            @Value("${markagent.qqmusic.potplayer-path:}") String potplayerPath,
            @Value("${markagent.qqmusic.playlist-dir:}") String playlistDir,
            MusicDiscoverTool discover) {
        this.cookieLocation = (cookieFile == null || cookieFile.isBlank()) ? null : cookieFile;
        this.potplayerExe = (potplayerPath == null || potplayerPath.isBlank())
                ? defaultPotPlayerPath() : potplayerPath;
        this.playlistDir = (playlistDir == null || playlistDir.isBlank())
                ? Path.of(System.getProperty("java.io.tmpdir"), "markagent-music")
                : Path.of(playlistDir);
        this.discover = discover;
    }

    /** PotPlayer 默认安装位置（注册表 App Paths 实测：D:\Program Files (x86)\PotPlayer） */
    private static String defaultPotPlayerPath() {
        for (String p : List.of(
                "D:\\Program Files (x86)\\PotPlayer\\PotPlayerMini64.exe",
                "C:\\Program Files\\DAUM\\PotPlayer\\PotPlayerMini64.exe",
                "C:\\Program Files (x86)\\DAUM\\PotPlayer\\PotPlayerMini64.exe")) {
            if (Files.exists(Path.of(p))) {
                return p;
            }
        }
        return "D:\\Program Files (x86)\\PotPlayer\\PotPlayerMini64.exe";
    }

    // ==================== 工具方法 ====================

    /**
     * 搜索歌曲并返回候选列表（编号、歌名、歌手、专辑、时长、VIP、songmid）。
     * 保留 Cookie 搜索通道（比官方搜索多 VIP/时长信息，供播放决策）。
     */
    @Tool(name = "music_search",
            description = "在 QQ音乐曲库搜索歌曲，返回候选列表（编号、歌名、歌手、专辑、时长秒、是否VIP、songmid）。"
                    + "用户要求播放指定歌曲时先用本工具拿 songmid，再用 music_play 播放。"
                    + "候选有多个版本/歌手时，向用户确认选择后再播放，不要自行替用户选。",
            strict = true, readOnly = true)
    public String search(@ToolParam(name = "keyword", required = true,
            description = "搜索关键词（歌名，可带歌手名，如「晴天 周杰伦」）") String keyword) {
        try {
            String url = SEARCH_URL + "?w=" + URLEncoder.encode(keyword, StandardCharsets.UTF_8)
                    + "&format=json&p=1&n=8";
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(15))
                    .header("Referer", REFERER).header("User-Agent", UA)
                    .GET().build();
            HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() != 200) {
                return "搜索失败：HTTP " + resp.statusCode();
            }
            JsonNode root = mapper.readTree(resp.body());
            JsonNode list = root.path("data").path("song").path("list");
            if (!list.isArray() || list.isEmpty()) {
                return "未找到「" + keyword + "」相关歌曲";
            }
            StringBuilder sb = new StringBuilder("搜索结果（songmid 用于 music_play）：\n");
            int i = 1;
            for (JsonNode s : list) {
                String singer = s.path("singer").isArray() && !s.path("singer").isEmpty()
                        ? s.path("singer").get(0).path("name").asText("") : "";
                int interval = s.path("interval").asInt(0);
                boolean vip = s.path("pay").path("payplay").asInt(0) > 0;
                sb.append(i++).append(". ").append(s.path("songname").asText())
                        .append(" - ").append(singer)
                        .append(" [").append(s.path("albumname").asText()).append("]")
                        .append(" ").append(interval / 60).append(":").append(String.format("%02d", interval % 60))
                        .append(vip ? " VIP" : " 免费")
                        .append(" songmid=").append(s.path("songmid").asText()).append("\n");
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_search failed: {}", e.getMessage());
            return "搜索失败：" + e.getMessage();
        }
    }

    /**
     * 播放单曲：vkey 换直链 → 单条 m3u（EXTINF 带歌名）→ PotPlayer 流播。
     */
    @Tool(name = "music_play",
            description = "用本机 PotPlayer 播放指定歌曲（vkey 直链流播，无需下载）。"
                    + "songmid 来自 music_search 结果；name/singer 尽量传（PotPlayer 窗口标题会显示歌名，不传则显示编码文件名）。"
                    + "免费歌免登录可播；VIP 歌需要有效 Cookie（data/qmusic.txt），拿不到直链时提示用户更新 Cookie。",
            strict = true, readOnly = false)
    public String play(@ToolParam(name = "songmid", required = true,
            description = "歌曲 songmid（来自 music_search 结果）") String songmid,
            @ToolParam(name = "name", required = false,
                    description = "歌名（用于播放列表标题显示，可选）") String name,
            @ToolParam(name = "singer", required = false,
                    description = "歌手名（用于播放列表标题显示，可选）") String singer) {
        try {
            String cookie = loadCookie();
            String purl = fetchPurl(songmid, cookie, null);
            if (purl == null || purl.isBlank()) {
                return "无法获取「" + songmid + "」的播放直链：该歌曲可能无播放源（VIP 歌曲需要有效的登录 Cookie，"
                        + "免费歌不依赖 Cookie）。可换一个版本重试；多首歌都失败时请用户重新登录 y.qq.com 更新 Cookie"
                        + "（data/qmusic.txt）。";
            }
            String title = buildTitle(songmid, name, singer);
            Path m3u = writeM3u(List.of(new SongRef(songmid, title, "", 0)),
                    Map.of(songmid, purl));
            String launchErr = launchPotPlayer(m3u);
            if (launchErr != null) {
                return launchErr;
            }
            return "已投递 PotPlayer 播放：" + title + "（直链流播）。可用 music_status 确认当前播放。";
        } catch (Exception e) {
            log.warn("music_play failed: {}", e.getMessage());
            return "播放失败：" + e.getMessage();
        }
    }

    /**
     * 批量播放：一组 songMid 换直链 → m3u → PotPlayer 整组顺序连播。
     * 今日推荐/歌单/榜单拿到的 songMid 列表最终都走本工具。
     */
    @Tool(name = "music_batch_play",
            description = "把一组歌曲交给本机 PotPlayer 整组顺序连播（vkey 直链流播，无需下载）。"
                    + "songMids 来自 music_daily_recommend / music_playlist_detail / music_chart_detail 等结果的 songMid；"
                    + "names 与 songMids 一一对应（歌名-歌手，用于 PotPlayer 标题显示，可选）。"
                    + "无播放源的歌（VIP 无 Cookie/版权受限）自动跳过并统计。直链有时效，仅当下连播，勿长期收藏。",
            strict = true, readOnly = false)
    public String batchPlay(
            @ToolParam(name = "songMids", required = true,
                    description = "歌曲 songMid 列表（数组）") List<String> songMids,
            @ToolParam(name = "names", required = false,
                    description = "与 songMids 对应的「歌名 - 歌手」列表（可选，缺项用 songmid 显示）") List<String> names,
            @ToolParam(name = "quality", required = false,
                    description = "音质：standard(默认，m4a 兼容最好) / mp3-128 / 320 / flac / ape / hires / atmos；"
                            + "高级音质需绿钻+有效 Cookie，失败自动回退 standard") String quality) {
        try {
            if (songMids == null || songMids.isEmpty()) {
                return "错误：songMids 不能为空";
            }
            String cookie = loadCookie();
            String q = quality == null || quality.isBlank() ? QUALITY_STANDARD : quality;
            List<SongRef> songs = new ArrayList<>();
            for (int i = 0; i < songMids.size(); i++) {
                String mid = songMids.get(i);
                String name = names != null && i < names.size() ? names.get(i) : null;
                songs.add(new SongRef(mid, buildTitle(mid, name, null), "", 0));
            }
            Map<String, String> urls = fetchUrls(songMids, cookie, q);
            if (urls.isEmpty()) {
                return "全部歌曲均无播放源：VIP 歌曲需要有效 Cookie，免费歌不依赖 Cookie。"
                        + "请用户重新登录 y.qq.com 更新 Cookie（data/qmusic.txt）后重试。";
            }
            Path m3u = writeM3u(songs, urls);
            String launchErr = launchPotPlayer(m3u);
            if (launchErr != null) {
                return launchErr;
            }
            int skipped = songMids.size() - urls.size();
            StringBuilder sb = new StringBuilder("已投递 PotPlayer 整组连播 ")
                    .append(urls.size()).append(" 首");
            if (skipped > 0) {
                sb.append("（").append(skipped).append(" 首无播放源已跳过：VIP/版权受限，可更新 Cookie 重试）");
            }
            sb.append("：\n");
            for (SongRef s : songs) {
                sb.append("  · ").append(s.name()).append(urls.containsKey(s.mid()) ? "" : " ⏭跳过").append('\n');
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_batch_play failed: {}", e.getMessage());
            return "批量播放失败：" + e.getMessage();
        }
    }

    /**
     * 推荐一键播放：官方 skill API 优先（QQMUSIC_API_KEY），无 Key 回退 Cookie 板块通道。
     * 串联「取列表 → 换直链 → m3u → PotPlayer」，模型只调一次。
     */
    @Tool(name = "music_recommend_play",
            description = "从 QQ音乐推荐板块选一组歌曲交给 PotPlayer 连播（秒级投递，无需下载）。"
                    + "section 可选：今日推荐（每日30首）、猜你喜欢、推荐歌单（随机挑一个 AI/热门歌单）；不传随机选。"
                    + "已配置官方 API Key 时走官方推荐接口，否则回退本地 Cookie 板块通道。"
                    + "适用于用户说「随机放一首/放点音乐/不知道听什么」。",
            strict = true, readOnly = false)
    public String recommendPlay(@ToolParam(name = "section", required = false,
            description = "板块名：今日推荐 / 猜你喜欢 / 推荐歌单；缺省随机选择") String section) {
        try {
            String cookie = loadCookie();
            String sectionName = section == null || section.isBlank() ? null : section;
            List<SongRef> songs = pickRecommendSongs(sectionName, cookie);
            if (songs.isEmpty()) {
                return "未能获取推荐歌曲列表：官方 Key 未配置且 Cookie 板块通道失败。"
                        + "可配置 QQMUSIC_API_KEY（y.qq.com/n/ryqq_v2/qqmusic_skills 申请），"
                        + "或让用户重新登录 y.qq.com 更新 Cookie（data/qmusic.txt）。";
            }
            Map<String, String> urls = fetchUrls(songs.stream().map(SongRef::mid).toList(),
                    cookie, QUALITY_STANDARD);
            if (urls.isEmpty()) {
                return "推荐歌曲均无播放源（VIP 直链受限），请重试或让用户指定歌曲名。";
            }
            Path m3u = writeM3u(songs, urls);
            String launchErr = launchPotPlayer(m3u);
            if (launchErr != null) {
                return launchErr;
            }
            int skipped = songs.size() - urls.size();
            StringBuilder sb = new StringBuilder("已投递 PotPlayer 播放推荐一组共 ")
                    .append(urls.size()).append(" 首");
            if (skipped > 0) {
                sb.append("（").append(skipped).append(" 首无播放源已跳过）");
            }
            sb.append("：\n");
            for (SongRef s : songs) {
                sb.append("  · ").append(s.displayName()).append(urls.containsKey(s.mid()) ? "" : " ⏭跳过").append('\n');
            }
            return sb.toString().trim();
        } catch (Exception e) {
            log.warn("music_recommend_play failed: {}", e.getMessage());
            return "推荐播放失败：" + e.getMessage();
        }
    }

    /** 读当前播放状态（PotPlayer 主窗口标题：歌名 - 歌手 - PotPlayer） */
    @Tool(name = "music_status",
            description = "读取本机 PotPlayer 当前正在播放的歌曲（窗口标题去掉 - PotPlayer 后缀，未在播放时说明）。",
            strict = true, readOnly = true)
    public String status() {
        try {
            String script = "Add-Type @\"\n"
                    + "using System;using System.Text;using System.Runtime.InteropServices;\n"
                    + "public class QMP {\n"
                    + "[DllImport(\"user32.dll\")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);\n"
                    + "[DllImport(\"user32.dll\")] static extern int GetClassName(IntPtr h, StringBuilder sb, int n);\n"
                    + "[DllImport(\"user32.dll\")] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);\n"
                    + "[DllImport(\"user32.dll\")] static extern bool IsWindowVisible(IntPtr h);\n"
                    + "public delegate bool EnumWindowsProc(IntPtr h, IntPtr lp);\n"
                    + "public static string Find() {\n"
                    + "string r = null;\n"
                    + "EnumWindows((h, lp) => { if (!IsWindowVisible(h)) return true;\n"
                    + "var c = new StringBuilder(256); GetClassName(h, c, 256);\n"
                    + "var cn = c.ToString();\n"
                    + "if (cn == \"PotPlayer64\" || cn == \"PotPlayer\") { var t = new StringBuilder(1024); GetWindowText(h, t, 1024);\n"
                    + "if (t.Length > 0 && r == null) { r = t.ToString(); } return false; } return true; }, IntPtr.Zero);\n"
                    + "return r;\n"
                    + "}\n"
                    + "}\n\"@\n"
                    + "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n"
                    + "$t = [QMP]::Find()\n"
                    + "if (-not $t) { Start-Sleep -Seconds 2; $t = [QMP]::Find() }\n"
                    + "if ($t -and $t.Length -gt 0) { Write-Output (\"NOW_PLAYING=\" + $t.Trim()) } else { Write-Output \"NO_PLAYING_TITLE\" }";
            // 脚本经 -EncodedCommand（UTF-16LE Base64）传递：实测直接 -Command 传含引号的
            // 多行脚本时，Java ProcessBuilder 的 Windows 引号转义会让 PowerShell 收到被
            // 剥掉引号的脚本（here-string 缺 \" 直接 ParserError）。
            String encoded = java.util.Base64.getEncoder()
                    .encodeToString(script.getBytes(StandardCharsets.UTF_16LE));
            Process p = new ProcessBuilder("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-EncodedCommand", encoded)
                    .redirectErrorStream(true).start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8)
                    .replaceFirst("^\uFEFF", "");
            p.waitFor(10, TimeUnit.SECONDS);
            String line = out.lines()
                    .filter(l -> l.startsWith("NOW_PLAYING=") || l.startsWith("NO_PLAYING_TITLE"))
                    .findFirst().orElse("NOW_PLAYING=(unknown)");
            if (line.startsWith("NO_PLAYING_TITLE")) {
                return "未检测到 PotPlayer 正在播放（播放器可能未运行，或未在播放本地/网络曲目）";
            }
            String title = line.substring("NOW_PLAYING=".length());
            if (title.endsWith(" - PotPlayer")) {
                title = title.substring(0, title.length() - " - PotPlayer".length());
            }
            return "当前播放：" + title;
        } catch (Exception e) {
            log.warn("music_status failed: {}", e.getMessage());
            return "读取播放状态失败：" + e.getMessage();
        }
    }

    /** 播放控制：发 Windows 媒体键到系统当前媒体会话（PotPlayer 正在播时即作用于它） */
    @Tool(name = "music_control",
            description = "控制本机 PotPlayer 播放：next=下一首、prev=上一首、pause=播放/暂停切换、stop=停止。"
                    + "实现为 Windows 媒体键（作用于系统当前媒体会话，通常即 PotPlayer）。",
            strict = true, readOnly = false)
    public String control(@ToolParam(name = "action", required = true,
            description = "操作：next / prev / pause / stop") String action) {
        int vk = switch (action == null ? "" : action.trim().toLowerCase()) {
            case "next" -> 0xB0;   // VK_MEDIA_NEXT_TRACK
            case "prev" -> 0xB1;   // VK_MEDIA_PREV_TRACK
            case "stop" -> 0xB2;   // VK_MEDIA_STOP
            case "pause", "playpause", "play_pause" -> 0xB3; // VK_MEDIA_PLAY_PAUSE
            default -> -1;
        };
        if (vk < 0) {
            return "错误：action 只支持 next / prev / pause / stop";
        }
        try {
            String script = "Add-Type @\"\n"
                    + "using System;using System.Runtime.InteropServices;\n"
                    + "public class QMK {\n"
                    + "[DllImport(\"user32.dll\")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);\n"
                    + "public static void Press(int vk) { keybd_event((byte)vk, 0, 0, UIntPtr.Zero); keybd_event((byte)vk, 0, 2, UIntPtr.Zero); }\n"
                    + "}\n\"@\n"
                    + "[QMK]::Press(" + vk + ")\n"
                    + "Write-Output \"OK\"";
            String encoded = java.util.Base64.getEncoder()
                    .encodeToString(script.getBytes(StandardCharsets.UTF_16LE));
            Process p = new ProcessBuilder("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-EncodedCommand", encoded)
                    .redirectErrorStream(true).start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8)
                    .replaceFirst("^\uFEFF", "");
            p.waitFor(10, TimeUnit.SECONDS);
            if (!out.contains("OK")) {
                return "媒体键发送失败：" + out.trim();
            }
            return "已发送媒体键 " + action.trim().toLowerCase() + "（作用于系统当前媒体会话，通常为 PotPlayer）。";
        } catch (Exception e) {
            log.warn("music_control failed: {}", e.getMessage());
            return "控制失败：" + e.getMessage();
        }
    }

    // ==================== 推荐获取（官方优先 / Cookie 兜底） ====================

    /** 按 section 取推荐曲目：官方 skill API 优先，无 Key 或官方失败回退 Cookie 板块通道 */
    private List<SongRef> pickRecommendSongs(String section, String cookie) {
        String s = section == null || section.isBlank() ? randomSection() : section;
        // 官方通道
        if (discover.hasKey()) {
            List<SongRef> official = switch (s) {
                case "今日推荐" -> discover.dailyMixTracks();
                case "猜你喜欢" -> discover.radioTracks();
                case "推荐歌单" -> discover.aiPlaylistTracks();
                default -> List.of();
            };
            if (!official.isEmpty()) {
                log.info("recommend section={} via official skill API, {} tracks", s, official.size());
                return group(official);
            }
            log.info("official skill API empty for section={}, fallback to cookie channel", s);
        }
        // Cookie 兜底通道
        try {
            return switch (s) {
                case "猜你喜欢" -> {
                    // Cookie 通道无「猜你喜欢」板块，回退今日推荐
                    List<SongRef> d = pickFromDaily(cookie);
                    yield d.isEmpty() ? List.of() : d;
                }
                case "推荐歌单" -> pickFromPlaylist(cookie);
                default -> pickFromDaily(cookie);
            };
        } catch (Exception e) {
            log.warn("cookie recommend channel failed: {}", e.getMessage());
            return List.of();
        }
    }

    private String randomSection() {
        String[] sections = {"今日推荐", "猜你喜欢", "推荐歌单"};
        return sections[RANDOM.nextInt(sections.length)];
    }

    /** 取前 GROUP_SIZE 首（官方列表已按服务端顺序排好） */
    private List<SongRef> group(List<SongRef> all) {
        return all.size() <= GROUP_SIZE ? all : new ArrayList<>(all.subList(0, GROUP_SIZE));
    }

    /** Cookie 通道：今日推荐（music.ai_track_daily_svr / get_daily_track）随机起点取 GROUP_SIZE 首 */
    private List<SongRef> pickFromDaily(String cookie) throws Exception {
        String data = "{\"everyday\":{\"module\":\"music.ai_track_daily_svr\",\"method\":\"get_daily_track\","
                + "\"param\":{\"async\":1,\"cmd\":0,\"page\":0}},"
                + "\"comm\":{\"uin\":" + extractUin(cookie) + ",\"format\":\"json\",\"ct\":24,\"cv\":0}}";
        HttpRequest req = HttpRequest.newBuilder(
                URI.create(VKEY_URL + "?data=" + URLEncoder.encode(data, StandardCharsets.UTF_8)))
                .timeout(Duration.ofSeconds(15))
                .header("Referer", REFERER).header("User-Agent", UA).header("Cookie", cookie)
                .GET().build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        JsonNode tracks = mapper.readTree(resp.body()).path("everyday").path("data").path("tracks");
        List<SongRef> all = new ArrayList<>();
        for (JsonNode t : tracks) {
            String mid = t.path("mid").asText("");
            String name = t.path("name").asText("");
            String singer = t.path("singer").isArray() && !t.path("singer").isEmpty()
                    ? t.path("singer").get(0).path("name").asText("") : "";
            if (!mid.isBlank() && !name.isBlank()) {
                all.add(new SongRef(mid, name, singer, t.path("interval").asInt(0)));
            }
        }
        return randomGroup(all);
    }

    /** Cookie 通道：推荐歌单（get_new_hot_recommend 随机挑一个歌单，再取歌单内歌曲） */
    private List<SongRef> pickFromPlaylist(String cookie) throws Exception {
        String data = "{\"playlist\":{\"module\":\"playlist.HotRecommendServer\",\"method\":\"get_new_hot_recommend\","
                + "\"param\":{\"page\":0}},"
                + "\"comm\":{\"uin\":" + extractUin(cookie) + ",\"format\":\"json\",\"ct\":24,\"cv\":0}}";
        HttpRequest req = HttpRequest.newBuilder(
                URI.create(VKEY_URL + "?data=" + URLEncoder.encode(data, StandardCharsets.UTF_8)))
                .timeout(Duration.ofSeconds(15))
                .header("Referer", REFERER).header("User-Agent", UA).header("Cookie", cookie)
                .GET().build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        JsonNode grids = mapper.readTree(resp.body()).path("playlist").path("data").path("grids");
        List<JsonNode> playlists = new ArrayList<>();
        for (JsonNode g : grids) {
            if (g.path("id").asLong() > 0) {
                playlists.add(g);
            }
        }
        if (playlists.isEmpty()) {
            return List.of();
        }
        JsonNode picked = playlists.get(RANDOM.nextInt(playlists.size()));
        long dissid = picked.path("id").asLong();
        String detailUrl = "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?disstid="
                + dissid + "&format=json&type=1&json=1&utf8=1&onlysong=0&new_format=1&nosign=1";
        HttpRequest detailReq = HttpRequest.newBuilder(URI.create(detailUrl))
                .timeout(Duration.ofSeconds(20))
                .header("Referer", REFERER).header("User-Agent", UA).header("Cookie", cookie)
                .GET().build();
        HttpResponse<String> detailResp = http.send(detailReq, HttpResponse.BodyHandlers.ofString());
        JsonNode songlist = mapper.readTree(detailResp.body()).path("cdlist").get(0).path("songlist");
        List<SongRef> all = new ArrayList<>();
        for (JsonNode s : songlist) {
            String mid = s.path("mid").asText("");
            String name = s.path("name").asText("");
            String singer = s.path("singer").isArray() && !s.path("singer").isEmpty()
                    ? s.path("singer").get(0).path("name").asText("") : "";
            if (!mid.isBlank() && !name.isBlank()) {
                all.add(new SongRef(mid, name, singer, s.path("interval").asInt(0)));
            }
        }
        if (all.isEmpty()) {
            return List.of();
        }
        return randomGroup(all);
    }

    /** 从列表中随机起点取 GROUP_SIZE 首 */
    private List<SongRef> randomGroup(List<SongRef> all) {
        if (all.size() <= GROUP_SIZE) {
            return all;
        }
        int start = RANDOM.nextInt(all.size() - GROUP_SIZE + 1);
        return new ArrayList<>(all.subList(start, start + GROUP_SIZE));
    }

    // ==================== 直链与 m3u 与调起 ====================

    /**
     * vkey 接口：用登录 cookie 拿指定歌曲的播放直链（purl）。
     * 注意：musicu.fcg 只接受 GET（data 走 query 参数），POST 返回 500001（实测）。
     * filename 非空时按音质前缀请求（M500=128k mp3 等，需绿钻），拿不到时调用方回退重试。
     */
    private String fetchPurl(String songmid, String cookie, String filename)
            throws IOException, InterruptedException {
        String fmParam = filename == null || filename.isBlank()
                ? ""
                : ",\"filename\":[\"" + filename + "\"]";
        String data = "{\"req_0\":{\"module\":\"vkey.GetVkeyServer\",\"method\":\"CgiGetVkey\","
                + "\"param\":{\"guid\":\"" + GUID + "\",\"songmid\":[\"" + songmid
                + "\"],\"songtype\":[0],\"uin\":\"" + extractUin(cookie)
                + "\",\"loginflag\":" + (cookie.isBlank() ? 0 : 1) + ",\"platform\":\"20\""
                + fmParam + "}},"
                + "\"comm\":{\"uin\":" + extractUin(cookie) + ",\"format\":\"json\",\"ct\":24,\"cv\":0}}";
        URI uri = URI.create(VKEY_URL + "?data=" + URLEncoder.encode(data, StandardCharsets.UTF_8));
        HttpRequest.Builder b = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(15))
                .header("Referer", REFERER).header("User-Agent", UA);
        if (!cookie.isBlank()) {
            b.header("Cookie", cookie);
        }
        HttpResponse<String> resp = http.send(b.GET().build(), HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("vkey HTTP " + resp.statusCode());
        }
        JsonNode root = mapper.readTree(resp.body());
        if (root.path("code").asInt(0) != 0) {
            throw new IOException("vkey 接口错误 code=" + root.path("code").asInt()
                    + "（接口变更或请求被拒）");
        }
        JsonNode midurlinfo = root.path("req_0").path("data").path("midurlinfo");
        String purl = midurlinfo.isArray() && !midurlinfo.isEmpty()
                ? midurlinfo.get(0).path("purl").asText("") : "";
        if (purl.isBlank()) {
            return null;
        }
        String sip = root.path("req_0").path("data").path("sip").isArray()
                && !root.path("req_0").path("data").path("sip").isEmpty()
                ? root.path("req_0").path("data").path("sip").get(0).asText("")
                : "http://ws.stream.qqmusic.qq.com/";
        return sip + purl;
    }

    /**
     * 一组 mid 换直链。standard 音质走单次批量请求（songmid 数组一次拿全）；
     * 高级音质逐首请求（带 filename 前缀），拿不到的自动回退 standard 单首重试。
     */
    private Map<String, String> fetchUrls(List<String> mids, String cookie, String quality) {
        Map<String, String> urls = new LinkedHashMap<>();
        String prefix = QUALITY_PREFIX.get(quality);
        String ext = QUALITY_EXT.get(quality);
        try {
            if (prefix == null) {
                // standard：单次批量请求（免费歌全有 purl，VIP 空）
                urls.putAll(fetchBatchPurls(mids, cookie));
            } else {
                for (String mid : mids) {
                    String purl = fetchPurl(mid, cookie, prefix + mid + mid + "." + ext);
                    if (purl == null || purl.isBlank()) {
                        log.info("quality {} unavailable for {}, fallback standard", quality, mid);
                        purl = fetchPurl(mid, cookie, null);
                    }
                    if (purl != null && !purl.isBlank()) {
                        urls.put(mid, purl);
                    }
                }
            }
        } catch (Exception e) {
            log.warn("fetchUrls failed: {}", e.getMessage());
        }
        return urls;
    }

    /** 批量 vkey：songmid 数组一次请求（实测 code=0，免费歌有 purl，VIP 空） */
    private Map<String, String> fetchBatchPurls(List<String> mids, String cookie)
            throws IOException, InterruptedException {
        StringBuilder midsJson = new StringBuilder();
        StringBuilder typesJson = new StringBuilder();
        for (int i = 0; i < mids.size(); i++) {
            if (i > 0) {
                midsJson.append(',');
                typesJson.append(',');
            }
            midsJson.append('"').append(mids.get(i)).append('"');
            typesJson.append('0');
        }
        String data = "{\"req_0\":{\"module\":\"vkey.GetVkeyServer\",\"method\":\"CgiGetVkey\","
                + "\"param\":{\"guid\":\"" + GUID + "\",\"songmid\":[" + midsJson
                + "],\"songtype\":[" + typesJson + "],\"uin\":\"" + extractUin(cookie)
                + "\",\"loginflag\":" + (cookie.isBlank() ? 0 : 1) + ",\"platform\":\"20\"}},"
                + "\"comm\":{\"uin\":" + extractUin(cookie) + ",\"format\":\"json\",\"ct\":24,\"cv\":0}}";
        URI uri = URI.create(VKEY_URL + "?data=" + URLEncoder.encode(data, StandardCharsets.UTF_8));
        HttpRequest.Builder b = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(20))
                .header("Referer", REFERER).header("User-Agent", UA);
        if (!cookie.isBlank()) {
            b.header("Cookie", cookie);
        }
        HttpResponse<String> resp = http.send(b.GET().build(), HttpResponse.BodyHandlers.ofString());
        JsonNode root = mapper.readTree(resp.body());
        if (root.path("code").asInt(0) != 0) {
            throw new IOException("vkey 接口错误 code=" + root.path("code").asInt());
        }
        String sip = root.path("req_0").path("data").path("sip").isArray()
                && !root.path("req_0").path("data").path("sip").isEmpty()
                ? root.path("req_0").path("data").path("sip").get(0).asText("")
                : "http://ws.stream.qqmusic.qq.com/";
        Map<String, String> urls = new LinkedHashMap<>();
        JsonNode infos = root.path("req_0").path("data").path("midurlinfo");
        for (JsonNode info : infos) {
            String purl = info.path("purl").asText("");
            String mid = info.path("songmid").asText("");
            if (!purl.isBlank() && !mid.isBlank()) {
                urls.put(mid, sip + purl);
            }
        }
        return urls;
    }

    /** 生成 m3u 播放列表（#EXTINF 带歌名 → PotPlayer 窗口标题即显示歌名；URL 行直链流播） */
    private Path writeM3u(List<SongRef> songs, Map<String, String> urls) throws IOException {
        Files.createDirectories(playlistDir);
        cleanupPlaylists();
        StringBuilder sb = new StringBuilder("#EXTM3U\n");
        for (SongRef s : songs) {
            String url = urls.get(s.mid());
            if (url == null) {
                continue;
            }
            sb.append("#EXTINF:").append(s.interval() > 0 ? s.interval() : -1).append(',')
                    .append(s.name()).append('\n')
                    .append(url).append('\n');
        }
        Path m3u = playlistDir.resolve("music-" + System.currentTimeMillis() + ".m3u");
        Files.writeString(m3u, sb.toString(), StandardCharsets.UTF_8);
        return m3u;
    }

    /** 调起 PotPlayer 播放 m3u（非阻塞，不等待进程退出；不存在时返回错误文案，成功返回 null） */
    private String launchPotPlayer(Path m3u) throws IOException {
        if (!Files.exists(Path.of(potplayerExe))) {
            return "未找到 PotPlayer（" + potplayerExe + "）。请安装 PotPlayer 或配置 "
                    + "markagent.qqmusic.potplayer-path。";
        }
        new ProcessBuilder(potplayerExe, m3u.toString())
                .redirectErrorStream(true).start();
        return null;
    }

    /** 清理历史 m3u（保留最近 10 个，即用即弃） */
    private void cleanupPlaylists() {
        try (var files = Files.list(playlistDir)) {
            List<Path> all = files.filter(f -> f.getFileName().toString().startsWith("music-"))
                    .sorted((a, b) -> Long.compare(b.toFile().lastModified(), a.toFile().lastModified()))
                    .toList();
            for (int i = 10; i < all.size(); i++) {
                Files.deleteIfExists(all.get(i));
            }
        } catch (IOException ignored) {
            // 清理失败不影响播放
        }
    }

    /** 标题：优先「歌名 - 歌手」；缺省用 songmid（避免显示编码文件名） */
    private String buildTitle(String songmid, String name, String singer) {
        if (name != null && !name.isBlank()) {
            return singer == null || singer.isBlank() ? name : name + " - " + singer;
        }
        return songmid;
    }

    /** 读登录 cookie：支持 classpath: 前缀；只保留 ASCII 字符（实测含损坏 GBK 字节会导致 CDN 403） */
    private String loadCookie() throws IOException {
        if (cookieLocation == null) {
            return "";
        }
        String raw;
        if (cookieLocation.startsWith("classpath:")) {
            String resource = cookieLocation.substring("classpath:".length());
            try (var in = getClass().getClassLoader().getResourceAsStream(resource)) {
                if (in == null) {
                    return "";
                }
                raw = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            }
        } else {
            Path file = Path.of(cookieLocation);
            if (!Files.exists(file)) {
                return "";
            }
            raw = Files.readString(file, StandardCharsets.UTF_8);
        }
        StringBuilder sb = new StringBuilder();
        for (char c : raw.toCharArray()) {
            if (c < 128) {
                sb.append(c);
            }
        }
        return sb.toString().trim();
    }

    /** 从 cookie 中解析 uin（找不到时回退 0=游客，VIP 歌拿不到直链） */
    private String extractUin(String cookie) {
        for (String part : cookie.split(";")) {
            String p = part.trim();
            if (p.startsWith("uin=")) {
                String v = p.substring(4).trim();
                if (!v.isBlank()) {
                    return v;
                }
            }
        }
        return "0";
    }
}
