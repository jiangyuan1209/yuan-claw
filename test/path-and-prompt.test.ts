import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { resolveToolPath } from "../src/security/path-guards.js";
import { buildSystemPrompt } from "../src/agent/build-system-prompt.js";

const ROOT = path.resolve("/tmp/ws-root");

test("resolveToolPath：绝对路径直接放行，可指向磁盘任意位置", () => {
    assert.equal(resolveToolPath(ROOT, "/etc/hosts"), path.resolve("/etc/hosts"));
});

test("resolveToolPath：相对路径以默认目录为基准解析", () => {
    assert.equal(resolveToolPath(ROOT, "src/a.ts"), path.join(ROOT, "src/a.ts"));
});

test("resolveToolPath：../ 越出默认目录不再拦截（工作区不是读写边界）", () => {
    assert.equal(resolveToolPath(ROOT, "../outside/a.txt"), path.resolve("/tmp/outside/a.txt"));
});

const WORKSPACE = {
    name: "demo",
    primaryDir: ROOT,
    directories: [ROOT],
};

test("工作区提示词：定位为默认目录而非读写边界", () => {
    const prompt = buildSystemPrompt([], undefined, undefined, WORKSPACE);
    assert.ok(prompt.includes("工作区只是默认工作目录，不是读写边界"));
    assert.ok(prompt.includes("不受工作区限制"));
    assert.ok(!prompt.includes("只有在操作会波及工作区目录之外的路径"));
});

test("无工作区 + requireExplicitLocation：注入「先询问位置」规则", () => {
    const prompt = buildSystemPrompt([], undefined, undefined, undefined, true);
    assert.ok(prompt.includes("当前未关联工作区"));
    assert.ok(prompt.includes("不要猜测或假设默认目录"));
    assert.ok(prompt.includes('"type":"final"'));
});

test("无工作区但未启用 requireExplicitLocation（CLI）：不注入询问规则", () => {
    const prompt = buildSystemPrompt([]);
    assert.ok(!prompt.includes("当前未关联工作区"));
});

test("子智能体不注入询问规则（专家不能向用户提问）", () => {
    const prompt = buildSystemPrompt([], undefined, "代码检索专家", undefined, true);
    assert.ok(!prompt.includes("当前未关联工作区"));
});

const KB_TOOL = {
    name: "kb_search",
    description: "检索知识库",
    riskLevel: "safe" as const,
    execute: async () => ({ success: true as const, output: "" }),
};

test("含 kb_search 工具：注入主动检索知识库规则（不等用户明说）", () => {
    const prompt = buildSystemPrompt([KB_TOOL]);
    assert.ok(prompt.includes("即使用户没有明说“查知识库”"));
    assert.ok(prompt.includes("先调用 kb_search 检索知识库"));
    assert.ok(prompt.includes("知识库未找到相关资料"));
});

test("不含 kb_search 工具：不注入知识库检索规则", () => {
    const prompt = buildSystemPrompt([]);
    assert.ok(!prompt.includes("kb_search"));
});