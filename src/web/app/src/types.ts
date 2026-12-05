/**
 * 前后端通信的事件类型定义。
 *
 * 前端与后端的通信采用 REST + WebSocket 混合模式：
 *   - 发送消息：POST /api/chat（一次性请求，服务端立即返回 sessionId）
 *   - 接收事件：WebSocket /ws（长连接，服务端异步推送 Agent 运行过程中的各类事件）
 *
 * 流程：用户发送消息 → 前端 POST 到 /api/chat → 服务端启动 Agent 循环 →
 *       Agent 每产生一个事件就通过 WebSocket 广播给前端 → 前端实时更新 UI。
 */
export type AgentEvent =
    /** WebSocket 连接建立时，服务端推送的第一条事件，携带分配给本次连接的 sessionId */
    | { type: "session_init"; sessionId: string; workspaceId?: string | null; restored?: boolean }
    /** 会话从磁盘恢复后推送，前端据此加载历史消息、模式、所属工作区与字符占用 */
    | {
          type: "session_restored";
          sessionId: string;
          messageCount: number;
          charCount: number;
          compressionThreshold: number;
          workspace: Workspace | null;
          /** 会话创建时确定的模式，对话开始后不可修改 */
          mode: ChatMode;
      }
    /**
     * 会话历史字符数变化（每次消息落盘、或手动压缩完成后推送）。
     * 前端据此更新进度条，让用户知道距离自动压缩阈值还有多远。
     */
    | {
          type: "session_stats";
          sessionId: string;
          charCount: number;
          messageCount: number;
          compressionThreshold: number;
      }
    /** Agent 循环开始处理用户输入时触发，input 为用户发送的原始消息 */
    | { type: "run_start"; input: string }
    /**
     * 技能规划结果：LLM 分析用户输入后选中要加载的技能。
     * 直连模式下前端据此在消息气泡上展示「参考技能」标签；
     * fallback=true 表示规划调用失败、降级加载了默认技能。
     */
    | {
          type: "planning";
          selectedSkills: string[];
          plan: string;
          taskAnalysis: string;
          fallback: boolean;
      }
    /**
     * 模型原始输出（Agent 模式下每步 LLM 返回的完整 JSON 文本）。
     * 用于 Debug 模式下展示中间步骤的原始输出，正常模式下前端不显示。
     */
    | { type: "model_raw"; text: string; step: number }
    /** 工具开始执行时触发，toolName 为工具名，args 为调用参数 */
    | { type: "tool_start"; toolName: string; args: unknown; step: number }
    /** 工具执行完成时触发，success 标识是否成功，result 为返回值 */
    | {
          type: "tool_end";
          toolName: string;
          success: boolean;
          result: unknown;
          step: number;
      }
    /** 工具执行出错时触发，error 为错误描述 */
    | { type: "tool_error"; toolName: string; error: string; step: number }
    /**
     * 外置任务计划更新（Agent 调用 update_plan 后触发）。
     * items 为全量清单，直接整体替换前端状态即可，无需做增量合并。
     */
    | { type: "plan_update"; items: PlanItem[] }
    /**
     * Agent 反问用户（ask_user）：循环在服务端挂起，等用户点选选项或手动输入。
     * 前端渲染选项面板，答复走 POST /api/user-choice { requestId, answer }。
     * 断线重连后服务端会重发仍未答复的提问。
     */
    | {
          type: "user_choice_request";
          requestId: string;
          sessionId: string;
          question: string;
          options: string[];
      }
    /** 反问已被答复（可能来自其他标签页），前端据此把选项面板定格为已选状态 */
    | {
          type: "user_choice_answered";
          requestId: string;
          sessionId: string;
          answer: string;
      }
    /** Agent 循环结束时的最终回复消息（Agent 模式下由 parseAgentResponse 解析出的 final 结果） */
    | { type: "assistant"; message: string }
    /**
     * 直连大模型模式下的流式 token 事件。
     * text 为模型每次返回的文本片段，done=true 表示流式输出结束。
     * 前端收到后逐字累加到当前消息内容，实现打字机效果。
     */
    | { type: "streaming_token"; text: string; done: boolean }
    /**
     * Agent 循环运行出错时触发，error 为错误信息。
     *
     * stage 与后端 src/events/event-bus.ts 保持一致。其中 parse_agent_response
     * 是**可恢复**错误（服务端塞入纠正提示后循环继续），其余阶段本轮即终止。
     */
    | {
          type: "run_error";
          step: number;
          stage: "model_generate" | "parse_agent_response" | "confirmation" | "user_choice" | "server";
          error: string;
      }
    /** Agent 循环正常结束，reason 为 "final"（得到最终回答）或 "max_steps_exceeded"（超出最大步数） */
    | { type: "run_end"; reason: string; step: number };

/** 聊天模式：agent（工具调用循环）或 direct（直连大模型，流式输出） */
export type ChatMode = "agent" | "direct";

