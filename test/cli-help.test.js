import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cliLanguage, helpText } from "../lib/core/cli-help.js";
import { errorText } from "../lib/core/cli-messages.js";
import { createMacHudPlatform } from "../lib/platforms/macos/hud.js";
import { detectSystemUiLocale } from "../lib/platforms/ui-language.js";

const CLI = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
const HUD = fileURLToPath(new URL("../bin/ai-battery-hud.js", import.meta.url));

function fixture(t, locale = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-help-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, LANGUAGE: "", LC_ALL: "", LC_MESSAGES: "", LANG: "en_US.UTF-8", ...locale,
    HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, "codex"),
    AI_BATTERY_STATE_DIR: path.join(root, "state"), AI_BATTERY_DATA_DIR: path.join(root, "data")
  };
  const run = (args, entry = CLI) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env, timeout: 10000 });
  return { root, run };
}

test("CLI follows language preferences and locale precedence with English fallback", () => {
  for (const [env, expected] of [
    [{ LANG: "ko_KR.UTF-8" }, "ko"],
    [{ LANG: "ko-KR" }, "ko"],
    [{ LANG: "ko_KR.UTF-8", LC_MESSAGES: "en_US.UTF-8" }, "en"],
    [{ LANG: "en_US.UTF-8", LC_MESSAGES: "ko_KR.UTF-8" }, "ko"],
    [{ LANG: "ko_KR.UTF-8", LC_ALL: "C.UTF-8" }, "en"],
    [{ LANG: "en_US.UTF-8", LC_ALL: "ko_KR.UTF-8" }, "ko"],
    [{ LANGUAGE: "fr:ko:en", LC_ALL: "C" }, "ko"],
    [{ LANGUAGE: "en:ko", LANG: "ko_KR.UTF-8" }, "en"],
    [{ LANGUAGE: "C:ko" }, "en"],
    [{ LANGUAGE: "", LANG: "ko_KR.UTF-8" }, "ko"],
    [{ LANG: "ja_JP.UTF-8" }, "en"]
  ]) assert.equal(cliLanguage(env, "en-US"), expected, JSON.stringify(env));
  assert.equal(cliLanguage({}, "ko-KR"), "ko");
  assert.equal(cliLanguage({}, "en-US"), "en");
});

test("neutral WSL locales defer to Windows UI language while explicit choices take precedence", () => {
  const locale = detectSystemUiLocale({ platform: "linux", wsl: true, run(command, args, options) {
    assert.equal(command, "powershell.exe");
    assert.ok(args.includes("[Globalization.CultureInfo]::CurrentUICulture.Name"));
    assert.ok(options.timeout <= 1500);
    return "ko-KR\r\n";
  } });
  assert.equal(cliLanguage({ LC_ALL: "C.UTF-8", LANG: "C.UTF-8" }, locale), "ko");
  assert.equal(cliLanguage({ LANG: "POSIX" }, locale), "ko");
  assert.equal(cliLanguage({ LANGUAGE: "en", LC_ALL: "C.UTF-8" }, locale), "en");
  assert.equal(cliLanguage({ LC_ALL: "en_US.UTF-8" }, locale), "en");
  assert.equal(cliLanguage({ LANGUAGE: "C", LANG: "ko_KR.UTF-8" }, locale), "en");
  assert.equal(detectSystemUiLocale({ platform: "linux", wsl: true, run() { throw new Error("interop unavailable"); } }), null);
});

test("system UI locale detection reads macOS language preferences and Linux message locale", () => {
  assert.equal(detectSystemUiLocale({ platform: "darwin", wsl: false, run(command, args) {
    assert.equal(command, "defaults");
    assert.deepEqual(args, ["read", "-g", "AppleLanguages"]);
    return '(\n    "ko-KR",\n    "en-US"\n)';
  } }), "ko-KR");
  assert.equal(detectSystemUiLocale({ platform: "linux", wsl: false, read() { return 'LANG=en_US.UTF-8\nLC_MESSAGES="ko_KR.UTF-8"\n'; } }), "ko_KR.UTF-8");
});

