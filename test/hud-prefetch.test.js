import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { describeWindowsHudOptions, parseWindowsHudArgs, prefetchInitialJson } from "../lib/hud/launcher.js";
import { buildWindowsAutostartScript } from "../lib/platforms/windows/hud-launcher.js";

function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeCountingFixture(dir, name, body) {
  const countFile = path.join(dir, `${name}.count`);
  const scriptFile = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptFile, [
    "import fs from 'node:fs';",
    `const countFile = ${JSON.stringify(countFile)};`,
    "const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;",
    "fs.writeFileSync(countFile, String(prev + 1));",
    body
  ].join("\n"));
  const readCount = () => (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0);
  return { scriptFile, readCount };
}

test("prefetchInitialJson returns on first valid JSON snapshot without waiting for weekly data", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-prefetch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cases = [
    {
      name: "fresh-install",
      payload: {
        generatedAt: "2026-12-01T00:00:00.000Z",
        results: [
          { provider: "codex", ok: false, percentRemaining: null, running: false },
          { provider: "claude", ok: false, percentRemaining: null, running: false }
        ]
      }
    },
    {
      name: "gemini-only",
      payload: {
        generatedAt: "2026-12-01T00:00:00.000Z",
        results: [
          { provider: "antigravity", ok: true, percentRemaining: 92, primary: { id: "pro", resetsAt: "2099-01-01T09:00:00Z" }, running: true }
        ]
      }
    },
    {
      name: "empty-results",
      payload: {
        generatedAt: "2026-12-01T00:00:00.000Z",
        results: []
      }
    }
  ];

  for (const item of cases) {
    const fixture = writeCountingFixture(
      dir,
      item.name,
      `console.log(JSON.stringify(${JSON.stringify(item.payload)}, null, 2));`
    );
    const output = withEnv({ AI_BATTERY_HUD_NO_PREFETCH: undefined }, () =>
      prefetchInitialJson("", false, fixture.scriptFile)
    );
    assert.equal(fixture.readCount(), 1, `${item.name} should run exactly once`);
    assert.equal(typeof output, "string");
    assert.ok(!output.includes("\n"), `${item.name} should return compact JSON`);
    assert.deepEqual(JSON.parse(output), item.payload);
  }
});

test("prefetchInitialJson returns null immediately on failures, invalid snapshots, or opt-out", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-prefetch-err-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const failFixture = writeCountingFixture(dir, "nonzero", "process.exit(1);");
  const badJsonFixture = writeCountingFixture(dir, "bad-json", "console.log('not json');");
  const wrongShapeFixture = writeCountingFixture(dir, "wrong-shape", "console.log(JSON.stringify({ ok: true }));");

  withEnv({ AI_BATTERY_HUD_NO_PREFETCH: undefined }, () => {
    assert.equal(prefetchInitialJson("", false, failFixture.scriptFile), null);
    assert.equal(failFixture.readCount(), 1);

    assert.equal(prefetchInitialJson("", false, badJsonFixture.scriptFile), null);
    assert.equal(badJsonFixture.readCount(), 1);

    assert.equal(prefetchInitialJson("", false, wrongShapeFixture.scriptFile), null);
    assert.equal(wrongShapeFixture.readCount(), 1);
  });

  const skippedFixture = writeCountingFixture(dir, "skipped", "console.log(JSON.stringify({ results: [] }));");
  withEnv({ AI_BATTERY_HUD_NO_PREFETCH: "1" }, () => {
    assert.equal(prefetchInitialJson("", false, skippedFixture.scriptFile), null);
    assert.equal(skippedFixture.readCount(), 0);
  });
});

test("prefetchInitialJson supports WSL bash command mode in a single attempt", { skip: process.platform === "win32" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-prefetch-wsl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const payload = {
    generatedAt: "2026-12-01T00:00:00.000Z",
    results: [{ provider: "antigravity", ok: true, percentRemaining: 88 }]
  };
  const fixture = writeCountingFixture(dir, "wsl", `console.log(JSON.stringify(${JSON.stringify(payload)}));`);
  const command = `'${process.execPath.replace(/'/g, "'\\''")}' '${fixture.scriptFile.replace(/'/g, "'\\''")}'`;
  const output = withEnv({ AI_BATTERY_HUD_NO_PREFETCH: undefined }, () =>
    prefetchInitialJson(command, true, fixture.scriptFile)
  );
  assert.equal(fixture.readCount(), 1);
  assert.deepEqual(JSON.parse(output), payload);
});

