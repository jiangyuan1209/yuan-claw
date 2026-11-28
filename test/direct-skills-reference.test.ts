/**
 * 直连模式的技能参考内容（类 RAG）离线测试。
 *
 * 直连模式没有工具执行能力，技能只能作为回答的参考资料：
 *   - 每轮按当前问题经 LLM 规划选择相关 skill，正文注入 system 参考消息
 *   - 参考消息不随会话历史持久化（SessionStore 过滤 system），下一轮重新选择
 *   - 规划失败降级加载前 3 个；明确不需要技能时不注入
 *
 * 这里用注入的 SkillsRuntime + 假 modelClient 钉住上述行为，不依赖真实
 * LLM / 用户技能目录。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runDirectLLM } from "../src/agent/run-direct-llm.js";
import { SkillsRuntime } from "../src/skills/runtime.js";
import { buildSkillsReferencePrompt } from "../src/skills/prompt.js";
import type { Skill } from "../src/skills/types.js";
import type { AgentEvent, EventBus } from "../src/events/event-bus.js";
import type { ChatMessage } from "../src/memory/types.js";

function makeSkill(name: string, body: string): Skill {
    return {
        name,
        description: `${name} 的描述`,
        tags: [],
        dir: `/tmp/skills/${name}`,
        skillFile: `/tmp/skills/${name}/SKILL.md`,
        body,
        raw: body,
    };
}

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

function planResponse(selectedSkills: string[]): string {
    return JSON.stringify({
        taskAnalysis: "t",
        selectedSkills,
        needsTools: false,
        plan: "p",
    });
}

const SKILL_A = makeSkill("git-helper", "Git 操作指南正文_A");
const SKILL_B = makeSkill("pptx-maker", "PPT 制作指南正文_B");

test("buildSkillsReferencePrompt：参考定位，不含执行 guidance", () => {
    const prompt = buildSkillsReferencePrompt([SKILL_A]);
    assert.ok(prompt.includes("参考资料"));
    assert.ok(prompt.includes("没有工具执行能力"));
    assert.ok(prompt.includes(SKILL_A.body));
    // 不应出现 agent 版的执行引导（技能目录 / 绝对路径执行脚本）
    assert.ok(!prompt.includes("技能目录"));
    assert.ok(!prompt.includes(SKILL_A.dir));

    assert.equal(buildSkillsReferencePrompt([]), "");
});

test("planAndBuildReference：按规划选择注入选中 skill 全文", async () => {
    const runtime = new SkillsRuntime([SKILL_A, SKILL_B]);
    const events: AgentEvent[] = [];
    const ref = await runtime.planAndBuildReference(
        "帮我看看 git 问题",
        { generate: async () => planResponse(["git-helper"]) },
        makeBus(events),
    );

    assert.ok(ref.includes(SKILL_A.body));
    assert.ok(!ref.includes(SKILL_B.body));
    const planning = events.find((e) => e.type === "planning");
    assert.deepEqual(planning?.type === "planning" && planning.selectedSkills, ["git-helper"]);
});

test("planAndBuildReference：规划失败降级加载前 3 个", async () => {
    const skills = [1, 2, 3, 4].map((i) => makeSkill(`s${i}`, `正文_${i}`));
    const runtime = new SkillsRuntime(skills);
    const events: AgentEvent[] = [];
    const ref = await runtime.planAndBuildReference(
        "任意问题",
        {
            generate: async () => {
                throw new Error("Mock: planner unavailable");
            },
        },
        makeBus(events),
    );

    for (const i of [1, 2, 3]) assert.ok(ref.includes(`正文_${i}`));
    assert.ok(!ref.includes("正文_4"));
    const planning = events.find((e) => e.type === "planning");
    assert.equal(planning?.type === "planning" && planning.fallback, true);
});

test("planAndBuildReference：明确不需要技能时返回空", async () => {
    const runtime = new SkillsRuntime([SKILL_A]);
    const ref = await runtime.planAndBuildReference("闲聊", {
        generate: async () => planResponse([]),
    });
    assert.equal(ref, "");
});

/** 直连调用的假 modelClient：规划走 generate，回答走 generateStream 并记录收到的消息 */
function makeDirectClient(selectedSkills: string[]) {
    const streamCalls: ChatMessage[][] = [];
    let planCalls = 0;
    return {
        streamCalls,
        get planCalls() {
            return planCalls;
        },
        async generate(messages: ChatMessage[]): Promise<string> {
            assert.ok(textOf(messages[0]).includes("任务规划助手"));
            planCalls += 1;
            return planResponse(selectedSkills);
        },
        async *generateStream(messages: ChatMessage[]): AsyncIterable<string> {
            // 快照：runDirectLLM 流式结束后会往同一数组追加 assistant 回复
            streamCalls.push([...messages]);
            yield "你好";
            yield "世界";
        },
    };
}

test("runDirectLLM：参考内容注入 system 头部，不落盘、不携带旧 system", async () => {
    const client = makeDirectClient(["git-helper"]);
    const events: AgentEvent[] = [];
    let persisted: ChatMessage[] | null = null;

    const result = await runDirectLLM({
        userInput: "git 怎么回退版本",
        modelClient: client,
        eventBus: makeBus(events),
        previousMessages: [
            { role: "system", content: "旧的 agent 系统提示词" },
            { role: "user", content: "上一轮问题" },
            { role: "assistant", content: "上一轮回答" },
        ],
        onMessagesUpdated: async (messages) => {
            persisted = messages;
        },
        skillsRuntime: new SkillsRuntime([SKILL_A, SKILL_B]),
    });

    assert.equal(result.finalMessage, "你好世界");

    const sent = client.streamCalls[0];
    assert.equal(sent[0].role, "system");
    assert.ok(textOf(sent[0]).includes("没有工具执行能力"));
    assert.ok(textOf(sent[0]).includes(SKILL_A.body));
    assert.ok(!textOf(sent[0]).includes(SKILL_B.body));
    assert.ok(!textOf(sent[0]).includes("旧的 agent 系统提示词"));
    assert.equal(sent[sent.length - 1].role, "user");
    assert.equal(textOf(sent[sent.length - 1]), "git 怎么回退版本");
    // 跨轮次历史保留
    assert.ok(sent.some((m) => textOf(m) === "上一轮问题"));

    // 参考 system 消息不进入持久化历史
    assert.ok(persisted);
    assert.ok(!persisted!.some((m) => m.role === "system"));
    assert.equal(textOf(persisted![persisted!.length - 1]), "你好世界");

    assert.ok(events.some((e) => e.type === "run_end" && e.reason === "final"));
});

test("runDirectLLM：无可用技能时不注入 system、不调用规划", async () => {
    const client = makeDirectClient([]);
    await runDirectLLM({
        userInput: "你好",
        modelClient: client,
        eventBus: makeBus([]),
        skillsRuntime: new SkillsRuntime([]),
    });

    assert.equal(client.planCalls, 0);
    assert.equal(client.streamCalls[0][0].role, "user");
});