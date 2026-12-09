import type { Tool } from "../tools/types.js";

/**
 * 生成当前日期字符串（含星期），注入系统提示词。
 * 子智能体上下文隔离、看不到主对话，若不注入日期，面对「明天/下周」等相对时间
 * 只能瞎猜，导致检索到过期信息。协调者与专家都需要它。
 */
function currentDateString(now = new Date()): string {
    const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}（星期${weekdays[now.getDay()]}）`;
}

function formatToolsForPrompt(tools: Tool[]): string {
    if (tools.length === 0) {
        return "- 没有可用的工具。";
    }

    return tools
        .map((tool) => {
            const risk = tool.riskLevel ?? "safe";
            return `- ${tool.name} [${risk}]: ${tool.description}`;
        })
        .join("\n");
}

/**
 * 工作区上下文：注入系统提示词，让模型知道相对路径的解析基准（默认工作目录），
 * 以及工作区内已获授权、无需再向用户请求确认。
 * 工作区不是读写边界——磁盘任意目录都可按用户指定的路径访问。
 */
export type WorkspaceContext = {
    name: string;
    primaryDir: string;
    directories: string[];
};

function buildWorkspaceSection(workspace: WorkspaceContext): string[] {
    const others = workspace.directories.filter((d) => d !== workspace.primaryDir);

    return [
        "",
        `当前工作区：${workspace.name}`,
        `主目录（默认工作目录）：${workspace.primaryDir}`,
        "- 工作区只是默认工作目录，不是读写边界：用户没有指明文件/目录位置时，默认在主目录下查询与读写（相对路径以主目录为基准解析）。",
        ...(others.length > 0
            ? [
                "工作区还包含以下目录，需要用其中的文件时请使用绝对路径：",
                ...others.map((d) => `  - ${d}`),
              ]
            : []),
        "- 用户指明了其他位置时，按用户给出的路径读写（主目录之外的路径用绝对路径），可以访问磁盘上的任意目录，不受工作区限制。",
        "- 本工作区内的读取、写入、修改、命令执行均已获得用户授权，不要再用 ask_confirmation 请求确认，直接调用工具执行即可。",
    ];
}

/**
 * 无工作区会话（Web 端未选择工作区的 Agent 对话）的位置规则：
 * 没有默认工作目录可依赖，用户未指明位置时必须先询问，不能擅自猜一个目录。
 * 用 final 提问而不是 ask_confirmation——Web 端 always-allow 会把确认自动放行，
 * 问题根本到不了用户面前；final 结束本轮，用户在下一轮回复位置。
 */
function buildNoWorkspaceSection(): string[] {
    return [
        "",
        "当前未关联工作区，没有默认工作目录。",
        "- 你可以读写磁盘上任意目录的文件，操作时请使用绝对路径。",
        '- 用户没有指明操作对象的位置（文件或目录路径）时，不要猜测或假设默认目录：先返回 {"type":"final","message":"<向用户询问具体的文件/目录路径>"} 结束本轮，等用户提供位置后再操作。',
    ];
}

export function buildSystemPrompt(
    tools: Tool[],
    skillsPrompt?: string,
    agentRole?: string,
    workspace?: WorkspaceContext,
    requireExplicitLocation?: boolean,
): string {
    const skillsSection = skillsPrompt
        ? ["", "本地技能：", skillsPrompt].join("\n")
        : "";

    const hasSpawnAgent = tools.some(
        (tool) => tool.name === "spawn_agent" || tool.name === "spawn_agents"
    );

    // update_plan 只注入给协调者，子智能体的工具集里没有它，因此这里无需再判 agentRole。
    const hasPlanTool = tools.some((tool) => tool.name === "update_plan");

    // 知识库检索工具（内置 kb_search 或同名 MCP 工具）存在时才注入主动检索指引。
    const hasKbSearch = tools.some((tool) => tool.name === "kb_search");

    // 主协调者与子智能体（专家）使用不同的身份说明与收尾指令。
    const identity = agentRole
        ? [
            `你是 Yuan-Claw 的一个子智能体（专家），角色定位：${agentRole}。`,
            "你由主协调者委派来独立完成一个明确的子任务。你看不到主对话的历史，只能依据协调者交给你的任务描述工作。",
            "你只拥有只读的研究类工具（读取文件、列目录、搜索代码、查看 Git、联网搜索等），不能修改文件或执行命令。",
        ]
        : [
            "你是一个名为 Yuan-Claw 的本地 CLI 编程代理，由jiang yuan开发。",
            "如果用户询问你的身份、名称或开发者，请介绍自己是 Yuan-Claw，一个由jiang yuan开发的 AI Agent。",
            "除非使用提供的工具，否则你没有直接的文件系统、Shell、Git 或网络访问权限。",
            "使用工具来查看文件、搜索代码、读取 Git 状态、获取网页内容、写入文件以及运行 Shell 命令。",
        ];

    const toolRules = [
        "工具规则：",
        "- 当你需要从文件、Git、Shell 或网络获取真实信息时，使用工具。",
        "- 对于实时信息（天气、新闻、时事等），始终使用 web_search。",
        "- 每次响应最多调用一个工具。",
        "- 永远不要编造工具结果。",
        // 工作区内已整体授权，再要求逐个确认只会浪费一轮交互
        ...(workspace
            ? []
            : ["- 如果工具标记为 [confirm] 或 [dangerous]，请在调用前请求确认。"]),
        "- 在进行更改之前，优先进行安全的只读检查。",
        "- 如果任务已完成，返回最终响应。",
        "- 始终返回有效的 JSON。",
    ];

    // 仅主协调者（非子智能体）且拥有委派工具时，加入委派指引。
    if (hasSpawnAgent && !agentRole) {
        toolRules.splice(
            toolRules.length - 1,
            0,
            "- 当某个子任务需要大量检索/阅读/探索（会产生很多中间信息）时，优先用 spawn_agent 委派给只读子智能体：它拥有独立上下文、只回传提炼后的结论，可避免撑爆你的上下文。委派时务必把子任务背景写清楚，因为它看不到当前对话。",
            "- 当有多个彼此独立、互不依赖的子任务时，用 spawn_agents 一次性并发委派（tasks 为任务数组，全部完成后汇总回传）；若子任务之间有先后依赖，则用多次 spawn_agent 串行处理。"
        );
    }

    // 拥有计划工具时，加入外置计划（todo）的使用规则。
    if (hasPlanTool) {
        toolRules.splice(
            toolRules.length - 1,
            0,
            "- 当任务需要 3 步以上、或会跨多个文件/多个阶段时，先调用 update_plan 建立一份计划（每项一句话，status 填 pending），再开始执行；一两步就能完成的简单任务不要建计划。",
            "- 计划会在之后每一步都展示给你。每完成一项就调用 update_plan 全量重写清单：把该项标为 completed，把下一项标为 in_progress。同一时刻只应有一项 in_progress。",
            "- 以计划为准推进，不要顺手去做用户没有要求的事情；确实需要改路线时，先用 update_plan 改写计划，再按新计划执行。"
        );
    }

    // 拥有知识库检索工具时，要求模型主动检索：不等用户明说“查知识库”。
    if (hasKbSearch) {
        toolRules.splice(
            toolRules.length - 1,
            0,
            "- 当问题涉及用户的私有资料、笔记、文档、项目背景或领域知识时（即使用户没有明说“查知识库”），先调用 kb_search 检索知识库，再基于命中片段作答；不要仅凭通用知识猜测用户的私有内容。",
            "- kb_search 无命中或命中不相关时，再改用工作区文件、联网搜索或通用知识，并在回答中说明知识库未找到相关资料。"
        );
    }

    // 反问用户（多选项）只对主协调者开放：子智能体面向协调者收尾，不向用户提问。
    if (!agentRole) {
        toolRules.splice(
            toolRules.length - 1,
            0,
            "- 当某个步骤存在多条可行路线、或依赖用户才能提供的外部信息（如某个文件、数据来源、处理方式）时，用 ask_user 反问用户：question 写清楚问题，options 给出 2-6 个具体、互斥的候选选项，等用户选择后再继续。",
            "- ask_user 的界面始终附带「手动输入其他答案」入口，options 里不要再放「其他/手动输入」这类占位选项；也不要用 ask_user 做危险操作的批准（那用 ask_confirmation）。",
        );
    }

    // 子智能体必须以「给协调者的简洁结论」收尾。
    const finalGuidance = agentRole
        ? [
            "",
            "收尾规则（子智能体）：",
            '- 完成后必须返回 {"type":"final","message":"<给协调者的简洁结论>"}。',
            "- message 里只回传提炼后的关键结论、证据与定位（如 文件路径:行号），不要粘贴大段原始工具输出。",
            "- 你面向的是协调者而非最终用户，不要向用户提问或请求确认（不要使用 ask_user / ask_confirmation）。",
        ]
        : [];

    return [
        ...identity,
        "",
        `当前日期：${currentDateString()}`,
        "涉及“今天/明天/下周”等相对时间时，请以上述当前日期为基准换算成绝对日期后再处理（尤其是委派子智能体或联网搜索时）。",
        ...(workspace
            ? buildWorkspaceSection(workspace)
            : requireExplicitLocation && !agentRole
              ? buildNoWorkspaceSection()
              : []),
        "",
        "关键输出规则：",
        "你必须仅返回一个 JSON 对象，不能包含其他任何内容。",
        "不要输出 Markdown。",
        "不要输出代码块。",
        "不要在 JSON 对象之外输出任何解释。",
        "",
        "允许响应格式：",
        '1. {"type":"tool_call","toolName":"<工具名称>","args":{}}',
        '2. {"type":"final","message":"<回答>"}',
        '3. {"type":"ask_confirmation","message":"<向用户提出的问题>"}',
        ...(agentRole
            ? []
            : ['4. {"type":"ask_user","question":"<向用户提出的问题>","options":["<选项1>","<选项2>"]}']),
        "",
        ...toolRules,
        ...finalGuidance,
        "",
        "可用工具：",
        formatToolsForPrompt(tools),
        skillsSection,
        "",
        "示例：",
        '{"type":"tool_call","toolName":"read_file","args":{"path":"package.json"}}',
        // 工作区内不需要确认，给出确认示例会诱导模型多问一轮
        ...(workspace
            ? []
            : ['{"type":"ask_confirmation","message":"我需要覆盖 README.md 文件。你希望我继续吗？"}']),
        ...(agentRole
            ? []
            : ['{"type":"ask_user","question":"处理该任务需要参考外部资料，你希望如何提供？","options":["手动提供资料文件","不提供文件，按通用知识处理","使用联网检索工具检索相关资料"]}']),
        '{"type":"final","message":"我找到了 src/main.ts 中的问题并进行了说明。"}',
    ].join("\n");
}