test("parseWindowsHudArgs parses horizontal brand icon panel options cleanly", () => {
  const icon = parseWindowsHudArgs(["icon", "--backdrop", "white"]);
  assert.ok(icon.filteredArgs.includes("-Mode"));
  assert.equal(icon.filteredArgs[icon.filteredArgs.indexOf("-Mode") + 1], "icon");

  const layoutIcon = parseWindowsHudArgs(["--layout=icon", "black"]);
  assert.equal(layoutIcon.filteredArgs[layoutIcon.filteredArgs.indexOf("-Mode") + 1], "icon");

  const rail = parseWindowsHudArgs(["rail"]);
  assert.equal(rail.filteredArgs[rail.filteredArgs.indexOf("-Mode") + 1], "rail");

  const stack = parseWindowsHudArgs(["stack"]);
  assert.equal(stack.filteredArgs[stack.filteredArgs.indexOf("-Mode") + 1], "floating");

  const layoutStack = parseWindowsHudArgs(["--layout", "stack"]);
  assert.equal(layoutStack.filteredArgs[layoutStack.filteredArgs.indexOf("-Mode") + 1], "floating");
});

test("Windows HUD brand SVG paths match lib/cli.js and docs/antigravity-icon.svg verbatim", () => {
  const rendering = fs.readFileSync(new URL("../lib/platforms/windows/hud/rendering.ps1", import.meta.url), "utf8");
  const cli = fs.readFileSync(new URL("../lib/cli.js", import.meta.url), "utf8");
  const antigravitySvg = fs.readFileSync(new URL("../docs/antigravity-icon.svg", import.meta.url), "utf8");

  const codexMatch = cli.match(/codex:\s*\{\s*viewBox:\s*320,\s*color:\s*CODEX_MENU_BAR_COLOR,\s*path:\s*"([^"]+)"/);
  const claudeMatch = cli.match(/claude:\s*\{\s*viewBox:\s*24,\s*color:\s*CLAUDE_MENU_BAR_COLOR,\s*path:\s*"([^"]+)"/);
  const agyMatch = antigravitySvg.match(/<path d="([^"]+)" fill="#3186FF"\/>/);

  assert.ok(codexMatch?.[1], "Codex SVG path should exist in lib/cli.js");
  assert.ok(claudeMatch?.[1], "Claude SVG path should exist in lib/cli.js");
  assert.ok(agyMatch?.[1], "Antigravity SVG path should exist in docs/antigravity-icon.svg");

  assert.ok(rendering.includes(`CodexSvgPath = "${codexMatch[1]}"`), "rendering.ps1 must embed exact Codex SVG path");
  assert.ok(rendering.includes(`ClaudeSvgPath = "${claudeMatch[1]}"`), "rendering.ps1 must embed exact Claude SVG path");
  assert.ok(rendering.includes(`AntigravitySilhouettePath = "${agyMatch[1]}"`), "rendering.ps1 must embed exact Antigravity SVG path");
});

test("buildWindowsAutostartScript keeps flags unquoted, pure ASCII for Unicode paths, and cleanup-compatible", () => {
  const unicodeDir = "C:\\Users\\홍길동\\AppData\\Roaming\\npm\\node_modules\\ai-battery\\lib\\platforms\\windows\\hud";
  const batteryCommandBase64 = Buffer.from('& "C:\\Users\\홍길동\\node.exe" "C:\\Users\\홍길동\\ai-battery.js" --json', "utf8").toString("base64");
  const parsed = parseWindowsHudArgs(["autostart", "on", "black", "--backdrop", "-Once", "-StopExisting", "-UseWsl"]);

  const script = buildWindowsAutostartScript({
    hudSourceDir: unicodeDir,
    batteryCommandBase64,
    filteredArgs: parsed.filteredArgs,
    useWsl: true
  });

  assert.ok(script.startsWith("# Generated by: ai-battery hud autostart on\r\n"));
  assert.match(script, /^[\x00-\x7F]*$/, "autostart.ps1 must stay pure ASCII for PowerShell 5.1");
  assert.match(script, /ai-battery-hud\.ps1/);
  assert.match(script, / -UseWsl/);

  const srcMatch = script.match(/\$srcDir = \[System\.Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)/);
  assert.ok(srcMatch);
  assert.equal(Buffer.from(srcMatch[1], "base64").toString("utf8"), unicodeDir);

  const extraMatch = script.match(/\$extraArgs = \[System\.Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)/);
  assert.ok(extraMatch);
  const decodedExtra = Buffer.from(extraMatch[1], "base64").toString("utf8");
  assert.equal(decodedExtra, " -Backdrop 'on' -Text 'dark'");
  assert.doesNotMatch(decodedExtra, /'-Backdrop'|'-Text'|-Once|-StopExisting|-UseWsl/);
});

