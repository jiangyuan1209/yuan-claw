/**
 * SessionStore 的离线单测，重点覆盖 sessionId 的路径穿越边界。
 *
 * sessionId 来自 WebSocket 查询参数与 REST 路由参数，是外部输入；
 * 存储层会把它拼成 `<historyDir>/<id>.json`，因此必须保证非法 id
 * 既不能读出目录外的文件，也不能在目录外创建/删除文件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SessionStore, isValidSessionId } from "../src/memory/session-store.js";

async function makeStore() {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "yuan-claw-session-"));
    const baseDir = path.join(parent, "history");
    return { parent, baseDir, store: new SessionStore({ baseDir }) };
}

test("isValidSessionId：只接受单段安全文件名", () => {
    for (const ok of [
        crypto.randomUUID(),
        "abc",
        "a-b_c.1",
        "0",
    ]) {
        assert.equal(isValidSessionId(ok), true, `${ok} 应合法`);
    }

    for (const bad of [
        "",
        ".",
        "..",
        "../escape",
        "..\\escape",
        "a/b",
        "a\\b",
        "-leading",
        ".hidden",
        "with space",
        "nul\0byte",
        "x".repeat(129),
        undefined,
        null,
        42,
    ]) {
        assert.equal(isValidSessionId(bad), false, `${String(bad)} 应非法`);
    }
});

test("save / load / delete：合法 id 正常往返", async () => {
    const { store, baseDir } = await makeStore();
    const id = crypto.randomUUID();

    await store.save(id, [{ role: "user", content: "hello" }], "ws-1");
    const loaded = await store.load(id);
    assert.equal(loaded?.sessionId, id);
    assert.equal(loaded?.workspaceId, "ws-1");
    assert.equal(loaded?.messages.length, 1);

    const filePath = path.join(baseDir, `${id}.json`);
    assert.equal(
        JSON.parse(await fs.readFile(filePath, "utf8")).messages[0].content,
        "hello",
    );

    await store.delete(id);
    assert.equal(await store.load(id), null);
});

test("save：非法 id 抛错且不会在历史目录外落盘", async () => {
    const { parent, store } = await makeStore();
    const outside = path.join(parent, "escaped.json");

    await assert.rejects(
        store.save("../escaped", [{ role: "user", content: "x" }]),
        /Invalid session id/,
    );
    await assert.rejects(
        store.save("../../escaped", [{ role: "user", content: "x" }]),
        /Invalid session id/,
    );

    await assert.rejects(fs.access(outside));
});

test("load：非法 id 一律当作不存在，不读取目录外文件", async () => {
    const { parent, store } = await makeStore();
    const outside = path.join(parent, "secret.json");
    await fs.writeFile(
        outside,
        JSON.stringify({ sessionId: "secret", messages: [] }),
        "utf8",
    );

    assert.equal(await store.load("../secret"), null);
    assert.equal(await store.load("..%2Fsecret"), null);
});

test("delete：非法 id 不会删除目录外的文件", async () => {
    const { parent, store } = await makeStore();
    const victim = path.join(parent, "victim.json");
    await fs.writeFile(victim, "{}", "utf8");

    await store.delete("../victim");
    await store.delete("../victim");

    assert.equal(await fs.readFile(victim, "utf8"), "{}");
});

test("createSession：非法 id 不创建空会话文件", async () => {
    const { store } = await makeStore();

    await assert.rejects(store.createSession("../bad", "ws-1"), /Invalid session id/);
    assert.equal(await store.load("../bad"), null);
});

test("mode：创建时确定并随保存持久化，direct 会话无需工作区", async () => {
    const { store } = await makeStore();

    const directId = crypto.randomUUID();
    await store.createSession(directId, undefined, "direct");
    const direct = await store.load(directId);
    assert.equal(direct?.mode, "direct");
    assert.equal(direct?.workspaceId, undefined);

    // 后续保存（消息落盘）必须带上 mode，否则会被覆盖丢失
    await store.save(directId, [{ role: "user", content: "hi" }], undefined, "direct");
    assert.equal((await store.load(directId))?.mode, "direct");

    const agentId = crypto.randomUUID();
    await store.createSession(agentId, "ws-1", "agent");
    const agent = await store.load(agentId);
    assert.equal(agent?.mode, "agent");
    assert.equal(agent?.workspaceId, "ws-1");

    // 旧版本会话没有 mode 字段，加载后为 undefined（调用方按 agent 处理）
    const legacyId = crypto.randomUUID();
    await store.save(legacyId, [{ role: "user", content: "old" }], "ws-1");
    assert.equal((await store.load(legacyId))?.mode, undefined);

    const meta = await store.listSessionsWithMeta();
    assert.equal(meta.find((m) => m.sessionId === directId)?.mode, "direct");
    assert.equal(meta.find((m) => m.sessionId === agentId)?.mode, "agent");
});

test("清空历史：空记录仍保留 mode 与工作区归属，重连后可解析", async () => {
    const { store } = await makeStore();

    // agent 会话：清空后磁盘记录必须还在且带 workspaceId/mode，
    // 否则刷新重连会落到无归属的裸会话上，后续发消息被拒
    const agentId = crypto.randomUUID();
    await store.createSession(agentId, "ws-1", "agent");
    await store.save(agentId, [{ role: "user", content: "hi" }], "ws-1", "agent");
    await store.save(agentId, [], "ws-1", "agent");

    const cleared = await store.load(agentId);
    assert.notEqual(cleared, null);
    assert.equal(cleared?.messages.length, 0);
    assert.equal(cleared?.mode, "agent");
    assert.equal(cleared?.workspaceId, "ws-1");

    // direct 会话同理，无工作区但 mode 必须保留
    const directId = crypto.randomUUID();
    await store.createSession(directId, undefined, "direct");
    await store.save(directId, [{ role: "user", content: "hi" }], undefined, "direct");
    await store.save(directId, [], undefined, "direct");

    const clearedDirect = await store.load(directId);
    assert.notEqual(clearedDirect, null);
    assert.equal(clearedDirect?.messages.length, 0);
    assert.equal(clearedDirect?.mode, "direct");

    const meta = await store.listSessionsWithMeta();
    const agentMeta = meta.find((m) => m.sessionId === agentId);
    assert.equal(agentMeta?.messageCount, 0);
    assert.equal(agentMeta?.preview, "(空对话)");
    assert.equal(agentMeta?.workspaceId, "ws-1");
});

test("save：未传归属字段时继承已有记录，CLI 续写不抹掉 Web 归属", async () => {
    const { store } = await makeStore();

    // 模拟 CLI --session-id 续写 Web 会话：只带消息的 save 不得抹掉 workspaceId/mode
    const agentId = crypto.randomUUID();
    await store.createSession(agentId, "ws-1", "agent");
    await store.save(agentId, [{ role: "user", content: "from cli" }]);
    const agent = await store.load(agentId);
    assert.equal(agent?.workspaceId, "ws-1");
    assert.equal(agent?.mode, "agent");
    assert.equal(agent?.messages.length, 1);

    const directId = crypto.randomUUID();
    await store.createSession(directId, undefined, "direct");
    await store.save(directId, [{ role: "user", content: "from cli" }]);
    assert.equal((await store.load(directId))?.mode, "direct");

    // 显式传入时仍以传入值为准（Web 清空/压缩路径）
    await store.save(agentId, [], "ws-1", "agent");
    assert.equal((await store.load(agentId))?.messages.length, 0);
});

test("save：已有记录损坏时不阻断写入，直接覆盖", async () => {
    const { store, baseDir } = await makeStore();
    const id = crypto.randomUUID();

    await fs.mkdir(baseDir, { recursive: true });
    await fs.writeFile(path.join(baseDir, `${id}.json`), "{broken", "utf8");

    await store.save(id, [{ role: "user", content: "fresh" }], "ws-1", "agent");
    const loaded = await store.load(id);
    assert.equal(loaded?.messages.length, 1);
    assert.equal(loaded?.workspaceId, "ws-1");
    assert.equal(loaded?.mode, "agent");
});
