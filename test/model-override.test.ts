import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fetch } from "openai/core";
import { createOpenAICompatibleClient } from "../src/model/providers/openai-compatible.js";

/** 经 SDK 原生 fetch 选项注入 stub，离线捕获请求体里的 model */
async function captureRequestModel(
    options: Omit<Parameters<typeof createOpenAICompatibleClient>[0], "fetch">,
): Promise<string> {
    let capturedBody: { model?: string } = {};
    // SDK 以 this.fetch.call(...) 调用，必须用普通函数（箭头函数没有 .call）
    const stubFetch = async function (_url: unknown, init?: { body?: string }) {
        capturedBody = JSON.parse(init?.body ?? "{}");
        return new Response(
            JSON.stringify({
                id: "chatcmpl-test",
                object: "chat.completion",
                created: 0,
                model: capturedBody.model,
                choices: [
                    {
                        index: 0,
                        message: { role: "assistant", content: "ok" },
                        finish_reason: "stop",
                    },
                ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
        );
    };
    const client = createOpenAICompatibleClient({
        ...options,
        fetch: stubFetch as unknown as Fetch,
    });
    await client.generate([{ role: "user", content: "hi" }]);
    return capturedBody.model ?? "";
}

const baseConfig = {
    MODEL_API_KEY: "sk-test",
    MODEL_BASE_URL: "https://example.com/v1",
    MODEL_NAME: "main-model",
};

test("provider: options.model 覆盖生效（VISION_MODEL / CLI --model 依赖此行为）", async () => {
    const model = await captureRequestModel({
        model: "vision-model",
        config: baseConfig,
    });
    assert.equal(model, "vision-model");
});

test("provider: 无覆盖时用 MODEL_NAME", async () => {
    const model = await captureRequestModel({ config: baseConfig });
    assert.equal(model, "main-model");
});

test("provider: 无覆盖且无 MODEL_NAME 时兜底 gpt-4o-mini", async () => {
    const model = await captureRequestModel({
        config: { MODEL_API_KEY: "sk-test", MODEL_BASE_URL: "https://example.com/v1" },
    });
    assert.equal(model, "gpt-4o-mini");
});