test("parseWindowsHudArgs accepts antigravity as --dock-provider", () => {
  assert.equal(parseWindowsHudArgs(["--dock-provider", "antigravity"]).dockProvider, "antigravity");
  assert.equal(parseWindowsHudArgs(["--dock-provider=antigravity"]).dockProvider, "antigravity");
});

test("Windows HUD launcher and PowerShell scripts maintain safety and consistency contracts", () => {
  const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  const hudLauncher = read("../lib/platforms/windows/hud-launcher.js");
  const cleanup = read("../lib/platforms/windows/autostart-cleanup.js");
  const mainPs1 = read("../lib/platforms/windows/hud/main.ps1");
  const snapshotPs1 = read("../lib/platforms/windows/hud/snapshot.ps1");
  const controlsPs1 = read("../lib/platforms/windows/hud/controls.ps1");

  assert.match(hudLauncher, /Join-Path \$env:LOCALAPPDATA 'ai-battery\\\\hud'/);
  assert.doesNotMatch(hudLauncher, /'ai-battery\\hud'/);
  assert.match(hudLauncher, /\$status = 'running \(mutex\)'/);
  assert.doesNotMatch(hudLauncher, /running \(Windows, mutex\)/);
  assert.match(hudLauncher, /\$ErrorActionPreference = 'Stop'[\s\S]*Refusing to follow an autostart symlink/);
  assert.match(cleanup, /\[string\]\(Get-Content -Raw -LiteralPath \$auto\)\)\.StartsWith/);

  assert.match(mainPs1, /function Test-HudMutexRunning/);
  assert.match(mainPs1, /if \(\$DockWindowHandle -eq 0 -and -not \(Test-HudMutexRunning\)\)/);
  assert.match(mainPs1, /function Write-HudTextAtomic/);
  assert.match(mainPs1, /Write-HudTextAtomic \(Get-HudSnapshotPath\)/);
  assert.match(mainPs1, /\$Result\.provider -eq "antigravity" -and -not \$Result\.primary\.windowMinutes -and \$Result\.primary\.id/);
  assert.match(mainPs1, /add_PowerModeChanged/);
  assert.match(mainPs1, /remove_PowerModeChanged/);
  assert.match(mainPs1, /\[string\]\$FallbackCliPathBase64 = ""/);

  assert.match(snapshotPs1, /if \(-not \$Snapshot -or \$null -eq \$Snapshot\.results\)/);
  assert.match(snapshotPs1, /\$shouldWriteSnapshot = \$false/);
  assert.match(snapshotPs1, /function Invoke-WslOrFallbackRaw/);
  assert.match(controlsPs1, /if \(\$texts\.Rows\.Count -eq 0\)/);
  assert.match(controlsPs1, /function Handle-HudSystemResume/);
});

