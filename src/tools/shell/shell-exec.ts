import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Tool } from "../types.js";
import { validateShellCommand } from "../../security/shell-policy.js";

const execFileAsync = promisify(execFile);

const ShellExecInputSchema = z.object({
    command: z.string().min(1),
    timeoutMs: z.number().int().positive().max(20000).default(10000),
});

type CreateShellExecToolOptions = {
    workspaceRoot: string;
    /**
     * 受信任上下文（如工作区）：跳过命令白名单，允许 curl 等命令直接执行；
     * 危险命令黑名单始终生效。缺省为 false（CLI 模式仍走白名单）。
     */
    trusted?: boolean;
};

export function createShellExecTool(
    options: CreateShellExecToolOptions
): Tool {
    return {
        name: "shell_exec",
        description:
            "Execute a shell command with safety policy. Starts in the default working directory; use absolute paths or cd to operate elsewhere on disk.",
        riskLevel: "dangerous",
        inputSchema: ShellExecInputSchema,
        async execute(rawArgs: unknown) {
            try {
                const args = ShellExecInputSchema.parse(rawArgs);
                validateShellCommand(args.command, { trusted: options.trusted });

                const { stdout, stderr } = await execFileAsync("sh", ["-lc", args.command], {
                    cwd: options.workspaceRoot,
                    timeout: args.timeoutMs,
                    maxBuffer: 1024 * 1024,
                });

                return {
                    success: true,
                    output: {
                        stdout,
                        stderr,
                    },
                };
            } catch (error) {
                return {
                    success: false,
                    error: error instanceof Error ? error.message : String(error),
                };
            }
        },
    };
}