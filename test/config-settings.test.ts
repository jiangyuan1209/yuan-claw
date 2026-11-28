/**
 * 配置读写（settings.json）的离线测试。
 *
 * 前端设置弹窗依赖三条不变量：
 *   - 密钥掩码只保留首尾少量字符，明文不出服务端
 *   - 合并补丁时密钥留空 = 保持原值，避免把掩码/空串当成新密钥写回
 *   - 写回文件保留 schema 之外的字段（如旧版本的 OPENAI_*），不丢数据
 *
 * 文件读写用临时目录，不触碰真实的 ~/.yuan-claw/settings.json。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
    maskSecret,
    mergeAppConfig,
    saveAppConfig,
    userSettingsSchema,
} from "../src/config/load-config.js";

test("maskSecret：空值/短密钥/长密钥", () => {
    assert.equal(maskSecret(undefined), "");
    assert.equal(maskSecret(""), "");
    assert.equal(maskSecret("short"), "****");
    assert.equal(maskSecret("12345678"), "****");
    assert.equal(maskSecret("sk-1234567890abcd"), "sk-****abcd");
});

test("mergeAppConfig：密钥留空保持原值，填新值覆盖", () => {
    const current = {
        MODEL_API_KEY: "sk-original",
        BAIDU_API_KEY: "baidu-original",
        MODEL_NAME: "old-model",
    };

    // 留空（前端不发送或发空串）→ 保持
    assert.equal(mergeAppConfig(current, {}).MODEL_API_KEY, "sk-original");
    assert.equal(mergeAppConfig(current, { MODEL_API_KEY: "" }).MODEL_API_KEY, "sk-original");
    assert.equal(mergeAppConfig(current, { BAIDU_API_KEY: "" }).BAIDU_API_KEY, "baidu-original");

    // 填新值 → 覆盖；其余字段以补丁为准
    const merged = mergeAppConfig(current, {
        MODEL_API_KEY: "sk-new",
        MODEL_NAME: "new-model",
    });
    assert.equal(merged.MODEL_API_KEY, "sk-new");
    assert.equal(merged.MODEL_NAME, "new-model");
    assert.equal(merged.BAIDU_API_KEY, "baidu-original");
});

test("saveAppConfig：写回保留 schema 之外的字段", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yuan-claw-config-"));
    const settingsPath = path.join(dir, "settings.json");

    // 原始文件含 schema 之外的旧字段
    await fs.writeFile(
        settingsPath,
        JSON.stringify({
            MODEL_API_KEY: "sk-original",
            MODEL_NAME: "old-model",
            OPENAI_API_KEY: "legacy-keep-me",
        }),
        "utf-8",
    );

    await saveAppConfig(
        mergeAppConfig(
            { MODEL_API_KEY: "sk-original", MODEL_NAME: "old-model" },
            { MODEL_NAME: "new-model", MODEL_API_KEY: "" },
        ),
        settingsPath,
    );

    const written = JSON.parse(await fs.readFile(settingsPath, "utf-8"));
    assert.equal(written.MODEL_NAME, "new-model");
    assert.equal(written.MODEL_API_KEY, "sk-original");
    assert.equal(written.OPENAI_API_KEY, "legacy-keep-me");

    await fs.rm(dir, { recursive: true, force: true });
});

test("saveAppConfig：文件不存在时直接创建", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yuan-claw-config-"));
    const settingsPath = path.join(dir, "settings.json");

    await saveAppConfig({ MODEL_NAME: "m" }, settingsPath);
    const written = JSON.parse(await fs.readFile(settingsPath, "utf-8"));
    assert.equal(written.MODEL_NAME, "m");

    await fs.rm(dir, { recursive: true, force: true });
});

test("userSettingsSchema：MCP 配置校验", () => {
    const ok = userSettingsSchema.safeParse({
        MCP_SERVERS: [{ name: "weather", url: "http://localhost:8086/sse", transport: "sse" }],
    });
    assert.equal(ok.success, true);

    // transport 只接受 sse / streamable-http
    const bad = userSettingsSchema.safeParse({
        MCP_SERVERS: [{ name: "x", url: "http://x", transport: "websocket" }],
    });
    assert.equal(bad.success, false);

    // 缺 url 不合法
    const missing = userSettingsSchema.safeParse({ MCP_SERVERS: [{ name: "x" }] });
    assert.equal(missing.success, false);
});