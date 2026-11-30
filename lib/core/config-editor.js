import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor } from "node:readline";
import { PROVIDERS, normalizeOrder, providerLabel } from "./display-config.js";
import { cliLanguage } from "./cli-help.js";
import { truncateMiddleVisible, visibleWidth } from "./terminal.js";

export function canEditConfig(input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function");
}

export function editDisplayConfig(initialConfig, { input = process.stdin, output = process.stdout, language = cliLanguage(), color = !Object.hasOwn(process.env, "NO_COLOR") } = {}) {
  const order = normalizeOrder(initialConfig.providerOrder, PROVIDERS);
  const providers = Object.fromEntries(PROVIDERS.map(provider => [provider, initialConfig.providers?.[provider] !== false]));
  const changedProviders = new Set();
  const t = (english, korean) => language === "ko" ? korean : english;
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing;
  let selected = 0;
  let drawnWidths = [];
  let finished = false;

  return new Promise((resolve, reject) => {
    const erase = () => {
      if (!drawnWidths.length) return;
      // Resizing reflows the previous frame before Node receives `resize`.
      // The cursor stays at column zero of its last logical line, so count
      // every physical row above it using the terminal's current width.
      const columns = Math.max(1, Number(output.columns) || 80);
      const rowsAbove = drawnWidths.slice(0, -1).reduce((rows, width) => rows + Math.max(1, Math.ceil(width / columns)), 0);
      cursorTo(output, 0);
      moveCursor(output, 0, -rowsAbove);
      clearScreenDown(output);
      drawnWidths = [];
    };

    const draw = () => {
      const availableWidth = Math.max(1, (Number(output.columns) || 80) - 1);
      const width = Math.min(64, availableWidth);
      const height = Number(output.rows) || 24;
      const fit = text => truncateMiddleVisible(text, width);
      const arrows = t("↑↓ select · ←→ move", "↑↓ 선택 · ←→ 순서 이동");
      const toggle = t("Space show/hide", "Space 표시/숨김");
      const confirm = t("Enter save · Esc cancel", "Enter 저장 · Esc 취소");
      const fullHelp = `${arrows} · ${toggle} · ${confirm}`;
      const compactHelp = t("↑↓ select · ←→ move · Space toggle · Enter save · Esc cancel", "↑↓ 선택 · ←→ 순서 · Space 표시 · Enter 저장 · Esc 취소");
      const help = [fullHelp, compactHelp, "↑↓ · ←→ · Space · Enter · Esc"].find(text => visibleWidth(text) <= availableWidth)
        || truncateMiddleVisible("↑↓ ←→ Space Enter Esc", availableWidth);
      const items = order.map((provider, index) => {
        const text = `${index === selected ? "›" : " "} ${index + 1}. [${providers[provider] ? "x" : " "}] ${providerLabel(provider)}`;
        const inside = truncateMiddleVisible(text, Math.max(1, width - 4));
        const padded = inside + " ".repeat(Math.max(0, width - 4 - visibleWidth(inside)));
        const line = width >= 24 && height >= 10 ? `│ ${padded} │` : text;
        return index === selected && color ? `\x1b[36m${line}\x1b[0m` : line;
      });
      let lines;
      const preview = order.filter(provider => providers[provider]).map(providerLabel).join(" → ") || t("All hidden", "모두 숨김");
      if (width >= 24 && height >= 10) {
        const title = truncateMiddleVisible(` ${t("Tools & display order", "표시 도구·순서")} `, width - 3);
        lines = [
          `╭─${title}${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`,
          ...items,
          `╰${"─".repeat(width - 2)}╯`,
          fit(`${t("Preview", "미리보기")}: ${preview}`),
          help
        ];
      } else if (height >= 8) {
        lines = [fit(t("Tools & display order", "표시 도구·순서")), ...items.map(fit), help];
      } else {
        lines = [fit(`${selected + 1}/${order.length} [${providers[order[selected]] ? "x" : " "}] ${providerLabel(order[selected])}`), help].slice(0, Math.max(1, height));
      }
      erase();
      output.write(`${lines.join("\r\n")}\r`);
      drawnWidths = lines.map(visibleWidth);
    };

    const finish = (value, error) => {
      if (finished) return;
      finished = true;
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      output.removeListener("resize", onResize);
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onTerminate);
      process.removeListener("SIGHUP", onHangup);
      try { input.setRawMode(wasRaw); } catch { /* The terminal may have closed. */ }
      if (!wasFlowing) input.pause();
      try { erase(); output.write("\x1b[?25h"); } catch { /* Restore input even after output failure. */ }
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = () => finish(null);
    const onError = error => finish(null, error);
    const onResize = () => { try { draw(); } catch (error) { finish(null, error); } };
    const onInterrupt = () => { process.exitCode = 130; finish(null); };
    const onTerminate = () => { process.exitCode = 143; finish(null); };
    const onHangup = () => { process.exitCode = 129; finish(null); };
    const onKey = (_text, key = {}) => {
      if (key.name === "escape") return finish(null);
      if (key.ctrl && key.name === "c") return onInterrupt();
      if (key.name === "return" || key.name === "enter") return finish({
        providerOrder: [...order],
        providerChanges: Object.fromEntries([...changedProviders].map(provider => [provider, providers[provider]]))
      });
      if ((key.name === "space" || _text === " ") && !key.ctrl && !key.meta) {
        const provider = order[selected];
        providers[provider] = !providers[provider];
        changedProviders.add(provider);
      }
      else if (key.name === "up") selected = Math.max(0, selected - 1);
      else if (key.name === "down") selected = Math.min(order.length - 1, selected + 1);
      else if (key.name === "left" || key.name === "right") {
        const target = selected + (key.name === "left" ? -1 : 1);
        if (target < 0 || target >= order.length) return;
        [order[selected], order[target]] = [order[target], order[selected]];
        selected = target;
      } else return;
      onResize();
    };

    try {
      emitKeypressEvents(input);
      input.on("keypress", onKey);
      input.once("end", onEnd);
      input.once("error", onError);
      output.on("resize", onResize);
      process.on("SIGINT", onInterrupt);
      process.on("SIGTERM", onTerminate);
      process.on("SIGHUP", onHangup);
      input.setRawMode(true);
      input.resume();
      output.write("\x1b[?25l");
      draw();
    } catch (error) { finish(null, error); }
  });
}
