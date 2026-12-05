import { z } from "zod";
import type { Tool, ToolResult } from "../types.js";

type KbSearchOptions = {
    /** 检索服务地址（云上指向编排器的按用户代理端点） */
    searchUrl: string;
    /** 内部鉴权令牌（云上为按用户派生的 HMAC，只能检索本人知识库） */
    token: string;
};

/**
 * 云端知识库检索。配置了 KB_SEARCH_URL + KB_INTERNAL_TOKEN 才启用，
 * 本地 CLI 不配置即不存在此工具，行为不变。
 */
export function createKbSearchTool(options: KbSearchOptions): Tool {
    return {
        name: "kb_search",
        description:
            "Search the user's personal cloud knowledge base and return the most relevant document snippets. " +
            "Use it when the question involves the user's private notes, documents or domain knowledge " +
            "that may not be answerable from general knowledge or workspace files.",
        inputSchema: z.object({
            query: z.string().describe("检索问题或关键词"),
            topK: z.number().int().min(1).max(20).optional()
                .describe("返回片段数量，缺省 5"),
        }),
        riskLevel: "safe",
        async execute(args): Promise<ToolResult> {
            const query = typeof args.query === "string" ? args.query.trim() : "";
            if (!query) {
                return { success: false, error: "query 不能为空" };
            }
            const topK = typeof args.topK === "number" ? args.topK : 5;
            try {
                const res = await fetch(options.searchUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "X-Internal-Token": options.token,
                    },
                    body: JSON.stringify({ query, topK }),
                    signal: AbortSignal.timeout(30_000),
                });
                if (!res.ok) {
                    const body = await res.text().catch(() => "");
                    return {
                        success: false,
                        error: `知识库检索失败 (HTTP ${res.status}): ${body.slice(0, 300)}`,
                    };
                }
                const data = await res.json();
                return { success: true, output: data };
            } catch (err) {
                return {
                    success: false,
                    error: `知识库检索请求异常: ${err instanceof Error ? err.message : String(err)}`,
                };
            }
        },
    };
}