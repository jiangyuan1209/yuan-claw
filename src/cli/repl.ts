import crypto from "node:crypto";
import { multiline, select, isCancel } from "@clack/prompts";
import type { ChatMessage } from "../memory/types.js";
import { resolveWorkspaceRoot } from "../security/path-guards.js";
import { createToolRegistry } from "../tools/registry.js";
import { registerMcpTools } from "../tools/mcp/mcp-client.js";
import { SessionStore } from "../memory/session-store.js";
import { createConsoleEventBus } from "../events/event-bus.js";
import {
    runLocalAgentLoop,
    type ApprovalMode,
} from "../agent/run-local-agent-loop.js";
import { runDirectLLM } from "../agent/run-direct-llm.js";
import type { ApprovalDecision } from "../agent/read-approval.js";
import { readUserChoice } from "./read-user-choice.js";
import { createModelClient } from "../model/client.js";
import type { AppConfig } from "../config/load-config.js";

type StartReplOptions = {
    workspace?: string;
    model?: string;
    json?: boolean;
    quiet?: boolean;
    maxSteps?: number;
    debug?: boolean;
    direct?: boolean;
    config: AppConfig;
};

function approvalLabel(decision: ApprovalDecision): string {
    const labels: Record<ApprovalDecision, string> = {
        deny: "不允许",
        "allow-once": "允许",
        "allow-always": "总是允许",
    };
    return labels[decision];
}