for (const [language, marker] of [["ko", "사용법:"], ["en", "Usage:"]]) {
  test(`${language} top-level help stays compact and points to detailed help`, (t) => {
    const f = fixture(t, { LANGUAGE: language });
    const result = f.run(["-h"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, new RegExp(marker));
    assert.ok(result.stdout.includes(language === "ko" ? "명령:" : "Commands:"));
    assert.ok(result.stdout.trim().split("\n").length <= 28);
    const commands = result.stdout.split("\n")
      .filter((line) => /^  (setup|hud|config|reset|doctor)\s/.test(line))
      .map((line) => line.trim().split(/\s{2,}/)[0]);
    assert.deepEqual(commands.slice(0, 3), ["setup", "hud", "config"]);
    assert.match(result.stdout, /^  split\s+/m);
    assert.doesNotMatch(result.stdout, /^  (wt|split-bar)\s+/m);
    assert.doesNotMatch(result.stdout, /^  show\s/m);
    assert.match(result.stdout, /reset\s+.+/);
    assert.doesNotMatch(result.stdout, /reset settings/);
    assert.match(result.stdout, /--help/);
    assert.match(result.stdout, /ai-battery setup tmux/);
    assert.doesNotMatch(result.stdout, /ai-battery setup claude/);
    assert.doesNotMatch(result.stdout, /--wrap-codex|--configure-codex-statusline/);
    assert.deepEqual(fs.readdirSync(f.root), []);
  });

  test(`${language} no-argument invocation opens help without collecting usage`, (t) => {
    const f = fixture(t, { LANGUAGE: language });
    const result = f.run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, f.run(["--help"]).stdout);
    assert.deepEqual(fs.readdirSync(f.root), []);
  });

  test(`${language} command help covers detailed options without running commands`, (t) => {
    const f = fixture(t, { LANGUAGE: language });
    for (const [command, detail] of [
      ["--watch", "--bar-width"], ["setup", "--wrap-codex"], ["reset", "--force"],
      ["split", "manual"], ["bar", "--interval"],
      ["doctor", "--json"], ["hud", "autostart"], ["on", "codex|claude|gemini|all"], ["off", "codex|claude|gemini|all"],
      ["capture-claude", "--no-header"], ["install-claude-statusline", "--force"],
      ["uninstall-claude-statusline", "uninstall-claude-statusline"]
    ]) {
      const result = f.run([command, "--help"]);
      assert.equal(result.status, 0, `${command}: ${result.stderr}`);
      assert.ok(result.stdout.includes(marker), command);
      assert.ok(result.stdout.includes(detail), command);
      assert.equal(result.stderr, "");
      if (command === "reset") {
        assert.match(result.stdout, /ai-battery reset \[codex\|claude\|gemini\|hud\|tmux\|split\|all\]/);
        assert.doesNotMatch(result.stdout, /npm uninstall|teardown|reset settings|reset config|ai-battery uninstall/);
      }
      if (command === "setup") {
        assert.match(result.stdout, /setup \[codex\|claude\|gemini\|tmux\|split\|all\]/);
        assert.ok(result.stdout.includes(language === "ko" ? "Codex 내장 첫 행" : "Codex's built-in first row"));
        assert.match(result.stdout, /antigravity, agy/);
        assert.doesNotMatch(result.stdout, /--configure-codex-statusline/);
        assert.doesNotMatch(result.stdout, /ai-battery-run/);
        assert.match(result.stdout, /ai-battery setup tmux/);
        assert.doesNotMatch(result.stdout, /ai-battery setup claude/);
      }
      if (command === "split") {
        assert.match(result.stdout, /split \[status\|on\|manual\|off\|bottom\|top\|left\|right\]/);
        assert.doesNotMatch(result.stdout, /\bopen\b|--attach|ai-battery wt|split-bar/);
      }
      if (command === "--watch" || command === "capture-claude") {
        assert.doesNotMatch(result.stdout, /--menu-bar|--menu-detail-image|--hud-state/);
      }
      if (command === "capture-claude") {
        assert.doesNotMatch(result.stdout, /--watch|--active-provider|--max-width|--json/);
        assert.match(result.stdout, /--left-padding/);
      }
    }
    const alias = f.run(["help", "setup"]);
    assert.equal(alias.status, 0, alias.stderr);
    assert.equal(alias.stdout, f.run(["setup", "--help"]).stdout);
    assert.deepEqual(fs.readdirSync(f.root), []);
  });

  test(`${language} invalid input gives a short, relevant help hint without side effects`, (t) => {
    const f = fixture(t, { LANGUAGE: language });
    for (const [args, hint] of [
      [["wat"], "ai-battery --help"], [["--wat"], "ai-battery --help"],
      [["show"], "ai-battery --help"], [["show", "--help"], "ai-battery --help"],
      [["help", "show"], "ai-battery --help"], [["setup", "--wat"], "ai-battery setup --help"],
      [["--provider", "wat"], "ai-battery --help"],
      [["--provider"], "ai-battery --help"], [["--provider", "--json"], "ai-battery --help"],
      [["--active-provider", "all"], "ai-battery --help"], [["--bar-width"], "ai-battery --help"],
      [["--watch", "wat"], "ai-battery --help"], [["setup", "wat"], "ai-battery setup --help"],
      [["reset", "everything"], "ai-battery reset --help"],
      [["reset", "settings", "config"], "ai-battery reset --help"],
      [["reset", "settings", "wat"], "ai-battery reset --help"], [["off", "hud"], "ai-battery off --help"],
      [["off", "split"], "ai-battery off --help"],
      [["wt"], "ai-battery --help"],
      [["split-bar"], "ai-battery --help"],
      [["setup", "wt"], "ai-battery setup --help"],
      [["setup", "split-bar"], "ai-battery setup --help"],
      [["reset", "wt"], "ai-battery reset --help"],
      [["reset", "split-bar"], "ai-battery reset --help"],
      [["split", "wat"], "ai-battery split --help"],
      [["split", "open"], "ai-battery split --help"],
      [["split", "attach"], "ai-battery split --help"],
      [["split", "--attach"], "ai-battery split --help"],
      [["split", "on", "off"], "ai-battery split --help"],
      [["hud", "wat"], "ai-battery hud --help"]
    ]) {
      const result = f.run(args);
      assert.equal(result.status, 1, `${args}: ${result.stderr}`);
      assert.equal(result.stdout, "", args.join(" "));
      assert.equal(result.stderr.trim().split("\n").length, 1, result.stderr);
      assert.ok(result.stderr.includes(hint), result.stderr);
      if (language === "ko") assert.match(result.stderr, /[가-힣]/);
      else assert.doesNotMatch(result.stderr, /[가-힣]/);
    }
    assert.deepEqual(fs.readdirSync(f.root), []);
  });

  test(`${language} standalone HUD help works without desktop requirements`, (t) => {
    const f = fixture(t, { LANGUAGE: language });
    const result = f.run(["-h"], HUD);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(marker));
    assert.match(result.stdout, /ai-battery hud/);
    assert.equal(result.stderr, "");
    assert.deepEqual(fs.readdirSync(f.root), []);
  });
}

