import type { Skill } from "./types.js";

export function buildSkillsPrompt(skills: Skill[]): string {
    if (!skills.length) return "";

    const parts = skills.map((skill) => {
        const lines: string[] = [];

        lines.push(`技能名称: ${skill.name}`);
        lines.push(`技能目录: ${skill.dir}`);
        if (skill.description) lines.push(`描述: ${skill.description}`);
        if (skill.tags.length) lines.push(`标签: ${skill.tags.join(", ")}`);
        if (skill.license) lines.push(`许可证: ${skill.license}`);
        lines.push("");
        lines.push(`注意: 此技能中引用的脚本和资源位于上述技能目录中。执行时请使用绝对路径（例如 ${skill.dir}/scripts/xxx.py）。`);
        lines.push("");
        lines.push("[技能内容开始]");
        lines.push(skill.body);
        lines.push("[技能内容结束]");

        return lines.join("\n");
    });

    return [
        "你可以使用以下本地技能。",
        "当用户的请求与某个技能相关时，请参考该技能中的内容和指导。",
        "如果技能中包含操作步骤、最佳实践或工具使用建议，请遵循它们。",
        "",
        ...parts,
    ].join("\n");
}

/**
 * 直连模式的技能参考提示词：技能内容仅作为检索到的参考资料（类 RAG），
 * 模型没有工具执行能力，不得执行其中的脚本/命令，也不得声称执行过实际操作。
 */
export function buildSkillsReferencePrompt(skills: Skill[]): string {
    if (!skills.length) return "";

    const parts = skills.map((skill) => {
        const lines: string[] = [];

        lines.push(`参考资料: ${skill.name}`);
        if (skill.description) lines.push(`描述: ${skill.description}`);
        lines.push("");
        lines.push("[参考内容开始]");
        lines.push(skill.body);
        lines.push("[参考内容结束]");

        return lines.join("\n");
    });

    return [
        "以下是根据用户问题检索到的技能参考资料（类似 RAG 检索结果），仅作为回答的参考知识。",
        "你当前处于直连对话模式，没有工具执行能力：",
        "- 请结合资料中与用户问题相关的部分作答；资料未覆盖的部分按你自己的知识回答。",
        "- 不要执行资料中提到的脚本、命令或工具调用，也不要声称已经执行了实际操作。",
        "- 如果用户的请求需要实际的文件/系统操作，请说明当前模式只能提供文字解答与步骤指导。",
        "",
        ...parts,
    ].join("\n");
}