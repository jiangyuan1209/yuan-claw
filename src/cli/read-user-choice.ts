import { select, text, isCancel } from "@clack/prompts";

const CUSTOM_CHOICE = "__yuan_claw_custom__";

/**
 * Agent 反问用户时的控制台交互：列出模型给出的候选选项 + 「其他（手动输入）」，
 * 用户点选或自行输入后返回答案文本，循环据此继续执行。
 * 取消（Esc/Ctrl+C）或输入为空时返回 ""，表示放弃选择、由模型自行采用默认方案。
 */
export async function readUserChoice(
    question: string,
    options: string[],
): Promise<string> {
    const result = await select<string>({
        message: question,
        options: [
            ...options.map((option) => ({ value: option, label: option })),
            {
                value: CUSTOM_CHOICE,
                label: "其他（手动输入）",
                hint: "以上都不合适，自己输入答案",
            },
        ],
    });

    if (isCancel(result)) {
        console.log("已取消选择，Agent 将自行采用合理默认方案。\n");
        return "";
    }

    if (result !== CUSTOM_CHOICE) {
        console.log(`已选择：${result}\n`);
        return result;
    }

    const custom = await text({
        message: "请输入你的答案",
        placeholder: "手动输入后回车确认",
    });

    if (isCancel(custom) || typeof custom !== "string" || !custom.trim()) {
        console.log("已取消输入，Agent 将自行采用合理默认方案。\n");
        return "";
    }

    console.log(`已输入：${custom.trim()}\n`);
    return custom.trim();
}