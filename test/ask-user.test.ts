/**
 * ask_user（反问用户多选项）的协议解析与循环挂起契约。
 *
 * 关键行为：
 *   - 循环命中 ask_user 时 await requestUserChoice，答案写回 messages 后继续
 *   - 不受 approvalMode 影响：always-allow 只免确认，不能替用户做选择
 *   - 无回调 / 空答案 → 按「放弃选择」处理，模型自行采用默认方案
 *   - 回调抛错（如 Web 断线超时取消）→ run_error(user_choice) 后抛出，不发 run_end
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseAgentResponse } from "../src/agent/parse-agent-response.js";
import { runLocalAgentLoop } from "../src/agent/run-local-agent-loop.js";
import { buildSystemPrompt } from "../src/agent/build-system-prompt.js";
import type { AgentEvent, EventBus } from "../src/events/event-bus.js";
import type { ChatMessage } from "../src/memory/types.js";

function makeBus(events: AgentEvent[]): EventBus {
    return {
        emit: (e) => events.push(e),
        showProcessing() {},
        hideProcessing() {},
    };
}

function textOf(message: ChatMessage | undefined): string {
    if (!message) return "";
    return typeof message.content === "string"
        ? message.content
        : message.content.map((p) => (p.type === "text" ? p.text : "[图片]")).join("");
}

const PLANNER_RESPONSE = JSON.stringify({
    taskAnalysis: "t",
    selectedSkills: [],
    needsTools: true,
    plan: "p",
});

function wrapModel(
    coordinator: (callIndex: number) => string,
): { generate: (messages: ChatMessage[]) => Promise<string> } {
    let n = 0;
    return {
        async generate(messages: ChatMessage[]): Promise<string> {
            if (textOf(messages[0]).includes("任务规划助手")) return PLANNER_RESPONSE;
            n += 1;
            return coordinator(n);
        },
    };
}

const ASK_USER = JSON.stringify({
    type: "ask_user",
    question: "需要外部资料，如何提供？",
    options: ["手动提供文件", "按通用知识处理", "联网检索"],
});

const FINAL = JSON.stringify({ type: "final", message: "完成了" });

// ── 协议解析 ──────────────────────────────────────────────

test("解析合法的 ask_user 响应", () => {
    const parsed = parseAgentResponse(ASK_USER);
    assert.equal(parsed.type, "ask_user");
    if (parsed.type !== "ask_user") return;
    assert.equal(parsed.question, "需要外部资料，如何提供？");
    assert.deepEqual(parsed.options, ["手动提供文件", "按通用知识处理", "联网检索"]);
});

test("ask_user 缺 question / options 非法时抛出可恢复的解析错误", () => {
    assert.throws(
        () => parseAgentResponse(JSON.stringify({ type: "ask_user", options: ["a"] })),
        /question/,
    );
    assert.throws(
        () => parseAgentResponse(JSON.stringify({ type: "ask_user", question: "q", options: [] })),
        /options/,
    );
    assert.throws(
        () => parseAgentResponse(JSON.stringify({ type: "ask_user", question: "q", options: "a" })),
        /options/,
    );
    assert.throws(
        () => parseAgentResponse(JSON.stringify({ type: "ask_user", question: "q", options: ["a", ""] })),
        /options/,
    );
    assert.throws(
        () =>
            parseAgentResponse(
                JSON.stringify({ type: "ask_user", question: "q", options: Array(9).fill("a") }),
            ),
        /options/,
    );
});

// ── 循环挂起与继续 ────────────────────────────────────────

function run(opts: {
    model: { generate: (messages: ChatMessage[]) => Promise<string> };
    events: AgentEvent[];
    requestUserChoice?: (question: string, options: string[]) => Promise<string>;
    approvalMode?: "ask" | "always-allow";
    onMessagesUpdated?: (messages: ChatMessage[]) => Promise<void>;
}) {
    return runLocalAgentLoop({
        userInput: "测试任务",
        modelClient: opts.model,
        tools: new Map(),
        eventBus: makeBus(opts.events),
        maxSteps: 10,
        previousMessages: [],
        depth: 0,
        approvalMode: opts.approvalMode,
        requestUserChoice: opts.requestUserChoice,
        onMessagesUpdated: opts.onMessagesUpdated,
    });
}

test("ask_user 挂起等待用户选择，答案写回 messages 后继续到 final", async () => {
    const events: AgentEvent[] = [];
    const calls: Array<{ question: string; options: string[] }> = [];
    let lastMessages: ChatMessage[] = [];
    const model = wrapModel((n) => (n === 1 ? ASK_USER : FINAL));

    const result = await run({
        model,
        events,
        requestUserChoice: async (question, options) => {
            calls.push({ question, options });
            return "联网检索";
        },
        onMessagesUpdated: async (messages) => {
            lastMessages = messages;
        },
    });

    assert.equal(result.finalMessage, "完成了");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].question, "需要外部资料，如何提供？");
    assert.deepEqual(calls[0].options, ["手动提供文件", "按通用知识处理", "联网检索"]);

    const answerMessage = lastMessages.find((m) =>
        textOf(m).includes('The user answered your question'),
    );
    assert.ok(answerMessage, "用户答案必须写回 messages 供模型继续");
    assert.ok(textOf(answerMessage).includes("联网检索"));
});

test("always-allow 不会替用户回答 ask_user", async () => {
    const events: AgentEvent[] = [];
    let asked = 0;
    const model = wrapModel((n) => (n === 1 ? ASK_USER : FINAL));

    await run({
        model,
        events,
        approvalMode: "always-allow",
        requestUserChoice: async () => {
            asked += 1;
            return "手动提供文件";
        },
    });

    assert.equal(asked, 1, "always-allow 只免确认，选择仍必须到达用户");
});

test("无回调或空答案按放弃选择处理，模型被告知自行采用默认方案", async () => {
    for (const requestUserChoice of [undefined, async () => ""]) {
        const events: AgentEvent[] = [];
        let lastMessages: ChatMessage[] = [];
        const model = wrapModel((n) => (n === 1 ? ASK_USER : FINAL));

        await run({
            model,
            events,
            requestUserChoice,
            onMessagesUpdated: async (messages) => {
                lastMessages = messages;
            },
        });

        const declined = lastMessages.find((m) =>
            textOf(m).includes("The user declined to answer"),
        );
        assert.ok(declined, "放弃选择时必须告知模型自行决策");
    }
});

test("回调抛错是致命错误：发 run_error(user_choice) 后抛出，不发 run_end", async () => {
    const events: AgentEvent[] = [];
    const model = wrapModel(() => ASK_USER);

    await assert.rejects(
        run({
            model,
            events,
            requestUserChoice: async () => {
                throw new Error("用户已断开连接，本次选择已取消");
            },
        }),
        /用户已断开连接/,
    );

    const errors = events.filter((e) => e.type === "run_error");
    assert.equal(errors.length, 1);
    if (errors[0].type === "run_error") {
        assert.equal(errors[0].stage, "user_choice");
    }
    assert.equal(events.filter((e) => e.type === "run_end").length, 0);
});

// ── 系统提示词 ────────────────────────────────────────────

test("协调者提示词包含 ask_user 格式与用法，子智能体提示词不包含", () => {
    const coordinator = buildSystemPrompt([]);
    assert.ok(coordinator.includes('"type":"ask_user"'));
    assert.ok(coordinator.includes("2-6 个"));

    const subagent = buildSystemPrompt([], undefined, "只读研究专家");
    assert.ok(!subagent.includes('"type":"ask_user"'));
    assert.ok(subagent.includes("不要使用 ask_user"));
});