test("HUD help describes the platform's supported options", () => {
  const env = { LANGUAGE: "en" };
  const mac = helpText("hud", { env, platform: "darwin" });
  assert.match(mac, /--provider/);
  assert.match(mac, /--interval/);
  assert.doesNotMatch(mac, /--dock-console/);
  const linux = helpText("hud", { env, platform: "linux" });
  assert.match(linux, /Linux/);
  assert.match(linux, /--provider/);
  assert.match(linux, /--interval/);
  assert.match(linux, /--foreground/);
  assert.doesNotMatch(linux, /--dock-console/);
  const win = helpText("hud", { env, platform: "win32" });
  const [winCommands, winOptions] = win.split("\n\nOptions:\n");
  assert.match(winCommands, /hud \[start\|stop\|status\|icon\|rail\|stack\] \[options\]/);
  assert.match(winCommands, /^  icon\s+/m);
  assert.match(winCommands, /^  rail\s+/m);
  assert.match(winCommands, /^  stack\s+/m);
  assert.doesNotMatch(winOptions, /icon\|rail\|stack/);
  assert.match(winOptions, /--dock-console/);
  assert.match(winOptions, /--scale/);
  assert.match(winOptions, /--codex-icon/);
  assert.match(winOptions, /--interval/);
  assert.match(winOptions, /--provider/);
  assert.match(helpText("capture-claude", { env, platform: "win32" }), /--attach-hud/);
  assert.doesNotMatch(helpText("capture-claude", { env, platform: "linux" }), /--attach-hud/);
  assert.doesNotMatch(helpText("capture-claude", { env, platform: "darwin" }), /--attach-hud/);
});

