import test from "node:test";
import assert from "node:assert/strict";

import { listFsRoots } from "../src/web/fs-roots.js";

test("listFsRoots：Windows 枚举可用盘符根", async () => {
    const probes: string[] = [];
    const roots = await listFsRoots({
        platform: "win32",
        probe: async (root) => {
            probes.push(root);
            return root === "C:\\" || root === "D:\\";
        },
    });
    assert.deepEqual(roots, ["C:\\", "D:\\"]);
    assert.equal(probes.length, 26);
});

test("listFsRoots：单个盘符探测失败不影响其他盘符", async () => {
    const roots = await listFsRoots({
        platform: "win32",
        probe: async (root) => {
            if (root === "E:\\") throw new Error("drive not ready");
            return root === "C:\\";
        },
    });
    assert.deepEqual(roots, ["C:\\"]);
});

test("listFsRoots：非 Windows 只有唯一根且不做探测", async () => {
    let called = false;
    const roots = await listFsRoots({
        platform: "darwin",
        probe: async () => {
            called = true;
            return true;
        },
    });
    assert.deepEqual(roots, ["/"]);
    assert.equal(called, false);
});
