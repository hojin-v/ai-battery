import { cliLanguage } from "./cli-help.js";
import { errorText, messageText } from "./cli-messages.js";
import { codexTerminalDisplay, claudeTerminalDisplay } from "./diagnostics.js";

const STATUS_LABELS = {
  ready: ["ready", "준비 완료"],
  configured: ["configured", "설정 완료"],
  "already configured": ["already configured", "이미 설정됨"],
  active: ["active", "실행 중"],
  unchanged: ["unchanged", "변경 없음"],
  skipped: ["skipped", "건너뜀"],
  restored: ["restored", "복원됨"],
  removed: ["removed", "제거됨"],
  preserved: ["preserved", "유지됨"],
  stopped: ["stopped", "중지됨"],
  "stop failed": ["stop failed", "중지 실패"],
  off: ["off", "꺼짐"],
  "cleanup failed": ["cleanup failed", "정리 실패"],
  invalid: ["invalid", "설정 오류"],
  "not configured": ["not configured", "미설정"],
  unavailable: ["unavailable", "사용 불가"],
  "not found": ["not found", "없음"],
  error: ["error", "오류"]
};

function output(env) {
  const lines = [];
  const ko = cliLanguage(env) === "ko";
  const t = (english, korean) => ko ? korean : english;
  const status = (key) => {
    const pair = STATUS_LABELS[key];
    return pair ? pair[ko ? 1 : 0] : key;
  };
  const add = (line) => { if (line) lines.push(line); };
  const blank = () => { if (lines.length && lines.at(-1) !== "") lines.push(""); };
  const section = (title) => { blank(); add(title); };
  const item = (label, value, indent = "  ") => { if (value !== null && value !== undefined && value !== "") add(`${indent}${label}: ${value}`); };
  const note = (value, indent = "") => { if (value) add(`${indent}${messageText(value, env)}`); };
  const error = (label, value, indent = "") => { if (value) add(`${indent}${label}: ${errorText(value, env)}`); };
  return { lines, ko, t, status, add, blank, section, item, note, error, text: () => lines.join("\n") };
}

export function formatClaudeResult(result, { removing = false, env = process.env } = {}) {
  const o = output(env);
  const state = result.error ? "error" : result.skipped ? "unchanged"
    : removing ? result.changed ? result.restored ? "restored" : "removed" : "unchanged" : "ready";
  o.add(`Claude statusLine: ${o.status(state)}${result.settingsPath ? ` · ${result.settingsPath}` : ""}`);
  if (result.error) o.error(o.t("Error", "오류"), result.error, "  ");
  else if (result.skipped || (removing && !result.changed)) o.note(result.reason, "  ");
  if (result.backedUp) o.item(o.t("Backup", "백업"), o.t("Previous statusLine saved for restore.", "이전 statusLine을 복구용으로 저장했습니다."));
  return o.text();
}

