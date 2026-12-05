import { useState, useCallback, useRef } from "react";
import { message as antdMessage } from "antd";
import type {
    AgentEvent,
    ChatMessage,
    ChatMode,
    DebugEvent,
    ImageAttachment,
    PlanItem,
    ToolEvent,
    UserChoice,
    Workspace,
} from "../types";
import { useWebSocket } from "./useWebSocket";

/**
 * useChat — 前端聊天核心 Hook，负责与后端 Agent 的完整通信流程。
 *
 * ===== 前后端通信架构 =====
 *
 * 前端与后端采用 REST + WebSocket 混合通信模式：
 *
 *   [前端 UI]                                  [Express 后端]
 *       |                                            |
 *       |  (1) POST /api/chat                        |
 *       |  { message, sessionId, mode }              |
 *       | -----------------------------------------> |
 *       |                                            |  (2) 立即响应 { sessionId }
 *       | <----------------------------------------- |
 *       |                                            |
 *       |               (3) 服务端启动 Agent 循环      |
 *       |                  (runLocalAgentLoop 或 runDirectLLM)
 *       |                                            |
 *       |  (4) WebSocket 推送 AgentEvent             |
 *       |  (run_start -> model_raw/tool_*            |
 *       |   streaming_token -> assistant -> run_end) |
 *       | <- - - - - - - - - - - - - - - - - - - - -|
 *       |                                            |
 *   (5) 前端根据事件类型更新 React 状态
 *       实现打字机效果、工具状态标签等
 *
 * 关键设计：
 *   - 发消息用 REST（简单可靠，立即返回），收事件用 WebSocket（实时推送，长连接）
 *   - Agent 循环在服务端异步运行，不阻塞 REST 响应
 *   - 同一个 sessionId 同时只允许一个 Agent 循环运行（防重复提交）
 *   - 模式在会话创建时确定（工作区下新建 = agent，直连对话 = direct），
 *     对话开始后不可修改；服务端按会话持久化的 mode 分流，不接受请求体指定
 *   - agent 模式工作区可选：工作区只是未指明位置时的默认目录（不是读写边界，
 *     任意目录均可访问）；无工作区时模型会在用户未指明位置时先询问
 *
 * 本 Hook 职责：
 *   1. 管理消息列表（messages）、处理状态（isProcessing）、流式状态（isStreaming）
 *   2. 跟踪当前会话的模式（agent/direct，只读）和 Debug 模式
 *   3. 管理当前会话所属的工作区，以及历史字符占用（进度条 + 手动压缩）
 *   4. 通过 useWebSocket 接收服务端事件，按事件类型更新 UI 状态
 *   5. 通过 REST POST 发送用户消息
 */

