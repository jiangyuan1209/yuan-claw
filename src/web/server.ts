#!/usr/bin/env node
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { createToolRegistry, createWorkspaceBoundTools } from "../tools/registry.js";
import { registerMcpTools } from "../tools/mcp/mcp-client.js";
import { SessionStore, isValidSessionId } from "../memory/session-store.js";
import { WorkspaceStore } from "../memory/workspace-store.js";
import { countMessagesChars } from "../memory/message-chars.js";
import { createWebEventBusBroadcast } from "../events/web-event-bus.js";
import { trackTerminalEvents } from "../events/terminal-events.js";
import { runLocalAgentLoop } from "../agent/run-local-agent-loop.js";
import { runDirectLLM } from "../agent/run-direct-llm.js";
import { compressHistory, COMPRESSION_THRESHOLD } from "../agent/compress-history.js";
import { createModelClient } from "../model/client.js";
import { extractImageText } from "../agent/extract-image-text.js";
import { STTService } from "../lib/stt.js";
import { AudioSTTBridge } from "./audio-stt-bridge.js";
import { ensureUserConfigInitialized } from "../config/init-user-config.js";
import {
    loadAppConfig,
    saveAppConfig,
    mergeAppConfig,
    maskSecret,
    userSettingsSchema,
} from "../config/load-config.js";
import { getUserSettingsPath } from "../config/config-path.js";
import { resolveWorkspaceRoot } from "../security/path-guards.js";
import { checkRequestBoundary, resolveBindHost } from "../security/web-guard.js";
import { listFsRoots } from "./fs-roots.js";
import type { ChatMessage, ChatMode, Workspace } from "../memory/types.js";
import type { Tool } from "../tools/types.js";
import type { AgentEvent } from "../events/event-bus.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = 3000;

/**
 * Web 端对话不设实际的轮次上限：Agent 单次任务可以连续调用工具直到给出最终回答。
 * 保留一个有限值只是为了在模型陷入死循环时最终能终止。
 */
const WEB_MAX_STEPS = 9999;

type ChatSession = {
    id: string;
    /**
     * ===== Web 端的对话记忆 =====
     *
     * 每个 WebSocket 连接对应一个 ChatSession，messages 数组存储该会话的完整对话历史。
     * 每次用户发消息时，这个数组会被传入 runLocalAgentLoop / runDirectLLM 的 previousMessages，
     * 使 LLM 能看到同一会话中之前所有轮次的对话上下文。
     *
     * Agent 循环 / 直连调用完成后，通过 onMessagesUpdated 回调更新此数组，
     * 将本次问答（Agent 模式下还包括中间步骤）追加进来，供下一轮使用。
     *
     * 注意：session 是内存级别的，服务重启后由磁盘记录（~/.yuan-claw/history）恢复。
     */
    messages: ChatMessage[];
    ws: WebSocket | null;
    /**
     * 对话所属的工作区。agent 模式可选：有工作区时作为用户未指明位置时的
     * 默认工作目录（不是读写边界，任意目录均可按用户指定路径访问）；
     * 没有时模型会在用户未指明位置时先询问。direct 模式不使用工作区，此字段为 null。
     */
    workspace: Workspace | null;
    /**
     * 对话模式，创建会话时确定并持久化，对话开始后不可修改。
     * null 表示尚未从磁盘解析（WebSocket 刚连上、还没读会话记录）。
     */
    mode: ChatMode | null;
};

/** 向仍处于打开状态的 WebSocket 发送一条 JSON 消息 */
function sendJson(ws: WebSocket | null, payload: Record<string, unknown>): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
    }
}

/**
 * Agent 反问用户（ask_user）时挂起的选择请求。
 * 循环 await 的 Promise 由 POST /api/user-choice 答复后 resolve。
 */
type PendingUserChoice = {
    sessionId: string;
    question: string;
    options: string[];
    resolve: (answer: string) => void;
    reject: (error: Error) => void;
    /** 断线后的宽限定时器：超时仍未重连/答复则 reject，避免循环永久挂起 */
    disconnectTimer: ReturnType<typeof setTimeout> | null;
};

/** 断线宽限：给前端自动重连留出时间，期间重连会重发待答复的提问 */
const USER_CHOICE_DISCONNECT_GRACE_MS = 15_000;

function makeUserChoiceRequester(
    session: ChatSession,
    pendingUserChoices: Map<string, PendingUserChoice>,
): (question: string, options: string[]) => Promise<string> {
    return (question, options) =>
        new Promise<string>((resolve, reject) => {
            const requestId = crypto.randomUUID();
            pendingUserChoices.set(requestId, {
                sessionId: session.id,
                question,
                options,
                resolve,
                reject,
                disconnectTimer: null,
            });
            sendJson(session.ws, {
                type: "user_choice_request",
                requestId,
                sessionId: session.id,
                question,
                options,
            });
        });
}

