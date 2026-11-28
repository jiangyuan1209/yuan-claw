import type { ChatMessage } from "../memory/types.js";
import type { Tool } from "../tools/types.js";
import type { EventBus } from "../events/event-bus.js";
import { loadSkills } from "./registry.js";
import { matchSkills } from "./match.js";
import { buildSkillsPrompt, buildSkillsReferencePrompt } from "./prompt.js";
import { planTask } from "./planner.js";
import type { Skill } from "./types.js";

type ModelClient = {
    generate: (messages: ChatMessage[]) => Promise<string>;
};

export class SkillsRuntime {
    private skills: Skill[];

    /** 传入 skills 时跳过磁盘加载（供离线测试注入）；正常使用时 reload() 从用户目录加载 */
    constructor(skills: Skill[] = []) {
        this.skills = skills;
    }

    async reload(): Promise<void> {
        this.skills = await loadSkills();
    }

    list(): Skill[] {
        return this.skills;
    }

    match(input: string): Skill[] {
        return matchSkills(input, this.skills).matched;
    }

    /**
     * @deprecated 使用 planAndBuildPrompt 代替。保留此方法作为降级备选。
     */
    buildPromptForInput(input: string): string {
        const matched = this.match(input);
        return buildSkillsPrompt(matched);
    }

    /**
     * ===== LLM 规划驱动的 Skill 提示词构建 =====
     *
     * 流程：
     * 1. 调用 planTask() 让 LLM 分析用户输入，选择需要加载的 skill
     * 2. 根据规划结果过滤出选中的 skill
     * 3. 构建包含规划信息和选中 skill 完整内容的提示词
     *
     * 降级策略见 selectSkills。
     */
    async planAndBuildPrompt(
        userInput: string,
        tools: Tool[],
        modelClient: ModelClient,
        eventBus?: EventBus,
    ): Promise<string> {
        if (this.skills.length === 0) {
            return "";
        }

        const { matched, planSummary } = await this.selectSkills(
            userInput,
            tools,
            modelClient,
            eventBus,
        );

        const skillsPrompt = buildSkillsPrompt(matched);

        // 如果有规划信息，将其作为引导前缀注入
        if (planSummary && skillsPrompt) {
            return [
                `任务规划: ${planSummary}`,
                "",
                skillsPrompt,
            ].join("\n");
        }

        return skillsPrompt;
    }

    /**
     * 直连模式的技能参考内容（类 RAG）：复用同一套 LLM 规划选择，
     * 但选中的 skill 正文仅作为回答的参考资料注入，不赋予任何工具执行能力。
     * 每轮按当前问题重新选择，不随会话历史持久化。
     */
    async planAndBuildReference(
        userInput: string,
        modelClient: ModelClient,
        eventBus?: EventBus,
    ): Promise<string> {
        if (this.skills.length === 0) {
            return "";
        }

        const { matched } = await this.selectSkills(userInput, [], modelClient, eventBus);
        return buildSkillsReferencePrompt(matched);
    }

    /**
     * 规划选择 skill 的公共逻辑。
     *
     * 降级策略：
     * - 如果规划调用失败（LLM 异常或 JSON 解析失败）→ 降级为加载所有 skill（最多 3 个）
     * - 如果规划结果中的 skill 名称找不到对应 skill → 跳过不存在的，加载能找到的
     * - 规划明确不需要任何 skill → 返回空数组（仍发射 planning 事件）
     */
    private async selectSkills(
        userInput: string,
        tools: Tool[],
        modelClient: ModelClient,
        eventBus?: EventBus,
    ): Promise<{ matched: Skill[]; planSummary: string }> {
        let selectedSkillNames: string[] | null = null;
        let planSummary = "";
        let taskAnalysis = "";
        let isFallback = false;

        try {
            const planResult = await planTask(
                userInput,
                tools,
                this.skills,
                modelClient,
            );

            if (planResult) {
                selectedSkillNames = planResult.selectedSkills;
                planSummary = planResult.plan;
                taskAnalysis = planResult.taskAnalysis;
            }
        } catch (error) {
            // 规划调用失败，输出错误日志后降级处理（selectedSkillNames 保持 null）
            isFallback = true;
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`[skills] 规划调用失败，降级加载所有 skill (最多 3 个): ${errorMessage}`);
        }

        // 根据规划结果过滤 skill
        let matchedSkills: Skill[];
        if (selectedSkillNames === null) {
            // 降级：加载所有 skill（最多 3 个）
            isFallback = true;
            matchedSkills = this.skills.slice(0, 3);
            selectedSkillNames = matchedSkills.map((s) => s.name);
            taskAnalysis = taskAnalysis || "规划失败，使用降级策略";
            planSummary = planSummary || "加载默认 skill";
        } else if (selectedSkillNames.length === 0) {
            // 规划明确不需要任何 skill — 仍然发射事件让用户看到
            eventBus?.emit({
                type: "planning",
                selectedSkills: [],
                plan: planSummary,
                taskAnalysis,
                fallback: isFallback,
            });
            return { matched: [], planSummary };
        } else {
            // 按规划结果过滤，保持 skills 数组的原始顺序
            const nameSet = new Set(selectedSkillNames);
            matchedSkills = this.skills.filter((s) => nameSet.has(s.name));
        }

        // 发射规划事件供 debug 模式显示
        eventBus?.emit({
            type: "planning",
            selectedSkills: matchedSkills.map((s) => s.name),
            plan: planSummary,
            taskAnalysis,
            fallback: isFallback,
        });

        return { matched: matchedSkills, planSummary };
    }
}