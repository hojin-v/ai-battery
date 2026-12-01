import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWsl } from "../lib/platforms/runtime.js";

test("Windows HUD uses canonical data and expires failed polls without rebuilding unchanged frames", { skip: process.platform !== "win32" && !isWsl() }, () => {
  const paths = ["./helpers/hud-freshness.ps1", "../lib/platforms/windows/hud/snapshot.ps1"].map(name => fileURLToPath(new URL(name, import.meta.url)));
  if (process.platform !== "win32") for (let i = 0; i < paths.length; i++) {
    const result = spawnSync("wslpath", ["-w", paths[i]], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    paths[i] = result.stdout.trim();
  }
  const result = spawnSync("powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", paths[0], "-Source", paths[1]], { encoding: "utf8", timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "")), { fresh: true, unknown: true, expired: true, stableFrames: true });
});
