import fs from "node:fs/promises";
import { z } from "zod";
import { getUserSettingsPath } from "./config-path.js";

/**
 * 单个 MCP 服务端的连接配置。
 *
 * - name: 仅用于日志展示，标识这是哪个 MCP 服务。
 * - url: MCP 服务端地址。SSE 传输通常以 /sse 结尾（如 Spring AI MCP: http://localhost:8086/sse）。
 * - transport: 传输协议，缺省为 "sse"。新版 MCP 服务端可用 "streamable-http"。
 * - headers: 可选请求头（如鉴权令牌），随 MCP 的 POST 消息发送；
 *   SSE 的 GET 建立流不支持自定义头，需鉴权的服务请用 streamable-http。
 */
const mcpServerSchema = z.object({
    name: z.string(),
    url: z.string(),
    transport: z.enum(["sse", "streamable-http"]).optional(),
    headers: z.record(z.string()).optional(),
});

export type McpServerConfig = z.infer<typeof mcpServerSchema>;

const userSettingsSchema = z.object({
    MODEL_API_KEY: z.string().optional(),
    MODEL_BASE_URL: z.string().optional(),
    MODEL_NAME: z.string().optional(),

    BAIDU_API_KEY: z.string().optional(),
    BAIDU_API_URL: z.string().optional(),

    /** 视觉模型名称，用于图片 OCR 文字识别，缺省为 qwen-vl-plus */
    VISION_MODEL: z.string().optional(),

    /** 语音识别（STT）使用的 DashScope 实时 ASR 模型名，缺省为 fun-asr-realtime */
    STT_MODEL: z.string().optional(),

    /**
     * 要接入的 MCP 服务端列表。启动时会连接这些服务端、拉取其工具清单，
     * 并把每个远程工具包装成本地 Tool 注册进 Agent 的工具表。
     * 未配置或为空数组时，不接入任何 MCP 服务。
     */
    MCP_SERVERS: z.array(mcpServerSchema).optional(),

    /** 云端知识库检索端点（云上由编排器注入，本地不配置则无 kb_search 工具） */
    KB_SEARCH_URL: z.string().optional(),
    /** 知识库检索内部令牌（云上为按用户派生的 HMAC） */
    KB_INTERNAL_TOKEN: z.string().optional(),
});

export type AppConfig = z.infer<typeof userSettingsSchema>;

export { userSettingsSchema };

/** 密钥的掩码展示：只保留前 3 位与后 4 位，短密钥全部掩去 */
export function maskSecret(value: string | undefined): string {
    if (!value) return "";
    if (value.length <= 8) return "****";
    return `${value.slice(0, 3)}****${value.slice(-4)}`;
}

/**
 * 合并配置补丁：密钥字段留空表示「保持原值」，其余字段以补丁为准。
 * 前端密钥输入框默认掩码/留空，避免把展示用的掩码当成新密钥写回文件。
 */
export function mergeAppConfig(current: AppConfig, patch: AppConfig): AppConfig {
    return {
        ...current,
        ...patch,
        MODEL_API_KEY: patch.MODEL_API_KEY || current.MODEL_API_KEY,
        BAIDU_API_KEY: patch.BAIDU_API_KEY || current.BAIDU_API_KEY,
    };
}

async function readRawSettings(settingsPath: string): Promise<Record<string, unknown>> {
    try {
        const raw = await fs.readFile(settingsPath, "utf-8");
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/**
 * 把配置写回 settings.json。
 *
 * 文件里可能存在 schema 之外的字段（如旧版本默认配置留下的 OPENAI_*），
 * zod parse 会把它们过滤掉，因此以原始文件内容为基础合并后再写回，避免丢字段。
 */
export async function saveAppConfig(
    next: AppConfig,
    settingsPath: string = getUserSettingsPath(),
): Promise<void> {
    const raw = await readRawSettings(settingsPath);
    await fs.writeFile(
        settingsPath,
        JSON.stringify({ ...raw, ...next }, null, 2) + "\n",
        "utf-8",
    );
}

async function loadSettingsFile(): Promise<AppConfig> {
    const settingsPath = getUserSettingsPath();

    try {
        const raw = await fs.readFile(settingsPath, "utf-8");
        const json = JSON.parse(raw);
        return userSettingsSchema.parse(json);
    } catch {
        return {};
    }
}

export async function loadAppConfig(): Promise<AppConfig> {
    return await loadSettingsFile();
}