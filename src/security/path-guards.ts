import path from "node:path";

export function resolveWorkspaceRoot(workspaceRoot?: string) {
    return path.resolve(workspaceRoot ?? process.cwd());
}

/**
 * 将工具调用的目标路径解析为绝对路径。
 *
 * 工作区（workspaceRoot）只是相对路径的解析基准（默认工作目录），不是读写边界：
 *   - 绝对路径：直接使用，可访问磁盘任意位置。
 *   - 相对路径：以 workspaceRoot 为基准解析，允许通过 "../" 指向基准目录之外。
 *
 * @param workspaceRoot - 默认工作目录（相对路径的解析基准）
 * @param targetPath - 工具调用中传入的目标路径（相对路径或绝对路径）
 * @returns 解析后的绝对路径
 */
export function resolveToolPath(workspaceRoot: string, targetPath: string) {
    return path.resolve(workspaceRoot, targetPath);
}

export function toWorkspaceRelativePath(workspaceRoot: string, fullPath: string) {
    return path.relative(path.resolve(workspaceRoot), path.resolve(fullPath));
}