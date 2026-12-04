import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor } from "node:readline";
import { cliLanguage } from "../core/cli-help.js";
import { errorText } from "../core/cli-messages.js";
import { visibleWidth } from "../core/terminal.js";
import { renderAccountsTable } from "./render.js";

export function canPickAccount(input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function");
}

export function pickAccountInteractive({
  loadAccounts,
  onSwitch,
  onRefresh,
  onMove,
  input = process.stdin,
  output = process.stdout,
  language = cliLanguage(),
  color = !Object.hasOwn(process.env, "NO_COLOR")
}) {
  const t = (en, ko) => (language === "ko" ? ko : en);
  let state = loadAccounts();
  let accounts = state.accounts || [];
  let selected = Math.max(0, accounts.findIndex(item => item.active));
  let statusMessage = "";
  let refreshing = false;
  let drawnWidths = [];
  let finished = false;
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing;

  return new Promise((resolve, reject) => {
    const erase = () => {
      if (!drawnWidths.length) return;
      const columns = Math.max(1, Number(output.columns) || 80);
      const rowsAbove = drawnWidths.slice(0, -1).reduce((rows, w) => rows + Math.max(1, Math.ceil(w / columns)), 0);
      cursorTo(output, 0);
      moveCursor(output, 0, -rowsAbove);
      clearScreenDown(output);
      drawnWidths = [];
    };

    const draw = () => {
      const width = Math.max(36, Math.min(110, (Number(output.columns) || 80) - 1));
      const title = color
        ? `\x1b[1m${t("Gemini (agy) Accounts", "Gemini (agy) 계정 관리")}\x1b[0m`
        : t("Gemini (agy) Accounts", "Gemini (agy) 계정 관리");
      const table = renderAccountsTable(accounts, {
        width,
        color,
        highlightIndex: accounts.length ? selected : -1,
        language
      });
      const help = t(
        "↑↓ select · ←→ reorder · Enter switch · r refresh · Esc quit",
        "↑↓ 선택 · ←→ 순서 이동 · Enter 전환 · r 새로고침 · Esc 종료"
      );
      const lines = [
        title,
        ...table.split("\n"),
        "",
        ...(statusMessage ? [color ? `\x1b[33m${statusMessage}\x1b[0m` : statusMessage] : []),
        color ? `\x1b[2m${help}\x1b[0m` : help
      ];
      const columns = Math.max(1, Number(output.columns) || 80);
      const rowsAbove = drawnWidths.length
        ? drawnWidths.slice(0, -1).reduce((rows, w) => rows + Math.max(1, Math.ceil(w / columns)), 0)
        : 0;
      const moveUp = drawnWidths.length ? `\r${rowsAbove > 0 ? `\x1b[${rowsAbove}A` : ""}` : "";
      const body = lines.map(line => `${line}\x1b[K`).join("\r\n");
      output.write(`\x1b[?2026h${moveUp}${body}\x1b[J\r\x1b[?2026l`);
      drawnWidths = lines.map(line => Math.max(1, visibleWidth(line)));
    };

    const cleanup = () => {
      input.off("keypress", onKey);
      output.off?.("resize", onResize);
      if (input.isTTY && !wasRaw) {
        try { input.setRawMode(false); } catch {}
      }
      if (!wasFlowing) input.pause();
      try { output.write("\x1b[?25h"); } catch {}
    };

    const finish = (result) => {
      if (finished) return;
      finished = true;
      erase();
      cleanup();
      resolve(result);
    };

    const onResize = () => {
      if (!finished) draw();
    };

    const onKey = (str, key = {}) => {
      if (finished) return;
      if (key.ctrl && key.name === "c") {
        finish({ action: "cancel" });
        return;
      }
      if (key.name === "escape" || str === "q" || str === "Q") {
        finish({ action: "cancel" });
        return;
      }
      if (key.name === "up" || str === "k") {
        if (accounts.length) selected = (selected - 1 + accounts.length) % accounts.length;
        statusMessage = "";
        draw();
        return;
      }
      if (key.name === "down" || str === "j") {
        if (accounts.length) selected = (selected + 1) % accounts.length;
        statusMessage = "";
        draw();
        return;
      }
      if ((key.name === "left" || key.name === "right") && onMove && accounts.length > 1) {
        const chosen = accounts[selected];
        if (!chosen?.stored) return;
        const dir = key.name === "left" ? "up" : "down";
        try {
          const moved = onMove(chosen, dir);
          accounts = moved.accounts || loadAccounts().accounts || [];
          const nextIdx = accounts.findIndex(item => item.id === chosen.id);
          if (nextIdx >= 0) selected = nextIdx;
          statusMessage = moved.changed ? t("Order updated.", "계정 순서를 변경했습니다.") : "";
        } catch (error) {
          statusMessage = errorText(error);
        }
        draw();
        return;
      }
      if ((str === "r" || str === "R") && onRefresh) {
        if (refreshing) return;
        refreshing = true;
        statusMessage = t("Refreshing quotas...", "사용량 새로고침 중...");
        draw();
        Promise.resolve(onRefresh()).then((nextState) => {
          if (finished) return;
          const prevId = accounts[selected]?.id;
          state = nextState || loadAccounts();
          accounts = state.accounts || [];
          const keptIdx = prevId ? accounts.findIndex(item => item.id === prevId) : -1;
          selected = keptIdx >= 0 ? keptIdx : Math.min(selected, Math.max(0, accounts.length - 1));
          statusMessage = t("Quotas updated.", "사용량을 갱신했습니다.");
          draw();
        }).catch((error) => {
          if (finished) return;
          statusMessage = errorText(error);
          draw();
        }).finally(() => {
          refreshing = false;
        });
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        const chosen = accounts[selected];
        if (!chosen) {
          finish({ action: "cancel" });
          return;
        }
        if (!chosen.stored) {
          statusMessage = t(
            "Save this active account first: ai-battery acc add",
            "먼저 현재 계정을 저장하세요: ai-battery acc add"
          );
          draw();
          return;
        }
        try {
          const result = onSwitch(chosen);
          finish({ action: "switch", account: chosen, result });
        } catch (error) {
          statusMessage = errorText(error);
          draw();
        }
      }
    };

    try {
      emitKeypressEvents(input);
      if (input.isTTY && !wasRaw) input.setRawMode(true);
      input.resume();
      input.on("keypress", onKey);
      output.on?.("resize", onResize);
      output.write("\x1b[?25l");
      draw();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