export function formatSetupResult(result, { failed = false, platform = process.platform, reloadCommand, restartNote, env = process.env } = {}) {
  const o = output(env);
  const { codex, claude, antigravity, tmux } = result;
  const split = result.split;
  const errLabel = o.t("Error", "오류");
  const nextLabel = o.t("Next", "안내");

  if (split) {
    o.section("Windows Terminal");
    o.item(o.t("Shared bar", "통합 바"), o.status(split.ok ? split.skipped ? "skipped" : "ready" : "error"));
    o.error(errLabel, split.error, "  ");
    o.note(split.reason, "  ");
    if (split.ok && !split.skipped) {
      o.item(
        nextLabel,
        split.autoAttach
          ? o.t("Automatic with 2+ AI panes; restores on split/AI exit.", "같은 탭의 AI pane이 2개 이상이면 자동 표시 · 분할/AI 종료 시 복귀")
          : o.t("Manual action available; check automatic trigger settings.", "수동 동작 사용 가능 · 자동 트리거 설정 확인 필요")
      );
      o.note(split.autoAttachNote, "  ");
      if (split.helperReady === false) {
        o.item(o.t("Pane helper", "Pane 도우미"), o.status("unavailable"));
        if (split.helperError && split.helperError !== split.autoAttachNote) o.note(split.helperError, "  ");
      }
    }
  }

  if (antigravity) {
    o.section("Gemini");
    const state = antigravity.error ? "error" : antigravity.skipped ? "unchanged" : "ready";
    o.item("statusLine", `${o.status(state)}${antigravity.settingsPath ? ` · ${antigravity.settingsPath}` : ""}`);
    o.error(errLabel, antigravity.error, "  ");
    o.note(antigravity.reason, "  ");
  }

  if (claude) {
    o.section("Claude");
    const state = claude.error ? "error" : claude.skipped ? "unchanged" : "ready";
    o.item("statusLine", `${o.status(state)}${claude.settingsPath ? ` · ${claude.settingsPath}` : ""}`);
    if (claude.error) o.error(errLabel, claude.error, "  ");
    else if (claude.skipped) o.note(claude.reason, "  ");
    if (claude.backedUp) o.item(o.t("Backup", "백업"), o.t("Previous statusLine saved for restore.", "이전 statusLine을 복구용으로 저장했습니다."));
    if (claude.launcher?.error) o.error(o.t("Launcher", "실행기"), claude.launcher.error, "  ");
    else if (claude.launcher?.ok === false) o.note(claude.launcher.reason, "  ");
  }

  if (codex) {
    o.section("Codex");
    if (codex.wrapperSetupSkipped) {
      o.item(o.t("Wrapper", "래퍼"), `${o.status("skipped")} (--no-wrap-codex)`);
      o.item(nextLabel, o.t("Existing integrations are preserved. Remove: ai-battery reset codex", "기존 연동은 유지됩니다. 해제: ai-battery reset codex"));
    } else if (codex.ok) {
      o.item(o.t("Wrapper", "래퍼"), `${o.status("ready")} · ${codex.wrapperPath}`);
      o.item(o.t("Original", "원본"), codex.originalCommand);
      if (codex.statusLine) {
        const st = codex.statusLine;
        const stState = st.error ? "error" : st.alreadyConfigured ? "already configured" : "configured";
        o.item("status_line", `${o.status(stState)} · ${st.configPath}`);
        o.error(errLabel, st.error, "  ");
      }
      if (reloadCommand) o.item(o.t("Apply", "적용"), reloadCommand);
      else if (platform === "win32") o.item(nextLabel, o.t("Open a new cmd/PowerShell to apply PATH changes.", "PATH 변경을 적용하려면 새 cmd/PowerShell을 여세요."));
      else if (codex.newlyInstalled) o.item(nextLabel, o.t("Apply in existing shells: hash -r (zsh: rehash).", "기존 셸에 적용: hash -r (zsh: rehash)."));
      if (codex.path?.ok === false || codex.path?.error) {
        o.error("PATH", codex.path.error || o.t("Could not update PATH.", "PATH를 갱신하지 못했습니다."), "  ");
      }
      if (/^(Could not|Skipped)/.test(codex.path?.note || "")) o.note(codex.path.note, "  ");
      if (codex.providerEnabled === false) o.item(o.t("Visibility", "표시"), `${o.status("off")} · ai-battery on codex`);
    } else {
      o.item(o.t("Wrapper", "래퍼"), o.status("skipped"));
      o.note(codex.reason, "  ");
      if (codex.statusLine) {
        const st = codex.statusLine;
        const stState = st.error ? "error" : st.alreadyConfigured ? "already configured" : "configured";
        o.item("status_line", `${o.status(stState)} · ${st.configPath}`);
        o.error(errLabel, st.error, "  ");
      }
    }
    const rowpty = codex?.rowpty;
    if (rowpty && !rowpty.skipped) {
      o.item("rowpty", `${o.status(rowpty.error || rowpty.ok === false ? "error" : "ready")}${rowpty.exePath ? ` · ${rowpty.exePath}` : ""}`);
      o.error(errLabel, rowpty.error, "  ");
      if (rowpty.ok === false && !rowpty.error) o.note(rowpty.reason, "  ");
      if (rowpty.error) o.item(nextLabel, o.t("Using overlay until rowpty is available.", "rowpty를 사용할 수 있을 때까지 overlay로 표시합니다."));
    }
    if (codex.retainedConfig) o.item(nextLabel, o.t("Codex recovery record preserved; restore is incomplete.", "Codex 복원이 끝나지 않아 복구 기록을 유지했습니다."));
  }

  if (tmux) {
    o.section("tmux");
    const tmuxState = tmux.ok ? (tmux.active ? "active" : "configured") : (tmux.skipped ? "skipped" : "error");
    o.item(o.t("Status bar", "상태줄"), `${o.status(tmuxState)}${tmux.confPath ? ` · ${tmux.confPath}` : ""}`);
    if (tmux.error) o.error(errLabel, tmux.error, "  ");
    else if (!tmux.ok) o.note(tmux.reason, "  ");
    else if (!tmux.active) o.item(o.t("Start", "실행"), "tmux");
  }

  o.blank();
  o.add(o.t(failed ? "Setup incomplete. Run: ai-battery doctor" : "Setup complete.", failed ? "설정 미완료. 확인: ai-battery doctor" : "설정 완료."));
  o.add(`${o.t("Restore", "설정 복원")}: ai-battery reset`);
  o.note(restartNote);
  return o.text();
}

