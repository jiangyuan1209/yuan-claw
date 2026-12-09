import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { loadMcpTools } from "../src/tools/mcp/mcp-client.js";
import { userSettingsSchema } from "../src/config/load-config.js";

/** 最小 streamable-http MCP stub：记录每次请求头，按 method 回 JSON-RPC。 */
function startStubMcp(): Promise<{
    url: string;
    seen: { method?: string; headers: http.IncomingHttpHeaders }[];
    close: () => Promise<void>;
}> {
    const seen: { method?: string; headers: http.IncomingHttpHeaders }[] = [];
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            if (req.method !== "POST") {
                res.statusCode = 405;
                res.end();
                return;
            }
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                const msg = JSON.parse(raw);
                seen.push({ method: msg.method, headers: req.headers });
                if (msg.id === undefined) {
                    res.statusCode = 202;
                    res.end();
                    return;
                }
                const reply = (result: unknown) => {
                    res.setHeader("Content-Type", "application/json");
                    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
                };
                if (msg.method === "initialize") {
                    reply({
                        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
                        capabilities: { tools: {} },
                        serverInfo: { name: "stub", version: "0" },
                    });
                } else if (msg.method === "tools/list") {
                    reply({
                        tools: [{
                            name: "kb_search",
                            description: "检索知识库",
                            inputSchema: {
                                type: "object",
                                properties: { query: { type: "string" } },
                                required: ["query"],
                            },
                        }],
                    });
                } else if (msg.method === "tools/call") {
                    reply({ content: [{ type: "text", text: "ok" }], isError: false });
                } else {
                    reply({});
                }
            });
        });
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("no port");
            resolve({
                url: `http://127.0.0.1:${addr.port}/mcp`,
                seen,
                close: () => new Promise((r) => server.close(() => r())),
            });
        });
    });
}

test("MCP streamable-http：headers 随 initialize/tools/list/tools/call 发送", async () => {
    const stub = await startStubMcp();
    try {
        const conn = await loadMcpTools([{
            name: "kb",
            url: stub.url,
            transport: "streamable-http",
            headers: { "X-Internal-Token": "tok-1", "X-Kb-User-Id": "u1" },
        }]);
        try {
            assert.equal(conn.tools.length, 1);
            assert.equal(conn.tools[0].name, "kb_search");
            const result = await conn.tools[0].execute({ query: "q" });
            assert.equal(result.success, true);
            assert.ok(stub.seen.length >= 3);
            for (const entry of stub.seen) {
                assert.equal(entry.headers["x-internal-token"], "tok-1");
                assert.equal(entry.headers["x-kb-user-id"], "u1");
            }
            assert.ok(stub.seen.some((e) => e.method === "tools/call"));
        } finally {
            await conn.close();
        }
    } finally {
        await stub.close();
    }
});

test("MCP 未配置 headers：不带鉴权头也能连接（向后兼容）", async () => {
    const stub = await startStubMcp();
    try {
        const conn = await loadMcpTools([{ name: "kb", url: stub.url, transport: "streamable-http" }]);
        try {
            assert.equal(conn.tools.length, 1);
            assert.ok(stub.seen.every((e) => e.headers["x-internal-token"] === undefined));
        } finally {
            await conn.close();
        }
    } finally {
        await stub.close();
    }
});

test("settings schema：MCP_SERVERS 接受 headers record，拒绝非字符串值", () => {
    const ok = userSettingsSchema.parse({
        MCP_SERVERS: [{
            name: "kb",
            url: "http://127.0.0.1:8080/api/internal/kb/mcp",
            transport: "streamable-http",
            headers: { "X-Internal-Token": "t" },
        }],
    });
    assert.deepEqual(ok.MCP_SERVERS?.[0].headers, { "X-Internal-Token": "t" });

    assert.throws(() => userSettingsSchema.parse({
        MCP_SERVERS: [{ name: "kb", url: "http://x", headers: { A: 1 } }],
    }));
});