test("macOS HUD rejects invalid commands before touching login startup", (t) => {
  const f = fixture(t);
  const hud = createMacHudPlatform({ home: f.root, runLaunchctl: () => assert.fail("Unexpected launchctl call") });
  const errors = [];
  const previousCode = process.exitCode;
  t.mock.method(console, "error", (message) => errors.push(message));
  t.after(() => { process.exitCode = previousCode; });
  hud.runMacHud(["autostart", "on", "wat"]);
  assert.equal(process.exitCode, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /ai-battery hud --help/);
  assert.deepEqual(fs.readdirSync(f.root), []);
  process.exitCode = previousCode;
});

test("ai-battery lang persists manual ko/en/auto language across CLI and JSON snapshots", (t) => {
  const f = fixture(t, { LANG: "en_US.UTF-8" });
  const initial = f.run(["lang", "--json"]);
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(JSON.parse(initial.stdout).language, "auto");
  assert.equal(JSON.parse(initial.stdout).active, "en");

  const setKo = f.run(["lang", "ko", "--json"]);
  assert.equal(setKo.status, 0, setKo.stderr);
  assert.equal(JSON.parse(setKo.stdout).language, "ko");
  assert.equal(JSON.parse(setKo.stdout).active, "ko");

  const koHelp = f.run(["acc", "--help"]);
  assert.equal(koHelp.status, 0, koHelp.stderr);
  assert.match(koHelp.stdout, /사용법: ai-battery acc/);
  assert.doesNotMatch(koHelp.stdout, /호환 별칭:/);

  const setEn = f.run(["lang", "en", "--json"]);
  assert.equal(setEn.status, 0, setEn.stderr);
  assert.equal(JSON.parse(setEn.stdout).active, "en");

  const enHelp = f.run(["acc", "--help"]);
  assert.equal(enHelp.status, 0, enHelp.stderr);
  assert.match(enHelp.stdout, /Usage: ai-battery acc/);
  assert.doesNotMatch(enHelp.stdout, /Compatibility aliases:/);

  const setAuto = f.run(["lang", "auto", "--json"]);
  assert.equal(setAuto.status, 0, setAuto.stderr);
  assert.equal(JSON.parse(setAuto.stdout).language, "auto");
});

test("account error messages localize to Korean when language is ko", (t) => {
  const koEnv = { LANGUAGE: "ko", LC_ALL: "", LC_MESSAGES: "", LANG: "ko_KR.UTF-8" };
  const enEnv = { LANGUAGE: "en", LC_ALL: "", LC_MESSAGES: "", LANG: "en_US.UTF-8" };
  const noLive = "No active agy login found. Sign in with `agy` first or run `ai-battery acc add --login`.";
  assert.equal(
    errorText(new Error(noLive), koEnv),
    "현재 로그인된 agy 계정이 없습니다. 먼저 `agy`로 로그인하거나 `ai-battery acc add --login`을 실행하세요."
  );
  assert.equal(errorText(new Error(noLive), enEnv), noLive);
  assert.equal(
    errorText(new Error('Account not found: "work"'), koEnv),
    '계정을 찾을 수 없습니다: "work"'
  );
  assert.equal(
    errorText(new Error('Alias "main" is already used by main (a@example.com)'), koEnv),
    '별칭 "main"은(는) 이미 main (a@example.com)에서 사용 중입니다.'
  );
  assert.equal(
    errorText(new Error("Login did not complete; restored previous account."), koEnv),
    "로그인이 완료되지 않아 이전 계정을 복원했습니다."
  );

  const f = fixture(t, { LANG: "ko_KR.UTF-8", LANGUAGE: "ko", AI_BATTERY_ACCOUNT_STORAGE: "file" });
  const res = f.run(["acc", "add"]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /현재 로그인된 agy 계정이 없습니다/);
  assert.match(res.stderr, /ai-battery acc add --login/);
});