export function formatDoctorResult(result, { env = process.env } = {}) {
  const o = output(env);
  const { aiBattery: battery, codex, claude } = result;
  o.add(`AI Battery ${battery.version}`);
  if (battery.latestVersion) {
    o.add(`Update: ${battery.updateAvailable ? `${battery.version} → ${battery.latestVersion}` : battery.version !== battery.latestVersion ? "local build" : "up to date"}`);
    if (battery.updateAvailable) o.add(`${o.t("Install", "업데이트")}: npm install -g ${battery.packageName}@latest`);
  } else {
    o.add(`Update: ${battery.updateCheck.error === "disabled" ? "skipped" : "unavailable"}`);
    if (battery.updateCheck.error !== "disabled") o.error("npm", battery.updateCheck.error);
  }
  o.lines.push("");
  const codexDisplay = codex.terminalDisplay || codexTerminalDisplay(codex);
  o.add("Codex:");
  o.add(`  Visibility: ${codex.providerEnabled ? "on" : "off"}`);
  if (!codex.providerEnabled) o.add("  Show: ai-battery on codex");
  o.add(`  TUI: ${codexDisplay.status}`);
  o.add(`  Session: ${codexDisplay.currentSession}`);
  if (codexDisplay.action) o.add(`  ${o.t("Fix", "해결")}: ${messageText(codexDisplay.action, env)}`);
  if (codexDisplay.currentSession === "unwrapped") o.add(o.t("  Start a new Codex session after setup to attach the usage row.", "  setup 후 새 Codex 세션부터 사용량 줄이 연결됩니다."));
  o.add(`  PATH command: ${codex.activeCodex || "not found"}`);
  o.add(`  status_line: ${codex.statusLine.error ? "error" : codex.statusLine.configured ? "configured" : "optional"}`);
  o.error("  Error", codex.statusLine.error);
  o.add(`  Logs: ${codex.sessionsExists ? "ready" : "not found"}`);
  o.add(`  Runner: ${codex.runnerExists ? "ready" : "not found"}`);
  if (codex.wrapperInstalled && !codex.activeIsWrapper) o.add(`  Wrapper: ${codex.wrapperPath}`);
  if (codex.compositor) o.add(`  Compositor: ${codex.compositor.available ? "ready" : "dependencies missing"}`);
  if (codex.rowpty?.layoutRequested) o.add(`  rowpty: ${codex.rowpty.installed ? "ready" : "not found"} · ConPTY: ${codex.rowpty.bundledConpty ? "bundled" : "OS"}`);
  o.lines.push("");
  const claudeDisplay = claude.terminalDisplay || claudeTerminalDisplay(claude.statusLine, claude.statuslineCache);
  o.add("Claude:");
  o.add(`  Visibility: ${claude.providerEnabled ? "on" : "off"}`);
  if (!claude.providerEnabled) o.add("  Show: ai-battery on claude");
  o.add(`  TUI: ${claudeDisplay.status}`);
  if (claudeDisplay.action) o.add(`  ${o.t("Next", "다음")}: ${messageText(claudeDisplay.action, env)}`);
  o.add(`  statusLine: ${claude.statusLine.error ? "error" : claude.statusLine.managed ? "ready" : claude.statusLine.configured ? "external" : "not configured"}`);
  o.add(`  Cache: ${claude.statuslineCache ? "ready" : "waiting"}`);
  if (result.antigravity) {
    const agy = result.antigravity;
    o.lines.push("");
    o.add("Gemini:");
    o.add(`  Visibility: ${agy.providerEnabled ? "on" : "off"}`);
    if (!agy.providerEnabled) o.add("  Show: ai-battery on gemini");
    o.add(`  statusLine: ${agy.error ? "error" : agy.managed ? agy.enabled ? "ready" : "disabled" : agy.configured ? "external" : "not configured"}`);
    o.add(`  Cache: ${agy.statuslineCache ? "ready" : "waiting"}`);
    o.error("  Error", agy.error);
    if (!agy.managed) o.add(`  Setup: ai-battery setup gemini${agy.configured ? " --force" : ""}`);
  }
  if (result.tmux) {
    o.lines.push("");
    o.add(`tmux: ${result.tmux.error ? "error" : result.tmux.configured ? result.tmux.insideTmux ? "configured · in session" : "configured · outside session" : "not configured"}`);
    o.error("  Error", result.tmux.error);
    if (result.tmux.configured && !result.tmux.insideTmux) o.add(o.t("  Start: tmux", "  실행: tmux"));
    else if (!result.tmux.configured && result.tmux.available !== false && !codex.wrapperInstalled) o.add(o.t("  Terminal usage: ai-battery setup tmux", "  터미널 사용량 표시: ai-battery setup tmux"));
  }
  if (result.split) {
    o.lines.push("");
    const inTerminal = result.split.backend === "in-terminal";
    const ready = inTerminal ? result.split.helperReady : result.split.valid;
    o.add(`Windows Terminal shared bar: ${ready ? "ready" : result.split.installed ? "invalid" : "not configured"}`);
    if (result.split.mode) {
      const override = result.split.envOverride ? ` (${result.split.envOverride})` : "";
      o.add(`  Mode: ${result.split.mode}${override}`);
    }
    o.add(`  Auto attach: ${result.split.autoAttach ? "on" : "off"}`);
    if (result.split.helperReady !== undefined) {
      o.add(`  Pane helper: ${result.split.helperReady ? "ready" : "not found"}`);
    }
    o.error("  Error", result.split.error);
    if (!result.split.helperReady && result.split.helperError) o.add(`  ${messageText(result.split.helperError, env)}`);
    const setupIncomplete = inTerminal ? !result.split.helperReady : !result.split.valid || (result.split.triggerConfigured !== undefined
      ? (!result.split.triggerConfigured || result.split.helperReady === false)
      : !result.split.autoAttach);
    if (setupIncomplete) o.add("  Setup: ai-battery setup split");
  }
  const recovery = battery.recovery;
  const backups = [recovery.codexWrapper && "Codex wrapper", recovery.codexStatusLine && "Codex status_line", recovery.claudeStatusLine && "Claude statusLine", recovery.antigravityStatusLine && "Gemini statusLine"].filter(Boolean);
  if (backups.length) o.add(`Recovery: ${backups.join(", ")}`);
  const notes = [...codex.notes, ...claude.notes].filter((note) =>
    ![
      "Codex wrapper is not installed. Run: ai-battery setup codex",
      "Codex status_line is not configured. Run: ai-battery setup codex"
    ].includes(note) && (codex.wrapperInstalled || !note.startsWith("Current Codex was not started through AI Battery."))
  );
  if (notes.length) {
    o.lines.push("");
    for (const note of [...new Set(notes)]) o.add(`- ${errorText(note, env)}`);
  }
  o.lines.push("");
  o.add(`${o.t("Details", "상세 진단")}: ai-battery doctor --json`);
  return o.text();
}