export async function startRepl(options: StartReplOptions) {
    const sessionStore = new SessionStore();
    const sessionId = crypto.randomUUID();

    const workspaceRoot = resolveWorkspaceRoot(options.workspace ?? process.cwd());
    const tools = createToolRegistry({
        workspaceRoot,
        config: options.config,
    });

    // 接入配置的 MCP 服务端，把远程工具合并进工具表。
    // closeMcp 用于 REPL 退出时断开 SSE 连接，否则打开的 socket 会阻止进程退出。
    const closeMcp = await registerMcpTools(tools, options.config);

    const modelClient = createModelClient({
        model: options.model,
        config: options.config,
    });

    /**
     * ===== 对话记忆（跨轮次） =====
     *
     * messages 变量在 REPL 整个生命周期内持续存在，是 CLI 模式的对话记忆。
     * 每次用户输入后，这个数组会被传入 runLocalAgentLoop / runDirectLLM 的 previousMessages，
     * 使 LLM 能看到之前所有轮次的对话历史。
     *
     * 每次 Agent 循环 / 直连调用完成后，通过 onMessagesUpdated 回调更新此数组，
     * 将本次问答（包括中间步骤）追加进来，供下一轮使用。
     *
     * /clear 命令会清空此数组，相当于重置对话记忆。
     */
    let messages: ChatMessage[] = [];
    let approvalMode: ApprovalMode = "ask";
    let debugMode = options.debug ?? false;
    let chatMode: "agent" | "direct" = options.direct ? "direct" : "agent";

    async function requestApproval(message: string): Promise<ApprovalDecision> {
        const result = await select<ApprovalDecision>({
            message,
            options: [
                { value: "deny", label: "不允许", hint: "拒绝这次操作" },
                { value: "allow-once", label: "允许", hint: "仅允许这一次" },
                {
                    value: "allow-always",
                    label: "总是允许",
                    hint: "当前会话后续 confirm / dangerous 操作自动允许",
                },
            ],
        });

        if (isCancel(result)) {
            console.log("已取消，本次按不允许处理。");
            return "deny";
        }

        console.log(`已选择：${approvalLabel(result)}\n`);
        return result;
    }

    console.log("Welcome to Yuan Claw!");
    console.log("Type /help for commands, /exit to quit.");
    console.log("Approval mode is shown in the prompt: [ask] or [always].\n");

    /**
     * Read user input using @clack/prompts multiline.
     * Handles paste correctly with proper display.
     */
    async function readUserInput(prompt: string): Promise<string | null> {
        const result = await multiline({
            message: prompt,
        });

        if (isCancel(result)) {
            console.log("\nBye!");
            process.exit(0);
        }

        const text = typeof result === "string" ? result.trim() : null;
        return text || null;
    }

    while (true) {
        let userInput: string | null;

        try {
            const modeLabel = chatMode === "direct" ? "direct" : approvalMode === "always-allow"
                    ? "always"
                    : "ask";
            const promptLabel = `yuan-claw[${modeLabel}]> `;

            userInput = await readUserInput(promptLabel);
        } catch {
            console.log("\nBye!");
            break;
        }

        if (!userInput) {
            continue;
        }

        if (userInput === "/exit" || userInput === "/quit") {
            console.log("Bye!");
            break;
        }

        if (userInput === "/help") {
            console.log(`
Commands:
  /help    Show help
  /exit    Exit
  /quit    Exit
  /clear   Clear current session history and reset approval mode
  /save    Save current session
  /reset   Reset approval mode to ask
  /mode    Toggle between agent mode and direct LLM mode
  /status  Show current session status
  /debug   Toggle debug mode (show/hide intermediate steps)
`);
            continue;
        }

        if (userInput === "/clear") {
            messages = [];
            approvalMode = "ask";
            chatMode = "agent";
            console.log("Session history cleared. Mode reset to agent.");
            continue;
        }

        if (userInput === "/save") {
            // 记录当前模式，Web 端恢复该会话时据此分流；CLI 没有 Web 工作区实体，不写 workspaceId
            await sessionStore.save(sessionId, messages, undefined, chatMode);
            console.log(`Session saved: ${sessionId}`);
            continue;
        }

        if (userInput === "/reset") {
            approvalMode = "ask";
            console.log("Approval mode reset to ask.");
            continue;
        }

        if (userInput === "/status") {
            console.log(`sessionId: ${sessionId}`);
            console.log(`chatMode: ${chatMode}`);
            console.log(`approvalMode: ${approvalMode}`);
            console.log(`messageCount: ${messages.length}`);
            console.log(`debugMode: ${debugMode}`);
            continue;
        }

        if (userInput === "/debug") {
            debugMode = !debugMode;
            console.log(`Debug mode ${debugMode ? "enabled" : "disabled"}.`);
            continue;
        }

        if (userInput === "/mode") {
            chatMode = chatMode === "agent" ? "direct" : "agent";
            if (chatMode === "direct") {
                console.log("已切换到直连大模型模式（流式输出，无工具调用）。");
            } else {
                console.log("已切换到 Agent 模式（工具调用）。");
            }
            continue;
        }

        const eventBus = createConsoleEventBus({
            json: options.json,
            quiet: options.quiet,
            debug: debugMode,
        });

        try {
            if (chatMode === "direct") {
                // Direct LLM mode — streaming, no tool calls
                const result = await runDirectLLM({
                    userInput,
                    modelClient,
                    eventBus,
                    previousMessages: messages,
                    onMessagesUpdated: async (updatedMessages: ChatMessage[]) => {
                        messages = updatedMessages;
                    },
                });

                // In non-quiet mode, the streaming tokens already printed the response.
                // In quiet mode, print the final message explicitly.
                if (options.quiet) {
                    console.log(result.finalMessage);
                }
            } else {
                // Agent mode — tool-calling loop
                const result = await runLocalAgentLoop({
                    userInput,
                    modelClient,
                    tools,
                    eventBus,
                    // Agent 多步骤上限：默认 30 步，可通过 --max-steps 参数覆盖。
                    // 仅限制单次任务内的步骤数，不影响跨轮次的对话记忆。
                    maxSteps: options.maxSteps ?? 30,
                    previousMessages: messages,
                    approvalMode,
                    requestApproval,
                    requestUserChoice: readUserChoice,
                    onMessagesUpdated: async (updatedMessages: ChatMessage[]) => {
                        messages = updatedMessages;
                    },
                });

                approvalMode = result.approvalMode;

                if (!options.quiet) {
                    console.log(result.finalMessage);
                }
            }
        } catch (error) {
            console.error(error);
        }
    }

    // REPL 主循环结束后，断开所有 MCP 连接，让进程能够自然退出。
    await closeMcp();
}
