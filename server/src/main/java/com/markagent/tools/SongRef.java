package com.markagent.tools;

/**
 * 曲目引用：mid + 展示信息。官方 skill 接口与 Cookie 板块接口均归一为此结构，
 * 供 MusicPlayerTool 换取播放直链（官方接口无 interval，置 0 即可）。
 *
 * @param mid      songMid（vkey 换直链的唯一标识）
 * @param name     歌名
 * @param singer   歌手（多人用 / 分隔）
 * @param interval 时长秒（官方接口不返回，为 0 时 m3u 用 -1）
 */
public record SongRef(String mid, String name, String singer, int interval) {

    public String displayName() {
        return singer == null || singer.isBlank() ? name : name + " - " + singer;
    }
}