export function formatResetResult(result, { failed = false, wrapped = false, platform = process.platform, env = process.env } = {}) {
  const o = output(env);
  const { codex, claude, antigravity, accounts, hud, artifacts } = result.results;
  const errLabel = o.t("Error", "오류");
  const preservedLabel = o.t("Preserved", "유지됨");

  if (codex) {
    o.section("Codex");
    const restored = codex.restoredWrappers || [];
    const removed = codex.removedWrappers || [];
    const wrapperState = codex.error ? "error" : restored.length ? "restored" : removed.length ? "removed" : "unchanged";
    o.item(o.t("Wrapper", "래퍼"), o.status(wrapperState));
    o.error(errLabel, codex.error, "  ");
    for (const item of restored) o.add(`  ${item.wrapperPath} ← ${item.restoredFrom}`);
    for (const file of removed) o.add(`  ${file}`);
    for (const item of codex.skippedWrappers || []) { o.item(preservedLabel, item.wrapperPath); o.note(item.reason, "  "); }
    if (codex.retainedConfig) o.note(codex.reason, "  ");
    for (const file of codex.unmanaged || []) o.item(preservedLabel, file);
    for (const file of codex.rcPaths || []) o.item("PATH", `${o.status("restored")} · ${file}`);
    if (codex.statusLine) {
      const st = codex.statusLine;
      const stState = st.error ? "error" : st.restored ? "restored" : st.removed ? "removed" : "unchanged";
      o.item("status_line", o.status(stState));
      if (st.error) o.error(errLabel, st.error, "  ");
      else if (st.skipped) o.note(st.reason, "  ");
    }
  }
  if (claude) {
    o.section("Claude");
    const state = claude.error ? "error" : claude.skipped ? "unchanged"
      : claude.changed ? claude.restored ? "restored" : "removed" : "unchanged";
    o.item("statusLine", `${o.status(state)}${claude.settingsPath ? ` · ${claude.settingsPath}` : ""}`);
    if (claude.error) o.error(errLabel, claude.error, "  ");
    else if (claude.skipped || !claude.changed) o.note(claude.reason, "  ");
  }
  if (antigravity) {
    o.section("Gemini");
    const state = antigravity.error ? "error" : antigravity.retainedBackup ? "preserved" : antigravity.changed ? antigravity.restored ? "restored" : "removed" : "unchanged";
    o.item("statusLine", o.status(state));
    o.error(errLabel, antigravity.error, "  ");
    o.note(antigravity.reason, "  ");
  }
  if (hud) {
    o.section("HUD");
    if (hud.error) o.error(errLabel, hud.error, "  ");
    else if (hud.skipped) o.item(o.t("Status", "상태"), o.status("skipped"));
    else {
      o.item(o.t("Status", "상태"), `${o.status(hud.stop.ok ? "stopped" : "stop failed")} · ${o.t("Autostart", "자동 실행")}: ${o.status(hud.autostart.ok ? "off" : "cleanup failed")}`);
      for (const item of [hud.stop, hud.autostart, hud.gnome].filter(Boolean)) {
        o.error(errLabel, item.error, "  ");
        o.error(errLabel, item.stderr, "  ");
      }
    }
  }
  if (result.results.split) {
    const split = result.results.split;
    if (split.error) {
      o.section("Windows Terminal");
      o.item(o.t("Shared bar", "통합 바"), o.status("error"));
      o.error(errLabel, split.error, "  ");
    } else if (split.retained) {
      o.section("Windows Terminal");
      o.item(o.t("Shared bar", "통합 바"), o.status("preserved"));
      o.note(split.reason, "  ");
    } else if (split.skipped) {
      if (split.reason) {
        o.section("Windows Terminal");
        o.item(o.t("Shared bar", "통합 바"), o.status("skipped"));
        o.note(split.reason, "  ");
      }
    } else if (split.removed || split.changed) {
      o.section("Windows Terminal");
      o.item(o.t("Shared bar", "통합 바"), o.status("restored"));
    } else if (result.targets?.length === 1 && result.targets[0] === "split") {
      o.section("Windows Terminal");
      o.item(o.t("Shared bar", "통합 바"), o.status("unchanged"));
    }
  }
  if (accounts && (accounts.purged || accounts.vaultPreserved || accounts.error)) {
    o.section(o.t("Accounts", "계정"));
    if (accounts.error) {
      o.item(o.t("Vault", "저장소"), o.status("error"));
      o.error(errLabel, accounts.error, "  ");
    } else if (accounts.purged) {
      o.item(
        o.t("Vault", "저장소"),
        `${o.status("removed")} · ${o.t("kept active agy login", "현재 활성 agy 로그인 유지")}`
      );
    } else if (accounts.vaultPreserved) {
      o.item(
        o.t("Vault", "저장소"),
        `${o.status("preserved")} · ${o.t(`${accounts.accountCount} saved (purge: ai-battery uninstall)`, `저장 계정 ${accounts.accountCount}개 백업 유지 · 완전 삭제: ai-battery uninstall`)}`
      );
    }
  }
  for (const [name, item] of Object.entries(result.results)) {
    if (["codex", "claude", "antigravity", "accounts", "hud", "split", "artifacts"].includes(name)) continue;
    if (!item.error && !item.errors?.length && item.changed) {
      o.section(name);
      o.item(o.t("Status", "상태"), o.status("restored"));
    } else if (item.error || item.errors?.length || item.paths?.length) {
      o.section(name);
      o.error(errLabel, item.error, "  ");
      for (const err of item.errors || []) o.error(`${errLabel} · ${err.path}`, err.error, "  ");
      for (const file of item.paths || []) o.item(o.t("Recovery pending", "복구 대기"), file);
    }
  }
  if (artifacts) {
    o.section(o.t("Files", "파일"));
    o.item(o.t("Cleanup", "정리"), o.t(`removed ${artifacts.removed.length} · preserved ${artifacts.retained.length}`, `삭제 ${artifacts.removed.length} · 유지 ${artifacts.retained.length}`));
    for (const file of artifacts.retained) o.item(preservedLabel, file);
    for (const err of artifacts.errors) o.error(`${errLabel} · ${err.path}`, err.error, "  ");
  }
  o.blank();
  if (wrapped && result.targets.includes("codex")) o.add(o.t("Exit this Codex session to remove its terminal row.", "이 Codex 세션을 종료하면 하단 상태줄이 사라집니다."));
  o.add(o.t(failed ? "Reset incomplete. Recovery records and npm package preserved." : "Settings restored. npm package unchanged.", failed ? "복원 미완료. 복구 기록과 npm 패키지를 유지했습니다." : "복원 완료. npm 패키지는 유지됩니다."));
  if (!failed) {
    if (accounts?.vaultPreserved) {
      o.add(`${o.t("Full removal", "완전 삭제")}: ai-battery uninstall && npm uninstall -g ai-battery`);
    } else {
      o.add(`${o.t("Remove package", "패키지 삭제")}: npm uninstall -g ai-battery`);
    }
  }
  if (platform !== "win32" && codex?.changed) o.add(o.t("Refresh this terminal: hash -r (zsh: rehash).", "현재 터미널에 적용: hash -r (zsh: rehash)."));
  return o.text();
}

