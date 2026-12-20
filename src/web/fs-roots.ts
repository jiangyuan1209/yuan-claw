import fsp from "node:fs/promises";

/** 单个盘符探测的超时：未就绪的光驱/可移动盘可能长时间不返回 */
const PROBE_TIMEOUT_MS = 1500;

export type ListFsRootsOptions = {
    platform?: NodeJS.Platform;
    /** 探测某个根路径是否存在且可访问，缺省直接 stat 文件系统 */
    probe?: (root: string) => Promise<boolean>;
};

async function statDirectory(root: string): Promise<boolean> {
    try {
        const stat = await fsp.stat(root);
        return stat.isDirectory();
    } catch {
        return false;
    }
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            () => {
                clearTimeout(timer);
                resolve(fallback);
            },
        );
    });
}

/**
 * 列出文件系统根路径，供目录浏览器在根目录之外切换到其他位置。
 *
 * Windows 下从 C:\ 一路向上到根后无法继续，必须靠盘符列表进入 D:\ 等其他
 * 磁盘，因此逐一探测 A:–Z: 返回可用的盘符根；其他系统只有唯一根 "/"。
 */
export async function listFsRoots(options: ListFsRootsOptions = {}): Promise<string[]> {
    const platform = options.platform ?? process.platform;
    if (platform !== "win32") {
        return ["/"];
    }

    const probe = options.probe ?? statDirectory;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const results = await Promise.all(
        letters.map(async (letter) => {
            const root = `${letter}:\\`;
            const exists = await withTimeout(
                probe(root).catch(() => false),
                PROBE_TIMEOUT_MS,
                false,
            );
            return exists ? root : null;
        }),
    );
    return results.filter((root): root is string => root !== null);
}