async function main() {
    // Initialize config (same as CLI does)
    await ensureUserConfigInitialized();
    // let：前端保存配置后热重建模型客户端等依赖（见 PUT /api/config）
    let config = await loadAppConfig();

    const app = express();

    /**
     * 访问边界（见 security/web-guard.ts）。
     *
     * 默认只监听 127.0.0.1；Host 校验挡住 DNS rebinding，Origin /
     * Sec-Fetch-Site 校验挡住任意网页对本地 API 的跨站调用。校验放在
     * express.json 之前，避免为已拒绝的请求解析 10MB 请求体。
     */
    const { host: bindHost, exposed } = resolveBindHost(process.env.YUAN_CLAW_WEB_HOST);
    const guardRequest = (req: import("express").Request): ReturnType<typeof checkRequestBoundary> =>
        checkRequestBoundary(
            {
                host: req.headers.host,
                origin: req.headers.origin,
                secFetchSite:
                    typeof req.headers["sec-fetch-site"] === "string"
                        ? req.headers["sec-fetch-site"]
                        : undefined,
            },
            { bindHost },
        );

    app.use((req, res, next) => {
        const verdict = guardRequest(req);
        if (!verdict.allowed) {
            console.warn(`[web] blocked ${req.method} ${req.url}: ${verdict.reason}`);
            res.status(403).json({ error: `Forbidden: ${verdict.reason}` });
            return;
        }
        next();
    });

    app.use(express.json({ limit: "10mb" }));

    // 未关联工作区时工具的兜底根目录（当前启动目录）
    const workspaceRoot = resolveWorkspaceRoot(process.cwd());

    // Shared resources (same as CLI)
    let baseTools = createToolRegistry({ workspaceRoot, config });
    // 记录 MCP 工具清单：百度密钥变化重建本地工具表时原样带走已连接的 MCP 工具，
    // 不重新连接（MCP 服务端列表的变更需重启服务生效）
    const localToolNames = new Set(baseTools.keys());
    // 接入配置的 MCP 服务端。Web 服务是长驻进程，MCP 连接在整个生命周期内保持，
    // 因此这里不主动 close（进程退出时由操作系统回收 socket）。
    await registerMcpTools(baseTools, config);
    const mcpTools = new Map(
        [...baseTools].filter(([name]) => !localToolNames.has(name)),
    );
    let modelClient = createModelClient({ config });
    const sessionStore = new SessionStore();
    const workspaceStore = new WorkspaceStore();

    /**
     * 按主目录缓存工具表。
     *
     * 只有与目录绑定的工具（读写文件、shell、git）需要按工作区主目录重建，
     * MCP 与联网工具与目录无关，直接复用基础注册表——否则每建一个工作区
     * 都会重新拉起一套 MCP 子进程连接。
     */
    const toolsByRoot = new Map<string, Map<string, Tool>>();
    function getToolsForRoot(root: string): Map<string, Tool> {
        let cached = toolsByRoot.get(root);
        if (!cached) {
            cached = new Map(baseTools);
            // 工作区已获用户授权（免确认），shell_exec 以 trusted 模式重建，
            // 跳过命令白名单，允许 curl 等命令直接执行（危险命令黑名单仍生效）。
            for (const tool of createWorkspaceBoundTools(root, { trusted: true })) {
                cached.set(tool.name, tool);
            }
            toolsByRoot.set(root, cached);
        }
        return cached;
    }

    // 语音识别桥接器：将浏览器麦克风采集的音频转发到 DashScope 实时 ASR。
    // 延迟初始化——STTService 在缺少 MODEL_API_KEY 时会抛错，若在启动时构造
    // 会导致未配置密钥的用户整个 Web 服务无法启动。仅在首次用到语音时才创建，
    // 出错信息回传给前端而不影响文字对话功能。
    let audioBridge: AudioSTTBridge | null = null;
    const getAudioBridge = (): AudioSTTBridge => {
        if (!audioBridge) {
            audioBridge = new AudioSTTBridge(new STTService({ config }));
        }
        return audioBridge;
    };

    // 视觉模型客户端：用于图片 OCR 文字识别。
    // 延迟初始化，与 audioBridge 同理。
    let visionClient: ModelClient | null = null;
    const getVisionClient = (): ModelClient => {
        if (!visionClient) {
            const visionModel = config.VISION_MODEL ?? config.MODEL_NAME ?? "qwen-vl-plus";
            visionClient = createModelClient({ model: visionModel, config });
        }
        return visionClient;
    };

    // In-memory session storage for web
    const sessions = new Map<string, ChatSession>();

    // Track sessions currently running an agent loop to prevent duplicates
    const runningSessions = new Set<string>();

    // Agent 反问用户时挂起的选择请求（requestId → resolver），由 /api/user-choice 答复
    const pendingUserChoices = new Map<string, PendingUserChoice>();

    // WebSocket server for real-time events
    const server = app.listen(Number(process.env.PORT ?? DEFAULT_PORT), bindHost, () => {
        const port = (server.address() as import("net").AddressInfo).port;
        const displayHost = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
        console.log(`Yuan Claw Web server running at http://${displayHost}:${port}`);
        console.log(`Chat WebSocket:  ws://${displayHost}:${port}/ws`);
        console.log(`Audio WebSocket: ws://${displayHost}:${port}/ws/audio`);
        if (exposed) {
            console.warn(
                `[web] WARNING: listening on ${bindHost} (not loopback). ` +
                    "The web UI has no authentication and can drive shell_exec; " +
                    "only expose it on a network you fully trust.",
            );
        }
    });

    // 使用 noServer 模式，手动按路径把 HTTP upgrade 请求分发到对应的 WSS：
    //   /ws       → 聊天事件
    //   /ws/audio → 语音识别（浏览器麦克风）
    // 若两个 WSS 都直接挂在同一 HTTP server 上，第一个会对不匹配的路径执行
    // abortHandshake(400) 并销毁 socket，导致第二个无法处理该连接。
    const chatWss = new WebSocketServer({ noServer: true });
    const audioWss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (request, socket, head) => {
        // WebSocket 握手同样要过访问边界：浏览器会给 ws 请求带 Origin，
        // 不校验的话任意网页都能连上本地 Agent 的事件通道。
        const verdict = checkRequestBoundary(
            {
                host: request.headers.host,
                origin: request.headers.origin,
                secFetchSite:
                    typeof request.headers["sec-fetch-site"] === "string"
                        ? request.headers["sec-fetch-site"]
                        : undefined,
            },
            { bindHost },
        );
        if (!verdict.allowed) {
            console.warn(`[web] blocked WebSocket upgrade ${request.url}: ${verdict.reason}`);
            socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }

        const pathname = new URL(request.url ?? "/", `http://${request.headers.host}`).pathname;

        if (pathname === "/ws/audio") {
            audioWss.handleUpgrade(request, socket, head, (ws) => {
                audioWss.emit("connection", ws, request);
            });
        } else if (pathname === "/ws") {
            chatWss.handleUpgrade(request, socket, head, (ws) => {
                chatWss.emit("connection", ws, request);
            });
        }
        // 其他路径：不处理，交给 Vite HMR 等其他处理器
    });

    chatWss.on("connection", (ws, request) => {
        // 从 URL 查询参数中提取 sessionId，用于恢复之前的对话
        const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
        const requestedSessionId = url.searchParams.get("sessionId");

        let sessionId: string;
        let restoredMessages: ChatMessage[] = [];
        let restoredWorkspace: Workspace | null = null;

        if (requestedSessionId) {
            if (!isValidSessionId(requestedSessionId)) {
                // sessionId 会被拼进历史文件路径，非法值直接拒绝握手
                sendJson(ws, { type: "error", error: "Invalid sessionId" });
                ws.close(1008, "Invalid sessionId");
                return;
            }
            sessionId = requestedSessionId;
            // 尝试从内存中恢复
            const existingSession = sessions.get(sessionId);
            if (existingSession) {
                restoredMessages = existingSession.messages;
                restoredWorkspace = existingSession.workspace;
            }
        } else {
            sessionId = crypto.randomUUID();
        }

        const session: ChatSession = {
            id: sessionId,
            messages: restoredMessages,
            ws,
            workspace: restoredWorkspace,
            mode: null,
        };
        sessions.set(sessionId, session);

        // 断线宽限期内重连：撤销挂起提问的超时取消，并把提问重发给新连接
        for (const [requestId, pending] of pendingUserChoices) {
            if (pending.sessionId !== sessionId) continue;
            if (pending.disconnectTimer) {
                clearTimeout(pending.disconnectTimer);
                pending.disconnectTimer = null;
            }
            sendJson(ws, {
                type: "user_choice_request",
                requestId,
                sessionId,
                question: pending.question,
                options: pending.options,
            });
        }

        console.log(`WebSocket connected: ${sessionId}${requestedSessionId ? " (restored)" : ""}`);

        // Send session ID to client, along with whether this is a restored session
        sendJson(ws, {
            type: "session_init",
            sessionId,
            workspaceId: restoredWorkspace?.id ?? null,
            restored: restoredMessages.length > 0,
        });

        /**
         * 指定了 sessionId 时，把该会话的完整历史、模式、所属工作区与字符占用回传前端。
         *
         * 内存命中（同一标签页重连）时消息已在 session 里，但工作区/模式可能还没解析，
         * 因此统一走一次「补齐磁盘记录 → 推送 session_restored」。
         * 空会话（刚创建、还没发过消息）同样要推送，否则前端不知道模式与主目录。
         */
        if (requestedSessionId) {
            (async () => {
                if (!session.workspace || session.mode === null) {
                    const data = await sessionStore.load(sessionId);
                    if (data) {
                        if (session.messages.length === 0 && data.messages.length > 0) {
                            session.messages = data.messages;
                            console.log(`[web] Session ${sessionId} restored from disk (${data.messages.length} messages)`);
                        }
                        // 旧版本会话没有 mode 字段，按 agent 处理
                        session.mode = data.mode ?? "agent";
                        if (data.workspaceId && !session.workspace) {
                            session.workspace = await workspaceStore.get(data.workspaceId);
                        }
                    }
                }

                sendJson(ws, {
                    type: "session_restored",
                    sessionId,
                    messageCount: session.messages.length,
                    charCount: countMessagesChars(session.messages),
                    compressionThreshold: COMPRESSION_THRESHOLD,
                    workspace: session.workspace,
                    mode: session.mode ?? "agent",
                });
            })().catch((err) => {
                console.error(`[web] Failed to restore session ${sessionId}:`, err);
            });
        }

        ws.on("close", () => {
            console.log(`WebSocket disconnected: ${sessionId}`);
            // 断开时持久化会话到磁盘，然后从内存中移除
            const existing = sessions.get(sessionId);
            if (existing && existing.ws === ws) {
                if (existing.messages.length > 0) {
                    sessionStore.save(sessionId, existing.messages, existing.workspace?.id, existing.mode ?? undefined).catch((err) => {
                        console.error(`[web] Failed to persist session ${sessionId}:`, err);
                    });
                }
                sessions.delete(sessionId);
            }

            // 有挂起的反问时不能立刻 reject（前端可能马上自动重连），
            // 宽限期后仍无新连接接管才取消选择、让循环以 run_error 收尾，
            // 否则 runningSessions 会被永久占住，该会话再也发不了消息。
            for (const [requestId, pending] of pendingUserChoices) {
                if (pending.sessionId !== sessionId) continue;
                const current = sessions.get(sessionId);
                if (current && current.ws !== ws) continue;
                pending.disconnectTimer = setTimeout(() => {
                    const entry = pendingUserChoices.get(requestId);
                    if (!entry) return;
                    pendingUserChoices.delete(requestId);
                    entry.reject(new Error("用户已断开连接，本次选择已取消"));
                }, USER_CHOICE_DISCONNECT_GRACE_MS);
            }
        });

        ws.on("error", (err) => {
            console.error(`WebSocket error (${sessionId}):`, err.message);
        });
    });

    // ── 语音识别 WebSocket（/ws/audio）────────────────────────────
    audioWss.on("connection", (ws) => {
        const audioSessionId = crypto.randomUUID();
        console.log(`[audio] WebSocket connected: ${audioSessionId}`);

        ws.on("message", async (data, isBinary) => {
            // 二进制帧：浏览器麦克风采集的 PCM 音频块，直接转发给 STT
            if (isBinary) {
                audioBridge?.sendChunk(audioSessionId, data as Buffer);
                return;
            }

            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(data.toString());
            } catch {
                return;
            }

            switch (msg.type) {
                case "start": {
                    // 首次启动语音时才创建 STT 服务，缺少密钥等错误回传前端而非中断连接
                    try {
                        getAudioBridge().startSession(audioSessionId, ws);
                    } catch (err) {
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(
                                JSON.stringify({
                                    type: "error",
                                    error: err instanceof Error ? err.message : String(err),
                                }),
                            );
                        }
                    }
                    break;
                }

                case "stop":
                    await audioBridge?.endSession(audioSessionId);
                    break;
            }
        });

        ws.on("close", () => {
            console.log(`[audio] WebSocket disconnected: ${audioSessionId}`);
            audioBridge?.removeSession(audioSessionId);
        });

        ws.on("error", (err) => {
            console.error(`[audio] WebSocket error (${audioSessionId}):`, err.message);
        });
    });

    /**
     * 解析会话所属的工作区：优先用内存里的，其次回落到磁盘记录。
     * 历史遗留的会话（迁移自旧的 .sessions 目录）没有工作区，返回 null。
     */
    async function resolveSessionWorkspace(session: ChatSession): Promise<Workspace | null> {
        if (session.workspace) return session.workspace;

        const data = await sessionStore.load(session.id);
        if (!data?.workspaceId) return null;

        const workspace = await workspaceStore.get(data.workspaceId);
        session.workspace = workspace;
        return workspace;
    }

    // REST API: send a chat message
    app.post("/api/chat", async (req, res) => {
        const { message, sessionId } = req.body as {
            message: string;
            sessionId?: string;
        };

        if (!message || typeof message !== "string") {
            res.status(400).json({ error: "Missing 'message' field" });
            return;
        }

        const session = sessionId ? sessions.get(sessionId) : undefined;
        if (!session) {
            res.status(400).json({ error: "会话不存在，请先新建对话（工作区下或直连对话）" });
            return;
        }

        // 模式在会话创建时确定并持久化，对话开始后不可修改，因此不再接受请求体里的 mode。
        // 旧版本会话没有 mode 字段，按 agent 处理。
        let workspace: Workspace | null = null;
        try {
            if (session.mode === null) {
                const data = await sessionStore.load(session.id);
                session.mode = data?.mode ?? "agent";
            }
            // agent 模式解析所属工作区；无工作区的对话用 baseTools（shell 走命令白名单），
            // 相对路径仍以启动目录为基准，但提示词要求模型先向用户询问文件位置
            if (session.mode === "agent") {
                workspace = await resolveSessionWorkspace(session);
            }
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
            return;
        }

        // Prevent duplicate agent loops for the same session
        if (runningSessions.has(session.id)) {
            console.warn(`[web] Duplicate request for session ${session.id}, skipping`);
            res.status(429).json({ error: "Already processing" });
            return;
        }

        res.json({ sessionId: session.id });

        // Run loop asynchronously (response already sent)
        runningSessions.add(session.id);
        const run =
            session.mode === "direct"
                ? runDirectLLMHandler(message, session, modelClient, sessionStore)
                : runAgentLoop(
                      message,
                      session,
                      workspace ? getToolsForRoot(workspace.primaryDir) : baseTools,
                      modelClient,
                      sessionStore,
                      makeUserChoiceRequester(session, pendingUserChoices),
                  );
        run.finally(() => {
                runningSessions.delete(session.id);
            })
            .catch((err) => {
                console.error("Agent loop error:", err);
                if (session.ws) {
                    sendJson(session.ws, {
                        type: "run_error",
                        step: 0,
                        stage: "server" as const,
                        error: err instanceof Error ? err.message : String(err),
                    });
                }
            });
    });

    // REST API: 答复 Agent 的反问（ask_user）。resolve 挂起的 Promise，循环继续执行
    app.post("/api/user-choice", (req, res) => {
        const { requestId, answer } = req.body as {
            requestId?: string;
            answer?: string;
        };

        if (
            !requestId ||
            typeof requestId !== "string" ||
            typeof answer !== "string" ||
            !answer.trim()
        ) {
            res.status(400).json({ error: "Missing 'requestId' or non-empty 'answer'" });
            return;
        }

        const pending = pendingUserChoices.get(requestId);
        if (!pending) {
            res.status(404).json({ error: "该提问已失效（已答复、已取消或对话已结束）" });
            return;
        }

        pendingUserChoices.delete(requestId);
        if (pending.disconnectTimer) {
            clearTimeout(pending.disconnectTimer);
        }
        pending.resolve(answer.trim());

        // 广播给该会话当前的连接（断线重连后可能已不是发起提问时的那条 ws）
        const current = sessions.get(pending.sessionId);
        sendJson(current?.ws ?? null, {
            type: "user_choice_answered",
            requestId,
            sessionId: pending.sessionId,
            answer: answer.trim(),
        });

        res.json({ success: true });
    });

    // REST API: OCR — 使用视觉模型从图片中提取文字
    app.post("/api/ocr", async (req, res) => {
        const { images } = req.body as { images: string[] };

        if (!images || !Array.isArray(images) || images.length === 0) {
            res.status(400).json({ error: "Missing 'images' array" });
            return;
        }

        try {
            const client = getVisionClient();
            const text = await extractImageText({
                modelClient: client,
                imageBase64: images,
            });
            res.json({ text });
        } catch (err) {
            console.error("[web] OCR error:", err);
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 读取配置。密钥只回传掩码提示，明文不出服务端
    app.get("/api/config", async (_req, res) => {
        try {
            const current = await loadAppConfig();
            res.json({
                settingsPath: getUserSettingsPath(),
                config: {
                    ...current,
                    MODEL_API_KEY: undefined,
                    BAIDU_API_KEY: undefined,
                    KB_INTERNAL_TOKEN: undefined,
                },
                secrets: {
                    MODEL_API_KEY: {
                        set: Boolean(current.MODEL_API_KEY),
                        hint: maskSecret(current.MODEL_API_KEY),
                    },
                    BAIDU_API_KEY: {
                        set: Boolean(current.BAIDU_API_KEY),
                        hint: maskSecret(current.BAIDU_API_KEY),
                    },
                    KB_INTERNAL_TOKEN: {
                        set: Boolean(current.KB_INTERNAL_TOKEN),
                        hint: maskSecret(current.KB_INTERNAL_TOKEN),
                    },
                },
            });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 修改配置并写回 settings.json。
    // 模型/密钥/视觉/STT/百度搜索热生效；MCP 服务端列表变更需重启服务（连接在启动时建立）
    app.put("/api/config", async (req, res) => {
        const parsed = userSettingsSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({
                error: `配置格式错误: ${parsed.error.issues
                    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
                    .join("; ")}`,
            });
            return;
        }

        try {
            // 以磁盘最新配置为基准合并，尊重页面之外的自行修改
            const current = await loadAppConfig();
            const next = mergeAppConfig(current, parsed.data);
            await saveAppConfig(next);

            const mcpChanged =
                JSON.stringify(current.MCP_SERVERS ?? []) !== JSON.stringify(next.MCP_SERVERS ?? []);
            const baiduChanged =
                current.BAIDU_API_KEY !== next.BAIDU_API_KEY ||
                current.BAIDU_API_URL !== next.BAIDU_API_URL;

            config = next;
            modelClient = createModelClient({ config });
            // 视觉 / STT 客户端是延迟创建的，置空后下次使用时按新配置重建
            visionClient = null;
            audioBridge = null;

            if (baiduChanged) {
                // web_search 依赖百度密钥：重建本地工具表并带走 MCP 工具，
                // 同时清掉按主目录缓存的工具表，让后续对话拿到新工具
                const rebuilt = createToolRegistry({ workspaceRoot, config });
                for (const [name, tool] of mcpTools) {
                    if (!rebuilt.has(name)) rebuilt.set(name, tool);
                }
                baseTools = rebuilt;
                toolsByRoot.clear();
            }

            res.json({ success: true, restartRequired: mcpChanged });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 获取会话历史（用于前端恢复对话）
    app.get("/api/session/:id", async (req, res) => {
        const { id } = req.params;

        if (!isValidSessionId(id)) {
            res.status(400).json({ error: "Invalid session id" });
            return;
        }

        // 先从内存中查找
        const memSession = sessions.get(id);
        if (memSession && memSession.messages.length > 0) {
            res.json({
                sessionId: id,
                messages: extractDisplayMessages(memSession.messages),
                charCount: countMessagesChars(memSession.messages),
                compressionThreshold: COMPRESSION_THRESHOLD,
                workspace: memSession.workspace,
                mode: memSession.mode ?? "agent",
            });
            return;
        }

        // 从磁盘加载
        try {
            const data = await sessionStore.load(id);
            if (data) {
                res.json({
                    sessionId: id,
                    messages: extractDisplayMessages(data.messages),
                    updatedAt: data.updatedAt,
                    charCount: countMessagesChars(data.messages),
                    compressionThreshold: COMPRESSION_THRESHOLD,
                    workspace: data.workspaceId
                        ? await workspaceStore.get(data.workspaceId)
                        : null,
                    mode: data.mode ?? "agent",
                });
            } else {
                res.status(404).json({ error: "Session not found" });
            }
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 列出所有已保存的会话（用于侧边栏）
    app.get("/api/sessions", async (_req, res) => {
        try {
            const list = await sessionStore.listSessionsWithMeta();
            res.json({ sessions: list });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 删除指定会话
    app.delete("/api/session/:id", async (req, res) => {
        const { id } = req.params;

        if (!isValidSessionId(id)) {
            res.status(400).json({ error: "Invalid session id" });
            return;
        }

        try {
            await sessionStore.delete(id);
            sessions.delete(id);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 清空指定会话的历史消息，但保留会话本身（模式与工作区归属不变）。
    // 空记录立即落盘，刷新/重连后仍能解析出模式与归属，后续发消息不受影响。
    app.post("/api/session/:id/clear", async (req, res) => {
        const { id } = req.params;

        if (!isValidSessionId(id)) {
            res.status(400).json({ error: "Invalid session id" });
            return;
        }

        if (runningSessions.has(id)) {
            res.status(429).json({ error: "对话正在进行中，请结束后再清空" });
            return;
        }

        try {
            const memSession = sessions.get(id);
            const diskData = await sessionStore.load(id);
            if (!memSession && !diskData) {
                res.status(404).json({ error: "Session not found" });
                return;
            }

            // 内存中的 mode 可能尚未解析（刚连上还没发过消息），用磁盘记录补齐
            const mode = memSession?.mode ?? diskData?.mode ?? "agent";
            const workspaceId = memSession?.workspace?.id ?? diskData?.workspaceId;

            if (memSession) {
                memSession.messages = [];
                memSession.mode = mode;
            }
            await sessionStore.save(id, [], workspaceId, mode);

            res.json({ success: true, mode, workspaceId: workspaceId ?? null });
        } catch (err) {
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 手动压缩指定会话的历史对话
    app.post("/api/session/:id/compress", async (req, res) => {
        const { id } = req.params;

        if (!isValidSessionId(id)) {
            res.status(400).json({ error: "Invalid session id" });
            return;
        }

        if (runningSessions.has(id)) {
            res.status(429).json({ error: "对话正在进行中，请结束后再压缩" });
            return;
        }

        try {
            // 内存中的消息比磁盘更新（运行中会实时写盘，但仍以内存为准）
            const memSession = sessions.get(id);
            const diskData = memSession ? null : await sessionStore.load(id);
            const messages = memSession?.messages ?? diskData?.messages;

            if (!messages) {
                res.status(404).json({ error: "Session not found" });
                return;
            }

            const before = countMessagesChars(messages);
            const compressed = await compressHistory(messages, modelClient);
            const after = countMessagesChars(compressed);

            const workspaceId = memSession?.workspace?.id ?? diskData?.workspaceId;
            const mode = memSession?.mode ?? diskData?.mode;
            await sessionStore.save(id, compressed, workspaceId, mode ?? undefined);
            if (memSession) {
                memSession.messages = compressed;
                sendJson(memSession.ws, {
                    type: "session_stats",
                    sessionId: id,
                    charCount: after,
                    messageCount: compressed.length,
                    compressionThreshold: COMPRESSION_THRESHOLD,
                });
            }

            res.json({
                sessionId: id,
                charCountBefore: before,
                charCountAfter: after,
                messageCount: compressed.length,
                compressionThreshold: COMPRESSION_THRESHOLD,
            });
        } catch (err) {
            console.error(`[web] Failed to compress session ${id}:`, err);
            res.status(500).json({
                error: err instanceof Error ? err.message : String(err),
            });
        }
    });

    // REST API: 列出所有工作区
    app.get("/api/workspaces", async (_req, res) => {
        try {
            res.json({
                workspaces: await workspaceStore.list(),
                compressionThreshold: COMPRESSION_THRESHOLD,
            });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 创建工作区（选择一个或多个目录，并指定其中一个为主目录）
    app.post("/api/workspaces", async (req, res) => {
        const { name, directories, primaryDir } = req.body as {
            name?: string;
            directories?: string[];
            primaryDir?: string;
        };

        if (!Array.isArray(directories) || directories.length === 0) {
            res.status(400).json({ error: "请至少选择一个目录" });
            return;
        }
        if (!primaryDir || typeof primaryDir !== "string") {
            res.status(400).json({ error: "请指定主目录" });
            return;
        }

        try {
            for (const dir of directories) {
                const stat = await fsp.stat(dir);
                if (!stat.isDirectory()) {
                    res.status(400).json({ error: `${dir} 不是目录` });
                    return;
                }
            }

            const workspace = await workspaceStore.create({
                name: typeof name === "string" ? name : "",
                directories,
                primaryDir,
            });
            res.json({ workspace });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 删除工作区（连同其下的所有对话）
    app.delete("/api/workspace/:id", async (req, res) => {
        const { id } = req.params;
        try {
            const all = await sessionStore.listSessionsWithMeta();
            for (const meta of all) {
                if (meta.workspaceId !== id) continue;
                await sessionStore.delete(meta.sessionId);
                sessions.delete(meta.sessionId);
            }
            await workspaceStore.delete(id);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 在指定工作区下新建一个 Agent 对话
    app.post("/api/workspace/:id/session", async (req, res) => {
        const { id } = req.params;
        try {
            const workspace = await workspaceStore.get(id);
            if (!workspace) {
                res.status(404).json({ error: "工作区不存在" });
                return;
            }

            const newSessionId = crypto.randomUUID();
            // 立即落盘，把「对话 → 模式/工作区」的归属关系持久化，
            // 后续 WebSocket 恢复与 /api/chat 都据此分流并解析主目录与授权范围。
            await sessionStore.createSession(newSessionId, workspace.id, "agent");
            res.json({ sessionId: newSessionId, workspace, mode: "agent" });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // REST API: 新建无工作区对话——direct 直连大模型；agent 可读写任意目录，
    // 用户未指明文件位置时模型先询问（shell 走命令白名单）。
    // 需要默认工作目录与免确认授权的 Agent 对话走 POST /api/workspace/:id/session。
    app.post("/api/session", async (req, res) => {
        const { mode } = req.body as { mode?: string };
        if (mode !== "direct" && mode !== "agent") {
            res.status(400).json({ error: "mode 必须为 agent 或 direct" });
            return;
        }

        try {
            const newSessionId = crypto.randomUUID();
            await sessionStore.createSession(newSessionId, undefined, mode);
            res.json({ sessionId: newSessionId, workspace: null, mode });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    /**
     * REST API: 浏览服务器本地目录，供前端创建工作区时选择目录。
     *
     * 浏览器的 <input type="file" webkitdirectory> 拿不到绝对路径，
     * 只能由服务端提供目录列表。默认从用户主目录开始。
     */
    app.get("/api/fs/dirs", async (req, res) => {
        const requested = typeof req.query.path === "string" ? req.query.path : "";
        const target = path.resolve(requested || os.homedir());

        try {
            const stat = await fsp.stat(target);
            if (!stat.isDirectory()) {
                res.status(400).json({ error: `${target} 不是目录` });
                return;
            }

            const names = await fsp.readdir(target);
            const entries: Array<{ name: string; path: string }> = [];
            for (const name of names.sort((a, b) => a.localeCompare(b, "zh-CN"))) {
                try {
                    const childStat = await fsp.stat(path.join(target, name));
                    if (childStat.isDirectory()) {
                        entries.push({ name, path: path.join(target, name) });
                    }
                } catch {
                    // 无权限或失效的软链接：跳过
                }
            }

            const parent = path.dirname(target);
            res.json({
                path: target,
                parent: parent === target ? null : parent,
                roots: await listFsRoots(),
                entries,
            });
        } catch (err) {
            res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
    });

    // Serve static files (built React app)
    const distPath = path.resolve(__dirname, "../../web-dist");
    if (fs.existsSync(distPath)) {
        app.use(express.static(distPath));
        // SPA fallback: serve index.html for non-API routes
        app.get("/{*path}", (_req, res) => {
            res.sendFile(path.resolve(distPath, "index.html"));
        });
    }
}

type ModelClient = {
    generate: (messages: ChatMessage[]) => Promise<string>;
    generateStream: (messages: ChatMessage[]) => AsyncIterable<string>;
};

/**
 * 从原始对话历史中提取可供前端展示的消息。
 *
 * Agent 模式下 messages 数组包含大量中间步骤（工具调用 JSON、工具执行结果等），
 * 前端只需要展示：用户的原始输入 + 助手的最终回复。
 *
 * 过滤规则：
 *   - assistant 消息：如果是 JSON 且 type="final"，提取 message 字段；
 *     如果是 tool_call 或 ask_confirmation，跳过
 *   - user 消息：如果是工具执行结果（JSON 含 _meta 或 tool_result 特征），跳过；
 *     否则保留为用户原始输入
 */
function extractDisplayMessages(messages: ChatMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
    const result: Array<{ role: "user" | "assistant"; content: string }> = [];

    for (const msg of messages) {
        const content = typeof msg.content === "string" ? msg.content : "";
        if (!content) continue;

        if (msg.role === "assistant") {
            // 尝试解析为 Agent 协议 JSON
            const trimmed = content.trim();
            if (trimmed.startsWith("{")) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (parsed.type === "final" && typeof parsed.message === "string") {
                        result.push({ role: "assistant", content: parsed.message });
                        continue;
                    }
                    // tool_call / ask_confirmation / ask_user → 跳过
                    if (
                        parsed.type === "tool_call" ||
                        parsed.type === "ask_confirmation" ||
                        parsed.type === "ask_user"
                    ) {
                        continue;
                    }
                } catch {
                    // 不是合法 JSON，当作普通文本
                }
            }
            result.push({ role: "assistant", content });
        } else if (msg.role === "user") {
            const trimmed = content.trim();

            // 过滤工具执行结果（JSON 格式）
            if (trimmed.startsWith("{")) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (parsed._meta || parsed.tool_result !== undefined) {
                        continue;
                    }
                } catch {
                    // 不是合法 JSON，继续后续检查
                }
            }

            // 过滤工具执行结果（纯文本格式：Tool "xxx" completed/failed）
            if (/^Tool ".+?" (completed successfully|failed)\./.test(trimmed)) {
                continue;
            }

            // 过滤压缩摘要
            if (trimmed.startsWith("[以下是之前对话的压缩摘要")) {
                continue;
            }

            result.push({ role: "user", content });
        }
    }

    return result;
}

/**
 * 会话消息落盘 + 向前端推送最新的字符占用。
 *
 * 写盘是 fire-and-forget：Agent 循环每一步都会触发一次持久化，
 * 同步等待会显著拖慢循环，而丢失最后一次写入的代价可以接受。
 * session_stats 让前端的进度条在长任务执行过程中也能实时更新。
 */
function persistSession(
    session: ChatSession,
    sessionStore: SessionStore,
    messages: ChatMessage[],
): void {
    session.messages = messages;

    sessionStore.save(session.id, messages, session.workspace?.id, session.mode ?? undefined).catch((err) => {
        console.error(`[web] Failed to persist session ${session.id}:`, err);
    });

    sendJson(session.ws, {
        type: "session_stats",
        sessionId: session.id,
        charCount: countMessagesChars(messages),
        messageCount: messages.length,
        compressionThreshold: COMPRESSION_THRESHOLD,
    });
}

/**
 * 为本轮运行创建事件总线，同时返回「是否已发过终止信号」的查询函数。
 *
 * 循环抛出的异常分两种：已经 emit 过 run_error / run_end 的（模型调用失败、
 * 超出步数上限），和什么都没发的（历史压缩、消息落盘、技能规划异常）。
 * 后者若不补发，前端收不到任何信号，isProcessing 会永远停在 true。
 */
function createRunEventBus(ws: WebSocket | null) {
    return trackTerminalEvents(createWebEventBusBroadcast(new Set(ws ? [ws] : [])));
}

/** 兜底上报：仅在本轮尚未发过终止信号时补发一条 run_error，避免重复提示 */
function reportLoopFailure(
    ws: WebSocket | null,
    hasTerminated: () => boolean,
    error: unknown,
): void {
    if (hasTerminated()) return;

    sendJson(ws, {
        type: "run_error",
        step: 0,
        stage: "server",
        error: error instanceof Error ? error.message : String(error),
    });
}

async function runAgentLoop(
    userInput: string,
    session: ChatSession,
    tools: Map<string, import("../tools/types.js").Tool>,
    modelClient: ModelClient,
    sessionStore: SessionStore,
    requestUserChoice: (question: string, options: string[]) => Promise<string>,
) {
    const { bus: eventBus, hasTerminated } = createRunEventBus(session.ws);

    try {
        const result = await runLocalAgentLoop({
            userInput,
            modelClient,
            tools,
            eventBus,
            maxSteps: WEB_MAX_STEPS,
            previousMessages: session.messages,
            approvalMode: "always-allow",
            requestApproval: undefined,
            // ask_user 不受 always-allow 影响：选择必须真正到达用户
            requestUserChoice,
            workspace: session.workspace
                ? {
                      name: session.workspace.name,
                      primaryDir: session.workspace.primaryDir,
                      directories: session.workspace.directories,
                  }
                : undefined,
            // 无工作区：没有默认目录可依赖，用户未指明位置时让模型先询问
            requireExplicitLocation: !session.workspace,
            onMessagesUpdated: async (messages: ChatMessage[]) => {
                persistSession(session, sessionStore, messages);
            },
        });

        console.log(`[web] Session ${session.id}: ${result.finalMessage.slice(0, 100)}...`);
    } catch (error) {
        console.error(`[web] Session ${session.id} error:`, error);
        reportLoopFailure(session.ws, hasTerminated, error);
    }
}

async function runDirectLLMHandler(
    userInput: string,
    session: ChatSession,
    modelClient: ModelClient,
    sessionStore: SessionStore,
) {
    const { bus: eventBus, hasTerminated } = createRunEventBus(session.ws);

    try {
        const result = await runDirectLLM({
            userInput,
            modelClient,
            eventBus,
            previousMessages: session.messages,
            onMessagesUpdated: async (messages: ChatMessage[]) => {
                persistSession(session, sessionStore, messages);
            },
        });

        console.log(`[web:direct] Session ${session.id}: ${result.finalMessage.slice(0, 100)}...`);
    } catch (error) {
        console.error(`[web:direct] Session ${session.id} error:`, error);
        reportLoopFailure(session.ws, hasTerminated, error);
    }
}

main().catch((error) => {
    console.error("Failed to start web server:", error);
    process.exit(1);
});
