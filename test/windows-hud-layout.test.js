import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { isWsl } from "../lib/platforms/runtime.js";

test("Windows HUD divider columns align for every provider, font and DPI", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-alignment.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const report = JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim());
  assert.equal(report.aligned, true);
  assert.equal(report.checked, 9);
  for (const sample of report.observations) {
    for (const position of sample.positions) {
      assert.ok(position.divider1 > position.battery);
      assert.ok(position.divider2 > position.divider1);
      assert.ok(position.week > position.divider2);
    }
  }
});

test("Windows HUD refresh preserves controls and bitmaps while updating changed data", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-refresh.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    refreshes: 30, stable: true, updated: true, reordered: true, recovered: true
  });
});

test("Windows TUI density keeps 5h between full detail and summary at every font and DPI", { skip: process.platform !== "win32" && !isWsl() }, () => {
  let helper = fileURLToPath(new URL("./helpers/hud-responsive.ps1", import.meta.url));
  if (process.platform !== "win32") {
    const mapped = spawnSync("wslpath", ["-w", helper], { encoding: "utf8" });
    assert.equal(mapped.status, 0, mapped.stderr);
    helper = mapped.stdout.trim();
  }
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], {
    encoding: "utf8", timeout: 30000, windowsHide: true
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()), {
    checked: 27, fits: true, primaryOnly: true, exactSteps: true
  });
});