test("Windows rail HUD overrides WM_GETMINMAXINFO and sizes width dynamically to rendered content", () => {
  const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  const mainPs1 = read("../lib/platforms/windows/hud/main.ps1");
  const renderingPs1 = read("../lib/platforms/windows/hud/rendering.ps1");
  const controlsPs1 = read("../lib/platforms/windows/hud/controls.ps1");

  assert.match(mainPs1, /class AiBatteryHudForm : Form/);
  assert.match(mainPs1, /WM_GETMINMAXINFO = 0x0024/);
  assert.match(mainPs1, /mmi\.ptMinTrackSize\.X = 1;/);
  assert.match(mainPs1, /\$form = New-HudForm/);
  assert.match(mainPs1, /\$hitForm = New-HudForm/);
  assert.match(mainPs1, /\$form\.add_Shown\(\{[\s\S]*Resize-HudToContent[\s\S]*Show-HitForm/);

  assert.match(renderingPs1, /function Get-VerticalRailRowStrings\(\$Row\)/);
  assert.match(renderingPs1, /function Measure-VerticalRailHudSize\(\$Texts\)[\s\S]*MeasureText\(\$items\.ResetVal/);
  assert.match(renderingPs1, /\$w = \$maxContentW \+ \(\$m\.PadX \* 2\) \+ \(Scale-HudValue 2\)/);
  assert.match(controlsPs1, /if \(\(\$form\.Width -ne \$desiredWidth\) -or \(\$form\.Height -ne \$desiredHeight\)\)/);
});

test("parseWindowsHudArgs and autostart support scale, codex-icon, interval, provider, and theme options", () => {
  const scaled = parseWindowsHudArgs(["rail", "--scale", "1.5", "--codex-icon", "black", "--interval", "5", "--provider", "gemini", "light"]);
  assert.equal(scaled.scale, 1.5);
  assert.equal(scaled.codexIcon, "black");
  assert.equal(scaled.interval, 5);
  assert.equal(scaled.provider, "antigravity");
  assert.equal(scaled.filteredArgs[scaled.filteredArgs.indexOf("-Mode") + 1], "rail");
  assert.equal(scaled.filteredArgs[scaled.filteredArgs.indexOf("-Scale") + 1], "1.5");
  assert.equal(scaled.filteredArgs[scaled.filteredArgs.indexOf("-CodexIcon") + 1], "black");
  assert.equal(scaled.filteredArgs[scaled.filteredArgs.indexOf("-Interval") + 1], "5");
  assert.equal(scaled.filteredArgs[scaled.filteredArgs.indexOf("-Text") + 1], "dark");
  assert.match(describeWindowsHudOptions(scaled.filteredArgs), /vertical rail panel/);
  assert.match(describeWindowsHudOptions(scaled.filteredArgs), /scale 150%/);
  assert.match(describeWindowsHudOptions(scaled.filteredArgs), /codex icon black/);
  assert.match(describeWindowsHudOptions(scaled.filteredArgs), /black text/);

  assert.equal(parseWindowsHudArgs(["--scale=large"]).scale, 1.25);
  assert.equal(parseWindowsHudArgs(["--size", "small"]).scale, 0.85);
  assert.equal(parseWindowsHudArgs(["--size=xl"]).scale, 1.5);
  assert.equal(parseWindowsHudArgs(["-Scale", "0.75"]).scale, 0.75);
  assert.equal(parseWindowsHudArgs(["--codex-icon=white"]).codexIcon, "white");
  assert.equal(parseWindowsHudArgs(["--interval=3"]).interval, 3);
  assert.equal(parseWindowsHudArgs(["-p", "codex"]).provider, "codex");
  assert.equal(parseWindowsHudArgs(["--provider=agy"]).provider, "antigravity");

  for (const bad of [
    ["--scale", "0.1"], ["--scale=4"], ["--scale=huge"], ["--size", "0"],
    ["--codex-icon", "red"], ["--codex-icon=blue"],
    ["--interval", "0"], ["--interval=0.5"], ["--interval", "abc"],
    ["--provider", "invalid"], ["--provider=unknown"]
  ]) {
    assert.throws(() => parseWindowsHudArgs(bad), /ai-battery hud --help/, JSON.stringify(bad));
  }

  const script = buildWindowsAutostartScript({
    hudSourceDir: "C:\\ai-battery\\hud",
    batteryCommandBase64: Buffer.from("ai-battery --json --provider antigravity", "utf8").toString("base64"),
    filteredArgs: scaled.filteredArgs,
    useWsl: false
  });
  const extraMatch = script.match(/\$extraArgs = \[System\.Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)/);
  assert.ok(extraMatch);
  const decodedExtra = Buffer.from(extraMatch[1], "base64").toString("utf8");
  assert.match(decodedExtra, /-Mode 'rail'/);
  assert.match(decodedExtra, /-Scale '1\.5'/);
  assert.match(decodedExtra, /-CodexIcon 'black'/);
  assert.match(decodedExtra, /-Interval '5'/);
  assert.match(decodedExtra, /-Text 'dark'/);
});