export function formatVisibilityResult(result, { restartNote, env = process.env } = {}) {
  const text = `${result.providers.join(", ")}: ${result.visible ? "on" : "off"}`;
  return restartNote ? `${text}\n${messageText(restartNote, env)}` : text;
}

function splitBarModeSummary(mode, o) {
  if (mode === "manual") {
    return o.t("Auto-attach off; attach manually via Command Palette (Ctrl+Shift+P).", "자동 표시 꺼짐 · 명령 팔레트(Ctrl+Shift+P)로 수동 표시 시 연동 유지");
  }
  if (mode === "off") {
    return o.t("Shared bar coordination off; each pane keeps its own usage row.", "통합 바 연동 꺼짐 · 각 pane이 개별 사용량 행을 표시");
  }
  return o.t("Automatic attach with 2+ AI panes; restores on split/AI exit.", "같은 탭의 AI pane이 2개 이상이면 자동 표시 · 분할/AI 종료 시 복귀");
}

export function formatSplitBarModeResult(result, { env = process.env } = {}) {
  const o = output(env);
  o.add(`Split bar: ${result.configuredMode}`);
  if (result.position) {
    o.add(`${o.t("Position", "위치")}: ${result.position}`);
  }
  o.add(splitBarModeSummary(result.configuredMode, o));
  if (result.envOverride) {
    o.add(o.t(
      `Note: ${result.envOverride} currently overrides this shell to ${result.mode}.`,
      `참고: 현재 셸에서는 ${result.envOverride} 설정으로 ${result.mode} 모드가 우선 적용됩니다.`
    ));
  }
  return o.text();
}

