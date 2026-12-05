import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createKbSearchTool } from "../src/tools/kb/kb-search.js";
import { createToolRegistry } from "../src/tools/registry.js";

function startStubServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("no port");
            resolve({
                url: `http://127.0.0.1:${addr.port}/kb-search`,
                close: () => new Promise((r) => server.close(() => r())),
            });
        });
    });
}

test("kb_search 发送 query/topK 与令牌，透传检索结果", async () => {
    let received: { token?: string; body?: Record<string, unknown> } = {};
    const stub = await startStubServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            received = {
                token: req.headers["x-internal-token"] as string,
                body: JSON.parse(raw),
            };
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ results: [{ content: "片段A", score: 0.9 }] }));
        });
    });
    try {
        const tool = createKbSearchTool({ searchUrl: stub.url, token: "t-123" });
        const result = await tool.execute({ query: "什么是向量检索", topK: 3 });
        assert.equal(result.success, true);
        assert.deepEqual(result.success && result.output, { results: [{ content: "片段A", score: 0.9 }] });
        assert.equal(received.token, "t-123");
        assert.deepEqual(received.body, { query: "什么是向量检索", topK: 3 });
    } finally {
        await stub.close();
    }
});

test("kb_search 缺省 topK=5，空 query 报错", async () => {
    let body: Record<string, unknown> = {};
    const stub = await startStubServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            body = JSON.parse(raw);
            res.end(JSON.stringify({ results: [] }));
        });
    });
    try {
        const tool = createKbSearchTool({ searchUrl: stub.url, token: "t" });
        await tool.execute({ query: "q" });
        assert.equal(body.topK, 5);
        const empty = await tool.execute({ query: "  " });
        assert.equal(empty.success, false);
    } finally {
        await stub.close();
    }
});

test("kb_search 上游非 200 返回失败与状态码", async () => {
    const stub = await startStubServer((_req, res) => {
        res.statusCode = 403;
        res.end("forbidden");
    });
    try {
        const tool = createKbSearchTool({ searchUrl: stub.url, token: "bad" });
        const result = await tool.execute({ query: "q" });
        assert.equal(result.success, false);
        assert.match(!result.success ? result.error : "", /403/);
    } finally {
        await stub.close();
    }
});

test("registry：未配置 KB 不注册 kb_search，配置后注册", () => {
    const without = createToolRegistry({ workspaceRoot: process.cwd(), config: {} });
    assert.equal(without.has("kb_search"), false);

    const withKb = createToolRegistry({
        workspaceRoot: process.cwd(),
        config: { KB_SEARCH_URL: "http://127.0.0.1:1/x", KB_INTERNAL_TOKEN: "t" },
    });
    assert.equal(withKb.has("kb_search"), true);

    const half = createToolRegistry({
        workspaceRoot: process.cwd(),
        config: { KB_SEARCH_URL: "http://127.0.0.1:1/x" },
    });
    assert.equal(half.has("kb_search"), false);
});