/**
 * 工作区：一组目录 + 一个主目录。
 *
 * 工作区只是默认工作目录，不是读写边界：用户未指明位置时 Agent 以 primaryDir
 * 为基准查询读写，用户指明其他路径时可按绝对路径访问任意目录。
 * 工作区内的读写无需用户逐次授权。Agent 对话可不关联工作区（未指明位置时先询问）。
 */
export type Workspace = {
    id: string;
    name: string;
    directories: string[];
    primaryDir: string;
    createdAt: string;
};

/** 侧边栏展示用的会话摘要（GET /api/sessions） */
export type SessionMeta = {
    sessionId: string;
    updatedAt: string;
    messageCount: number;
    charCount: number;
    preview: string;
    workspaceId?: string;
    /** 会话创建时确定的模式；旧版本会话没有此字段（按 agent 处理） */
    mode?: ChatMode;
};

/** 目录浏览接口（GET /api/fs/dirs）的一行 */
export type DirEntry = {
    name: string;
    path: string;
};

/** 单个 MCP 服务端的连接配置（settings.json 的 MCP_SERVERS 项） */
export type McpServerSetting = {
    name: string;
    url: string;
    transport?: "sse" | "streamable-http";
};

/** 服务端配置（settings.json 的 schema 字段），密钥字段不下发明文 */
export type AppSettings = {
    MODEL_API_KEY?: string;
    MODEL_BASE_URL?: string;
    MODEL_NAME?: string;
    BAIDU_API_KEY?: string;
    BAIDU_API_URL?: string;
    VISION_MODEL?: string;
    STT_MODEL?: string;
    MCP_SERVERS?: McpServerSetting[];
};

/** 密钥字段的掩码提示：set 表示已配置，hint 形如 sk-****abcd */
export type SecretHint = {
    set: boolean;
    hint: string;
};

/** GET /api/config 的响应 */
export type ConfigResponse = {
    settingsPath: string;
    config: AppSettings;
    secrets: {
        MODEL_API_KEY: SecretHint;
        BAIDU_API_KEY: SecretHint;
    };
};

/** 图片附件，用于 OCR 识别场景 */
export type ImageAttachment = {
    /** 唯一标识，用于 React key */
    id: string;
    /** Data URL（base64），用于预览显示 */
    dataUrl: string;
    /** 纯 base64 字符串（不含 data: 前缀），用于 OCR 上传 */
    base64: string;
    /** 原始文件名 */
    name?: string;
};

/** Debug 模式下展示的单步模型原始输出 */
export type DebugEvent = {
    step: number;
    text: string;
};

/**
 * 外置任务计划（todo）的单项。
 * 与后端 src/events/event-bus.ts 的 PlanItem 保持一致。
 */
export type PlanItemStatus = "pending" | "in_progress" | "completed";

export type PlanItem = {
    content: string;
    status: PlanItemStatus;
};

/**
 * Agent 反问用户的一次选择请求（仅助手消息）。
 * answer 为空表示尚未答复；答复后定格展示所选/所输入的内容。
 */
export type UserChoice = {
    requestId: string;
    question: string;
    options: string[];
    answer?: string;
};

/**
 * 前端消息类型。
 * 注意：这与后端的 ChatMessage（src/memory/types.ts）不同，
 * 前端版本增加了 id、timestamp、toolEvents、debugEvents 等 UI 专用字段。
 */
export type ChatMessage = {
    id: string;
    role: "user" | "assistant";
    content: string;
    timestamp: number;
    /** OCR 识别出的附件文字（仅用户消息） */
    attachmentText?: string;
    /** 图片预览 Data URL 列表（仅用户消息） */
    imagePreviews?: string[];
    /** Agent 模式下的工具调用事件列表，用于渲染工具状态标签 */
    toolEvents?: ToolEvent[];
    /** Debug 模式下展示的步骤原始输出列表 */
    debugEvents?: DebugEvent[];
    /**
     * 本轮任务的外置计划快照（仅助手消息）。
     * 运行中随 plan_update 实时刷新，run 结束时定格为最终状态。
     */
    planItems?: PlanItem[];
    /**
     * 本轮 Agent 反问用户的选择请求列表（仅助手消息）。
     * 运行中可交互答复，run 结束后定格展示；未答复即中止的显示为已失效。
     */
    userChoices?: UserChoice[];
    /**
     * 直连模式下本轮选中的参考技能名称（仅助手消息）。
     * 技能内容仅作为回答的参考资料（类 RAG），随 planning 事件到达，
     * run 结束时定格展示。
     */
    referencedSkills?: string[];
};

/** 单次工具调用的状态记录，前端用于渲染工具执行状态的 Tag 标签 */
export type ToolEvent = {
    toolName: string;
    status: "running" | "success" | "error";
    args?: unknown;
    result?: unknown;
    error?: string;
};

/**
 * 语音识别（/ws/audio WebSocket）的服务端事件类型。
 *   - ready：STT 会话就绪，浏览器可开始推送 PCM 音频块
 *   - partial：实时中间识别结果
 *   - final：本次录音的最终识别结果
 *   - error：识别出错
 */
export type AudioSTTEvent =
    | { type: "ready" }
    | { type: "partial"; text: string }
    | { type: "final"; text: string }
    | { type: "error"; error: string };
