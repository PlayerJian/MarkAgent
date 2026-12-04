package com.markagent.config;

import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * 静态资源与 SPA 托管（M8）。
 * <ul>
 *   <li>classpath:/static/ 为 Boot 默认静态位置（web/dist 经 maven-resources-plugin
 *       在 process-resources 阶段拷入 target/classes/static，jar 内自带前端）</li>
 *   <li>markagent.web.static-locations 配非默认值（如 file:../web/dist/）时在此注册，
 *       支持前端独立部署 / 开发态直读产物</li>
 * </ul>
 */
@Configuration
public class WebConfig implements WebMvcConfigurer {

    private final MarkAgentProperties properties;

    public WebConfig(MarkAgentProperties properties) {
        this.properties = properties;
    }

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        String location = properties.web().staticLocations();
        if (location != null && !location.isBlank() && !"classpath:/static/".equals(location)) {
            registry.addResourceHandler("/**")
                    .addResourceLocations(location)
                    .setCachePeriod(3600);
        }
        // 本地唤醒词检测资源（sherpa-onnx wasm + ASR 模型，~100MB）：磁盘目录托管，
        // 不进 jar（前端 /wake/** 直取；dev 态经 vite 代理到本端点）。
        // 注意 Windows 路径必须走 Path.toUri()（否则 file:D:\... 反斜杠破坏 URI）
        java.nio.file.Path wakeDir = resolveWakeAssetsDir(properties.wake().assetsDir());
        org.slf4j.LoggerFactory.getLogger(WebConfig.class)
                .info("唤醒资源目录: {}", wakeDir);
        registry.addResourceHandler("/wake/**")
                .addResourceLocations(wakeDir.toUri().toString())
                .setCachePeriod(86400);
    }

    /** 唤醒资源目录候选解析：jar 从仓库根启动 → ./wake-assets；mvn -pl server 模块目录启动 → ../wake-assets */
    private static java.nio.file.Path resolveWakeAssetsDir(String assetsDir) {
        java.nio.file.Path direct = java.nio.file.Paths.get(assetsDir).toAbsolutePath().normalize();
        if (java.nio.file.Files.isDirectory(direct)) {
            return direct;
        }
        java.nio.file.Path parent = java.nio.file.Paths.get("..", assetsDir).toAbsolutePath().normalize();
        if (java.nio.file.Files.isDirectory(parent)) {
            return parent;
        }
        return direct;
    }
}