export function formatSplitBarStatus(result, { env = process.env } = {}) {
  const o = output(env);
  const overrideSuffix = result.envOverride
    ? ` (${result.envOverride}${result.configuredMode && result.configuredMode !== result.mode ? `, saved: ${result.configuredMode}` : ""})`
    : "";
  o.add(`Split bar: ${result.mode}${overrideSuffix}`);
  if (result.position) {
    o.add(`${o.t("Position", "위치")}: ${result.position}`);
  }
  o.add(splitBarModeSummary(result.mode, o));
  if (result.split) {
    const inTerminal = result.split.backend === "in-terminal";
    const ready = inTerminal ? result.split.helperReady : result.split.valid;
    const triggerReady = inTerminal ? result.split.helperReady : result.split.triggerConfigured;
    o.add(`Windows Terminal: ${ready ? "ready" : result.split.installed ? "invalid" : "not configured"}`);
    o.add(`Auto trigger: ${triggerReady ? "ready" : "unavailable"}`);
    if (result.split.helperReady !== undefined) {
      o.add(`Pane helper: ${result.split.helperReady ? "ready" : "not found"}`);
    }
    o.error("Error", result.split.error);
    if (!result.split.helperReady && result.split.helperError) o.note(result.split.helperError);
    if (!ready || !triggerReady || result.split.helperReady === false) {
      o.add("Setup: ai-battery setup split");
    }
  } else {
    o.add(o.t(
      "Windows Terminal readiness is checked on Windows PowerShell.",
      "Windows Terminal 준비 상태는 Windows PowerShell에서 확인합니다."
    ));
  }
  o.add(o.t(
    "Mode: ai-battery split on|manual|off · Position: bottom|top|left|right",
    "모드: ai-battery split on|manual|off · 위치: bottom|top|left|right"
  ));
  return o.text();
}