export function useChat() {
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [isProcessing, setIsProcessing] = useState(false);
    const [isStreaming, setIsStreaming] = useState(false);
    const [currentAssistantMsg, setCurrentAssistantMsg] = useState<ChatMessage | null>(null);
    /**
     * 占位消息的 ref 镜像，与上面的 state 同步写入。
     *
     * 事件处理器需要在 setState 之外同步读到占位消息的当前内容（收尾时判断是否
     * 残留了工具标签、计划清单或流式文本），只靠 state 拿不到。
     *
     * 顺带修掉一个隐患：固化占位消息时不能再把 setMessages 嵌进更新函数里。
     * 更新函数必须是纯的，StrictMode 下会被重复调用，嵌套写入会把消息追加两次。
     */
    const assistantMsgRef = useRef<ChatMessage | null>(null);
    const setAssistantMsg = useCallback(
        (next: ChatMessage | null | ((prev: ChatMessage | null) => ChatMessage | null)) => {
            const resolved =
                typeof next === "function" ? next(assistantMsgRef.current) : next;
            assistantMsgRef.current = resolved;
            setCurrentAssistantMsg(resolved);
        },
        [],
    );
    /** 当前会话的模式：创建会话时确定，随 session_restored / 新建会话更新，之后只读 */
    const [mode, setMode] = useState<ChatMode>("agent");
    /** mode 的 ref 镜像：事件处理器闭包外同步读到当前模式 */
    const modeRef = useRef<ChatMode>("agent");
    modeRef.current = mode;
    const [debug, setDebug] = useState(false);

    /** 当前会话所属的工作区；direct 模式、无工作区的 Agent 对话或尚未创建会话时为 null */
    const [currentWorkspace, setCurrentWorkspace] = useState<Workspace | null>(null);
    /** 当前会话历史占用的字符数，用于进度条 */
    const [historyChars, setHistoryChars] = useState(0);
    /** 自动压缩阈值，由服务端下发，避免前后端各写一份常量 */
    const [compressionThreshold, setCompressionThreshold] = useState(1_000_000);
    const [isCompressing, setIsCompressing] = useState(false);

    const currentToolEvents = useRef<Map<string, ToolEvent>>(new Map());
    const currentDebugEvents = useRef<DebugEvent[]>([]);
    /** 本轮任务的外置计划；plan_update 每次全量替换，run_start 时清空 */
    const currentPlanItems = useRef<PlanItem[]>([]);
    const sessionIdRef = useRef<string | null>(null);

    /**
     * 收尾占位消息：把本轮残留的痕迹固化成一条助手消息，或者在完全空转时直接丢弃。
     *
     * 正常路径下 assistant 事件已经固化过，这里是兜底——异常终止（模型调用失败、
     * 确认阶段抛错、超出步数上限）不会发 assistant，占位消息若不清掉就会一直挂在
     * 列表末尾，渲染成一个只有工具标签、没有正文的空气泡。
     */
    const flushAssistantPlaceholder = useCallback(
        (fallbackContent?: string) => {
            const pending = assistantMsgRef.current;
            if (!pending) return;

            setAssistantMsg(null);

            const hasTrace =
                pending.content.length > 0 ||
                (pending.toolEvents?.length ?? 0) > 0 ||
                (pending.debugEvents?.length ?? 0) > 0 ||
                (pending.planItems?.length ?? 0) > 0 ||
                (pending.userChoices?.length ?? 0) > 0;
            if (!hasTrace) return;

            setMessages((prev) => [
                ...prev,
                { ...pending, content: pending.content || fallbackContent || "" },
            ]);
        },
        [setAssistantMsg],
    );

    /** 清空当前会话的 UI 状态（切换会话 / 新建会话时调用） */
    const resetConversationUi = useCallback(() => {
        setMessages([]);
        setAssistantMsg(null);
        setIsProcessing(false);
        setIsStreaming(false);
        currentToolEvents.current.clear();
        currentDebugEvents.current = [];
        currentPlanItems.current = [];
    }, [setAssistantMsg]);

    /**
     * 处理服务端通过 WebSocket 推送的各类 AgentEvent。
     * 每种事件类型对应 Agent 循环中的一个阶段，前端据此更新 UI 状态。
     */
    const handleEvent = useCallback((event: AgentEvent) => {
        switch (event.type) {
            // WebSocket 连接建立时服务端推送，保存 sessionId 用于后续 REST 请求
            case "session_init":
                sessionIdRef.current = event.sessionId;
                break;

            // 会话已就绪：加载历史消息、模式、所属工作区与字符占用
            case "session_restored": {
                const restoredId = event.sessionId;
                setCompressionThreshold(event.compressionThreshold);
                setCurrentWorkspace(event.workspace);
                setMode(event.mode ?? "agent");

                fetch(`/api/session/${restoredId}`)
                    .then((res) => (res.ok ? res.json() : null))
                    .then((data) => {
                        if (!data || !Array.isArray(data.messages)) return;

                        const restoredMessages: ChatMessage[] = data.messages.map(
                            (m: { role: string; content: string }, i: number) => ({
                                id: `restored-${i}-${Date.now()}`,
                                role: m.role as "user" | "assistant",
                                content: typeof m.content === "string" ? m.content : "",
                                timestamp: Date.now() - (data.messages.length - i) * 1000,
                            }),
                        );
                        setMessages(restoredMessages);
                        setHistoryChars(data.charCount ?? event.charCount);
                        if (restoredMessages.length > 0) {
                            antdMessage.success(`已恢复 ${restoredMessages.length} 条历史消息`);
                        }
                    })
                    .catch((err) => {
                        console.error("Failed to restore session:", err);
                    });
                break;
            }

            // 历史字符占用变化：更新进度条（只接受当前会话的推送）
            case "session_stats":
                if (event.sessionId === sessionIdRef.current) {
                    setHistoryChars(event.charCount);
                    setCompressionThreshold(event.compressionThreshold);
                }
                break;

            // Agent 循环开始：标记正在处理，创建空的助手消息占位符，后续事件会逐步填充它
            case "run_start":
                setIsProcessing(true);
                currentToolEvents.current.clear();
                currentDebugEvents.current = [];
                // 计划是单次任务的脚手架：新一轮开始即丢弃上一轮的清单
                currentPlanItems.current = [];
                const assistantMsg: ChatMessage = {
                    id: `assistant-${Date.now()}`,
                    role: "assistant",
                    content: "",
                    timestamp: Date.now(),
                    toolEvents: [],
                    debugEvents: [],
                    planItems: [],
                };
                setAssistantMsg(assistantMsg);
                break;

            // 技能规划结果：直连模式下把选中的参考技能挂到当前助手消息上展示
            case "planning":
                if (modeRef.current === "direct" && event.selectedSkills.length > 0) {
                    setAssistantMsg((prev) =>
                        prev
                            ? { ...prev, referencedSkills: event.selectedSkills }
                            : prev,
                    );
                }
                break;

            // 模型原始输出：Agent 模式下每步 LLM 返回的完整 JSON，收集到 debugEvents 供 Debug 面板展示
            case "model_raw": {
                const debugEvent: DebugEvent = {
                    step: event.step,
                    text: event.text,
                };
                currentDebugEvents.current = [...currentDebugEvents.current, debugEvent];
                setAssistantMsg((prev) =>
                    prev
                        ? { ...prev, debugEvents: currentDebugEvents.current }
                        : prev,
                );
                break;
            }

            // 流式 token（直连模式）：模型每次返回的文本片段，累加到当前消息内容实现打字机效果
            case "streaming_token": {
                if (event.done) {
                    // done=true 表示流式输出结束
                    setIsStreaming(false);
                    break;
                }
                setIsStreaming(true);
                // 将文本片段追加到当前助手消息的 content
                setAssistantMsg((prev) => {
                    if (!prev) return prev;
                    return {
                        ...prev,
                        content: prev.content + event.text,
                    };
                });
                break;
            }

            // 工具开始执行：记录工具名和参数，状态设为 running
            case "tool_start": {
                const toolEvent: ToolEvent = {
                    toolName: event.toolName,
                    status: "running",
                    args: event.args,
                };
                currentToolEvents.current.set(event.toolName + event.step, toolEvent);
                setAssistantMsg((prev) =>
                    prev
                        ? {
                              ...prev,
                              toolEvents: Array.from(currentToolEvents.current.values()),
                          }
                        : prev,
                );
                break;
            }

            // 工具执行完成：更新状态为 success/error，记录返回值
            case "tool_end": {
                const key = event.toolName + event.step;
                const existing = currentToolEvents.current.get(key);
                const toolEvent: ToolEvent = {
                    toolName: event.toolName,
                    status: event.success ? "success" : "error",
                    args: existing?.args,
                    result: event.result,
                    error: event.success ? undefined : String(event.result),
                };
                currentToolEvents.current.set(key, toolEvent);
                setAssistantMsg((prev) =>
                    prev
                        ? {
                              ...prev,
                              toolEvents: Array.from(currentToolEvents.current.values()),
                          }
                        : prev,
                );
                break;
            }

            // 工具执行出错：记录错误信息
            case "tool_error": {
                const key = event.toolName + event.step;
                const existing = currentToolEvents.current.get(key);
                const toolEvent: ToolEvent = {
                    toolName: event.toolName,
                    status: "error",
                    args: existing?.args,
                    error: event.error,
                };
                currentToolEvents.current.set(key, toolEvent);
                setAssistantMsg((prev) =>
                    prev
                        ? {
                              ...prev,
                              toolEvents: Array.from(currentToolEvents.current.values()),
                          }
                        : prev,
                );
                break;
            }

            // 外置任务计划更新：服务端发来的是全量清单，直接整体替换
            case "plan_update": {
                currentPlanItems.current = event.items;
                setAssistantMsg((prev) =>
                    prev ? { ...prev, planItems: event.items } : prev,
                );
                break;
            }

            // Agent 反问用户：把问题与选项挂到当前助手消息上，渲染可交互的选项面板。
            // 服务端循环正挂起等待答复（POST /api/user-choice），isProcessing 保持 true。
            case "user_choice_request": {
                if (event.sessionId !== sessionIdRef.current) break;
                const choice: UserChoice = {
                    requestId: event.requestId,
                    question: event.question,
                    options: event.options,
                };
                setAssistantMsg((prev) =>
                    prev
                        ? { ...prev, userChoices: [...(prev.userChoices ?? []), choice] }
                        : prev,
                );
                break;
            }

            // 反问已答复（可能来自其他标签页）：定格选项面板为已选状态
            case "user_choice_answered": {
                if (event.sessionId !== sessionIdRef.current) break;
                setAssistantMsg((prev) => {
                    if (!prev?.userChoices) return prev;
                    return {
                        ...prev,
                        userChoices: prev.userChoices.map((c) =>
                            c.requestId === event.requestId
                                ? { ...c, answer: event.answer }
                                : c,
                        ),
                    };
                });
                break;
            }

            // Agent 最终回复：将占位消息固化到消息列表中，清空占位
            case "assistant": {
                const pending = assistantMsgRef.current;
                const msg: ChatMessage = {
                    id: `assistant-${Date.now()}`,
                    role: "assistant",
                    content: event.message,
                    timestamp: Date.now(),
                    toolEvents: pending?.toolEvents ?? [],
                    debugEvents: pending?.debugEvents ?? [],
                    // 定格本轮的最终计划状态，作为该轮对话的一部分留存展示
                    planItems: pending?.planItems ?? [],
                    // 定格本轮的反问与用户选择
                    userChoices: pending?.userChoices ?? [],
                    // 定格本轮选中的参考技能（直连模式）
                    referencedSkills: pending?.referencedSkills,
                };
                setAssistantMsg(null);
                setMessages((prevMsgs) => [...prevMsgs, msg]);
                break;
            }

            /**
             * Agent 循环结束。
             *
             * reason 为 final 时占位消息已被 assistant 事件固化，这里无需处理。
             * 为 max_steps_exceeded 时不会有 assistant 事件：服务端抛出的错误被
             * server.ts 的 catch 吞掉，只打了日志，前端唯一的告知机会就是这里。
             */
            case "run_end":
                setIsProcessing(false);
                setIsStreaming(false);
                if (event.reason !== "final") {
                    antdMessage.warning("已达到最大步数上限，任务未完成");
                    flushAssistantPlaceholder("（本轮因超出步数上限中止，未产出最终回答）");
                }
                break;

            /**
             * Agent 循环出错。
             *
             * parse_agent_response 是**可恢复**错误：服务端塞入纠正提示后 continue，
             * 循环还在跑。此时不能复位 isProcessing、更不能清掉占位消息，
             * 否则后续 tool_* / assistant 事件无处可挂。
             * 其余 stage（model_generate / confirmation / user_choice）服务端会直接抛出，本轮终止。
             */
            case "run_error":
                if (event.stage === "parse_agent_response") {
                    antdMessage.warning(`第 ${event.step} 步模型输出解析失败，正在重试`);
                    break;
                }
                setIsProcessing(false);
                setIsStreaming(false);
                antdMessage.error(`处理出错: ${event.error}`);
                flushAssistantPlaceholder("（本轮执行出错，未产出最终回答）");
                break;
        }
    }, [flushAssistantPlaceholder, setAssistantMsg]);

    const handleConnected = useCallback(() => {
        antdMessage.success("已连接到服务器");
    }, []);

    const handleDisconnected = useCallback(() => {
        antdMessage.warning("连接已断开，正在重连...");
    }, []);

    const { connected, sessionId, reconnect } = useWebSocket({
        onEvent: handleEvent,
        onConnected: handleConnected,
        onDisconnected: handleDisconnected,
    });

    /**
     * 发送用户消息。
     *
     * 如果有图片附件，先调用 /api/ocr 进行文字识别，
     * 再将识别结果作为附件文字追加到用户文字后面，一起发送到 /api/chat。
     */
    const sendMessage = useCallback(
        async (content: string, images?: ImageAttachment[]) => {
            if (!content.trim() || isProcessing) return;

            if (!sessionIdRef.current) {
                antdMessage.warning("请先新建对话（Agent 对话或直连对话）");
                return;
            }

            let attachmentText = "";
            let imagePreviews: string[] | undefined;

            // 如果有图片，先进行 OCR 识别
            if (images && images.length > 0) {
                setIsProcessing(true);
                imagePreviews = images.map((img) => img.dataUrl);

                try {
                    const ocrRes = await fetch("/api/ocr", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            images: images.map((img) => img.base64),
                        }),
                    });

                    if (!ocrRes.ok) {
                        const err = await ocrRes.json().catch(() => ({ error: "OCR 请求失败" }));
                        throw new Error(err.error || "OCR 请求失败");
                    }

                    const { text } = (await ocrRes.json()) as { text: string };
                    if (text && text.trim()) {
                        attachmentText = text.trim();
                    } else {
                        antdMessage.warning("图片未识别到文字");
                    }
                } catch (err) {
                    antdMessage.error(`图片识别失败: ${err instanceof Error ? err.message : "未知错误"}`);
                    setIsProcessing(false);
                    return;
                }
            }

            // 组合用户文字 + OCR 附件文字
            let fullMessage = content.trim();
            if (attachmentText) {
                fullMessage += `\n\n---\n[附件: ${images!.length} 张图片的识别文字]\n\n${attachmentText}`;
            }

            // 先在 UI 上显示用户消息（展示原始文字 + 附件信息）
            const userMsg: ChatMessage = {
                id: `user-${Date.now()}`,
                role: "user",
                content: content.trim(),
                timestamp: Date.now(),
                attachmentText: attachmentText || undefined,
                imagePreviews,
            };
            setMessages((prev) => [...prev, userMsg]);

            // 通过 REST POST 发送到后端（模式由会话决定，无需随请求传递）
            try {
                const res = await fetch("/api/chat", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        message: fullMessage,
                        sessionId: sessionIdRef.current,
                    }),
                });

                if (!res.ok) {
                    const err = await res.json().catch(() => ({ error: "发送失败" }));
                    throw new Error(err.error || `发送失败 (${res.status})`);
                }
            } catch (err) {
                antdMessage.error(`发送失败: ${err instanceof Error ? err.message : "未知错误"}`);
                setIsProcessing(false);
            }
        },
        [isProcessing],
    );

    /**
     * 答复 Agent 的反问（ask_user）：点选选项或手动输入后提交，
     * 服务端 resolve 挂起的循环继续执行。面板状态由 user_choice_answered 广播更新。
     */
    const answerUserChoice = useCallback(async (requestId: string, answer: string) => {
        if (!answer.trim()) return;
        try {
            const res = await fetch("/api/user-choice", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ requestId, answer: answer.trim() }),
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({ error: "提交失败" }));
                throw new Error(data.error || `提交失败 (${res.status})`);
            }
        } catch (err) {
            antdMessage.error(`提交选择失败: ${err instanceof Error ? err.message : "未知错误"}`);
        }
    }, []);

    /**
     * 清空当前会话的历史消息，但保留会话 ID 与模式/工作区归属。
     *
     * 由服务端同步清空内存与磁盘记录（空记录仍带 mode/workspaceId），
     * 不能只清 localStorage——那会让重连落到无磁盘记录的裸会话上，后续发消息被拒。
     */
    const clearMessages = useCallback(async () => {
        const targetSessionId = sessionIdRef.current;
        if (!targetSessionId) return;
        if (isProcessing) {
            antdMessage.warning("对话正在进行中，请结束后再清空");
            return;
        }

        try {
            const res = await fetch(`/api/session/${targetSessionId}/clear`, {
                method: "POST",
            });
            if (!res.ok) {
                const data = await res.json().catch(() => ({ error: "清空失败" }));
                throw new Error(data.error || `清空失败 (${res.status})`);
            }
            resetConversationUi();
            setHistoryChars(0);
        } catch (err) {
            antdMessage.error(`清空失败: ${err instanceof Error ? err.message : "未知错误"}`);
        }
    }, [isProcessing, resetConversationUi]);

    /** 切换到指定历史会话，具体内容由服务端推送的 session_restored 填充 */
    const switchSession = useCallback(
        (targetSessionId: string) => {
            resetConversationUi();
            setHistoryChars(0);
            reconnect(targetSessionId);
        },
        [reconnect, resetConversationUi],
    );

    /**
     * 在指定工作区下新建 Agent 对话。
     *
     * 服务端会立即落盘一条空会话记录（含 workspaceId 与 mode=agent），
     * 之后重连 WebSocket 时就能解析出该对话的模式与所属工作区。
     */
    const newSessionInWorkspace = useCallback(
        async (workspaceId: string) => {
            try {
                const res = await fetch(`/api/workspace/${workspaceId}/session`, {
                    method: "POST",
                });
                const data = await res.json();
                if (!res.ok) {
                    throw new Error(data.error || "新建对话失败");
                }

                resetConversationUi();
                setHistoryChars(0);
                setCurrentWorkspace(data.workspace as Workspace);
                setMode("agent");
                sessionIdRef.current = data.sessionId as string;
                reconnect(data.sessionId as string);
            } catch (err) {
                antdMessage.error(`新建对话失败: ${err instanceof Error ? err.message : "未知错误"}`);
            }
        },
        [reconnect, resetConversationUi],
    );

    /**
     * 新建无工作区对话：direct 直连大模型（技能仅作参考内容，不执行工具）；
     * agent 可读写任意目录，用户未指明文件位置时模型先询问。
     * 模式在创建时确定并落盘，之后重连 WebSocket 即可解析出来。
     */
    const newSessionWithoutWorkspace = useCallback(
        async (newMode: ChatMode) => {
            try {
                const res = await fetch("/api/session", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ mode: newMode }),
                });
                const data = await res.json();
                if (!res.ok) {
                    throw new Error(data.error || "新建对话失败");
                }

                resetConversationUi();
                setHistoryChars(0);
                setCurrentWorkspace(null);
                setMode(newMode);
                sessionIdRef.current = data.sessionId as string;
                reconnect(data.sessionId as string);
            } catch (err) {
                antdMessage.error(`新建对话失败: ${err instanceof Error ? err.message : "未知错误"}`);
            }
        },
        [reconnect, resetConversationUi],
    );

    /** 新建无工作区的 Agent 对话 */
    const newAgentSession = useCallback(
        () => newSessionWithoutWorkspace("agent"),
        [newSessionWithoutWorkspace],
    );

    /** 新建直连对话 */
    const newDirectSession = useCallback(
        () => newSessionWithoutWorkspace("direct"),
        [newSessionWithoutWorkspace],
    );

    /**
     * 手动压缩当前会话的历史对话。
     *
     * 后端把较早的消息交给 LLM 压成结构化摘要、只保留最近若干条原文，
     * 压缩后的结果会直接覆盖磁盘上的会话记录，UI 展示的对话内容不变。
     */
    const compressCurrentSession = useCallback(async () => {
        const targetSessionId = sessionIdRef.current;
        if (!targetSessionId) {
            antdMessage.warning("当前没有可压缩的对话");
            return;
        }
        if (isProcessing) {
            antdMessage.warning("对话正在进行中，请结束后再压缩");
            return;
        }

        setIsCompressing(true);
        try {
            const res = await fetch(`/api/session/${targetSessionId}/compress`, {
                method: "POST",
            });
            const data = await res.json();
            if (!res.ok) {
                throw new Error(data.error || "压缩失败");
            }

            setHistoryChars(data.charCountAfter as number);
            setCompressionThreshold(data.compressionThreshold as number);
            antdMessage.success(
                `已压缩：${data.charCountBefore} → ${data.charCountAfter} 字符`,
            );
        } catch (err) {
            antdMessage.error(`压缩失败: ${err instanceof Error ? err.message : "未知错误"}`);
        } finally {
            setIsCompressing(false);
        }
    }, [isProcessing]);

    return {
        messages,
        isProcessing,
        isStreaming,
        currentAssistantMsg,
        connected,
        sessionId,
        mode,
        debug,
        setDebug,
        currentWorkspace,
        historyChars,
        compressionThreshold,
        isCompressing,
        compressCurrentSession,
        sendMessage,
        answerUserChoice,
        clearMessages,
        switchSession,
        newSessionInWorkspace,
        newAgentSession,
        newDirectSession,
        reconnect,
    };
}
